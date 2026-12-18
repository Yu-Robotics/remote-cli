import { executionKey } from '../src/utils/ExecutionKey';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import { generateKeyPairSync } from 'crypto';
import { createServer as createHttpServer, type Server as HttpServer } from 'http';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { WebSocket } from 'ws';
import { RouterServer } from '../src/server';
import { FeishuLongConnHandler } from '../src/feishu/FeishuLongConnHandler';
import { JsonStore } from '../src/storage/JsonStore';
import { MessageType } from '../src/types';

class SyntheticSocket extends EventEmitter {
  readyState = WebSocket.OPEN;
  readonly sent: any[] = [];

  send(data: string): void { this.sent.push(JSON.parse(data)); }
  close(): void { this.readyState = WebSocket.CLOSED; this.emit('close'); }
  terminate(): void { this.readyState = WebSocket.CLOSED; this.emit('close'); }
  async receive(message: object): Promise<void> {
    const listener = this.listeners('message')[0] as (data: Buffer) => Promise<void>;
    await listener(Buffer.from(JSON.stringify(message)));
  }
}

describe('Router durable selected-thread integration', () => {
  let home: string;
  let previousHome: string | undefined;
  let storePath: string;
  let sequence: number;
  const stores: JsonStore[] = [];
  const servers: RouterServer[] = [];
  const sockets: SyntheticSocket[] = [];
  const httpServers: HttpServer[] = [];

  beforeEach(async () => {
    home = await fs.realpath(await fs.mkdtemp(path.join(process.cwd(), '.router-selection-integration-')));
    previousHome = process.env.HOME;
    process.env.HOME = home;
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    storePath = path.join(home, 'bindings.json');
    sequence = 0;
  });

  afterEach(async () => {
    for (const server of servers) {
      await (server as any).threadManager.stop();
      await (server as any).selectionCards.stop();
      for (const pending of (server as any).threadInventoryRequests.values()) clearTimeout(pending.timer);
      (server as any).threadInventoryRequests.clear();
    }
    for (const socket of sockets) if (socket.readyState === WebSocket.OPEN) socket.close();
    for (const server of servers) (server as any).wss?.close();
    for (const server of httpServers) server.close();
    for (const store of stores) await store.flush().catch(() => undefined);
    stores.length = servers.length = sockets.length = httpServers.length = 0;
    vi.restoreAllMocks();
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    await fs.rm(home, { recursive: true, force: true });
  });

  async function createRouter() {
    const store = new JsonStore(storePath, 0);
    stores.push(store);
    await store.initialize();
    const config = {
      getConfigPath: () => path.join(home, 'router.json'),
      get: (section: string, key?: string) => section === 'files' ? { enabled: false }
        : section === 'tips' ? { enabled: false }
        : section === 'websocket' && key === 'heartbeatInterval' ? 1000
        : section === 'feishu' ? 'synthetic' : undefined,
    } as any;
    const server = new RouterServer(config, store);
    servers.push(server);
    const feishu = (server as any).feishuLongConnHandler;
    feishu.onUserActivity = async () => undefined;
    vi.spyOn(feishu, 'setOnStartStreaming');
    vi.spyOn(feishu, 'sendStreamingStart').mockImplementation(async () => `card-${++sequence}`);
    vi.spyOn(feishu, 'sendMessage').mockResolvedValue(true);
    vi.spyOn(feishu, 'sendTaskNotificationCard').mockImplementation(async () => `manager-${++sequence}`);
    vi.spyOn(feishu, 'updateApprovalCard').mockResolvedValue(undefined);
    await (server as any).display.initialize();
    await (server as any).catalogs.initialize();
    await (server as any).selectionCards.initialize();
    vi.spyOn(feishu, 'finalizeStreamingMessage').mockResolvedValue(true);
    vi.spyOn(feishu as any, 'replyToMessage').mockResolvedValue(undefined);
    return { server, store, feishu, bindings: (server as any).bindingManager };
  }

  async function startLegacy(server: RouterServer, deviceId = 'device-a', capabilities?: Record<string, boolean>): Promise<SyntheticSocket> {
    const http = createHttpServer();
    httpServers.push(http);
    (server as any).setupWebSocket(http);
    const socket = new SyntheticSocket();
    sockets.push(socket);
    (server as any).wss.emit('connection', socket, { socket: { remoteAddress: 'synthetic' } });
    await socket.receive({ type: MessageType.BINDING_REQUEST, data: { deviceId, capabilities } });
    return socket;
  }

  it.each([true, false])('acknowledges a rejected history only after the separate final answer is confirmed (%s)', async delivered => {
    const context = await createRouter();
    await context.bindings.bindUser('user-a', 'device-a', 'Laptop');
    const socket = await startLegacy(context.server, 'device-a', { taskRecovery: true });
    const { feishu } = context;
    const error = { code: 230099, msg: 'ext=ErrCode: 200800; ErrMsg: rejected' };
    const patch = vi.fn().mockResolvedValue(error);
    const create = vi.fn().mockResolvedValue(delivered ? { code: 0, data: { message_id: 'answer-card' } } : error);
    feishu.client = { im: { message: { patch, create } } };
    feishu.finalizeStreamingMessage.mockImplementation(FeishuLongConnHandler.prototype.finalizeStreamingMessage);
    await feishu.onStartStreaming('card-task', 'user-a', 'root-card', 'device-a', 'default-id');
    const stream = (context.server as any).streamingMessages.get(executionKey('device-a', 'card-task'));
    stream.elements = [{ tag: 'collapsible_panel', element_id: 'tc_1',
      elements: [{ tag: 'markdown', content: 'Earlier tool history' }] }];
    stream.currentTextContent = 'Original final answer';
    const response = { type: 'response', messageId: 'card-task', openId: 'user-a', threadId: 'default-id',
      success: true, output: 'Unfiltered backend transcript' };
    await socket.receive(response);
    const receipts = () => socket.sent.filter(item => item.type === 'task_result_ack' && item.messageId === 'card-task');
    expect(receipts()).toHaveLength(delivered ? 1 : 0);
    expect(create).toHaveBeenCalledOnce();
    const content = create.mock.calls[0][0].data.content;
    expect(content).toContain('Original final answer');
    expect(content).not.toMatch(/Earlier tool history|Unfiltered backend transcript|Task status recovered/);
    expect(feishu.sendMessage).not.toHaveBeenCalled();
    if (delivered) {
      expect(await (context.server as any).resolveCardThread('answer-card', 'user-a'))
        .toEqual({ threadId: 'default-id', deviceId: 'device-a' });
      await socket.receive(response);
      expect(receipts()).toHaveLength(2);
      expect(create).toHaveBeenCalledOnce();
    } else {
      expect((context.server as any).isCompletedTask('card-task', 'device-a')).toBe(false);
    }
  });

  it.each(['/device switch device-b', '/device 2'])('preserves legacy typed switching and original reply routes with %s', async command => {
    const context = await createRouter();
    await context.bindings.bindUser('user-a', 'device-a', 'Laptop');
    await context.bindings.bindUser('user-a', 'device-b', 'Workstation');
    await register(context, 'old-thread-card');
    await startLegacy(context.server, 'device-b');
    const create = vi.spyOn(context.feishu.client.im.message, 'create').mockResolvedValue({ code: 0, data: { message_id: 'picker' } });
    const intent = vi.spyOn(context.feishu, 'onDeviceSwitchIntent');
    await context.feishu.handleCommand('user-a', 'incoming-picker', '/device');
    const original = JSON.parse((create.mock.calls[0][0] as any).data.content);
    expect(original.header.title.content).toContain('Device settings');
    expect(JSON.stringify(original)).toContain('Offline');
    expect(JSON.stringify(original)).toContain('Selected');
    expect(JSON.stringify(original)).not.toContain('Switch');
    const opener = original.body.elements.find((e: any) => e.text?.content === 'Manage threads').behaviors[0].value;
    const open = vi.spyOn((context.server as any).threadManager, 'open').mockResolvedValue(undefined);
    await context.feishu.handleCardAction({ operator: { open_id: 'user-a' }, context: { open_message_id: 'picker' }, action: { value: opener } });
    expect(open).toHaveBeenCalledWith('user-a'); expect(intent).not.toHaveBeenCalled();
    expect(context.store.getUserBinding('user-a').activeDeviceId).toBe('device-a');
    await context.feishu.handleCommand('user-a', 'typed-switch', command);
    expect(intent).toHaveBeenCalledWith('user-a', 'device-b');
    expect(context.store.getUserBinding('user-a').activeDeviceId).toBe('device-b');
    expect(context.store.getCardThread('old-thread-card')).toMatchObject({ deviceId: 'device-a', threadId: 'default-id' });
    const sourceSocket = await startLegacy(context.server, 'device-a');
    await text(context, 'original reply', 'old-thread-card');
    expect(commands(sourceSocket)).toContainEqual(expect.objectContaining({ content: 'original reply', threadId: 'default-id' }));
    expect(context.store.getUserBinding('user-a').activeDeviceId).toBe('device-b');
    await context.feishu.handleCommand('user-a', 'typed-back', '/device device-a');
    expect(context.store.getUserBinding('user-a').activeDeviceId).toBe('device-a');
    expect(context.store.getCardThread('old-thread-card')).toMatchObject({ deviceId: 'device-a', threadId: 'default-id' });
  });

  async function select(context: any, cardId: string, deviceId: string, threadId: string, openId = 'user-a') {
    await register(context, cardId, threadId, deviceId, openId);
    await (context.server as any).selections.select(openId, deviceId, threadId, threadId);
  }

  async function register(context: any, cardId: string, threadId = 'default-id', deviceId = 'device-a', openId = 'user-a',
    expiresAt = Date.now() + 7 * 24 * 60 * 60 * 1000) {
    await (context.server as any).registerCardThread(cardId, { threadId, deviceId, openId,
      epoch: context.store.getCardThreadEpoch(openId, deviceId), expiresAt });
  }

  async function answerSelection(context: any, socket: SyntheticSocket, threads: any[]) {
    let request: any;
    await vi.waitFor(() => {
      request = socket.sent.find(message => message.type === 'status'
        && (context.server as any).threadInventoryRequests.get(message.messageId)?.selection);
      expect(request).toBeDefined();
    });
    await socket.receive({ type: 'status', messageId: request.messageId, status: { threads } });
  }

  async function click(context: any, socket: SyntheticSocket, cardId: string, threadId: string,
    threads = [{ id: 'default-id', name: 'default', status: 'idle' }, { id: threadId, name: 'Verified name', status: 'idle' }]) {
    const pending = context.feishu.handleCardAction({ operator: { open_id: 'user-a' },
      context: { open_message_id: cardId }, action: { value: { action: 'switch_thread', threadId, threadName: 'Untrusted label' } } });
    await answerSelection(context, socket, threads);
    return pending;
  }

  async function text(context: any, content: string, parentId?: string, openId = 'user-a') {
    await context.feishu.handleMessageEvent({
      sender: { sender_id: { open_id: openId } },
      message: { message_type: 'text', message_id: `incoming-${++sequence}`, content: JSON.stringify({ text: content }), parent_id: parentId },
    });
  }

  function commands(socket: SyntheticSocket): any[] {
    return socket.sent.filter(message => message.type === MessageType.COMMAND);
  }

  const numbered = [
    { id: 'default-id', name: 'default', status: 'idle' },
    ...Array.from({ length: 11 }, (_, index) => ({
      id: `slot-${index + 2}`, name: `thread-${index + 2}`, status: 'idle',
    })),
  ];

  it('does not route unquoted messages to the old selection while a switch is being verified', async () => {
    const context = await createRouter();
    await context.bindings.bindUser('user-a', 'device-a', 'Laptop');
    const socket = await startLegacy(context.server);
    await select(context, 'source', 'device-a', 'slot-9');
    const selection = context.feishu.onCardSwitchThread('user-a', 'source', 'slot-12');
    await vi.waitFor(() => expect(socket.sent.some(message => message.type === 'status')).toBe(true));
    const download = vi.spyOn(context.feishu, 'downloadFeishuImage').mockResolvedValue({ type: 'image', data: 'fixture' });
    await context.feishu.handleMessageEvent({ sender: { sender_id: { open_id: 'user-a' } },
      message: { message_type: 'image', message_id: 'early-image', content: JSON.stringify({ image_key: 'image' }) } });
    expect(download).not.toHaveBeenCalled();
    await text(context, 'too early');
    await text(context, '/status');
    await text(context, '/skills');
    await context.feishu.openCommandMenu('user-a');
    expect(context.feishu.sendMessage).toHaveBeenCalledWith('user-a', expect.stringContaining('switch in progress'));
    await text(context, '/thread');
    expect(context.feishu.sendTaskNotificationCard).toHaveBeenCalledOnce();
    await context.feishu.handleMessageEvent({ sender: { sender_id: { open_id: 'user-a' } },
      message: { message_type: 'file', message_id: 'pending-file',
        content: JSON.stringify({ file_key: 'fixture-key', file_name: 'report.txt' }) } });
    await text(context, 'deliberate reply', 'source');
    await answerSelection(context, socket, numbered);
    await selection;
    await text(context, 'after confirmation');
    expect(commands(socket).map(message => [message.content, message.threadId])).toEqual([
      ['deliberate reply', 'slot-9'], ['after confirmation', 'slot-12'],
    ]);
    expect(context.feishu.replyToMessage).toHaveBeenCalledTimes(5);
    for (const [, message] of context.feishu.replyToMessage.mock.calls) expect(message).toContain('switch in progress');
  });

  it.each(['hello', '/status'])('does not redirect %s when a switch completes during device lookup', async content => {
    const context = await createRouter();
    await context.bindings.bindUser('user-a', 'device-a', 'Laptop');
    const socket = await startLegacy(context.server);
    await select(context, 'source', 'device-a', 'slot-9');
    const bindings = context.feishu.bindingManager;
    const getActiveDevice = bindings.getActiveDevice.bind(bindings);
    vi.spyOn(bindings, 'getActiveDevice').mockImplementationOnce(async () => {
      await click(context, socket, 'source', 'slot-12', numbered);
      return getActiveDevice('user-a');
    });
    await text(context, content);
    expect(context.store.getDeviceThreadSelection('user-a', 'device-a')).toMatchObject({ threadId: 'slot-12' });
    expect(commands(socket)).toHaveLength(0);
    expect(context.feishu.replyToMessage).toHaveBeenCalledWith(expect.any(String), expect.stringContaining('resend'));
    await text(context, 'after confirmation');
    expect(commands(socket).map(command => command.threadId)).toEqual(['slot-12']);
  });

  it('never redirects an image when a switch completes during download', async () => {
    const context = await createRouter();
    await context.bindings.bindUser('user-a', 'device-a', 'Laptop');
    const socket = await startLegacy(context.server);
    await select(context, 'source', 'device-a', 'slot-9');
    vi.spyOn(context.feishu, 'downloadFeishuImage').mockImplementationOnce(async () => {
      await click(context, socket, 'source', 'slot-12', numbered);
      return { type: 'image', data: 'fixture' };
    });
    await context.feishu.handleMessageEvent({ sender: { sender_id: { open_id: 'user-a' } },
      message: { message_type: 'image', message_id: 'delayed-image', content: JSON.stringify({ image_key: 'image' }) } });
    expect(commands(socket)).toHaveLength(0);
    expect(context.feishu.replyToMessage).toHaveBeenCalledWith('delayed-image', expect.stringContaining('not sent'));
  });

  it('ignores a repeated switch event after a later choice but accepts a fresh click on the same button', async () => {
    const context = await createRouter();
    await context.bindings.bindUser('user-a', 'device-a', 'Laptop');
    const socket = await startLegacy(context.server);
    await register(context, 'source');
    vi.spyOn(context.feishu, 'refreshThreadSwitchButtons').mockResolvedValue(true);
    const chooseNine = (id: string) => context.feishu.handleCardAction({ event_id: id, operator: { open_id: 'user-a' },
      context: { open_message_id: 'source' }, action: { value: { action: 'switch_thread', threadId: 'slot-9' } } });
    const first = chooseNine('click-first');
    await answerSelection(context, socket, numbered);
    expect((await first).toast.type).toBe('success');
    expect((await click(context, socket, 'source', 'slot-12', numbered)).toast.type).toBe('success');
    expect((await chooseNine('click-first')).toast.type).toBe('info');
    expect(socket.sent.filter(message => message.type === 'status')).toHaveLength(2);
    await text(context, 'after repeated delivery');
    expect(commands(socket).at(-1).threadId).toBe('slot-12');
    const again = chooseNine('click-again');
    await answerSelection(context, socket, numbered);
    expect((await again).toast.type).toBe('success');
    await text(context, 'after fresh click');
    expect(commands(socket).at(-1).threadId).toBe('slot-9');
  });

  it('remembers a consumed switch after restart even if its target was already selected', async () => {
    const initial = await createRouter();
    await initial.bindings.bindUser('user-a', 'device-a', 'Laptop');
    const socket = await startLegacy(initial.server);
    await select(initial, 'source', 'device-a', 'slot-9');
    vi.spyOn(initial.feishu, 'refreshThreadSwitchButtons').mockResolvedValue(true);
    const event = { event_id: 'synthetic-switch-event', operator: { open_id: 'user-a' },
      context: { open_message_id: 'source' }, action: { value: { action: 'switch_thread', threadId: 'slot-9' } } };
    const first = initial.feishu.handleCardAction(event);
    await answerSelection(initial, socket, numbered);
    expect((await first).toast.type).toBe('success');
    await click(initial, socket, 'source', 'slot-12', numbered);
    socket.close();
    await initial.store.flush();
    expect(await fs.readFile(storePath, 'utf8')).not.toContain(event.event_id);
    const restored = await createRouter();
    const replacement = await startLegacy(restored.server);
    expect((await restored.feishu.handleCardAction(event)).toast.content).toContain('already received');
    expect(replacement.sent.filter(message => message.type === 'status')).toHaveLength(0);
    await text(restored, 'after restart');
    expect(commands(replacement).at(-1).threadId).toBe('slot-12');
    const fresh = restored.feishu.handleCardAction({ ...event, event_id: 'synthetic-new-click' });
    await answerSelection(restored, replacement, numbered);
    expect((await fresh).toast).toMatchObject({ type: 'info', content: expect.stringContaining('Opened a fresh thread list') });
    expect(restored.store.getDeviceThreadSelection('user-a', 'device-a')).toMatchObject({ threadId: 'slot-9' });
  });

  it.each([true, false])('recovers a saved preference after display failure with catalog storage available: %s', async available => {
    const context = await createRouter();
    await context.bindings.bindUser('user-a', 'device-a', 'Laptop');
    const socket = await startLegacy(context.server);
    await select(context, 'source', 'device-a', 'slot-9');
    vi.spyOn(context.feishu, 'refreshThreadSwitchButtons').mockRejectedValue(new Error('Synthetic patch failure'));
    if (!available) {
      vi.spyOn((context.server as any).catalogs, 'available', 'get').mockReturnValue(false);
      vi.spyOn((context.server as any).catalogs, 'accept').mockResolvedValue(false);
    }
    for (const attempt of ['changed', 'unchanged']) {
      const result = await click(context, socket, 'source', 'slot-12', numbered);
      expect(result.toast.content).toContain('thread-12');
      expect(result.toast.type).toBe('info');
      expect(result.toast.content).toContain('Opened a fresh thread list');
      expect(result.toast.content).not.toContain('Confirmed at');
      const replacement = context.feishu.sendTaskNotificationCard.mock.calls.at(-1)[1];
      expect(replacement[0].content).toBe('Send next to: Laptop / thread\\-12');
      expect(JSON.stringify(replacement)).toContain('✓ 12');
      await text(context, attempt);
      expect(commands(socket).at(-1).threadId).toBe('slot-12');
    }
  });

  it('recovers a 10 to 5 switch when a failed earlier update retires the controller before repaint', async () => {
    const context = await createRouter();
    await context.bindings.bindUser('user-a', 'device-a', 'Laptop');
    const socket = await startLegacy(context.server);
    await select(context, 'original', 'device-a', 'slot-10');
    const { feishu } = context;
    feishu.finalizeStreamingMessage.mockRestore();
    let visible: any[] = [];
    const patch = vi.spyOn(feishu.client.im.message, 'patch').mockImplementation(async ({ data }: any) => {
      visible = JSON.parse(data.content).body.elements;
      return { code: 0 };
    });
    expect(await feishu.finalizeStreamingMessage('original', [], undefined, 'user-a', undefined, 'thread-10', numbered, 'slot-10')).toBe(true);
    expect(JSON.stringify(visible)).toContain('✓ 10');
    let release!: () => void;
    patch.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve({ code: 9999 }); }));
    const manager = (context.server as any).threadManager;
    const prior = manager.refreshResponse('original').catch(() => false);
    await vi.waitFor(() => expect(release).toBeDefined());
    const repaint = vi.spyOn(manager, 'refreshResponse');
    const pending = click(context, socket, 'original', 'slot-5', numbered);
    try { await vi.waitFor(() => expect(repaint).toHaveBeenCalled()); }
    finally { release(); }
    await prior;
    const { toast } = await pending;
    expect(toast.type).toBe('info');
    expect(toast.content).toContain('Saved target: Laptop / thread-5');
    expect(toast.content).toContain('Opened a fresh thread list');
    expect(toast.content).not.toContain('Confirmed');
    expect(JSON.stringify(visible)).toContain('✓ 10');
    expect(feishu.sendTaskNotificationCard).toHaveBeenCalledOnce();
    expect(JSON.stringify(feishu.sendTaskNotificationCard.mock.calls[0][1])).toContain('✓ 5');
    await text(context, 'ordinary');
    await text(context, 'quote', 'original');
    expect(commands(socket).map(command => command.threadId)).toEqual(['slot-5', 'slot-10']);
  });

  it('reports the saved target and offers /thread when replacement delivery also fails', async () => {
    const context = await createRouter();
    await context.bindings.bindUser('user-a', 'device-a', 'Laptop');
    const socket = await startLegacy(context.server);
    await select(context, 'original', 'device-a', 'slot-10');
    context.feishu.sendTaskNotificationCard.mockResolvedValueOnce(null);
    const { toast } = await click(context, socket, 'original', 'slot-5', numbered);
    expect(toast.type).toBe('info');
    expect(toast.content).toContain('Saved target: Laptop / thread-5');
    expect(toast.content).toContain('Check /thread');
    expect(toast.content).not.toContain('Opened');
    expect(context.feishu.sendTaskNotificationCard).toHaveBeenCalledOnce();
    await text(context, 'ordinary');
    expect(commands(socket).at(-1).threadId).toBe('slot-5');
  });

  it('consumes an original reply New delivery once across a restart and allows a fresh click', async () => {
    const context = await createRouter();
    await context.bindings.bindUser('user-a', 'device-a', 'Laptop');
    await register(context, 'original');
    const event = { event_id: 'synthetic-new-delivery', operator: { open_id: 'user-a' },
      context: { open_message_id: 'original' }, action: { value: { action: 'new_thread' } } };
    const send = vi.spyOn((context.server as any).threadManager, 'newThread').mockResolvedValue('Creating');
    await Promise.all([context.feishu.handleCardAction(event), context.feishu.handleCardAction(event)]);
    expect(send).toHaveBeenCalledOnce();
    expect(await fs.readFile(storePath, 'utf8')).not.toContain(event.event_id);
    const restored = await createRouter();
    const retry = vi.spyOn((restored.server as any).threadManager, 'newThread').mockResolvedValue('Creating');
    expect((await restored.feishu.handleCardAction(event)).toast.content).toContain('already received');
    expect(retry).not.toHaveBeenCalled();
    await restored.feishu.handleCardAction({ ...event, event_id: 'synthetic-another-delivery' });
    expect(retry).toHaveBeenCalledOnce();
  });

  it('preserves remote controls when the original adaptive reply controller expires', async () => {
    const context = await createRouter();
    await context.bindings.bindUser('user-a', 'device-a', 'Laptop');
    await context.bindings.bindUser('user-a', 'device-b', 'Desktop');
    const socket = await startLegacy(context.server);
    await select(context, 'original', 'device-a', 'slot-10');
    const { feishu } = context;
    feishu.finalizeStreamingMessage.mockRestore();
    const patch = vi.spyOn(feishu.client.im.message, 'patch').mockResolvedValue({ code: 0 });
    expect(await feishu.finalizeStreamingMessage('original', [], undefined, 'user-a', undefined, 'thread-10', numbered, 'slot-10')).toBe(true);
    expect(patch.mock.calls[0][0].data.content).toContain('Offline devices');
    const manager = (context.server as any).threadManager;
    expect(manager.hasResponse('original')).toBe(true);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3600001);
    expect(manager.hasResponse('original')).toBe(false);
    const { toast } = await click(context, socket, 'original', 'slot-5', numbered);
    expect(toast.content).toContain('Opened a fresh thread list');
    expect(patch).toHaveBeenCalledOnce();
    expect(context.store.getDeviceThreadSelection('user-a', 'device-a')).toMatchObject({ threadId: 'slot-5' });
  });

  it('updates activity on the newest reply in chat order and preserves its body, controls and mapping', async () => {
    const context = await createRouter();
    await context.bindings.bindUser('user-a', 'device-a', 'Laptop');
    const socket = await startLegacy(context.server, 'device-a', {
      taskRecovery: true, queueStarted: true, scheduleResultsV1: true, hostSchedulesV1: true, threadActivityV1: true,
    });
    const { feishu } = context;
    feishu.finalizeStreamingMessage.mockRestore();
    const patch = vi.spyOn(feishu.client.im.message, 'patch').mockResolvedValue({ code: 0 });
    for (const id of ['first', 'second']) {
      feishu.setCardSource(id, 'user-a', 'device-a');
      await register(context, id, 'slot-9');
    }
    for (const id of ['second', 'first']) {
      const ok = await feishu.finalizeStreamingMessage(id, [{ tag: 'markdown', content: 'Answer ' + id }],
        undefined, 'user-a', undefined, 'thread-9', numbered, 'slot-9');
      expect(ok).toBe(true);
    }
    const original = JSON.parse((patch.mock.calls[0][0] as any).data.content).body.elements;
    const mapping = context.store.getCardThread('second');
    patch.mockClear();
    vi.useFakeTimers();
    try {
      const active = [{ id: 'slot-9', name: 'thread-9', status: 'waiting' }];
      await socket.receive({ type: 'thread_activity', active });
      await vi.advanceTimersByTimeAsync(1200);
      expect(patch).toHaveBeenCalledOnce();
      const { path, data } = patch.mock.calls[0][0] as any;
      expect(path.message_id).toBe('second');
      const elements = JSON.parse(data.content).body.elements;
      const index = elements.findIndex((e: any) => e.content?.includes('Waiting #9'));
      expect(index).toBeGreaterThan(0);
      expect(elements[index - 1].content).toContain('Reply from');
      expect(elements[index + 1].tag).toBe('column_set');
      elements.splice(index, 1);
      expect(elements).toEqual(original);
      expect(context.store.getCardThread('second')).toEqual(mapping);
      expect(context.store.getDeviceThreadSelection('user-a', 'device-a').status).toBe('none');
      await socket.receive({ type: 'thread_activity', active: [] });
      await vi.advanceTimersByTimeAsync(1100);
      expect(JSON.parse((patch.mock.calls[1][0] as any).data.content).body.elements).toEqual(original);
    } finally { vi.useRealTimers(); }
  });

  it.each(['cancel', 'started'])('never repaints activity over a queue receipt on the final continuation page (%s)', async action => {
    const context = await createRouter();
    await context.bindings.bindUser('user-a', 'device-a', 'Laptop');
    const socket = await startLegacy(context.server, 'device-a', {
      taskRecovery: true, queueStarted: true, scheduleResultsV1: true, hostSchedulesV1: true, threadActivityV1: true,
    });
    const { feishu } = context;
    feishu.finalizeStreamingMessage.mockRestore();
    const patch = vi.spyOn(feishu.client.im.message, 'patch').mockResolvedValue({ code: 0 });
    vi.spyOn(feishu.client.im.message, 'create').mockImplementation(async () => ({
      code: 0, data: { message_id: 'continuation-' + ++sequence },
    }));
    await register(context, 'root');
    const queue = { id: 'item', threadId: 'slot-9', threadName: 'thread-9', backend: 'codex',
      cwd: 'project', preview: 'Request', pendingCount: 0, expiresAt: Date.now() + 60000 };
    const body = Array.from({ length: 350 }, (_, index) => ({ tag: 'markdown', content: 'Answer ' + index }));
    let tail = '';
    const ok = await feishu.finalizeStreamingMessage('root', body, undefined, 'user-a', undefined, 'thread-9',
      numbered, 'slot-9', queue, undefined, true, { onDelivered: async (ids: string[], queueCard: string) => {
        tail = ids.at(-1)!;
        expect(queueCard).toBe(tail);
        await register(context, tail, 'slot-9');
      } });
    expect(ok).toBe(true);
    expect(tail).toContain('continuation-');
    expect(feishu.threadManager.hasResponse(tail)).toBe(true);
    patch.mockClear();
    vi.useFakeTimers();
    try {
      await socket.receive({ type: 'thread_activity', active: [{ id: 'slot-9', name: 'thread-9', status: 'waiting' }] });
      await vi.advanceTimersByTimeAsync(1100);
      expect(patch).toHaveBeenCalledOnce();
      const last = patch.mock.calls[0][0] as any;
      expect(last.path.message_id).toBe(tail);
      expect(last.data.content).toContain('Waiting #9');
      expect(last.data.content).toContain('queue_cancel');
      await socket.receive({ type: 'thread_activity', active: [] });
      if (action === 'started') await feishu.markQueueCardStarted(tail);
      else await feishu.updateQueueConfirmationCard(tail, action, () => true);
      expect(feishu.threadManager.hasResponse(tail)).toBe(false);
      await vi.advanceTimersByTimeAsync(5000);
      expect(patch).toHaveBeenCalledTimes(2);
      expect((patch.mock.calls[1][0] as any).data.content).not.toContain('queue_cancel');
      expect(await feishu.refreshThreadSwitchButtons(tail, 'device-a', 'slot-9')).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it('refreshes an old card when its requested thread is already selected and keeps replies on the original thread', async () => {
    const context = await createRouter();
    await context.bindings.bindUser('user-a', 'device-a', 'Laptop');
    const socket = await startLegacy(context.server);
    await select(context, 'first-card', 'device-a', 'slot-9');
    await register(context, 'second-card', 'slot-9');
    const { feishu } = context;
    feishu.finalizeStreamingMessage.mockRestore();
    const cards = new Map<string, any[]>();
    vi.spyOn(feishu.client.im.message, 'patch').mockImplementation(async ({ path, data }: any) => {
      cards.set(path.message_id, JSON.parse(data.content).body.elements);
      return { code: 0 };
    });
    const buttons = (card: string) => cards.get(card)!.flatMap(row => row.columns ?? [])
      .map(column => column.elements[0]).filter(button => button.behaviors?.[0].value.action === 'switch_thread');
    const highlighted = (card: string) => buttons(card).filter(button => button.type === 'primary')
      .map(button => button.behaviors[0].value.threadId);
    for (const card of ['first-card', 'second-card']) {
      expect(await feishu.finalizeStreamingMessage(card, [], undefined, 'user-a', undefined, 'thread-9', numbered, 'slot-9')).toBe(true);
      expect(highlighted(card)).toEqual(['slot-9']);
    }
    const choose = async (card: string) => {
      const value = buttons(card).find(button => button.text.content === '12').behaviors[0].value;
      const result = feishu.handleCardAction({ operator: { open_id: 'user-a' }, context: { open_message_id: card }, action: { value } });
      await answerSelection(context, socket, numbered);
      expect((await result).toast.type).toBe('success');
    };
    await choose('first-card');
    expect(highlighted('first-card')).toEqual(['slot-12']);
    expect(highlighted('second-card')).toEqual(['slot-9']);
    await text(context, 'first message');
    const [first] = commands(socket);
    expect(first.threadId).toBe('slot-12');
    await socket.receive({ type: MessageType.RESPONSE, messageId: first.messageId, openId: 'user-a',
      threadId: first.threadId, success: true, output: 'Done', threads: numbered });
    expect(context.store.getDeviceThreadSelection('user-a', 'device-a')).toMatchObject({ threadId: 'slot-12' });
    const revision = context.store.getSelectionRevision('user-a');
    await choose('second-card');
    expect(highlighted('second-card')).toEqual(['slot-12']);
    expect(cards.get('second-card')).toContainEqual(expect.objectContaining({
      content: expect.stringContaining('thread-9\n**New messages at last update:** thread-12'),
    }));
    expect(context.store.getSelectionRevision('user-a')).toBe(revision);
    expect(context.store.getCardThread('second-card')).toMatchObject({ threadId: 'slot-9' });
    await text(context, 'quoted', 'second-card');
    await text(context, 'next message');
    expect(commands(socket).map(command => command.threadId)).toEqual(['slot-12', 'slot-9', 'slot-12']);
  });

  it.each([false, true])('keeps remote deletion receipts non-routable (initial card unavailable: %s)', async noCard => {
    const context = await createRouter();
    await context.bindings.bindUser('user-a', 'device-a', 'Laptop');
    await context.bindings.bindUser('user-a', 'device-b', 'Workstation');
    await context.bindings.selectDeviceThread('user-a', 'device-a', 'selected-thread');
    const socket = await startLegacy(context.server, 'device-b');
    if (noCard) context.feishu.sendStreamingStart.mockResolvedValueOnce(null);
    vi.spyOn(context.feishu, 'sendMessageWithReceipt').mockResolvedValue('receipt-card');
    await context.feishu.sendManagedCommand('user-a', 'device-b', '/thread delete project',
      { id: 'deleted-thread', name: 'project', status: 'idle' }, undefined, () => true, true);
    const command = commands(socket).at(-1);
    expect(command).toMatchObject({ threadId: 'deleted-thread', content: '/thread delete project' });
    await socket.receive({ type: MessageType.RESPONSE, messageId: command.messageId, openId: 'user-a',
      threadId: 'deleted-thread', success: true, output: 'Thread deleted.',
      threads: [{ id: 'default-b', name: 'default', status: 'idle' }] });
    expect(context.store.getCardThread('receipt-card')).toBeUndefined();
    expect(context.store.getCardThread('card-1')).toBeUndefined();
    expect((context.server as any).streamingMessages.has(executionKey('device-b', command.messageId))).toBe(false);
    expect((await context.bindings.getActiveDevice('user-a')).deviceId).toBe('device-a');
    expect(context.store.getDeviceThreadSelection('user-a', 'device-a')).toEqual({ status: 'valid', threadId: 'selected-thread' });
    if (noCard) expect(context.feishu.sendMessageWithReceipt).toHaveBeenCalledWith('user-a',
      expect.stringContaining('Device: Workstation / project'));
    else expect(context.feishu.finalizeStreamingMessage.mock.calls.at(-1)[6]).toBeUndefined();
  });

  it.each(['provenance', 'selection'] as const)(
    'keeps a card switch valid when unrelated routing metadata is saved during %s validation', async stage => {
      const context = await createRouter();
      await context.bindings.bindUser('user-a', 'device-a', 'A');
      await register(context, 'original-card');
      const socket = await startLegacy(context.server);
      let release!: () => void;
      let entered!: () => void;
      const blocked = new Promise<void>(resolve => { release = resolve; });
      const started = new Promise<void>(resolve => { entered = resolve; });
      const method = stage === 'provenance' ? 'getDeviceBinding' : 'selectDeviceThread';
      const original = context.bindings[method].bind(context.bindings);
      vi.spyOn(context.bindings, method).mockImplementationOnce(async (...args: unknown[]) => {
        entered();
        await blocked;
        return original(...args);
      });
      const pending = click(context, socket, 'original-card', 'target');
      try {
        await started;
        await register(context, 'unrelated-card', 'another-thread');
      } finally {
        release();
      }
      expect((await pending).toast).toMatchObject({ type: 'info', content: expect.stringContaining('Saved target:') });
      expect(context.store.getDeviceThreadSelection('user-a', 'device-a')).toMatchObject({ threadId: 'target' });
      await text(context, 'continue-after-concurrent-card');
      expect(commands(socket).at(-1)).toMatchObject({ threadId: 'target' });
    },
  );

  it('routes through a restored selection after fresh storage and legacy registration', async () => {
    const first = await createRouter();
    await first.bindings.bindUser('user-a', 'device-a', 'A');
    await select(first, 'source-card', 'device-a', 'thread-a');
    await first.store.flush();

    const restored = await createRouter();
    const socket = await startLegacy(restored.server);
    expect(socket.sent[0].data.capabilities).toBeUndefined();
    await text(restored, 'continue');
    expect(commands(socket)).toHaveLength(1);
    expect(commands(socket)[0]).toMatchObject({ threadId: 'thread-a', content: 'continue' });
    await text(restored, '/clear');
    expect(commands(socket)[1]).toMatchObject({ threadId: 'thread-a', content: '/clear' });

    socket.close();
    const reconnected = await startLegacy(restored.server);
    await text(restored, 'after-reconnect');
    expect(commands(reconnected)[0]).toMatchObject({ threadId: 'thread-a', content: 'after-reconnect' });
    expect(commands(reconnected)[0].content).not.toBe('/clear');
  });

  it('isolates users and restores each device on A-B-A switches', async () => {
    const context = await createRouter();
    await context.bindings.bindUser('user-a', 'device-a', 'A');
    await context.bindings.bindUser('user-a', 'device-b', 'B');
    await select(context, 'card-a', 'device-a', 'thread-a');
    await context.bindings.switchActiveDevice('user-a', 'device-b');
    await select(context, 'card-b', 'device-b', 'thread-b');
    const socketB = await startLegacy(context.server, 'device-b');

    await text(context, 'on-b');
    const socketA = await startLegacy(context.server, 'device-a');
    await context.bindings.switchActiveDevice('user-a', 'device-a');
    context.feishu.onDeviceSwitchIntent('user-a', 'device-a');
    await context.feishu.onDeviceSwitch?.('user-a', 'device-b', 'device-a');
    await text(context, 'back-on-a');
    expect(commands(socketB).map(command => command.threadId)).toEqual(['thread-b']);
    expect(commands(socketA).map(command => command.threadId)).toEqual(['thread-a']);
    expect((await context.bindings.getThreadSelection('user-a', 'device-b')).threadId).toBe('thread-b');
    await context.bindings.bindUser('user-b', 'device-c', 'C');
    await select(context, 'card-c', 'device-c', 'thread-c', 'user-b');
    expect((await context.bindings.getThreadSelection('user-b', 'device-c')).threadId).toBe('thread-c');
  });

  it('keeps known replies independent and rejects unknown parents without sending', async () => {
    const context = await createRouter();
    await context.bindings.bindUser('user-a', 'device-a', 'A');
    await select(context, 'select-card', 'device-a', 'selected-thread');
    const socket = await startLegacy(context.server);
    const start = (context.feishu as any).onStartStreaming;
    await start('other-command', 'user-a', 'other-card', 'device-a', 'other-thread');

    await text(context, 'reply-only', 'other-card');
    await text(context, 'top-level');
    expect(commands(socket).map(command => command.threadId)).toEqual(['other-thread', 'selected-thread']);
    expect((await context.bindings.getThreadSelection('user-a', 'device-a')).threadId).toBe('selected-thread');

    await text(context, 'must-not-send', 'expired-card');
    expect(commands(socket)).toHaveLength(2);
    expect(context.feishu.replyToMessage).toHaveBeenCalledWith(expect.any(String), expect.stringContaining('expired'));
  });

  it.each(['missing active device', 'incomplete key enrollment'] as const)(
    'restores chat on another bound device through /device after %s', async fault => {
      const initial = await createRouter();
      await initial.bindings.bindUser('user-a', 'device-a', 'A');
      await initial.bindings.bindUser('user-a', 'device-b', 'B');
      await initial.store.flush();
      const raw = JSON.parse(await fs.readFile(storePath, 'utf8'));
      const binding = raw.userBindings['user-a'];
      binding.devices[0].selectedThreadId = { unknown: 'preserved' };
      binding.devices[1].selectedThreadId = 'thread-b';
      if (fault === 'missing active device') binding.activeDeviceId = 'retired-device';
      else binding.devices[0].requiresDeviceAuth = true;
      await fs.writeFile(storePath, JSON.stringify(raw));

      const context = await createRouter();
      const a = await startLegacy(context.server, 'device-a');
      const b = await startLegacy(context.server, 'device-b');
      if (fault === 'incomplete key enrollment') {
        expect(a.sent).toContainEqual(expect.objectContaining({ type: 'error', data: expect.objectContaining({ code: 'DEVICE_AUTH_REQUIRED' }) }));
      }
      await text(context, 'blocked message');
      expect(context.feishu.replyToMessage).toHaveBeenLastCalledWith(expect.any(String),
        expect.stringContaining(fault === 'missing active device' ? 'No active device' : 'offline'));
      const pickerCreate = vi.spyOn(context.feishu.client.im.message, 'create').mockResolvedValue({ code: 0, data: { message_id: 'picker' } });
      await text(context, '/device list');
      expect(JSON.stringify(pickerCreate.mock.calls.at(-1))).toContain('Device settings');
      await text(context, '/device 2');
      expect(context.feishu.replyToMessage).toHaveBeenLastCalledWith(expect.any(String), expect.stringContaining('Switched to device: **B**'));
      await text(context, 'continue on B');

      expect(commands(a)).toEqual([]);
      expect(commands(b)).toEqual([expect.objectContaining({ content: 'continue on B', threadId: 'thread-b', openId: 'user-a' })]);
      const saved = JSON.parse(await fs.readFile(storePath, 'utf8')).userBindings['user-a'];
      expect(saved.activeDeviceId).toBe('device-b');
      expect(saved.devices[0]).toMatchObject({ deviceId: 'device-a', selectedThreadId: { unknown: 'preserved' } });
      if (fault === 'incomplete key enrollment') expect(saved.devices[0].requiresDeviceAuth).toBe(true);
    },
  );

  it('resets only on exact current missing-thread confirmation and never replays', async () => {
    const context = await createRouter();
    await context.bindings.bindUser('user-a', 'device-a', 'A');
    await select(context, 'select-card', 'device-a', 'selected-thread');
    const socket = await startLegacy(context.server);
    const start = (context.feishu as any).onStartStreaming;
    await start('missing-command', 'user-a', 'missing-card', 'device-a', 'selected-thread');
    await socket.receive({ type: MessageType.RESPONSE, messageId: 'missing-command', openId: 'user-a',
      success: false, error: 'Thread not found: selected-thread' });

    expect((await context.bindings.getThreadSelection('user-a', 'device-a')).status).toBe('none');
    expect(context.feishu.sendMessage).toHaveBeenCalledWith('user-a', expect.stringContaining('Future messages will use default'));
    expect(commands(socket)).toHaveLength(0);
    await text(context, 'after-delete');
    expect(commands(socket)).toHaveLength(1);
    expect(commands(socket)[0].threadId).toBeUndefined();
  });

  it('reconciles current source catalogs across selection intents and ignores missing or incomplete lists', async () => {
    const context = await createRouter();
    await context.bindings.bindUser('user-a', 'device-a', 'A');
    await select(context, 'select-card', 'device-a', 'selected-thread');
    const socket = await startLegacy(context.server);
    const start = (context.feishu as any).onStartStreaming;
    await start('stale-command', 'user-a', 'stale-card', 'device-a', 'selected-thread');
    (context.server as any).selections.beginIntent('user-a', 'device-a');
    await socket.receive({ type: MessageType.RESPONSE, messageId: 'stale-command', openId: 'user-a', success: true,
      threads: [{ id: 'default-id', name: 'default', status: 'idle' }] });
    expect(context.bindings.getThreadSelection('user-a', 'device-a')).toEqual({ status: 'none' });
    await select(context, 'reselected-card', 'device-a', 'selected-thread');
    context.feishu.sendMessage.mockClear();

    await start('no-list-command', 'user-a', 'no-list-card', 'device-a', 'selected-thread');
    await socket.receive({ type: MessageType.RESPONSE, messageId: 'no-list-command', openId: 'user-a', success: true });
    expect((await context.bindings.getThreadSelection('user-a', 'device-a')).threadId).toBe('selected-thread');

    await start('incomplete-command', 'user-a', 'incomplete-card', 'device-a', 'selected-thread');
    await socket.receive({ type: MessageType.RESPONSE, messageId: 'incomplete-command', openId: 'user-a', success: true, threads: [] });
    expect(context.bindings.getThreadSelection('user-a', 'device-a')).toEqual({ status: 'valid', threadId: 'selected-thread' });
    expect(context.feishu.sendMessage).not.toHaveBeenCalled();

    await start('deleted-command', 'user-a', 'deleted-card', 'device-a', 'selected-thread');
    const current = (context.server as any).selections.capture('user-a', 'device-a');
    (context.server as any).streamingMessages.get(executionKey('device-a', 'deleted-command')).selectionFence = current;
    await socket.receive({ type: MessageType.RESPONSE, messageId: 'deleted-command', openId: 'user-a', success: true,
      threads: [{ id: 'default-id', name: 'default', status: 'idle' }] });
    expect((await context.bindings.getThreadSelection('user-a', 'device-a')).status).toBe('none');
    expect(context.feishu.sendMessage).toHaveBeenCalledWith('user-a', expect.stringContaining('Future messages will use default'));
  });

  it('rejects a command superseded during delayed card creation before dispatch', async () => {
    const context = await createRouter();
    await context.bindings.bindUser('user-a', 'device-a', 'A');
    await select(context, 'select-card', 'device-a', 'selected-thread');
    const socket = await startLegacy(context.server);
    let release!: (card: string) => void;
    context.feishu.sendStreamingStart.mockImplementationOnce(() => new Promise<string>(resolve => { release = resolve; }));
    const pending = text(context, 'slow-card');
    await vi.waitFor(() => expect(context.feishu.sendStreamingStart).toHaveBeenCalledOnce());
    (context.server as any).selections.beginIntent('user-a', 'device-a');
    release('slow-card');
    await pending;
    expect(commands(socket)).toHaveLength(0);
    expect((context.server as any).streamingMessages.size).toBe(0);
    const [card, elements] = context.feishu.finalizeStreamingMessage.mock.lastCall!;
    expect(card).toBe('slow-card');
    expect(elements).toEqual([{ tag: 'markdown', content: expect.stringContaining('Command was not sent') }]);
    expect((await context.bindings.getThreadSelection('user-a', 'device-a')).threadId).toBe('selected-thread');
  });

  it('keeps auth usable but blocks default routing for a corrupt optional preference', async () => {
    const first = await createRouter();
    await first.bindings.bindUser('user-a', 'device-a', 'A');
    await first.store.flush();
    const raw = JSON.parse(await fs.readFile(storePath, 'utf8'));
    raw.userBindings['user-a'].devices[0].selectedThreadId = { invalid: true };
    await fs.writeFile(storePath, JSON.stringify(raw), { mode: 0o600 });

    const restored = await createRouter();
    expect((await restored.bindings.getDeviceBinding('device-a'))?.openId).toBe('user-a');
    const socket = await startLegacy(restored.server);
    await text(restored, 'must-not-default');
    expect(commands(socket)).toHaveLength(0);
    expect(restored.feishu.replyToMessage).toHaveBeenCalledWith(expect.any(String), expect.stringContaining('Select a thread again'));
    expect(JSON.parse(await fs.readFile(storePath, 'utf8')).userBindings['user-a'].devices[0].selectedThreadId).toEqual({ invalid: true });

    await restored.feishu.onRecoverThreads('user-a', 'device-a', 'legacy-refresh');
    const statusRequest = socket.sent.find(message => message.type === 'status');
    expect(statusRequest).toBeDefined();
    expect(commands(socket)).toHaveLength(0);
    await socket.receive({ type: 'status', messageId: statusRequest.messageId,
      status: { threads: [{ id: 'default-id', name: 'default', status: 'idle' },
        { id: 'recovered-thread', name: 'Recovered', status: 'idle' }] } });
    const refreshedCard = restored.feishu.finalizeStreamingMessage.mock.calls.at(-1)[0];
    const recovered = await click(restored, socket, refreshedCard, 'recovered-thread');
    expect(recovered.toast).toMatchObject({ type: 'info', content: expect.stringContaining('Saved target:') });
    await text(restored, 'after-recovery');
    expect(commands(socket)).toHaveLength(1);
    expect(commands(socket)[0].threadId).toBe('recovered-thread');
  });

  it('refreshes thread controls for a healthy selection through the legacy inventory protocol', async () => {
    const context = await createRouter();
    await context.bindings.bindUser('user-a', 'device-a', 'A');
    await select(context, 'previous-selection', 'device-a', 'removed-thread');
    const socket = await startLegacy(context.server);
    await context.feishu.onRecoverThreads('user-a', 'device-a', 'legacy-refresh');
    const request = socket.sent.find(message => message.type === 'status');
    expect(request).toBeDefined();
    expect(commands(socket)).toHaveLength(0);
    await socket.receive({ type: 'status', messageId: request.messageId,
      status: { threads: [{ id: 'default-id', name: 'default', status: 'idle' }] } });
    expect(context.feishu.finalizeStreamingMessage).toHaveBeenCalledOnce();
    expect(context.bindings.getThreadSelection('user-a', 'device-a')).toEqual({ status: 'none' });
    expect(context.feishu.sendMessage).toHaveBeenCalledWith('user-a', expect.stringContaining('Future messages will use default'));
    await text(context, 'future-work');
    expect(commands(socket)).toHaveLength(1);
    expect(commands(socket)[0].threadId).toBeUndefined();
  });

  it('ignores inventory replies from another device without consuming the original request', async () => {
    const context = await createRouter();
    await context.bindings.bindUser('user-a', 'device-a', 'A');
    await context.bindings.bindUser('user-b', 'device-b', 'B');
    const socketA = await startLegacy(context.server);
    const socketB = await startLegacy(context.server, 'device-b');
    await context.feishu.onRecoverThreads('user-a', 'device-a', 'recovery-source');
    const request = socketA.sent.find(message => message.type === 'status');
    const response = { type: 'status', messageId: request.messageId,
      status: { threads: [{ id: 'default-id', name: 'default', status: 'idle' }] } };
    await socketB.receive(response);
    expect(context.feishu.finalizeStreamingMessage).not.toHaveBeenCalled();
    await socketA.receive(response);
    expect(context.feishu.finalizeStreamingMessage).toHaveBeenCalledOnce();
  });

  it('does not let a late New Thread response override a later explicit selection', async () => {
    const context = await createRouter();
    await context.bindings.bindUser('user-a', 'device-a', 'A');
    const socket = await startLegacy(context.server);
    const intent = (context.server as any).selections.beginIntent('user-a', 'device-a');
    const start = (context.feishu as any).onStartStreaming;
    await start('late-new-command', 'user-a', 'late-new-card', 'device-a', undefined, true, undefined, undefined, intent);
    await select(context, 'explicit-card', 'device-a', 'explicit-selection');
    await socket.receive({ type: MessageType.RESPONSE, messageId: 'late-new-command', openId: 'user-a', success: true,
      threadId: 'created-thread', threads: [{ id: 'created-thread', name: 'Created', status: 'idle' },
        { id: 'explicit-selection', name: 'Explicit', status: 'idle' }] });
    expect((await context.bindings.getThreadSelection('user-a', 'device-a')).threadId).toBe('explicit-selection');
  });

  it('rejects stale foreign-device card controls without changing the current selection', async () => {
    const context = await createRouter();
    await context.bindings.bindUser('user-a', 'device-a', 'A');
    await context.bindings.bindUser('user-a', 'device-b', 'B');
    await select(context, 'old-a-card', 'device-a', 'thread-a');
    await context.bindings.switchActiveDevice('user-a', 'device-b');
    await select(context, 'current-b-card', 'device-b', 'thread-b');
    context.feishu.onDeviceSwitchIntent('user-a', 'device-b');
    await context.feishu.onDeviceSwitch?.('user-a', 'device-a', 'device-b');

    const result = await context.feishu.handleCardAction({ operator: { open_id: 'user-a' },
      context: { open_message_id: 'old-a-card' }, action: { value: { action: 'switch_thread', threadId: 'thread-a' } } });
    expect(result.toast.type).toBe('error');
    expect((await context.bindings.getThreadSelection('user-a', 'device-b')).threadId).toBe('thread-b');
  });

  it('fences New Thread completion while a device switch waits for storage', async () => {
    const context = await createRouter();
    await context.bindings.bindUser('user-a', 'device-a', 'A');
    await context.bindings.bindUser('user-a', 'device-b', 'B');
    const pending = (context.server as any).selections.beginIntent('user-a', 'device-a');
    let release!: (value: boolean) => void;
    const switching = vi.spyOn((context.feishu as any).bindingManager, 'switchActiveDevice')
      .mockImplementationOnce(() => new Promise<boolean>(resolve => { release = resolve; }));
    const switchingMessage = context.feishu.handleDeviceSwitch('user-a', 'switch-message', 'device-b');
    await vi.waitFor(() => expect(switching).toHaveBeenCalledOnce());
    expect(await (context.server as any).selections.completeNew(pending, 'created-thread')).toBe('stale');
    release(true);
    await switchingMessage;
  });

  it('expires old card controls after the same user unbinds and rebinds the device', async () => {
    const context = await createRouter();
    await context.bindings.bindUser('user-a', 'device-a', 'A');
    await select(context, 'source-card', 'device-a', 'old-thread');
    const lateFence = (context.server as any).selections.capture('user-a', 'device-a');
    await context.feishu.onRevokeDevice('device-a');
    await context.bindings.unbindDevice('user-a', 'device-a');
    await context.bindings.bindUser('user-a', 'device-a', 'A');

    const result = await context.feishu.handleCardAction({ operator: { open_id: 'user-a' },
      context: { open_message_id: 'source-card' }, action: { value: { action: 'switch_thread', threadId: 'old-thread' } } });
    expect(result.toast.type).toBe('error');
    expect((await context.bindings.getThreadSelection('user-a', 'device-a')).status).toBe('none');

    const start = (context.feishu as any).onStartStreaming;
    await start('late-card-command', 'user-a', 'late-card', 'device-a', 'old-thread', false, undefined, undefined, lateFence);
    expect(await (context.server as any).resolveCardThread('late-card', 'user-a')).toBeUndefined();
  });

  it('does not let an earlier click reclaim selection after delayed provenance validation', async () => {
    const context = await createRouter();
    await context.bindings.bindUser('user-a', 'device-a', 'A');
    for (const cardId of ['first-card', 'second-card']) {
      await register(context, cardId, 'source');
    }
    const socket = await startLegacy(context.server);
    let release!: () => void;
    const original = (context.server as any).requireCurrentCardDevice.bind(context.server);
    const validation = vi.spyOn(context.server as any, 'requireCurrentCardDevice')
      .mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(original('first-card', 'user-a')); }));
    const first = context.feishu.onCardSwitchThread('user-a', 'first-card', 'first-selection', 'First');
    await vi.waitFor(() => expect(validation).toHaveBeenCalledOnce());
    const second = context.feishu.onCardSwitchThread('user-a', 'second-card', 'second-selection', 'Second');
    await answerSelection(context, socket, [{ id: 'default-id', name: 'default', status: 'idle' },
      { id: 'second-selection', name: 'Second', status: 'idle' }]);
    await second;
    release();
    await expect(first).rejects.toThrow('superseded');
    expect(socket.sent.filter(message => message.type === 'status')).toHaveLength(1);
    await text(context, 'next message');
    expect(commands(socket).at(-1)).toMatchObject({ threadId: 'second-selection' });
    expect(context.bindings.getThreadSelection('user-a', 'device-a')).toMatchObject({ threadId: 'second-selection' });
  });

  it('fences text dispatch when a device is unbound and rebound during card creation', async () => {
    const context = await createRouter();
    await context.bindings.bindUser('user-a', 'device-a', 'A');
    await select(context, 'select-card', 'device-a', 'selected-thread');
    const socket = await startLegacy(context.server);
    let release!: (card: string) => void;
    context.feishu.sendStreamingStart.mockImplementationOnce(() => new Promise<string>(resolve => { release = resolve; }));
    const pending = text(context, 'must-not-revive');
    await vi.waitFor(() => expect(context.feishu.sendStreamingStart).toHaveBeenCalledOnce());
    await context.feishu.onRevokeDevice('device-a');
    await context.bindings.unbindDevice('user-a', 'device-a');
    await context.bindings.bindUser('user-a', 'device-a', 'A');
    release('late-card');
    await pending;
    expect(commands(socket)).toHaveLength(0);
  });

  it.each([
    { success: true, selectionChanged: false },
    { success: false, selectionChanged: false },
    { success: true, selectionChanged: true },
    { success: false, selectionChanged: true },
  ])('registers delivered continuation controls for success=$success after selectionChanged=$selectionChanged', async ({ success, selectionChanged }) => {
    const context = await createRouter();
    await context.bindings.bindUser('user-a', 'device-a', 'A');
    await context.bindings.bindUser('user-a', 'device-b', 'B');
    const socket = await startLegacy(context.server);
    const feishu = context.feishu;
    feishu.client = { im: { message: {
      create: vi.fn().mockImplementation(async () => ({ data: { message_id: `continuation-${sequence++}` } })),
      patch: vi.fn().mockResolvedValue({ code: 0 }),
      reply: vi.fn().mockResolvedValue({}),
      delete: vi.fn().mockResolvedValue({}),
    } } };
    feishu.finalizeStreamingMessage.mockImplementation(FeishuLongConnHandler.prototype.finalizeStreamingMessage);
    const start = feishu.onStartStreaming;
    await start('chunked-command', 'user-a', 'root-card', 'device-a', 'default-id');
    const stream = (context.server as any).streamingMessages.get(executionKey('device-a', 'chunked-command'));
    stream.elements = Array.from({ length: 350 }, (_, index) => ({ tag: 'markdown', content: `Body ${index}` }));
    stream.threads = [{ id: 'default-id', name: 'default', status: 'idle' },
      { id: 'other-thread', name: 'Other', status: 'idle' }];
    if (selectionChanged) await select(context, 'later-selection-card', 'device-a', 'selected-elsewhere');
    await (context.server as any).finalizeStreamingMessage('device-a', 'chunked-command', success, 'done', success ? undefined : 'synthetic failure');

    expect(feishu.client.im.message.create).toHaveBeenCalledTimes(2);
    const tailCard = (await feishu.client.im.message.create.mock.results.at(-1).value).data.message_id;
    const tailContent = JSON.parse(feishu.client.im.message.create.mock.calls.at(-1)[0].data.content);
    expect(JSON.stringify(tailContent)).toContain('switch_thread');
    expect(JSON.stringify(tailContent)).toContain('new_thread');
    const reloaded = await createRouter();
    expect(await (reloaded.server as any).resolveCardThread(tailCard, 'user-a')).toEqual({ threadId: 'default-id', deviceId: 'device-a' });

    const switched = await click(context, socket, tailCard, 'other-thread');
    expect(switched.toast.type).toBe('success');
    expect((await context.bindings.getThreadSelection('user-a', 'device-a')).threadId).toBe('other-thread');

    const creating = feishu.handleCardAction({ operator: { open_id: 'user-a' },
      context: { open_message_id: tailCard }, action: { value: { action: 'new_thread' } } });
    let creationProbe: any;
    await vi.waitFor(() => { creationProbe = socket.sent.filter(message => message.type === 'status').at(-1);
      expect(creationProbe && !(context.server as any).threadInventoryRequests.has(creationProbe.messageId)).toBe(true);
      expect([...(context.server as any).threadManager.probes.values()].some((p: any) => p.id === creationProbe.messageId)).toBe(true); });
    await socket.receive({ type: 'status', messageId: creationProbe.messageId, status: { threads: [
      { id: 'default-id', name: 'default', status: 'idle' }, { id: 'other-thread', name: 'Other', status: 'idle' }] } });
    await creating;
    expect(commands(socket).some(command => command.content === '/thread new')).toBe(true);
    await text(context, 'reply-on-continuation', tailCard);
    expect(commands(socket).at(-1).threadId).toBe('default-id');

    await context.bindings.switchActiveDevice('user-a', 'device-b');
    context.feishu.onDeviceSwitchIntent('user-a', 'device-b');
    await context.feishu.onDeviceSwitch?.('user-a', 'device-a', 'device-b');
    const foreign = await click(context, socket, tailCard, 'other-thread');
    expect(foreign.toast.type).toBe('success');

    await context.feishu.onRevokeDevice('device-a');
    await context.bindings.unbindDevice('user-a', 'device-a');
    await context.bindings.bindUser('user-a', 'device-a', 'A');
    await context.bindings.switchActiveDevice('user-a', 'device-a');
    const rebound = await feishu.handleCardAction({ operator: { open_id: 'user-a' },
      context: { open_message_id: tailCard }, action: { value: { action: 'switch_thread', threadId: 'other-thread' } } });
    expect(rebound.toast.type).toBe('error');
    await text(context, 'must-not-route', tailCard);
    expect(context.feishu.replyToMessage).toHaveBeenCalledWith(expect.any(String), expect.stringContaining('expired'));
  });

  it('adopts New Thread selection only for a valid catalog', async () => {
    const context = await createRouter();
    await context.bindings.bindUser('user-a', 'device-a', 'A');
    const socket = await startLegacy(context.server);
    const intent = (context.server as any).selections.beginIntent('user-a', 'device-a');
    await (context.feishu as any).onStartStreaming('valid-new-command', 'user-a', 'valid-new-card', 'device-a', undefined, true, undefined, undefined, intent);
    await socket.receive({ type: MessageType.RESPONSE, messageId: 'valid-new-command', openId: 'user-a', success: true,
      threadId: 'created-thread', threads: [{ id: 'default-id', name: 'default', status: 'idle' },
        { id: 'created-thread', name: 'Created', status: 'idle' }] });
    expect((await context.bindings.getThreadSelection('user-a', 'device-a')).threadId).toBe('created-thread');
  });

  it.each([
    ['missing default', [{ id: 'created-thread', name: 'Created', status: 'idle' }]],
    ['duplicate IDs', [{ id: 'created-thread', name: 'default', status: 'idle' }, { id: 'created-thread', name: 'Other', status: 'idle' }]],
    ['bad status', [{ id: 'default-id', name: 'default', status: 'idle' }, { id: 'created-thread', name: 'Created', status: 'unknown' }]],
    ['oversized', Array.from({ length: 101 }, (_, index) => ({ id: index ? `thread-${index}` : 'default-id', name: index ? `Thread ${index}` : 'default', status: 'idle' }))],
  ])('rejects New Thread selection for %s catalogs without clearing the previous selection', async (_label, threads) => {
    const context = await createRouter();
    await context.bindings.bindUser('user-a', 'device-a', 'A');
    await select(context, 'select-card', 'device-a', 'old-selection');
    const socket = await startLegacy(context.server);
    const intent = (context.server as any).selections.beginIntent('user-a', 'device-a');
    await (context.feishu as any).onStartStreaming('invalid-new-command', 'user-a', 'invalid-new-card', 'device-a', undefined, true, undefined, undefined, intent);
    if (_label === 'oversized') (threads as any[]).push({ id: 'created-thread', name: 'Created', status: 'idle' });
    await socket.receive({ type: MessageType.RESPONSE, messageId: 'invalid-new-command', openId: 'user-a', success: true,
      threadId: 'created-thread', threads });
    expect((await context.bindings.getThreadSelection('user-a', 'device-a')).threadId).toBe('old-selection');
    expect(context.feishu.sendMessage).toHaveBeenCalledWith('user-a', expect.stringContaining('selection could not be confirmed'));
    expect(commands(socket)).toHaveLength(0);
  });

  it('does not publish selection success after a durable uncertainty', async () => {
    const context = await createRouter();
    await context.bindings.bindUser('user-a', 'device-a', 'A');
    await select(context, 'select-card', 'device-a', 'old-selection');
    (context.store as any).uncertainty = new Error('Synthetic replacement uncertainty');
    const result = await context.feishu.handleCardAction({ operator: { open_id: 'user-a' },
      context: { open_message_id: 'select-card' }, action: { value: { action: 'switch_thread', threadId: 'new-selection' } } });
    expect(result.toast.type).toBe('error');
    const raw = JSON.parse(await fs.readFile(storePath, 'utf8'));
    expect(raw.userBindings['user-a'].devices[0].selectedThreadId).toBe('old-selection');
  });

  it('keeps New Thread creation successful when only selection persistence fails', async () => {
    const context = await createRouter();
    await context.bindings.bindUser('user-a', 'device-a', 'A');
    await select(context, 'select-card', 'device-a', 'old-selection');
    const socket = await startLegacy(context.server);
    const intent = (context.server as any).selections.beginIntent('user-a', 'device-a');
    const start = (context.feishu as any).onStartStreaming;
    await start('new-command', 'user-a', 'new-card', 'device-a', undefined, true, undefined, undefined, intent);
    vi.spyOn(context.store, 'setDeviceThreadSelection').mockRejectedValueOnce(new Error('Synthetic write failure'));
    await socket.receive({ type: MessageType.RESPONSE, messageId: 'new-command', openId: 'user-a', success: true,
      threadId: 'created-thread', threads: [{ id: 'default-id', name: 'default', status: 'idle' },
        { id: 'created-thread', name: 'Created', status: 'idle' }, { id: 'old-selection', name: 'Existing', status: 'idle' }] });

    expect(context.feishu.finalizeStreamingMessage).toHaveBeenCalled();
    expect(context.feishu.sendMessage).toHaveBeenCalledWith('user-a', expect.stringContaining('Thread created'));
    expect((await context.bindings.getThreadSelection('user-a', 'device-a')).threadId).toBe('old-selection');
    expect(commands(socket)).toHaveLength(0);
  });
  it('switches a persisted old card after Router recreation using only the current authenticated catalog', async () => {
    const first = await createRouter();
    await first.bindings.bindUser('user-a', 'device-a', 'A');
    const socket = await startLegacy(first.server);
    await first.feishu.onRecoverThreads('user-a', 'device-a', 'legacy-refresh');
    const request = socket.sent.find(message => message.type === 'status');
    await socket.receive({ type: 'status', messageId: request.messageId, status: { threads: [
      { id: 'default-id', name: 'default', status: 'idle' }, { id: 'target', name: 'Original', status: 'idle' },
    ] } });
    const cardId = first.feishu.finalizeStreamingMessage.mock.calls.at(-1)[0];
    const original = first.store.getCardThread(cardId);
    expect(original).toBeDefined();
    socket.close();
    await first.store.flush();

    const restored = await createRouter();
    const currentSocket = await startLegacy(restored.server);
    const result = await click(restored, currentSocket, cardId, 'target');
    expect(result.toast).toEqual({ type: 'info', content: expect.stringContaining('Saved target: A / Verified name') });
    expect(result.toast.content).toContain('Opened a fresh thread list');
    expect(restored.feishu.sendTaskNotificationCard).toHaveBeenCalledOnce();
    expect(JSON.stringify(restored.feishu.sendTaskNotificationCard.mock.calls[0][1])).toContain('Verified name');
    expect(restored.store.getCardThread(cardId)).toEqual(original);
    await text(restored, 'after-old-card-switch');
    await text(restored, 'reply-to-original', cardId);
    expect(commands(currentSocket).map(command => command.threadId)).toEqual(['target', 'default-id']);
  });

  it.each(['offline', 'stopping', 'saturated'])('rejects %s source switches before reserving any intent', async mode => {
    const context = await createRouter();
    await context.bindings.bindUser('user-a', 'device-a', 'A');
    await select(context, 'old-card', 'device-a', 'target');
    if (mode !== 'offline') await startLegacy(context.server);
    if (mode === 'stopping') (context.server as any).stopping = true;
    if (mode === 'saturated') vi.spyOn(context.server as any, 'canRequestInventory').mockReturnValue(false);
    const selections = (context.server as any).selections;
    const fence = selections.beginIntent('user-a', 'device-a');
    const reserve = vi.spyOn(selections, 'reserveIntent');
    await expect(context.feishu.onCardSwitchThread('user-a', 'old-card', 'target')).rejects.toThrow(mode === 'offline' ? 'offline' : 'busy');
    expect(reserve).not.toHaveBeenCalled(); expect(selections.isCurrent(fence)).toBe(true);
  });

  it('rejects missing targets, malformed inventories, unknown cards, wrong users and offline devices after recreation', async () => {
    const first = await createRouter();
    await first.bindings.bindUser('user-a', 'device-a', 'A');
    await select(first, 'old-card', 'device-a', 'target');
    const restored = await createRouter();
    await expect(restored.feishu.onCardSwitchThread('user-a', 'old-card', 'target', 'Target')).rejects.toThrow('offline');
    const socket = await startLegacy(restored.server);
    await expect(restored.feishu.onCardSwitchThread('user-b', 'old-card', 'target', 'Target')).rejects.toThrow('expired');
    await expect(restored.feishu.onCardSwitchThread('user-a', 'lost-pre-upgrade-card', 'target', 'Target')).rejects.toThrow('expired');
    expect(socket.sent.filter(message => message.type === 'status')).toHaveLength(0);
    const malformed = await click(restored, socket, 'old-card', 'target', []);
    expect(malformed.toast.type).toBe('error');
    expect(restored.store.getDeviceThreadSelection('user-a', 'device-a')).toMatchObject({ threadId: 'target' });
    const missing = await click(restored, socket, 'old-card', 'target', [
      { id: 'default-id', name: 'default', status: 'idle' },
      { id: 'replacement-id', name: 'target', status: 'idle' },
    ]);
    expect(missing.toast.content).toContain('no longer exists');
    expect(restored.store.getDeviceThreadSelection('user-a', 'device-a')).toEqual({ status: 'none' });
    expect(commands(socket)).toHaveLength(0);
    await text(restored, 'continue after missing target');
    expect(commands(socket)).toEqual([expect.objectContaining({ content: 'continue after missing target' })]);
    expect(commands(socket)[0].threadId).toBeUndefined();
  });

  it('keeps the last saved route on a failed card switch and accepts an explicit retry', async () => {
    const context = await createRouter();
    await context.bindings.bindUser('user-a', 'device-a', 'A');
    await select(context, 'original-card', 'device-a', 'previous');
    const socket = await startLegacy(context.server);
    const threads = [
      { id: 'default-id', name: 'default', status: 'idle' },
      { id: 'previous', name: 'Previous', status: 'idle' },
      { id: 'next', name: 'Next', status: 'idle' },
    ];
    await context.feishu.onRecoverThreads('user-a', 'device-a', 'legacy-refresh');
    const request = socket.sent.find(message => message.type === 'status');
    await socket.receive({ type: 'status', messageId: request.messageId, status: { threads } });
    const card = context.feishu.finalizeStreamingMessage.mock.calls.at(-1)[0];
    const rename = vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('Synthetic write failure'));
    try {
      expect((await click(context, socket, card, 'next', threads)).toast.type).toBe('error');
      expect(rename).toHaveBeenCalledWith(expect.any(String), storePath);
    } finally { rename.mockRestore(); }
    expect(JSON.parse(await fs.readFile(storePath, 'utf8')).userBindings['user-a'].devices[0].selectedThreadId).toBe('previous');
    await text(context, 'before retry');
    expect((await click(context, socket, card, 'next', threads)).toast.content).toContain('Saved target: A / Next');
    await text(context, 'after retry');
    expect(commands(socket).map(({ content, threadId }) => [content, threadId])).toEqual([
      ['before retry', 'previous'], ['after retry', 'next'],
    ]);
    expect(JSON.parse(await fs.readFile(storePath, 'utf8')).userBindings['user-a'].devices[0].selectedThreadId).toBe('next');
  });

  it.each(['switch', 'unbind', 'unbind-last', 'revoke', 'enroll'])('keeps %s invalidation across Router recreation', async action => {
    const first = await createRouter();
    await first.bindings.bindUser('user-a', 'device-a', 'A');
    if (action !== 'unbind-last') await first.bindings.bindUser('user-a', 'device-b', 'B');
    await register(first, 'old-card');
    const lateFence = (first.server as any).selections.capture('user-a', 'device-a');
    if (action === 'switch') {
      await first.bindings.switchActiveDevice('user-a', 'device-b');
      await first.bindings.switchActiveDevice('user-a', 'device-a');
    } else if (action === 'revoke') await first.feishu.onRevokeDevice('device-a');
    else if (action === 'enroll') {
      const { publicKey } = generateKeyPairSync('ed25519');
      await first.feishu.onApproveDeviceKey('user-a', 'device-a', publicKey.export({ type: 'spki', format: 'pem' }).toString());
    } else {
      await first.bindings.unbindDevice('user-a', 'device-a');
      await first.bindings.bindUser('user-a', 'device-a', 'A');
      await first.bindings.switchActiveDevice('user-a', 'device-a');
    }
    await first.feishu.onStartStreaming('late-command', 'user-a', 'late-card', 'device-a', 'target', false,
      undefined, undefined, lateFence);
    const restored = await createRouter();
    for (const cardId of ['old-card', 'late-card']) {
      if (action === 'switch') {
        expect(await (restored.server as any).resolveCardThread(cardId, 'user-a')).toBeDefined();
      } else {
        await expect(restored.feishu.onCardSwitchThread('user-a', cardId, 'target', 'Target')).rejects.toThrow('expired');
        expect(await (restored.server as any).resolveCardThread(cardId, 'user-a')).toBeUndefined();
      }
    }
  });

  it('keeps the generic approval card sender while fencing a late association after unbind and rebind', async () => {
    const first = await createRouter();
    await first.bindings.bindUser('user-a', 'device-a', 'A');
    let release!: (id: string) => void;
    const create = vi.spyOn(first.feishu, 'sendTaskNotificationCard').mockImplementationOnce(() =>
      new Promise<string>(resolve => { release = resolve; }));
    const pending = (first.server as any).approvalCards.receive({ type: 'approval_request', messageId: 'synthetic-approval',
      taskMessageId: 'foreground-task', openId: 'user-a', threadId: 'target', threadName: 'Target', cwd: home,
      approval: { requestId: 'synthetic-approval', kind: 'file', description: 'Write a synthetic report', canRemember: false }, timestamp: Date.now(),
    }, 'device-a', () => true);
    try {
      await vi.waitFor(() => expect(create).toHaveBeenCalledWith('user-a', expect.any(Array), expect.objectContaining({ title: { content: '🔐 Permission request', tag: 'plain_text' } })));
      await first.bindings.unbindDevice('user-a', 'device-a');
      await first.bindings.bindUser('user-a', 'device-a', 'A');
      release('late-approval'); await pending;
      const restored = await createRouter();
      expect(await (restored.server as any).resolveCardThread('late-approval', 'user-a')).toBeUndefined();
    } finally { release?.('late-approval'); await Promise.allSettled([pending]); }
  });

  it('rejects a pending switch when ownership changes before its catalog arrives', async () => {
    const context = await createRouter();
    await context.bindings.bindUser('user-a', 'device-a', 'A');
    await register(context, 'old-card');
    const socket = await startLegacy(context.server);
    const pending = context.feishu.handleCardAction({ operator: { open_id: 'user-a' }, context: { open_message_id: 'old-card' },
      action: { value: { action: 'switch_thread', threadId: 'target' } } });
    await vi.waitFor(() => expect(socket.sent.some(message => message.type === 'status')).toBe(true));
    await context.bindings.unbindDevice('user-a', 'device-a');
    await context.bindings.bindUser('user-a', 'device-a', 'A');
    await answerSelection(context, socket, [{ id: 'default-id', name: 'default', status: 'idle' },
      { id: 'target', name: 'Target', status: 'idle' }]);
    expect((await pending).toast.type).toBe('error');
    const restored = await createRouter();
    expect(restored.store.getDeviceThreadSelection('user-a', 'device-a')).toEqual({ status: 'none' });
  });

  it.each(['expired', 'malformed', 'missing'])('rejects %s stored associations after Router recreation', async kind => {
    const first = await createRouter();
    await first.bindings.bindUser('user-a', 'device-a', 'A');
    await register(first, 'old-card');
    const raw = JSON.parse(await fs.readFile(storePath, 'utf8'));
    if (kind === 'expired') raw.cardThreads.cards['old-card'].expiresAt = Date.now() - 1;
    else if (kind === 'malformed') raw.cardThreads.cards['old-card'].epoch = 0;
    else delete raw.cardThreads;
    await fs.writeFile(storePath, JSON.stringify(raw));
    const restored = await createRouter();
    const socket = await startLegacy(restored.server);
    await expect(restored.feishu.onCardSwitchThread('user-a', 'old-card', 'target', 'Target')).rejects.toThrow('expired');
    await text(restored, 'ordinary-work');
    expect(commands(socket)).toHaveLength(1);
    expect(commands(socket)[0].threadId).toBeUndefined();
    expect(socket.sent.some(message => message.type === 'status')).toBe(false);
  });

  it('selects the original nonselected device from a valid persisted card after restart', async () => {
    const first = await createRouter();
    await first.bindings.bindUser('user-a', 'device-a', 'A');
    await first.bindings.bindUser('user-a', 'device-b', 'B');
    await register(first, 'inactive-card', 'target', 'device-b');
    const restored = await createRouter();
    expect(await (restored.server as any).resolveCardThread('inactive-card', 'user-a')).toMatchObject({ deviceId: 'device-b' });
    const socket = await startLegacy(restored.server, 'device-b');
    expect((await click(restored, socket, 'inactive-card', 'target')).toast.content).toContain('Saved target:');
    expect((await restored.bindings.getActiveDevice('user-a')).deviceId).toBe('device-b');
    expect(restored.store.getDeviceThreadSelection('user-a', 'device-a')).toEqual({ status: 'none' });
  });

  it('persists stream removal before a delayed delivered-card callback can revive it', async () => {
    const first = await createRouter();
    await first.bindings.bindUser('user-a', 'device-a', 'A');
    await first.feishu.onStartStreaming('pending-task', 'user-a', 'root-card', 'device-a', 'default-id');
    const stream = (first.server as any).streamingMessages.get(executionKey('device-a', 'pending-task'));
    await (first.server as any).cleanupStreamingSessionsForDevice('device-a');
    await (first.server as any).registerDeliveredThreadCards('pending-task', stream, ['root-card', 'late-continuation']);
    const restored = await createRouter();
    expect(await (restored.server as any).resolveCardThread('root-card', 'user-a')).toBeUndefined();
    expect(await (restored.server as any).resolveCardThread('late-continuation', 'user-a')).toBeUndefined();
  });

  it.each(['disconnect', 'timeout'])('removes every active continuation route on %s and preserves completed cards', async reason => {
    const first = await createRouter();
    await first.bindings.bindUser('user-a', 'device-a', 'A');
    await register(first, 'completed-card');
    await first.feishu.onStartStreaming('pending-task', 'user-a', 'root-card', 'device-a', 'default-id');
    const server = first.server as any;
    const stream = server.streamingMessages.get(executionKey('device-a', 'pending-task'));
    await server.registerDeliveredThreadCards('pending-task', stream, ['root-card', 'tail-card']);
    expect(first.store.getCardThread('tail-card')).toBeDefined();
    if (reason === 'disconnect') await server.cleanupStreamingSessionsForDevice('device-a');
    else {
      stream.createdAt = Date.now() - server.STREAMING_SESSION_TIMEOUT_MS - 1;
      await server.cleanupStaleStreamingSessions();
    }
    await server.registerDeliveredThreadCards('pending-task', stream, ['late-card']);
    const restored = await createRouter();
    for (const id of ['root-card', 'tail-card', 'late-card']) {
      expect(restored.store.getCardThread(id)).toBeUndefined();
    }
    expect(restored.store.getCardThread('completed-card')).toBeDefined();
  });

  it('revokes the entire continuation batch when disconnect interrupts its first write', async () => {
    const first = await createRouter();
    await first.bindings.bindUser('user-a', 'device-a', 'A');
    await first.feishu.onStartStreaming('pending-task', 'user-a', 'root-card', 'device-a', 'default-id');
    const server = first.server as any;
    const stream = server.streamingMessages.get(executionKey('device-a', 'pending-task'));
    const write = (first.store as any).writeSnapshot.bind(first.store);
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    vi.spyOn(first.store as any, 'writeSnapshot').mockImplementationOnce(async (snapshot: unknown) => {
      entered();
      await gate;
      return write(snapshot);
    });
    const registration = server.registerDeliveredThreadCards('pending-task', stream, ['root-card', 'tail-card']);
    await started;
    const cleanup = server.cleanupStreamingSessionsForDevice('device-a');
    release();
    await Promise.all([registration, cleanup]);
    const restored = await createRouter();
    expect(restored.store.getCardThread('root-card')).toBeUndefined();
    expect(restored.store.getCardThread('tail-card')).toBeUndefined();
  });

  it('keeps a later click authoritative when the earlier catalog arrives last', async () => {
    const context = await createRouter();
    await context.bindings.bindUser('user-a', 'device-a', 'A');
    await register(context, 'old-card');
    const socket = await startLegacy(context.server);
    const delivery = 'b'.repeat(64);
    const first = context.feishu.onCardSwitchThread('user-a', 'old-card', 'first', 'First', delivery);
    const rejected = expect(first).rejects.toThrow('superseded');
    await vi.waitFor(() => expect((context.server as any).threadInventoryRequests.size).toBe(1));
    const second = context.feishu.onCardSwitchThread('user-a', 'old-card', 'second', 'Second');
    await vi.waitFor(() => expect((context.server as any).threadInventoryRequests.size).toBe(2));
    const requests = socket.sent.filter(message => message.type === 'status');
    const threads = [{ id: 'default-id', name: 'default', status: 'idle' },
      { id: 'first', name: 'First', status: 'idle' }, { id: 'second', name: 'Second', status: 'idle' }];
    await socket.receive({ type: 'status', messageId: requests[1].messageId, status: { threads } });
    await second;
    // Reopen the durable snapshot before the earlier callback has settled.
    const interrupted = new JsonStore(storePath, 0);
    await interrupted.initialize();
    expect(interrupted.hasThreadSwitchReceipt(delivery)).toBe(true);
    expect(interrupted.getDeviceThreadSelection('user-a', 'device-a')).toMatchObject({ threadId: 'second' });
    await interrupted.flush();
    await socket.receive({ type: 'status', messageId: requests[0].messageId, status: { threads } });
    await rejected;
    const restored = await createRouter();
    expect(restored.store.getDeviceThreadSelection('user-a', 'device-a')).toMatchObject({ threadId: 'second' });
    expect(restored.store.hasThreadSwitchReceipt(delivery)).toBe(true);
    await expect(restored.feishu.onCardSwitchThread('user-a', 'old-card', 'first', 'First', delivery))
      .resolves.toMatchObject({ notice: expect.stringContaining('already received') });
  });

  it.each(['timeout', 'disconnect', 'replacement', 'stop'] as const)(
    'keeps in-flight inventory validation fenced until %s and drains late work', async action => {
      const context = await createRouter();
      await context.bindings.bindUser('user-a', 'device-a', 'A');
      await register(context, 'source-card');
      const socket = await startLegacy(context.server);
      const result = context.feishu.onCardSwitchThread('user-a', 'source-card', 'target')
        .then((name: string) => name, (error: Error) => error);
      await vi.waitFor(() => expect((context.server as any).threadInventoryRequests.size).toBe(1));
      const request = socket.sent.find(message => message.type === 'status');
      let release!: () => void;
      let entered!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const started = new Promise<void>(resolve => { entered = resolve; });
      const original = (context.server as any).requireCurrentCardDevice.bind(context.server);
      const validation = vi.spyOn(context.server as any, 'requireCurrentCardDevice').mockImplementationOnce(async (...args: unknown[]) => {
        entered();
        await gate;
        return original(...args);
      });
      const response = { type: 'status', messageId: request.messageId, status: { threads: [
        { id: 'default-id', name: 'default', status: 'idle' }, { id: 'target', name: 'Target', status: 'idle' },
      ] } };
      const responding = socket.receive(response);
      try {
        await started;
        expect((context.server as any).threadInventoryRequests.has(request.messageId)).toBe(true);
        await socket.receive(response);
        expect(validation).toHaveBeenCalledTimes(1);
        if (action === 'disconnect') socket.close();
        if (action === 'replacement') await startLegacy(context.server);
        if (action === 'stop') await context.server.stop();
        // The real two-second callback deadline covers asynchronous validation too.
        await expect(result).resolves.toBeInstanceOf(Error);
        expect((context.server as any).threadInventoryRequests.size).toBe(0);
        expect((context.server as any).selections.captureInput('user-a', 'device-a').switchPending).toBe(false);
      } finally {
        release();
        await Promise.allSettled([responding, result]);
      }
      expect(context.store.getDeviceThreadSelection('user-a', 'device-a')).toEqual({ status: 'none' });
    },
  );

  it('bounds recovery inventories as well as card selections', async () => {
    const context = await createRouter();
    await context.bindings.bindUser('user-a', 'device-a', 'A');
    const socket = await startLegacy(context.server);
    for (let i = 0; i < 101; i++) await context.feishu.onRecoverThreads('user-a', 'device-a');
    expect((context.server as any).threadInventoryRequests.size).toBe(2);
    expect(socket.sent.filter(message => message.type === 'status')).toHaveLength(2);
    expect(context.feishu.sendMessage).toHaveBeenCalledWith('user-a', expect.stringContaining('busy'));
    socket.close();
    expect((context.server as any).threadInventoryRequests.size).toBe(0);
  });

  it('does not let a delayed switch notification invalidate cards from a later A-B-A switch', async () => {
    const context = await createRouter();
    await context.bindings.bindUser('user-a', 'device-a', 'A');
    await context.bindings.bindUser('user-a', 'device-b', 'B');
    await register(context, 'original-card');
    await context.bindings.switchActiveDevice('user-a', 'device-b');
    await context.bindings.switchActiveDevice('user-a', 'device-a');
    await register(context, 'fresh-card');
    await context.feishu.onDeviceSwitch?.('user-a', 'device-a', 'device-b');
    expect(context.store.getCardThread('original-card')).toBeDefined();
    expect(context.store.getCardThread('fresh-card')).toBeDefined();
    const restored = await createRouter();
    expect(await (restored.server as any).resolveCardThread('fresh-card', 'user-a')).toMatchObject({ deviceId: 'device-a' });
  });

  it.each(['timeout', 'disconnect', 'replacement', 'stop', 'notice-failure'] as const)(
    'acknowledges an admitted selection as pending during snapshot I/O on %s', async action => {
      const context = await createRouter();
      await context.bindings.bindUser('user-a', 'device-a', 'A');
      await register(context, 'source-card');
      const socket = await startLegacy(context.server);
      let release!: () => void;
      let entered!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const started = new Promise<void>(resolve => { entered = resolve; });
      const original = (context.store as any).writeSnapshot.bind(context.store);
      vi.spyOn(context.store as any, 'writeSnapshot').mockImplementationOnce(async snapshot => {
        entered();
        await gate;
        return original(snapshot);
      });
      const result = context.feishu.onCardSwitchThread('user-a', 'source-card', 'target')
        .then((value: unknown) => value, (error: Error) => error);
      const responding = answerSelection(context, socket, [
        { id: 'default-id', name: 'default', status: 'idle' }, { id: 'target', name: 'Target', status: 'idle' },
      ]);
      let stopping: Promise<void> | undefined;
      try {
        await started;
        if (action === 'disconnect') socket.close();
        if (action === 'replacement') await startLegacy(context.server);
        if (action === 'stop') stopping = context.server.stop();
        if (action === 'notice-failure') {
          context.feishu.sendMessage.mockRejectedValueOnce(new Error('Synthetic delivery failure'));
          socket.close();
        }
        await expect(result).resolves.toEqual({ notice: expect.stringContaining('still being saved') });
        expect(context.store.getDeviceThreadSelection('user-a', 'device-a')).toEqual({ status: 'none' });
        expect((context.server as any).threadInventoryRequests.size).toBe(1);
        expect((context.server as any).selections.captureInput('user-a', 'device-a').switchPending).toBe(true);
      } finally {
        release();
        await Promise.allSettled([responding, result, stopping]);
      }
      expect(context.store.getDeviceThreadSelection('user-a', 'device-a')).toMatchObject({ threadId: 'target' });
      expect(context.feishu.sendMessage).toHaveBeenCalledWith('user-a', expect.stringContaining('was saved'));
      expect((context.server as any).threadInventoryRequests.size).toBe(0);
      expect((context.server as any).selections.captureInput('user-a', 'device-a').switchPending).toBe(false);
      const restored = await createRouter();
      expect(restored.store.getDeviceThreadSelection('user-a', 'device-a')).toMatchObject({ threadId: 'target' });
    },
  );

  it.each(['timeout', 'disconnect'] as const)('cancels a selection queued behind another snapshot before admission on %s', async action => {
    const context = await createRouter();
    await context.bindings.bindUser('user-a', 'device-a', 'A');
    await register(context, 'source-card');
    const socket = await startLegacy(context.server);
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const original = (context.store as any).writeSnapshot.bind(context.store);
    const writes = vi.spyOn(context.store as any, 'writeSnapshot').mockImplementationOnce(async snapshot => {
      entered();
      await gate;
      return original(snapshot);
    });
    const unrelated = register(context, 'unrelated-card');
    await started;
    const selecting = vi.spyOn(context.store, 'setDeviceThreadSelection');
    const result = context.feishu.onCardSwitchThread('user-a', 'source-card', 'target')
      .then((value: unknown) => value, (error: Error) => error);
    const responding = answerSelection(context, socket, [
      { id: 'default-id', name: 'default', status: 'idle' }, { id: 'target', name: 'Target', status: 'idle' },
    ]);
    try {
      await vi.waitFor(() => expect(selecting).toHaveBeenCalled());
      if (action === 'disconnect') socket.close();
      await expect(result).resolves.toBeInstanceOf(Error);
    } finally {
      release();
      await Promise.allSettled([unrelated, responding, result]);
    }
    expect(writes).toHaveBeenCalledTimes(1);
    expect(context.store.getDeviceThreadSelection('user-a', 'device-a')).toEqual({ status: 'none' });
    const restored = await createRouter();
    expect(restored.store.getDeviceThreadSelection('user-a', 'device-a')).toEqual({ status: 'none' });
  });

  it.each([false, true])('reports a snapshot failure without claiming a saved selection (pending acknowledgement: %s)', async pending => {
    const context = await createRouter();
    await context.bindings.bindUser('user-a', 'device-a', 'A');
    await register(context, 'source-card');
    const socket = await startLegacy(context.server);
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    vi.spyOn(context.store as any, 'writeSnapshot').mockImplementationOnce(async () => {
      entered();
      await gate;
      throw new Error('Synthetic snapshot failure');
    });
    const result = context.feishu.onCardSwitchThread('user-a', 'source-card', 'target')
      .then((value: unknown) => value, (error: Error) => error);
    const responding = answerSelection(context, socket, [
      { id: 'default-id', name: 'default', status: 'idle' }, { id: 'target', name: 'Target', status: 'idle' },
    ]);
    try {
      await started;
      if (pending) {
        socket.close();
        await expect(result).resolves.toMatchObject({ notice: expect.stringContaining('still being saved') });
      }
    } finally {
      release();
      await responding;
    }
    if (pending) expect(context.feishu.sendMessage).toHaveBeenCalledWith('user-a', expect.stringContaining('could not be confirmed durably'));
    else await expect(result).resolves.toMatchObject({ message: 'Synthetic snapshot failure' });
    expect(context.feishu.sendMessage).not.toHaveBeenCalledWith('user-a', expect.stringContaining('was saved'));
    expect(context.store.getDeviceThreadSelection('user-a', 'device-a')).toEqual({ status: 'none' });
    expect((context.server as any).threadInventoryRequests.size).toBe(0);
  });

  it('reports a completed save honestly when a later intent supersedes it during snapshot I/O', async () => {
    const context = await createRouter();
    await context.bindings.bindUser('user-a', 'device-a', 'A');
    await select(context, 'source-card', 'device-a', 'slot-9');
    const socket = await startLegacy(context.server);
    const original = (context.store as any).writeSnapshot.bind(context.store);
    const selections = (context.server as any).selections;
    vi.spyOn(context.store as any, 'writeSnapshot').mockImplementationOnce(async snapshot => {
      // A later failed validation cannot cancel a write that already started.
      const later = selections.beginSwitch('user-a', 'device-a');
      selections.finishSwitch(later);
      context.feishu.sendStreamingStart.mockResolvedValueOnce(null);
      await text(context, 'while saving');
      return original(snapshot);
    });
    const outcome = await click(context, socket, 'source-card', 'target');
    expect(outcome.toast).toMatchObject({ type: 'info', content: expect.stringContaining('was saved') });
    expect(context.store.getDeviceThreadSelection('user-a', 'device-a')).toMatchObject({ threadId: 'target' });
    expect(commands(socket)).toHaveLength(0);
    expect(context.feishu.replyToMessage).toHaveBeenCalledWith(expect.any(String), expect.stringContaining('switch in progress'));
    await text(context, 'after saving');
    expect(commands(socket).map(command => command.threadId)).toEqual(['target']);
  });

  // Directory fsync is a POSIX durability step; Windows intentionally does not use it.
  it.skipIf(process.platform === 'win32')('holds routing after rename when directory fsync fails following a pending acknowledgement', async () => {
    const context = await createRouter();
    await context.bindings.bindUser('user-a', 'device-a', 'A');
    await register(context, 'source-card');
    const socket = await startLegacy(context.server);
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const open = fs.open.bind(fs);
    const opened = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      const handle = await open(...args);
      if (args[0] === home && args[1] === 'r') vi.spyOn(handle, 'sync').mockImplementationOnce(async () => {
        entered();
        await gate;
        throw new Error('Synthetic directory sync failure');
      });
      return handle;
    });
    const result = context.feishu.onCardSwitchThread('user-a', 'source-card', 'target')
      .then((value: unknown) => value, (error: Error) => error);
    const responding = answerSelection(context, socket, [
      { id: 'default-id', name: 'default', status: 'idle' }, { id: 'target', name: 'Target', status: 'idle' },
    ]);
    try {
      await started;
      expect(JSON.parse(await fs.readFile(storePath, 'utf8')).userBindings['user-a'].devices[0].selectedThreadId).toBe('target');
      expect(context.store.getDeviceThreadSelection('user-a', 'device-a')).toEqual({ status: 'none' });
      socket.close();
      await expect(result).resolves.toMatchObject({ notice: expect.stringContaining('still being saved') });
    } finally {
      release();
      await Promise.allSettled([responding, result]);
      opened.mockRestore();
    }
    expect(context.feishu.sendMessage).toHaveBeenCalledWith('user-a', expect.stringContaining('could not be confirmed durably'));
    expect(() => context.store.getDeviceThreadSelection('user-a', 'device-a')).toThrow('uncertain');
    await expect(context.store.flush()).rejects.toThrow('uncertain');
    const restored = await createRouter();
    expect(restored.store.getDeviceThreadSelection('user-a', 'device-a')).toMatchObject({ threadId: 'target' });
    const reconnected = await startLegacy(restored.server);
    await text(restored, 'continue after storage reconciliation');
    expect(commands(reconnected)).toEqual([
      expect.objectContaining({ openId: 'user-a', content: 'continue after storage reconciliation', threadId: 'target' }),
    ]);
  });

  it.each(['follow up', '/status'])('keeps quoted %s on the original nonselected device through delayed card creation', async content => {
    const context = await createRouter();
    await context.bindings.bindUser('user-a', 'device-a', 'Laptop');
    await context.bindings.bindUser('user-a', 'device-b', 'Workstation');
    await register(context, 'origin-card', 'origin-thread');
    const a = await startLegacy(context.server), b = await startLegacy(context.server, 'device-b');
    let release!: (card: string) => void;
    context.feishu.sendStreamingStart.mockImplementationOnce(() => new Promise<string>(resolve => { release = resolve; }));
    const operation = text(context, content, 'origin-card');
    await vi.waitFor(() => expect(context.feishu.sendStreamingStart).toHaveBeenCalledOnce());
    context.feishu.onDeviceSwitchIntent('user-a', 'device-b');
    await context.bindings.selectDeviceThread('user-a', 'device-b', 'selected-on-b');
    release('reply-card'); await operation;
    expect(commands(a)).toEqual([expect.objectContaining({ content, threadId: 'origin-thread' })]);
    expect(commands(b)).toHaveLength(0);
    expect(context.store.getUserBinding('user-a').activeDeviceId).toBe('device-b');
    expect(context.store.getDeviceThreadSelection('user-a', 'device-b')).toMatchObject({ threadId: 'selected-on-b' });
  });

  it('opens the manager for the authenticated actor even offline or from a forwarded opener', async () => {
    const context = await createRouter();
    await context.bindings.bindUser('user-a', 'device-a', 'Laptop');
    await context.bindings.bindUser('user-b', 'device-b', 'Other owner');
    for (const command of ['/thread', '/thread list']) await text(context, command);
    expect(context.feishu.sendTaskNotificationCard).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(context.feishu.sendTaskNotificationCard.mock.calls)).toContain('Offline devices (1)');
    const result = await context.feishu.handleCardAction({ operator: { open_id: 'user-b' }, context: { open_message_id: 'forwarded' },
      action: { value: { action: 'thread_manager_open', deviceId: 'device-a' } } });
    expect(result.toast.type).toBe('info');
    const last = context.feishu.sendTaskNotificationCard.mock.calls.at(-1);
    expect(last[0]).toBe('user-b'); expect(JSON.stringify(last)).toContain('Other owner');
    expect(JSON.stringify(last)).not.toContain('Laptop');
    expect(context.store.getUserBinding('user-a').activeDeviceId).toBe('device-a');
  });

  function unbindCard(context: Awaited<ReturnType<typeof createRouter>>) {
    const cardId = 'unbind-card';
    let elements: any[] = [];
    const api = context.feishu.client.im.message;
    vi.spyOn(api, 'create').mockImplementation(async ({ data }: any) => {
      elements = JSON.parse(data.content).body.elements;
      return { code: 0, data: { message_id: cardId } };
    });
    vi.spyOn(api, 'patch').mockImplementation(async ({ data }: any) => {
      elements = JSON.parse(data.content).body.elements;
      return { code: 0 };
    });
    return async (label: string, argument?: string) => {
      const fields = elements.flatMap(item => item.tag === 'form' ? item.elements : item);
      const value = fields.find(item => item.text?.content === label).behaviors[0].value;
      return context.feishu.handleCardAction({ operator: { open_id: 'user-a' }, context: { open_message_id: cardId },
        action: { value, form_value: argument === undefined ? undefined : { argument } } });
    };
  }

  it.each([0, 1])('keeps the other device and its schedules when confirming only device %i', async index => {
    const context = await createRouter();
    const ids = ['device-a', 'device-b'];
    const target = ids[index], kept = ids[1 - index];
    for (const id of ids) await context.bindings.bindUser('user-a', id, 'Laptop');
    const epoch = context.store.getCardThreadEpoch('user-a', kept, 'schedule');
    expect(epoch).toBeTruthy();
    const revoke = vi.spyOn(context.feishu, 'onRevokeDevice');
    const press = unbindCard(context);
    for (const command of ['/unbind 2', '/unbind all', '/unbindall', '/device unbind 2 1']) await text(context, command);
    expect(context.feishu.client.im.message.create).not.toHaveBeenCalled();
    await text(context, '/unbind');
    await press('Review', String(index));
    expect(revoke).not.toHaveBeenCalled();
    expect(context.store.getUserBinding('user-a')?.devices).toHaveLength(2);
    await press('Unbind this device');
    expect(revoke.mock.calls).toEqual([[target]]);
    const restored = await createRouter();
    expect(restored.store.getUserByDeviceId(target)).toBeNull();
    expect(restored.store.getCardThreadEpoch('user-a', target, 'schedule')).toBe('');
    expect(restored.store.getUserBinding('user-a')).toMatchObject({
      activeDeviceId: kept, devices: [{ deviceId: kept, isActive: true }],
    });
    expect(restored.store.getUserByDeviceId(kept)).toBe('user-a');
    expect(restored.store.getCardThreadEpoch('user-a', kept, 'schedule')).toBe(epoch);
  });

  it('never revokes a replacement binding using the old device confirmation', async () => {
    const context = await createRouter();
    await context.bindings.bindUser('user-a', 'device-a', 'Desktop');
    const press = unbindCard(context);
    await text(context, '/device unbind 1');
    const revoke = vi.spyOn(context.feishu, 'onRevokeDevice');
    await context.bindings.unbindDevice('user-a', 'device-a');
    await context.bindings.bindUser('user-a', 'device-a', 'Desktop');
    expect(await press('Unbind this device')).toMatchObject({ toast: { type: 'error' } });
    expect(revoke).not.toHaveBeenCalled();
    expect(context.store.getUserByDeviceId('device-a')).toBe('user-a');
  });

  it('uses stable alias selectors and removes metadata only after durable unbind', async () => {
    const context = await createRouter();
    await context.bindings.bindUser('user-a', 'device-a', 'Device');
    await context.feishu.onDeviceBound('device-a');
    const display = (context.server as any).display;
    const suffix = display.get('user-a', 'device-a').suffix;
    const epoch = context.store.getCardThreadEpoch('user-a', 'device-a');
    await text(context, `/device alias ${suffix} Studio`);
    expect(display.label('user-a', 'device-a')).toBe('Studio');
    await text(context, `/device alias ${suffix} First\nSecond`);
    expect(display.label('user-a', 'device-a')).toBe('Studio');
    expect(context.store.getCardThreadEpoch('user-a', 'device-a')).toBe(epoch);
    await text(context, `/device alias-clear ${suffix}`);
    expect(display.label('user-a', 'device-a')).toContain(suffix);
    const press = unbindCard(context);
    await text(context, '/device unbind device-a');
    expect(display.get('user-a', 'device-a')).toBeDefined();
    await press('Unbind this device');
    expect(display.get('user-a', 'device-a')).toBeUndefined();
    expect(context.store.getUserByDeviceId('device-a')).toBeNull();
  });

  it('keeps quoted file admission on the original device through a concurrent switch', async () => {
    const context = await createRouter();
    await context.bindings.bindUser('user-a', 'device-a', 'Laptop');
    await context.bindings.bindUser('user-a', 'device-b', 'Workstation');
    await register(context, 'file-origin', 'original-thread');
    await startLegacy(context.server); await startLegacy(context.server, 'device-b');
    let release!: () => void;
    const receive = context.feishu.onFileMessage = vi.fn().mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; })).mockResolvedValue(undefined);
    const event = (id: string) => context.feishu.handleMessageEvent({ sender: { sender_id: { open_id: 'user-a' } },
      message: { message_type: 'file', message_id: id, parent_id: 'file-origin', content: JSON.stringify({ file_key: 'fixture-key', file_name: 'report.txt' }) } });
    const first = event('first-file'); await vi.waitFor(() => expect(receive).toHaveBeenCalledOnce());
    const second = event('second-file');
    context.feishu.onDeviceSwitchIntent('user-a', 'device-b'); await context.bindings.switchActiveDevice('user-a', 'device-b');
    release(); await Promise.all([first, second]);
    expect(receive).toHaveBeenCalledTimes(2);
    for (const [input] of receive.mock.calls) expect(input).toMatchObject({ deviceId: 'device-a', threadId: 'original-thread' });
  });

  it.each([
    ['quoted', false], ['quoted', true], ['top-level', false], ['scoped', false],
  ])('creates a named thread without selecting it through %s commands (concurrent switch=%s)', async (mode, switched) => {
    const context = await createRouter();
    await context.bindings.bindUser('user-a', 'device-a', 'Laptop');
    await context.bindings.bindUser('user-a', 'device-b', 'Workstation');
    await register(context, 'original-b', 'parent-on-b', 'device-b');
    const a = await startLegacy(context.server); const b = await startLegacy(context.server, 'device-b');
    const target = mode === 'top-level' ? a : b;
    const device = mode === 'top-level' ? 'device-a' : 'device-b';
    const pending = mode === 'scoped'
      ? context.feishu.handleSlashCommandPassthrough('user-a', 'scoped-command', '/thread new website', '/thread',
          'parent-on-b', 'Parent', 'device-b', false, undefined, true)
      : text(context, '/thread new website', mode === 'quoted' ? 'original-b' : undefined);
    let probe: any;
    await vi.waitFor(() => { probe = target.sent.find(message => message.type === 'status'); expect(probe).toBeDefined(); });
    const existing = [{ id: 'default-id', name: 'default', status: 'idle' }, { id: 'parent-on-b', name: 'Parent', status: 'idle' }];
    await target.receive({ type: 'status', messageId: probe.messageId, status: { threads: existing } }); await pending;
    const command = commands(target).at(-1); expect(command).toMatchObject({ content: '/thread new website' });
    if (mode !== 'top-level') expect(command.threadId).toBe('parent-on-b');
    if (switched) {
      context.feishu.onDeviceSwitchIntent('user-a', 'device-a');
      await context.bindings.selectDeviceThread('user-a', 'device-a', 'newer-selection');
    }
    const before = context.store.getUserBinding('user-a');
    await target.receive({ type: 'response', messageId: command.messageId, openId: 'user-a', success: true,
      threadId: 'new-website', output: 'Thread created', threads: [...existing, { id: 'new-website', name: 'website', status: 'idle' }] });
    expect(context.store.getUserBinding('user-a').activeDeviceId).toBe(before.activeDeviceId);
    expect(context.store.getDeviceThreadSelection('user-a', 'device-b')).toEqual({ status: 'none' });
    expect(context.store.getDeviceThreadSelection('user-a', 'device-a')).toEqual(switched ? { status: 'valid', threadId: 'newer-selection' } : { status: 'none' });
    expect(context.feishu.sendMessage).not.toHaveBeenCalledWith('user-a', expect.stringContaining('selection saved'));
    const card = context.feishu.sendStreamingStart.mock.results.at(-1); const id = await card.value;
    expect(await (context.server as any).resolveCardThread(id, 'user-a')).toMatchObject({ deviceId: device, threadId: 'new-website' });
  });

  it('never retargets a known origin or adopts an existing thread as a newly allocated one', async () => {
    const context = await createRouter(); await context.bindings.bindUser('user-a', 'device-a', 'A');
    const socket = await startLegacy(context.server);
    await context.feishu.onStartStreaming('known', 'user-a', 'known-card', 'device-a', 'original');
    await socket.receive({ type: 'response', messageId: 'known', openId: 'user-a', threadId: 'replacement', success: true });
    expect(await (context.server as any).resolveCardThread('known-card', 'user-a')).toMatchObject({ threadId: 'original' });
    expect(context.feishu.finalizeStreamingMessage).not.toHaveBeenCalled();
    const intent = (context.server as any).selections.beginIntent('user-a', 'device-a');
    await context.feishu.onStartStreaming('new', 'user-a', 'new-card', 'device-a', undefined, true, undefined, undefined, intent, false, ['existing']);
    await socket.receive({ type: 'response', messageId: 'new', openId: 'user-a', threadId: 'existing', success: true,
      threads: [{ id: 'existing', name: 'default', status: 'idle' }] });
    expect(context.store.getDeviceThreadSelection('user-a', 'device-a')).toEqual({ status: 'none' });
    expect(await (context.server as any).resolveCardThread('new-card', 'user-a')).toBeUndefined();
  });

});
