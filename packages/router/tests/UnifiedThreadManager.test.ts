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
import { selectionId, ThreadSelectionCards } from '../src/storage/ThreadSelectionCards';
import { cardNodes } from '../src/binding/AdaptiveDeviceLayout';
import { UnifiedThreadManager } from '../src/binding/UnifiedThreadManager';
import { buttonRows } from '../src/feishu/ThreadButtonLayout';

const threads = [{ id: 'default-id', name: 'default', status: 'idle' as const },
  { id: 'project-id', name: 'Project', status: 'idle' as const }];
const actions = (elements: any[]): any[] => elements.flatMap(e => [e.behaviors?.[0]?.value,
  ...(e.elements ? actions(e.elements) : []), ...(e.columns ? actions(e.columns) : [])]).filter(Boolean);

describe('unified device and thread manager', () => {
  let root: string, store: JsonStore, bindings: BindingManager, selections: ThreadSelectionManager;
  let hub: ConnectionHub, display: DevicePresentationStore, catalog: DeviceThreadCatalogStore, manager: UnifiedThreadManager;
  let create: any, patch: any, notify: any, command: any, menu: any;
  let selectionCards: ThreadSelectionCards;
  const startManager = async () => {
    selectionCards = new ThreadSelectionCards(path.join(root, 'selection.json'), store);
    await selectionCards.initialize();
    manager = new UnifiedThreadManager({ store, bindings, selections, hub, display, catalog, create, patch,
      notify, command, menu, selectionCards, canDelete: () => true });
  };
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
    await startManager();
  });
  afterEach(async () => {
    await manager.stop(); await selectionCards.stop(); hub.closeAllConnections(); sockets.clear(); vi.useRealTimers(); vi.restoreAllMocks();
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
  async function sourceCard() {
    await store.setCardThread('source-card', { openId: 'owner', deviceId: 'a', threadId: 'default-id', epoch: store.getCardThreadEpoch('owner', 'a'), expiresAt: Date.now() + 7200000 });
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

  it('keeps overview concise and shows inventory receipt time in device details', async () => {
    connect('b'); await manager.inventory('owner', 'b'); await selections.select('owner', 'b', 'project-id');
    await manager.open('owner');
    const content = JSON.stringify(create.mock.calls.at(-1)[1]);
    expect(content).toContain('Send next to: B / Project');
    expect(content).not.toContain('Inventory received:');
    await manager.open('owner', 'b');
    expect(JSON.stringify(create.mock.calls.at(-1)[1])).toContain('Inventory received:');
  });

  it('opens offline bindings with unknown inventories, paginates five devices, and never changes selection', async () => {
    for (let n = 0; n < 5; n++) await bindings.bindUser('owner', `extra-${n}`, 'Device');
    const before = store.getUserBinding('owner');
    await manager.open('owner');
    expect(JSON.stringify(create.mock.calls[0][1])).toContain('Offline devices (7)');
    await click('offline');
    const card = [...(manager as any).cards.values()][0] as any;
    expect([...card.offers.values()].filter((o: any) => o.op === 'detail')).toHaveLength(5);
    await click('offline');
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

  it('does not complete a retry with the previous timed-out inventory on the same connection', async () => {
    const socket = connect('a', false);
    let release!: () => void, started!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const reconciling = new Promise<void>(resolve => { started = resolve; });
    vi.spyOn(selections, 'observeCatalog').mockImplementationOnce(async () => {
      started(); await gate; return 'none';
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const first = expect(manager.inventory('owner', 'a')).rejects.toThrow('timed out');
    const reply = (index: number, items: typeof threads) => manager.response('a', socket as any,
      { messageId: JSON.parse(socket.send.mock.calls[index][0]).messageId, status: { threads: items } });
    const late = reply(0, threads);
    await reconciling;
    vi.advanceTimersByTime(2001);
    await first;
    const retry = manager.inventory('owner', 'a');
    release(); await late;
    expect(manager.activeProbes()).toBe(1);
    await reply(1, [threads[0]]);
    await expect(retry).resolves.toEqual([threads[0]]);
  });

  it('selects a remote exact thread atomically and keeps aliases/recents tied to their lifetimes', async () => {
    connect('a'); connect('b'); await sourceCard();
    const epoch = store.getCardThreadEpoch('owner', 'a');
    await manager.select(binding('b'), 'project-id');
    expect(store.getUserBinding('owner')?.activeDeviceId).toBe('b');
    expect(store.getDeviceThreadSelection('owner', 'b')).toEqual({ status: 'valid', threadId: 'project-id' });
    await vi.waitFor(() => expect(display.recent('owner')).toHaveLength(1));
    expect(manager.recent('owner', 'a', 'source-card')).toHaveLength(1);
    expect(manager.recent('owner', 'a', 'source-card')[0]).toMatchObject({ type: 'primary', disabled: false });
    await bindings.switchActiveDevice('owner', 'a');
    expect(manager.recent('owner', 'a', 'source-card')[0].type).toBe('default');
    expect(store.getCardThreadEpoch('owner', 'a')).toBe(epoch);
    await manager.open('owner', 'b'); await click('alias'); await click('alias-save', { device_alias: 'Workstation' });
    expect(display.label('owner', 'b')).toBe('Workstation');
    const shortcut = manager.recent('owner', 'a', 'source-card')[0].behaviors[0].value;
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
    await sourceCard();
    for (let i = 0; i < 22; i++) await manager.open('owner');
    expect((manager as any).cards.size).toBe(20);
    await display.recordRecent(store.getBindingLifetime('owner', 'b', 'schedule')!, 'project-id');
    for (let i = 0; i < 55; i++) manager.recent('owner', 'a', 'source-card');
    expect((manager as any).shortcuts.size).toBe(50); expect((manager as any).cards.size).toBe(20);
    vi.useFakeTimers(); vi.advanceTimersByTime(3_600_001);
    manager.recent('owner', 'a', 'source-card'); expect((manager as any).shortcuts.size).toBe(1);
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
    expect(selections.captureInput('owner', 'a').switchPending).toBe(true);
    connect('b', false);
    await manager.response('b', old as any, { messageId: JSON.parse(old.send.mock.calls[0][0]).messageId, status: { threads } });
    manager.disconnect('b'); expect(await pending).toBeInstanceOf(Error);
    expect(selections.captureInput('owner', 'a').switchPending).toBe(false);
    expect(store.getUserBinding('owner')?.activeDeviceId).toBe('a');
  });
  it('keeps live inventory usable when optional catalog persistence is unavailable', async () => {
    vi.spyOn(catalog, 'available', 'get').mockReturnValue(false);
    vi.spyOn(catalog, 'accept').mockResolvedValue(false);
    connect('b'); await manager.open('owner', 'b');
    await vi.waitFor(() => expect(JSON.stringify(patch.mock.calls)).toContain('Project'));
    await click('select');
    expect(store.getUserBinding('owner')?.activeDeviceId).toBe('b');
    expect(selections.captureInput('owner', 'b').switchPending).toBe(false);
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
      status: { threads: Array.from({ length: 20 }, (_, i) => ({ id: `thread-${i}`, name: i ? `thread-${i}` : 'default', status: 'idle' })) } });
    expect((await limit).message).toContain('limit'); expect(command).toHaveBeenCalledOnce();
  });

  it('admits 20 threads per device, rejects 21 and admits a slot freed by deletion', async () => {
    const a = connect('a', false), b = connect('b', false);
    const request = async (id: string, socket: any, count: number) => {
      const result = manager.newThread(binding(id)).catch(error => error);
      await manager.response(id, socket, { messageId: JSON.parse(socket.send.mock.calls.at(-1)[0]).messageId,
        status: { threads: Array.from({ length: count }, (_, i) => ({
          id: `${id}-${i}`, name: i ? `thread-${i}` : 'default', status: 'idle',
        })) } });
      return result;
    };
    expect(await request('a', a, 19)).toContain('Creating');
    expect((await request('a', a, 20)).message).toContain('limit');
    expect(command).toHaveBeenCalledTimes(1);
    // A full device does not spend another device's slots for the same owner.
    expect(await request('b', b, 19)).toContain('Creating');
    expect(command.mock.calls.at(-1)[1]).toBe('b');
    expect((await request('b', b, 20)).message).toContain('limit');
    expect(command).toHaveBeenCalledTimes(2);
    // The fresh CLI catalog is authoritative after an independently confirmed deletion.
    expect(await request('a', a, 19)).toContain('Creating');
    expect(command).toHaveBeenCalledTimes(3);
    expect(command.mock.calls.at(-1)[7]).toHaveLength(19);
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
    await click('manage'); await click('abort'); expect(command.mock.calls.at(-1)[2]).toBe('/abort');
    expect(store.getUserBinding('owner')?.activeDeviceId).toBe('a');
  });

  it('omits unsafe deletion for old peers and refuses a capability revoked before confirmation', async () => {
    const capable = vi.spyOn((manager as any).deps, 'canDelete').mockReturnValue(false);
    connect('b'); await manager.open('owner', 'b'); await vi.waitFor(() => expect(patch).toHaveBeenCalled());
    await click('manage'); expect(JSON.stringify(patch.mock.calls.at(-1))).not.toContain('delete');
    capable.mockReturnValue(true); await click('detail'); await click('manage'); await click('delete');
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
    await sourceCard();
    await display.recordRecent(store.getBindingLifetime('owner', 'b', 'schedule')!, 'project-id');
    const remote = manager.recent('owner', 'a', 'source-card')[0].behaviors[0].value;
    expect(manager.callbackCurrent('owner', 'any-card', remote)()).toBe(false);
    expect(manager.callbackCurrent('owner', 'source-card', remote)()).toBe(true);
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

  async function inventory(id: string, count = 2) {
    const request = catalog.begin('owner', id, hub.getRegisteredConnection(id)!, () => true)!;
    const items = Array.from({ length: count }, (_, i) => ({
      id: `${id}-thread-${i}`, name: i ? `${id} Project ${i}` : 'default', status: 'idle' as const,
    }));
    await catalog.accept(request, items);
    return items;
  }
  function responseOffer(token: string, op: string, device?: string) {
    const card = (manager as any).responses.get(token);
    const entry = [...card.offers].find(([, item]: any) => item.op === op && (!device || item.binding?.deviceId === device)) as any;
    if (!entry) throw new Error(`Missing offered ${op}`);
    return { token, op: entry[0] };
  }
  const sourceElements = () => [{ tag: 'hr', element_id: 'assistant_threads' },
    { tag: 'markdown', content: 'Reply from: A / default' },
    { tag: 'button', text: { tag: 'plain_text', content: '+ New' }, behaviors: [{ type: 'callback', value: { action: 'new_thread' } }] }];

  describe('live reply activity', () => {
    const source = () => [...sourceElements().slice(0, 2), ...buttonRows(sourceElements().slice(2))];
    const running = [{ id: 'project-id', name: 'thread-2', status: 'running' }];
    const waiting = [{ ...running[0], status: 'waiting' }];
    const tick = () => vi.advanceTimersByTimeAsync(1100);
    async function reply(id: string, order: number) {
      const callback = vi.fn(async (_elements: any[], _current?: () => boolean) => {});
      const prepared = manager.responseControls('owner', 'a', source)!;
      await store.setCardThread(id, { openId: 'owner', deviceId: 'a', threadId: 'default-id',
        epoch: binding().epoch, expiresAt: Date.now() + 7200000 });
      await manager.bindResponse(prepared.token, id, callback, undefined, order);
      return { callback, prepared };
    }

    it('keeps refreshing the source after opening offline devices with no live remote probe', async () => {
      const a = connect('a');
      const { prepared, callback } = await reply('latest', 1);
      await manager.action('owner', 'latest', responseOffer(prepared.token, 'offline'));
      const before = callback.mock.calls.at(-1)![0];
      expect(JSON.stringify(before)).toContain('Online devices');
      vi.useFakeTimers();
      manager.receiveActivity(binding(), a as any, waiting);
      await tick();
      const last = callback.mock.calls.at(-1)![0];
      expect(last[2].content).toContain('Waiting #2');
      expect(last.filter((_, i) => i !== 2)).toEqual(before);
    });

    it('avoids a delayed repaint when binding storage is no longer available', async () => {
      const a = connect('a');
      const { callback } = await reply('latest', 1);
      vi.useFakeTimers();
      manager.receiveActivity(binding(), a as any, running);
      const read = vi.spyOn(store, 'getBindingLifetime').mockImplementation(() => { throw new Error('unavailable'); });
      try {
        await tick();
        expect(callback).not.toHaveBeenCalled();
      } finally { read.mockRestore(); }
    });

    it('resamples while an inventory update is in flight and keeps the accepted buttons', async () => {
      const a = connect('a');
      connect('b');
      const { callback, prepared } = await reply('latest', 1);
      let finish!: () => void;
      callback.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
      await vi.waitFor(() => expect(finish).toBeDefined());
      const card = (manager as any).responses.get(prepared.token);
      vi.useFakeTimers();
      manager.receiveActivity(binding(), a as any, running);
      finish();
      await card.patchTail;
      await tick();
      expect(callback).toHaveBeenCalledTimes(2);
      const after = callback.mock.calls[1][0];
      expect(after[2].content).toContain('Running #2');
      expect(after.filter((_, index) => index !== 2)).toEqual(callback.mock.calls[0][0]);
    });

    it('does not retire the latest reply on a rejected automatic inventory update', async () => {
      const a = connect('a');
      connect('b');
      const { callback, prepared } = await reply('latest', 1);
      callback.mockRejectedValueOnce(new Error('rejected'));
      await vi.waitFor(() => expect(callback).toHaveBeenCalledOnce());
      expect(manager.hasResponse('latest')).toBe(true);
      vi.useFakeTimers();
      manager.receiveActivity(binding(), a as any, running);
      await tick();
      expect(callback).toHaveBeenCalledTimes(2);
      expect(callback.mock.calls[1][0].filter((_, index) => index !== 2)).toEqual(prepared.elements);
    });

    it('coalesces changes only on the latest delivered page, even after an older reply finishes or is clicked', async () => {
      const socket = connect('a');
      const newer = await reply('newer', 2);
      const older = await reply('older', 1);
      vi.useFakeTimers();
      const observe = (active: unknown) => manager.receiveActivity(binding(), socket as any, active);
      observe(running);
      observe(waiting);
      expect(newer.callback).not.toHaveBeenCalled();
      await tick();
      expect(newer.callback).toHaveBeenCalledOnce();
      const updated = newer.callback.mock.calls[0][0];
      expect(updated[2].content).toContain('Waiting #2');
      expect(updated.filter((_: any, index: number) => index !== 2)).toEqual(newer.prepared.elements);
      expect(older.callback).not.toHaveBeenCalled();
      observe(waiting);
      observe([{ ...running[0], status: 'invalid' }]);
      await tick();
      expect(newer.callback).toHaveBeenCalledOnce();
      await manager.refreshResponse('older');
      expect(older.callback.mock.calls[0][0][2].content).toContain('Waiting #2');
      observe([]);
      await tick();
      expect(newer.callback.mock.calls.at(-1)![0]).toEqual(newer.prepared.elements);
      expect(older.callback).toHaveBeenCalledOnce();
    });

    it('fences the old reply during delivery bookkeeping and after the new page becomes a receipt', async () => {
      const a = connect('a');
      const old = await reply('old', 1);
      const prepared = manager.responseControls('owner', 'a', source)!;
      vi.useFakeTimers();
      manager.receiveActivity(binding(), a as any, running);
      manager.noteResponseDelivery(prepared.token, 3);
      await tick();
      expect(old.callback).not.toHaveBeenCalled();
      const callback = vi.fn(async (_elements: any[]) => {});
      await store.setCardThread('new', { openId: 'owner', deviceId: 'a', threadId: 'default-id',
        epoch: binding().epoch, expiresAt: Date.now() + 7200000 });
      await manager.bindResponse(prepared.token, 'new', callback, undefined, 3);
      await tick();
      expect(callback.mock.calls[0][0][2].content).toContain('Running #2');
      manager.receiveActivity(binding(), a as any, waiting);
      manager.retireResponse('new');
      expect(manager.hasResponse('new')).toBe(false);
      const late = await reply('late', 2);
      manager.receiveActivity(binding(), a as any, []);
      await tick();
      expect(callback).toHaveBeenCalledOnce();
      expect(late.callback).not.toHaveBeenCalled();
      expect(old.callback).not.toHaveBeenCalled();
    });

    it('drops scheduled updates on promotion, binding expiry, a stale socket or shutdown', async () => {
      const socket = connect('a');
      const first = await reply('first', 1);
      vi.useFakeTimers();
      manager.receiveActivity(binding(), socket as any, running);
      const recent = await reply('recent', 2);
      expect(recent.prepared.elements[2].content).toContain('Running #2');
      await tick();
      expect(first.callback).not.toHaveBeenCalled();
      manager.receiveActivity({ ...binding(), epoch: 'other' }, socket as any, waiting);
      manager.receiveActivity({ ...binding(), openId: 'other' }, socket as any, waiting);
      manager.receiveActivity(binding(), {} as any, waiting);
      await tick();
      expect(recent.callback).not.toHaveBeenCalled();
      manager.receiveActivity(binding(), socket as any, waiting);
      await store.removeCardThread('recent');
      await tick();
      expect(recent.callback).not.toHaveBeenCalled();
      const final = await reply('final', 3);
      manager.receiveActivity(binding(), socket as any, []);
      await manager.stop();
      await tick();
      expect(final.callback).not.toHaveBeenCalled();
    });

    it('retains the last accepted controls after a transient activity patch failure and retries once', async () => {
      const socket = connect('a');
      const { callback } = await reply('latest', 1);
      callback.mockRejectedValueOnce(new Error('temporary error'));
      vi.useFakeTimers();
      manager.receiveActivity(binding(), socket as any, waiting);
      await tick();
      expect(manager.hasResponse('latest')).toBe(true);
      await vi.advanceTimersByTimeAsync(5000);
      expect(callback).toHaveBeenCalledTimes(2);
      expect(callback.mock.calls.at(-1)![0][2].content).toContain('Waiting #2');
      expect(notify).not.toHaveBeenCalled();
    });

    it('corrects an in-flight update even when the state returns to its original value', async () => {
      const socket = connect('a');
      const { callback } = await reply('live', 1);
      vi.useFakeTimers();
      let finish!: () => void;
      callback.mockImplementationOnce(async () => new Promise<void>(resolve => { finish = resolve; }));
      manager.receiveActivity(binding(), socket as any, running);
      await tick();
      manager.receiveActivity(binding(), socket as any, []);
      await tick();
      expect(callback).toHaveBeenCalledOnce();
      finish();
      await tick();
      expect(callback).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(callback.mock.calls.at(-1)![0])).not.toContain('Running');
    });

    it('corrects an ambiguous failure when the next state is the original idle state', async () => {
      const socket = connect('a');
      const { callback, prepared } = await reply('latest', 1);
      callback.mockRejectedValueOnce(new Error('missing receipt'));
      vi.useFakeTimers();
      manager.receiveActivity(binding(), socket as any, running);
      await tick();
      manager.receiveActivity(binding(), socket as any, []);
      await vi.advanceTimersByTimeAsync(3500);
      expect(callback).toHaveBeenCalledTimes(2);
      expect(callback.mock.calls.at(-1)![0]).toEqual(prepared.elements);
    });

    it('clears disconnected activity and ignores the former socket after a reconnect', async () => {
      const first = connect('a');
      manager.receiveActivity(binding(), first as any, waiting);
      const { callback, prepared } = await reply('latest', 1);
      expect(prepared.elements[2].content).toContain('Waiting #2');
      vi.useFakeTimers();
      hub.unregisterConnection('a');
      manager.disconnect('a');
      await tick();
      expect(callback).toHaveBeenCalledOnce();
      expect(JSON.stringify(callback.mock.calls[0][0])).not.toContain('Waiting #2');
      const second = connect('a');
      manager.receiveActivity(binding(), first as any, waiting);
      manager.receiveActivity(binding(), second as any, running);
      await tick();
      expect(callback.mock.calls.at(-1)![0][2].content).toContain('Running #2');
    });

    it('keeps the source live after an expanded device is unbound', async () => {
      const a = connect('a'), b = connect('b');
      const prior = binding('b');
      manager.receiveActivity(prior, b as any, waiting);
      const { callback, prepared } = await reply('latest', 1);
      expect(JSON.stringify(prepared.elements)).toContain('Waiting #2');
      await vi.waitFor(() => expect(callback).toHaveBeenCalled());
      const card = (manager as any).responses.get(prepared.token);
      await card.patchTail;
      callback.mockClear();
      await bindings.unbindDevice('owner', 'b');
      vi.useFakeTimers();
      manager.clearActivity('b', 'owner');
      manager.receiveActivity(binding(), a as any, running);
      await tick();
      await card.patchTail;
      expect(callback).toHaveBeenCalledOnce();
      expect(JSON.stringify(callback.mock.calls[0][0])).not.toContain('**B**');
      expect(callback.mock.calls[0][0][2].content).toContain('Running #2');
      manager.receiveActivity(prior, b as any, waiting);
      manager.receiveActivity(binding(), a as any, []);
      await tick();
      expect(callback).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(callback.mock.calls.at(-1)![0])).not.toMatch(/Waiting|Running/);
    });

    it('retains the delivered selectors on an activity update after an overlapping New fails', async () => {
      const a = connect('a'), b = connect('b', false);
      const { callback, prepared } = await reply('latest', 1);
      const add = responseOffer(prepared.token, 'new', 'b');
      let release!: () => void;
      callback.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
      await vi.waitFor(() => expect(b.send).toHaveBeenCalled());
      await manager.response('b', b as any, { messageId: JSON.parse(b.send.mock.calls[0][0]).messageId, status: { threads } });
      await vi.waitFor(() => expect(release).toBeDefined());
      const card = (manager as any).responses.get(prepared.token);
      b.readyState = 3;
      try { await expect(manager.action('owner', 'latest', add)).rejects.toThrow('offline'); }
      finally { b.readyState = 1; release(); }
      await card.patchTail;
      const before = callback.mock.calls[0][0];
      expect(JSON.stringify(before)).toContain('Project');
      vi.useFakeTimers();
      manager.receiveActivity(binding(), a as any, running);
      await tick();
      expect(callback).toHaveBeenCalledTimes(2);
      const after = callback.mock.calls[1][0];
      expect(after[2].content).toContain('Running #2');
      expect(after.filter((_, i) => i !== 2)).toEqual(before);
    });

    it('keeps same-numbered activity under its own device, including manual refresh in the manager', async () => {
      const a = connect('a'), b = connect('b');
      await manager.inventory('owner', 'b');
      manager.receiveActivity(binding(), a as any, running);
      manager.receiveActivity(binding('b'), b as any, waiting);
      const { elements } = manager.responseControls('owner', 'a', source)!;
      expect(elements[2].content).toContain('Running #2');
      const index = elements.findIndex(e => e.content?.includes('**B**'));
      expect(index).toBeGreaterThan(2);
      expect(elements[index + 1].content).toContain('Waiting #2');
      expect(elements[index + 2].tag).toBe('column_set');
      await manager.open('owner');
      expect(JSON.stringify(create.mock.calls.at(-1)[1])).toContain('Running #2');
      expect(JSON.stringify(create.mock.calls.at(-1)[1])).toContain('Waiting #2');
      await manager.open('owner', 'b');
      expect(JSON.stringify(create.mock.calls.at(-1)[1])).toContain('Project · waiting');
      manager.receiveActivity(binding('b'), b as any, []);
      await click('refresh');
      await vi.waitFor(() => expect(JSON.stringify(patch.mock.calls.at(-1)?.[1])).toContain('Project · idle'));
      manager.disconnect('a');
      expect(JSON.stringify(manager.responseControls('owner', 'a', source)!.elements)).not.toContain('Running #2');
    });

    it('omits activity before displacing buttons at the node or byte budget', () => {
      const socket = connect('a');
      const original = manager.responseControls('owner', 'a', source)!.elements;
      manager.receiveActivity(binding(), socket as any, waiting);
      for (const [nodes, bytes] of [[cardNodes(original), 48000], [160, Buffer.byteLength(JSON.stringify(original))]]) {
        const { elements } = manager.responseControls('owner', 'a', source, nodes, bytes)!;
        expect(JSON.stringify(elements)).not.toContain('Waiting');
        expect(JSON.stringify(elements)).toContain('Manage threads');
        expect(JSON.stringify(elements)).toContain('new_thread');
      }
    });
  });

  it.each(['manager', 'reply'])('accepts the visible %s selector while the background patch is waiting for Feishu', async kind => {
    connect('a'); connect('b'); await manager.inventory('owner', 'b'); await sourceCard();
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    patch.mockImplementationOnce(() => blocked);
    let target;
    if (kind === 'manager') {
      await manager.open('owner', 'b');
      target = offered('select');
    } else {
      const controls = manager.responseControls('owner', 'a', sourceElements)!;
      target = { cardId: 'source-card', payload: responseOffer(controls.token, 'select', 'b') };
      await manager.bindResponse(controls.token, target.cardId, patch);
    }
    await vi.waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
    const operation = manager.action('owner', target.cardId, target.payload);
    try {
      await vi.waitFor(() => expect(store.getUserBinding('owner')?.activeDeviceId).toBe('b'));
    } finally { release(); }
    await expect(operation).resolves.toContain('Saved target: B');
    expect(patch).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(patch.mock.calls.at(-1))).toContain('✓');
  });

  it('remembers newly delivered selectors even if New advances the revision and fails during a patch', async () => {
    const socket = connect('b', false);
    let release!: () => void;
    patch.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    await manager.open('owner', 'b');
    const card = [...(manager as any).cards.values()][0];
    const add = offered('new');
    await manager.response('b', socket as any, { messageId: JSON.parse(socket.send.mock.calls[0][0]).messageId, status: { threads } });
    await vi.waitFor(() => expect(release).toBeDefined());
    const select = actions(patch.mock.calls[0][1]).find(button => button.op === selectionId(card.token, binding('b'), 'project-id'));
    expect(select).toBeDefined();
    socket.readyState = 3;
    try { await expect(manager.action('owner', card.cardId, add.payload)).rejects.toThrow('offline'); }
    finally { socket.readyState = 1; release(); }
    await card.patchTail;
    expect(manager.callbackCurrent('owner', card.cardId, select)()).toBe(true);
    await manager.stop(); await selectionCards.stop(); await startManager(); connect('b');
    await expect(manager.action('owner', card.cardId, select)).resolves.toContain('Saved target: B / Project');
    await expect(manager.action('owner', card.cardId, add.payload)).rejects.toThrow('expired');
    expect(command).not.toHaveBeenCalled();
  });

  it('repaints a replacement list that was delivered after a newer selection', async () => {
    connect('b'); await manager.inventory('owner', 'b');
    await selections.select('owner', 'b', 'project-id');
    let release!: () => void;
    create.mockImplementationOnce(() => new Promise<string>(resolve => { release = () => resolve('late'); }));
    const request = manager.recoverSelection('owner', 'Saved target: B / Project.', () => {
      const selected = store.getDeviceThreadSelection('owner', 'b');
      return selected.status === 'valid' && selected.threadId === 'project-id';
    });
    await vi.waitFor(() => expect(release).toBeDefined());
    try {
      expect(create.mock.calls[0][1][0].content).toContain('B / Project');
      await selections.select('owner', 'b', 'default-id');
    } finally { release(); }
    await expect(request).resolves.not.toContain('Opened a fresh thread list');
    expect(patch.mock.calls[0][0]).toBe('late');
    expect(patch.mock.calls[0][1][0].content).toContain('B / default');
    expect(patch).toHaveBeenCalledOnce();
    expect(command).not.toHaveBeenCalled();
  });

  it('keeps sibling controls usable and permits an explicit retry after failed switch verification', async () => {
    const socket = connect('b');
    await manager.open('owner', 'b');
    await vi.waitFor(() => expect(patch).toHaveBeenCalled());
    const select = offered('select'), refresh = offered('refresh');
    socket.readyState = 3;
    await expect(manager.action('owner', select.cardId, select.payload)).rejects.toThrow('offline');
    expect(manager.callbackCurrent('owner', refresh.cardId, refresh.payload)()).toBe(true);
    socket.readyState = 1;
    await expect(manager.action('owner', select.cardId, select.payload)).resolves.toContain('Saved target: B');
    await expect(manager.action('owner', refresh.cardId, refresh.payload)).resolves.toContain('refreshed');
  });

  it('preserves the visible reply selectors when details open on another card', async () => {
    connect('a'); const socket = connect('b', false);
    const items = await inventory('b', 20);
    await sourceCard();
    const controls = manager.responseControls('owner', 'a', sourceElements)!;
    const choice = responseOffer(controls.token, 'select', 'b');
    const detail = responseOffer(controls.token, 'detail', 'b');
    await manager.bindResponse(controls.token, 'source-card', patch);
    await expect(manager.action('owner', 'source-card', detail)).resolves.toContain('Device details opened');
    expect(manager.callbackCurrent('owner', 'source-card', choice)()).toBe(true);
    const switching = manager.action('owner', 'source-card', choice);
    await manager.response('b', socket as any, { messageId: JSON.parse(socket.send.mock.calls[0][0]).messageId,
      status: { threads: items } });
    await expect(switching).resolves.toContain('Saved target: B');
    expect(store.getUserBinding('owner')?.activeDeviceId).toBe('b');
  });

  it('allows a visible selector after a failed New but does not revive an old management view', async () => {
    connect('b'); await manager.open('owner', 'b');
    await vi.waitFor(() => expect(patch).toHaveBeenCalled());
    const choice = offered('select');
    command.mockRejectedValueOnce(new Error('Synthetic command failure'));
    await expect(click('new')).rejects.toThrow('Synthetic command failure');
    await expect(manager.action('owner', choice.cardId, choice.payload)).resolves.toContain('Saved target: B');
    await click('alias');
    await expect(manager.action('owner', choice.cardId, choice.payload)).rejects.toThrow('expired');
    await manager.stop(); await selectionCards.stop(); await startManager();
    await expect(manager.action('owner', choice.cardId, choice.payload)).rejects.toThrow('expired');
    expect(command).toHaveBeenCalledOnce();
  });

  it('ignores a superseded delivery after a newer click and accepts another deliberate click', async () => {
    connect('b'); await manager.open('owner', 'b');
    await vi.waitFor(() => expect(patch).toHaveBeenCalled());
    const card = [...(manager as any).cards.values()][0];
    const choose = (thread: string, hash: string) => {
      const [op] = [...card.offers].find(([, offer]: any) => offer.op === 'select' && offer.threadId === thread)!;
      return manager.action('owner', card.cardId, { token: card.token, op }, undefined, hash.repeat(64));
    };
    const first = choose('project-id', 'a');
    expect(choose('project-id', 'a')).toBe(first);
    const rejected = expect(first).rejects.toThrow('superseded');
    await expect(choose('default-id', 'b')).resolves.toContain('Saved target: B / default');
    await rejected;
    expect(store.hasThreadSwitchReceipt('a'.repeat(64))).toBe(true);
    await expect(choose('project-id', 'a')).resolves.toContain('already received');
    expect(store.getDeviceThreadSelection('owner', 'b')).toMatchObject({ threadId: 'default-id' });
    await expect(choose('project-id', 'c')).resolves.toContain('Saved target: B / Project');
  });

  it.each(['manager', 'reply'])('restores only ordinary selections on a %s after a restart and one hour', async kind => {
    connect('a'); connect('b'); await manager.inventory('owner', 'b'); await sourceCard();
    let cardId: string, select: any, createThread: any;
    if (kind === 'reply') {
      const controls = manager.responseControls('owner', 'a', sourceElements)!;
      cardId = 'source-card';
      await manager.bindResponse(controls.token, cardId, patch);
      select = responseOffer(controls.token, 'select', 'b');
      createThread = responseOffer(controls.token, 'new', 'b');
    } else {
      await manager.open('owner', 'b');
      cardId = offered('select').cardId;
      select = offered('select').payload;
      createThread = offered('new').payload;
    }
    await manager.stop(); await selectionCards.stop();
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3600001);
    await startManager();
    const before = selections.capture('owner', 'a');
    for (const invalid of [createThread, { ...select, op: 'other' }, { ...select, token: 'other' }]) {
      await expect(manager.action('owner', cardId, invalid)).rejects.toThrow('expired');
    }
    await expect(manager.action('other', cardId, select)).rejects.toThrow('expired');
    await expect(manager.action('owner', 'copy', select)).rejects.toThrow('expired');
    expect(selections.isCurrent(before)).toBe(true);
    const hash = 'a'.repeat(64);
    const beforeRecovery = create.mock.calls.length;
    await expect(manager.action('owner', cardId, select, undefined, hash)).resolves.toContain('Opened a fresh thread list');
    expect(store.getUserBinding('owner')?.activeDeviceId).toBe('b');
    expect(JSON.stringify(create.mock.calls.at(-1)[1])).toContain('✓');
    await selections.select('owner', 'a', 'default-id');
    await expect(manager.action('owner', cardId, select, undefined, hash)).resolves.toContain('already received');
    expect(store.getUserBinding('owner')?.activeDeviceId).toBe('a');
    expect(create.mock.calls).toHaveLength(beforeRecovery + 1);
    expect(command).not.toHaveBeenCalled();
  });

  it('rechecks the original reply during a restored remote switch and rejects a revoked route', async () => {
    connect('a'); connect('b'); await manager.inventory('owner', 'b'); await sourceCard();
    const controls = manager.responseControls('owner', 'a', sourceElements)!;
    const select = responseOffer(controls.token, 'select', 'b');
    await manager.bindResponse(controls.token, 'source-card', patch);
    await manager.stop(); await selectionCards.stop(); await startManager();
    const socket = connect('b', false);
    const pending = manager.action('owner', 'source-card', select).catch(error => error);
    await vi.waitFor(() => expect(socket.send).toHaveBeenCalled());
    await store.removeCardThread('source-card');
    await manager.response('b', socket as any, { messageId: JSON.parse(socket.send.mock.calls.at(-1)[0]).messageId, status: { threads } });
    expect(await pending).toBeInstanceOf(Error);
    expect(store.getUserBinding('owner')?.activeDeviceId).toBe('a');
    expect(create).not.toHaveBeenCalled();
  });

  it('keeps response thread rows and one manager entry without redundant management offers', async () => {
    connect('a', false); connect('b', false); await inventory('b');
    const controls = manager.responseControls('owner', 'a', sourceElements)!;
    const response = (manager as any).responses.get(controls.token);
    expect([...response.offers.values()].map((offer: any) => offer.op)).toEqual(['select', 'select', 'new']);
    expect(actions(controls.elements).filter(value => value.action === 'thread_manager_open')).toHaveLength(1);
    expect(JSON.stringify(controls.elements)).toContain('Manage threads');
    expect(JSON.stringify(controls.elements)).not.toMatch(/Refresh threads|Threads & device/);
    expect(controls.elements.slice(0, sourceElements().length)).toEqual(sourceElements());
    const row = controls.elements.find(element => element.columns?.length === 3);
    expect(row.columns.map((column: any) => column.width)).toEqual(['auto', 'auto', 'auto']);
    expect(row.columns.map((column: any) => column.elements[0].text.content)).toEqual(['default', 'b Project 1', '+ New']);
    await manager.open('owner');
    const overview = [...(manager as any).cards.values()].at(-1) as any;
    const overviewElements = create.mock.calls.at(-1)[1];
    const management = [...overview.offers.values()].filter((offer: any) => offer.binding?.deviceId === 'b');
    expect(management.map((offer: any) => offer.op)).toEqual(['select', 'select', 'new', 'refresh', 'detail']);
    expect(overviewElements).toContainEqual(expect.objectContaining({ columns: expect.arrayContaining([
      expect.objectContaining({ width: 'auto', elements: [expect.objectContaining({ text: { tag: 'plain_text', content: 'b Project 1' } })] }),
    ]) }));
    await click('detail');
    expect(JSON.stringify(patch.mock.calls.at(-1)[1])).toMatch(/Refresh/);
    expect(JSON.stringify(patch.mock.calls.at(-1)[1])).toContain('Edit alias');
    expect(JSON.stringify(patch.mock.calls.at(-1)[1])).toContain('Manage');
  });

  it.each([10, 11, 20])('switches directly to the last of %i threads from the overview', async count => {
    connect('a', false); await inventory('a', 20);
    const socket = connect('b', false), items = await inventory('b', count);
    await manager.open('owner');
    const elements = create.mock.calls.at(-1)[1];
    const buttons = elements.flatMap((row: any) => row.columns?.flatMap((column: any) => column.elements) ?? []);
    const last = items.at(-1)!;
    const target = buttons.find((button: any) => button.text.content === last.name);
    expect(target).toBeDefined();
    expect(buttons.filter((button: any) => button.text.content.startsWith('b Project '))).toHaveLength(count - 1);
    expect(buttons.filter((button: any) => button.text.content === '+ New (max)' && button.disabled)).toHaveLength(count === 20 ? 2 : 1);
    expect(JSON.stringify(elements)).not.toContain('More threads');
    expect(cardNodes(elements)).toBeLessThanOrEqual(174);

    const selecting = manager.action('owner', 'card-1', target.behaviors[0].value);
    await manager.response('b', socket, { messageId: JSON.parse(socket.send.mock.calls.at(-1)[0]).messageId, status: { threads: items } });
    await selecting;
    expect(bindings.getThreadSelection('owner', 'b')).toMatchObject({ status: 'valid', threadId: last.id });
    expect(JSON.stringify(patch.mock.calls.at(-1)[1])).toContain(`✓ ${last.name}`);
  });

  it('keeps response overflow linked to the exact device with refresh and thread pagination in its manager', async () => {
    connect('a', false); connect('b', false); const items = await inventory('b', 20); await sourceCard();
    const controls = manager.responseControls('owner', 'a', sourceElements)!;
    const response = (manager as any).responses.get(controls.token);
    expect([...response.offers.values()].filter((offer: any) => offer.op === 'select')).toHaveLength(20);
    expect([...response.offers.values()].some((offer: any) => offer.op === 'refresh')).toBe(false);
    expect(JSON.stringify(controls.elements)).not.toContain('More threads');
    expect(actions(controls.elements).filter(value => value.action === 'thread_manager_open')).toHaveLength(1);
    manager.bindResponse(controls.token, 'source-card', async () => {});
    await manager.action('owner', 'source-card', responseOffer(controls.token, 'detail', 'b'));
    const detail = [...(manager as any).cards.values()].at(-1) as any;
    expect(detail.device).toBe('b');
    const elements = create.mock.calls.at(-1)[1];
    expect(JSON.stringify(elements)).toContain('Page 1 / 2');
    expect([...detail.offers.values()].filter((offer: any) => offer.op === 'refresh'))
      .toEqual([expect.objectContaining({ binding: expect.objectContaining({ deviceId: 'b' }) })]);
    await click('detail');
    expect(JSON.stringify(patch.mock.calls.at(-1)[1])).toContain('Page 2 / 2');
    expect(JSON.stringify(patch.mock.calls.at(-1)[1])).toContain('b Project 19');
    const secondPage = [...detail.offers.values()].filter((offer: any) => offer.op === 'select');
    expect(secondPage.map((offer: any) => offer.threadId)).toEqual(
      Array.from({ length: 10 }, (_, index) => `b-thread-${index + 10}`));
    expect(cardNodes(patch.mock.calls.at(-1)[1])).toBeLessThanOrEqual(180);
    expect(store.getUserBinding('owner')?.activeDeviceId).toBe('a');
    expect(command).not.toHaveBeenCalled();
    const selecting = click('select');
    const socket = sockets.get('b');
    await manager.response('b', socket, { messageId: JSON.parse(socket.send.mock.calls.at(-1)[0]).messageId,
      status: { threads: items } });
    await selecting;
    expect(bindings.getThreadSelection('owner', 'b')).toMatchObject({ status: 'valid', threadId: 'b-thread-19' });
    const restored = new JsonStore(path.join(root, 'bindings.json'), 0); await restored.initialize();
    expect(new BindingManager(restored).getThreadSelection('owner', 'b')).toMatchObject({ status: 'valid', threadId: 'b-thread-19' });
    await restored.flush();
  });

  it.each([0, 1, 2, 3, 4, 7])('renders %i online devices adaptively without probing collapsed groups', async count => {
    for (let i = 0; i < count; i++) {
      const id = String.fromCharCode(97 + i);
      if (i >= 2) await bindings.bindUser('owner', id, `Device ${i}`);
      connect(id, false); await inventory(id, 10);
    }
    const before = store.getUserBinding('owner');
    await manager.open('owner');
    const card = [...(manager as any).cards.values()][0] as any;
    const offers = [...card.offers.values()] as any[];
    expect(offers.filter(o => o.op === 'new')).toHaveLength(count < 3 ? count : 1);
    expect(offers.filter(o => o.op === 'select')).toHaveLength((count < 3 ? count : 1) * 10);
    expect(offers.filter(o => o.op === 'expand')).toHaveLength(count < 3 ? 0 : Math.min(count, 5) - 1);
    const wire = JSON.stringify(create.mock.calls[0][1]);
    if (count >= 3) expect(wire).not.toContain('b Project');
    expect(cardNodes(create.mock.calls[0][1])).toBeLessThan(120);
    for (const [id, socket] of sockets) if (!card.visible.includes(id)) expect(socket.send).not.toHaveBeenCalled();
    expect(store.getUserBinding('owner')).toEqual(before);
  });

  it('keeps every device entry within the overview budget after five explicit expansions', async () => {
    for (const id of ['a', 'b', 'c', 'd', 'e']) {
      if (!['a', 'b'].includes(id)) await bindings.bindUser('owner', id, `Computer ${id}`);
      connect(id, false); await inventory(id, 20);
    }
    await manager.open('owner');
    const card = [...(manager as any).cards.values()][0] as any;
    for (const id of ['b', 'c', 'd', 'e']) card.expanded.add(id);
    const elements = await (manager as any).render(card);
    expect(cardNodes(elements)).toBeLessThanOrEqual(174);
    expect(card.visible).toContain('a');
    const visibleActions = actions(elements).filter(value => value.action === 'thread_manager');
    expect(new Set(visibleActions.map(value => value.op))).toEqual(new Set(card.offers.keys()));
    for (const id of ['a', 'b', 'c', 'd', 'e']) {
      expect([...card.offers.values()].some((offer: any) => offer.binding?.deviceId === id)).toBe(true);
    }
    const omitted = [...card.offers.entries()].find(([, offer]: any) => offer.op === 'expand');
    expect(omitted).toBeDefined();
    const [op, target] = omitted;
    expect(await manager.action('owner', card.cardId, { token: card.token, op })).toContain('limited space');
    const detail = [...(manager as any).cards.values()].at(-1) as any;
    expect(detail.device).toBe(target.binding.deviceId);
    const detailElements = create.mock.calls.at(-1)[1];
    expect(cardNodes(detailElements)).toBeLessThanOrEqual(174);
    expect(detailElements.filter((element: any) => element.tag === 'button')).toHaveLength(0);
    const selectManageRows = detailElements.filter((element: any) => element.columns?.[0]?.elements?.[0]?.text?.content === 'Select');
    expect(selectManageRows).toHaveLength(10);
    expect(selectManageRows.every((row: any) => row.columns.length === 2)).toBe(true);
  });

  it.each(['nodes', 'bytes'])('keeps whole rows and only rendered offers when constrained by %s', async limit => {
    connect('a', false); connect('b', false); await inventory('b', 10);
    const full = manager.responseControls('owner', 'a', sourceElements)!;
    const bytes = Buffer.byteLength(JSON.stringify(full.elements));
    const limited = manager.responseControls('owner', 'a', sourceElements,
      limit === 'nodes' ? cardNodes(full.elements) - 1 : 100, limit === 'bytes' ? bytes - 1 : 48000)!;
    const card = (manager as any).responses.get(limited.token);
    expect(cardNodes(limited.elements)).toBeLessThanOrEqual(limit === 'nodes' ? cardNodes(full.elements) - 1 : 100);
    expect(Buffer.byteLength(JSON.stringify(limited.elements))).toBeLessThanOrEqual(limit === 'bytes' ? bytes - 1 : 48000);
    expect(actions(limited.elements).filter(value => value.action === 'thread_manager').map(value => value.op).sort())
      .toEqual([...card.offers.keys()].sort());
    expect([...card.offers.values()].some((offer: any) => offer.op === 'select')).toBe(false);
    expect(JSON.stringify(limited.elements)).toContain('Expand');
    expect(actions(limited.elements).filter(value => value.action === 'thread_manager_open')).toHaveLength(1);
    expect(JSON.stringify(limited.elements)).not.toMatch(/Refresh threads|Threads & device/);
  });

  it.each(['fresh', 'stale', 'offline'])('preserves nested New and selection availability for %s inventories', async state => {
    connect('a', false); connect('b', false); await inventory('b', 20);
    if (state === 'stale') vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31000);
    if (state === 'offline') hub.unregisterConnection('b');
    await manager.open('owner', 'b');
    const elements = create.mock.calls.at(-1)[1];
    const buttons = elements.filter((element: any) => element.tag === 'column_set')
      .flatMap((row: any) => row.columns.flatMap((column: any) => column.elements));
    const next = buttons.find((button: any) => button.text.content.startsWith('+ New'));
    expect(next.text.content).toBe(state === 'fresh' ? '+ New (max)' : '+ New');
    expect(next.disabled).toBe(state !== 'stale');
    const select = buttons.filter((button: any) => button.text.content === 'Select');
    expect(select).toHaveLength(10);
    expect(select.every((button: any) => button.disabled === (state === 'offline'))).toBe(true);
    if (state !== 'fresh') expect(JSON.stringify(elements)).toContain('stale');
  });

  it('refuses impossible budgets before registering any response offers', () => {
    const count = (manager as any).responses.size;
    expect(manager.responseControls('owner', 'a', sourceElements, 1, 48000)).toBeUndefined();
    expect(manager.responseControls('owner', 'a', sourceElements, 100, 1)).toBeUndefined();
    expect((manager as any).responses.size).toBe(count);
  });

  it('opens an empty manager without a target or model request', async () => {
    await manager.open('unbound');
    expect(JSON.stringify(create.mock.calls[0][1])).toContain('No bound devices');
    expect(command).not.toHaveBeenCalled();
  });

  it('expands and collapses exact remote groups and keeps offline navigation separate from selection', async () => {
    await bindings.bindUser('owner', 'c', 'C');
    for (const id of ['a', 'b', 'c']) { connect(id); await inventory(id); }
    await bindings.bindUser('owner', 'offline', 'Offline workstation');
    const before = store.getUserBinding('owner');
    await manager.open('owner'); await vi.waitFor(() => expect(patch).toHaveBeenCalled());
    expect(JSON.stringify(patch.mock.calls.at(-1)[1])).not.toContain('Offline workstation');
    const renderedAction = (op: string, device?: string) => {
      const card = [...(manager as any).cards.values()][0] as any;
      const payload = actions(patch.mock.calls.at(-1)[1]).find(value => {
        const offer = card.offers.get(value.op);
        return offer?.op === op && (!device || offer.binding?.deviceId === device);
      });
      expect(payload).toBeDefined();
      return manager.action('owner', card.cardId, payload);
    };
    await renderedAction('expand', 'b');
    await vi.waitFor(() => expect(JSON.stringify(patch.mock.calls.at(-1)[1])).toContain('Collapse'));
    const expandedRows = patch.mock.calls.at(-1)[1].filter((element: any) => element.tag === 'column_set');
    expect(expandedRows.some((row: any) => row.columns.map((column: any) => column.elements[0].text.content).join('|')
      === 'Refresh threads|Threads & device|Collapse')).toBe(true);
    await renderedAction('refresh', 'b');
    await vi.waitFor(() => expect(JSON.stringify(patch.mock.calls.at(-1)[1])).toContain('Collapse'));
    await renderedAction('collapse', 'b');
    expect(JSON.stringify(patch.mock.calls.at(-1)[1])).not.toContain('Collapse');
    await renderedAction('offline');
    expect(JSON.stringify(patch.mock.calls.at(-1)[1])).toContain('Offline workstation');
    await click('overview');
    expect(store.getUserBinding('owner')).toEqual(before);
  });

  it('binds adaptive reply offers to the delivered card and selects the exact remote device', async () => {
    connect('a'); connect('b'); await inventory('b'); await sourceCard();
    const controls = manager.responseControls('owner', 'a', sourceElements)!;
    expect(actions(controls.elements).filter(v => v.action === 'thread_manager')).not.toHaveLength(0);
    const initial = responseOffer(controls.token, 'select', 'b');
    await expect(manager.action('owner', 'source-card', initial)).rejects.toThrow('expired');
    await expect(manager.action('owner', undefined as any, initial)).rejects.toThrow('expired');
    const update = vi.fn(async () => {});
    manager.bindResponse(controls.token, 'source-card', update);
    await vi.waitFor(() => expect(update).toHaveBeenCalled());
    const select = responseOffer(controls.token, 'select', 'b');
    await expect(manager.action('foreign', 'source-card', select)).rejects.toThrow('expired');
    await expect(manager.action('owner', 'forwarded', select)).rejects.toThrow('expired');
    await expect(manager.action('owner', 'source-card', select)).resolves.toContain('Saved target: B');
    expect(store.getUserBinding('owner')?.activeDeviceId).toBe('b');
    expect(store.getDeviceThreadSelection('owner', 'b')).toMatchObject({ threadId: 'default-id' });
    expect(store.getCardThread('source-card')).toMatchObject({ deviceId: 'a', threadId: 'default-id' });
    expect(JSON.stringify(update.mock.calls.at(-1))).toContain('Reply from: A');
    // Selecting the same target again is an intentional refresh, even on the previous display.
    await expect(manager.action('owner', 'source-card', select)).resolves.toContain('Saved target: B');
  });

  it('offers per-device New and coalesces double clicks on the original remote target', async () => {
    connect('a'); connect('b'); await inventory('a'); await inventory('b'); await sourceCard();
    const controls = manager.responseControls('owner', 'a', sourceElements)!;
    const update = vi.fn(async () => {}); manager.bindResponse(controls.token, 'source-card', update);
    await vi.waitFor(() => expect(update).toHaveBeenCalled());
    const target = responseOffer(controls.token, 'new', 'b');
    const [first, second] = await Promise.all([manager.action('owner', 'source-card', target), manager.action('owner', 'source-card', target)]);
    expect(first).toBe(second); expect(command).toHaveBeenCalledOnce();
    expect(command.mock.calls[0].slice(0, 3)).toEqual(['owner', 'b', '/thread new']);
    expect(store.getUserBinding('owner')?.activeDeviceId).toBe('a');
  });

  it.each(['offline', 'rebind', 'restart', 'expiry'])('rejects remote response actions after %s without reserving intent', async mode => {
    connect('a'); connect('b'); await inventory('b'); await sourceCard();
    const controls = manager.responseControls('owner', 'a', sourceElements)!;
    const update = vi.fn(async () => {}); manager.bindResponse(controls.token, 'source-card', update);
    await vi.waitFor(() => expect(update).toHaveBeenCalled());
    const target = responseOffer(controls.token, 'new', 'b');
    const fence = selections.capture('owner', 'a');
    if (mode === 'offline') { hub.unregisterConnection('b'); manager.disconnect('b'); }
    if (mode === 'rebind') { await bindings.unbindDevice('owner', 'b'); await bindings.bindUser('owner', 'b', 'Replacement'); }
    if (mode === 'restart') await manager.stop();
    if (mode === 'expiry') vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3600001);
    await expect(manager.action('owner', 'source-card', target)).rejects.toThrow();
    expect(selections.isCurrent(fence)).toBe(true); expect(command).not.toHaveBeenCalled();
  });

  it('does not wait for remote inventory when preparing a reply and truthfully renders unknown state', async () => {
    connect('a', false); const b = connect('b', false); await sourceCard();
    const controls = manager.responseControls('owner', 'a', sourceElements)!;
    expect(JSON.stringify(controls.elements)).toContain('unknown'); expect(b.send).not.toHaveBeenCalled();
    const update = vi.fn(async () => {}); manager.bindResponse(controls.token, 'source-card', update);
    await vi.waitFor(() => expect(b.send).toHaveBeenCalled());
    manager.disconnect('b');
    await vi.waitFor(() => expect(update).toHaveBeenCalled());
    expect(JSON.stringify(update.mock.calls.at(-1))).toContain('unavailable');
    expect(store.getUserBinding('owner')?.activeDeviceId).toBe('a');
  });

  it('degrades remote details under node and byte budgets and opens explicit detail when expansion cannot fit', async () => {
    connect('a'); connect('b'); await inventory('b', 10); await sourceCard();
    const controls = manager.responseControls('owner', 'a', sourceElements, 18, 3000)!;
    expect(cardNodes(controls.elements)).toBeLessThanOrEqual(18);
    expect(Buffer.byteLength(JSON.stringify(controls.elements))).toBeLessThanOrEqual(3000);
    expect(JSON.stringify(controls.elements)).not.toContain('b Project');
    expect(JSON.stringify(controls.elements)).toContain('Expand');
    const update = vi.fn(async () => {}); manager.bindResponse(controls.token, 'source-card', update);
    await Promise.resolve(); expect(update).not.toHaveBeenCalled();
    await manager.action('owner', 'source-card', responseOffer(controls.token, 'expand', 'b'));
    expect(create).toHaveBeenCalled();
    expect(store.getUserBinding('owner')?.activeDeviceId).toBe('a');
    expect(JSON.stringify(update.mock.calls)).toContain('assistant_threads');
  });

  it('shows all twenty remote choices on the same constrained reply card and returns to source choices', async () => {
    connect('a', false); connect('b', false); await inventory('b', 20); await sourceCard();
    const source = () => [{ tag: 'hr', element_id: 'assistant_threads' }, ...buttonRows(
      Array.from({ length: 21 }, (_, index) => ({ tag: 'button', text: { tag: 'plain_text', content: `Source ${index}` } }))
    )];
    const controls = manager.responseControls('owner', 'a', source, 140, 48000)!;
    const update = vi.fn(async () => {}); manager.bindResponse(controls.token, 'source-card', update, { nodes: 140, bytes: 48000 });
    await manager.action('owner', 'source-card', responseOffer(controls.token, 'expand', 'b'));
    const response = (manager as any).responses.get(controls.token);
    expect([...response.offers.values()].filter((offer: any) => offer.op === 'select')).toHaveLength(20);
    expect(JSON.stringify(update.mock.calls.at(-1)[0])).toContain('b Project 19');
    expect(cardNodes(update.mock.calls.at(-1)[0])).toBeLessThanOrEqual(140);
    expect(create).not.toHaveBeenCalled();
    await manager.action('owner', 'source-card', responseOffer(controls.token, 'collapse', 'b'));
    expect(JSON.stringify(update.mock.calls.at(-1)[0])).toContain('Source 20');
  });

  it('serializes response patches and prevents a stale view from overwriting the latest navigation', async () => {
    connect('a'); connect('b'); await inventory('b'); await sourceCard();
    await bindings.bindUser('owner', 'offline', 'Offline workstation');
    const controls = manager.responseControls('owner', 'a', sourceElements)!;
    const update = vi.fn(async () => {}); manager.bindResponse(controls.token, 'source-card', update);
    await vi.waitFor(() => expect(update).toHaveBeenCalled());
    let release!: () => void;
    update.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    const first = manager.action('owner', 'source-card', responseOffer(controls.token, 'offline'));
    await vi.waitFor(() => expect(release).toBeDefined());
    const second = manager.action('owner', 'source-card', responseOffer(controls.token, 'overview'));
    const calls = update.mock.calls.length;
    await Promise.resolve(); expect(update).toHaveBeenCalledTimes(calls);
    release(); await Promise.all([first, second]);
    expect(JSON.stringify(update.mock.calls.at(-1))).not.toContain('Offline workstation');
    expect(store.getUserBinding('owner')?.activeDeviceId).toBe('a');
  });

  it('retires unconfirmed response patches and never reports a successful selection update', async () => {
    connect('a'); connect('b'); await sourceCard();
    const controls = manager.responseControls('owner', 'a', sourceElements)!;
    const update = vi.fn(async () => {}); manager.bindResponse(controls.token, 'source-card', update);
    await vi.waitFor(() => expect(update).toHaveBeenCalled());
    update.mockRejectedValueOnce(new Error('Unconfirmed patch'));
    await expect(manager.action('owner', 'source-card', responseOffer(controls.token, 'select', 'b')))
      .resolves.toContain('The original card could not be refreshed. Opened a fresh thread list.');
    expect(create).toHaveBeenCalledOnce();
    expect(manager.hasResponse('source-card')).toBe(false);
    // The durable selection succeeded; the presentation failure must not pretend it was rolled back.
    expect(store.getUserBinding('owner')?.activeDeviceId).toBe('b');
  });

  it.each([false, true])('delivers a slow action outcome after its own view update (patch failure: %s)', async failed => {
    connect('a'); connect('b'); await manager.open('owner', 'b');
    await vi.waitFor(() => expect(patch).toHaveBeenCalled());
    let release!: () => void;
    command.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    const target = offered('new');
    const operation = manager.action('owner', target.cardId, target.payload);
    const current = manager.callbackCurrent('owner', target.cardId, target.payload);
    await vi.waitFor(() => expect(release).toBeDefined());
    vi.useFakeTimers();
    const ack = manager.acknowledge('owner', operation, current);
    await vi.advanceTimersByTimeAsync(1100); expect(await ack).toContain('pending');
    if (failed) patch.mockRejectedValueOnce(new Error('Synthetic unconfirmed patch'));
    release();
    await vi.waitFor(() => expect(notify).toHaveBeenCalledWith('owner', expect.stringContaining(failed ? 'The command was already sent.' : 'Creating a thread on B')));
    expect(notify).toHaveBeenCalledOnce();
    if (!failed) {
      // A completed New action does not strand the existing manager's navigation.
      await click('overview');
      expect(current()).toBe(false);
    }
  });

  it.each(['select', 'new', 'confirm-delete'])('coalesces slow %s execution and its delayed outcome', async op => {
    connect('a'); connect('b'); await manager.open('owner', 'b');
    await vi.waitFor(() => expect(patch).toHaveBeenCalled());
    if (op === 'confirm-delete') { await click('manage'); await click('delete'); }
    const target = offered(op);
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const original = manager.inventory.bind(manager);
    vi.spyOn(manager, 'inventory').mockImplementation(async (...args) => { await wait; return original(...args); });
    const current = manager.callbackCurrent('owner', target.cardId, target.payload);
    const first = manager.action('owner', target.cardId, target.payload);
    const second = manager.action('owner', target.cardId, target.payload);
    expect(second).toBe(first);
    vi.useFakeTimers();
    const acks = [manager.acknowledge('owner', first, current), manager.acknowledge('owner', second, current)];
    await vi.advanceTimersByTimeAsync(1100);
    expect(await Promise.all(acks)).toEqual([expect.stringContaining('pending'), expect.stringContaining('pending')]);
    release(); await first;
    await vi.waitFor(() => expect(notify).toHaveBeenCalledOnce());
    expect(command).toHaveBeenCalledTimes(op === 'select' ? 0 : 1);
    if (op === 'select') expect(store.getUserBinding('owner')?.activeDeviceId).toBe('b');
  });

  it.each(['select', 'new', 'alias-save', 'alias-clear', 'abort', 'confirm-clear', 'confirm-delete'])(
    'reports an already committed or dispatched %s when the following patch fails', async op => {
      connect('a'); connect('b'); await manager.open('owner', 'b');
      await vi.waitFor(() => expect(patch).toHaveBeenCalled());
      if (op === 'alias-save') await click('alias');
      if (['abort', 'confirm-clear', 'confirm-delete'].includes(op)) {
        await click('manage');
        if (op !== 'abort') await click(op === 'confirm-clear' ? 'clear' : 'delete');
      }
      patch.mockRejectedValueOnce(new Error('Card update was not confirmed. Retry the control.'));
      const action = click(op, { device_alias: 'Desk' });
      if (op === 'select') await expect(action).resolves.toContain('Opened a fresh thread list.');
      else await expect(action).rejects.toThrow('Do not repeat the action; reopen /thread to verify.');
      if (op === 'select') expect(store.getUserBinding('owner')?.activeDeviceId).toBe('b');
      if (op === 'alias-save') expect(display.label('owner', 'b', 'plain')).toBe('Desk');
      if (['new', 'abort', 'confirm-clear', 'confirm-delete'].includes(op)) expect(command).toHaveBeenCalledOnce();
    });

  it('omits single-page noise, duplicated offline navigation, and offers for omitted groups', async () => {
    connect('a'); await sourceCard();
    const controls = manager.responseControls('owner', 'a', sourceElements)!;
    expect(JSON.stringify(controls.elements)).not.toContain('Page 1 / 1');
    const update = vi.fn(async () => {}); manager.bindResponse(controls.token, 'source-card', update);
    await manager.action('owner', 'source-card', responseOffer(controls.token, 'offline'));
    const rendered = JSON.stringify(update.mock.calls.at(-1));
    expect(rendered).toContain('Online devices'); expect(rendered).not.toContain('Offline devices (');
    expect(rendered).toContain('View threads');
    expect(rendered).not.toMatch(/Refresh threads|Threads & device/);
    expect(actions(update.mock.calls.at(-1)[0]).filter(value => value.action === 'thread_manager_open')).toHaveLength(1);
    await manager.action('owner', 'source-card', responseOffer(controls.token, 'detail', 'b'));
    expect(([...(manager as any).cards.values()].at(-1) as any).device).toBe('b');
    expect(JSON.stringify(create.mock.calls.at(-1)[1])).toContain('Refresh');
    connect('b');
    const small = manager.responseControls('owner', 'a', sourceElements, cardNodes(sourceElements()) + 2, 48000)!;
    const card = (manager as any).responses.get(small.token);
    expect([...card.offers.values()].filter((offer: any) => offer.binding?.deviceId === 'b')).toHaveLength(0);
    expect(JSON.stringify(small.elements)).toContain('Manage threads');
    expect(cardNodes(small.elements)).toBeLessThanOrEqual(cardNodes(sourceElements()) + 2);
    expect(card.offers.size).toBe(0);
    expect(actions(small.elements).filter(value => value.action === 'thread_manager_open')).toHaveLength(1);
  });

  it('does not send a stale pending outcome after another response view supersedes the action', async () => {
    connect('a'); connect('b'); await sourceCard();
    const controls = manager.responseControls('owner', 'a', sourceElements)!;
    const update = vi.fn(async () => {}); manager.bindResponse(controls.token, 'source-card', update);
    await vi.waitFor(() => expect(update).toHaveBeenCalled());
    let release!: () => void;
    command.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    const target = responseOffer(controls.token, 'new', 'b');
    const operation = manager.action('owner', 'source-card', target);
    const current = manager.callbackCurrent('owner', 'source-card', target);
    await vi.waitFor(() => expect(release).toBeDefined());
    vi.useFakeTimers(); const ack = manager.acknowledge('owner', operation, current);
    await vi.advanceTimersByTimeAsync(1100); await ack;
    await manager.refreshResponse('source-card');
    release(); await operation; await Promise.resolve();
    expect(notify).not.toHaveBeenCalled();
  });

  it('paginates response groups while retaining source controls and separates duplicate labels', async () => {
    for (const id of ['a', 'b', 'c', 'd', 'e', 'f', 'g']) {
      await bindings.bindUser('owner', id, 'Workstation'); connect(id); await inventory(id);
    }
    await display.allocateBindings(); await sourceCard();
    const controls = manager.responseControls('owner', 'a', sourceElements)!;
    const update = vi.fn(async () => {}); manager.bindResponse(controls.token, 'source-card', update);
    await Promise.resolve(); expect(update).not.toHaveBeenCalled();
    expect(JSON.stringify(controls.elements)).toContain(display.get('owner', 'd')!.suffix);
    expect(JSON.stringify(controls.elements)).toContain(display.get('owner', 'c')!.suffix);
    await manager.action('owner', 'source-card', responseOffer(controls.token, 'overview'));
    const page = JSON.stringify(update.mock.calls.at(-1));
    expect(page).toContain('Page 2 / 2'); expect(page).toContain('Reply from: A');
    expect(page).toContain(display.get('owner', 'f')!.suffix);
    expect(page).not.toContain(display.get('owner', 'c')!.suffix);
    expect(store.getUserBinding('owner')?.activeDeviceId).toBe('a');
  });

  it('rechecks legacy remote shortcut source ownership after a delayed inventory', async () => {
    connect('a'); const socket = connect('b', false); await sourceCard();
    await display.recordRecent(store.getBindingLifetime('owner', 'b', 'schedule')!, 'project-id');
    const token = manager.recent('owner', 'a', 'source-card')[0].behaviors[0].value.token;
    const work = manager.shortcut('owner', token, 'source-card').catch(error => error);
    await vi.waitFor(() => expect(socket.send).toHaveBeenCalled());
    await bindings.invalidateDeviceCards('a');
    await manager.response('b', socket as any, { messageId: JSON.parse(socket.send.mock.calls.at(-1)[0]).messageId, status: { threads } });
    expect(await work).toBeInstanceOf(Error);
    expect(store.getUserBinding('owner')?.activeDeviceId).toBe('a');
  });

});
