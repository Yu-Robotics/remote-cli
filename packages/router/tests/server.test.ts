import { executionKey } from '../src/utils/ExecutionKey';
import { cardThreadStorage } from './helpers/cardThreadStorage';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Koa from 'koa';
import Router from '@koa/router';
import { WebSocketServer, WebSocket } from 'ws';
import { Server as HttpServer } from 'http';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { OpenCodeExecutor } from '../../cli/src/executor/OpenCodeExecutor';
import { DirectoryGuard } from '../../cli/src/security/DirectoryGuard';
import type { AcpEventCallbacks, AcpTransport } from '../../cli/src/executor/acp/AcpClient';
import { RouterServer } from '../src/server';
import { ConfigManager } from '../src/config/ConfigManager';
import { JsonStore } from '../src/storage/JsonStore';
import { FeishuLongConnHandler } from '../src/feishu/FeishuLongConnHandler';
import { ConnectionHub } from '../src/websocket/ConnectionHub';
import { BindingManager } from '../src/binding/BindingManager';
import { MessageType, MIN_SUPPORTED_CLI_VERSION, PROTOCOL_VERSION, ROUTER_VERSION } from '../src/types';
import { createDelegationProgressElements, createToolResultElement, createToolUseElement } from '../src/utils/ToolFormatter';

// Mock dependencies
vi.mock('koa');
vi.mock('koa-bodyparser', () => ({
  default: vi.fn(() => (ctx: any, next: any) => next())
}));
vi.mock('@koa/router');
vi.mock('ws');
vi.mock('http');
vi.mock('../src/config/ConfigManager');
vi.mock('../src/storage/JsonStore');
vi.mock('../src/feishu/FeishuLongConnHandler');
vi.mock('../src/websocket/ConnectionHub');
vi.mock('../src/binding/BindingManager');
const delegationBodyContent = (body: any) => body.columns[0].elements.map((element: any) => element.content ?? '').join('\n');

vi.mock('../src/utils/ToolFormatter', async (importActual) => ({
  createToolUseElement: vi.fn(() => []),
  createToolResultElement: vi.fn(() => []),
  createToolCallElement: vi.fn((await importActual<typeof import('../src/utils/ToolFormatter')>()).createToolCallElement),
  createToolCallSummary: (await importActual<typeof import('../src/utils/ToolFormatter')>()).createToolCallSummary,
  DELEGATION_PROGRESS_ELEMENT_COUNT: 4,
  DELEGATION_RESULT_SUMMARY_LIMIT: 4096,
  createDelegationProgressElements: vi.fn((await importActual<typeof import('../src/utils/ToolFormatter')>()).createDelegationProgressElements),
  createDividerElement: vi.fn((await importActual<typeof import('../src/utils/ToolFormatter')>()).createDividerElement),
  createMarkdownElement: vi.fn((await importActual<typeof import('../src/utils/ToolFormatter')>()).createMarkdownElement),
  createRedactedThinkingElement: (await importActual<typeof import('../src/utils/ToolFormatter')>()).createRedactedThinkingElement,
  createPlanModeElement: (await importActual<typeof import('../src/utils/ToolFormatter')>()).createPlanModeElement,
  createImageElement: vi.fn((await importActual<typeof import('../src/utils/ToolFormatter')>()).createImageElement),
}));

describe('RouterServer', () => {
  let config: any;
  let store: any;
  let server: RouterServer;
  let mockKoa: any;
  let mockRouter: any;
  let mockFeishuHandler: any;
  let mockConnectionHub: any;
  let mockBindingManager: any;
  let mockHttpServer: any;
  let mockWss: any;

  let directory: string;
  beforeEach(async () => {
    directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'router-server-')));
    vi.spyOn(os, 'homedir').mockReturnValue(directory);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.useFakeTimers();

    // Setup mocks
    config = {
      getConfigPath: () => path.join(directory, 'config.json'),
      get: vi.fn((section, key) => {
        // These card/routing unit tests must not initialize real attachment storage.
        if (section === 'files') return { enabled: false };
        if (section === 'server' && key === 'port') return 3000;
        if (section === 'server' && key === 'host') return 'localhost';
        if (section === 'websocket' && key === 'heartbeatInterval') return 30000;
        return 'test-value';
      })
    };

    store = {
      ...cardThreadStorage(),
      initialize: vi.fn().mockResolvedValue(undefined),
      flush: vi.fn().mockResolvedValue(undefined),
    };

    mockHttpServer = {
      listen: vi.fn().mockReturnThis(),
      close: vi.fn().mockImplementation((cb) => cb && cb()),
      on: vi.fn(),
    };

    mockKoa = {
      use: vi.fn().mockReturnThis(),
      listen: vi.fn().mockReturnValue(mockHttpServer),
      callback: vi.fn(),
    };
    (Koa as unknown as any).mockImplementation(() => mockKoa);

    mockRouter = {
      get: vi.fn().mockReturnThis(),
      post: vi.fn().mockReturnThis(),
      routes: vi.fn(() => (ctx: any, next: any) => next()),
      allowedMethods: vi.fn(() => (ctx: any, next: any) => next()),
    };
    (Router as unknown as any).mockImplementation(() => mockRouter);

    mockFeishuHandler = {
      setCardSource: vi.fn(),
      refreshThreadSwitchButtons: vi.fn().mockResolvedValue(true),
      start: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue(undefined),
      setConnectionHub: vi.fn(),
      setOnStartStreaming: vi.fn(),
      setOnCaptureSelection: vi.fn(),
      setOnValidateSelection: vi.fn(),
      setOnResolveThread: vi.fn(),
      setOnResolveActiveThread: vi.fn(),
      handleCardAction: vi.fn().mockResolvedValue({ success: true }),
      sendMessage: vi.fn().mockResolvedValue(undefined),
      sendMessageWithReceipt: vi.fn().mockResolvedValue('delivered-text'),
      sendStreamingStart: vi.fn().mockResolvedValue('execution-card'),
      markQueueCardStarted: vi.fn().mockResolvedValue(undefined),
      deliverQueueReceipt: vi.fn().mockResolvedValue(true),
      updateStreamingMessage: vi.fn().mockResolvedValue(true),
      updateExecutionStatus: vi.fn().mockResolvedValue(undefined),
      uploadImage: vi.fn().mockResolvedValue('img_generated_123'),
      finalizeStreamingMessage: vi.fn().mockResolvedValue(undefined),
      sendCommandFromCardAction: vi.fn().mockResolvedValue(undefined),
    };
    (FeishuLongConnHandler as unknown as any).mockImplementation(() => mockFeishuHandler);

    mockConnectionHub = {
      getRegisteredConnection: vi.fn(),
      setAuthenticatedRoute: vi.fn(),
      sendToDevice: vi.fn().mockResolvedValue(true),
      registerConnection: vi.fn(),
      unregisterConnection: vi.fn().mockReturnValue(true),
      isCurrentConnection: vi.fn().mockReturnValue(true),
      updateLastActive: vi.fn(),
      getConnectionStats: vi.fn().mockReturnValue({ totalConnections: 0, deviceIds: [] }),
      cleanupStaleConnections: vi.fn(),
      closeAllConnections: vi.fn(),
    };
    (ConnectionHub as unknown as any).mockImplementation(() => mockConnectionHub);

    mockBindingManager = {
      getCardThreadEpoch: store.getCardThreadEpoch,
      invalidateDeviceCards: store.invalidateDeviceCards,
      generateBindingCode: vi.fn().mockResolvedValue({ code: '123456', expiresAt: Date.now() + 600000 }),
      // Output-bearing fixtures represent legitimately bound legacy devices.
      getDeviceBinding: vi.fn().mockImplementation(async (deviceId: string) => {
        const openId = deviceId === 'device-1' ? 'user-1' : deviceId === 'd1' ? 'u1' : undefined;
        return openId ? { openId } : null;
      }),
      getThreadSelection: vi.fn(() => ({ status: 'none' })),
      selectDeviceThread: vi.fn().mockResolvedValue(true),
      clearThreadSelection: vi.fn().mockResolvedValue(true),
      getActiveDevice: vi.fn().mockResolvedValue({ deviceId: 'device-1', deviceName: 'Device' }),
    };
    (BindingManager as unknown as any).mockImplementation(() => mockBindingManager);

    mockWss = {
      on: vi.fn(),
      close: vi.fn(),
    };
    (WebSocketServer as unknown as any).mockImplementation(() => mockWss);

    vi.spyOn(global, 'setInterval');
    server = new RouterServer(config, store);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    await fs.rm(directory, { recursive: true, force: true });
  });

  describe('paired tool-call progress', () => {
    const envelope = { type: 'stream', messageId: 'tool-task', openId: 'owner', threadId: 'thread-1' };
    async function connect() {
      mockBindingManager.getDeviceBinding.mockResolvedValue({ openId: 'owner' });
      const formatter = await vi.importActual<typeof import('../src/utils/ToolFormatter')>('../src/utils/ToolFormatter');
      vi.mocked(createToolUseElement).mockImplementation(formatter.createToolUseElement);
      vi.mocked(createToolResultElement).mockImplementation(formatter.createToolResultElement);
      await server.start();
      await mockFeishuHandler.setOnStartStreaming.mock.calls[0][0]('tool-task', 'owner', 'tool-card', 'device-1', 'thread-1');
      const onConnection = mockWss.on.mock.calls.find(call => call[0] === 'connection')[1];
      const ws = { on: vi.fn(), send: vi.fn(), close: vi.fn(), readyState: WebSocket.OPEN };
      onConnection(ws, { socket: { remoteAddress: '127.0.0.1' } });
      const receive = ws.on.mock.calls.find(call => call[0] === 'message')[1];
      const send = (message: any) => receive(Buffer.from(JSON.stringify(message)));
      await send({ type: 'binding_request', data: { deviceId: 'device-1', capabilities: { delegationProgress: true, activityProgress: true } } });
      return { send, stream: (server as any).streamingMessages.get(executionKey('device-1', 'tool-task')) };
    }
    const use = (id: string | undefined, name = 'Read', input: any = { file_path: '/project/example.ts' }) => ({ ...envelope, streamType: 'tool_use', toolUse: { id, name, input } });
    const result = (id: string | undefined, content = 'Example output', is_error = false) => ({ ...envelope, streamType: 'tool_result', toolResult: { tool_use_id: id, content, is_error } });
    const text = (chunk: string, textItemId?: unknown) => ({ ...envelope, streamType: 'text', chunk, textItemId });
    const liveBody = () => mockFeishuHandler.updateStreamingMessage.mock.calls.at(-1)[1];

    it('keeps 62 deltas of one message together across old results and new parallel tools', async () => {
      const { send, stream } = await connect();
      for (const id of ['a', 'b', 'c', 'd']) await send(use(id));
      const parts = ['Checking', ' 4 ', 'items. Inspecting co', 'ntact and reviewing the', ' remaining items today.'];
      const widths = ['2111111', '12', '1111221111112121', '11121111121111211111', '11122112111211221'];
      const write = async (part: number) => {
        let pos = 0;
        for (const size of widths[part]) {
          const end = pos + Number(size);
          await send(text(parts[part].slice(pos, end), 1));
          pos = end;
        }
        expect(pos).toBe(parts[part].length);
      };
      await write(0);
      await send(result('b'));
      await send(result('c'));
      expect(liveBody()[4].content).toBe(parts[0]);
      await write(1);
      await send(result('d'));
      await write(2);
      await send(result('a'));
      await send(use('e', 'Bash', {}));
      expect(liveBody()[4].content).toBe(parts.slice(0, 3).join(''));
      expect(liveBody()[5].header.title.content).toContain("color='blue'");
      await send(result('e'));
      await send(use('f'));
      await write(3);
      await send(result('f'));
      await send(use('g'));
      await write(4);
      await send(result('g'));
      const snapshot = liveBody();
      expect(snapshot).toHaveLength(8);
      expect(snapshot[4]).toMatchObject({ tag: 'markdown', content: parts.join('') });
      for (const [id, index] of Object.entries({ a: 0, b: 1, c: 2, d: 3, e: 5, f: 6, g: 7 })) {
        expect(stream.toolCalls.get(id).elementIndex).toBe(index);
        expect(snapshot[index].header.title.content).toContain("color='green'");
      }
      await send(text('Done.', 2));
      await send({ ...envelope, type: 'response', success: true });
      const body = mockFeishuHandler.finalizeStreamingMessage.mock.calls.at(-1)[1];
      expect(body.map((element: any) => element.content).filter(Boolean)).toEqual([parts.join(''), 'Done.']);
      expect(body[8].content).toBe('Done.');
    });

    it('keeps legacy text contiguous on label and result updates but respects a newly appended row', async () => {
      const { send } = await connect();
      await send(use('earlier'));
      await send(text('Con'));
      await send(use('earlier', 'Read', { file_path: 'example.md' }));
      await send(text('tin'));
      await send(result('earlier'));
      await send(text('ue'));
      await send(use('later'));
      await send(text('Next'));
      await send(result('later'));
      expect(liveBody().map((element: any) => element.content ?? element.tag))
        .toEqual(['collapsible_panel', 'Continue', 'collapsible_panel', 'Next']);
    });

    it('does not split anonymous text on a late item update or whitespace awaiting its first visible character', async () => {
      const { send } = await connect();
      await send(text('Ear', 1));
      await send(text('An'));
      await send(text('lier', 1));
      await send(text('on'));
      await send(text(' ', 2));
      await send(text('ymous'));
      await send(text('Next', 2));
      await send({ ...envelope, type: 'response', success: true });
      expect(mockFeishuHandler.finalizeStreamingMessage.mock.calls.at(-1)[1].map((row: any) => row.content))
        .toEqual(['Earlier', 'Anonymous', ' Next']);
    });

    it('updates independent item positions during a slow patch, including the last throttled delta', async () => {
      const { send } = await connect();
      const patch = mockFeishuHandler.updateStreamingMessage;
      let release!: () => void;
      patch.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
      const first = send(text('Pro', 1));
      await vi.advanceTimersByTimeAsync(0);
      expect(liveBody()[0].content).toBe('Pro');
      const rest = [send(use('call')), send(text('Later', 2)), send(text('gress', 1)), send(result('call'))];
      await vi.advanceTimersByTimeAsync(0);
      expect(patch).toHaveBeenCalledOnce();
      release();
      await Promise.all([first, ...rest]);
      expect(patch.mock.calls[0][1][0].content).toBe('Pro');
      expect(liveBody().map((element: any) => element.content ?? element.tag))
        .toEqual(['Progress', 'collapsible_panel', 'Later']);
      const patches = patch.mock.calls.length;
      await send(text('123456789', 2));
      expect(patch).toHaveBeenCalledTimes(patches);
      await send(text('0', 2));
      expect(patch).toHaveBeenCalledTimes(patches + 1);
      expect(liveBody()[2].content).toBe('Later1234567890');
      await send(text('.', 1));
      await send({ ...envelope, type: 'response', success: true });
      expect(mockFeishuHandler.finalizeStreamingMessage.mock.calls.at(-1)[1][0].content).toBe('Progress.');
    });

    it('retains leading whitespace and formats original Markdown after a tool, without reusing sanitized output', async () => {
      const { send } = await connect();
      await send(text('  ', 1));
      await send(text('![chart]', 1));
      await send(use('image'));
      expect(liveBody()[0].content).toBe('  <raw>chart</raw>');
      await send(text('(img_fixture)', 1));
      await send(result('image'));
      expect(liveBody()[0].content).toBe('  ![chart](img_fixture)');
      await send(text('  ', 2));
      await send(text('Done', 3));
      await send({ ...envelope, type: 'response', success: true });
      const body = mockFeishuHandler.finalizeStreamingMessage.mock.calls.at(-1)[1];
      expect(body.map((element: any) => element.content ?? element.tag))
        .toEqual(['  ![chart](img_fixture)', 'collapsible_panel', 'Done']);
    });

    it('treats malformed text item IDs as anonymous and bounds editable history without dropping text', async () => {
      const { send, stream } = await connect();
      await send({ ...text(''), chunk: { invalid: true } });
      await send(text('', 1));
      expect(stream.textItems).toBeUndefined();
      for (const id of [0, -1, 0.5, '1', {}, Number.MAX_SAFE_INTEGER + 1]) await send(text('a', id));
      await send(use('call'));
      await send(text('b', 0));
      await send(text('first', 1));
      await send(text('!', 1));
      for (let id = 2; id <= 34; id++) await send(text('row', id));
      expect(stream.textItems.size).toBeLessThan(34);
      await send(text('last', 1));
      await send({ ...envelope, type: 'response', success: true });
      const body = mockFeishuHandler.finalizeStreamingMessage.mock.calls.at(-1)[1];
      expect(body.map((element: any) => element.content ?? element.tag))
        .toEqual(['aaaaaa', 'collapsible_panel', 'b', 'first!', ...Array(33).fill('row'), 'last']);
    });

    it('does not drop a legacy reply followed by a paired result and a separate plan', async () => {
      const { send } = await connect();
      await send(use('earlier'));
      await send(text('Found the issue.'));
      await send(result('earlier'));
      await send({ ...envelope, streamType: 'plan_mode', planContent: 'Verify the fix' });
      expect(liveBody()[1].content).toBe('Found the issue.');
      await send(text('Run checks'));
      await send({ ...envelope, streamType: 'plan_mode', planContent: 'Run checks' });
      expect(JSON.stringify(liveBody()).match(/Run checks/g)).toHaveLength(1);
      await send(text('Next step. '));
      await send(text('Inspect code'));
      await send({ ...envelope, streamType: 'plan_mode', planContent: 'Inspect code' });
      expect(liveBody().slice(-3)).toMatchObject([
        { tag: 'markdown', content: 'Next step. ' }, { tag: 'hr' }, { tag: 'collapsible_panel' },
      ]);
      expect(JSON.stringify(liveBody()).match(/Inspect code/g)).toHaveLength(1);
      await send(text('Second step'));
      await send({ ...envelope, streamType: 'plan_mode', planContent: 'First step\nSecond step' });
      expect(JSON.stringify(liveBody()).match(/Second step/g)).toHaveLength(1);
    });

    it('updates the original tool row while retaining surrounding assistant text', async () => {
      const { send, stream } = await connect();
      await send({ ...envelope, streamType: 'text', chunk: 'Before tool' });
      // Public commentary must already reach the card while the turn is active,
      // rather than appearing only when a tool or terminal result arrives.
      expect(mockFeishuHandler.updateStreamingMessage.mock.calls.at(-1)[1])
        .toEqual(expect.arrayContaining([expect.objectContaining({ content: 'Before tool' })]));
      await send(use('read-1'));
      const index = stream.toolCalls.get('read-1').elementIndex;
      expect(stream.elements[index].header.title.content).toContain("<font color='blue'>•</font>");
      await send({ ...envelope, streamType: 'text', chunk: 'After tool' });
      await send(result('read-1'));
      expect(liveBody()).toHaveLength(3);
      expect(liveBody()[0].content).toBe('Before tool');
      expect(liveBody()[2].content).toBe('After tool');
      expect(stream.elements[index].header.title.content).toContain("<font color='green'>•</font>");
      expect(stream.elements[index].expanded).toBe(false);
      expect(JSON.stringify(stream.elements[index])).toContain('/project/example.ts');
      expect(JSON.stringify(stream.elements[index])).toContain('Example output');
      expect(stream.elements.filter((element: any) => element.tag === 'collapsible_panel')).toHaveLength(1);
    });

    it('keeps compact public summaries and full identities in place through delayed results and argument updates', async () => {
      const { send, stream } = await connect();
      await send(use('read-full-identifier', 'Read', { file_path: '/project/config.ts' }));
      await send(use('bash-full-identifier', 'Bash', { description: 'Waiting for arguments' }));
      await send(use('bash-full-identifier', 'Bash', { description: 'Run tests', command: 'npm test' }));
      expect(stream.toolCalls.get('bash-full-identifier').summary).toBe('Run tests');
      expect(stream.elements[1].header.title.content).not.toContain('Waiting for arguments');
      await send({ ...envelope, streamType: 'text', chunk: 'While tools are running' });
      await send(result('read-full-identifier'));
      await send(result('bash-full-identifier', 'Test failed', true));
      expect(liveBody()).toHaveLength(3);
      expect(stream.elements[0].header.title.content).toBe("<font color='green'>•</font> <raw>Read</raw> · <raw>config.ts</raw>");
      expect(stream.elements[1].header.title.content).toBe("<font color='red'>•</font> <raw>Bash</raw> · <raw>Run tests</raw>");
      expect(JSON.stringify(stream.elements[0].elements)).toContain('read-full-identifier');
      expect(JSON.stringify(stream.elements[1].elements)).toContain('bash-full-identifier');
      expect(liveBody()[2].content).toBe('While tools are running');
      await send(use('bash-full-identifier', 'Bash', { command: 'npm run build' }));
      expect(stream.elements[3].header.title.content).toBe("<font color='blue'>•</font> <raw>Bash</raw>");
      expect(stream.toolCalls.get('bash-full-identifier').summary).toBeUndefined();
    });

    it('updates a native title in its fixed slot and never substitutes execution activity into tool headings', async () => {
      const { send, stream } = await connect();
      const start = use('native-call', 'Bash', { command: 'npm test' });
      await send({ ...start, toolUse: { ...start.toolUse, title: 'Preparing tests' } });
      const index = stream.toolCalls.get('native-call').elementIndex;
      await send({ ...envelope, streamType: 'activity', activity: { source: 'public_text', text: 'Execution-wide update' } });
      await send({ ...start, toolUse: { ...start.toolUse, title: 'Run unit tests' } });
      expect(stream.elements).toHaveLength(1);
      expect(stream.toolCalls.get('native-call').elementIndex).toBe(index);
      expect(stream.elements[index].header.title.content).toContain('Run unit tests');
      expect(stream.elements[index].header.title.content).not.toContain('Execution-wide update');
      await send(result('native-call', 'Failed', true));
      expect(stream.elements[index].header.title.content).toBe("<font color='red'>•</font> <raw>Bash</raw> · <raw>Run unit tests</raw>");
      await send(use('native-call', 'Bash', { command: 'npm run build' }));
      expect(stream.elements).toHaveLength(2);
      expect(stream.elements[1].header.title.content).toBe("<font color='blue'>•</font> <raw>Bash</raw>");
      expect(stream.toolCalls.get('native-call').summary).toBeUndefined();
    });

    it('enriches a pending Codex command label in place and retains it across delayed result updates', async () => {
      const { send, stream } = await connect();
      const start = use('codex-call', 'Bash', { command: 'custom-program synthetic-private-argument' });
      await send({ ...start, toolUse: { ...start.toolUse, description: 'Run shell command' } });
      const index = stream.toolCalls.get('codex-call').elementIndex;
      await send({ ...envelope, streamType: 'text', chunk: 'Between start and result' });
      await send({ ...start, toolUse: { ...start.toolUse, description: 'Read config.ts' } });
      expect(liveBody()).toHaveLength(2);
      expect(stream.toolCalls.get('codex-call').elementIndex).toBe(index);
      expect(stream.elements[index].header.title.content).toContain('Read config.ts');
      await send(result('codex-call', 'First result'));
      await send(result('codex-call', 'Updated failure', true));
      expect(liveBody()).toHaveLength(2);
      expect(stream.elements[index].header.title.content).toBe("<font color='red'>•</font> <raw>Bash</raw> · <raw>Read config.ts</raw>");
      expect(stream.elements[index].header.title.content).not.toContain('synthetic-private-argument');
      expect(liveBody()[1].content).toBe('Between start and result');
    });

    it.each([undefined, 'pending', 'completed'])('keeps one ACP result-first row after a late identity and repeated terminal title (status=%s)', async status => {
      const { send, stream } = await connect();
      const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'remote-cli-caption-pairing-')));
      let callbacks: AcpEventCallbacks = {};
      const pending: Promise<void>[] = [];
      const forwardedUses: unknown[] = [];
      const flush = async () => { await Promise.all(pending.splice(0)); };
      const transport: AcpTransport = {
        initialize: async () => ({}), newSession: async () => ({ sessionId: 'caption-session', configOptions: [] }),
        loadSession: async () => ({}), setConfigOption: async () => ({}), deleteSession: async () => {},
        sendCancel: () => {}, destroy: () => {},
        prompt: async () => {
          callbacks.onToolResult?.({ toolCallId: 'call-1', status: 'completed', rawOutput: 'First result' });
          await flush();
          callbacks.onToolCall?.({ toolCallId: 'call-1', kind: 'execute', title: 'Bash', status, rawInput: { command: 'npm test' } });
          await flush();
          callbacks.onToolResult?.({ toolCallId: 'call-1', title: 'Run checks', status: 'completed', rawOutput: 'Repeated result' });
          await flush();
          expect(stream.elements).toHaveLength(1);
          expect(forwardedUses).toHaveLength(1);
          expect(JSON.stringify(stream.elements[0])).toContain('Repeated result');
          expect(stream.elements[0].header.title.content).toBe("<font color='green'>•</font> <raw>Bash</raw>");
          callbacks.onToolCall?.({ toolCallId: 'call-1', kind: 'execute', title: 'Run unit tests', status: 'pending', rawInput: { command: 'npm test' } });
          await flush();
          callbacks.onToolCall?.({ toolCallId: 'call-1', title: 'Verify unit tests' });
          await flush();
          expect(stream.elements).toHaveLength(2);
          callbacks.onToolResult?.({ toolCallId: 'call-1', title: 'Terminal-only label', status: 'failed', rawOutput: 'Failed' });
          await flush();
          expect(stream.elements).toHaveLength(2);
          expect(stream.elements[1].header.title.content).toBe("<font color='red'>•</font> <raw>Bash</raw> · <raw>Verify unit tests</raw>");
          return { stopReason: 'end_turn' };
        },
      };
      const executor = new OpenCodeExecutor(new DirectoryGuard([directory]), { initialWorkingDirectory: directory,
        sessionBaseDir: path.join(directory, 'sessions'), clientFactory: next => { callbacks = next; return transport; } });
      try {
        const outcome = await executor.execute('inspect', {
          onToolUse: tool => { forwardedUses.push(tool); pending.push(send({ ...envelope, streamType: 'tool_use', toolUse: tool })); },
          onToolResult: tool => { pending.push(send({ ...envelope, streamType: 'tool_result', toolResult: tool })); },
        });
        // The executor converts prompt exceptions into failure results; do not
        // let an inner assertion become a silently accepted execution failure.
        expect(outcome.success).toBe(true);
        expect(stream.elements).toHaveLength(2);
      } finally {
        await executor.destroy();
        await fs.rm(directory, { recursive: true, force: true });
      }
    });

    it('keeps opaque IDs with different whitespace distinct in pairing and expanded details', async () => {
      const { send, stream } = await connect();
      const spacedId = 'call  opaque-identifier-123';
      const compactId = 'call opaque-identifier-123';
      await send(use(spacedId));
      await send(use(compactId));
      await send(result(compactId, 'Compact ID failed', true));
      await send(result(spacedId, 'Spaced ID succeeded'));
      expect([...stream.toolCalls.keys()]).toEqual([spacedId, compactId]);
      expect(stream.elements).toHaveLength(2);
      expect(stream.toolCalls.get(spacedId).elementIndex).toBe(0);
      expect(stream.toolCalls.get(compactId).elementIndex).toBe(1);
      const [spaced, compact] = stream.elements;
      expect(spaced.header.title.content).toContain("<font color='green'>•</font>");
      expect(compact.header.title.content).toContain("<font color='red'>•</font>");
      expect(spaced.elements[0].content).toContain(`**Tool ID:** <raw>${spacedId}</raw>\n`);
      expect(compact.elements[0].content).toContain(`**Tool ID:** <raw>${compactId}</raw>\n`);
      expect(JSON.stringify(spaced.elements)).toContain('Spaced ID succeeded');
      expect(JSON.stringify(spaced.elements)).not.toContain('Compact ID failed');
      expect(JSON.stringify(compact.elements)).toContain('Compact ID failed');
      expect(JSON.stringify(compact.elements)).not.toContain('Spaced ID succeeded');
    });

    it('pairs out-of-order results without moving a later worker section or a second tool', async () => {
      const { send, stream } = await connect();
      await send(use('read-1'));
      await send({ ...envelope, streamType: 'delegation_progress', delegationProgress: {
        taskId: 'worker-1', backend: 'agy', phase: 'started', startedAt: Date.now(), objective: 'Independent review',
      } });
      const worker = stream.delegationProgress.get('worker-1');
      const workerIndex = worker.elementIndex;
      await send(use('bash-1', 'Bash', { command: 'npm test' }));
      const length = stream.elements.length;
      await send(result('bash-1', 'Test failed', true));
      await send(result('read-1'));
      await send({ ...envelope, streamType: 'delegation_progress', delegationProgress: {
        taskId: 'worker-1', backend: 'agy', phase: 'succeeded', summary: 'Review completed',
      } });
      expect(stream.elements).toHaveLength(length);
      expect(worker.elementIndex).toBe(workerIndex);
      expect(JSON.stringify(stream.elements[workerIndex + 1])).toContain('Review completed');
      expect(stream.elements[stream.toolCalls.get('read-1').elementIndex].header.title.content).toContain("<font color='green'>•</font>");
      expect(stream.elements[stream.toolCalls.get('bash-1').elementIndex].header.title.content).toContain("<font color='red'>•</font>");
      expect(stream.toolCalls.size).toBe(2);
    });

    it.each([undefined, '', 'unknown', 'bad\nidentifier', 'x'.repeat(201)])('does not guess a pairing for unusable ID %s', async id => {
      const { send, stream } = await connect();
      await send(use(id));
      await send(result(id));
      expect(stream.elements).toHaveLength(2);
      expect(stream.elements[0].header.title.content).toContain("<font color='blue'>•</font>");
      expect(stream.elements[1].header.title.content).toContain("<font color='green'>•</font>");
      expect(stream.toolCalls.size).toBe(0);
    });

    it('preserves orphan results and pairs a later identity only by the exact ID', async () => {
      const { send, stream } = await connect();
      await send(result('orphan-1', 'Late result', true));
      await send(use('unrelated-1'));
      await send(use('orphan-1', 'Bash', { command: 'npm test' }));
      expect(stream.elements).toHaveLength(2);
      expect(stream.elements[0].header.title.content).toContain('Bash');
      expect(stream.elements[0].header.title.content).toContain("<font color='red'>•</font>");
      expect(JSON.stringify(stream.elements[0])).toContain('Late result');
      expect(stream.elements[1].header.title.content).toContain("<font color='blue'>•</font>");
    });

    it('keeps repeated updates in place and a new start after completion independent', async () => {
      const { send, stream } = await connect();
      await send(use('reused-1', 'Bash', { description: 'Waiting for arguments' }));
      await send(use('reused-1', 'Bash', { command: 'npm test' }));
      await send(result('reused-1', 'First result'));
      await send(result('reused-1', 'Updated result'));
      expect(stream.elements).toHaveLength(1);
      expect(JSON.stringify(stream.elements[0])).toContain('Updated result');
      expect(JSON.stringify(stream.elements[0])).not.toContain('First result');
      await send(use('reused-1', 'Bash', { command: 'npm run build' }));
      await send(result('reused-1', 'Second call'));
      expect(stream.elements).toHaveLength(2);
      expect(JSON.stringify(stream.elements[0])).toContain('npm test');
      expect(JSON.stringify(stream.elements[0])).toContain('Updated result');
      expect(JSON.stringify(stream.elements[1])).toContain('npm run build');
      expect(JSON.stringify(stream.elements[1])).toContain('Second call');
    });

    it('scopes the same tool ID to its request and retains only rendered previews', async () => {
      const { send, stream } = await connect();
      await mockFeishuHandler.setOnStartStreaming.mock.calls[0][0]('other-task', 'owner', 'other-card', 'device-1', 'thread-1');
      await send(use('shared-1', 'Bash', { command: 'x'.repeat(10_000) }));
      await send({ ...result('shared-1', 'Other request'), messageId: 'other-task' });
      expect(stream.elements[0].header.title.content).toContain("<font color='blue'>•</font>");
      expect(JSON.stringify(stream.toolCalls.get('shared-1'))).not.toContain('x'.repeat(10_000));
      expect(JSON.stringify(stream.toolCalls.get('shared-1')).length).toBeLessThan(2000);
      const other = (server as any).streamingMessages.get(executionKey('device-1', 'other-task'));
      expect(JSON.stringify(other.elements[0])).toContain('Other request');
      await send(result('shared-1', 'y'.repeat(10_000)));
      expect(JSON.stringify(stream.toolCalls.get('shared-1'))).not.toContain('y'.repeat(10_000));
    });

    it('does not manufacture a missing result or accept late results after completion', async () => {
      const { send, stream } = await connect();
      await send(use('pending-1'));
      await send({ ...envelope, type: 'response', success: true });
      const elements = mockFeishuHandler.finalizeStreamingMessage.mock.lastCall[1];
      expect(elements[0].header.title.content).toContain("<font color='blue'>•</font>");
      expect(JSON.stringify(elements)).not.toContain('**Status:** Succeeded');
      const updates = mockFeishuHandler.updateStreamingMessage.mock.calls.length;
      await send(result('pending-1', 'Late output'));
      expect(mockFeishuHandler.updateStreamingMessage).toHaveBeenCalledTimes(updates);
      expect(JSON.stringify(stream.elements)).not.toContain('Late output');
    });
  });

  describe('public activity progress', () => {
    const envelope = { type: 'stream', streamType: 'activity', messageId: 'activity-task', openId: 'owner', threadId: 'thread-1' };
    const activity = { source: 'plan', text: 'Checking deadline propagation' };
    async function connect(capabilities: Record<string, boolean> = {}) {
      mockBindingManager.getDeviceBinding.mockResolvedValue({ openId: 'owner' });
      await server.start();
      await mockFeishuHandler.setOnStartStreaming.mock.calls[0][0]('activity-task', 'owner', 'activity-card', 'device-1', 'thread-1');
      const onConnection = mockWss.on.mock.calls.find(call => call[0] === 'connection')[1];
      const ws = { on: vi.fn(), send: vi.fn(), close: vi.fn(), readyState: WebSocket.OPEN };
      onConnection(ws, { socket: { remoteAddress: '127.0.0.1' } });
      const receive = ws.on.mock.calls.find(call => call[0] === 'message')[1];
      const send = (message: any) => receive(Buffer.from(JSON.stringify(message)));
      await send({ type: 'binding_request', data: { deviceId: 'device-1', capabilities } });
      return { send, capabilities: JSON.parse(ws.send.mock.calls[0][0]).data.capabilities,
        stream: (server as any).streamingMessages.get(executionKey('device-1', 'activity-task')) };
    }

    it('negotiates main support independently and keeps activity out of transcript/final-output fallback', async () => {
      const { send, stream, capabilities } = await connect({ activityProgress: true });
      expect(capabilities).toEqual({ activityProgress: true });
      const createdAt = stream.createdAt;
      await send({ ...envelope, activity });
      expect(stream.activity).toEqual(activity);
      expect(stream.elements).toEqual([]);
      expect(stream.currentTextContent).toBe('');
      expect(stream.createdAt).toBe(createdAt);
      expect(mockFeishuHandler.updateStreamingMessage.mock.calls.at(-1)[5]).toEqual(activity);
      await send({ ...envelope, type: 'response', success: true, output: 'Nonstreamed final result' });
      expect(JSON.stringify(mockFeishuHandler.finalizeStreamingMessage.mock.calls.at(-1)[1])).toContain('Nonstreamed final result');
      expect(JSON.stringify(mockFeishuHandler.finalizeStreamingMessage.mock.calls.at(-1)[1])).not.toContain(activity.text);
      const count = mockFeishuHandler.updateStreamingMessage.mock.calls.length;
      await send({ ...envelope, activity: { ...activity, text: 'Late' } });
      expect(mockFeishuHandler.updateStreamingMessage).toHaveBeenCalledTimes(count);
    });

    it('ignores unnegotiated main and worker activity without changing legacy latestText', async () => {
      const { send, stream, capabilities } = await connect({ delegationProgress: true, delegationProgressText: true });
      expect(capabilities.activityProgress).toBeUndefined();
      await send({ ...envelope, activity });
      expect(stream.activity).toBeUndefined();
      await send({ ...envelope, streamType: 'delegation_progress', delegationProgress: {
        taskId: 'worker', backend: 'codex', phase: 'text', latestText: 'Legacy latest text', activity,
      } });
      expect(stream.delegationProgress.get('worker').activity).toBeUndefined();
      expect(stream.delegationProgress.get('worker').latestText).toBe('Legacy latest text');
    });

    it('rejects malformed, wrong-owner, wrong-thread, wrong-device, replaced-connection and finalizing events', async () => {
      const { send, stream } = await connect({ activityProgress: true, delegationProgress: true });
      for (const value of [null, [], 'text', { source: 'thinking', text: 'private' }, { source: 'tool', text: [] }, { source: 'plan', text: '\u0000' }]) {
        await send({ ...envelope, activity: value });
      }
      for (const patch of [{ openId: 'other' }, { threadId: 'other' }, { threadId: undefined }, { messageId: 'unknown' }]) {
        await send({ ...envelope, ...patch, activity });
        await send({ ...envelope, ...patch, streamType: 'delegation_progress', delegationProgress: { taskId: 'worker', backend: 'codex', phase: 'text', activity } });
      }
      stream.deviceId = 'other-device';
      await send({ ...envelope, activity });
      stream.deviceId = 'device-1';
      mockConnectionHub.isCurrentConnection.mockReturnValueOnce(false);
      await send({ ...envelope, activity });
      stream.finalizing = true;
      await send({ ...envelope, activity });
      expect(stream.activity).toBeUndefined();
      expect(stream.delegationProgress.size).toBe(0);
      expect(mockFeishuHandler.updateStreamingMessage).not.toHaveBeenCalled();
    });

    it('coalesces pending activity/text patches and waits before finalization without allowing late updates', async () => {
      const { send, stream } = await connect({ activityProgress: true });
      let release!: () => void;
      mockFeishuHandler.updateStreamingMessage.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
      const first = send({ ...envelope, activity });
      await Promise.resolve();
      await send({ ...envelope, activity: { source: 'tool', text: 'Verifying the result' } });
      await send({ ...envelope, streamType: 'text', chunk: 'Public response' });
      expect(stream.updatePending).toBe(true);
      const final = send({ ...envelope, type: 'response', success: false, error: 'Task failed' });
      await vi.waitFor(() => expect(stream.finalizing).toBe(true));
      await send({ ...envelope, activity: { ...activity, text: 'Too late' } });
      expect(mockFeishuHandler.finalizeStreamingMessage).not.toHaveBeenCalled();
      release();
      await Promise.all([first, final]);
      expect(mockFeishuHandler.finalizeStreamingMessage.mock.calls.at(-1)[10]).toBe(false);
      expect(JSON.stringify(mockFeishuHandler.finalizeStreamingMessage.mock.calls.at(-1)[1])).toContain('Public response');
      expect(stream.activity.text).toBe('Verifying the result');
    });

    it('accepts activity-only Worker text updates, preserves lifecycle activity, and protects input/results', async () => {
      const { send, stream } = await connect({ activityProgress: true, delegationProgress: true });
      const progress = (phase: string, fields: any = {}) => send({ ...envelope, streamType: 'delegation_progress',
        delegationProgress: { taskId: 'worker', backend: 'codex', phase, ...fields } });
      await progress('started', { activity });
      const worker = stream.delegationProgress.get('worker');
      const index = worker.elementIndex;
      const length = stream.elements.length;
      await progress('tool_use', { toolUse: { id: 'read', name: 'Read' }, activity: { source: 'tool', text: 'Reading the handler' } });
      const toolTime = worker.lastToolActivityAt;
      const streamTime = stream.createdAt;
      await vi.advanceTimersByTimeAsync(100);
      await progress('text', { activity: { source: 'public_text', text: 'Comparing paths' }, latestText: 'Not negotiated' });
      expect(worker.phase).toBe('tool_use');
      expect(worker.activity.text).toBe('Comparing paths');
      expect(worker.latestText).toBeUndefined();
      expect(worker.lastToolActivityAt).toBe(toolTime);
      expect(stream.createdAt).toBe(streamTime);
      await progress('waiting_input', { summary: 'Choose a path' });
      await progress('text', { activity });
      expect(worker.phase).toBe('waiting_input');
      expect(worker.inputRequest).toBe('Choose a path');
      await progress('text', { activity, waitingForInput: 'false' });
      await progress('text', { activity, waitingForInput: true });
      expect(worker.phase).toBe('waiting_input');
      await progress('text', { activity: { source: 'public_text', text: 'Resumed after your choice' }, waitingForInput: false });
      expect(worker.phase).toBe('text');
      expect(worker.inputRequest).toBeUndefined();
      expect(worker.activity.text).toBe('Resumed after your choice');
      await progress('succeeded', { summary: 'Final worker result' });
      const snapshot = JSON.stringify(stream.elements);
      await progress('text', { activity });
      expect(JSON.stringify(stream.elements)).toBe(snapshot);
      expect(snapshot).toContain('Final worker result');
      expect(snapshot).not.toContain('Comparing paths');
      expect(snapshot).not.toContain('Resumed after your choice');
      expect(worker.elementIndex).toBe(index);
      expect(stream.elements).toHaveLength(length);
    });

    it('preserves legacy post-input text progress without requiring a new input-state field', async () => {
      const { send, stream } = await connect({ delegationProgress: true, delegationProgressText: true });
      const progress = (phase: string, extra: any = {}) => send({ ...envelope, streamType: 'delegation_progress',
        delegationProgress: { taskId: 'legacy-worker', backend: 'codex', phase, ...extra } });
      await progress('waiting_input', { summary: 'Choose a path' });
      await progress('text', { latestText: 'Legacy worker resumed' });
      const worker = stream.delegationProgress.get('legacy-worker');
      expect(worker.phase).toBe('text');
      expect(worker.inputRequest).toBeUndefined();
      expect(worker.latestText).toBe('Legacy worker resumed');
    });

    it('does not accept Worker activity with main support alone', async () => {
      const { send, stream } = await connect({ activityProgress: true });
      await send({ ...envelope, streamType: 'delegation_progress', delegationProgress: { taskId: 'worker', backend: 'codex', phase: 'text', activity } });
      expect(stream.delegationProgress.size).toBe(0);
    });
  });

  describe.each([false, true])('ordinary task recovery with schedule capability %s', scheduleCapability => {
    const resume = {
      type: 'task_resume', messageId: 'recovered-1', openId: 'user-1', threadId: 'thread-1',
      taskResume: { recoveryId: 'recovery-1', threadName: 'thread-2', backend: 'claude',
        cwd: '/workspace/project', preview: 'Review this change', state: 'running' },
    };
    async function connect() {
      await server.start();
      const onConnection = mockWss.on.mock.calls.find(call => call[0] === 'connection')[1];
      const ws = { on: vi.fn(), send: vi.fn(), close: vi.fn(), readyState: WebSocket.OPEN };
      onConnection(ws, { socket: { remoteAddress: '1' } });
      const onMessage = ws.on.mock.calls.find(call => call[0] === 'message')[1];
      const send = (message: any) => onMessage(Buffer.from(JSON.stringify(message)));
      const capabilities = { taskRecovery: true, ...(scheduleCapability ? { queueStarted: true, scheduleResultsV1: true } : {}) };
      await send({ type: 'binding_request', data: { deviceId: 'device-1', capabilities } });
      expect(JSON.parse(ws.send.mock.calls[0][0]).data.capabilities).toEqual({ taskRecovery: true,
        ...(scheduleCapability ? { scheduleResultsV1: true } : {}) });
      const close = ws.on.mock.calls.find(call => call[0] === 'close')[1];
      const replies = () => ws.send.mock.calls.map(([message]) => JSON.parse(message));
      return { send, close, replies };
    }

    it('coalesces recovered tool progress without delaying input or acknowledging an unfinished card', async () => {
      const { send, replies } = await connect();
      await send(resume);
      const common = { messageId: resume.messageId, openId: resume.openId, threadId: resume.threadId };
      const patch = mockFeishuHandler.updateStreamingMessage;
      let release!: () => void;
      patch.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
      const pending = [];
      for (let i = 0; i < 12; i++) {
        const id = `read-${i}`;
        vi.mocked(createToolResultElement).mockReturnValueOnce([{ tag: 'markdown', content: `Result ${i}` }]);
        pending.push(send({ ...common, type: 'stream', streamType: 'tool_use', toolUse: { id, name: 'Read', input: {} } }));
        pending.push(send({ ...common, type: 'stream', streamType: 'tool_result', toolResult: { tool_use_id: id, content: 'Read' } }));
      }
      pending.push(send({ ...common, type: 'stream', chunk: 'Finished reading' }));
      pending.push(send({ ...common, type: 'response', success: true }));
      await vi.advanceTimersByTimeAsync(0);
      const stream = (server as any).streamingMessages.get(executionKey('device-1', resume.messageId));
      expect(stream.receivedFrames).toBe(25);
      expect(patch).toHaveBeenCalledTimes(1);
      expect(mockFeishuHandler.finalizeStreamingMessage).not.toHaveBeenCalled();
      expect(replies().some(message => message.type === 'task_result_ack')).toBe(false);
      release();
      await Promise.all(pending);
      expect(patch).toHaveBeenCalledTimes(1);
      expect(mockFeishuHandler.finalizeStreamingMessage).toHaveBeenCalledTimes(1);
      const final = mockFeishuHandler.finalizeStreamingMessage.mock.calls[0][1];
      const tools = final.filter((element: any) => element.tag === 'collapsible_panel');
      expect(tools).toHaveLength(12);
      tools.forEach((tool: any, i: number) => {
        expect(tool.elements[0].content).toContain(`<raw>read-${i}</raw>`);
        expect(tool.elements[0].content).toContain('Succeeded');
        expect(tool.elements[0].content).toContain(`Result ${i}`);
      });
      expect(final.at(-1).content).toBe('<raw>Finished reading</raw>');
      expect(replies().filter(message => message.type === 'task_result_ack')).toHaveLength(1);
    });

    it('identifies a stalled card before the receipt deadline and samples stream counts', async () => {
      const { send, replies } = await connect();
      await mockFeishuHandler.setOnStartStreaming.mock.calls[0][0](resume.messageId, 'user-1', 'old-card', 'device-1', 'thread-1');
      for (const chunk of ['first', 'second']) {
        await send({ type: 'stream', messageId: resume.messageId, openId: 'user-1', chunk });
      }
      let release!: () => void;
      mockFeishuHandler.finalizeStreamingMessage.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(true); }));
      const result = send({ type: 'response', messageId: resume.messageId, openId: 'user-1', success: true });
      await vi.advanceTimersByTimeAsync(5100);
      const events = () => vi.mocked(console.info).mock.calls.map(call => call[1] as any).filter(Boolean);
      expect(events().filter(e => e.event === 'stream_progress')).toHaveLength(1);
      expect(events()).toContainEqual(expect.objectContaining({ event: 'task_finalization_started', frames: 2 }));
      expect(events()).toContainEqual(expect.objectContaining({ event: 'task_finalization_waiting', stage: 'card' }));
      expect(replies().some(message => message.type === 'task_result_ack')).toBe(false);
      release();
      await result;
      expect(replies().some(message => message.type === 'task_result_ack')).toBe(true);
    });

    it('records failed finalization withholding ACK, connected recovery replacement, and local ACK acceptance', async () => {
      const { send, close, replies } = await connect();
      await mockFeishuHandler.setOnStartStreaming.mock.calls[0][0](resume.messageId, 'user-1', 'old-card', 'device-1', 'thread-1');
      mockFeishuHandler.finalizeStreamingMessage.mockResolvedValueOnce(false);
      await send({ type: 'response', messageId: resume.messageId, openId: 'user-1', success: true });
      const events = () => vi.mocked(console.info).mock.calls.map(call => call[1] as any);
      expect(replies().some(message => message.type === 'task_result_ack')).toBe(false);
      expect(events()).toContainEqual(expect.objectContaining({ event: 'task_finalization_failed',
        stage: 'card', elapsedMs: expect.any(Number), task: expect.stringMatching(/^[a-f0-9]{24}$/) }));
      expect(events().some(e => e.event === 'result_ack_send')).toBe(false);
      await send({ ...resume, taskResume: { ...resume.taskResume, state: 'completed' } });
      expect(events()).toContainEqual(expect.objectContaining({ event: 'resume_card_created', reason: 'previous_card_finalizing' }));
      expect(mockFeishuHandler.updateExecutionStatus).toHaveBeenCalledWith('old-card', 'interrupted', expect.any(Function));
      expect(events()).toContainEqual(expect.objectContaining({ event: 'task_resume_received', state: 'completed' }));
      expect(mockFeishuHandler.sendStreamingStart.mock.calls.at(-1)[4]).toBe(resume.messageId);
      expect(events()).toContainEqual(expect.objectContaining({ event: 'resume_ack_send', success: true, acceptedLocally: true }));
      expect(events().some(e => e.event === 'socket_close')).toBe(false);
      await send({ type: 'response', messageId: resume.messageId, openId: 'user-1', success: true });
      expect(events()).toContainEqual(expect.objectContaining({ event: 'result_ack_send', acceptedLocally: true, duplicate: true }));
      close(1001, Buffer.from('private-close-sentinel'));
      expect(events()).toContainEqual(expect.objectContaining({ event: 'socket_close', connectionEpoch: 1, code: 1001, reasonBytes: 22 }));
      expect(JSON.stringify(events())).not.toMatch(/private-close-sentinel|recovered-1|old-card|user-1|device-1/);
    });

    it('creates one recovery card, preserves reply routing, and renders only later output', async () => {
      const { send, replies } = await connect();
      await send({ type: 'stream', messageId: resume.messageId, openId: 'user-1', chunk: 'lost text' });
      await send(resume);
      await send(resume);
      expect(mockFeishuHandler.sendStreamingStart).toHaveBeenCalledOnce();
      expect(mockFeishuHandler.sendStreamingStart.mock.calls[0][1]).toContain('was not retained');
      expect(replies().at(-1)).toMatchObject({ type: 'task_resume_ack', success: true, recoveryId: 'recovery-1' });
      const resolveThread = mockFeishuHandler.setOnResolveThread.mock.calls[0][0];
      expect(await resolveThread('execution-card', 'user-1')).toMatchObject({ threadId: 'thread-1', deviceId: 'device-1' });
      await send({ type: 'stream', messageId: resume.messageId, openId: 'user-1', chunk: 'tail\n```\n</raw>' });
      const result = { type: 'response', messageId: resume.messageId, openId: 'user-1', success: true };
      await send(result);
      expect(mockFeishuHandler.finalizeStreamingMessage).toHaveBeenCalledOnce();
      const elements = mockFeishuHandler.finalizeStreamingMessage.mock.calls[0][1];
      expect(elements.at(-1).content).toBe('<raw>tail\n```\n&lt;/raw&gt;</raw>');
      expect(JSON.stringify(elements)).not.toContain('lost text');
      expect(replies().at(-1).type).toBe('task_result_ack');
      // Lost result acknowledgements must not create another terminal card.
      await send(result);
      await send({ ...resume, taskResume: { ...resume.taskResume, state: 'completed' } });
      expect(mockFeishuHandler.finalizeStreamingMessage).toHaveBeenCalledOnce();
      expect(mockFeishuHandler.sendStreamingStart).toHaveBeenCalledOnce();
    });

    it('waits for card creation, deduplicates retries, and can finish during recovery', async () => {
      const { send, replies } = await connect();
      let ready!: (card: string) => void;
      mockFeishuHandler.sendStreamingStart.mockReturnValueOnce(new Promise(resolve => { ready = resolve; }));
      const first = send(resume);
      const retry = send({ ...resume, taskResume: { ...resume.taskResume, state: 'completed' } });
      expect(replies().filter(message => message.type === 'task_resume_ack')).toHaveLength(0);
      ready('recovery-card');
      await Promise.all([first, retry]);
      expect(mockFeishuHandler.sendStreamingStart).toHaveBeenCalledOnce();
      expect(mockFeishuHandler.finalizeStreamingMessage).toHaveBeenCalledOnce();
      expect(replies().filter(message => message.type === 'task_resume_ack')).toHaveLength(2);
    });

    it.each([true, 'true', undefined])('classifies cancellation on a recovered failure only for literal true (%j)', async marker => {
      const { send, replies } = await connect();
      await send({ ...resume, taskResume: { ...resume.taskResume, state: 'failed', error: 'Request cancelled', requestCancelled: marker } });
      expect(mockFeishuHandler.sendStreamingStart.mock.calls[0][7]).toBe(marker === true ? 'stopped' : 'failed');
      const args = mockFeishuHandler.finalizeStreamingMessage.mock.calls[0];
      expect(args[10]).toBe(false);
      expect(args[11].requestCancelled).toBe(marker === true ? true : undefined);
      expect(args[1].at(-1).content.includes('❌')).toBe(marker !== true);
      expect(replies().at(-1)).toMatchObject({ type: 'task_resume_ack', success: true });
    });

    it.each([true, false])('guards an expired execution by its original device binding (revoked=%s)', async revoked => {
      const { send } = await connect();
      await send(resume);
      if (revoked) mockBindingManager.getDeviceBinding.mockResolvedValue({ openId: 'other' });
      const stream = [...(server as any).streamingMessages.values()][0];
      stream.createdAt = Date.now() - 40 * 60 * 1000;
      await (server as any).cleanupStaleStreamingSessions();
      expect(mockFeishuHandler.updateExecutionStatus).toHaveBeenCalledWith('execution-card', 'interrupted', expect.any(Function));
      expect(await mockFeishuHandler.updateExecutionStatus.mock.calls[0][2]()).toBe(!revoked);
    });

    it.each(['completed', 'failed'])('reports a task that %s offline', async state => {
      const { send, replies } = await connect();
      await send({ ...resume, taskResume: { ...resume.taskResume, state, error: state === 'failed' ? 'Backend failed' : undefined } });
      expect(mockFeishuHandler.sendStreamingStart.mock.calls[0][1]).toContain('Task status recovered');
      const elements = mockFeishuHandler.finalizeStreamingMessage.mock.calls[0][1];
      if (state === 'failed') expect(elements.at(-1).content).toContain('Backend failed');
      expect(replies().at(-1)).toMatchObject({ type: 'task_resume_ack', success: true });
    });

    it.each([true, false])('passes optional terminal execution metadata to the recovered card (offline=%s)', async offline => {
      const { send } = await connect();
      const metadata = { backend: 'claude', model: 'provider/model-a', modelSource: 'reported', reasoningEffort: 'high', effortSource: 'configured' };
      if (offline) {
        await send({ ...resume, taskResume: { ...resume.taskResume, state: 'completed', executionMetadata: metadata } });
      } else {
        await send(resume);
        await send({ type: 'response', messageId: resume.messageId, openId: 'user-1', success: true, executionMetadata: metadata });
      }
      expect(mockFeishuHandler.finalizeStreamingMessage.mock.calls.at(-1)[9]).toEqual(metadata);
    });

    it('ignores malformed optional execution metadata without losing a legacy result', async () => {
      const { send } = await connect();
      await send(resume);
      await send({ type: 'response', messageId: resume.messageId, openId: 'user-1', success: true, executionMetadata: 'invalid' });
      expect(mockFeishuHandler.finalizeStreamingMessage.mock.calls.at(-1)[9]).toBeUndefined();
    });

    it('retries a failed card API call without accepting early output', async () => {
      const { send, replies } = await connect();
      mockFeishuHandler.sendStreamingStart.mockRejectedValueOnce(new Error('API unavailable'));
      await send(resume);
      expect(replies().at(-1).success).toBe(false);
      await send(resume);
      expect(replies().at(-1).success).toBe(true);
      expect(mockFeishuHandler.sendStreamingStart).toHaveBeenCalledTimes(2);
    });

    it('does not mistake a queue confirmation for task completion', async () => {
      const { send, replies } = await connect();
      await send({ type: 'response', messageId: resume.messageId, openId: 'user-1', success: false,
        queueConfirmation: { token: 'confirm-queue', threadId: 'thread-1' } });
      expect(replies().some(message => message.type === 'task_result_ack')).toBe(false);
      await send(resume);
      expect(mockFeishuHandler.sendStreamingStart).toHaveBeenCalledOnce();
      await send({ type: 'response', messageId: resume.messageId, openId: 'user-1', success: true });
      expect(mockFeishuHandler.finalizeStreamingMessage).toHaveBeenCalledOnce();
    });

    it('retains a terminal card for retry when Feishu rejects finalization', async () => {
      const { send, replies } = await connect();
      const failed = { ...resume, taskResume: { ...resume.taskResume, state: 'failed', error: 'Backend failed' } };
      mockFeishuHandler.finalizeStreamingMessage.mockResolvedValueOnce(false);
      await send(failed);
      expect(replies().at(-1).success).toBe(false);
      await send(failed);
      expect(replies().at(-1).success).toBe(true);
      expect(mockFeishuHandler.sendStreamingStart).toHaveBeenCalledOnce();
      const elements = mockFeishuHandler.finalizeStreamingMessage.mock.calls[1][1];
      expect(elements.filter(element => element.content.includes('Backend failed'))).toHaveLength(1);
    });

    it('does not resurrect a card if its connection is replaced during creation', async () => {
      const { send, close, replies } = await connect();
      let ready!: (card: string) => void;
      mockFeishuHandler.sendStreamingStart.mockReturnValueOnce(new Promise(resolve => { ready = resolve; }));
      const pending = send(resume);
      mockConnectionHub.isCurrentConnection.mockReturnValue(false);
      mockConnectionHub.unregisterConnection.mockReturnValue(false);
      close();
      ready('obsolete-card');
      await pending;
      expect(replies().filter(message => message.type === 'task_resume_ack')).toHaveLength(0);
      expect(await mockFeishuHandler.setOnResolveThread.mock.calls[0][0]('obsolete-card', 'user-1')).toBeUndefined();
    });

    it('keeps the current recovery card when an obsolete socket closes', async () => {
      const { send, close } = await connect();
      await send(resume);
      mockConnectionHub.unregisterConnection.mockReturnValue(false);
      close();

      const onConnection = mockWss.on.mock.calls.find(call => call[0] === 'connection')[1];
      const replacement = { on: vi.fn(), send: vi.fn(), close: vi.fn(), readyState: WebSocket.OPEN };
      onConnection(replacement, { socket: { remoteAddress: '2' } });
      const receive = replacement.on.mock.calls.find(call => call[0] === 'message')[1];
      await receive(Buffer.from(JSON.stringify({
        type: MessageType.BINDING_REQUEST, data: { deviceId: 'device-1', capabilities: { taskRecovery: true } },
      })));
      await receive(Buffer.from(JSON.stringify({ type: 'response', messageId: resume.messageId, openId: 'user-1', success: true })));
      expect(mockFeishuHandler.finalizeStreamingMessage).toHaveBeenCalledOnce();
    });

    it('adopts a surviving old card even if its thread had not yet been resolved', async () => {
      const { send, replies } = await connect();
      await mockFeishuHandler.setOnStartStreaming.mock.calls[0][0](resume.messageId, 'user-1', 'old-card', 'device-1');
      await send(resume);
      expect(replies().at(-1).success).toBe(true);
      expect(await mockFeishuHandler.setOnResolveThread.mock.calls[0][0]('old-card', 'user-1'))
        .toMatchObject({ threadId: 'thread-1', deviceId: 'device-1' });
      // No replacement card: the surviving card is adopted and later finalized.
      expect(mockFeishuHandler.sendStreamingStart).not.toHaveBeenCalled();
      await send({ type: 'response', messageId: resume.messageId, openId: 'user-1', success: true });
      expect(mockFeishuHandler.finalizeStreamingMessage.mock.calls[0][0]).toBe('old-card');
    });

    it('creates a recovery card when the surviving session has no card and retries failed delivery', async () => {
      const { send, replies } = await connect();
      await mockFeishuHandler.setOnStartStreaming.mock.calls[0][0](resume.messageId, 'user-1', null, 'device-1');
      const completed = { ...resume, taskResume: { ...resume.taskResume, state: 'completed' } };
      mockFeishuHandler.sendStreamingStart.mockResolvedValueOnce(null);
      await send(completed);
      expect(replies().at(-1).success).toBe(false);
      expect(mockFeishuHandler.finalizeStreamingMessage).not.toHaveBeenCalled();
      mockFeishuHandler.finalizeStreamingMessage.mockResolvedValueOnce(false);
      await send(completed);
      expect(replies().at(-1).success).toBe(false);
      await send(completed);
      expect(replies().at(-1).success).toBe(true);
      expect(mockFeishuHandler.sendStreamingStart).toHaveBeenCalledTimes(2);
      expect(mockFeishuHandler.finalizeStreamingMessage).toHaveBeenCalledTimes(2);
      expect(mockFeishuHandler.finalizeStreamingMessage.mock.calls[1][0]).toBe('execution-card');
    });

    it('creates a fresh recovery card when the surviving card is already finalizing', async () => {
      const { send, replies } = await connect();
      await mockFeishuHandler.setOnStartStreaming.mock.calls[0][0](resume.messageId, 'user-1', 'old-card', 'device-1');
      let finish!: (success: boolean) => void;
      mockFeishuHandler.finalizeStreamingMessage.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
      const stoppingCard = (server as any).finalizeStreamingMessage('device-1', resume.messageId, false, undefined, 'Connection lost');
      await Promise.resolve();
      await send(resume);
      expect(replies().at(-1).success).toBe(true);
      expect(mockFeishuHandler.sendStreamingStart).toHaveBeenCalledOnce();
      finish(true);
      await stoppingCard;
      await send({ type: 'response', messageId: resume.messageId, openId: 'user-1', success: true });
      expect(mockFeishuHandler.finalizeStreamingMessage.mock.calls.at(-1)[0]).toBe('execution-card');
    });

    it.each([undefined, 1])('isolates interrupted Markdown from the recovery notice and resumed text (item %s)', async textItemId => {
      const { send } = await connect();
      await mockFeishuHandler.setOnStartStreaming.mock.calls[0][0](resume.messageId, 'user-1', 'old-card', 'device-1', 'thread-1');
      const frame = { type: 'stream', messageId: resume.messageId, openId: 'user-1', textItemId };
      await send({ ...frame, chunk: '```ts\nconst before = 1' });
      await send({ ...frame, chunk: ';' });
      await send(resume);
      await send(resume);
      await send({ ...frame, chunk: 'tail\n```\n</raw>' });
      await send({ type: 'stream', messageId: resume.messageId, openId: 'user-1', streamType: 'tool_use',
        toolUse: { id: 'boundary', name: 'Read', input: { file_path: '/workspace/file' } } });
      await send({ ...frame, chunk: '**New segment**' });
      await send({ type: 'response', messageId: resume.messageId, openId: 'user-1', success: true });
      const elements = mockFeishuHandler.finalizeStreamingMessage.mock.calls[0][1];
      expect(elements[0].content).toBe('```ts\nconst before = 1;');
      expect(elements[1].content).toContain('Connection restored');
      expect(elements.filter(element => element.content?.includes('Connection restored'))).toHaveLength(1);
      expect(elements[2].content).toBe('<raw>tail\n```\n&lt;/raw&gt;</raw>');
      expect(elements.at(-1).content).toBe('**New segment**');
    });

    it('adopts a surviving streaming card and continues it with a gap separator', async () => {
      const { send, replies } = await connect();
      await mockFeishuHandler.setOnStartStreaming.mock.calls[0][0](resume.messageId, 'user-1', 'old-card', 'device-1', 'thread-1');
      await send({ type: 'stream', messageId: resume.messageId, openId: 'user-1', chunk: 'kept output' });
      await send(resume);
      expect(mockFeishuHandler.sendStreamingStart).not.toHaveBeenCalled();
      expect(replies().at(-1)).toMatchObject({ type: 'task_resume_ack', success: true, recoveryId: 'recovery-1' });
      const patched = mockFeishuHandler.updateStreamingMessage.mock.calls.at(-1)[1];
      expect(JSON.stringify(patched)).toContain('kept output');
      expect(JSON.stringify(patched)).toContain('Connection restored');
      // Output after recovery continues in the same adopted card.
      await send({ type: 'stream', messageId: resume.messageId, openId: 'user-1', chunk: 'tail' });
      await send({ type: 'response', messageId: resume.messageId, openId: 'user-1', success: true });
      expect(mockFeishuHandler.finalizeStreamingMessage.mock.calls[0][0]).toBe('old-card');
      const elements = mockFeishuHandler.finalizeStreamingMessage.mock.calls[0][1];
      expect(JSON.stringify(elements)).toContain('kept output');
      expect(JSON.stringify(elements)).toContain('tail');
    });

    it.each(['rejected request', 'failed update'])('retries a %s when adopting a card without acknowledging success early', async failure => {
      const { send, replies } = await connect();
      await mockFeishuHandler.setOnStartStreaming.mock.calls[0][0](resume.messageId, 'user-1', 'old-card', 'device-1', 'thread-1');
      await send({ type: 'stream', messageId: resume.messageId, openId: 'user-1', chunk: 'kept output' });
      mockFeishuHandler.updateStreamingMessage.mockClear();
      if (failure === 'rejected request') {
        mockFeishuHandler.updateStreamingMessage.mockRejectedValueOnce(new Error('Card API rejected the update'));
      } else {
        mockFeishuHandler.updateStreamingMessage.mockResolvedValueOnce(false);
      }

      await send(resume);
      expect(replies().at(-1)).toMatchObject({ type: 'task_resume_ack', success: false });
      await send(resume);
      expect(replies().at(-1)).toMatchObject({ type: 'task_resume_ack', success: true });
      expect(mockFeishuHandler.updateStreamingMessage).toHaveBeenCalledTimes(2);
      expect(mockFeishuHandler.sendStreamingStart).not.toHaveBeenCalled();
      const [cardId, elements] = mockFeishuHandler.updateStreamingMessage.mock.calls[1];
      expect(cardId).toBe('old-card');
      expect(JSON.stringify(elements)).toContain('kept output');
      expect(elements.filter(element => element.content?.includes('Connection restored'))).toHaveLength(1);
      await send(resume);
      expect(mockFeishuHandler.updateStreamingMessage).toHaveBeenCalledTimes(2);
      await send({ type: 'response', messageId: resume.messageId, openId: 'user-1', success: true });
      expect(mockFeishuHandler.finalizeStreamingMessage.mock.calls[0][0]).toBe('old-card');
    });

    it('finalizes in-flight streaming cards on graceful stop', async () => {
      const { send } = await connect();
      await send(resume);
      await send({ type: 'stream', messageId: resume.messageId, openId: 'user-1', chunk: 'partial' });
      mockFeishuHandler.finalizeStreamingMessage.mockClear();
      await server.stop();
      expect(mockFeishuHandler.finalizeStreamingMessage).toHaveBeenCalledOnce();
      const [cardId, elements] = mockFeishuHandler.finalizeStreamingMessage.mock.calls[0];
      expect(cardId).toBe('execution-card');
      expect(JSON.stringify(elements)).toContain('partial');
      expect(JSON.stringify(elements)).toContain('restarting');
    });

    it('keeps long resumed fragments independently renderable after card splitting', async () => {
      const { send } = await connect();
      await send(resume);
      await send({ type: 'stream', messageId: resume.messageId, openId: 'user-1', chunk: '<&'.repeat(2500) });
      await send({ type: 'stream', messageId: resume.messageId, openId: 'user-1', streamType: 'tool_use',
        toolUse: { id: 'tool-1', name: 'Read', input: { file_path: '/workspace/file' } } });
      await send({ type: 'stream', messageId: resume.messageId, openId: 'user-1', chunk: '**Next complete segment**' });
      await send({ type: 'response', messageId: resume.messageId, openId: 'user-1', success: true });
      const elements = mockFeishuHandler.finalizeStreamingMessage.mock.calls[0][1];
      expect(elements.slice(1, -2)).toHaveLength(5);
      for (const element of elements.slice(1, -2)) {
        expect(element.content).toMatch(/^<raw>(&lt;&amp;)+<\/raw>$/);
        expect(element.content.length).toBeLessThan(6000);
      }
      expect(elements.at(-2).tag).toBe('collapsible_panel');
      expect(elements.at(-1).content).toBe('**Next complete segment**');
    });
  });

  describe('early streaming headers', () => {
    const context = {
      type: 'stream_context', messageId: 'early-1', openId: 'user-1',
      threadId: 'thread-1', threadName: 'thread-9', cwd: '/workspace/project',
    };

    async function connect(capabilities = { streamingContext: true }) {
      await server.start();
      const onConnection = mockWss.on.mock.calls.find(call => call[0] === 'connection')[1];
      const ws = { on: vi.fn(), send: vi.fn(), close: vi.fn(), readyState: WebSocket.OPEN };
      onConnection(ws, { socket: { remoteAddress: '1' } });
      const onMessage = ws.on.mock.calls.find(call => call[0] === 'message')[1];
      const send = (message: any) => onMessage(Buffer.from(JSON.stringify(message)));
      await send({ type: 'binding_request', data: { deviceId: 'device-1', capabilities } });
      const start = mockFeishuHandler.setOnStartStreaming.mock.calls[0][0];
      await start('early-1', 'user-1', 'early-card', 'device-1');
      return { send, start, ws };
    }

    it('resolves the header before text arrives and preserves it on text and tool updates', async () => {
      const { send, ws } = await connect();
      expect(JSON.parse(ws.send.mock.calls[0][0]).data.capabilities).toEqual({ streamingContext: true });
      await send(context);
      expect(mockFeishuHandler.updateStreamingMessage).toHaveBeenLastCalledWith(
        'early-card', expect.any(Array), 'user-1', 'thread-9', '/workspace/project', undefined, expect.any(Function),
      );
      expect(await mockFeishuHandler.setOnResolveThread.mock.calls[0][0]('early-card', 'user-1')).toMatchObject({ threadId: 'thread-1' });
      await send(context);
      expect(mockFeishuHandler.updateStreamingMessage).toHaveBeenCalledTimes(1);
      // A header-only patch must not throttle the first short text token.
      await send({ type: 'stream', messageId: 'early-1', openId: 'user-1', chunk: 'Hi' });
      expect(mockFeishuHandler.updateStreamingMessage).toHaveBeenCalledTimes(2);
      await send({ type: 'stream', messageId: 'early-1', openId: 'user-1', streamType: 'tool_use', toolUse: { name: 'Read', id: 'read-1', input: {} } });
      for (const args of mockFeishuHandler.updateStreamingMessage.mock.calls) {
        expect(args.slice(3)).toEqual(['thread-9', '/workspace/project', undefined, expect.any(Function)]);
      }
      await send({ type: 'response', messageId: 'early-1', openId: 'user-1', threadId: 'thread-1', success: true });
      expect(mockFeishuHandler.finalizeStreamingMessage.mock.calls.at(-1).slice(4, 6)).toEqual(['/workspace/project', 'thread-9']);
      expect(JSON.stringify(mockFeishuHandler.finalizeStreamingMessage.mock.calls)).not.toContain('Processing...');
    });

    it('rejects unnegotiated metadata from old peers', async () => {
      const { send, ws } = await connect({ streamingContext: false });
      expect(JSON.parse(ws.send.mock.calls[0][0]).data.capabilities).toBeUndefined();
      await send(context);
      expect(mockFeishuHandler.updateStreamingMessage).not.toHaveBeenCalled();
    });

    it('keeps thread metadata isolated and rejects malformed or mismatched context', async () => {
      const { send, start } = await connect();
      await start('other-1', 'user-1', 'other-card', 'device-1', 'thread-2', false, undefined, 'thread-2');
      await start('foreign-1', 'user-1', 'foreign-card', 'device-2');
      for (const invalid of [
        { ...context, openId: 'other-user' }, { ...context, messageId: 'foreign-1' },
        { ...context, messageId: 'other-1' }, { ...context, messageId: 'unknown' },
        { ...context, threadName: 'x'.repeat(101) }, { ...context, threadName: ' ' },
        { ...context, cwd: 'x'.repeat(4097) }, { ...context, cwd: null },
      ]) await send(invalid);
      expect(mockFeishuHandler.updateStreamingMessage).not.toHaveBeenCalled();
      await send(context);
      await send({ type: 'stream', messageId: 'other-1', openId: 'user-1', chunk: 'Other reply' });
      expect(mockFeishuHandler.updateStreamingMessage).toHaveBeenLastCalledWith(
        'other-card', expect.any(Array), 'user-1', 'thread-2', undefined, undefined, expect.any(Function),
      );
    });

    it('waits for an in-flight header patch before finalization and ignores late metadata', async () => {
      const { send } = await connect();
      let release!: (value: boolean) => void;
      let entered!: () => void;
      const started = new Promise<void>(resolve => { entered = resolve; });
      mockFeishuHandler.updateStreamingMessage.mockImplementationOnce(() => {
        entered();
        return new Promise(resolve => { release = resolve; });
      });
      const patch = send(context);
      await started;
      const finish = send({ type: 'response', messageId: 'early-1', openId: 'user-1', threadId: 'thread-1', success: true, output: 'Done' });
      await Promise.resolve();
      expect(mockFeishuHandler.finalizeStreamingMessage).not.toHaveBeenCalled();
      await send({ ...context, threadName: 'Too late' });
      release(true);
      await Promise.all([patch, finish]);
      expect(mockFeishuHandler.finalizeStreamingMessage.mock.calls.at(-1)[5]).toBe('thread-9');
      await send(context);
      expect(mockFeishuHandler.updateStreamingMessage).toHaveBeenCalledTimes(1);
    });

    it('ignores caller context and fills a new thread origin only from its confirmed creation result', async () => {
      const { send, start } = await connect();
      await start('early-1', 'user-1', 'early-card', 'device-1', undefined, true);
      await send(context);
      await send({ type: 'response', messageId: 'early-1', openId: 'user-1', threadId: 'new-thread', success: true,
        threads: [{ id: 'default-id', name: 'default', status: 'idle' }, { id: 'new-thread', name: 'thread-10', status: 'idle' }] });
      expect(mockFeishuHandler.finalizeStreamingMessage.mock.calls.at(-1)[5]).toBe('thread-10');
      expect(await mockFeishuHandler.setOnResolveThread.mock.calls[0][0]('early-card', 'user-1')).toMatchObject({ threadId: 'new-thread' });
    });
  });

  describe.each([false, true])('ordinary queued execution cards with schedule capability %s', scheduleCapability => {
    const started = {
      type: 'queue_started', messageId: 'queued-1', openId: 'user-1', threadId: 'thread-1',
      queueStarted: {
        threadName: 'thread-2', backend: 'kimi', cwd: '/workspace/project',
        preview: 'Review the implementation', remainingCount: 2,
      },
      threads: [{ id: 'thread-1', name: 'thread-2', backend: 'kimi', status: 'running' }],
    };

    async function connect(activityProgress = false) {
      await server.start();
      const onConnection = mockWss.on.mock.calls.find(call => call[0] === 'connection')[1];
      const ws = { on: vi.fn(), send: vi.fn(), close: vi.fn(), readyState: WebSocket.OPEN };
      onConnection(ws, { socket: { remoteAddress: '1' } });
      const onMessage = ws.on.mock.calls.find(call => call[0] === 'message')[1];
      const send = (message: any) => onMessage(Buffer.from(JSON.stringify(message)));
      const capabilities = { queueStarted: true, activityProgress, ...(scheduleCapability ? { taskRecovery: true, scheduleResultsV1: true } : {}) };
      await send({ type: 'binding_request', data: { deviceId: 'device-1', capabilities } });
      expect(mockConnectionHub.registerConnection).toHaveBeenCalledWith('device-1', ws, { queueStarted: true });
      expect(JSON.parse(ws.send.mock.calls[0][0]).data.capabilities?.scheduleResultsV1).toBe(scheduleCapability ? true : undefined);
      return send;
    }

    it('creates a card only on start, preserves reply routing, and ignores duplicate starts', async () => {
      const send = await connect();
      const onStart = mockFeishuHandler.setOnStartStreaming.mock.calls[0][0];
      onStart('queued-1', 'user-1', null, 'device-1', 'thread-1', false, 'receipt-card');
      expect(mockFeishuHandler.sendStreamingStart).not.toHaveBeenCalled();

      await send(started);
      await send(started);

      expect(mockFeishuHandler.sendStreamingStart).toHaveBeenCalledOnce();
      const intro = mockFeishuHandler.sendStreamingStart.mock.calls[0][1];
      expect(intro).toContain('Review the implementation');
      expect(intro).toContain('/workspace/project');
      expect(intro).toContain('Remaining: 2');
      expect(intro).toContain('Queued task');
      expect(intro).not.toContain('Running');
      expect(mockFeishuHandler.markQueueCardStarted).toHaveBeenCalledWith('receipt-card', expect.any(Function));
      const resolveThread = mockFeishuHandler.setOnResolveThread.mock.calls[0][0];
      expect(await resolveThread('execution-card', 'user-1')).toMatchObject({ threadId: 'thread-1', deviceId: 'device-1' });
      expect(await mockFeishuHandler.setOnResolveActiveThread.mock.calls[0][0]('user-1', 'device-1')).toBeUndefined();
      await send({ type: 'response', messageId: 'queued-1', openId: 'user-1', success: true });
      await send(started);
      expect(mockFeishuHandler.sendStreamingStart).toHaveBeenCalledOnce();
      expect(mockFeishuHandler.finalizeStreamingMessage).toHaveBeenCalledWith(
        'execution-card', expect.any(Array), undefined, 'user-1', '/workspace/project',
        'thread-2', started.threads, 'thread-1', undefined, undefined, true,
        expect.objectContaining({ onDelivered: expect.any(Function) }),
      );
    });

    it('refuses a late queue start from a previous binding of the same device', async () => {
      const send = await connect();
      await mockFeishuHandler.setOnStartStreaming.mock.calls[0][0]('queued-1', 'user-1', null, 'device-1', 'thread-1', false, 'receipt-card');
      mockBindingManager.getCardThreadEpoch.mockReturnValue('00000000-0000-4000-8000-000000000002');
      await send(started);
      expect(mockFeishuHandler.sendStreamingStart).not.toHaveBeenCalled();
      expect(mockFeishuHandler.markQueueCardStarted).not.toHaveBeenCalled();
    });

    it.each([
      { backend: 'codex', canSteer: true, expected: true },
      { backend: 'codex', canSteer: undefined, expected: undefined },
      { backend: 'claude', canSteer: true, expected: true },
      { backend: 'agy', canSteer: true, expected: true },
      { backend: 'agy', canSteer: undefined, expected: undefined },
      { backend: 'kimi', canSteer: true, expected: undefined },
    ])('associates only the actual button page with the queue request on the original thread ($backend, $canSteer)', async ({ backend, canSteer, expected }) => {
      const send = await connect();
      await mockFeishuHandler.setOnStartStreaming.mock.calls[0][0]('request', 'user-1', 'root', 'device-1', 'thread-1');
      const response = { type: 'response', messageId: 'request', openId: 'user-1', success: false,
        queueConfirmation: { id: 'queued', threadId: 'thread-1', backend, canSteer } };
      await send({ ...response, threadId: 'other-thread' });
      expect(mockFeishuHandler.finalizeStreamingMessage).not.toHaveBeenCalled();
      mockFeishuHandler.finalizeStreamingMessage.mockImplementationOnce(async (...args: any[]) => {
        await args.at(-1).onDelivered(['root', 'buttons'], 'buttons');
        return true;
      });
      await send(response);
      expect(store.getCardThread('buttons')).toMatchObject({ deviceId: 'device-1', openId: 'user-1', threadId: 'thread-1',
        epoch: store.getCardThreadEpoch('user-1', 'device-1'), queueId: 'queued' });
      expect(store.getCardThread('root')?.queueId).toBeUndefined();
      expect(store.getCardThread('root')?.canSteer).toBeUndefined();
      expect(store.getCardThread('buttons')?.canSteer).toBe(expected);
    });

    it.each(['queue-steer-', 'queue-action-'])('delivers only bound %s receipts and acknowledges successful delivery', async prefix => {
      const send = await connect();
      const ws = mockConnectionHub.registerConnection.mock.calls[0][1];
      const acks = () => ws.send.mock.calls.map(([frame]: string[]) => JSON.parse(frame))
        .filter((frame: any) => frame.type === 'task_result_ack');
      mockBindingManager.getActiveDevice.mockResolvedValue({ deviceId: 'other-device' });
      mockFeishuHandler.isQueueResponseCurrent = vi.fn((id: string, owner: string, device: string, thread: string) =>
        [prefix + 'ok', prefix + 'error'].includes(id)
        && owner === 'user-1' && device === 'device-1' && thread === 'thread-1');
      const reply = { type: 'response', messageId: prefix + 'ok', openId: 'user-1',
        threadId: 'thread-1', success: true, output: 'Legacy result', queueReceipt: { status: prefix === 'queue-steer-' ? 'accepted' : 'cancelled' } };
      await send({ ...reply, openId: 'other-user' });
      await send({ ...reply, threadId: 'other-thread' });
      await send({ ...reply, messageId: prefix + 'expired' });
      await send({ ...reply, success: 'yes' });
      await send({ ...reply, queueConfirmation: { id: 'foreign' } });
      await send({ ...started, messageId: reply.messageId });
      expect(mockFeishuHandler.deliverQueueReceipt).not.toHaveBeenCalled();
      mockFeishuHandler.deliverQueueReceipt.mockResolvedValueOnce(false);
      await send(reply);
      expect(acks()).toHaveLength(0);
      await send(reply);
      expect(acks()).toHaveLength(scheduleCapability ? 1 : 0);
      await send({ ...reply, messageId: prefix + 'error', success: false, output: undefined, error: 'Private error', queueReceipt: undefined });
      expect(mockFeishuHandler.deliverQueueReceipt).toHaveBeenCalledTimes(3);
      expect(mockFeishuHandler.deliverQueueReceipt).toHaveBeenNthCalledWith(2, prefix + 'ok', 'user-1', 'device-1', 'thread-1',
        { success: true, queueReceipt: reply.queueReceipt }, expect.any(Function));
      expect(mockFeishuHandler.deliverQueueReceipt).toHaveBeenLastCalledWith(prefix + 'error', 'user-1', 'device-1', 'thread-1',
        { success: false, queueReceipt: undefined }, expect.any(Function));
      expect(mockFeishuHandler.sendMessage).not.toHaveBeenCalled();
      expect(mockFeishuHandler.sendStreamingStart).not.toHaveBeenCalled();
      expect(mockFeishuHandler.finalizeStreamingMessage).not.toHaveBeenCalled();
    });

    it('holds early output and completion until card creation finishes without blocking another thread', async () => {
      const send = await connect();
      let release!: (cardId: string) => void;
      mockFeishuHandler.sendStreamingStart.mockReturnValue(new Promise(resolve => { release = resolve; }));
      const onStart = mockFeishuHandler.setOnStartStreaming.mock.calls[0][0];
      onStart('other-task', 'user-1', 'other-card', 'device-1', 'thread-other');
      const starting = send(started);
      const text = send({ type: 'stream', messageId: 'queued-1', openId: 'user-1', chunk: 'First output' });
      const finished = send({ type: 'response', messageId: 'queued-1', openId: 'user-1', success: true });
      await send({ type: 'stream', messageId: 'other-task', openId: 'user-1', chunk: 'Independent output' });
      expect(mockFeishuHandler.updateStreamingMessage).toHaveBeenCalledWith(
        'other-card', expect.any(Array), 'user-1', undefined, undefined, undefined, expect.any(Function),
      );
      expect(mockFeishuHandler.finalizeStreamingMessage).not.toHaveBeenCalled();
      release('execution-card');
      await Promise.all([starting, text, finished]);
      const elements = mockFeishuHandler.finalizeStreamingMessage.mock.calls[0][1];
      expect(JSON.stringify(elements)).toContain('First output');
      expect(JSON.stringify(elements)).toContain('Queued task');
      expect(JSON.stringify(elements)).not.toContain('Running');
    });

    it('finishes an image upload before rendering the queued task result', async () => {
      const send = await connect();
      await send(started);
      let uploaded!: (key: string) => void;
      mockFeishuHandler.uploadImage.mockReturnValue(new Promise(resolve => { uploaded = resolve; }));
      const image = send({
        type: 'stream', streamType: 'image', messageId: 'queued-1', openId: 'user-1',
        image: { type: 'image', data: 'aW1hZ2U=', mimeType: 'image/png' },
      });
      const finished = send({ type: 'response', messageId: 'queued-1', openId: 'user-1', success: true });
      await Promise.resolve();
      expect(mockFeishuHandler.finalizeStreamingMessage).not.toHaveBeenCalled();
      uploaded('queued-image');
      await Promise.all([image, finished]);
      expect(mockFeishuHandler.finalizeStreamingMessage.mock.calls[0][1])
        .toContainEqual(expect.objectContaining({ tag: 'img', img_key: 'queued-image' }));
    });

    it.each(['img_v3_uploaded', null])('keeps nested local image Markdown safe when upload returns %s', async imageKey => {
      const send = await connect();
      await send(started);
      mockFeishuHandler.uploadImage.mockResolvedValue(imageKey);
      const common = { messageId: 'queued-1', openId: 'user-1' };
      for (const chunk of ['> - Here is the diagram:\n>     ![Diagram](', '/home/user/workspace/remote-cli/', 'dist/artifacts/orchestration-comparison.png)']) {
        await send({ ...common, type: 'stream', chunk });
        await vi.advanceTimersByTimeAsync(1000);
      }
      await send({ ...common, type: 'stream', streamType: 'image', image: { type: 'image', data: 'aW1hZ2U=', mimeType: 'image/png' } });
      await send({ ...common, type: 'response', success: true });

      const elements = mockFeishuHandler.finalizeStreamingMessage.mock.calls[0][1];
      for (const [, patch] of mockFeishuHandler.updateStreamingMessage.mock.calls) {
        expect(JSON.stringify(patch)).not.toContain('![Diagram]');
      }
      expect(JSON.stringify(elements)).not.toContain('![Diagram]');
      expect(JSON.stringify(elements)).toContain('Here is the diagram:');
      if (imageKey) expect(elements).toContainEqual(expect.objectContaining({ tag: 'img', img_key: imageKey }));
      else expect(JSON.stringify(elements)).toContain('Generated image could not be uploaded to Feishu.');
    });

    it('renders a final-only local image reference safely for a CLI without image events', async () => {
      const send = await connect();
      await mockFeishuHandler.setOnStartStreaming.mock.calls[0][0](
        'queued-1', 'user-1', 'legacy-card', 'device-1', 'thread-1',
      );
      await send({ type: 'response', messageId: 'queued-1', openId: 'user-1', success: true,
        output: '![Diagram](/workspace/chart.png)' });
      const elements = mockFeishuHandler.finalizeStreamingMessage.mock.calls[0][1];
      expect(JSON.stringify(elements)).toContain('<raw>Diagram</raw>');
      expect(JSON.stringify(elements)).not.toContain('![Diagram]');
      expect(mockFeishuHandler.uploadImage).not.toHaveBeenCalled();
    });

    it('refreshes a running queued task once with its newest activity and all tool results after a slow patch', async () => {
      const send = await connect(true);
      await send(started);
      const common = { type: 'stream', messageId: started.messageId, openId: started.openId, threadId: started.threadId };
      const patch = mockFeishuHandler.updateStreamingMessage;
      let release!: () => void;
      patch.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
      const pending = [send({ ...common, streamType: 'activity', activity: { source: 'state', text: 'Starting' } })];
      for (const id of ['first', 'second']) {
        pending.push(send({ ...common, streamType: 'tool_use', toolUse: { id, name: 'Read', input: {} } }));
        pending.push(send({ ...common, streamType: 'tool_result', toolResult: { tool_use_id: id, content: 'Done' } }));
      }
      const activity = { source: 'state', text: 'Processing both results' };
      pending.push(send({ ...common, streamType: 'activity', activity }));
      await vi.advanceTimersByTimeAsync(0);
      expect(patch).toHaveBeenCalledTimes(1);
      release();
      await Promise.all(pending);
      await vi.advanceTimersByTimeAsync(0);
      expect(patch).toHaveBeenCalledTimes(2);
      const latest = patch.mock.calls[1];
      expect(latest[5]).toEqual(activity);
      expect(latest[1][0].content).toContain(started.queueStarted.preview);
      expect(latest[1].slice(1).map((tool: any) => tool.elements[0].content)).toEqual([
        expect.stringMatching(/Succeeded.*<raw>first<\/raw>/s),
        expect.stringMatching(/Succeeded.*<raw>second<\/raw>/s),
      ]);
      expect(mockFeishuHandler.finalizeStreamingMessage).not.toHaveBeenCalled();
    });

    it('preserves text, tool, and image order while queued text patches are pending', async () => {
      const send = await connect();
      await send(started);
      mockFeishuHandler.updateStreamingMessage.mockImplementation(() => new Promise(resolve => setTimeout(resolve, 100)));
      mockFeishuHandler.uploadImage.mockImplementation(() => new Promise(resolve => setTimeout(() => resolve('image-key'), 200)));
      vi.mocked(createToolResultElement).mockReturnValueOnce([{ tag: 'markdown', content: 'Tool result' }]);
      const common = { messageId: 'queued-1', openId: 'user-1' };
      const messages = [
        send({ ...common, type: 'stream', chunk: 'Before tool' }),
        send({ ...common, type: 'stream', streamType: 'tool_result', toolResult: { tool_use_id: 'tool-1', content: 'Done' } }),
        send({ ...common, type: 'stream', chunk: 'Before image' }),
        send({ ...common, type: 'stream', streamType: 'image', image: { type: 'image', data: 'aW1hZ2U=', mimeType: 'image/png' } }),
        send({ ...common, type: 'stream', chunk: 'After image' }),
        send({ ...common, type: 'response', success: true }),
      ];
      await vi.advanceTimersByTimeAsync(1000);
      await Promise.all(messages);

      expect(mockFeishuHandler.finalizeStreamingMessage).toHaveBeenCalledOnce();
      const elements = mockFeishuHandler.finalizeStreamingMessage.mock.calls[0][1];
      expect(elements.slice(1)).toEqual([
        { tag: 'markdown', content: 'Before tool' },
        expect.objectContaining({ tag: 'collapsible_panel', elements: [{ tag: 'markdown',
          content: '**Status:** Succeeded\n**Tool ID:** <raw>tool-1</raw>\n\nTool result' }] }),
        { tag: 'markdown', content: 'Before image' },
        expect.objectContaining({ tag: 'img', img_key: 'image-key' }),
        { tag: 'markdown', content: 'After image' },
      ]);
    });

    it('announces tasks even when they fail before producing any stream', async () => {
      const send = await connect();
      let release!: (cardId: string) => void;
      mockFeishuHandler.sendStreamingStart.mockReturnValue(new Promise(resolve => { release = resolve; }));
      const starting = send(started);
      const finished = send({ type: 'response', messageId: 'queued-1', openId: 'user-1', success: false, error: 'Capacity error' });
      await Promise.resolve();
      expect(mockFeishuHandler.finalizeStreamingMessage).not.toHaveBeenCalled();
      release('execution-card');
      await Promise.all([starting, finished]);
      expect(JSON.stringify(mockFeishuHandler.finalizeStreamingMessage.mock.calls[0])).toContain('Capacity error');
    });

    it('falls back to the receipt if the new card cannot be created', async () => {
      const send = await connect();
      await mockFeishuHandler.setOnStartStreaming.mock.calls[0][0](
        'queued-1', 'user-1', null, 'device-1', 'thread-1', false, 'receipt-card',
      );
      mockFeishuHandler.sendStreamingStart.mockResolvedValue(null);
      await send(started);
      await send({ type: 'stream', messageId: 'queued-1', openId: 'user-1', chunk: 'Visible output' });
      expect(mockFeishuHandler.updateStreamingMessage).toHaveBeenCalledWith(
        'receipt-card', expect.any(Array), 'user-1', 'thread-2', '/workspace/project', undefined, expect.any(Function),
      );
      expect(mockFeishuHandler.markQueueCardStarted).not.toHaveBeenCalled();
    });

    it('sends a text result if card creation fails and no receipt is available', async () => {
      const send = await connect();
      mockFeishuHandler.sendStreamingStart.mockRejectedValue(new Error('Card API failed'));
      await send(started);
      await send({ type: 'stream', messageId: 'queued-1', openId: 'user-1', chunk: 'Recovered text' });
      await send({ type: 'response', messageId: 'queued-1', openId: 'user-1', success: false, error: 'Task failed' });
      expect(mockFeishuHandler.sendMessageWithReceipt).toHaveBeenCalledWith('user-1', expect.stringContaining('Recovered text'));
      expect(mockFeishuHandler.sendMessageWithReceipt).toHaveBeenCalledWith('user-1', expect.stringContaining('Task failed'));
    });

    it('reconstructs a missing streaming session and survives a failed receipt update', async () => {
      const send = await connect();
      await send(started);
      expect(mockFeishuHandler.sendStreamingStart).toHaveBeenCalledOnce();
      await mockFeishuHandler.setOnStartStreaming.mock.calls[0][0](
        'queued-2', 'user-1', 'waiting-card', 'device-1', 'thread-1', false, 'receipt-card',
      );
      mockFeishuHandler.markQueueCardStarted.mockRejectedValue(new Error('Card expired'));
      await send({ ...started, messageId: 'queued-2' });
      await send({ type: 'stream', messageId: 'queued-2', openId: 'user-1', chunk: 'Still visible' });
      expect(JSON.stringify(mockFeishuHandler.updateStreamingMessage.mock.calls)).toContain('Still visible');
    });

    it('ignores malformed events and events that conflict with the registered session', async () => {
      const send = await connect();
      await send({ ...started, queueStarted: { ...started.queueStarted, remainingCount: -1 } });
      await mockFeishuHandler.setOnStartStreaming.mock.calls[0][0](
        'queued-1', 'different-user', 'old-card', 'device-1', 'thread-1',
      );
      await send(started);
      expect(mockFeishuHandler.sendStreamingStart).not.toHaveBeenCalled();
    });
  });

  it('should initialize correctly', () => {
    expect(Koa).toHaveBeenCalled();
    expect(ConnectionHub).toHaveBeenCalled();
    expect(BindingManager).toHaveBeenCalledWith(store);
    expect(FeishuLongConnHandler).toHaveBeenCalled();
    expect(mockFeishuHandler.setConnectionHub).toHaveBeenCalled();
    expect(mockFeishuHandler.setOnStartStreaming).toHaveBeenCalled();
    expect(mockFeishuHandler.setOnResolveThread).toHaveBeenCalled();
  });

  it('should start the server successfully', async () => {
    await server.start();
    expect(mockKoa.listen).toHaveBeenCalledWith(3000, 'localhost');
    expect(WebSocketServer).toHaveBeenCalled();
    expect(mockFeishuHandler.start).toHaveBeenCalled();
    expect(global.setInterval).toHaveBeenCalled();
  });

  it('should handle Feishu start streaming callback with owned reply provenance', async () => {
    const onStartStreaming = mockFeishuHandler.setOnStartStreaming.mock.calls[0][0];
    await onStartStreaming('msg-1', 'user-1', 'feishu-msg-1', 'device-1', 'thread-1');
    const onResolveThread = mockFeishuHandler.setOnResolveThread.mock.calls[0][0];
    expect(await onResolveThread('feishu-msg-1', 'user-1')).toEqual({ threadId: 'thread-1', deviceId: 'device-1' });
    expect(await onResolveThread('feishu-msg-1', 'other-user')).toBeUndefined();
  });

  it('should persist a card selection before resolving it', async () => {
    const socket = {};
    mockConnectionHub.getRegisteredConnection.mockReturnValue({ deviceId: 'device-1', socket, generation: 1, instance: 'synthetic-router' });
    mockConnectionHub.isBoundConnectionCurrent = vi.fn().mockReturnValue(true);
    mockConnectionHub.isRegisteredConnectionCurrent = vi.fn().mockReturnValue(true);
    vi.spyOn((server as any).catalogs, 'begin').mockReturnValue(undefined);
    const onResolveActiveThread = mockFeishuHandler.setOnResolveActiveThread.mock.calls[0][0];
    await store.setCardThread('card-1', { threadId: 'thread-1', deviceId: 'device-1', openId: 'user-1', epoch: store.getCardThreadEpoch(), expiresAt: Date.now() + 1000 });
    const selecting = mockFeishuHandler.onCardSwitchThread('user-1', 'card-1', 'thread-1', 'Untrusted name');
    await vi.waitFor(() => expect((server as any).threadInventoryRequests.size).toBe(1));
    const [messageId] = (server as any).threadInventoryRequests.keys();
    await (server as any).handleThreadInventoryResponse({ messageId, status: { threads: [
      { id: 'default-id', name: 'default', status: 'idle' }, { id: 'thread-1', name: 'Thread 1', status: 'idle' },
    ] } }, 'device-1', socket);
    await selecting;
    expect(mockBindingManager.selectDeviceThread).toHaveBeenCalledWith('user-1', 'device-1', 'thread-1', expect.any(Function), expect.any(Function), undefined, []);
    mockBindingManager.getThreadSelection.mockReturnValue({ status: 'valid', threadId: 'thread-1' });
    expect(await onResolveActiveThread('user-1', 'device-1')).toEqual({ threadId: 'thread-1', threadName: 'Thread 1' });
  });

  it('validates durable New Thread provenance before requesting a live catalog on its source device', async () => {
    const lifetime = { openId: 'user-1', deviceId: 'device-1', epoch: store.getCardThreadEpoch(), boundAt: 1 };
    store.getBindingLifetime.mockReturnValue(lifetime);
    const create = vi.spyOn((server as any).threadManager, 'newThread').mockResolvedValue('Creating');
    await store.setCardThread('card-1', { threadId: 'thread-1', deviceId: 'device-1', openId: 'user-1', epoch: store.getCardThreadEpoch(), expiresAt: Date.now() + 1000 });
    expect(await mockFeishuHandler.onCardNewThread('user-1', 'card-1')).toBe('Creating');
    expect(create).toHaveBeenCalledWith(lifetime, expect.any(Function), expect.any(Number));
    expect(create.mock.calls[0][1]()).toBe(true);
    await store.removeCardThread('card-1'); expect(create.mock.calls[0][1]()).toBe(false);
  });

  it.each([true, false])('preserves reply routing and correlates New Thread selection (%s)', async (pendingNewThread) => {
    await server.start();
    const onStartStreaming = mockFeishuHandler.setOnStartStreaming.mock.calls[0][0];
    const resolveThread = mockFeishuHandler.setOnResolveThread.mock.calls[0][0];
    const resolveActiveThread = mockFeishuHandler.setOnResolveActiveThread.mock.calls[0][0];
    let selected = 'selected-thread';
    mockBindingManager.getThreadSelection.mockImplementation(() => ({ status: 'valid', threadId: selected }));
    mockBindingManager.selectDeviceThread.mockImplementation(async (_openId, _deviceId, threadId, guard) => {
      if (!guard()) return false;
      selected = threadId;
      return true;
    });
    await store.setCardThread('select-card', { threadId: 'selected-thread', deviceId: 'd1', openId: 'u1', epoch: store.getCardThreadEpoch(), expiresAt: Date.now() + 1000 });
    mockBindingManager.getActiveDevice.mockResolvedValue({ deviceId: 'd1' });
    await (server as any).selections.select('u1', 'd1', 'selected-thread', 'Selected Thread');
    const intent = pendingNewThread ? (server as any).selections.beginIntent('u1', 'd1') : undefined;
    await onStartStreaming('m1', 'u1', 'f1', 'd1', undefined, pendingNewThread, undefined, undefined, intent);

    const onConnection = mockWss.on.mock.calls.find(call => call[0] === 'connection')[1];
    const mockWs = { on: vi.fn(), send: vi.fn(), close: vi.fn(), readyState: WebSocket.OPEN };
    onConnection(mockWs, { socket: { remoteAddress: '1' } });
    const onMessage = mockWs.on.mock.calls.find(call => call[0] === 'message')[1];
    await onMessage(Buffer.from(JSON.stringify({ type: MessageType.BINDING_REQUEST, data: { deviceId: 'd1' } })));
    mockWs.send.mockClear();
    await onMessage(Buffer.from(JSON.stringify({
      type: MessageType.RESPONSE,
      messageId: 'm1', openId: 'u1', success: true, threadId: 'new-thread-1',
      threads: [{ id: 'new-thread-1', name: 'New Thread', status: 'idle' },
        { id: 'selected-thread', name: 'Selected Thread', status: 'idle' },
        { id: 'default-id', name: 'default', status: 'idle' }]
    })));

    expect(mockFeishuHandler.finalizeStreamingMessage).toHaveBeenCalled();
    expect(await resolveThread('f1', 'u1')).toMatchObject({ threadId: 'new-thread-1', deviceId: 'd1' });
    expect(await resolveActiveThread('u1', 'd1')).toEqual(pendingNewThread
      ? { threadId: 'new-thread-1', threadName: 'New Thread' }
      : { threadId: 'selected-thread', threadName: 'Selected Thread' });
    expect(await resolveThread('unknown-card', 'u1')).toBeUndefined();
    vi.setSystemTime(Date.now() + 7 * 24 * 60 * 60 * 1000 + 1);
    expect(await resolveThread('f1', 'u1')).toBeUndefined();
  });

  it('accepts full 4 KiB worker summaries without losing the final 96 characters', () => {
    const summary = 'x'.repeat(4096 - 'Verified conclusion'.length) + 'Verified conclusion';
    const progress = { taskId: 'worker-1', backend: 'codex', phase: 'succeeded', summary };
    const parsed = (server as any).normalizeDelegationProgress(progress, false);
    expect(parsed.summary).toBe(summary);
    expect((server as any).normalizeDelegationProgress({ ...progress, summary: summary + 'hidden' }, false).summary)
      .toBe(summary);
  });

  it('renders supported worker progress as stable visible content and folded diagnostics', async () => {
    await server.start();
    const onStartStreaming = mockFeishuHandler.setOnStartStreaming.mock.calls[0][0];
    await onStartStreaming('m1', 'u1', 'f1', 'd1');

    const onConnection = mockWss.on.mock.calls.find(call => call[0] === 'connection')[1];
    const mockWs = { on: vi.fn(), send: vi.fn(), close: vi.fn(), readyState: WebSocket.OPEN };
    onConnection(mockWs, { socket: { remoteAddress: '1' } });
    const onMessage = mockWs.on.mock.calls.find(call => call[0] === 'message')[1];
    await onMessage(Buffer.from(JSON.stringify({
      type: 'binding_request', data: { deviceId: 'd1', capabilities: { delegationProgress: true } },
    })));

    const sendProgress = async (delegationProgress: any) => onMessage(Buffer.from(JSON.stringify({
      type: 'stream', streamType: 'delegation_progress', messageId: 'm1', openId: 'u1', delegationProgress,
    })));
    await sendProgress({ taskId: 'worker-1', backend: 'claude', phase: 'started', objective: 'Review the README', startedAt: Date.now() });
    await sendProgress({ taskId: 'worker-1', backend: 'claude', phase: 'tool_use', toolUse: { id: 'read-1', name: 'Read', input: {} } });
    await sendProgress({ taskId: 'worker-1', backend: 'claude', phase: 'tool_result', toolResult: { tool_use_id: 'read-1', content: 'done', is_error: false } });
    await sendProgress({ taskId: 'worker-1', backend: 'claude', phase: 'waiting_input', summary: 'Approve the command?' });
    await sendProgress({ taskId: 'worker-1', backend: 'claude', phase: 'timed_out' });

    expect(createDelegationProgressElements).toHaveBeenCalledTimes(6);
    const elements = mockFeishuHandler.updateStreamingMessage.mock.calls.at(-1)[1];
    const panels = elements.filter((element: any) => element.tag === 'collapsible_panel');
    expect(panels).toHaveLength(1);
    expect(panels[0]).toMatchObject({ expanded: false });
    expect(JSON.stringify(elements.find((element: any) => element.element_id === 'dw_1_header'))).toContain('Timed out');
    expect(panels[0].header.title.content).toContain('Activity details');
    expect(panels[0].elements[0].content).not.toContain('Read running');
    expect(panels[0].elements[0].content).toContain('Read completed');
    expect(panels[0].elements[0].content).not.toContain('Approve the command?');
    expect(panels[0].elements[0].content).not.toContain('**Result:**');
  });

  it.each([false, true])('negotiates worker context controls without exposing them to legacy peers: %s', async supported => {
    await server.start();
    await mockFeishuHandler.setOnStartStreaming.mock.calls[0][0]('m1', 'u1', 'f1', 'd1', 'thread-1');
    const onConnection = mockWss.on.mock.calls.find(call => call[0] === 'connection')[1];
    const ws = { on: vi.fn(), send: vi.fn(), close: vi.fn(), readyState: WebSocket.OPEN };
    onConnection(ws, { socket: { remoteAddress: '1' } });
    const message = ws.on.mock.calls.find(call => call[0] === 'message')[1];
    const send = (value: object) => message(Buffer.from(JSON.stringify(value)));
    await send({ type: 'binding_request', data: { deviceId: 'd1', capabilities: { delegationProgress: true, workerContextReset: supported } } });
    const confirmation = ws.send.mock.calls.map(([content]) => JSON.parse(content)).find(value => value.type === 'binding_confirm');
    expect(confirmation.data.capabilities.workerContextReset).toBe(supported || undefined);
    const workerContext = { laneId: '00000000-0000-0000-0000-000000000001', generation: 0 };
    const progress = (phase: string, context: any = workerContext, taskId = 'worker') => send({ type: 'stream', streamType: 'delegation_progress',
      messageId: 'm1', openId: 'u1', delegationProgress: { taskId, backend: 'claude', phase, workerContext: context } });
    await progress('started');
    let state = (server as any).streamingMessages.get(executionKey('d1', 'm1')).delegationProgress.get('worker');
    expect(state.contextActionId).toBeUndefined();
    await progress('failed');
    expect(Boolean(state.contextActionId)).toBe(supported);
    await progress('failed', { laneId: '../invalid', generation: -1 }, 'invalid-worker');
    state = (server as any).streamingMessages.get(executionKey('d1', 'm1')).delegationProgress.get('invalid-worker');
    expect(state.contextActionId).toBeUndefined();
    const resolve = vi.spyOn((server as any).workerContextCards, 'resolve').mockResolvedValue(undefined);
    await send({ type: 'worker_context_reset_result', messageId: 'reset', success: true });
    expect(resolve).toHaveBeenCalledTimes(supported ? 1 : 0);
    mockConnectionHub.isCurrentConnection.mockReturnValue(false);
    await send({ type: 'worker_context_reset_result', messageId: 'reset', success: true });
    expect(resolve).toHaveBeenCalledTimes(supported ? 1 : 0);
  });

  it('renders terminal worker Markdown received over the existing wire protocol', async () => {
    await server.start();
    await mockFeishuHandler.setOnStartStreaming.mock.calls[0][0]('m1', 'u1', 'f1', 'd1');
    const onConnection = mockWss.on.mock.calls.find(call => call[0] === 'connection')[1];
    const mockWs = { on: vi.fn(), send: vi.fn(), close: vi.fn(), readyState: WebSocket.OPEN };
    onConnection(mockWs, { socket: { remoteAddress: '1' } });
    const onMessage = mockWs.on.mock.calls.find(call => call[0] === 'message')[1];
    await onMessage(Buffer.from(JSON.stringify({
      type: 'binding_request', data: { deviceId: 'd1', capabilities: { delegationProgress: true } },
    })));
    await onMessage(Buffer.from(JSON.stringify({
      type: 'stream', streamType: 'delegation_progress', messageId: 'm1', openId: 'u1',
      delegationProgress: {
        taskId: 'rich-result', backend: 'claude', phase: 'succeeded',
        summary: '## Review\n\n**Passed**\n\n- Tests pass\n\n<at id=all></at>',
      },
    })));
    const body = mockFeishuHandler.updateStreamingMessage.mock.calls.at(-1)[1]
      .find((element: any) => element.element_id === 'dw_1_body');
    expect(body.tag).toBe('column_set');
    expect(body.columns[0]).toMatchObject({ width: 'weighted', weight: 1 });
    expect(body.columns[0].elements[0]).toEqual({
      tag: 'markdown', content: "<font color='grey'>Result excerpt</font>", text_size: 'notation',
    });
    expect(body.columns[0].elements[1].content).toContain('## Review\n\n**Passed**\n\n- Tests pass');
    expect(body.columns[0].elements[1].content).toContain('&lt;at id\\=all&gt;');
    expect(delegationBodyContent(body)).not.toContain('<at');
  });

  it('negotiates bounded worker text and refreshes an active panel without extending stream liveness', async () => {
    await server.start();
    const onStartStreaming = mockFeishuHandler.setOnStartStreaming.mock.calls[0][0];
    await onStartStreaming('m1', 'u1', 'f1', 'd1');

    const onConnection = mockWss.on.mock.calls.find(call => call[0] === 'connection')[1];
    const mockWs = { on: vi.fn(), send: vi.fn(), close: vi.fn(), readyState: WebSocket.OPEN };
    onConnection(mockWs, { socket: { remoteAddress: '1' } });
    const onMessage = mockWs.on.mock.calls.find(call => call[0] === 'message')[1];
    await onMessage(Buffer.from(JSON.stringify({
      type: 'binding_request', data: { deviceId: 'd1', capabilities: { delegationProgress: true, delegationProgressText: true } },
    })));
    expect(JSON.parse(mockWs.send.mock.calls[0][0]).data.capabilities).toEqual({
      delegationProgress: true,
      delegationProgressText: true,
    });

    const sendProgress = async (delegationProgress: any) => onMessage(Buffer.from(JSON.stringify({
      type: 'stream', streamType: 'delegation_progress', messageId: 'm1', openId: 'u1', delegationProgress,
    })));
    await sendProgress({ taskId: 'worker-1', backend: 'codex', phase: 'started', objective: 'Do not render this prominently', startedAt: Date.now() });
    await sendProgress({ taskId: 'worker-1', backend: 'codex', phase: 'text', latestText: 'Reviewing <unsafe> worker output.' });
    await sendProgress({ taskId: 'worker-1', backend: 'codex', phase: 'tool_use', toolUse: { id: 'read-1', name: 'Read', input: {} } });
    await sendProgress({ taskId: 'worker-1', backend: 'codex', phase: 'text', latestText: '## Review\n\n**Checking**\n\n<unsafe>' });

    const stream = (server as any).streamingMessages.get(executionKey('d1', 'm1'));
    expect(stream.delegationProgress.get('worker-1').phase).toBe('tool_use');
    const createdAt = stream.createdAt;
    const patchesBeforeHeartbeat = mockFeishuHandler.updateStreamingMessage.mock.calls.length;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(mockFeishuHandler.updateStreamingMessage.mock.calls.length).toBeGreaterThan(patchesBeforeHeartbeat);
    expect(stream.createdAt).toBe(createdAt);

    const body = mockFeishuHandler.updateStreamingMessage.mock.calls.at(-1)[1]
      .find((element: any) => element.element_id === 'dw_1_body');
    expect(body.columns[0].elements[0].content).toContain('Latest update');
    expect(body.columns[0].elements[1].content).toContain('&lt;unsafe&gt;');
    expect(body.columns[0].elements[1].content).toContain('## Review\n\n**Checking**');
    expect(delegationBodyContent(body)).not.toContain('Do not render this prominently');

    await sendProgress({ taskId: 'worker-1', backend: 'codex', phase: 'succeeded', summary: 'Finished' });
    const patchesAfterTerminal = mockFeishuHandler.updateStreamingMessage.mock.calls.length;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(mockFeishuHandler.updateStreamingMessage).toHaveBeenCalledTimes(patchesAfterTerminal);
  });

  it('keeps two interleaved worker sections and coordinator text stable across heartbeat and terminal updates', async () => {
    await server.start();
    await mockFeishuHandler.setOnStartStreaming.mock.calls[0][0]('m1', 'u1', 'f1', 'd1');
    const stream = (server as any).streamingMessages.get(executionKey('d1', 'm1'));
    const send = (taskId: string, phase: string, fields: any = {}) => (server as any).handleDelegationProgress(
      'd1',       'm1', 'u1', { taskId, backend: 'claude', phase, ...fields }, true);
    await send('first', 'started');
    stream.currentTextContent = 'Coordinator text between workers.';
    await send('second', 'started');
    const indices = [...stream.delegationProgress.values()].map((worker: any) => worker.elementIndex);
    const length = stream.elements.length;
    await send('first', 'tool_use', { toolUse: { id: 'read', name: 'Read', input: { secret: 'private' } } });
    const worker = stream.delegationProgress.get('first');
    const lastToolActivityAt = worker.lastToolActivityAt;
    await vi.advanceTimersByTimeAsync(1000);
    await send('first', 'text', { latestText: '**First latest**' });
    await send('second', 'text', { latestText: '**Second latest**' });
    expect(worker.lastActivityAt).toBeGreaterThan(lastToolActivityAt);
    const lastActivityAt = worker.lastActivityAt;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(worker.lastActivityAt).toBe(lastActivityAt);
    expect(worker.lastToolActivityAt).toBe(lastToolActivityAt);
    await send('first', 'failed', { error: '**Worker failed**' });
    await send('second', 'succeeded', { summary: '**Second result**' });
    const finalBody = (ordinal: number) => stream.elements.find((element: any) => element.element_id === `dw_${ordinal}_body`);
    expect(delegationBodyContent(finalBody(1))).toContain('**Worker failed**');
    expect(delegationBodyContent(finalBody(1))).toContain('**First latest**');
    expect(delegationBodyContent(finalBody(1))).toContain('not a final result');
    expect(delegationBodyContent(finalBody(2))).toContain('**Second result**');
    expect(delegationBodyContent(finalBody(2))).not.toContain('Second latest');
    expect(JSON.stringify(stream.elements)).toContain('Coordinator text between workers');
    expect(JSON.stringify(stream.elements)).not.toContain('private');
    expect(stream.elements).toHaveLength(length);
    expect([...stream.delegationProgress.values()].map((item: any) => item.elementIndex)).toEqual(indices);
    const finalJson = JSON.stringify(stream.elements);
    await vi.advanceTimersByTimeAsync(30_000);
    await send('first', 'text', { latestText: 'Late text must not replace the terminal result' });
    expect(JSON.stringify(stream.elements)).toBe(finalJson);
  });

  it('isolates worker execution notes through live updates, heartbeats and terminal replacement', async () => {
    await server.start();
    await mockFeishuHandler.setOnStartStreaming.mock.calls[0][0]('m1', 'u1', 'f1', 'd1');
    const stream = (server as any).streamingMessages.get(executionKey('d1', 'm1'));
    const metadata = (backend: string, model: string, source = 'reported') => ({ backend, model, modelSource: source, reasoningEffort: 'high', effortSource: 'reported' });
    const send = (taskId: string, backend: string, phase: string, executionMetadata?: any) => (server as any).handleDelegationProgress(
      'd1',       'm1', 'u1', { taskId, backend, phase, executionMetadata }, true);
    await send('first', 'codex', 'started', metadata('codex', 'selected-model', 'configured'));
    await send('second', 'agy', 'started', metadata('agy', 'agy-model'));
    const length = stream.elements.length;
    const note = (ordinal: number) => stream.elements.find((element: any) => element.element_id === `dw_${ordinal}_meta`).content;
    expect(note(1)).toContain('selected-model (configured)');
    expect(note(2)).toContain('agy-model');
    await send('first', 'codex', 'tool_use', metadata('codex', 'native-model'));
    await send('first', 'codex', 'text', metadata('agy', 'other-backend-model'));
    await send('first', 'codex', 'text', { ...metadata('codex', 'malformed-model'), modelSource: 'invalid' });
    await send('first', 'codex', 'tool_result');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(note(1)).toContain('native-model');
    expect(note(1).match(/Model:/g)).toHaveLength(1);
    expect(note(1)).not.toContain('agy-model');
    await send('first', 'codex', 'succeeded', metadata('codex', 'final-model'));
    await send('first', 'codex', 'text', metadata('codex', 'late-model'));
    expect(note(1)).toContain('final-model');
    expect(note(2)).toContain('agy-model');
    expect(JSON.stringify(stream.elements)).not.toMatch(/other-backend-model|malformed-model|late-model/);
    expect(stream.elements).toHaveLength(length);
  });

  it('coalesces tool outcomes and keeps tool issues visible after their log entries are evicted', async () => {
    await server.start();
    await mockFeishuHandler.setOnStartStreaming.mock.calls[0][0]('m1', 'u1', 'f1', 'd1');
    const send = (phase: string, fields: any = {}) => (server as any).handleDelegationProgress(
      'd1',       'm1', 'u1', { taskId: 'worker', backend: 'agy', phase, ...fields }, true);
    await send('started');
    for (let index = 0; index < 8; index++) {
      await send('tool_use', { toolUse: { id: `tool-${index}`, name: 'Bash' } });
      await send('tool_result', { toolResult: { tool_use_id: `tool-${index}`, is_error: index === 0, content: 'Private tool output' } });
    }
    const stream = (server as any).streamingMessages.get(executionKey('d1', 'm1'));
    const worker = stream.delegationProgress.get('worker');
    expect(worker.events).toHaveLength(5);
    expect(worker.events.every((event: any) => event.label.startsWith('Bash completed'))).toBe(true);
    expect(worker.hiddenEventCount).toBe(4);
    expect(worker.toolErrorCount).toBe(1);
    expect(worker.activeToolCount).toBe(0);
    expect(stream.elements.find((element: any) => element.element_id === 'dw_1_meta').content).toContain('1 tool issue');
    expect(stream.elements.find((element: any) => element.element_id === 'dw_1_meta').content).toContain('earlier details omitted');
    expect(JSON.stringify(stream.elements)).not.toContain('Private tool output');
  });

  it('ignores delegated worker progress from a client that did not advertise support', async () => {
    await server.start();
    const onStartStreaming = mockFeishuHandler.setOnStartStreaming.mock.calls[0][0];
    await onStartStreaming('m1', 'u1', 'f1', 'd1');

    const onConnection = mockWss.on.mock.calls.find(call => call[0] === 'connection')[1];
    const mockWs = { on: vi.fn(), send: vi.fn(), close: vi.fn(), readyState: WebSocket.OPEN };
    onConnection(mockWs, { socket: { remoteAddress: '1' } });
    const onMessage = mockWs.on.mock.calls.find(call => call[0] === 'message')[1];
    await onMessage(Buffer.from(JSON.stringify({ type: MessageType.BINDING_REQUEST, data: { deviceId: 'd1' } })));
    mockWs.send.mockClear();
    await onMessage(Buffer.from(JSON.stringify({ type: 'binding_request', data: { deviceId: 'd1' } })));
    await onMessage(Buffer.from(JSON.stringify({
      type: 'stream', streamType: 'delegation_progress', messageId: 'm1', openId: 'u1',
      delegationProgress: { taskId: 'worker-1', backend: 'claude', phase: 'started' },
    })));

    expect(createDelegationProgressElements).not.toHaveBeenCalled();
    expect(mockFeishuHandler.updateStreamingMessage).not.toHaveBeenCalled();
  });

  it('should handle text chunk streaming with throttled updates', async () => {
    await server.start();
    const onStartStreaming = mockFeishuHandler.setOnStartStreaming.mock.calls[0][0];
    await onStartStreaming('m1', 'u1', 'f1', 'd1');

    const onConnection = mockWss.on.mock.calls.find(call => call[0] === 'connection')[1];
    const mockWs = { on: vi.fn(), send: vi.fn(), close: vi.fn(), readyState: WebSocket.OPEN };
    onConnection(mockWs, { socket: { remoteAddress: '1' } });
    
    const onMessage = mockWs.on.mock.calls.find(call => call[0] === 'message')[1];
    await onMessage(Buffer.from(JSON.stringify({ type: MessageType.BINDING_REQUEST, data: { deviceId: 'd1' } })));
    mockWs.send.mockClear();
    
    // First chunk - immediate update
    await onMessage(Buffer.from(JSON.stringify({
      type: 'stream', streamType: 'text', messageId: 'm1', openId: 'u1', chunk: 'h'
    })));
    expect(mockFeishuHandler.updateStreamingMessage).toHaveBeenCalledTimes(1);

    // Second chunk - within interval and length - no update
    await onMessage(Buffer.from(JSON.stringify({
      type: 'stream', streamType: 'text', messageId: 'm1', openId: 'u1', chunk: 'e'
    })));
    expect(mockFeishuHandler.updateStreamingMessage).toHaveBeenCalledTimes(1);

    // Advance time and send another - update
    vi.advanceTimersByTime(1000);
    await onMessage(Buffer.from(JSON.stringify({
      type: 'stream', streamType: 'text', messageId: 'm1', openId: 'u1', chunk: 'l'
    })));
    expect(mockFeishuHandler.updateStreamingMessage).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])('coalesces text while a patch is pending (queued: %s)', async (queued) => {
    await server.start();
    const onStartStreaming = mockFeishuHandler.setOnStartStreaming.mock.calls[0][0];
    await onStartStreaming('m1', 'u1', 'f1', 'd1');

    let resolveFirstUpdate: (() => void) | undefined;
    mockFeishuHandler.updateStreamingMessage
      .mockImplementationOnce(() => new Promise<void>((resolve) => { resolveFirstUpdate = resolve; }))
      .mockResolvedValue(undefined);

    const onConnection = mockWss.on.mock.calls.find(call => call[0] === 'connection')[1];
    const mockWs = { on: vi.fn(), send: vi.fn(), close: vi.fn(), readyState: WebSocket.OPEN };
    onConnection(mockWs, { socket: { remoteAddress: '1' } });
    const onMessage = mockWs.on.mock.calls.find(call => call[0] === 'message')[1];
    await onMessage(Buffer.from(JSON.stringify({ type: MessageType.BINDING_REQUEST, data: { deviceId: 'd1' } })));
    mockWs.send.mockClear();
    if (queued) {
      await onMessage(Buffer.from(JSON.stringify({ type: 'binding_request', data: { deviceId: 'd1' } })));
      await onMessage(Buffer.from(JSON.stringify({
        type: 'queue_started', messageId: 'm1', openId: 'u1', threadId: 'thread-1',
        queueStarted: { threadName: 'thread-2', backend: 'codex', cwd: '/workspace', preview: 'Task', remainingCount: 0 },
      })));
    }

    const firstUpdate = onMessage(Buffer.from(JSON.stringify({
      type: 'stream', streamType: 'text', messageId: 'm1', openId: 'u1', chunk: 'a'
    })));
    await vi.waitFor(() => expect(mockFeishuHandler.updateStreamingMessage).toHaveBeenCalledTimes(1));

    const deltaUpdates = Array.from({ length: 30 }, () => onMessage(Buffer.from(JSON.stringify({
      type: 'stream', streamType: 'text', messageId: 'm1', openId: 'u1', chunk: '0123456789'
    }))));
    await vi.advanceTimersByTimeAsync(0);

    expect(mockFeishuHandler.updateStreamingMessage).toHaveBeenCalledTimes(1);
    resolveFirstUpdate?.();
    await vi.advanceTimersByTimeAsync(0);
    await Promise.all([firstUpdate, ...deltaUpdates]);
    await onMessage(Buffer.from(JSON.stringify({ type: 'response', messageId: 'm1', openId: 'u1', success: true })));

    expect(mockFeishuHandler.updateStreamingMessage).toHaveBeenCalledTimes(2);
    const expectedText = 'a' + '0123456789'.repeat(30);
    expect(mockFeishuHandler.updateStreamingMessage.mock.calls[1][1])
      .toContainEqual(expect.objectContaining({ content: expectedText }));
    expect(mockFeishuHandler.finalizeStreamingMessage.mock.calls[0][1])
      .toContainEqual(expect.objectContaining({ content: expectedText }));
  });

  it('should handle finalize streaming message with error', async () => {
    await server.start();
    const onStartStreaming = mockFeishuHandler.setOnStartStreaming.mock.calls[0][0];
    await onStartStreaming('m1', 'u1', 'f1', 'd1');

    const onConnection = mockWss.on.mock.calls.find(call => call[0] === 'connection')[1];
    const mockWs = { on: vi.fn(), send: vi.fn(), close: vi.fn(), readyState: WebSocket.OPEN };
    onConnection(mockWs, { socket: { remoteAddress: '1' } });
    
    const onMessage = mockWs.on.mock.calls.find(call => call[0] === 'message')[1];
    await onMessage(Buffer.from(JSON.stringify({ type: MessageType.BINDING_REQUEST, data: { deviceId: 'd1' } })));
    mockWs.send.mockClear();
    await onMessage(Buffer.from(JSON.stringify({
      type: MessageType.RESPONSE,
      messageId: 'm1',
      openId: 'u1',
      success: false,
      error: 'Something went wrong'
    })));
    
    expect(mockFeishuHandler.finalizeStreamingMessage).toHaveBeenCalledWith(
      'f1',
      expect.arrayContaining([expect.objectContaining({ content: expect.stringContaining('Something went wrong') })]),
      undefined,
      'u1',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      expect.objectContaining({ onDelivered: expect.any(Function) })
    );
  });

  it('should handle finalize streaming message without feishuMessageId', async () => {
    await server.start();
    const onStartStreaming = mockFeishuHandler.setOnStartStreaming.mock.calls[0][0];
    await onStartStreaming('m1', 'u1', null, 'd1'); // No feishuMessageId

    const onConnection = mockWss.on.mock.calls.find(call => call[0] === 'connection')[1];
    const mockWs = { on: vi.fn(), send: vi.fn(), close: vi.fn(), readyState: WebSocket.OPEN };
    onConnection(mockWs, { socket: { remoteAddress: '1' } });
    
    const onMessage = mockWs.on.mock.calls.find(call => call[0] === 'message')[1];
    await onMessage(Buffer.from(JSON.stringify({ type: MessageType.BINDING_REQUEST, data: { deviceId: 'd1' } })));
    mockWs.send.mockClear();
    await onMessage(Buffer.from(JSON.stringify({
      type: MessageType.RESPONSE,
      messageId: 'm1',
      openId: 'u1',
      success: true,
      output: 'done'
    })));
    
    expect(mockFeishuHandler.finalizeStreamingMessage).not.toHaveBeenCalled();
  });

  it('should handle response when no streaming session exists', async () => {
    await server.start();
    const onConnection = mockWss.on.mock.calls.find(call => call[0] === 'connection')[1];
    const mockWs = { on: vi.fn(), send: vi.fn(), close: vi.fn(), readyState: WebSocket.OPEN };
    onConnection(mockWs, { socket: { remoteAddress: '1' } });
    
    const onMessage = mockWs.on.mock.calls.find(call => call[0] === 'message')[1];
    await onMessage(Buffer.from(JSON.stringify({ type: MessageType.BINDING_REQUEST, data: { deviceId: 'd1' } })));
    mockWs.send.mockClear();
    
    // Case 1: Success
    await onMessage(Buffer.from(JSON.stringify({
      type: MessageType.RESPONSE,
      messageId: 'm_none',
      openId: 'u1',
      success: true,
      output: 'completed'
    })));
    expect(mockFeishuHandler.sendMessage).toHaveBeenCalledWith('u1', 'Device: d1\n\ncompleted');

    // Case 2: Failure
    await onMessage(Buffer.from(JSON.stringify({
      type: MessageType.RESPONSE,
      messageId: 'm_none_err',
      openId: 'u1',
      success: false,
      error: 'failed'
    })));
    expect(mockFeishuHandler.sendMessage).toHaveBeenCalledWith('u1', expect.stringContaining('failed'));
  });

  it('should handle Feishu start failed', async () => {
    mockFeishuHandler.start.mockRejectedValue(new Error('Feishu start failed'));
    await server.start();
    expect(mockFeishuHandler.start).toHaveBeenCalled();
    // Should continue without crashing
  });

  it('should report stop errors after completing remaining cleanup', async () => {
    await server.start();
    mockFeishuHandler.stop.mockRejectedValue(new Error('Feishu stop failed'));
    mockHttpServer.close.mockImplementation((cb) => cb(new Error('HTTP close failed')));

    await expect(server.stop()).rejects.toThrow('Feishu stop failed');
    expect(mockHttpServer.close).toHaveBeenCalledOnce();
  });


  it('should handle health check route', async () => {
    // Find the health check route handler
    const healthRoute = mockRouter.get.mock.calls.find(call => call[0] === '/health')[1];
    const ctx = { body: {} } as any;
    healthRoute(ctx);
    
    expect(ctx.body).toHaveProperty('status', 'ok');
    expect(ctx.body).toHaveProperty('connections');
  });

  it('should handle version API route', async () => {
    const versionRoute = mockRouter.get.mock.calls.find(call => call[0] === '/api/version')[1];
    const ctx = { body: {} } as any;
    versionRoute(ctx);
    
    expect(ctx.body).toEqual({
      success: true,
      version: ROUTER_VERSION,
      protocolVersion: PROTOCOL_VERSION,
      minSupportedCliVersion: MIN_SUPPORTED_CLI_VERSION,
    });
  });

  it('should handle bind request route', async () => {
    const bindRoute = mockRouter.post.mock.calls.find(call => call[0] === '/api/bind/request')[1];
    const ctx = {
      request: {
        body: { deviceId: 'device-1', deviceName: 'My Device' }
      },
      body: {}
    } as any;
    
    await bindRoute(ctx);
    expect(mockBindingManager.generateBindingCode).toHaveBeenCalledWith('device-1', 'My Device');
    expect(ctx.body.success).toBe(true);
    expect(ctx.body).toHaveProperty('bindingCode', '123456');
  });

  it('should handle bind request route error when deviceId is missing', async () => {
    const bindRoute = mockRouter.post.mock.calls.find(call => call[0] === '/api/bind/request')[1];
    const ctx = {
      request: { body: {} },
      body: {},
      status: 0
    } as any;
    
    await bindRoute(ctx);
    expect(ctx.status).toBe(400);
    expect(ctx.body.success).toBe(false);
  });

  it('does not expose an unauthenticated HTTP card callback', () => {
    expect(mockRouter.post.mock.calls.some(call => call[0] === '/api/feishu/card-callback')).toBe(false);
    expect(mockFeishuHandler.handleCardAction).not.toHaveBeenCalled();
  });

  it('should handle WebSocket connection', async () => {
    await server.start();
    const onConnection = mockWss.on.mock.calls.find(call => call[0] === 'connection')[1];
    
    const mockWs = {
      on: vi.fn(),
      send: vi.fn(),
      close: vi.fn(),
    };
    const mockReq = { socket: { remoteAddress: '127.0.0.1' } };
    
    onConnection(mockWs, mockReq);
    expect(mockWs.on).toHaveBeenCalledWith('message', expect.any(Function));
    expect(mockWs.on).toHaveBeenCalledWith('close', expect.any(Function));
  });

  it('should handle WebSocket HEARTBEAT', async () => {
    await server.start();
    const onConnection = mockWss.on.mock.calls.find(call => call[0] === 'connection')[1];
    const mockWs = { on: vi.fn(), send: vi.fn(), close: vi.fn(), readyState: WebSocket.OPEN };
    onConnection(mockWs, { socket: { remoteAddress: '1' } });
    
    // First bind to set deviceId
    const onMessage = mockWs.on.mock.calls.find(call => call[0] === 'message')[1];
    await onMessage(Buffer.from(JSON.stringify({
      type: MessageType.BINDING_REQUEST,
      messageId: 'm1',
      data: { deviceId: 'd1' }
    })));

    await onMessage(Buffer.from(JSON.stringify({
      type: MessageType.HEARTBEAT,
      messageId: 'm2'
    })));
    
    expect(mockConnectionHub.updateLastActive).toHaveBeenCalledWith('d1');
    expect(mockWs.send).toHaveBeenCalledWith(expect.stringContaining('heartbeat'));
  });

  it('should handle WebSocket RESPONSE', async () => {
    await server.start();
    const onConnection = mockWss.on.mock.calls.find(call => call[0] === 'connection')[1];
    const mockWs = { on: vi.fn(), send: vi.fn(), close: vi.fn(), readyState: WebSocket.OPEN };
    onConnection(mockWs, { socket: { remoteAddress: '1' } });
    
    const onMessage = mockWs.on.mock.calls.find(call => call[0] === 'message')[1];
    await onMessage(Buffer.from(JSON.stringify({ type: MessageType.BINDING_REQUEST, data: { deviceId: 'd1' } })));
    mockWs.send.mockClear();
    await onMessage(Buffer.from(JSON.stringify({
      type: MessageType.RESPONSE,
      messageId: 'm1',
      openId: 'u1',
      success: true,
      output: 'done'
    })));
    
    expect(mockFeishuHandler.sendMessage).toHaveBeenCalledWith('u1', 'Device: d1\n\ndone');
  });

  it('should handle WebSocket stream text', async () => {
    await server.start();
    const onConnection = mockWss.on.mock.calls.find(call => call[0] === 'connection')[1];
    const mockWs = { on: vi.fn(), send: vi.fn(), close: vi.fn(), readyState: WebSocket.OPEN };
    onConnection(mockWs, { socket: { remoteAddress: '1' } });
    
    // First register streaming session via callback
    const onStartStreaming = mockFeishuHandler.setOnStartStreaming.mock.calls[0][0];
    await onStartStreaming('m1', 'u1', 'f1', 'd1');

    const onMessage = mockWs.on.mock.calls.find(call => call[0] === 'message')[1];
    await onMessage(Buffer.from(JSON.stringify({ type: MessageType.BINDING_REQUEST, data: { deviceId: 'd1' } })));
    mockWs.send.mockClear();
    await onMessage(Buffer.from(JSON.stringify({
      type: 'stream',
      streamType: 'text',
      messageId: 'm1',
      openId: 'u1',
      chunk: 'hello'
    })));
    
    // First chunk should trigger update
    expect(mockFeishuHandler.updateStreamingMessage).toHaveBeenCalled();
  });

  it('keeps streaming after a Bash event without command arguments', async () => {
    const formatter = await vi.importActual<typeof import('../src/utils/ToolFormatter')>('../src/utils/ToolFormatter');
    vi.mocked(createToolUseElement)
      .mockImplementationOnce(formatter.createToolUseElement)
      .mockImplementationOnce(formatter.createToolUseElement);
    vi.mocked(createToolResultElement).mockImplementationOnce(formatter.createToolResultElement);
    await server.start();
    const onConnection = mockWss.on.mock.calls.find(call => call[0] === 'connection')[1];
    const mockWs = { on: vi.fn(), send: vi.fn(), close: vi.fn(), readyState: WebSocket.OPEN };
    onConnection(mockWs, { socket: { remoteAddress: '1' } });
    
    const onStartStreaming = mockFeishuHandler.setOnStartStreaming.mock.calls[0][0];
    await onStartStreaming('m1', 'u1', 'f1', 'd1');

    const onMessage = mockWs.on.mock.calls.find(call => call[0] === 'message')[1];
    await onMessage(Buffer.from(JSON.stringify({ type: MessageType.BINDING_REQUEST, data: { deviceId: 'd1' } })));
    mockWs.send.mockClear();
    await onMessage(Buffer.from(JSON.stringify({
      type: 'stream',
      streamType: 'tool_use',
      messageId: 'm1',
      openId: 'u1',
      toolUse: { name: 'Bash', id: 'partial-tool', input: { description: 'Waiting for command arguments' } }
    })));

    expect(mockFeishuHandler.updateStreamingMessage).toHaveBeenCalled();
    const partialElements = mockFeishuHandler.updateStreamingMessage.mock.lastCall[1];
    expect(JSON.stringify(partialElements)).toContain('Waiting for command arguments');

    await onMessage(Buffer.from(JSON.stringify({
      type: 'stream', streamType: 'tool_use', messageId: 'm1', openId: 'u1',
      toolUse: { name: 'Bash', id: 'complete-tool', input: { command: 'echo recovered' } },
    })));
    await onMessage(Buffer.from(JSON.stringify({
      type: 'stream', streamType: 'tool_result', messageId: 'm1', openId: 'u1',
      toolResult: { tool_use_id: 'complete-tool', content: 'recovered', is_error: false },
    })));
    await onMessage(Buffer.from(JSON.stringify({ type: 'response', messageId: 'm1', openId: 'u1', success: true })));

    const elements = mockFeishuHandler.finalizeStreamingMessage.mock.lastCall[1];
    const rendered = JSON.stringify(elements);
    expect(rendered).toContain('Waiting for command arguments');
    expect(rendered).toContain('echo recovered');
    expect(rendered).toContain('**Status:** Succeeded');
    expect(console.error).not.toHaveBeenCalledWith('Error processing message:', expect.anything());
  });

  it('should handle WebSocket stream tool_result', async () => {
    await server.start();
    const onConnection = mockWss.on.mock.calls.find(call => call[0] === 'connection')[1];
    const mockWs = { on: vi.fn(), send: vi.fn(), close: vi.fn(), readyState: WebSocket.OPEN };
    onConnection(mockWs, { socket: { remoteAddress: '1' } });
    
    const onStartStreaming = mockFeishuHandler.setOnStartStreaming.mock.calls[0][0];
    await onStartStreaming('m1', 'u1', 'f1', 'd1');

    const onMessage = mockWs.on.mock.calls.find(call => call[0] === 'message')[1];
    await onMessage(Buffer.from(JSON.stringify({ type: MessageType.BINDING_REQUEST, data: { deviceId: 'd1' } })));
    mockWs.send.mockClear();
    await onMessage(Buffer.from(JSON.stringify({
      type: 'stream',
      streamType: 'tool_result',
      messageId: 'm1',
      openId: 'u1',
      toolResult: { tool_use_id: '1', content: 'res', is_error: false }
    })));
    
    expect(mockFeishuHandler.updateStreamingMessage).toHaveBeenCalled();
  });

  it('renders a redaction notice after preceding text without exposing encrypted content', async () => {
    await server.start();
    const onConnection = mockWss.on.mock.calls.find(call => call[0] === 'connection')[1];
    const mockWs = { on: vi.fn(), send: vi.fn(), close: vi.fn(), readyState: WebSocket.OPEN };
    onConnection(mockWs, { socket: { remoteAddress: '1' } });
    
    const onStartStreaming = mockFeishuHandler.setOnStartStreaming.mock.calls[0][0];
    await onStartStreaming('m1', 'u1', 'f1', 'd1');

    const onMessage = mockWs.on.mock.calls.find(call => call[0] === 'message')[1];
    await onMessage(Buffer.from(JSON.stringify({ type: MessageType.BINDING_REQUEST, data: { deviceId: 'd1' } })));
    mockWs.send.mockClear();
    await onMessage(Buffer.from(JSON.stringify({
      type: 'stream', streamType: 'text', messageId: 'm1', openId: 'u1', chunk: 'Visible answer',
    })));
    await onMessage(Buffer.from(JSON.stringify({
      type: 'stream',
      streamType: 'redacted_thinking',
      messageId: 'm1',
      openId: 'u1',
      chunk: 'ENCRYPTED_REASONING'
    })));

    expect(mockFeishuHandler.updateStreamingMessage).toHaveBeenLastCalledWith(
      'f1', [{ tag: 'markdown', content: 'Visible answer' }, { tag: 'hr' },
        { tag: 'markdown', content: expect.stringMatching(/reasoning.*filtered/i) }], 'u1', undefined, undefined, undefined, expect.any(Function),
    );
    expect(JSON.stringify(mockFeishuHandler.updateStreamingMessage.mock.calls)).not.toContain('ENCRYPTED_REASONING');
  });

  it('should handle WebSocket stream plan_mode', async () => {
    await server.start();
    const onConnection = mockWss.on.mock.calls.find(call => call[0] === 'connection')[1];
    const mockWs = { on: vi.fn(), send: vi.fn(), close: vi.fn(), readyState: WebSocket.OPEN };
    onConnection(mockWs, { socket: { remoteAddress: '1' } });
    
    const onStartStreaming = mockFeishuHandler.setOnStartStreaming.mock.calls[0][0];
    await onStartStreaming('m1', 'u1', 'f1', 'd1');

    const onMessage = mockWs.on.mock.calls.find(call => call[0] === 'message')[1];
    await onMessage(Buffer.from(JSON.stringify({ type: MessageType.BINDING_REQUEST, data: { deviceId: 'd1' } })));
    mockWs.send.mockClear();
    await onMessage(Buffer.from(JSON.stringify({
      type: 'stream',
      streamType: 'plan_mode',
      messageId: 'm1',
      openId: 'u1',
      planContent: 'my plan'
    })));

    const [cardId, elements, recipient] = mockFeishuHandler.updateStreamingMessage.mock.lastCall;
    expect([cardId, recipient]).toEqual(['f1', 'u1']);
    expect(elements).toContainEqual(expect.objectContaining({
      tag: 'collapsible_panel', expanded: true, elements: [{ tag: 'markdown', content: 'my plan' }],
    }));
  });

  it('should upload and render WebSocket stream images', async () => {
    await server.start();
    const onConnection = mockWss.on.mock.calls.find(call => call[0] === 'connection')[1];
    const mockWs = { on: vi.fn(), send: vi.fn(), close: vi.fn(), readyState: WebSocket.OPEN };
    onConnection(mockWs, { socket: { remoteAddress: '1' } });

    const onStartStreaming = mockFeishuHandler.setOnStartStreaming.mock.calls[0][0];
    await onStartStreaming('m1', 'u1', 'f1', 'd1');

    const onMessage = mockWs.on.mock.calls.find(call => call[0] === 'message')[1];
    await onMessage(Buffer.from(JSON.stringify({ type: MessageType.BINDING_REQUEST, data: { deviceId: 'd1' } })));
    mockWs.send.mockClear();
    await onMessage(Buffer.from(JSON.stringify({
      type: 'stream',
      streamType: 'image',
      messageId: 'm1',
      openId: 'u1',
      image: { type: 'image', data: Buffer.from('image-data').toString('base64'), mimeType: 'image/png' },
    })));

    expect(mockFeishuHandler.uploadImage).toHaveBeenCalledWith(Buffer.from('image-data').toString('base64'), 'image/png');
    expect(mockFeishuHandler.updateStreamingMessage).toHaveBeenCalled();
  });

  it('should handle finalize streaming message on response', async () => {
    await server.start();
    const onConnection = mockWss.on.mock.calls.find(call => call[0] === 'connection')[1];
    const mockWs = { on: vi.fn(), send: vi.fn(), close: vi.fn(), readyState: WebSocket.OPEN };
    onConnection(mockWs, { socket: { remoteAddress: '1' } });
    
    const onStartStreaming = mockFeishuHandler.setOnStartStreaming.mock.calls[0][0];
    await onStartStreaming('m1', 'u1', 'f1', 'd1');

    const onMessage = mockWs.on.mock.calls.find(call => call[0] === 'message')[1];
    await onMessage(Buffer.from(JSON.stringify({ type: MessageType.BINDING_REQUEST, data: { deviceId: 'd1' } })));
    mockWs.send.mockClear();
    await onMessage(Buffer.from(JSON.stringify({
      type: MessageType.RESPONSE,
      messageId: 'm1',
      openId: 'u1',
      success: true,
      output: 'final'
    })));
    
    expect(mockFeishuHandler.finalizeStreamingMessage).toHaveBeenCalled();
  });

  it('should handle WebSocket NOTIFICATION', async () => {
    await server.start();
    const onConnection = mockWss.on.mock.calls.find(call => call[0] === 'connection')[1];
    const mockWs = { on: vi.fn(), send: vi.fn(), close: vi.fn(), readyState: WebSocket.OPEN };
    onConnection(mockWs, { socket: { remoteAddress: '1' } });
    
    const onMessage = mockWs.on.mock.calls.find(call => call[0] === 'message')[1];
    await onMessage(Buffer.from(JSON.stringify({ type: MessageType.BINDING_REQUEST, data: { deviceId: 'd1' } })));
    mockWs.send.mockClear();
    await onMessage(Buffer.from(JSON.stringify({
      type: MessageType.NOTIFICATION,
      openId: 'u1',
      title: '🔒 Auth Required',
      message: 'Please authorize'
    })));
    
    expect(mockFeishuHandler.sendMessage).toHaveBeenCalledWith('u1', expect.stringContaining('Auth Required'));
  });

  it('should handle WebSocket close', async () => {
    await server.start();
    const onConnection = mockWss.on.mock.calls.find(call => call[0] === 'connection')[1];
    const mockWs = { on: vi.fn(), send: vi.fn(), close: vi.fn(), readyState: WebSocket.OPEN };
    onConnection(mockWs, { socket: { remoteAddress: '1' } });
    
    // Bind to set deviceId
    const onMessage = mockWs.on.mock.calls.find(call => call[0] === 'message')[1];
    await onMessage(Buffer.from(JSON.stringify({
      type: MessageType.BINDING_REQUEST,
      messageId: 'm1',
      data: { deviceId: 'd1' }
    })));

    const onClose = mockWs.on.mock.calls.find(call => call[0] === 'close')[1];
    onClose();
    
    expect(mockConnectionHub.unregisterConnection).toHaveBeenCalledWith('d1', mockWs);
  });

  it('should stop the server gracefully', async () => {
    await server.start();
    await server.stop();

    expect(mockFeishuHandler.stop).toHaveBeenCalled();
    expect(mockConnectionHub.closeAllConnections).toHaveBeenCalled();
    expect(mockWss.close).toHaveBeenCalled();
    expect(mockHttpServer.close).toHaveBeenCalled();
  });

  it('drains storage before slow card cleanup and reports failure after closing resources', async () => {
    await server.start();
    let releaseTips!: () => void;
    const slowTips = new Promise<void>(resolve => { releaseTips = resolve; });
    const tipsStop = vi.spyOn((server as any).tips, 'stop').mockImplementation(() => slowTips);
    store.flush.mockRejectedValueOnce(new Error('Synthetic uncertain storage flush'));
    const stopping = server.stop();
    await vi.advanceTimersByTimeAsync(0);

    expect(store.flush).toHaveBeenCalledOnce();
    expect(tipsStop).toHaveBeenCalledOnce();
    expect(mockFeishuHandler.stop).not.toHaveBeenCalled();
    releaseTips();
    await expect(stopping).rejects.toThrow('uncertain storage flush');
    expect(mockFeishuHandler.stop).toHaveBeenCalledOnce();
    expect(mockConnectionHub.closeAllConnections).toHaveBeenCalledOnce();
    expect(mockWss.close).toHaveBeenCalledOnce();
    expect(mockHttpServer.close).toHaveBeenCalledOnce();
  });

  it('propagates Feishu shutdown failure without skipping socket cleanup', async () => {
    await server.start();
    mockFeishuHandler.stop.mockRejectedValueOnce(new Error('Synthetic handler flush failure'));
    await expect(server.stop()).rejects.toThrow('handler flush failure');
    expect(mockConnectionHub.closeAllConnections).toHaveBeenCalledOnce();
    expect(mockWss.close).toHaveBeenCalledOnce();
    expect(mockHttpServer.close).toHaveBeenCalledOnce();
  });

  it('expires stale stream reply routes during heartbeat cleanup while keeping recent routes', async () => {
    await server.start();
    const start = mockFeishuHandler.setOnStartStreaming.mock.calls[0][0];
    const resolve = mockFeishuHandler.setOnResolveThread.mock.calls[0][0];
    await start('old-task', 'u1', 'old-card', 'd1', 'old-thread');
    const admitted = Date.now();
    vi.setSystemTime(admitted + 29 * 60_000);
    await start('new-task', 'u1', 'new-card', 'd1', 'new-thread');
    expect(await resolve('old-card', 'u1')).toEqual({ deviceId: 'd1', threadId: 'old-thread' });
    vi.setSystemTime(admitted + 31 * 60_000);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(mockConnectionHub.cleanupStaleConnections).toHaveBeenCalled();
    expect(await resolve('old-card', 'u1')).toBeUndefined();
    expect(await resolve('new-card', 'u1')).toEqual({ deviceId: 'd1', threadId: 'new-thread' });
  });

  it('should trigger update when enough characters are accumulated', async () => {
    await server.start();
    const onStartStreaming = mockFeishuHandler.setOnStartStreaming.mock.calls[0][0];
    await onStartStreaming('m1', 'u1', 'f1', 'd1');

    const onConnection = mockWss.on.mock.calls.find(call => call[0] === 'connection')[1];
    const mockWs = { on: vi.fn(), send: vi.fn(), close: vi.fn(), readyState: WebSocket.OPEN };
    onConnection(mockWs, { socket: { remoteAddress: '1' } });
    
    const onMessage = mockWs.on.mock.calls.find(call => call[0] === 'message')[1];
    await onMessage(Buffer.from(JSON.stringify({ type: MessageType.BINDING_REQUEST, data: { deviceId: 'd1' } })));
    mockWs.send.mockClear();
    
    // First chunk - immediate update (1 char)
    await onMessage(Buffer.from(JSON.stringify({
      type: 'stream', streamType: 'text', messageId: 'm1', openId: 'u1', chunk: '0'
    })));
    expect(mockFeishuHandler.updateStreamingMessage).toHaveBeenCalledTimes(1);

    // Send 10 more chars - should update after 10 new characters
    await onMessage(Buffer.from(JSON.stringify({
      type: 'stream', streamType: 'text', messageId: 'm1', openId: 'u1', chunk: '1234567890'
    })));
    expect(mockFeishuHandler.updateStreamingMessage).toHaveBeenCalledTimes(2);
  });


  it('should handle Koa error middleware', async () => {
    const errorMiddleware = mockKoa.use.mock.calls[2][0]; // Error handler follows admission and body parsing
    const ctx = { status: 0, body: {} } as any;
    const next = vi.fn().mockRejectedValue(new Error('Test error'));
    
    await errorMiddleware(ctx, next);
    
    expect(ctx.status).toBe(500);
    expect(ctx.body.success).toBe(false);
  });

  it('should handle Koa logging middleware', async () => {
    const logMiddleware = mockKoa.use.mock.calls[3][0]; // Logging follows the error handler
    const ctx = { method: 'GET', url: '/test', status: 200 } as any;
    const next = vi.fn().mockResolvedValue(undefined);
    
    await logMiddleware(ctx, next);
    
    expect(next).toHaveBeenCalled();
  });

  it('should get stats', () => {
    server.getStats();
    expect(mockConnectionHub.getConnectionStats).toHaveBeenCalled();
  });

  describe('settings cards', () => {
    const settingsMenu = {
      snapshotId: 'snap-1', kind: 'backend', threadId: 'thread-1', threadName: 'default',
      coordinatorBackend: 'claude', targetBackend: 'claude',
      backends: [
        { value: 'claude', label: 'Claude Code', installed: true },
        { value: 'codex', label: 'Codex CLI', installed: true },
        { value: 'pi', label: 'Pi', installed: false, reason: 'Executable is missing' },
      ],
      choices: [], effectiveSource: 'configured', supportsReset: false,
      busy: false, expiresAt: Date.now() + 60_000,
    };

    async function connect(capabilities: Record<string, boolean> = {}) {
      mockBindingManager.getDeviceBinding.mockResolvedValue({ openId: 'owner' });
      await server.start();
      const onConnection = mockWss.on.mock.calls.find((call: any[]) => call[0] === 'connection')[1];
      const ws = { on: vi.fn(), send: vi.fn(), close: vi.fn(), readyState: WebSocket.OPEN };
      onConnection(ws, { socket: { remoteAddress: '127.0.0.1' } });
      const receive = ws.on.mock.calls.find((call: any[]) => call[0] === 'message')[1];
      const send = (message: any) => receive(Buffer.from(JSON.stringify(message)));
      await send({ type: 'binding_request', data: { deviceId: 'device-1', capabilities } });
      const reply = JSON.parse(ws.send.mock.calls[0][0]);
      const onClose = ws.on.mock.calls.find((call: any[]) => call[0] === 'close')?.[1];
      return { send, reply, onClose, ws };
    }

    async function respondWithMenu(send: (message: any) => Promise<void>, menu: any) {
      const onStartStreaming = mockFeishuHandler.setOnStartStreaming.mock.calls[0][0];
      await onStartStreaming('m-settings', 'owner', 'feishu-card-1', 'device-1', 'thread-1', undefined, undefined, 'default');
      await send({
        type: MessageType.RESPONSE, messageId: 'm-settings', openId: 'owner', threadId: 'thread-1',
        success: true, output: 'Backend list fallback text', settingsMenu: menu,
      });
    }

    it('negotiates the settingsCards capability only when requested', async () => {
      const capable = await connect({ settingsCards: true });
      expect(capable.reply.data.capabilities?.settingsCards).toBe(true);
      const legacy = await connect();
      expect(legacy.reply.data.capabilities?.settingsCards).toBeUndefined();
    });

    it.each([
      { settingsCards: true, modelSpeedSettings: true, enabled: true },
      { settingsCards: true, modelSpeedSettings: false, enabled: false },
      { settingsCards: false, modelSpeedSettings: true, enabled: false },
    ])('negotiates model speed independently from legacy settings ($enabled)', async ({ settingsCards, modelSpeedSettings, enabled }) => {
      const { reply } = await connect({ settingsCards, modelSpeedSettings });
      expect(reply.data.capabilities?.modelSpeedSettings).toBe(enabled ? true : undefined);
      expect((server as any).settingsConnections.get('device-1')?.('speed')).toBe(enabled ? true : settingsCards ? false : undefined);
    });

    it.each([
      { settingsCards: true, delegationCards: true, enabled: true },
      { settingsCards: true, delegationCards: false, enabled: false },
      { settingsCards: false, delegationCards: true, enabled: false },
    ])('gates delegation menus independently from older settings cards ($enabled)', async ({ settingsCards, delegationCards, enabled }) => {
      mockFeishuHandler.finalizeStreamingMessage.mockImplementation(async (...args: any[]) => {
        args[11]?.onDelivered?.(['feishu-card-1']); return true;
      });
      const { send, reply } = await connect({ settingsCards, delegationCards });
      expect(reply.data.capabilities?.delegationCards).toBe(enabled ? true : undefined);
      await respondWithMenu(send, { ...settingsMenu, kind: 'delegation', configuredValue: 'on', effectiveValue: 'on',
        choices: [{ value: 'on', label: 'On' }, { value: 'off', label: 'Off' }] });
      const call = mockFeishuHandler.finalizeStreamingMessage.mock.calls.at(-1);
      expect(call[11]?.bare).toBe(enabled ? true : undefined);
      if (enabled) {
        expect(JSON.stringify(call[1])).toContain('Backend availability');
        const state = [...(server as any).settingsCards['menus'].values()][0] as any;
        expect(state.menu.kind).toBe('delegation');
        expect(state.cards.has('feishu-card-1')).toBe(true);
      } else expect(JSON.stringify(call[1])).not.toContain('"action":"settings"');
    });

    it('renders a capable CLI settings menu as a bare card bound to the delivered card', async () => {
      mockFeishuHandler.finalizeStreamingMessage.mockImplementation(
        async (_id: string, _elements: any[], _s: any, _o: any, _c: any, _t: any, _th: any, _r: any, _q: any, _m: any, _ok: boolean, options: any) => {
          options?.onDelivered?.(['feishu-card-1']);
          return true;
        });
      const { send } = await connect({ settingsCards: true });
      await respondWithMenu(send, settingsMenu);
      const call = mockFeishuHandler.finalizeStreamingMessage.mock.calls.at(-1);
      expect(call[0]).toBe('feishu-card-1');
      const options = call[11];
      expect(options?.bare).toBe(true);
      const json = JSON.stringify(call[1]);
      // The full text catalog is only an old-peer/delivery fallback, not a
      // duplicate unpaginated list inside the interactive card.
      expect(json).not.toContain('Backend list fallback text');
      expect(json).toContain('"action":"settings"');
      expect(json).toContain('Executable is missing');
      // The menu is registered against the original thread/device/request.
      const state = [...(server as any).settingsCards['menus'].values()][0] as any;
      expect(state.menu.threadId).toBe('thread-1');
      expect(state.deviceId).toBe('device-1');
      expect([...state.cards]).toEqual(['feishu-card-1']);
    });

    it('keeps plain text finalization for a CLI without the capability or with an invalid menu', async () => {
      const legacy = await connect();
      await respondWithMenu(legacy.send, settingsMenu);
      let call = mockFeishuHandler.finalizeStreamingMessage.mock.calls.at(-1);
      expect(call[11]?.bare).toBeUndefined();
      expect(JSON.stringify(call[1])).toContain('Backend list fallback text');

      const capable = await connect({ settingsCards: true });
      await respondWithMenu(capable.send, { ...settingsMenu, kind: 'nope' });
      call = mockFeishuHandler.finalizeStreamingMessage.mock.calls.at(-1);
      expect(call[11]?.bare).toBeUndefined();

      // A menu naming a different thread must not bind to this request's card.
      await respondWithMenu(capable.send, { ...settingsMenu, threadId: 'thread-2' });
      call = mockFeishuHandler.finalizeStreamingMessage.mock.calls.at(-1);
      expect(call[11]?.bare).toBeUndefined();
      expect([...((server as any).settingsCards['menus'].values())].every((state: any) => state.menu.threadId !== 'thread-2')).toBe(true);
    });

    it('falls back to honest text when the settings card cannot be delivered', async () => {
      mockFeishuHandler.finalizeStreamingMessage.mockResolvedValue(false);
      const { send } = await connect({ settingsCards: true });
      await respondWithMenu(send, settingsMenu);
      expect(mockFeishuHandler.sendMessage).toHaveBeenCalledWith('owner', 'device-1 / default\n\nBackend list fallback text');
    });

    it('routes settings_result only for capable connections', async () => {
      const resolve = vi.spyOn((server as any).settingsCards, 'resolve');
      const capable = await connect({ settingsCards: true });
      await capable.send({ type: 'settings_result', messageId: 'x', openId: 'owner', threadId: 'thread-1', snapshotId: 'snap-1', success: true, timestamp: Date.now() });
      expect(resolve).toHaveBeenCalledTimes(1);
      const legacy = await connect();
      await legacy.send({ type: 'settings_result', messageId: 'x', openId: 'owner', threadId: 'thread-1', snapshotId: 'snap-1', success: true, timestamp: Date.now() });
      expect(resolve).toHaveBeenCalledTimes(1);
    });

    it('ignores settings acknowledgements from a replaced connection', async () => {
      const resolve = vi.spyOn((server as any).settingsCards, 'resolve');
      const old = await connect({ settingsCards: true });
      const current = await connect({ settingsCards: true });
      mockConnectionHub.isCurrentConnection.mockImplementation((_device: string, ws: unknown) => ws === current.ws);
      const result = { type: 'settings_result', messageId: 'request-1', openId: 'owner',
        threadId: 'thread-1', snapshotId: 'snap-1', success: true, timestamp: Date.now() };
      await old.send(result);
      expect(resolve).not.toHaveBeenCalled();
      await current.send(result);
      expect(resolve).toHaveBeenCalledTimes(1);
    });

    it('clears settings bindings on disconnect', async () => {
      const { onClose } = await connect({ settingsCards: true });
      expect((server as any).settingsConnections.has('device-1')).toBe(true);
      onClose();
      expect((server as any).settingsConnections.has('device-1')).toBe(false);
    });
  });
});
