import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { JsonStore } from '../src/storage/JsonStore';
import { BindingManager } from '../src/binding/BindingManager';
import { DevicePresentationStore } from '../src/storage/DevicePresentationStore';
import { escapeDeviceLabel, isDeviceLabel, validateDeviceLabel } from '../src/binding/DeviceLabels';
import { metadataKey } from '../src/storage/DeviceMetadata';
import * as durable from '../src/output/Durable';

describe('DevicePresentationStore', () => {
  let root: string, file: string, store: JsonStore, bindings: BindingManager, display: DevicePresentationStore;
  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'device-display-')));
    vi.spyOn(os, 'homedir').mockReturnValue(root);
    store = new JsonStore(path.join(root, 'bindings.json'), 0); await store.initialize();
    bindings = new BindingManager(store);
    await bindings.bindUser('owner', 'device-a', 'Device');
    await bindings.bindUser('owner', 'device-b', 'Unknown Device');
    file = path.join(root, 'device-presentation.json');
    display = new DevicePresentationStore(file, store.metadataAuthority);
    expect(await display.initialize()).toBe(true);
  });
  afterEach(async () => {
    vi.restoreAllMocks(); await store.flush().catch(() => undefined); await fs.rm(root, { recursive: true, force: true });
  });
  const lifetime = (store: JsonStore, device = 'device-a') => store.getBindingLifetime('owner', device, 'schedule')!;

  it('does not rewrite repeated hostnames, including concurrently queued registrations', async () => {
    await display.allocateBindings();
    const rename = vi.spyOn(fs, 'rename');
    const proof = { authenticatedOwner: 'owner', registrationId: 'key', current: () => true };
    expect(await Promise.all([1, 2, 3].map(() => display.recordHostname(lifetime(store), 'my-box.local', proof))))
      .toEqual([true, false, false]);
    expect(rename).toHaveBeenCalledTimes(1);
    expect(display.label('owner', 'device-a', 'plain')).toBe('my-box.local');
  });

  it('limits duplicate-name lookup to the owner and returns isolated metadata copies', async () => {
    await bindings.bindUser('other', 'other-device', 'Workstation');
    await display.allocateBindings(); await display.setAlias(lifetime(store), 'Workstation');
    const listing = vi.spyOn(store.metadataAuthority, 'bindings');
    const copy = display.get('owner', 'device-a')!; copy.alias = 'External mutation';
    expect(display.label('owner', 'device-a')).toBe('Workstation');
    expect(listing).toHaveBeenCalledWith('owner');
    expect(store.metadataAuthority.bindings('owner').map(item => item.deviceId)).toEqual(['device-a', 'device-b']);
    expect(store.metadataAuthority.bindings('unknown')).toEqual([]);
  });

  it('allocates offline bindings once, renders without writes, and restores aliases and suffixes', async () => {
    expect(display.label('owner', 'device-a')).toContain('metadata unavailable');
    expect(await display.allocateBindings()).toBe(true);
    const a = display.get('owner', 'device-a')!;
    expect(a.suffix).toMatch(/^[a-f0-9]{12}$/);
    expect(a.suffix).not.toBe(display.get('owner', 'device-b')!.suffix);
    await display.setAlias(lifetime(store), 'Workstation');
    const write = vi.spyOn(fs, 'open');
    expect(display.label('owner', 'device-a')).toBe('Workstation');
    expect(display.resolveSelector('owner', a.suffix)).toBe('device-a');
    expect(display.resolveSelector('owner', 'device-a')).toBe('device-a');
    expect(display.resolveSelector('other-owner', a.suffix)).toBeUndefined();
    expect(display.resolveSelector('owner', 'Workstation')).toBeUndefined();
    expect(write).not.toHaveBeenCalled();
    const restored = new DevicePresentationStore(file, store.metadataAuthority); await restored.initialize();
    expect(restored.get('owner', 'device-a')).toMatchObject({ suffix: a.suffix, alias: 'Workstation' });
    await restored.setAlias(lifetime(store), null);
    expect(restored.label('owner', 'device-a')).toBe(`Device ${a.suffix}`);
  });

  it('extends only new colliding suffixes, including a full digest collision', async () => {
    display = new DevicePresentationStore(file, store.metadataAuthority, () => 'a'.repeat(64));
    await display.initialize();
    for (let n = 0; n < 15; n++) await bindings.bindUser('owner', `collision-${n}`, 'Device');
    await display.allocateBindings();
    expect(display.get('owner', 'device-a')?.suffix).toBe('a'.repeat(12));
    expect(display.get('owner', 'device-b')?.suffix).toBe('a'.repeat(16));
    const values = (await bindings.getUserDevices('owner')).map(d => display.get('owner', d.deviceId)!.suffix);
    expect(new Set(values).size).toBe(values.length);
    expect(values).toContain('a'.repeat(64) + '-1');
    expect(await display.allocateBindings()).toBe(true);
    expect(display.get('owner', 'device-a')?.suffix).toBe('a'.repeat(12));
  });

  it('preserves meaningful names on enrollment and the original binding-request metadata', async () => {
    await bindings.bindUser('owner', 'named', 'Existing Name');
    const code = await bindings.generateBindingCode('named', 'Reported Host', 'synthetic-public-key');
    expect(code.deviceName).toBe('Reported Host');
    await bindings.redeemBindingCode('owner', code.code, 'Device', async () => {});
    expect((await bindings.getUserDevices('owner')).find(d => d.deviceId === 'named')?.deviceName).toBe('Existing Name');
    const fresh = await bindings.generateBindingCode('fresh', 'Original Host');
    await bindings.redeemBindingCode('owner', fresh.code, 'Device');
    expect((await bindings.getUserDevices('owner')).find(d => d.deviceId === 'fresh')?.deviceName).toBe('Original Host');
    expect((await bindings.generateBindingCode('invalid', 'bad\nlabel')).deviceName).toBeUndefined();
  });

  it('requires current key authentication for hostnames and never changes epochs or explicit aliases', async () => {
    await display.allocateBindings();
    const before = lifetime(store), card = store.getCardThreadEpoch('owner', 'device-a');
    await display.setAlias(before, 'Alias');
    expect(await display.recordHostname(before, 'Host', { authenticatedOwner: 'other', registrationId: 'key', current: () => true })).toBe(false);
    expect(await display.recordHostname(before, 'Host', { authenticatedOwner: 'owner', registrationId: '', current: () => true })).toBe(false);
    expect(await display.recordHostname(before, 'Host', { authenticatedOwner: 'owner', registrationId: 'key', current: () => false })).toBe(false);
    expect(await display.recordHostname(before, 'Host', { authenticatedOwner: 'owner', registrationId: 'key', current: () => true })).toBe(true);
    expect(display.label('owner', 'device-a')).toBe('Alias');
    await display.setAlias(before, null);
    expect(display.label('owner', 'device-a')).toBe('Host');
    expect(lifetime(store)).toEqual(before); expect(store.getCardThreadEpoch('owner', 'device-a')).toBe(card);
    await display.setAlias(before, 'Alias');
    await store.invalidateDeviceCards('device-a');
    expect(display.get('owner', 'device-a')?.alias).toBe('Alias');
    expect(lifetime(store)).toEqual(before);
  });

  it('rechecks hostname proof before rename and leaves the last durable value intact', async () => {
    await display.allocateBindings(); let current = true;
    const open = fs.open.bind(fs);
    vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      const handle = await open(...args);
      if (String(args[0]).endsWith('.tmp')) current = false;
      return handle;
    });
    expect(await display.recordHostname(lifetime(store), 'Stale', { authenticatedOwner: 'owner', registrationId: 'key', current: () => current })).toBe(false);
    expect(display.get('owner', 'device-a')?.hostname).toBeUndefined();
    expect((await fs.readdir(root)).some(name => name.endsWith('.tmp'))).toBe(false);
  });

  it('disambiguates duplicate labels and escapes legacy markup', async () => {
    await display.allocateBindings();
    await display.setAlias(lifetime(store), 'Same *name*');
    await display.setAlias(lifetime(store, 'device-b'), 'Same *name*');
    expect(display.label('owner', 'device-a')).toContain(display.get('owner', 'device-a')!.suffix);
    expect(display.label('owner', 'device-a')).toContain('\\*name\\*');
    expect(display.label('owner', 'device-a', 'plain')).toBe(`Same *name* (${display.get('owner', 'device-a')!.suffix})`);
    expect(escapeDeviceLabel('<at id="all">[click](url)\n')).not.toContain('<at');
    expect(escapeDeviceLabel('x\u202ey')).toBe('x\ufffdy');
  });

  it('abandons startup allocation when a captured binding lifetime changes before rename', async () => {
    const authority = { ...store.metadataAuthority, lifetime: vi.fn(store.metadataAuthority.lifetime) };
    display = new DevicePresentationStore(file, authority); await display.initialize();
    const open = fs.open.bind(fs);
    vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      const handle = await open(...args);
      if (String(args[0]).endsWith('.tmp')) authority.lifetime.mockReturnValue(undefined);
      return handle;
    });
    expect(await display.allocateBindings()).toBe(false);
    await expect(fs.readFile(file, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    expect(display.available).toBe(true);
  });

  it.each(['', '   ', 'x\n', 'x\t', '\u202eabc', '\u2066abc', 'a'.repeat(49), '\ud800'])(
    'rejects an invalid plain label %j', value => {
      expect(isDeviceLabel(value)).toBe(false); expect(() => validateDeviceLabel(value)).toThrow();
    });
  it('counts Unicode code points rather than UTF-16 code units', () => {
    expect(validateDeviceLabel('\u{1f680}'.repeat(48))).toHaveLength(96);
  });

  it('caps recent routes and checks each target lifetime even when cleanup fails', async () => {
    await display.allocateBindings(); const old = lifetime(store);
    await display.setAlias(old, 'Old alias');
    for (let n = 0; n < 22; n++) await display.recordRecent(old, `thread-${n}`);
    await display.recordRecent(lifetime(store, 'device-b'), 'other');
    expect(display.recent('owner')).toHaveLength(20);
    await bindings.unbindDevice('owner', 'device-a');
    expect(display.get('owner', 'device-a')).toBeUndefined();
    expect(display.recent('owner').map(r => r.deviceId)).toEqual(['device-b']);
    await bindings.bindUser('owner', 'device-a', 'Device');
    expect(await display.setAlias(old, 'Late alias')).toBe(false);
    expect(display.get('owner', 'device-a')).toBeUndefined();
    await display.allocateBinding('owner', 'device-a');
    expect(display.get('owner', 'device-a')?.alias).toBeUndefined();
    await display.prune();
  });

  it('preserves unknown root and record fields through concurrent mutations and restart', async () => {
    await display.allocateBindings();
    const raw = JSON.parse(await fs.readFile(file, 'utf8'));raw.future = { keep: true };
    raw.devices[metadataKey('owner', 'device-a')].future = ['kept'];
    await fs.writeFile(file, JSON.stringify(raw)); await display.initialize();
    await Promise.all([display.setAlias(lifetime(store), 'A'), display.setAlias(lifetime(store, 'device-b'), 'B'), bindings.selectDeviceThread('owner', 'device-b', 'thread')]);
    const saved = JSON.parse(await fs.readFile(file, 'utf8'));
    expect(saved.future).toEqual({ keep: true });expect(saved.devices[metadataKey('owner', 'device-a')].future).toEqual(['kept']);
    expect(display.label('owner', 'device-b')).toBe('B');
  });

  it('preserves corrupt files, degrades rendering and isolates optional failures from bindings', async () => {
    await fs.writeFile(file, '{broken'); expect(await display.initialize()).toBe(false);
    expect(await display.allocateBindings()).toBe(false);expect(await display.allocateBinding('owner', 'device-a')).toBe(false);
    await expect(display.setAlias(lifetime(store), 'Alias')).rejects.toThrow('unavailable');
    expect(display.label('owner', 'device-a')).toContain('metadata unavailable');
    expect(await fs.readFile(file, 'utf8')).toBe('{broken');
    expect(await bindings.switchActiveDevice('owner', 'device-b')).toBe(true);
  });

  it.each(['duplicate suffix', 'invalid suffix', 'invalid alias'])(
    'preserves a syntactically valid sidecar containing %s', async scenario => {
      await display.allocateBindings();
      const raw = JSON.parse(await fs.readFile(file, 'utf8'));
      const a = raw.devices[metadataKey('owner', 'device-a')], b = raw.devices[metadataKey('owner', 'device-b')];
      if (scenario === 'duplicate suffix') b.suffix = a.suffix;
      else if (scenario === 'invalid suffix') a.suffix = 'not-a-digest';
      else a.alias = '\u202espoof';
      const bytes = JSON.stringify(raw); await fs.writeFile(file, bytes);
      expect(await display.initialize()).toBe(false); expect(await display.allocateBindings()).toBe(false);
      expect(await fs.readFile(file, 'utf8')).toBe(bytes);
    });

  it('fences uncertain replacement until explicit reinitialization reconciles the disk', async () => {
    await display.allocateBindings();
    const sync = vi.spyOn(durable, 'syncDirectory').mockRejectedValueOnce(new Error('Synthetic sync failure'));
    await expect(display.setAlias(lifetime(store), 'Persisted but uncertain')).rejects.toThrow('uncertain');
    expect(display.get('owner', 'device-a')).toBeUndefined();
    await expect(display.setAlias(lifetime(store), 'Retry')).rejects.toThrow('uncertain');
    sync.mockRestore(); expect(await display.initialize()).toBe(true);
    expect(display.get('owner', 'device-a')?.alias).toBe('Persisted but uncertain');
  });

  it('supports Windows rename retries without directory fsync and preserves pre-rename failures', async () => {
    await display.allocateBindings(); const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const rename = fs.rename.bind(fs); let calls = 0;
    vi.spyOn(fs, 'rename').mockImplementation(async (...args) => {
      if (++calls < 3) throw Object.assign(new Error('Synthetic lock'), { code: 'EPERM' });
      return rename(...args);
    });
    try {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      expect(await display.setAlias(lifetime(store), 'Windows alias')).toBe(true);expect(calls).toBe(3);
    } finally { Object.defineProperty(process, 'platform', platform); }
    const bytes = await fs.readFile(file, 'utf8');
    vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('Synthetic pre-rename failure'));
    await expect(display.setAlias(lifetime(store), 'Not committed')).rejects.toThrow();
    expect(await fs.readFile(file, 'utf8')).toBe(bytes);
    expect(display.available).toBe(false);
  });
});
