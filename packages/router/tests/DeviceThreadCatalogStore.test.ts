import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { JsonStore } from '../src/storage/JsonStore';
import { BindingManager } from '../src/binding/BindingManager';
import { DeviceThreadCatalogStore } from '../src/storage/DeviceThreadCatalogStore';
import { DevicePresentationStore } from '../src/storage/DevicePresentationStore';
import { metadataKey } from '../src/storage/DeviceMetadata';
import * as durable from '../src/output/Durable';

const connection = { instance: 'synthetic-router-instance', generation: 1 };
const threads = [{ id: 'main', name: 'default', status: 'idle' as const },
  { id: 'thread-a', name: 'Analysis', status: 'running' as const, backend: 'codex' as const, workspaceName: 'project' }];

describe('DeviceThreadCatalogStore', () => {
  let root: string, file: string, store: JsonStore, bindings: BindingManager, catalog: DeviceThreadCatalogStore, now: number;
  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'device-catalog-')));
    vi.spyOn(os, 'homedir').mockReturnValue(root);
    store = new JsonStore(path.join(root, 'bindings.json'), 0); await store.initialize();
    bindings = new BindingManager(store);
    await bindings.bindUser('owner', 'device-a', 'Device');
    await bindings.bindUser('owner', 'device-b', 'Device');
    now = 100_000;
    file = path.join(root, 'device-thread-catalogs.json');
    catalog = new DeviceThreadCatalogStore(file, store.metadataAuthority, { now: () => now });
    expect(await catalog.initialize()).toBe(true);
  });
  afterEach(async () => {
    vi.restoreAllMocks(); await store.flush().catch(() => undefined);
    await fs.rm(root, { recursive: true, force: true });
  });
  const begin = (catalog: DeviceThreadCatalogStore, device = 'device-a', owner = 'owner') =>
    catalog.begin(owner, device, connection, () => true)!;

  it('distinguishes unknown, loading, complete, offline and restart-stale without render writes', async () => {
    expect(catalog.view('owner', 'device-a', connection)).toEqual({ state: 'unknown', stale: true });
    const request = begin(catalog);
    expect(begin(catalog)).toEqual(request);
    expect(catalog.view('owner', 'device-a', connection).state).toBe('loading');
    expect(await catalog.accept(request, threads)).toBe(true);
    const open = vi.spyOn(fs, 'open');
    expect(catalog.view('owner', 'device-a', connection)).toEqual({ state: 'complete', stale: false, observedAt: now, threads });
    expect(catalog.view('owner', 'device-a')).toMatchObject({ state: 'offline', stale: true, threads });
    expect(open).not.toHaveBeenCalled(); open.mockRestore();
    const reloaded = new DeviceThreadCatalogStore(file, store.metadataAuthority, { now: () => now });
    await reloaded.initialize();
    expect(reloaded.view('owner', 'device-a', connection)).toMatchObject({ state: 'unknown', stale: true, threads });
    now += 30_001;
    expect(catalog.view('owner', 'device-a', connection)).toMatchObject({ state: 'unknown', stale: true, threads });
  });

  it('accepts registered connection objects without cloning or persisting transport internals', async () => {
    const route = { ...connection, deviceId: 'device-a', socket: { send: () => undefined } };
    const request = catalog.begin('owner', 'device-a', route, () => true)!;
    expect(request.connection).toEqual(connection);
    expect(await catalog.accept(request, threads)).toBe(true);
    const raw = JSON.parse(await fs.readFile(file, 'utf8'));
    expect(raw.devices[metadataKey('owner', 'device-a')].connection).toEqual(connection);
  });

  it.each([
    ['missing', undefined], ['empty', []], ['missing default', threads.slice(1)],
    ['duplicate', [threads[0], threads[0]]], ['invalid status', [{ ...threads[0], status: 'unknown' }]],
    ['sparse', Object.assign(new Array(2), { 0: threads[0] })],
    ['oversized', Array.from({ length: 101 }, (_, i) => ({ id: `t-${i}`, name: i ? `Thread ${i}` : 'default', status: 'idle' }))],
    ['invalid optional summary', [{ ...threads[0], workspaceName: 'x'.repeat(1001) }]],
  ])('retains the last snapshot for a %s response without interpreting absence', async (_name, value) => {
    await catalog.accept(begin(catalog), threads);
    expect(await catalog.accept(begin(catalog), value)).toBe(false);
    expect(catalog.view('owner', 'device-a', connection)).toMatchObject({ state: 'unavailable', stale: true, threads });
  });

  it('rejects incomplete, timed-out, superseded, forged and wrong-owner requests', async () => {
    await catalog.accept(begin(catalog), threads);
    expect(await catalog.accept(begin(catalog), threads, false)).toBe(false);
    const expired = begin(catalog); now += 2000;
    expect(await catalog.accept(expired, threads)).toBe(false);
    expect(catalog.view('owner', 'device-a', connection)).toMatchObject({ state: 'unavailable', threads });
    expect(catalog.begin('other', 'device-a', connection, () => true)).toBeUndefined();
    expect(catalog.begin('owner', 'device-a', { ...connection, generation: 0 }, () => true)).toBeUndefined();
    expect(catalog.begin('owner', 'device-a', connection, () => false)).toBeUndefined();
    const old = begin(catalog), next = { ...connection, generation: 2 };
    const fresh = catalog.begin('owner', 'device-a', next, () => true)!;
    expect(await catalog.accept(old, threads)).toBe(false);
    expect(await catalog.accept({ ...fresh, deviceId: 'device-b' }, threads)).toBe(false);
    expect(await catalog.accept(fresh, threads)).toBe(true);
    catalog.unavailable(old);
    expect(catalog.view('owner', 'device-a', next).state).toBe('complete');
    expect(catalog.view('owner', 'device-a', connection).stale).toBe(true);
  });

  it('rechecks the current socket before persistence and fences disconnect during a write', async () => {
    await catalog.accept(begin(catalog), threads);
    const bytes = await fs.readFile(file, 'utf8'); let current = true;
    const request = catalog.begin('owner', 'device-a', connection, () => current)!;
    const open = fs.open.bind(fs);
    vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      const handle = await open(...args); if (String(args[0]).endsWith('.tmp')) current = false; return handle;
    });
    expect(await catalog.accept(request, [threads[0]])).toBe(false);
    expect(await fs.readFile(file, 'utf8')).toBe(bytes);
    expect(catalog.view('owner', 'device-a', connection)).toMatchObject({ state: 'unavailable', stale: true, threads });
    expect(catalog.available).toBe(true);
  });

  it('invalidates catalogs on key rotation but retains display lifetime, and never transfers observations', async () => {
    const display = new DevicePresentationStore(path.join(root, 'device-presentation.json'), store.metadataAuthority);
    await display.initialize(); await display.allocateBindings();
    await display.setAlias(store.getBindingLifetime('owner', 'device-a', 'schedule')!, 'Alias');
    await catalog.accept(begin(catalog), threads);
    const old = begin(catalog);
    await store.invalidateDeviceCards('device-a');
    expect(await catalog.accept(old, threads)).toBe(false);
    expect(catalog.view('owner', 'device-a', connection)).toEqual({ state: 'unknown', stale: true });
    expect(display.label('owner', 'device-a')).toBe('Alias');
    await catalog.accept(begin(catalog), threads);
    await bindings.unbindDevice('owner', 'device-a');
    await bindings.bindUser('other', 'device-a', 'Device');
    expect(catalog.view('owner', 'device-a', connection)).toEqual({ state: 'unknown', stale: true });
    expect(catalog.view('other', 'device-a', connection)).toEqual({ state: 'unknown', stale: true });
    expect(display.get('owner', 'device-a')).toBeUndefined();
    await catalog.prune();
    expect(JSON.parse(await fs.readFile(file, 'utf8')).devices).toEqual({});
  });

  it('evicts by per-owner and global LRU while keeping bound devices available as unknown', async () => {
    await bindings.bindUser('owner', 'device-c', 'Device');
    await bindings.bindUser('other', 'device-d', 'Device');
    await bindings.bindUser('third', 'device-e', 'Device');
    catalog = new DeviceThreadCatalogStore(file, store.metadataAuthority, { now: () => now, perUser: 2, global: 3 });
    await catalog.initialize();
    for (const device of ['device-a', 'device-b']) await catalog.accept(begin(catalog, device), threads);
    catalog.view('owner', 'device-a', connection);
    await catalog.accept(begin(catalog, 'device-c'), threads);
    expect(catalog.view('owner', 'device-b', connection)).toEqual({ state: 'unknown', stale: true });
    await catalog.accept(begin(catalog, 'device-d', 'other'), threads);
    catalog.view('owner', 'device-a', connection);
    await catalog.accept(begin(catalog, 'device-e', 'third'), threads);
    expect(catalog.view('owner', 'device-c', connection)).toEqual({ state: 'unknown', stale: true });
    expect(Object.keys(JSON.parse(await fs.readFile(file, 'utf8')).devices)).toHaveLength(3);
    expect(await bindings.getUserDevices('owner')).toHaveLength(3);
  });

  it('bounds pending and unavailable observations and releases expired capacity', async () => {
    catalog = new DeviceThreadCatalogStore(file, store.metadataAuthority, { now: () => now, perUser: 1, global: 1 });
    await catalog.initialize();
    const first = begin(catalog);
    expect(begin(catalog, 'device-b')).toBeUndefined();
    now += 2000;
    const second = begin(catalog, 'device-b'); expect(second).toBeDefined();
    catalog.unavailable(second);
    expect(catalog.view('owner', 'device-a', connection).state).toBe('unknown');
    expect(await catalog.accept(first, threads)).toBe(false);
  });

  it('preserves unknown disk fields but excludes arbitrary network payloads from new summaries', async () => {
    await catalog.accept(begin(catalog), threads.map(item => ({ ...item, history: 'synthetic-extra' })));
    const raw = JSON.parse(await fs.readFile(file, 'utf8')), key = metadataKey('owner', 'device-a');
    expect(raw.devices[key].threads[0].history).toBeUndefined();
    raw.futureRoot = { supported: true }; raw.devices[key].futureEntry = 1; raw.devices[key].threads[0].futureSummary = 2;
    await fs.writeFile(file, JSON.stringify(raw)); await catalog.initialize();
    await catalog.accept(begin(catalog), [threads[0]]);
    const after = JSON.parse(await fs.readFile(file, 'utf8'));
    expect(after.futureRoot).toEqual(raw.futureRoot); expect(after.devices[key].futureEntry).toBe(1);
    expect(after.devices[key].threads[0].futureSummary).toBe(2);
  });

  it('preserves corrupt bytes and degrades without affecting authoritative bindings', async () => {
    await fs.writeFile(file, '{broken'); expect(await catalog.initialize()).toBe(false);
    expect(await catalog.accept(begin(catalog), threads)).toBe(false);
    expect(await fs.readFile(file, 'utf8')).toBe('{broken');
    expect(catalog.view('owner', 'device-a', connection)).toEqual({ state: 'unavailable', stale: true });
    expect(await bindings.switchActiveDevice('owner', 'device-b')).toBe(true);
  });

  it('fences uncertain replacements and recovers only through explicit initialization', async () => {
    await catalog.accept(begin(catalog), threads);
    vi.spyOn(durable, 'syncDirectory').mockRejectedValueOnce(new Error('Synthetic uncertain replacement'));
    expect(await catalog.accept(begin(catalog), [threads[0]])).toBe(false);
    expect(catalog.available).toBe(false);
    expect(catalog.view('owner', 'device-a', connection).threads).toBeUndefined();
    expect(await catalog.accept(begin(catalog), threads)).toBe(false);
    vi.restoreAllMocks(); expect(await catalog.initialize()).toBe(true);
    expect(catalog.view('owner', 'device-a', connection)).toMatchObject({ state: 'unknown', stale: true, threads: [threads[0]] });
  });
});
