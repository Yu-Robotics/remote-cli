import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { JsonStore } from '../src/storage/JsonStore';
import { BindingManager } from '../src/binding/BindingManager';
import { DevicePicker, devicePickerLabel } from '../src/feishu/DevicePicker';

function buttons(value: any): any[] {
  if (!value || typeof value !== 'object') return [];
  return [...(value.tag === 'button' ? [value] : []), ...Object.values(value).flatMap(child =>
    Array.isArray(child) ? child.flatMap(buttons) : buttons(child))];
}
const value = (button: any) => button.behaviors[0].value;

describe('DevicePicker with real binding persistence', () => {
  let root: string, store: JsonStore, bindings: BindingManager, picker: DevicePicker;
  let create: any, patch: any, notify: any, beginSwitch: any, switched: any;
  let online: Map<string, object>, rendered: Map<string, any[]>;
  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'device-picker-')));
    vi.spyOn(os, 'homedir').mockReturnValue(root);
    store = new JsonStore(path.join(root, 'bindings.json'), 0); await store.initialize();
    bindings = new BindingManager(store);
    await bindings.bindUser('owner', 'a', 'Laptop'); await bindings.bindUser('owner', 'b', 'Workstation');
    online = new Map([['a', {}], ['b', {}]]); rendered = new Map(); let number = 0;
    create = vi.fn(async (_owner: string, elements: any[]) => { const id = `card-${++number}`; rendered.set(id, elements); return id; });
    patch = vi.fn(async (id: string, elements: any[]) => { rendered.set(id, elements); return true; });
    notify = vi.fn(async () => true); beginSwitch = vi.fn(); switched = vi.fn(async () => {});
    picker = new DevicePicker({ bindings, connection: id => online.get(id), create, patch, notify, beginSwitch, switched });
  });
  afterEach(async () => {
    await picker.stop(); await store.flush().catch(() => {}); vi.restoreAllMocks(); vi.useRealTimers();
    await fs.rm(root, { recursive: true, force: true });
  });
  const offered = (label: string, id = 'card-1') => {
    if (label === 'Switch') {
      // Model an already offered pre-upgrade control; production render must never create one.
      const card = [...(picker as any).cards.values()].find((item: any) => item.id === id) as any;
      const deviceId = store.getUserBinding('owner')?.activeDeviceId === 'a' ? 'b' : 'a';
      const op = `legacy-${card.revision}-${deviceId}`;
      card.offers.set(op, { deviceId });
      return { action: 'device_picker', id: card.token, rev: card.revision, op };
    }
    return value(buttons(rendered.get(id)).find(button => button.text.content === label && !button.disabled));
  };
  const click = (label: string, id = 'card-1') => picker.click('owner', id, offered(label, id));

  it('shows offline current selection, safe distinct names and exact ID details without requiring a CLI capability', async () => {
    online.delete('a'); await picker.open('owner');
    const body = JSON.stringify(rendered.get('card-1'));
    expect(body).toContain('Laptop'); expect(body).toContain('Offline'); expect(body).toContain('ID: a');
    expect(body).toContain('✓ Laptop'); expect(body).toContain('Selected');
    expect(buttons(rendered.get('card-1')).map(b => b.text.content)).toEqual(['Refresh', 'All devices & threads']);
    expect(value(buttons(rendered.get('card-1'))[1])).toEqual({ action: 'thread_manager_open' });
    const card = [...(picker as any).cards.values()][0] as any;
    expect([...card.offers.values()]).toEqual([{ page: 0 }]);
    const base = (await bindings.getUserDevices('owner'))[0];
    const labels = ['Device', 'Unknown Device', '', 'Laptop', 'Laptop'].map((deviceName, i) => devicePickerLabel({ ...base, deviceId: `unique-${i}`, deviceName }));
    expect(new Set(labels).size).toBe(5); expect(labels[0]).toMatch(/^Device · [a-f0-9]{12}$/);
    await bindings.bindUser('markup', 'tag-id', '<at id=all>**Name**\n'); await picker.open('markup');
    const safe = JSON.stringify(create.mock.calls.at(-1)[1]);
    expect(safe).not.toContain('<at id=all>'); expect(safe).toContain('&lt;at');
  });

  it('does not turn forged device targets or unknown old callbacks into a switch', async () => {
    await picker.open('owner');
    const refresh = offered('Refresh');
    await picker.click('owner', 'card-1', { ...refresh, deviceId: 'b' });
    await expect(picker.click('owner', 'old-card', { ...refresh, op: 'old-switch' })).rejects.toThrow('expired');
    expect(store.getUserBinding('owner')?.activeDeviceId).toBe('a');
    expect(beginSwitch).not.toHaveBeenCalled(); expect(switched).not.toHaveBeenCalled();
    expect(buttons(rendered.get('card-1')).some(button => ['Switch', 'Selected'].includes(button.text.content))).toBe(false);
  });

  it('opens empty and single-device pickers and paginates five rows at a time', async () => {
    await picker.open('empty'); expect(JSON.stringify(rendered.get('card-1'))).toContain('No devices bound');
    await bindings.bindUser('single', 'one', 'Only'); await picker.open('single');
    expect(buttons(rendered.get('card-2')).filter(b => b.text.content === 'Switch')).toHaveLength(0);
    for (let i = 0; i < 10; i++) await bindings.bindUser('owner', `extra-${i}`, 'Device');
    await picker.open('owner');
    expect(JSON.stringify(rendered.get('card-3'))).toContain('Page 1 / 3');
    expect(rendered.get('card-3')!.filter(e => e.content?.includes('ID: '))).toHaveLength(5);
    expect(buttons(rendered.get('card-3')).some(b => ['Selected', 'Switch'].includes(b.text.content))).toBe(false);
    await click('Next', 'card-3'); expect(JSON.stringify(rendered.get('card-3'))).toContain('Page 2 / 3');
    await click('Next', 'card-3'); expect(JSON.stringify(rendered.get('card-3'))).toContain('Page 3 / 3');
    await click('Previous', 'card-3'); expect(JSON.stringify(rendered.get('card-3'))).toContain('Page 2 / 3');
    expect(beginSwitch).not.toHaveBeenCalled();
  });

  it('switches back on its own card, expires other pickers, and preserves historical reply authority', async () => {
    const epochA = bindings.getCardThreadEpoch('owner', 'a'), epochB = bindings.getCardThreadEpoch('owner', 'b');
    await store.setCardThread('old-result', { openId: 'owner', deviceId: 'a', threadId: 'thread', epoch: epochA, expiresAt: Date.now() + 60000 });
    await picker.open('owner'); await picker.open('owner');
    const other = offered('Switch', 'card-2');
    expect(await click('Switch')).toContain('Selected Workstation');
    expect((await bindings.getActiveDevice('owner'))?.deviceId).toBe('b');
    expect(bindings.getCardThreadEpoch('owner', 'a')).toBe(epochA);
    expect(bindings.getCardThreadEpoch('owner', 'b')).toBe(epochB);
    expect(store.getCardThread('old-result')).toMatchObject({ deviceId: 'a', threadId: 'thread', epoch: epochA });
    await expect(picker.click('owner', 'card-2', other)).rejects.toThrow('expired');
    expect(await click('Switch')).toContain('Selected Laptop');
    expect((await bindings.getActiveDevice('owner'))?.deviceId).toBe('a');
    expect(beginSwitch.mock.calls).toEqual([['owner', 'b'], ['owner', 'a']]);
    expect(switched.mock.calls).toEqual([['owner', 'a', 'b'], ['owner', 'b', 'a']]);
    expect(JSON.stringify(rendered.get('card-1'))).toContain('✓ Laptop');
    const restored = new JsonStore(path.join(root, 'bindings.json'), 0); await restored.initialize();
    expect(restored.getUserBinding('owner')?.activeDeviceId).toBe('a'); await restored.flush();
  });

  it.each(['device', 'thread'])('rejects stale picker authority after an external %s ABA selection', async kind => {
    await picker.open('owner'); const action = offered('Switch');
    const revision = store.getSelectionRevision('owner');
    if (kind === 'device') {
      await bindings.switchActiveDevice('owner', 'b'); await bindings.switchActiveDevice('owner', 'a');
    } else {
      await bindings.selectDeviceThread('owner', 'a', 'one'); await bindings.selectDeviceThread('owner', 'a', 'two');
    }
    expect(store.getSelectionRevision('owner')).toBeGreaterThan(revision);
    await expect(picker.click('owner', 'card-1', action)).rejects.toThrow('expired');
    expect(beginSwitch).not.toHaveBeenCalled();
  });

  it('uses the shared plain alias resolver and escapes exactly once', async () => {
    (picker as any).deps.label = () => 'Studio <north>';
    await picker.open('owner');
    expect(JSON.stringify(rendered.get('card-1'))).toContain('Studio &lt;north&gt;');
    expect(JSON.stringify(rendered.get('card-1'))).not.toContain('&amp;lt;');
  });

  it('does not advance selection authority on a failed durable write', async () => {
    const revision = store.getSelectionRevision('owner');
    vi.spyOn(store as any, 'writeSnapshot').mockRejectedValueOnce(new Error('Synthetic disk failure'));
    await expect(bindings.switchActiveDevice('owner', 'b')).rejects.toThrow('Synthetic disk failure');
    expect(store.getSelectionRevision('owner')).toBe(revision);
    expect(store.getUserBinding('owner')?.activeDeviceId).toBe('a');
  });

  it.each(['actor', 'card', 'token', 'revision', 'operation', 'malformed', 'expired'])(
    'rejects %s callbacks before intent or mutation', async scenario => {
      await picker.open('owner'); let action: any = offered('Switch'); let owner = 'owner', card = 'card-1';
      if (scenario === 'actor') owner = 'foreign';
      if (scenario === 'card') card = 'forwarded';
      if (scenario === 'token') action = { ...action, id: 'forged', deviceId: 'b' };
      if (scenario === 'revision') action = { ...action, rev: -1 };
      if (scenario === 'operation') action = { ...action, op: 'b' };
      if (scenario === 'malformed') action = null;
      if (scenario === 'expired') vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3600001);
      await expect(picker.click(owner, card, action)).rejects.toThrow('expired');
      expect(beginSwitch).not.toHaveBeenCalled(); expect((await bindings.getActiveDevice('owner'))?.deviceId).toBe('a');
    });

  it.each(['unbind', 'rebind', 'revoke', 'external-switch'])(
    'cannot resurrect authority after %s, including Refresh', async scenario => {
      await picker.open('owner'); const action = offered('Switch'), refresh = offered('Refresh');
      if (scenario === 'unbind' || scenario === 'rebind') await bindings.unbindDevice('owner', 'b');
      if (scenario === 'rebind') await bindings.bindUser('owner', 'b', 'New binding');
      if (scenario === 'revoke') await bindings.invalidateDeviceCards('b');
      if (scenario === 'external-switch') await bindings.switchActiveDevice('owner', 'b');
      await expect(picker.click('owner', 'card-1', refresh)).rejects.toThrow('expired');
      await expect(picker.click('owner', 'card-1', action)).rejects.toThrow('expired');
      expect(beginSwitch).not.toHaveBeenCalled();
    });

  it('refreshes online status without changing authority and rejects offline switches', async () => {
    await picker.open('owner'); const original = offered('Switch'); online.delete('b');
    await click('Refresh');
    expect(JSON.stringify(rendered.get('card-1'))).toContain('Offline');
    expect(buttons(rendered.get('card-1')).some(b => b.text.content === 'Switch')).toBe(false);
    await expect(picker.click('owner', 'card-1', original)).rejects.toThrow('expired');
    online.set('b', {}); await click('Refresh'); const action = offered('Switch'); online.delete('b');
    expect((await picker.callback('owner', 'card-1', action)).toast).toEqual({ type: 'error', content: 'Device is offline. Refresh after reconnecting.' });
    expect(beginSwitch).not.toHaveBeenCalled();
    online.set('b', {}); await click('Refresh'); await expect(click('Switch')).resolves.toContain('Selected Workstation');
  });

  it.each(['offline', 'replacement', 'revoked'])(
    'rechecks %s inside the delayed store FIFO before reserving intent', async scenario => {
      await picker.open('owner');
      const original = (store as any).commitQueued.bind(store); let release!: () => void;
      const backgroundError = vi.spyOn(console, 'error');
      vi.spyOn(store as any, 'commitQueued').mockImplementationOnce(async (draft: any) => {
        await new Promise<void>(resolve => { release = resolve; }); return original(draft);
      });
      const work = click('Switch').catch(error => error);
      await vi.waitFor(() => expect(release).toBeDefined());
      if (scenario === 'offline') online.delete('b');
      if (scenario === 'replacement') online.set('b', {});
      if (scenario === 'revoked') await store.invalidateDeviceCards('b');
      release(); expect(await work).toBeInstanceOf(Error);
      expect(beginSwitch).not.toHaveBeenCalled(); expect((await bindings.getActiveDevice('owner'))?.deviceId).toBe('a');
      await expect(store.flush()).resolves.toBeUndefined();
      expect(backgroundError).not.toHaveBeenCalled();
      if (scenario === 'revoked') await expect(click('Refresh')).rejects.toThrow('expired');
      else {
        online.set('b', {}); await click('Refresh');
        await expect(click('Switch')).resolves.toContain('Selected Workstation');
      }
    });

  it('rejects double/concurrent clicks and old revisions while a patch is delayed', async () => {
    await picker.open('owner'); const action = offered('Switch'); let release!: () => void;
    const real = patch.getMockImplementation(); patch.mockImplementationOnce(async (...args: any[]) => {
      await new Promise<void>(resolve => { release = resolve; }); return real(...args);
    });
    const first = picker.click('owner', 'card-1', action);
    expect((await picker.callback('owner', 'card-1', action)).toast).toEqual({ type: 'info', content: 'This card is still processing. Wait for its update.' });
    await vi.waitFor(() => expect(release).toBeDefined());
    await expect(picker.click('owner', 'card-1', action)).rejects.toThrow('processing');
    release(); await first; expect(beginSwitch).toHaveBeenCalledOnce(); expect(patch).toHaveBeenCalledOnce();
    await expect(picker.click('owner', 'card-1', action)).rejects.toThrow('expired');
    await expect(click('Switch')).resolves.toContain('Selected Laptop');
  });

  it('confirms a normal switch without debounce using the production default store delay', async () => {
    await picker.stop(); await store.flush();
    store = new JsonStore(path.join(root, 'bindings.json')); await store.initialize();
    bindings = new BindingManager(store);
    picker = new DevicePicker({ bindings, connection: id => online.get(id), create, patch, notify, beginSwitch, switched });
    await picker.open('owner');
    const realPatch = patch.getMockImplementation();
    patch.mockImplementationOnce(async (...args: any[]) => {
      await new Promise(resolve => setTimeout(resolve, 150)); return realPatch(...args);
    });
    const result = await picker.callback('owner', 'card-1', offered('Switch'));
    expect(result.toast.type).toBe('success');
    expect(notify).not.toHaveBeenCalled();
    expect(JSON.parse(await fs.readFile(path.join(root, 'bindings.json'), 'utf8')).userBindings.owner.activeDeviceId).toBe('b');
  });

  it('does not renew epochs invalidated after the switch write but before the receipt is consumed', async () => {
    await picker.open('owner');
    switched.mockImplementationOnce(async () => { await bindings.invalidateDeviceCards('a'); });
    await expect(click('Switch')).rejects.toThrow('Selection was saved');
    expect((await bindings.getActiveDevice('owner'))?.deviceId).toBe('b'); expect(patch).not.toHaveBeenCalled();
    await expect(click('Refresh')).rejects.toThrow('expired');
  });

  it('does not report an outdated selected mark after an external switch during patching', async () => {
    await picker.open('owner'); let release!: (ok: boolean) => void;
    patch.mockImplementationOnce(() => new Promise<boolean>(resolve => { release = resolve; }));
    const first = click('Switch').catch(error => error);
    await vi.waitFor(() => expect(release).toBeDefined());
    await bindings.switchActiveDevice('owner', 'a');
    release(true); expect((await first).message).toContain('could not be confirmed');
    expect((await bindings.getActiveDevice('owner'))?.deviceId).toBe('a');
    await expect(click('Refresh')).rejects.toThrow('expired');
  });

  it('admits only one of two concurrently valid picker switches', async () => {
    await picker.open('owner'); await picker.open('owner');
    const results = await Promise.allSettled([click('Switch'), click('Switch', 'card-2')]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(beginSwitch).toHaveBeenCalledOnce(); expect(patch).toHaveBeenCalledOnce();
  });

  it.each([false, 'throw'])('never reports patch failure as success (%s)', async mode => {
    await picker.open('owner');
    if (mode === false) patch.mockResolvedValueOnce(false); else patch.mockRejectedValueOnce(new Error('Synthetic patch failure'));
    const result = await picker.callback('owner', 'card-1', offered('Switch'));
    expect(result.toast.type).toBe('error'); expect((await bindings.getActiveDevice('owner'))?.deviceId).toBe('b');
    await expect(click('Refresh')).rejects.toThrow('expired');
  });

  it('retains selection on a failed write and never publishes a successful receipt', async () => {
    await picker.open('owner'); vi.spyOn(store as any, 'writeSnapshot').mockRejectedValueOnce(new Error('Synthetic disk failure'));
    await expect(click('Switch')).rejects.toThrow('Synthetic disk failure');
    expect((await bindings.getActiveDevice('owner'))?.deviceId).toBe('a'); expect(switched).not.toHaveBeenCalled(); expect(patch).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === 'win32')('keeps post-replacement uncertainty fail-closed and gives reconciliation guidance', async () => {
    await picker.open('owner');
    const open = fs.open.bind(fs);
    vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      const handle = await open(...args);
      if (args[0] === root && args[1] === 'r') vi.spyOn(handle, 'sync').mockRejectedValueOnce(new Error('Synthetic directory fsync failure'));
      return handle;
    });
    const result = await picker.callback('owner', 'card-1', offered('Switch'));
    expect(result.toast.type).toBe('error'); expect(result.toast.content).toContain('reinitialization');
    expect(() => store.getUserBinding('owner')).toThrow('uncertain');
    expect(patch).not.toHaveBeenCalled(); expect(switched).not.toHaveBeenCalled();
  });

  it.each([null, 'throw'])('falls back when creation is unconfirmed (%s)', async mode => {
    if (mode === null) create.mockResolvedValueOnce(null); else create.mockRejectedValueOnce(new Error('Synthetic send failure'));
    expect(await picker.open('owner')).toBe(false); expect((picker as any).cards.size).toBe(0);
  });

  it('bounds callbacks and sends a later outcome without repeating work', async () => {
    await picker.open('owner'); vi.useFakeTimers(); let release!: (ok: boolean) => void;
    patch.mockImplementationOnce(() => new Promise<boolean>(resolve => { release = resolve; }));
    const action = picker.callback('owner', 'card-1', offered('Refresh'));
    await vi.advanceTimersByTimeAsync(1100); expect((await action).toast.content).toContain('pending');
    release(true); await vi.advanceTimersByTimeAsync(1);
    expect(notify).toHaveBeenCalledWith('owner', 'Device list refreshed.'); expect(patch).toHaveBeenCalledOnce();
  });

  it('keeps an admitted slow durable write pending until its one confirmed outcome', async () => {
    await picker.open('owner'); let release!: () => void;
    const write = (store as any).writeSnapshot.bind(store);
    vi.spyOn(store as any, 'writeSnapshot').mockImplementationOnce(async (draft: unknown) => {
      await new Promise<void>(resolve => { release = resolve; }); return write(draft);
    });
    const action = picker.callback('owner', 'card-1', offered('Switch'));
    await vi.waitFor(() => expect(release).toBeDefined());
    expect((await action).toast.content).toContain('pending');
    expect((await bindings.getActiveDevice('owner'))?.deviceId).toBe('a');
    release(); await vi.waitFor(() => expect(notify).toHaveBeenCalledOnce());
    expect(notify.mock.calls[0][1]).toContain('Selected Workstation');
    expect(beginSwitch).toHaveBeenCalledOnce(); expect((await bindings.getActiveDevice('owner'))?.deviceId).toBe('b');
  });

  it('reports a delayed failure and tolerates unavailable follow-up delivery', async () => {
    await picker.open('owner'); vi.useFakeTimers(); let release!: (ok: boolean) => void;
    patch.mockImplementationOnce(() => new Promise<boolean>(resolve => { release = resolve; })); notify.mockResolvedValueOnce(false);
    const action = picker.callback('owner', 'card-1', offered('Refresh'));
    await vi.advanceTimersByTimeAsync(1100); expect((await action).toast.type).toBe('info');
    release(false); await vi.advanceTimersByTimeAsync(1);
    expect(notify.mock.calls[0][1]).toContain('could not be confirmed');
  });

  it('caps global/per-user cards and invalidates evicted tokens', async () => {
    await picker.open('owner'); const old = offered('Switch');
    for (let i = 0; i < 21; i++) await picker.open('owner');
    expect((picker as any).cards.size).toBe(20);
    await expect(picker.click('owner', 'card-1', old)).rejects.toThrow('expired');
    for (let i = 0; i < 1001; i++) await picker.open(`synthetic-owner-${i}`);
    expect((picker as any).cards.size).toBe(1000);
  });

  it('drains pending work on shutdown and suppresses late follow-ups', async () => {
    await picker.open('owner'); vi.useFakeTimers(); let release!: (ok: boolean) => void;
    patch.mockImplementationOnce(() => new Promise<boolean>(resolve => { release = resolve; }));
    const action = picker.callback('owner', 'card-1', offered('Refresh'));
    await vi.advanceTimersByTimeAsync(1100); await action;
    let stopped = false; const stopping = picker.stop().then(() => { stopped = true; });
    await Promise.resolve(); expect(stopped).toBe(false); release(true); await stopping;
    expect(notify).not.toHaveBeenCalled(); expect(await picker.open('owner')).toBe(false);
  });
});
