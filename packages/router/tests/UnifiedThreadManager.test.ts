import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { JsonStore } from '../src/storage/JsonStore';
import { BindingManager } from '../src/binding/BindingManager';
import { ThreadSelectionManager } from '../src/binding/ThreadSelectionManager';
import { ConnectionHub } from '../src/websocket/ConnectionHub';
import { DevicePresentationStore } from '../src/storage/DevicePresentationStore';
import { DeviceThreadCatalogStore } from '../src/storage/DeviceThreadCatalogStore';
import { UnifiedThreadManager } from '../src/binding/UnifiedThreadManager';

const threads = [{ id: 'default-id', name: 'default', status: 'idle' as const },
  { id: 'project-id', name: 'Project', status: 'idle' as const }];
const actions = (elements: any[]): any[] => elements.flatMap(e => [e.behaviors?.[0]?.value,
  ...(e.elements ? actions(e.elements) : [])]).filter(Boolean);

describe('unified device and thread manager', () => {
  let root: string, store: JsonStore, bindings: BindingManager, selections: ThreadSelectionManager;
  let hub: ConnectionHub, display: DevicePresentationStore, catalog: DeviceThreadCatalogStore, manager: UnifiedThreadManager;
  let create: any, patch: any, notify: any, command: any, menu: any;
  const sockets = new Map<string, any>();
  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'unified-manager-')));
    vi.spyOn(os, 'homedir').mockReturnValue(root);
    store = new JsonStore(path.join(root, 'bindings.json'), 0); await store.initialize();
    bindings = new BindingManager(store); selections = new ThreadSelectionManager(bindings, { names: () => undefined });
    hub = new ConnectionHub();
    for (const id of ['a', 'b']) await bindings.bindUser('owner', id, id.toUpperCase());
    display = new DevicePresentationStore(path.join(root, 'display.json'), store.metadataAuthority);
    catalog = new DeviceThreadCatalogStore(path.join(root, 'catalog.json'), store.metadataAuthority);
    await display.initialize(); await display.allocateBindings(); await catalog.initialize();
    let sequence = 0;
    create = vi.fn(async () => `card-${++sequence}`); patch = vi.fn(async () => {}); notify = vi.fn(async () => {});
    command = vi.fn(async () => {}); menu = vi.fn(async () => {});
    manager = new UnifiedThreadManager({ store, bindings, selections, hub, display, catalog, create, patch, notify, command, menu, canDelete: () => true });
  });
  afterEach(async () => {
    await manager.stop(); hub.closeAllConnections(); sockets.clear(); vi.useRealTimers(); vi.restoreAllMocks();
    await store.flush(); await fs.rm(root, { recursive: true, force: true });
  });
  function connect(id: string, automatic = true) {
    const socket = { readyState: 1, close: vi.fn(), send: vi.fn((raw: string) => {
      const request = JSON.parse(raw);
      if (automatic && request.type === 'status') queueMicrotask(() => void manager.response(id, socket as any,
        { messageId: request.messageId, status: { threads } }));
    }) };
    hub.registerConnection(id, socket as any); sockets.set(id, socket); return socket;
  }
  const binding = (id = 'a') => store.getBindingLifetime('owner', id, 'card')!;
  const offered = (op: string) => {
    const card = [...(manager as any).cards.values()].at(-1) as any;
    const [id] = [...card.offers].reverse().find(([, offer]: any) => offer.op === op) as any;
    return { cardId: card.cardId, payload: { token: card.token, op: id } };
  };
  async function click(op: string, form?: any) { const target = offered(op); return manager.action('owner', target.cardId, target.payload, form); }

  it('rejects unconfirmed creation and removes the unusable control token', async () => {
    create.mockResolvedValueOnce(null);
    await expect(manager.open('owner')).rejects.toThrow('Could not open device controls');
    expect((manager as any).cards.size).toBe(0);
    expect(patch).not.toHaveBeenCalled();
  });

  it('allows a corrected alias on the same form and provides cancel navigation', async () => {
    await manager.open('owner', 'b'); await click('alias');
    const target = offered('alias-save');
    expect(JSON.stringify(patch.mock.calls.at(-1)[1])).toContain('Cancel');
    await expect(manager.action('owner', target.cardId, target.payload, { device_alias: ' ' })).rejects.toThrow('plain');
    await expect(manager.action('owner', target.cardId, target.payload, { device_alias: 'Workstation' })).resolves.toBe('Device alias saved.');
    expect(display.label('owner', 'b', 'plain')).toBe('Workstation');
    await click('alias'); await click('detail');
    expect(JSON.stringify(patch.mock.calls.at(-1)[1])).toContain('Edit alias');
  });

  it('repairs a missed suffix allocation asynchronously when opening offline controls', async () => {
    await bindings.bindUser('owner', 'later', 'Device');
    expect(display.get('owner', 'later')).toBeUndefined();
    await manager.open('owner', 'later');
    await vi.waitFor(() => expect(display.get('owner', 'later')?.suffix).toMatch(/^[a-f0-9]{12}$/));
    await vi.waitFor(() => expect(JSON.stringify(patch.mock.calls)).toContain(display.get('owner', 'later')!.suffix));
  });

  it('reports failed asynchronous refreshes instead of silently losing the manager', async () => {
    patch.mockRejectedValueOnce(new Error('Rejected by Feishu'));
    await manager.open('owner');
    await vi.waitFor(() => expect(notify).toHaveBeenCalledWith('owner', expect.stringContaining('could not be refreshed')));
  });

  it('shows the selected thread name and inventory receipt time when known', async () => {
    connect('b'); await manager.inventory('owner', 'b'); await selections.select('owner', 'b', 'project-id');
    await manager.open('owner');
    const content = JSON.stringify(create.mock.calls.at(-1)[1]);
    expect(content).toContain('Send next to: B / Project');
    expect(content).toContain('Inventory received:');
  });

  it('opens offline bindings with unknown inventories, paginates five devices, and never changes selection', async () => {
    for (let n = 0; n < 5; n++) await bindings.bindUser('owner', `extra-${n}`, 'Device');
    const before = store.getUserBinding('owner');
    await manager.open('owner');
    expect(JSON.stringify(create.mock.calls[0][1])).toContain('offline');
    const card = [...(manager as any).cards.values()][0] as any;
    expect([...card.offers.values()].filter((o: any) => o.op === 'detail')).toHaveLength(5);
    await click('overview');
    expect(JSON.stringify(patch.mock.calls.at(-1)[1])).toContain('Page 2 / 2');
    expect(store.getUserBinding('owner')).toEqual(before);
  });

  it('coalesces probes, caps global/per-owner concurrency, and treats malformed/timeouts as unknown', async () => {
    for (const id of ['c', 'd', 'e']) await bindings.bindUser(id === 'e' ? 'other' : 'owner', id, id);
    const a = connect('a', false), b = connect('b', false), c = connect('c', false), d = connect('d', false), e = connect('e', false);
    const first = manager.inventory('owner', 'a'); expect(manager.inventory('owner', 'a')).toBe(first);
    const work = [first, manager.inventory('owner', 'b'), manager.inventory('owner', 'c'), manager.inventory('owner', 'd'), manager.inventory('other', 'e')];
    const settled = Promise.allSettled(work);
    expect(a.send).toHaveBeenCalledOnce(); expect(b.send).toHaveBeenCalledOnce(); expect(e.send).toHaveBeenCalledOnce();
    expect(c.send).not.toHaveBeenCalled(); expect(d.send).not.toHaveBeenCalled();
    await manager.response('a', a as any, { messageId: JSON.parse(a.send.mock.calls[0][0]).messageId, status: {} });
    expect(c.send).toHaveBeenCalledOnce();
    manager.disconnect('b'); manager.disconnect('c'); manager.disconnect('d'); manager.disconnect('e');
    expect((await settled).every(result => result.status === 'rejected')).toBe(true);
    expect(catalog.view('owner', 'a', hub.getRegisteredConnection('a')).threads).toBeUndefined();
  });

  it('selects a remote exact thread atomically and keeps aliases/recents tied to their lifetimes', async () => {
    connect('a'); connect('b');
    const epoch = store.getCardThreadEpoch('owner', 'a');
    await manager.select(binding('b'), 'project-id');
    expect(store.getUserBinding('owner')?.activeDeviceId).toBe('b');
    expect(store.getDeviceThreadSelection('owner', 'b')).toEqual({ status: 'valid', threadId: 'project-id' });
    await vi.waitFor(() => expect(display.recent('owner')).toHaveLength(1));
    expect(manager.recent('owner', 'a')).toHaveLength(1);
    expect(manager.recent('owner', 'a')[0]).toMatchObject({ type: 'primary', disabled: false });
    await bindings.switchActiveDevice('owner', 'a');
    expect(manager.recent('owner', 'a')[0].type).toBe('default');
    expect(store.getCardThreadEpoch('owner', 'a')).toBe(epoch);
    await manager.open('owner', 'b'); await click('alias'); await click('alias-save', { device_alias: 'Workstation' });
    expect(display.label('owner', 'b')).toBe('Workstation');
    const shortcut = manager.recent('owner', 'a')[0].behaviors[0].value;
    await bindings.unbindDevice('owner', 'b'); await bindings.bindUser('owner', 'b', 'Device');
    await expect(manager.shortcut('owner', shortcut.token)).rejects.toThrow('expired');
  });

  it('does not reserve selection intent for forged, foreign or expired tokens', async () => {
    await manager.open('owner', 'a'); const { cardId, payload } = offered('new');
    const before = selections.capture('owner', 'a');
    await expect(manager.action('other', cardId, payload)).rejects.toThrow('expired');
    await expect(manager.action('owner', cardId, { ...payload, op: 'invented' })).rejects.toThrow('expired');
    expect(selections.isCurrent(before)).toBe(true);
    await bindings.unbindDevice('owner', 'a'); await bindings.bindUser('owner', 'a', 'A');
    await expect(manager.action('owner', cardId, payload)).rejects.toThrow('expired');
  });

  it('keeps owner-bound manager and shortcut pools separate and bounded', async () => {
    for (let i = 0; i < 22; i++) await manager.open('owner');
    expect((manager as any).cards.size).toBe(20);
    await display.recordRecent(store.getBindingLifetime('owner', 'b', 'schedule')!, 'project-id');
    for (let i = 0; i < 55; i++) manager.recent('owner', 'a');
    expect((manager as any).shortcuts.size).toBe(50); expect((manager as any).cards.size).toBe(20);
    vi.useFakeTimers(); vi.advanceTimersByTime(3_600_001);
    manager.recent('owner', 'b'); expect((manager as any).shortcuts.size).toBe(0);
    await manager.open('owner'); expect((manager as any).cards.size).toBe(1);
  });

  it('requires a live catalog and target-specific confirmation for deletion and never selects during management', async () => {
    connect('b'); await manager.open('owner', 'b');
    await vi.waitFor(() => expect(patch).toHaveBeenCalled());
    await click('manage'); await click('delete');
    expect(command).not.toHaveBeenCalled();
    const action = offered('confirm-delete');
    await Promise.all([manager.action('owner', action.cardId, action.payload), manager.action('owner', action.cardId, action.payload)]);
    expect(command).toHaveBeenCalledTimes(1);
    expect(command.mock.calls[0]).toEqual(['owner', 'b', '/thread delete Project', threads[1], undefined, expect.any(Function), true]);
    expect(store.getUserBinding('owner')?.activeDeviceId).toBe('a');
    expect(store.getDeviceThreadSelection('owner', 'b').status).toBe('none');
  });

  it('opens a scoped menu repeatedly and limits device detail pages to ten threads', async () => {
    connect('b'); await manager.open('owner', 'b'); await vi.waitFor(() => expect(patch).toHaveBeenCalled());
    await click('manage'); await click('menu'); await click('menu'); expect(menu).toHaveBeenCalledTimes(2);
    expect(menu).toHaveBeenCalledWith('owner', 'b', threads[1]);
    const request = catalog.begin('owner', 'b', hub.getRegisteredConnection('b')!, () => true)!;
    await catalog.accept(request, Array.from({ length: 21 }, (_, i) => ({ id: `id-${i}`, name: i ? `Thread ${i}` : 'default', status: 'idle' })));
    await manager.open('owner', 'b');
    expect(actions(create.mock.calls.at(-1)[1]).length).toBeLessThanOrEqual(27);
    expect(JSON.stringify(create.mock.calls.at(-1)[1])).toContain('Page 1 / 3');
  });

  it('acknowledges slow verification within 1200ms and reports the eventual result once', async () => {
    vi.useFakeTimers(); let release!: (value: string) => void;
    const pending = manager.acknowledge('owner', new Promise<string>(resolve => { release = resolve; }));
    await vi.advanceTimersByTimeAsync(1100);
    expect(await pending).toContain('pending'); expect(notify).not.toHaveBeenCalled();
    release('Saved target: B / Project'); await vi.waitFor(() => expect(notify).toHaveBeenCalledOnce());
    expect(notify).toHaveBeenCalledWith('owner', 'Saved target: B / Project');
  });

  it('rejects replaced sockets and ignores stale responses without changing selection', async () => {
    const old = connect('b', false); const pending = manager.select(binding('b'), 'project-id').catch(error => error);
    await vi.waitFor(() => expect(old.send).toHaveBeenCalled());
    connect('b', false);
    await manager.response('b', old as any, { messageId: JSON.parse(old.send.mock.calls[0][0]).messageId, status: { threads } });
    manager.disconnect('b'); expect(await pending).toBeInstanceOf(Error);
    expect(store.getUserBinding('owner')?.activeDeviceId).toBe('a');
  });
  it('keeps live inventory usable when optional catalog persistence is unavailable', async () => {
    vi.spyOn(catalog, 'available', 'get').mockReturnValue(false);
    vi.spyOn(catalog, 'accept').mockResolvedValue(false);
    connect('b'); await manager.open('owner', 'b');
    await vi.waitFor(() => expect(JSON.stringify(patch.mock.calls)).toContain('Project'));
    await click('select');
    expect(store.getUserBinding('owner')?.activeDeviceId).toBe('b');
    await manager.open('owner', 'b');
    expect(JSON.stringify(create.mock.calls.at(-1))).toContain('complete');
    hub.unregisterConnection('b'); manager.disconnect('b');
    await manager.open('owner', 'b');
    expect(JSON.stringify(create.mock.calls.at(-1))).toContain('offline');
  });

  it('refuses missing threads, offline actions and revoked binding intents without dispatch', async () => {
    await expect(manager.newThread(binding('b'))).rejects.toThrow('offline');
    connect('b');
    await expect(manager.select(binding('b'), 'deleted-id')).rejects.toThrow('no longer exists');
    await expect(manager.select(binding('b'), 'project-id', () => false)).rejects.toThrow('expired');
    await expect(manager.newThread(binding('b'), () => false)).rejects.toThrow('expired');
    expect(command).not.toHaveBeenCalled();
    expect(store.getUserBinding('owner')?.activeDeviceId).toBe('a');
  });

  it('preserves fast failures and sends one eventual failure after the callback deadline', async () => {
    await expect(manager.acknowledge('owner', Promise.reject(new Error('Binding expired')))).rejects.toThrow('expired');
    vi.useFakeTimers(); let reject!: (reason: Error) => void;
    const pending = manager.acknowledge('owner', new Promise<string>((_resolve, no) => { reject = no; }));
    await vi.advanceTimersByTimeAsync(1100); expect(await pending).toContain('pending');
    reject(new Error('Device disconnected'));
    await vi.waitFor(() => expect(notify).toHaveBeenCalledWith('owner', 'Device disconnected'));
    expect(notify).toHaveBeenCalledOnce();
  });

  it('does not claim new-thread creation until the live catalog admits the command and enforces the CLI limit', async () => {
    const socket = connect('b', false);
    const operation = manager.newThread(binding('b'));
    expect(command).not.toHaveBeenCalled();
    await manager.response('b', socket as any, { messageId: JSON.parse(socket.send.mock.calls[0][0]).messageId, status: { threads } });
    expect(await operation).toContain('Creating');
    expect(command).toHaveBeenCalledWith('owner', 'b', '/thread new', undefined,
      expect.objectContaining({ deviceId: 'b' }), expect.any(Function), false, threads.map(thread => thread.id));
    const limit = manager.newThread(binding('b')).catch(error => error);
    await manager.response('b', socket as any, { messageId: JSON.parse(socket.send.mock.calls.at(-1)[0]).messageId,
      status: { threads: Array.from({ length: 10 }, (_, i) => ({ id: `thread-${i}`, name: i ? `thread-${i}` : 'default', status: 'idle' })) } });
    expect((await limit).message).toContain('limit'); expect(command).toHaveBeenCalledOnce();
  });

  it('rejects superseded new-thread intent and timed-out inventory without replay', async () => {
    const socket = connect('b', false);
    const creating = manager.newThread(binding('b')).catch(error => error);
    selections.beginIntent('owner', 'a');
    await manager.response('b', socket as any, { messageId: JSON.parse(socket.send.mock.calls[0][0]).messageId, status: { threads } });
    expect((await creating).message).toContain('superseded');
    vi.useFakeTimers(); const inventory = manager.inventory('owner', 'b').catch(error => error);
    await vi.advanceTimersByTimeAsync(2001);
    expect((await inventory).message).toContain('timed out'); expect(command).not.toHaveBeenCalled();
  });

  it('clears aliases explicitly, validates blank aliases, and executes clear and abort only on the original device', async () => {
    connect('b'); await manager.open('owner', 'b');
    await vi.waitFor(() => expect(patch).toHaveBeenCalled());
    await click('alias'); await expect(click('alias-save', { device_alias: ' ' })).rejects.toThrow('plain');
    await click('alias-save', { device_alias: 'Studio' });
    await manager.open('owner', 'b'); await click('alias-clear'); expect(display.label('owner', 'b')).toBe('B');
    await click('manage'); await click('clear'); expect(command).not.toHaveBeenCalled();
    await click('confirm-clear'); expect(command.mock.calls.at(-1)[2]).toBe('/clear');
    await click('abort'); expect(command.mock.calls.at(-1)[2]).toBe('/abort');
    expect(store.getUserBinding('owner')?.activeDeviceId).toBe('a');
  });

  it('omits unsafe deletion for old peers and refuses a capability revoked before confirmation', async () => {
    const capable = vi.spyOn((manager as any).deps, 'canDelete').mockReturnValue(false);
    connect('b'); await manager.open('owner', 'b'); await vi.waitFor(() => expect(patch).toHaveBeenCalled());
    await click('manage'); expect(JSON.stringify(patch.mock.calls.at(-1))).not.toContain('delete');
    capable.mockReturnValue(true); await click('manage'); await click('delete');
    capable.mockReturnValue(false); await expect(click('confirm-delete')).rejects.toThrow('explicit');
    expect(command).not.toHaveBeenCalled();
  });

  it('invalidates offered targets before a delayed management catalog can authorize dispatch', async () => {
    const socket = connect('b'); await manager.open('owner', 'b'); await vi.waitFor(() => expect(patch).toHaveBeenCalled());
    await click('manage'); await click('delete');
    socket.send.mockImplementation(() => {});
    const pending = click('confirm-delete').catch(error => error);
    await bindings.unbindDevice('owner', 'b');
    await manager.response('b', socket as any, { messageId: JSON.parse(socket.send.mock.calls.at(-1)[0]).messageId, status: { threads } });
    manager.disconnect('b'); expect(await pending).toBeInstanceOf(Error); expect(command).not.toHaveBeenCalled();
  });

  it('fences delayed callback outcomes by owner, token lifetime and binding revocation', async () => {
    await manager.open('owner', 'b'); const action = offered('alias');
    const payload = { ...action.payload, action: 'thread_manager' };
    const current = manager.callbackCurrent('owner', action.cardId, payload);
    expect(current()).toBe(true);
    expect(manager.callbackCurrent('other', action.cardId, payload)()).toBe(false);
    expect(manager.callbackCurrent('owner', 'forwarded', { action: 'thread_manager_open' })()).toBe(true);
    await display.recordRecent(store.getBindingLifetime('owner', 'b', 'schedule')!, 'project-id');
    const remote = manager.recent('owner', 'a')[0].behaviors[0].value;
    expect(manager.callbackCurrent('owner', 'any-card', remote)()).toBe(true);
    await bindings.unbindDevice('owner', 'b');
    expect(current()).toBe(false); expect(manager.callbackCurrent('owner', 'any-card', remote)()).toBe(false);
  });

  it('suppresses delayed notification after shutdown and drains an already-started create', async () => {
    let release!: (id: string) => void;
    create.mockImplementationOnce(() => new Promise<string>(resolve => { release = resolve; }));
    const opening = manager.open('owner'); await vi.waitFor(() => expect(create).toHaveBeenCalled());
    let stopped = false; const stopping = manager.stop().then(() => { stopped = true; });
    await Promise.resolve(); expect(stopped).toBe(false);
    release('late'); await Promise.all([opening, stopping]);
    expect(patch).not.toHaveBeenCalled(); expect(notify).not.toHaveBeenCalled();
  });

});
