import { executionKey } from '../src/utils/ExecutionKey';
import { cardThreadStorage } from './helpers/cardThreadStorage';
import { EventEmitter } from 'events';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import type { Server } from 'http';
import Koa from 'koa';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { RouterServer } from '../src/server';
import type { ConfigManager } from '../src/config/ConfigManager';
import type { JsonStore } from '../src/storage/JsonStore';
import { FeishuLongConnHandler } from '../src/feishu/FeishuLongConnHandler';

vi.mock('ws');
vi.mock('../src/feishu/FeishuLongConnHandler');

type TestSocket = EventEmitter & {
  send: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  readyState: number;
};

const taskResume = {
  type: 'task_resume', messageId: 'recover-task', openId: 'owner', threadId: 'thread-1',
  taskResume: {
    recoveryId: 'recovery-1', threadName: 'Thread 1', backend: 'claude',
    cwd: '', preview: 'Review the project', state: 'running',
  },
};

describe('Router recipient ownership', () => {
  let directory: string;
  let server: RouterServer;
  let wss: EventEmitter;
  let feishu: any;
  let owners: Map<string, string>;
  let bindingLookup: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    vi.clearAllMocks();
    directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'router-recipient-ownership-')));
    taskResume.taskResume.cwd = path.join(directory, 'project');
    vi.spyOn(os, 'homedir').mockReturnValue(directory);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(Koa.prototype, 'listen').mockReturnValue({
      close: (callback: () => void) => callback(),
    } as unknown as Server);
    wss = Object.assign(new EventEmitter(), { close: vi.fn() });
    vi.mocked(WebSocketServer).mockImplementation(() => wss as unknown as WebSocketServer);
    const config = {
      getConfigPath: () => path.join(directory, 'config.json'),
      get: (section: string, key: string) => section === 'files' ? { enabled: false } : key === 'heartbeatInterval' ? 30000 : 'test',
    };
    owners = new Map();
    server = new RouterServer(config as unknown as ConfigManager, { ...cardThreadStorage(), flush: vi.fn().mockResolvedValue(undefined) } as unknown as JsonStore);
    bindingLookup = vi.spyOn((server as any).bindingManager, 'getDeviceBinding').mockImplementation(
      async (deviceId: string) => owners.has(deviceId) ? { openId: owners.get(deviceId) } : null,
    );
    await server.start();
    feishu = vi.mocked(FeishuLongConnHandler).mock.instances[0];
  });

  afterEach(async () => {
    try { await server.stop(); }
    finally {
      vi.restoreAllMocks();
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  function connect(): TestSocket {
    const socket = Object.assign(new EventEmitter(), {
      send: vi.fn(), close: vi.fn(), readyState: WebSocket.OPEN,
    }) as TestSocket;
    wss.emit('connection', socket, { socket: { remoteAddress: '127.0.0.1' } });
    return socket;
  }

  async function receive(socket: TestSocket, message: object): Promise<void> {
    await socket.listeners('message')[0](Buffer.from(JSON.stringify(message)));
  }

  async function register(socket: TestSocket, capabilities?: Record<string, boolean>, deviceId = 'device-1'): Promise<void> {
    await receive(socket, { type: 'binding_request', data: { deviceId, ...(capabilities ? { capabilities } : {}) } });
  }

  function replies(socket: TestSocket): any[] {
    return socket.send.mock.calls.map(call => JSON.parse(call[0]));
  }

  it('delivers top-level and nested unknown-task responses for a bound legacy CLI', async () => {
    owners.set('device-1', 'owner');
    const socket = connect();
    await register(socket);

    await receive(socket, { type: 'response', messageId: 'plain-1', openId: 'owner', success: true, output: 'Top level' });
    await receive(socket, { type: 'response', messageId: 'plain-2', data: { openId: 'owner', success: true, output: 'Nested' } });

    expect(feishu.sendMessage.mock.calls).toEqual([
      ['owner', 'Device: device-1\n\nTop level'],
      ['owner', 'Device: device-1\n\nNested'],
    ]);
  });

  it.each([
    { label: 'foreign recipient', boundOwner: 'owner', recipient: 'other-user' },
    { label: 'unbound device', boundOwner: undefined, recipient: 'owner' },
  ])('rejects a $label response before delivery, receipt, or image state', async ({ boundOwner, recipient }) => {
    if (boundOwner) owners.set('device-1', boundOwner);
    const socket = connect();
    await register(socket, { taskRecovery: true });
    socket.send.mockClear();

    await receive(socket, { type: 'response', messageId: 'unknown-task', openId: recipient, success: true, output: 'Do not deliver' });

    expect(feishu.sendMessage).not.toHaveBeenCalled();
    expect(replies(socket).filter(message => message.type === 'task_result_ack')).toEqual([]);
    expect((server as any).completedTasks.size).toBe(0);
    expect((server as any).streamingMessages.size).toBe(0);
    expect((server as any).imageReplies.size).toBe(0);
  });

  it('does not acknowledge an existing completion receipt to a foreign recipient', async () => {
    owners.set('device-1', 'owner');
    const socket = connect();
    await register(socket, { taskRecovery: true });
    (server as any).completedTasks.set(executionKey('device-1', 'completed-task'), { deviceId: 'device-1', completedAt: Date.now() });
    socket.send.mockClear();

    await receive(socket, { type: 'response', messageId: 'completed-task', openId: 'other-user', success: true });

    expect(replies(socket).filter(message => message.type === 'task_result_ack')).toEqual([]);
    expect(feishu.sendMessage).not.toHaveBeenCalled();
    expect((server as any).completedTasks.get(executionKey('device-1', 'completed-task'))).toMatchObject({ deviceId: 'device-1' });
  });

  it('delivers bound authorization notifications while dropping retired background cards', async () => {
    owners.set('device-1', 'owner');
    const socket = connect();
    await register(socket);
    feishu.sendTaskNotificationCard.mockResolvedValue('background-card');

    await receive(socket, { type: 'notification', openId: 'owner', title: '🔒 Authorization Required', message: 'Approve?' });
    await receive(socket, {
      type: 'task_notification', messageId: 'background-1', openId: 'owner', threadId: 'thread-1',
      taskNotification: { taskId: 'native-1', status: 'completed', summary: 'Done', outputFile: path.join(directory, 'output.txt') },
    });

    expect(feishu.sendMessage).toHaveBeenCalledWith('owner', 'device-1: 🔒 Authorization Required\n\nApprove?');
    expect(feishu.sendTaskNotificationCard).not.toHaveBeenCalled();
    expect((server as any).store.getCardThread('background-card')).toBeUndefined();
  });

  it.each([
    { label: 'foreign recipient', boundOwner: 'owner', recipient: 'other-user' },
    { label: 'unbound device', boundOwner: undefined, recipient: 'owner' },
  ])('rejects $label standalone notifications and task cards', async ({ boundOwner, recipient }) => {
    if (boundOwner) owners.set('device-1', boundOwner);
    const socket = connect();
    await register(socket);

    await receive(socket, { type: 'notification', openId: recipient, title: '🔒 Authorization Required', message: 'Approve?' });
    await receive(socket, {
      type: 'task_notification', messageId: 'background-1', openId: recipient, threadId: 'thread-1',
      taskNotification: { taskId: 'native-1', status: 'completed', summary: 'Done', outputFile: path.join(directory, 'output.txt') },
    });

    expect(feishu.sendMessage).not.toHaveBeenCalled();
    expect(feishu.sendTaskNotificationCard).not.toHaveBeenCalled();
    expect((server as any).store.cards.size).toBe(0);
  });

  it.each([
    { label: 'foreign recipient', boundOwner: 'owner', recipient: 'other-user' },
    { label: 'unbound device', boundOwner: undefined, recipient: 'owner' },
  ])('does not create a recovery card or success acknowledgement for a $label', async ({ boundOwner, recipient }) => {
    if (boundOwner) owners.set('device-1', boundOwner);
    const socket = connect();
    await register(socket, { taskRecovery: true });
    socket.send.mockClear();

    await receive(socket, { ...taskResume, openId: recipient });

    expect(feishu.sendStreamingStart).not.toHaveBeenCalled();
    expect(replies(socket).filter(message => message.type === 'task_resume_ack')).toEqual([]);
    expect((server as any).streamingMessages.size).toBe(0);
    expect((server as any).imageReplies.size).toBe(0);
    expect((server as any).completedTasks.size).toBe(0);
  });

  it('recovers and acknowledges a bound task with the existing response shapes', async () => {
    owners.set('device-1', 'owner');
    const socket = connect();
    await register(socket, { taskRecovery: true });
    feishu.sendStreamingStart.mockResolvedValue('recovery-card');
    socket.send.mockClear();

    await receive(socket, taskResume);
    expect(replies(socket).at(-1)).toMatchObject({ type: 'task_resume_ack', success: true, recoveryId: 'recovery-1' });
    expect((server as any).streamingMessages.get(executionKey('device-1', 'recover-task'))).toMatchObject({ openId: 'owner', deviceId: 'device-1' });

    await receive(socket, { type: 'response', messageId: 'recover-task', data: { openId: 'owner', success: true, output: 'Recovered' } });
    expect(replies(socket).at(-1)).toMatchObject({ type: 'task_result_ack', messageId: 'recover-task' });
    expect(feishu.finalizeStreamingMessage).toHaveBeenCalled();
  });

  it('rejects a foreign queue start before marking or staging the task', async () => {
    owners.set('device-1', 'owner');
    const socket = connect();
    await register(socket, { queueStarted: true });

    await receive(socket, {
      type: 'queue_started', messageId: 'queued-foreign', openId: 'other-user', threadId: 'thread-1',
      queueStarted: { threadName: 'Thread 1', backend: 'claude', cwd: directory, preview: 'Task', remainingCount: 0 },
    });

    expect(feishu.sendStreamingStart).not.toHaveBeenCalled();
    expect((server as any).startedQueueMessages.size).toBe(0);
    expect((server as any).streamingMessages.size).toBe(0);
    expect((server as any).imageReplies.size).toBe(0);
  });

  it('rejects output that borrows an existing session identity', async () => {
    owners.set('device-1', 'owner');
    const socket = connect();
    await register(socket, { taskRecovery: true });
    const startStreaming = feishu.setOnStartStreaming.mock.calls[0][0];
    await startStreaming('shared-task', 'victim', 'victim-card', 'device-1', 'thread-1');
    const stream = (server as any).streamingMessages.get(executionKey('device-1', 'shared-task'));
    const before = JSON.stringify(stream);
    socket.send.mockClear();

    await receive(socket, { type: 'stream', messageId: 'shared-task', openId: 'owner', chunk: 'Injected' });
    await receive(socket, { type: 'response', messageId: 'shared-task', openId: 'owner', success: true });

    expect(JSON.stringify(stream)).toBe(before);
    expect(feishu.updateStreamingMessage).not.toHaveBeenCalled();
    expect(feishu.finalizeStreamingMessage).not.toHaveBeenCalled();
    expect(replies(socket).filter(message => message.type === 'task_result_ack')).toEqual([]);
  });

  it('does not attach accepted output to a replacement stream during ownership lookup', async () => {
    owners.set('device-1', 'owner');
    const socket = connect();
    await register(socket);
    const startStreaming = feishu.setOnStartStreaming.mock.calls[0][0];
    await startStreaming('shared-task', 'owner', 'original-card', 'device-1', 'thread-1');
    let resolveLookup!: (value: { openId: string }) => void;
    bindingLookup.mockImplementationOnce(() => new Promise(resolve => { resolveLookup = resolve; }));

    const pending = receive(socket, { type: 'stream', messageId: 'shared-task', openId: 'owner', chunk: 'Old output' });
    await startStreaming('shared-task', 'owner', 'replacement-card', 'device-1', 'thread-2');
    const replacement = (server as any).streamingMessages.get(executionKey('device-1', 'shared-task'));
    const before = JSON.stringify(replacement);
    resolveLookup({ openId: 'owner' });
    await pending;

    expect((server as any).streamingMessages.get(executionKey('device-1', 'shared-task'))).toBe(replacement);
    expect(JSON.stringify(replacement)).toBe(before);
    expect(feishu.updateStreamingMessage).not.toHaveBeenCalled();
  });

  it('rechecks the current socket after an awaited ownership lookup', async () => {
    owners.set('device-1', 'owner');
    const oldSocket = connect();
    await register(oldSocket, { taskRecovery: true });
    oldSocket.send.mockClear();
    let resolveLookup!: (value: { openId: string }) => void;
    bindingLookup.mockImplementationOnce(() => new Promise(resolve => { resolveLookup = resolve; }));

    const pending = receive(oldSocket, { type: 'response', messageId: 'stale-task', openId: 'owner', success: true, output: 'Stale' });
    expect(bindingLookup).toHaveBeenCalledWith('device-1');
    const replacement = connect();
    await register(replacement, { taskRecovery: true });
    resolveLookup({ openId: 'owner' });
    await pending;

    expect(feishu.sendMessage).not.toHaveBeenCalled();
    expect(replies(oldSocket).filter(message => message.type === 'task_result_ack')).toEqual([]);
  });

  it('rejects an ownership change discovered by the authoritative lookup', async () => {
    owners.set('device-1', 'original-owner');
    const socket = connect();
    await register(socket, { taskRecovery: true });
    socket.send.mockClear();
    bindingLookup.mockResolvedValueOnce({ openId: 'new-owner' });

    await receive(socket, { type: 'response', messageId: 'changed-owner', openId: 'original-owner', success: true, output: 'Stale owner' });

    expect(feishu.sendMessage).not.toHaveBeenCalled();
    expect(replies(socket).filter(message => message.type === 'task_result_ack')).toEqual([]);
    expect((server as any).completedTasks.size).toBe(0);
  });

  it('rechecks owner and socket after a delayed finalization before dispatch', async () => {
    owners.set('device-1', 'owner');
    const socket = connect();
    await register(socket, { taskRecovery: true });
    const startStreaming = feishu.setOnStartStreaming.mock.calls[0][0];
    await startStreaming('delayed-final', 'owner', 'delayed-card', 'device-1', 'thread-1');
    const stream = (server as any).streamingMessages.get(executionKey('device-1', 'delayed-final'));
    let releaseUpdate!: () => void;
    stream.updateInFlight = new Promise<void>(resolve => { releaseUpdate = resolve; });
    socket.send.mockClear();

    const pending = receive(socket, { type: 'response', messageId: 'delayed-final', openId: 'owner', success: true });
    await vi.waitFor(() => expect(stream.finalizing).toBe(true));
    owners.delete('device-1');
    await feishu.onRevokeDevice('device-1');
    releaseUpdate();
    await pending;

    expect(feishu.finalizeStreamingMessage).not.toHaveBeenCalled();
    expect(feishu.sendMessage).not.toHaveBeenCalled();
    expect(replies(socket).filter(message => message.type === 'task_result_ack')).toEqual([]);
  });
  it.each(['task_resume', 'queue_started'])('isolates same-ID %s admission, stream updates and completion receipts', async type => {
    owners.set('device-1', 'owner'); owners.set('device-2', 'owner');
    const first = connect(), second = connect();
    const capabilities = { taskRecovery: true, queueStarted: true, streamingContext: true, delegationProgress: true };
    await register(first, capabilities); await register(second, capabilities, 'device-2');
    const message = type === 'task_resume' ? taskResume : { ...taskResume, type, queueStarted: {
      threadName: 'Thread 1', backend: 'claude', cwd: directory, preview: 'Review the project', remainingCount: 0,
    } };
    let release!: (card: string) => void;
    feishu.sendStreamingStart.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }))
      .mockResolvedValueOnce('second-card');
    feishu.updateStreamingMessage.mockResolvedValue(true);
    feishu.finalizeStreamingMessage.mockResolvedValue(true);
    const pending = receive(first, message);
    try {
      await vi.waitFor(() => expect(feishu.sendStreamingStart).toHaveBeenCalledOnce());
      await receive(second, message);
      await receive(second, { ...taskResume, type: 'stream', chunk: 'Second device text' });
      expect((server as any).streamingMessages.get(executionKey('device-2', taskResume.messageId)).currentTextContent).toBe('Second device text');
      await receive(second, { ...taskResume, type: 'response', success: true });
      expect(replies(second).filter(m => m.type === 'task_result_ack').map(m => m.messageId)).toEqual([taskResume.messageId]);
      expect((server as any).isCompletedTask(taskResume.messageId, 'device-1')).toBe(false);
    } finally { release('first-card'); await pending; }
    await receive(first, { ...taskResume, type: 'stream', chunk: 'First device text' });
    await receive(first, { ...taskResume, type: 'response', success: true });
    await receive(second, { ...taskResume, type: 'response', success: true });
    await receive(first, { ...taskResume, type: 'response', success: true });
    expect(feishu.finalizeStreamingMessage.mock.calls.map((call: any[]) => call[0])).toEqual(['second-card', 'first-card']);
    expect(JSON.stringify(feishu.finalizeStreamingMessage.mock.calls[0][1])).not.toContain('First device text');
    expect(JSON.stringify(feishu.finalizeStreamingMessage.mock.calls[1][1])).not.toContain('Second device text');
    expect((server as any).completedTasks.size).toBe(2);
    expect((server as any).streamingMessages.size).toBe(0);
  });

  it('cleans only a captured local command origin when the legacy unsent callback has no device', async () => {
    owners.set('device-1', 'owner'); owners.set('device-2', 'owner');
    const first = connect(), second = connect();
    await register(first, { taskRecovery: true }); await register(second, { taskRecovery: true }, 'device-2');
    const startStreaming = feishu.setOnStartStreaming.mock.calls[0][0];
    await startStreaming(taskResume.messageId, 'owner', 'local-card', 'device-1', 'thread-1');
    feishu.sendStreamingStart.mockResolvedValue('remote-card');
    await receive(second, taskResume);
    await feishu.onCommandNotSent(taskResume.messageId);
    expect((server as any).streamingMessages.has(executionKey('device-1', taskResume.messageId))).toBe(false);
    expect((server as any).streamingMessages.get(executionKey('device-2', taskResume.messageId))).toMatchObject({ feishuMessageId: 'remote-card' });
    expect((server as any).imageReplies.has(executionKey('device-2', taskResume.messageId))).toBe(true);
    await startStreaming('ambiguous-local', 'owner', 'first-local', 'device-1');
    await startStreaming('ambiguous-local', 'owner', 'second-local', 'device-2');
    await feishu.onCommandNotSent('ambiguous-local');
    expect((server as any).streamingMessages.has(executionKey('device-1', 'ambiguous-local'))).toBe(true);
    expect((server as any).streamingMessages.has(executionKey('device-2', 'ambiguous-local'))).toBe(true);
    await feishu.onCommandNotSent('ambiguous-local', 'device-1');
    expect((server as any).streamingMessages.has(executionKey('device-1', 'ambiguous-local'))).toBe(false);
    expect((server as any).streamingMessages.has(executionKey('device-2', 'ambiguous-local'))).toBe(true);
  });

  it('keeps equal-ID image uploads and finalization independent across devices', async () => {
    owners.set('device-1', 'owner'); owners.set('device-2', 'owner');
    const first = connect(), second = connect();
    await register(first, { taskRecovery: true }); await register(second, { taskRecovery: true }, 'device-2');
    const startStreaming = feishu.setOnStartStreaming.mock.calls[0][0];
    await startStreaming('same-image-task', 'owner', 'first-card', 'device-1', 'thread-1');
    await startStreaming('same-image-task', 'owner', 'second-card', 'device-2', 'thread-1');
    let release!: (key: string) => void;
    feishu.uploadImage.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }))
      .mockResolvedValueOnce('second-image');
    feishu.updateStreamingMessage.mockResolvedValue(true); feishu.finalizeStreamingMessage.mockResolvedValue(true);
    const image = { type: 'stream', streamType: 'image', messageId: 'same-image-task', openId: 'owner',
      image: { type: 'image', mimeType: 'image/png', data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]).toString('base64') } };
    const pending = receive(first, image);
    try {
      await vi.waitFor(() => expect(feishu.uploadImage).toHaveBeenCalledOnce());
      await receive(second, image);
      await receive(second, { type: 'response', messageId: image.messageId, openId: 'owner', success: true });
      expect(feishu.finalizeStreamingMessage).toHaveBeenCalledOnce();
      expect(feishu.finalizeStreamingMessage.mock.calls[0][0]).toBe('second-card');
      expect(JSON.stringify(feishu.finalizeStreamingMessage.mock.calls[0][1])).toContain('second-image');
      expect((server as any).imageReplies.has(executionKey('device-1', image.messageId))).toBe(true);
    } finally { release('first-image'); await pending; }
    await receive(first, { type: 'response', messageId: image.messageId, openId: 'owner', success: true });
    expect(feishu.finalizeStreamingMessage.mock.calls[1][0]).toBe('first-card');
    expect(JSON.stringify(feishu.finalizeStreamingMessage.mock.calls[1][1])).toContain('first-image');
    expect(JSON.stringify(feishu.finalizeStreamingMessage.mock.calls[1][1])).not.toContain('second-image');
  });

  it('keeps throttle clocks and worker heartbeat cleanup scoped to the original device', async () => {
    owners.set('device-1', 'owner'); owners.set('device-2', 'owner');
    const first = connect(), second = connect();
    await register(first, { delegationProgress: true }); await register(second, { delegationProgress: true }, 'device-2');
    const startStreaming = feishu.setOnStartStreaming.mock.calls[0][0];
    for (const [device, card] of [['device-1', 'first-card'], ['device-2', 'second-card']]) {
      await startStreaming('same-task', 'owner', card, device, 'thread-1');
    }
    feishu.updateStreamingMessage.mockResolvedValue(true);
    const progress = { type: 'stream', streamType: 'delegation_progress', messageId: 'same-task', openId: 'owner',
      delegationProgress: { taskId: 'worker', backend: 'claude', phase: 'started' } };
    await receive(first, progress); await receive(second, progress);
    const internal = server as any;
    const firstState = internal.streamingMessages.get(executionKey('device-1', 'same-task'));
    const secondState = internal.streamingMessages.get(executionKey('device-2', 'same-task'));
    expect(firstState.delegationProgress.get('worker').heartbeatTimer).toBeDefined();
    expect(secondState.delegationProgress.get('worker').heartbeatTimer).toBeDefined();
    internal.lastStreamUpdateTime.set(executionKey('device-1', 'same-task'), 0);
    const secondClock = internal.lastStreamUpdateTime.get(executionKey('device-2', 'same-task'));
    await receive(first, { ...progress, streamType: 'text', chunk: 'First only' });
    expect(internal.lastStreamUpdateTime.get(executionKey('device-2', 'same-task'))).toBe(secondClock);
    await internal.cleanupStreamingSessionsForDevice('device-1');
    expect(firstState.delegationProgress.get('worker').heartbeatTimer).toBeUndefined();
    expect(secondState.delegationProgress.get('worker').heartbeatTimer).toBeDefined();
    expect(internal.streamingMessages.get(executionKey('device-2', 'same-task'))).toBe(secondState);
    expect(internal.lastStreamUpdateTime.has(executionKey('device-1', 'same-task'))).toBe(false);
  });

});
