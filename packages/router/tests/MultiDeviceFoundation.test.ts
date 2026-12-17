import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { JsonStore } from '../src/storage/JsonStore';
import { BindingManager } from '../src/binding/BindingManager';
import { ThreadSelectionManager } from '../src/binding/ThreadSelectionManager';
import { parseStoreData, reconcileCardThreads } from './fixtures/PriorBindingReader';

describe('multi-device foundation durability and compatibility', () => {
  let root: string, file: string, store: JsonStore, bindings: BindingManager;
  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'multi-device-foundation-')));
    vi.spyOn(os, 'homedir').mockReturnValue(root);
    file = path.join(root, 'bindings.json'); store = new JsonStore(file, 0); await store.initialize();
    bindings = new BindingManager(store);
    await bindings.bindUser('owner', 'device-a', 'Alpha'); await bindings.bindUser('owner', 'device-b', 'Beta');
  });
  afterEach(async () => {
    vi.restoreAllMocks(); await store.flush().catch(() => undefined); await fs.rm(root, { recursive: true, force: true });
  });

  it('commits both route components in exactly one snapshot and exposes neither before durability', async () => {
    const rename = fs.rename.bind(fs); let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const spy = vi.spyOn(fs, 'rename').mockImplementation(async (...args) => { entered(); await gate; return rename(...args); });
    const beforeEpoch = store.getCardThreadEpoch('owner', 'device-b');
    const selecting = bindings.selectDeviceThread('owner', 'device-b', 'chosen-thread');
    await started;
    expect((await bindings.getActiveDevice('owner'))?.deviceId).toBe('device-a');
    expect(store.getDeviceThreadSelection('owner', 'device-b')).toEqual({ status: 'none' });
    release(); expect(await selecting).toBe(true); expect(spy).toHaveBeenCalledTimes(1);
    const persisted = JSON.parse(await fs.readFile(file, 'utf8'));
    expect(persisted.userBindings.owner.activeDeviceId).toBe('device-b');
    expect(persisted.userBindings.owner.devices).toMatchObject([
      { deviceId: 'device-a', isActive: false }, { deviceId: 'device-b', isActive: true, selectedThreadId: 'chosen-thread' },
    ]);
    expect(store.getCardThreadEpoch('owner', 'device-b')).toBe(beforeEpoch);
  });

  it.each(['switch', 'unbind', 'last-unbind'] as const)('drains pending writes and immediately commits %s despite a long debounce', async action => {
    store = new JsonStore(file, 60_000); await store.initialize(); bindings = new BindingManager(store);
    const pending = store.setBindingCode('pending', { code: 'pending', deviceId: 'device-a', createdAt: Date.now(), expiresAt: Date.now() + 60_000 });
    if (action === 'switch') expect(await bindings.switchActiveDevice('owner', 'device-b')).toBe(true);
    else if (action === 'unbind') expect(await bindings.unbindDevice('owner', 'device-a')).toBe(true);
    else {
      expect(await bindings.unbindDevice('owner', 'device-b')).toBe(true);
      expect(await bindings.unbindDevice('owner', 'device-a')).toBe(true);
    }
    await pending;
    const restored = new JsonStore(file, 0); await restored.initialize();
    expect(await restored.getBindingCode('pending')).toBeDefined();
    if (action === 'switch') expect(restored.getUserBinding('owner')?.activeDeviceId).toBe('device-b');
    else expect(restored.getUserByDeviceId('device-a')).toBeNull();
    if (action === 'last-unbind') expect(restored.getUserBinding('owner')).toBeNull();
    await restored.flush();
  });

  it.each(['select', 'switch', 'unbind', 'last-unbind'] as const)('preserves the entire authority snapshot when %s fails before replacement', async action => {
    if (action === 'last-unbind') await bindings.unbindDevice('owner', 'device-b');
    const before = await fs.readFile(file, 'utf8');
    vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('Synthetic rename failure'));
    const operation = action === 'select' ? bindings.selectDeviceThread('owner', 'device-b', 'new-thread')
      : action === 'switch' ? bindings.switchActiveDevice('owner', 'device-b')
      : bindings.unbindDevice('owner', 'device-a');
    await expect(operation).rejects.toThrow('Synthetic rename failure');
    expect(await fs.readFile(file, 'utf8')).toBe(before);
    expect((await bindings.getActiveDevice('owner'))?.deviceId).toBe('device-a');
    expect(store.getDeviceThreadSelection('owner', 'device-b').status).toBe('none');
    expect(store.getUserByDeviceId('device-a')).toBe('owner');
  });

  // Windows deliberately omits directory fsync; this injects a POSIX-only durability failure.
  it.skipIf(process.platform === 'win32')('fences all authority after an uncertain atomic route replacement', async () => {
    const open = fs.open.bind(fs);
    vi.spyOn(fs, 'open').mockImplementation(async (filename, flags, mode) => {
      if (filename === root && flags === 'r') throw new Error('Synthetic sync failure');
      return open(filename, flags, mode);
    });
    await expect(bindings.selectDeviceThread('owner', 'device-b', 'committed-thread')).rejects.toThrow('uncertain');
    expect(() => store.getBindingLifetime('owner', 'device-b', 'card')).toThrow('uncertain');
    await expect(bindings.switchActiveDevice('owner', 'device-a')).rejects.toThrow('uncertain');
    vi.restoreAllMocks();
    const fresh = new JsonStore(file, 0); await fresh.initialize();
    expect(fresh.getUserBinding('owner')?.activeDeviceId).toBe('device-b');
    expect(fresh.getDeviceThreadSelection('owner', 'device-b')).toEqual({ status: 'valid', threadId: 'committed-thread' });
    await fresh.flush();
  });

  it('compares the per-device selection when deletion waits behind a newer selection', async () => {
    await bindings.selectDeviceThread('owner', 'device-b', 'old-thread');
    const rename = fs.rename.bind(fs); let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    vi.spyOn(fs, 'rename').mockImplementationOnce(async (...args) => { entered(); await gate; return rename(...args); });
    const selecting = bindings.selectDeviceThread('owner', 'device-b', 'new-thread'); await started;
    const clearing = bindings.clearThreadSelection('owner', 'device-b', 'old-thread');
    release(); await selecting; expect(await clearing).toBe(false);
    expect(store.getDeviceThreadSelection('owner', 'device-b')).toEqual({ status: 'valid', threadId: 'new-thread' });
  });

  it('does not reuse a cached display name across an unbind and same-ID rebind', async () => {
    const selections = new ThreadSelectionManager(bindings, { names: () => undefined });
    await selections.select('owner', 'device-a', 'reused-id', 'Old Name');
    await bindings.unbindDevice('owner', 'device-a'); await bindings.bindUser('owner', 'device-a', 'Alpha');
    await selections.completeNew(selections.beginIntent('owner', 'device-a'), 'reused-id');
    expect(await selections.resolve('owner', 'device-a')).toEqual({ threadId: 'reused-id', threadName: 'reused-id' });
  });

  it('loads new snapshots with the frozen old v1 reader and preserves unknown fields and schedule epochs', async () => {
    await bindings.generateBindingCode('fresh', 'Request Name');
    const raw = JSON.parse(await fs.readFile(file, 'utf8'));
    raw.futureRoot = { retain: true }; raw.userBindings.owner.futureBinding = 1;
    raw.userBindings.owner.devices[0].futureDevice = 2; raw.cardThreads.futureState = 3;
    raw.cardThreads.generations['device-a'].futureGeneration = 4;
    await fs.writeFile(file, JSON.stringify(raw));
    store = new JsonStore(file, 0); await store.initialize(); bindings = new BindingManager(store);
    const scheduleEpoch = store.getCardThreadEpoch('owner', 'device-a', 'schedule');
    await store.invalidateDeviceCards('device-a');
    await bindings.selectDeviceThread('owner', 'device-a', 'thread-a');
    await bindings.selectDeviceThread('owner', 'device-b', 'thread-b');
    const saved = await fs.readFile(file, 'utf8'), parsed = parseStoreData(saved, 1);
    expect(parsed.kind).toBe('current'); if (parsed.kind !== 'current') throw new Error('Unexpected legacy snapshot');
    const priorCards = reconcileCardThreads(parsed.data.cardThreads, parsed.data.userBindings, parsed.data.deviceToUserMap);
    expect(priorCards.version).toBe(1);
    expect(priorCards.generations['device-a'].scheduleEpoch).toBe(scheduleEpoch);
    expect(parsed.data.userBindings.owner.activeDeviceId).toBe('device-b');
    expect(parsed.data.userBindings.owner.devices.map(device => device.selectedThreadId)).toEqual(['thread-a', 'thread-b']);
    expect(Object.values(parsed.data.bindingCodes)[0].deviceName).toBe('Request Name');
    const after = JSON.parse(saved);
    expect(after.futureRoot).toEqual({ retain: true }); expect(after.userBindings.owner.futureBinding).toBe(1);
    expect(after.userBindings.owner.devices[0].futureDevice).toBe(2); expect(after.cardThreads.futureState).toBe(3);
    expect(after.cardThreads.generations['device-a'].futureGeneration).toBe(4);
    expect(store.getCardThreadEpoch('owner', 'device-a', 'card')).not.toBe(scheduleEpoch);
  });
});
