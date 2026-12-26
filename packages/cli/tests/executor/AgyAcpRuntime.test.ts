import { imageSamples } from '../fixtures/imageSamples';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs/promises';
import { createHash, randomUUID } from 'crypto';
import type { ExecuteOptions } from '../../src/executor/IExecutor';
import fsSync from 'fs';
import { workerBoundary } from '../../src/executor/agy/AgyWorkerAbortHistory';
import { AgyAcpRuntime } from '../../src/executor/agy/AgyAcpRuntime';
import { AcpResponseError, type AcpSessionSetup } from '../../src/executor/acp/AcpClient';
import os from 'os';
import path from 'path';
import { pathToFileURL } from 'url';
import type { AcpEventCallbacks } from '../../src/executor/acp/AcpClient';
import type { HookPayload } from '../../src/scheduling/agy/AgySessionSchedules';
import { AgyManualResumeScheduleSkip, type NativeScheduleEvent } from '../../src/scheduling/types';
import type { TranscriptRecord } from '../../src/scheduling/agy/transcript';
import { NOTIFICATION_PREFIX, parseTranscript } from '../../src/scheduling/agy/transcript';
import { createExecutor } from '../../src/executor';
import { AgyExecutor } from '../../src/executor/AgyExecutor';
import { crashAgyOverlay } from '../scheduling/agyHookCrashFixture';
import { deniedScheduleHistory, backgroundPreview, previewManagementHistory, completedManagementHistory, unknownToolHistory, created, syntheticHistory } from './agyRecoveredHistoryFixture';
import { DirectoryGuard } from '../../src/security/DirectoryGuard';
import { MessageHandler } from '../../src/client/MessageHandler';
import { ThreadExecutorPool } from '../../src/thread/ThreadExecutorPool';
import { FeishuLongConnHandler } from '../../../router/src/feishu/FeishuLongConnHandler';
import { BindingManager } from '../../../router/src/binding/BindingManager';
import { JsonStore } from '../../../router/src/storage/JsonStore';
import { ThreadManager } from '../../src/thread/ThreadManager';

const native = vi.hoisted(() => ({
  failSpawn: false, duringInitialize: undefined as (() => Promise<void>) | undefined,
  clients: [] as any[], accept: undefined as any, fault: undefined as any,
  restore: vi.fn(async () => {}), configure: vi.fn(async () => {}), bind: vi.fn(),
  settingFailure: false, settingError: undefined as Error | undefined,
  settingWait: undefined as Promise<void> | undefined, sessionId: 'synthetic-session',
  duringLoad: undefined as (() => Promise<void>) | undefined, realHooks: false, nativeAvailable: true, exitConfirmed: true, home: '', initializeWait: undefined as Promise<void> | undefined,
  loadedRows: undefined as TranscriptRecord[] | undefined, agentVersion: undefined as string | undefined,
  confirmTranscript: vi.fn(async (_records: TranscriptRecord[]) => true),
}));
const legacyModelCatalog = vi.hoisted(() => vi.fn(() => ''));
vi.mock('child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('child_process')>();
  return { ...actual, execFileSync: (...args: Parameters<typeof actual.execFileSync>) =>
    args[0] === 'agy' && Array.isArray(args[1]) && args[1][0] === 'models' ? legacyModelCatalog() : actual.execFileSync(...args) };
});
vi.mock('os', async importOriginal => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, homedir: () => native.home, default: { ...actual, homedir: () => native.home } };
});
vi.mock('../../src/native/NativeBindings', () => ({ nativeBindings: () => {
  if (!native.nativeAvailable) throw new Error('Synthetic helper unavailable');
  return { readChunk: () => {}, openOutputChild: () => {} };
} }));
vi.mock('../../src/scheduling/agy/AgyHookRelay', () => ({
  readAgyScheduleTranscript: async (home: string, id: string) => parseTranscript(await fs.readFile(transcriptPath(home, id), 'utf8')),
  installAgyScheduleHooks: async (...args: any[]) => native.realHooks
    ? (await vi.importActual<any>('../../src/scheduling/agy/AgyHookRelay')).installAgyScheduleHooks(...args)
    : Object.assign(native.restore, { run: (callback: () => unknown) => callback() }),
  AgyHookRelay: class {
    constructor(private home: string, accept: any, fault: any) { native.accept = accept; native.fault = fault; }
    async start() { return { url: 'http://127.0.0.1:1/hook', token: 'synthetic-token' }; }
    bindSession = native.bind;
    async readCheckpointTranscript(id = native.sessionId, unpromptedWorker = false) {
      try { return parseTranscript(await fs.readFile(transcriptPath(this.home, id), 'utf8')); }
      catch (error) {
        if (unpromptedWorker && (error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw error;
      }
    }
    confirmsTerminal = native.confirmTranscript;
    async close() {}
  },
}));
vi.mock('../../src/executor/acp/AcpClient', async importOriginal => ({ ...await importOriginal<typeof import('../../src/executor/acp/AcpClient')>(), AcpClient: class {
  session = native.sessionId; token: object | undefined = {}; cursor = 0; rows: TranscriptRecord[] = [];
  tasks = new Map<string, string>(); prompts: string[] = []; cancelled = false; closed = false;
  questionStep?: number;
  controls: Array<[string, string]> = []; model = 'synthetic-default'; thought = 'low'; mode = 'default';
  release?: (value: { stopReason: string }) => void;
  rejectPrompt?: (error: Error) => void;
  exited: Promise<void>; onExit!: () => void;
  constructor(public command: string, public args: string[], public cwd: string, public callbacks: AcpEventCallbacks, _managed: boolean, public launch: any) {
    if (native.failSpawn) throw new Error('Synthetic process start failure');
    native.clients.push(this); this.exited = new Promise(resolve => { this.onExit = resolve; });
  }
  async initialize() {
    await native.initializeWait;
    await native.duringInitialize?.();
    return native.agentVersion ? { agentInfo: { name: 'Antigravity ACP Server', version: native.agentVersion } } : {};
  }
  state() { return { sessionId: this.session, configOptions: [
    { id: 'model', category: 'model', type: 'select', currentValue: this.model },
    { id: 'thought_level', category: 'thought_level', type: 'select', currentValue: this.thought, options: ['low', 'medium', 'high'].map(value => ({ value, name: value })) },
    { id: 'mode', category: 'mode', type: 'select', currentValue: this.mode },
  ] }; }
  async configure(configId: string, value: string) {
    this.controls.push([configId, value]); await native.settingWait;
    if (native.settingError) throw native.settingError;
    if (native.settingFailure) throw new AcpResponseError(-32602, 'Synthetic private native error');
    if (configId === 'model') this.model = value;
    if (configId === 'thought_level') this.thought = value;
    if (configId === 'mode') this.mode = value;
    return this.state();
  }
  servers?: unknown;
  async newSessionWithSetup(_cwd: string, servers: unknown, setup?: AcpSessionSetup) {
    this.servers = servers;
    this.token = undefined; const state = this.state();
    await setup?.(state, (id, value) => this.configure(id, value));
    this.token = {}; return state;
  }
  async loadSession() { throw new Error('Unqualified saved ACP resume is forbidden'); }
  async loadSessionWithSetup(id: string, _cwd: string, _servers: unknown, setup: AcpSessionSetup) {
    await native.duringLoad?.();
    if (native.loadedRows) {
      this.rows = structuredClone(native.loadedRows);
      this.cursor = Math.max(...this.rows.map(row => row.step_index)) + 1;
    }
    this.session = id; this.token = undefined; const state = this.state(); await setup(state, (key, value) => this.configure(key, value)); return state;
  }
  async setConfigOption(_id: string, key: string, value: string) { this.token = undefined; return this.configure(key, value); }
  sessionAdmission(id: string) { return id === this.session ? this.token : undefined; }
  invocationStart = 0;
  hook(event: string, extra: Record<string, unknown> = {}) {
    if (event === 'PreInvocation') this.invocationStart = extra.initialNumSteps as number;
    return native.accept(event, { conversationId: this.session, cwd: this.cwd, hookEventName: event,
      ...(['PreInvocation', 'PostInvocation'].includes(event) ? { invocationNum: 0, initialNumSteps: this.invocationStart } : {}), ...extra }, this.rows);
  }
  row(type: string, content: string, source = 'MODEL', status = 'DONE', step = this.cursor++) {
    this.rows.push({ type, content, source, status, step_index: step });
  }
  tool(action: { tool: string; input: any }) {
    const step = this.cursor++;
    const decision = this.hook('PreToolUse', { stepIdx: step, toolCall: { id: `call-${step}`, name: action.tool, args: action.input } });
    expect(decision).toEqual({ decision: 'allow' });
    if (action.tool === 'schedule') {
      const id = `${this.session}/task-${step}`;
      const description = `Timer: synthetic, Prompt: ${action.input.Prompt}`;
      this.tasks.set(id, description);
      this.row('GENERIC', `Tool is running as a background task with task id: ${id}\nTask Description: ${description}\nTask logs are available at: file://synthetic/log`, 'MODEL', 'RUNNING', step);
    } else if (action.input.Action === 'kill') {
      this.tasks.delete(action.input.TaskId);
      this.row('GENERIC', `Task "${action.input.TaskId}" cancelled.`, 'MODEL', 'DONE', step);
    } else {
      this.row('GENERIC', this.tasks.size ? `You have ${this.tasks.size} background task(s) currently running:\n` + JSON.stringify([...this.tasks].map(([taskId, description]) => ({ taskId, description, toolName: 'schedule', isDaemon: true })))
        : 'No background tasks are currently running.', 'MODEL', 'DONE', step);
    }
    this.hook('PostToolUse');
  }
  finish(text = 'Synthetic result') {
    this.row('PLANNER_RESPONSE', text); this.hook('PostInvocation');
    this.hook('Stop', { terminationReason: 'NO_TOOL_CALL', error: '', fullyIdle: true, continuationActive: false });
  }
  promptWithWriteReceipt = vi.fn();
  async prompt(_id: string, blocks: any[]) {
    const text = blocks[0].text; this.prompts.push(text);
    if (this.questionStep !== undefined) {
      this.row('GENERIC', 'Answered: ' + text, 'MODEL', 'DONE', this.questionStep);
      this.questionStep = undefined;
      this.hook('PostToolUse'); this.hook('PostInvocation');
    }
    this.hook('SessionStart'); this.hook('PreInvocation', { initialNumSteps: this.cursor });
    if (/(?:^|\n)hold$/.test(text)) return new Promise<{ stopReason: string }>((resolve, reject) => { this.release = resolve; this.rejectPrompt = reject; });
    if (text === 'missing terminal') return { stopReason: 'end_turn' };
    if (text === 'ask' || text === 'ask again') {
      const args = { questions: [{ question: 'Choose a fixture option.', options: ['First', 'Second'] }] };
      this.row('PLANNER_RESPONSE', '');
      this.rows.at(-1)!.tool_calls = [{ name: 'ask_question', args }];
      const step = this.cursor++;
      this.questionStep = step;
      expect(this.hook('PreToolUse', { stepIdx: step, toolCall: { id: `call-${step}`, name: 'ask_question', args } })).toEqual({ decision: 'allow' });
      const update = { toolCallId: `toolCallId-${step}`, name: 'ask_question', status: 'pending', rawInput: args };
      this.callbacks.onToolCall?.(update);
      this.callbacks.onTextChunk?.({ type: 'text', text: 'Choose a fixture option.\n- [1] First\n- [2] Second' });
      return { stopReason: 'end_turn' };
    }
    if (text.startsWith('Execute exactly this native tool once')) this.tool(JSON.parse(text.slice(text.indexOf('\n') + 1)));
    this.callbacks.onTextChunk?.({ type: 'text', text: 'Synthetic streamed text' });
    this.finish(); return { stopReason: 'end_turn' };
  }
  sendCancel() { this.token = undefined; this.cancelled = true; this.hook('PostToolUse'); this.release?.({ stopReason: 'cancelled' }); }
  destroy() { this.closed = true; this.token = undefined; this.release?.({ stopReason: 'cancelled' }); this.onExit(); }
  waitForExit() { return this.exited; }
  async waitForManagedProcessGroupExit() { if (!native.exitConfirmed) throw new Error('Synthetic group unconfirmed'); }
} }));

let home: string, cwd: string, executor: AgyExecutor;
function transcriptPath(agyHome: string, id: string) {
  return path.join(agyHome, '.gemini', 'antigravity-cli', 'brain', id, '.system_generated', 'logs', 'transcript_full.jsonl');
}
const runtimes = new Set<AgyAcpRuntime>();
const last = () => native.clients.at(-1)!;
const input = () => ({ backend: 'agy' as const, threadId: 'synthetic-thread', id: 'job-a', cwd, prompt: 'Equal work',
  model: 'synthetic-model', effort: 'high', rule: { kind: 'cron' as const, expression: '* * * * *', timezone: Intl.DateTimeFormat().resolvedOptions().timeZone } });
/** A previously acknowledged task and its ownership journal on this synthetic ACP host. */
async function legacyJob(emit: (event: NativeScheduleEvent) => void = () => {}, definition = input()) {
  await executor.withNativeScheduleOperation('fixture-legacy-inventory', () => true, async () => {}, false);
  const runtime = executor['acp']!;
  const schedules = runtime['host']!.schedules;
  const nativeId = last().session + '/task-' + last().cursor++;
  const description = 'Timer: synthetic, Prompt: ' + definition.prompt;
  const job = { input: definition, id: nativeId, description, emit, admit: () => true,
    cancelled: false, absent: false, firstPossibleWake: Date.now() + 60_000 };
  await schedules['options'].beforeMutation!();
  schedules['jobs'].set(definition.id, job);
  schedules['ready'] = true;
  last().tasks.set(nativeId, description);
  return schedules['handle'](job);
}
const make = () => createExecutor(new DirectoryGuard([cwd]), { type: 'agy', agy: { model: 'synthetic-model' } }, cwd, 'synthetic-thread', undefined, 'high') as AgyExecutor;
beforeEach(async () => {
  home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'agy-entry-'))); cwd = path.join(home, 'work'); await fs.mkdir(cwd);
  native.home = home; vi.stubEnv('HOME', home); vi.stubEnv('USERPROFILE', home);
  native.realHooks = false; native.clients.length = 0; native.initializeWait = undefined; native.nativeAvailable = true; native.exitConfirmed = true;
  native.duringLoad = undefined; native.loadedRows = undefined; native.agentVersion = undefined;
  native.failSpawn = false; native.duringInitialize = undefined;
  native.confirmTranscript.mockReset().mockResolvedValue(true);
  native.settingFailure = false; native.settingError = undefined; native.settingWait = undefined; native.sessionId = 'synthetic-session';
  native.restore.mockClear(); native.configure.mockClear(); native.bind.mockClear();
  legacyModelCatalog.mockReset().mockReturnValue('');
  executor = make();
});
afterEach(async () => { native.exitConfirmed = true; await executor.destroy(); for (const runtime of runtimes) await runtime.close(); runtimes.clear(); await fs.rm(home, { recursive: true, force: true }); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

function initialRuntime(overrides: Partial<ConstructorParameters<typeof AgyAcpRuntime>[0]> = {}) {
  const pointer = path.join(home, 'synthetic-startup-pointer.json');
  const saveSession = vi.fn((id: string) => fsSync.writeFileSync(pointer, JSON.stringify({ id, transport: 'acp', retired: false })));
  const ownedSessionClosed = vi.fn();
  const runtime = new AgyAcpRuntime({ command: 'synthetic-agy', home, cwd, threadId: 'synthetic-thread', env: {},
    autoApprove: true, model: 'synthetic-model', effort: 'high', saveSession, ownedSessionClosed,
    retainScheduleOwner: vi.fn(), mapTool: (name, input) => ({ name, input }), ...overrides });
  runtimes.add(runtime); return { runtime, pointer, saveSession, ownedSessionClosed };
}

describe('AGY native compaction', () => {
  async function live(version = '1.5.31') {
    native.agentVersion = version;
    await executor.execute('Initial prompt', { agyHumanMessage: true });
    const client = last();
    client.callbacks.onAvailableCommands(client.session, ['compact']);
    return client;
  }
  function begin(client: any, text = '/compact') {
    client.row('USER_INPUT', '<USER_REQUEST>\n' + text + '\n</USER_REQUEST>', 'USER_EXPLICIT');
    return client.hook('PreInvocation', { initialNumSteps: client.cursor });
  }
  function checkpoint(client: any) {
    client.row('CHECKPOINT', 'Private synthetic summary', 'SYSTEM');
    client.hook('Stop', { fullyIdle: true, continuationActive: false, error: '', terminationReason: 'TERMINAL_CUSTOM_HOOK' });
  }
  it('sends only /compact, verifies the transcript, and keeps the same live timer admission and history', async () => {
    const client = await live();
    const runtime = executor['acp']!, stream = vi.fn();
    expect(runtime.hostScheduleAvailable).toBe(true);
    const dispatch = vi.spyOn(client, 'prompt').mockImplementationOnce(async () => {
      expect(executor.isBusy()).toBe(true);
      expect(executor.getSteerTarget()).toBeUndefined();
      expect(runtime.hostScheduleAvailable).toBe(false);
      expect(begin(client)).toEqual({});
      checkpoint(client);
      return { stopReason: 'end_turn' };
    });
    const result = await executor.compactWhenFull(stream);
    expect(result).toMatchObject({ success: true, output: expect.stringContaining('current conversation') });
    expect(dispatch).toHaveBeenCalledWith(client.session, [{ type: 'text', text: '/compact' }], expect.any(Function));
    expect(native.confirmTranscript).toHaveBeenCalledWith(client.rows);
    expect(stream).not.toHaveBeenCalled();
    expect(runtime.hostScheduleAvailable).toBe(true);
    expect(executor.getSessionId()).toBe(client.session);
    await expect(executor.execute('continue', { agyHumanMessage: true })).resolves.toMatchObject({ success: true });
    expect(client.prompts).toEqual(['Initial prompt', 'continue']);
    expect(native.clients).toHaveLength(1);
    expect(runtime.hostScheduleAvailable).toBe(true);
  });
  it.each(['old', 'unadvertised', 'other session', 'pending command', 'changed selection', 'runtime mismatch', 'ended'])(
    'does not send an unqualified compact command (%s)', async mode => {
      const client = await live(mode === 'old' ? '1.5.30' : '1.5.31');
      if (mode === 'unadvertised' || mode === 'other session') client.callbacks.onAvailableCommands(client.session, []);
      if (mode === 'other session') client.callbacks.onAvailableCommands('other', ['compact']);
      if (mode === 'pending command') vi.spyOn(executor['acp']!['commands']!, 'pending', 'get').mockReturnValue(true);
      if (mode === 'changed selection') await fs.writeFile(executor['sessionFilePath'], '{}');
      if (mode === 'runtime mismatch') vi.spyOn(executor['acp']!, 'sessionId', 'get').mockReturnValueOnce('other');
      if (mode === 'ended') { client.onExit(); await Promise.resolve(); }
      if (mode === 'ended') await expect(executor.compactWhenFull()).rejects.toThrow('resume');
      else await expect(executor.compactWhenFull()).resolves.toMatchObject({ success: false });
      expect(client.prompts).toEqual(['Initial prompt']);
      expect(executor.getSessionId()).toBe(client.session);
      expect(executor.isBusy()).toBe(false);
    });
  it.each(['no hooks', 'missing checkpoint', 'wrong session', 'tool', 'permission', 'stream', 'withdrawn', 'replaced',
    'wrong terminal', 'rpc error', 'cancelled', 'exit'])('requires both matching native terminals (%s)', async mode => {
    const client = await live();
    const stream = vi.fn();
    vi.spyOn(client, 'prompt').mockImplementationOnce(async () => {
      if (mode === 'no hooks') return { stopReason: 'end_turn' };
      if (mode === 'rpc error') throw new AcpResponseError(-32603, 'Private synthetic RPC error');
      begin(client);
      if (mode === 'wrong session') client.hook('Stop', { conversationId: 'foreign' });
      if (mode === 'tool') expect(client.hook('PreToolUse', { stepIdx: client.cursor, toolCall: {
        id: 'ask', name: 'ask_question', args: {} } })).toMatchObject({ decision: 'deny' });
      if (mode === 'permission') expect(await client.callbacks.onPermissionRequest('unexpected', [{ kind: 'allow_once' }])).toBe(-1);
      if (mode === 'stream') client.callbacks.onTextChunk({ type: 'text', text: 'Private synthetic output' });
      if (mode === 'withdrawn') client.callbacks.onAvailableCommands(client.session, []);
      if (mode === 'replaced') native.confirmTranscript.mockResolvedValueOnce(false);
      if (mode === 'missing checkpoint') client.hook('Stop', { terminationReason: 'ERROR', error: 'Private error', fullyIdle: true, continuationActive: false });
      else checkpoint(client);
      if (mode === 'exit') client.onExit();
      return { stopReason: mode === 'wrong terminal' ? 'max_tokens' : mode === 'cancelled' ? 'cancelled' : 'end_turn' };
    });
    const result = await executor.compactWhenFull(stream);
    expect(result.success).toBe(false);
    expect(result.error).toContain('not reset');
    expect(result.error).not.toContain('Private');
    expect(stream).not.toHaveBeenCalled();
    expect(executor.getSessionId()).toBe(client.session);
    expect(client.closed).toBe(false);
    expect(executor['acp']!.hostScheduleAvailable).toBe(false);
  });
  it.each(['late result', 'late RPC error', 'retire'])('retains a timed-out native compaction until settlement (%s)', async mode => {
    const client = await live();
    vi.useFakeTimers();
    try {
      let finish!: (value: { stopReason: string }) => void;
      let fail!: (error: Error) => void;
      vi.spyOn(client, 'prompt').mockImplementationOnce(() => {
        client.callbacks.onRequestDisposition(11, 'session/prompt', 'sent');
        begin(client);
        return new Promise((resolve, reject) => { finish = resolve; fail = reject; });
      });
      const compact = executor.compactWhenFull();
      await expect(executor.abort()).resolves.toBe(true);
      expect(client.cancelled).toBe(true);
      await vi.advanceTimersByTimeAsync(5001);
      await expect(compact).resolves.toMatchObject({ success: false, error: expect.stringContaining('/abort') });
      expect(executor['acp']!.canRetireUnsettledRequest).toBe(true);
      await expect(executor.execute('too early')).rejects.toThrow('busy');
      if (mode === 'retire') {
        vi.spyOn(client, 'destroy').mockImplementationOnce(() => {
          fail(new Error('ACP client destroyed'));
          client.onExit();
        });
        await expect(executor.abort()).resolves.toBe(true);
        expect(executor['acp']).toBeUndefined();
      } else {
        client.callbacks.onRequestDisposition(11, 'session/prompt', 'response');
        if (mode === 'late RPC error') fail(new AcpResponseError(-32603, 'Synthetic late error'));
        else finish({ stopReason: 'cancelled' });
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(executor.isBusy()).toBe(false);
      expect(executor.getSessionId()).toBe(client.session);
    } finally { vi.useRealTimers(); }
  });
  it.each(['tool', 'abort', 'selection'])('guards the transcript read after native compaction (%s)', async mode => {
    const client = await live();
    vi.spyOn(client, 'prompt').mockImplementationOnce(async () => {
      begin(client);
      checkpoint(client);
      return { stopReason: 'end_turn' };
    });
    let decision: unknown;
    native.confirmTranscript.mockImplementationOnce(async () => {
      if (mode === 'tool') decision = client.hook('PreToolUse', { stepIdx: client.cursor, toolCall: { id: 'late', name: 'read_file', args: {} } });
      if (mode === 'abort') decision = await executor.abort();
      if (mode === 'selection') await fs.writeFile(executor['sessionFilePath'], '{}');
      return true;
    });
    await expect(executor.compactWhenFull()).resolves.toMatchObject({ success: false, error: expect.stringContaining('not reset') });
    if (mode === 'tool') expect(decision).toMatchObject({ decision: 'deny' });
    if (mode === 'abort') expect(decision).toBe(true);
    expect(client.cancelled).toBe(false);
    expect(executor.isBusy()).toBe(false);
    expect(executor['acp']!.hostScheduleAvailable).toBe(false);
  });
  it('keeps authenticated foreground controls and timer eligibility across two input rejections on the same chat', async () => {
    native.agentVersion = '1.5.31';
    const openId = 'synthetic-owner', deviceId = 'synthetic-device', epoch = 'synthetic-binding', registrationId = 'registered';
    const config = { type: 'agy' as const };
    const threads = await ThreadManager.initialize(home);
    const threadId = threads.getDefaultThread().id;
    await threads.updateThread(threadId, { workingDirectory: cwd, delegation: false });
    const guard = new DirectoryGuard([cwd]);
    const pool = new ThreadExecutorPool(threads, guard, config);
    const send = vi.fn();
    const cli = new MessageHandler({ send, trackTask: vi.fn(), onTaskResultAck: () => () => {}, onClose: () => () => {}, isConnected: () => true } as any,
      pool, threads, guard, { get: (key: string) => key === 'executor' ? config : key === 'deviceId' ? deviceId : undefined, getConfigDir: () => home } as any);
    const message = async (messageId: string) => {
      await cli.handleMessage({ type: 'command', messageId, threadId, content: 'Task ' + messageId, openId, timestamp: Date.now(),
        humanSource: { threadId, deviceId, bindingEpoch: epoch, registrationId, createdAt: Date.now(), originalMessageId: messageId } });
      const replies = send.mock.calls.filter(([frame]) => frame.type === 'response' && frame.messageId === messageId);
      expect(replies.map(([frame]) => frame)).toEqual([expect.objectContaining({ success: true })]);
    };
    try {
      await cli.handleMessage({ type: 'binding_confirm', data: { success: true, registrationId,
        scheduleBinding: { openId, deviceId, epoch }, capabilities: { scheduleResultsV1: true, hostSchedulesV1: true } } } as any);
      await message('seed');
      const liveExecutor = pool.getExecutor(threadId) as AgyExecutor;
      const client = last();
      client.callbacks.onAvailableCommands(client.session, ['compact']);
      const dispatch = vi.spyOn(client, 'prompt');
      const execute = vi.spyOn(liveExecutor, 'execute');
      for (const request of ['first', 'second']) {
        dispatch.mockClear();
        execute.mockClear();
        dispatch.mockImplementationOnce(async (_id, blocks) => {
          const text = (blocks as Array<{ text: string }>)[0].text;
          begin(client, text + '/schedule');
          // A rejected AGY input skips one step, emits no PostInvocation and ends with a warning.
          client.cursor++;
          client.hook('Stop', { terminationReason: 'ERROR', error: 'The input token count (1200) exceeds the maximum number of tokens allowed (1000).',
            fullyIdle: true, continuationActive: false });
          client.callbacks.onTextChunk({ type: 'text', text: '\n\u26a0 The input token count (1200) exceeds the maximum number of tokens allowed (1000).\n' });
          return { stopReason: 'end_turn' };
        }).mockImplementationOnce(async () => {
          begin(client);
          checkpoint(client);
          return { stopReason: 'end_turn' };
        });
        await message(request);
        expect(dispatch).toHaveBeenCalledTimes(3);
        expect(dispatch.mock.calls[1][1]).toEqual([{ type: 'text', text: '/compact' }]);
        expect(dispatch.mock.calls[2][1]).toEqual(dispatch.mock.calls[0][1]);
        expect(send.mock.calls.some(([frame]) => frame.chunk?.includes('input token count'))).toBe(false);
        expect(execute.mock.calls.map(([, options]) => options?.agyHumanMessage)).toEqual([true, true]);
        expect(liveExecutor.getSessionId()).toBe(client.session);
        expect(liveExecutor['acp']!.hostScheduleAvailable).toBe(true);
      }
      expect(native.clients).toHaveLength(1);
    } finally { await cli.destroy(); }
  });
  it.each(['verified', 'model output', 'tool update', 'unmatched input', 'internal', 'permission', 'unrelated', 'output limit',
    'late output', 'late tool', 'late permission'])(
    'qualifies only side-effect-free native overflow for replay (%s)', async mode => {
      const client = await live();
      vi.spyOn(client, 'prompt').mockImplementationOnce(async () => {
        begin(client, mode === 'unmatched input' ? 'wrong input' : 'next');
        if (mode === 'model output') { client.row('PLANNER_RESPONSE', 'partial'); client.hook('PostInvocation'); }
        if (mode === 'tool update') client.callbacks.onToolActivity(client.session);
        if (mode === 'permission') await client.callbacks.onPermissionRequest('permission', [{ kind: 'allow_once' }]);
        client.hook('Stop', { terminationReason: 'ERROR', error: mode === 'unrelated' ? 'rate limit exceeded' : 'Prompt too long',
          fullyIdle: true, continuationActive: false });
        if (mode === 'late output') client.callbacks.onTextChunk({ type: 'text', text: 'Unexpected model output' });
        if (mode === 'late tool') client.callbacks.onToolActivity(client.session);
        if (mode === 'late permission') await client.callbacks.onPermissionRequest('permission', [{ kind: 'allow_once' }]);
        return { stopReason: mode === 'output limit' ? 'max_tokens' : 'end_turn' };
      });
      const result = await executor.execute('next', { agyHumanMessage: mode !== 'internal' });
      expect(result.success).toBe(false);
      expect(result.agyContextOverflow).toBe(mode === 'unrelated' ? undefined : mode === 'verified' ? 'retryable' : 'manual');
      if (mode.startsWith('late')) expect(executor['acp']!.hostScheduleAvailable).toBe(false);
    });
});

describe('AGY foreground additions', () => {
  async function heldTurn(version: string | undefined = '1.5.31', written = true) {
    native.agentVersion = version;
    const stream = vi.fn();
    const display = vi.fn();
    const turn = executor.execute('hold', { agyHumanMessage: true, onStream: stream, onDisplayText: display });
    await vi.waitFor(() => expect(last()?.release).toBeDefined());
    const client = last();
    const disposition = (id: number, phase: 'sent' | 'response') =>
      client.callbacks.onRequestDisposition(id, 'session/prompt', phase);
    disposition(1, 'sent');
    let resolveAddition!: (result: { stopReason: string }) => void;
    let rejectAddition!: (error: Error) => void;
    const send = vi.fn((_session: string, _blocks: Array<{ text: string }>, onWritten?: () => void) => {
      disposition(2, 'sent');
      if (written) onWritten?.();
      return new Promise<{ stopReason: string }>((resolve, reject) => {
        resolveAddition = resolve; rejectAddition = reject;
      });
    });
    client.promptWithWriteReceipt.mockImplementationOnce(send);
    const reply = (id: 1 | 2, result: string | Error = 'end_turn') => {
      disposition(id, 'response');
      if (result instanceof Error) (id === 1 ? client.rejectPrompt : rejectAddition)(result);
      else (id === 1 ? client.release : resolveAddition)({ stopReason: result });
    };
    return { client, stream, display, turn, reply, send, target: executor.getSteerTarget()!, runtime: executor['acp']! };
  }

  it.each([1, 2] as const)('joins both requests on the original card when request %i replies first', async first => {
    const { client, stream, turn, reply, send, target, runtime } = await heldTurn();
    expect(target).toBeTruthy();
    expect(target).not.toBe(client.session);
    await expect(executor.steerTurn(target, '  ')).resolves.toBe('unavailable');
    await expect(executor.steerTurn('stale', 'ignored')).resolves.toBe('unavailable');
    const sent = executor.steerTurn(target, 'extra text');
    expect(executor.getSteerTarget()).toBeUndefined();
    await expect(executor.steerTurn(target, 'duplicate')).resolves.toBe('unavailable');
    await expect(sent).resolves.toBe('submitted');
    expect(send.mock.calls).toEqual([[client.session, [{ type: 'text', text: 'extra text' }], expect.any(Function)]]);
    reply(first);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(runtime.busy).toBe(true);
    expect(runtime.hostScheduleAvailable).toBe(false);
    await expect(executor.execute('overlap')).rejects.toThrow('busy');
    await expect(runtime.withOperation('other', () => true, async () => {}, false)).rejects.toThrow('foreground addition');
    client.callbacks.onTextChunk({ type: 'text', text: 'one ' });
    client.callbacks.onTextChunk({ type: 'text', text: 'two' });
    client.finish('two');
    reply(first === 1 ? 2 : 1);
    await expect(turn).resolves.toMatchObject({ success: true, output: 'one two' });
    expect(stream.mock.calls).toEqual([['one '], ['two']]);
    expect(client.cancelled).toBe(false);
    expect(executor.isBusy()).toBe(false);
    const oldRelease = client.release;
    const next = executor.execute('hold', { agyHumanMessage: true });
    await vi.waitFor(() => expect(client.release).not.toBe(oldRelease));
    client.callbacks.onRequestDisposition(3, 'session/prompt', 'sent');
    expect(executor.getSteerTarget()).toBeTruthy();
    expect(executor.getSteerTarget()).not.toBe(target);
    await expect(executor.steerTurn(target, 'late')).resolves.toBe('unavailable');
    client.finish();
    expect(executor.getSteerTarget()).toBeUndefined();
    client.callbacks.onRequestDisposition(3, 'session/prompt', 'response');
    client.release({ stopReason: 'end_turn' });
    await next;
  });

  it.each(['two replies', 'empty handoff', 'partial stream', 'second failed', 'first failed'] as const)(
    'joins two separate native Stops for one chat addition: %s', async mode => {
      const { client, turn, target, reply, stream } = await heldTurn();
      await expect(executor.steerTurn(target, 'extra')).resolves.toBe('submitted');
      const stop = (failed: boolean) => {
        client.hook('PostInvocation');
        client.hook('Stop', { terminationReason: failed ? 'MAX_ITERATIONS' : 'NO_TOOL_CALL',
          error: '', fullyIdle: true, continuationActive: false });
      };
      if (mode === 'partial stream') client.callbacks.onTextChunk({ type: 'text', text: 'one' });
      if (mode !== 'empty handoff') client.row('PLANNER_RESPONSE', 'one');
      stop(mode === 'first failed');
      reply(1);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(executor.isBusy()).toBe(true);
      client.hook('PreInvocation', { initialNumSteps: client.cursor });
      client.row('PLANNER_RESPONSE', 'two');
      stop(mode === 'second failed');
      reply(2);
      const output = mode === 'empty handoff' ? 'two' : 'one\n\ntwo';
      await expect(turn).resolves.toMatchObject({ success: !mode.endsWith('failed'), output });
      expect(stream.mock.calls.flat().join('')).toBe(output);
    });

  it.each([
    { split: false, first: 'one', next: '\n\nt', expected: 'one\n\ntwo' },
    { split: true, first: 'one', next: '\n', expected: 'one\n\ntwo' },
    { split: false, first: '', next: '\n\ntwo', expected: 'one\n\ntwo' },
    { split: true, first: '', next: 'two', expected: 'one\n\ntwo' },
    { split: false, first: '', next: '\ntwo', expected: 'one\ntwo' },
    { split: false, first: 'on', next: '\n\nt', expected: 'one\n\ntwo' },
    { split: false, first: 'one', next: '\n\ntwo', expected: 'one\n\ntwo' },
    { split: false, first: '', next: '', expected: 'one\n\ntwo' },
    { split: false, first: 'one', next: '\n\ndifferent', expected: 'one\n\ndifferent' },
    { split: true, first: 'on', next: 'different', expected: 'ondifferent' },
    { split: false, first: 'one', next: '\nt', expected: 'one\ntwo' },
  ])('reconciles the card and display text for split=$split, "$first" then "$next"', async ({ split, first, next, expected }) => {
    const { client, turn, target, reply, stream, display } = await heldTurn();
    await executor.steerTurn(target, 'extra');
    if (first) client.callbacks.onTextChunk({ type: 'text', text: first });
    expect(stream.mock.calls.flat().join('')).toBe(first);
    client.row('PLANNER_RESPONSE', 'one');
    client.hook('PostInvocation');
    if (split) client.hook('Stop', { terminationReason: 'NO_TOOL_CALL', error: '', fullyIdle: true, continuationActive: false });
    reply(1);
    client.hook('PreInvocation', { initialNumSteps: client.cursor });
    if (next) client.callbacks.onTextChunk({ type: 'text', text: next });
    if (first === 'one') expect(stream.mock.calls.flat().join('')).toBe(first + next);
    client.finish('two');
    reply(2);
    await expect(turn).resolves.toMatchObject({ success: true, output: expected });
    expect(stream.mock.calls.flat().join('')).toBe(expected);
    expect(display.mock.calls).toEqual(stream.mock.calls);
  });

  it.each(['before', 'after'])('preserves repeated paragraphs and whitespace when added %s PostInvocation', async timing => {
    const { client, turn, target, reply, stream, display } = await heldTurn();
    const text = '  first\nsecond  \n\n    code\n';
    client.callbacks.onTextChunk({ type: 'text', text });
    if (timing === 'before') await executor.steerTurn(target, 'repeat');
    client.row('PLANNER_RESPONSE', text);
    client.hook('PostInvocation');
    if (timing === 'after') await executor.steerTurn(target, 'repeat');
    reply(1);
    client.hook('PreInvocation', { initialNumSteps: client.cursor });
    client.callbacks.onTextChunk({ type: 'text', text: '\n\n  first\nsecond' });
    client.finish(text);
    reply(2);
    await expect(turn).resolves.toMatchObject({ success: true, output: text + '\n\n' + text });
    expect(stream.mock.calls).toEqual([[text], ['\n\n  first\nsecond'], ['  \n\n    code\n']]);
    expect(display.mock.calls).toEqual(stream.mock.calls);
  });

  it.each(['cancelled', 'rejected', 'failed', 'rewritten', 'split rewrite', 'unfinished', 'oversized', 'question'] as const)(
    'keeps only received chunks when a gap cannot be safely repaired: %s', async mode => {
      const { client, turn, target, reply, stream, display } = await heldTurn();
      await executor.steerTurn(target, 'extra');
      client.row('PLANNER_RESPONSE', 'one');
      client.hook('PostInvocation');
      if (mode === 'split rewrite') client.hook('Stop', { terminationReason: 'NO_TOOL_CALL', error: '', fullyIdle: true, continuationActive: false });
      reply(1);
      client.hook('PreInvocation', { initialNumSteps: client.cursor });
      client.callbacks.onTextChunk({ type: 'text', text: '\n\nt' });
      expect(stream).not.toHaveBeenCalled();
      if (mode === 'question') {
        client.callbacks.onToolCall({ name: 'ask_question', toolCallId: 'ask', status: 'pending' });
        expect(stream).toHaveBeenCalledWith('\n\nt');
      }
      if (mode === 'rewritten' || mode === 'split rewrite') client.rows[0].content = 'changed';
      client.row('PLANNER_RESPONSE', mode === 'oversized' ? 't'.repeat(256 * 1024) : 'two');
      client.hook('PostInvocation');
      if (mode !== 'unfinished') client.hook('Stop', {
        terminationReason: mode === 'failed' ? 'MAX_ITERATIONS' : 'NO_TOOL_CALL',
        error: '', fullyIdle: true, continuationActive: false,
      });
      if (mode === 'rejected') {
        reply(2, new AcpResponseError(-32602, 'Synthetic rejection'));
        await expect(turn).rejects.toThrow('rejected the additional prompt');
      } else {
        reply(2, mode === 'cancelled' ? 'cancelled' : 'end_turn');
        await expect(turn).resolves.toMatchObject({ success: mode !== 'failed' && mode !== 'cancelled', output: '\n\nt' });
      }
      expect(stream.mock.calls).toEqual([['\n\nt']]);
      expect(display.mock.calls).toEqual(stream.mock.calls);
    });

  it('does not retry or report a write when only the pre-write callback ran', async () => {
    const { turn, reply, send, target } = await heldTurn('1.5.0', false);
    const delivery = executor.steerTurn(target, 'extra');
    reply(2, new AcpResponseError(-32602, 'Synthetic rejection'));
    await expect(delivery).resolves.toBe('unknown');
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(executor.isBusy()).toBe(true);
    await expect(executor.steerTurn(target, 'extra')).resolves.toBe('unavailable');
    reply(1);
    await expect(turn).rejects.toThrow('rejected the additional prompt');
    expect(send).toHaveBeenCalledOnce();
    expect(executor.isBusy()).toBe(false);
  });

  it('keeps transport uncertainty fenced even when the other request receives a native error', async () => {
    const { turn, reply, target, runtime } = await heldTurn();
    await executor.steerTurn(target, 'extra');
    reply(1, new AcpResponseError(-32603, 'Synthetic rejection'));
    reply(2, new Error('Synthetic transport failure'));
    await expect(turn).rejects.toThrow('delivery is unconfirmed');
    expect(runtime.canRetireUnsettledRequest).toBe(true);
    expect(runtime.hostScheduleAvailable).toBe(false);
    await expect(executor.execute('overlap')).rejects.toThrow('busy');
  });

  it.each([1, 2] as const)('bounds a lost transport on request %i without releasing or cancelling its peer', async failed => {
    const { turn, reply, target, runtime, client } = await heldTurn();
    const rejected = expect(turn).rejects.toThrow('transport failed');
    await executor.steerTurn(target, 'extra');
    vi.useFakeTimers();
    try {
      reply(failed, new Error('Synthetic transport failure'));
      await vi.advanceTimersByTimeAsync(5001);
      await rejected;
      expect(client.cancelled).toBe(false);
      expect(runtime.canRetireUnsettledRequest).toBe(true);
      reply(failed === 1 ? 2 : 1);
      await vi.advanceTimersByTimeAsync(0);
      expect(executor.isBusy()).toBe(true);
      expect(runtime.hostScheduleAvailable).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it('preserves a non-success terminal when the other request finishes normally', async () => {
    const { turn, reply, target } = await heldTurn();
    await executor.steerTurn(target, 'extra');
    reply(1, 'max_tokens');
    reply(2);
    await expect(turn).resolves.toMatchObject({ success: false });
    expect(executor.isBusy()).toBe(false);
  });

  it('rejects a stale click after the original response, even before promise continuations', async () => {
    const { target, turn, reply, send } = await heldTurn();
    reply(1);
    await expect(executor.steerTurn(target, 'late')).resolves.toBe('unavailable');
    await turn;
    expect(send).not.toHaveBeenCalled();
  });

  it('keeps late replies attached after the single foreground cancellation deadline', async () => {
    const { client, turn, reply, target, runtime } = await heldTurn();
    const rejected = expect(turn).rejects.toThrow('cancellation terminal');
    await executor.steerTurn(target, 'extra');
    const cancel = vi.spyOn(client, 'sendCancel').mockImplementation(() => {});
    vi.useFakeTimers();
    try {
      expect(await executor.abort()).toBe(true);
      reply(1, 'cancelled');
      await vi.advanceTimersByTimeAsync(5001);
      await rejected;
      expect(cancel).toHaveBeenCalledOnce();
      expect(executor.isBusy()).toBe(true);
      expect(runtime.canRetireUnsettledRequest).toBe(true);
      reply(2);
      await vi.advanceTimersByTimeAsync(0);
      expect(executor.isBusy()).toBe(false);
      expect(runtime.hostScheduleAvailable).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it.each(['1.4.99', 'unknown', '1.5.0-beta.1'])('withholds additions for version %s', async version => {
    const { target, reply, turn } = await heldTurn(version);
    expect(target).toBeUndefined();
    reply(1);
    await turn;
  });

  it('revalidates permission, question, cancellation and hook state at dispatch', async () => {
    const { client, turn, reply, send, target } = await heldTurn();
    const permission = client.callbacks.onPermissionRequest('Choose', [{ optionId: 'q0_yes', kind: 'allow_once' }]);
    await expect(executor.steerTurn(target, 'ignored')).resolves.toBe('unavailable');
    expect(executor.sendInput('1')).toBe(true);
    expect(await permission).toBe(0);
    expect(executor.getSteerTarget()).toBe(target);
    client.hook('PreToolUse', { stepIdx: 1, toolCall: { id: 'ask', name: 'ask_question', args: {} } });
    await expect(executor.steerTurn(target, 'ignored')).resolves.toBe('unavailable');
    vi.spyOn(client, 'sendCancel').mockImplementation(() => {});
    await executor.abort();
    expect(executor.getSteerTarget()).toBeUndefined();
    reply(1, 'cancelled');
    await expect(turn).resolves.toMatchObject({ success: false });
    expect(send).not.toHaveBeenCalled();
  });

  it.each(['worker', 'scheduled', 'internal', 'goal', 'compact', 'native host'])('excludes %s prompts', async kind => {
    native.agentVersion = '1.5.31';
    const { runtime } = initialRuntime({ worker: kind === 'worker', hostScheduleChat: kind !== 'native host' });
    const prompt = kind === 'goal' || kind === 'compact' ? '/' + kind + '\nhold' : 'hold';
    const turn = runtime.execute(prompt, { agyHumanMessage: kind !== 'internal',
      ...(kind === 'scheduled' && { hostScheduleSessionId: native.sessionId }) });
    await vi.waitFor(() => expect(last()?.release).toBeDefined());
    const client = last();
    client.callbacks.onRequestDisposition(1, 'session/prompt', 'sent');
    expect(runtime.getSteerTarget()).toBeUndefined();
    client.finish();
    client.callbacks.onRequestDisposition(1, 'session/prompt', 'response');
    client.release({ stopReason: 'end_turn' });
    await turn;
  });
});

it('interrupts an unanswered saved load on abort and joins its group before returning', async () => {
  const { runtime, saveSession } = initialRuntime({ sessionId: native.sessionId });
  const joined = vi.fn(async () => {});
  native.duringLoad = async () => {
    const client = last();
    client.waitForManagedProcessGroupExit = joined;
    client.callbacks.onRequestDisposition?.(1, 'session/load', 'sent');
    await client.exited;
    throw new Error('Synthetic interrupted load');
  };
  const result = expect(runtime.execute('must not run', {})).rejects.toThrow('session-load');
  await vi.waitFor(() => expect(last()?.waitForManagedProcessGroupExit).toBe(joined));
  await expect(runtime.abort('cancelled')).resolves.toBe(true);
  await result;
  expect(joined).toHaveBeenCalledOnce();
  expect(saveSession).not.toHaveBeenCalled();
  expect(last().prompts).toEqual([]);
  expect(runtime.allocationUnconfirmed).toBe(false);
});

describe('secondary AGY model settings parity', () => {
  it.each(['accepted', 'rejected', 'effort-changed'] as const)('handles the thread-2 preference shape: %s', async outcome => {
    const threads = await ThreadManager.initialize(home), thread = threads.getDefaultThread();
    await threads.updateThread(thread.id, { workingDirectory: cwd, backend: 'codex',
      models: { codex: 'keep-codex', agy: 'obsolete-thread-model' },
      efforts: outcome === 'effort-changed' ? { agy: 'high' } : undefined });
    const config = { type: 'codex' as const, agy: { model: 'obsolete-global-model' } };
    const guard = new DirectoryGuard([cwd]), pool = new ThreadExecutorPool(threads, guard, config);
    const send = vi.fn();
    const cli = new MessageHandler({ send, onClose: () => {}, isConnected: () => true } as any, pool, threads, guard,
      { get: (key: string) => key === 'executor' ? config : undefined, getConfigDir: () => home } as any);
    vi.spyOn(cli as any, 'detectBackends').mockResolvedValue([{ id: 'codex', label: 'Codex', installed: true }, { id: 'agy', label: 'AGY', installed: true }]);
    vi.spyOn((cli as any).delegation.registry, 'list').mockResolvedValue(['codex', 'agy'].map(backend => ({ backend, installed: true, worker: true, readOnly: false, version: '1.0.0' })));
    vi.spyOn(AgyExecutor.prototype, 'listModels').mockResolvedValue([{ id: 'candidate', displayName: 'Candidate' }]);
    const reader = (cli as any).settingsCatalogReader, read = reader.read.bind(reader);
    vi.spyOn(reader, 'read').mockImplementation((...args: any[]) => args[3] === 'codex'
      ? Promise.resolve({ choices: [], effectiveSource: 'unknown', supportsReset: false }) : read(...args));
    const service = (cli as any).settingsService, open = service.open.bind(service);
    let openingError: unknown;
    vi.spyOn(service, 'open').mockImplementation(async (...args) => { try { return await open(...args); } catch (error) { openingError = error; throw error; } });
    const retained = path.join(home, 'retained-worker-proof.json'); await fs.writeFile(retained, 'retained');
    try {
      await cli.handleMessage({ type: 'binding_confirm', data: { success: true, capabilities: { settingsCards: true } } } as any);
      await cli.handleMessage({ type: 'command', messageId: randomUUID(), threadId: thread.id, openId: 'owner', content: '/model', timestamp: Date.now() } as any);
      let menu = send.mock.calls.map(([frame]) => frame.settingsMenu).filter(Boolean).at(-1);
      expect(openingError).toBeUndefined();
      expect(send.mock.calls.at(-1)?.[0].error).toBeUndefined();
      expect(menu.targetBackend).toBe('codex');
      await cli.handleMessage({ type: 'settings_action', messageId: 'target', snapshotId: menu.snapshotId,
        threadId: thread.id, openId: 'owner', operation: 'view', targetBackend: 'agy', timestamp: Date.now() } as any);
      menu = send.mock.calls.map(([frame]) => frame.menu).filter(Boolean).at(-1);
      expect(menu.targetBackend).toBe('agy');
      native.settingFailure = outcome === 'rejected';
      await cli.handleMessage({ type: 'settings_action', messageId: 'apply', snapshotId: menu.snapshotId,
        threadId: thread.id, openId: 'owner', operation: 'apply', value: 'candidate', timestamp: Date.now() } as any);
      const result = send.mock.calls.map(([frame]) => frame).filter(frame => frame.type === 'settings_result').at(-1);
      expect(result.success).toBe(outcome !== 'rejected');
      if (outcome === 'effort-changed') {
        expect(result.notice).toContain('previous effort override was removed');
        expect(result.notice).toContain('no manual reset');
      }
      expect(threads.getThread(thread.id)?.models).toEqual({ codex: 'keep-codex', agy: outcome === 'rejected' ? 'obsolete-thread-model' : 'candidate' });
      expect(threads.getThread(thread.id)?.efforts?.agy).toBeUndefined();
      expect(native.clients.flatMap(client => client.controls).every(([, value]) => !value.startsWith('obsolete'))).toBe(true);
      expect(native.clients.flatMap(client => client.controls).some(([key]) => key === 'thought_level')).toBe(false);
      expect(native.clients.flatMap(client => client.prompts)).toEqual([]);
      expect(await fs.readFile(retained, 'utf8')).toBe('retained');
      expect(threads.getThread(thread.id)?.backend).toBe('codex');
    } finally { await cli.destroy(); await pool.destroyAll(); }
  });
});

describe('AGY production fresh-session entry (synthetic native records)', () => {
  it.each([false, true].flatMap(worker =>
    ['missing hooks', 'unfinished receipt', 'native error', 'native rejection', 'cancelled'].map(outcome => ({ worker, outcome }))))(
    'uses native settlement for a successor despite $outcome (worker=$worker)', async ({ worker, outcome }) => {
      const { runtime } = initialRuntime({ worker, hostScheduleChat: true, managedCoordinator: true });
      const first = runtime.execute('hold', { agyHumanMessage: !worker });
      const observed = first.catch(error => error);
      await vi.waitFor(() => expect(last()?.release).toBeDefined());
      const client = last();
      await expect(runtime.execute('overlapping request', {})).rejects.toThrow('active');
      if (outcome === 'unfinished receipt') client.row('GENERIC', 'Incomplete diagnostic row', 'MODEL', 'RUNNING');
      if (outcome === 'native error') client.hook('Stop', {
        terminationReason: 'ERROR', error: 'Synthetic native failure', fullyIdle: true, continuationActive: false,
      });
      if (outcome === 'native rejection') client.rejectPrompt(new AcpResponseError(-32603, 'Synthetic rejection'));
      else client.release({ stopReason: outcome === 'cancelled' ? 'cancelled' : 'end_turn' });
      const result = await observed;
      if (outcome === 'native rejection') expect(result).toBeInstanceOf(AcpResponseError);
      else expect(result.success).toBe(!['native error', 'cancelled'].includes(outcome));
      expect(runtime.busy).toBe(false);
      await expect(runtime.execute('ordinary successor', {})).resolves.toMatchObject({ success: true });
      expect(client.prompts).toEqual(['hold', 'ordinary successor']);
      expect(native.clients).toHaveLength(1);
      expect(runtime.hostScheduleAvailable).toBe(false);
      await runtime.close();
    });

  it.each(['missing Stop', 'native rejection', 'tool error', 'permission denial', 'cancelled'])(
    'settles an ordinary native request without granting automation authority: %s', async scenario => {
      const { runtime } = initialRuntime({ hostScheduleChat: true, managedCoordinator: true, autoApprove: true });
      const turn = runtime.execute('hold', { agyHumanMessage: true });
      const outcome = turn.catch(error => error);
      await vi.waitFor(() => expect(last()?.release).toBeDefined());
      const client = last();
      if (scenario === 'permission denial') {
        expect(await client.callbacks.onPermissionRequest('Synthetic permission', [{ optionId: 'deny', kind: 'reject_once' }])).toBe(-1);
      }
      if (scenario === 'tool error') {
        client.row('GENERIC', 'Synthetic incomplete tool result', 'MODEL', 'ERROR');
        client.hook('Stop', { terminationReason: 'ERROR', error: 'Synthetic actual failure', fullyIdle: false, continuationActive: false });
      }
      if (scenario === 'native rejection') client.rejectPrompt(new AcpResponseError(-32603, 'Synthetic native rejection'));
      else client.release({ stopReason: scenario === 'cancelled' ? 'cancelled' : 'end_turn' });
      const result = await outcome;
      if (scenario === 'native rejection') expect(result).toBeInstanceOf(AcpResponseError);
      if (scenario === 'tool error') expect(result).toMatchObject({ success: false, error: 'Synthetic actual failure' });
      if (scenario === 'cancelled') expect(result).toMatchObject({ success: false });
      expect(runtime.busy).toBe(false);
      expect(runtime.needsHumanContinuation).toBe(true);
      expect(runtime.hostScheduleAvailable).toBe(false);
      expect(runtime.blocked).toBeUndefined();
      const confirm = vi.fn();
      await expect(runtime.execute('new human message', { agyHumanMessage: true }, confirm)).resolves.toMatchObject({ success: true });
      expect(confirm).toHaveBeenCalledOnce();
      await runtime.changeSettings({ model: 'new-model' });
      expect(runtime.reportedModel).toBe('new-model');
      expect(runtime.hostScheduleAvailable).toBe(false);
      expect(native.clients).toHaveLength(1);
      expect(client.prompts).toEqual(['hold', 'new human message']);
    });

  it.each(['rejected', 'mismatched'])('keeps the same native session usable after a %s setting', async scenario => {
    const { runtime } = initialRuntime({ hostScheduleChat: true });
    await runtime.execute('first', {});
    const client = last();
    if (scenario === 'rejected') native.settingError = new AcpResponseError(-32602, 'Unknown model');
    else vi.spyOn(client, 'setConfigOption').mockResolvedValueOnce(client.state());
    await expect(runtime.changeSettings({ model: 'unavailable-model' })).rejects.toThrow('could not be confirmed');
    expect(runtime.reportedModel).toBeUndefined();
    expect(runtime.busy).toBe(false);
    native.settingError = undefined;
    await expect(runtime.execute('explicit follow-up', { agyHumanMessage: true })).resolves.toMatchObject({ success: true });
    await runtime.changeSettings({ model: 'available-model', effort: 'low' });
    expect(runtime.reportedModel).toBe('available-model');
    expect(client.prompts).toEqual(['first', 'explicit follow-up']);
    expect(native.clients).toHaveLength(1);
    expect(runtime.hostScheduleAvailable).toBe(false);
  });

  it.each(['success', 'rejection'])('blocks after a local control timeout until the actual late %s reply', async outcome => {
    const { runtime } = initialRuntime({ hostScheduleChat: true });
    await runtime.execute('first', {});
    const client = last();
    vi.spyOn(client, 'setConfigOption').mockImplementationOnce(async () => {
      client.callbacks.onRequestDisposition(100, 'session/set_config_option', 'sent');
      throw new Error('ACP session/set_config_option timed out after 10000ms');
    });
    await expect(runtime.changeSettings({ model: 'timed-out-model' })).rejects.toThrow('timed out');
    expect(runtime.busy).toBe(true);
    await expect(runtime.execute('overlap', { agyHumanMessage: true })).rejects.toThrow('active');
    await expect(runtime.changeSettings({ model: 'overlap' })).rejects.toThrow('idle');
    client.callbacks.onRequestDisposition(100, 'session/set_config_option', 'response');
    // Success and rejection both settle the RPC. A late result never confirms a model.
    expect(runtime.reportedModel).toBeUndefined();
    expect(runtime.busy).toBe(false);
    await runtime.changeSettings({ model: outcome + '-confirmed-model' });
    await expect(runtime.execute('later explicit message', { agyHumanMessage: true })).resolves.toMatchObject({ success: true });
    expect(client.prompts).toEqual(['first', 'later explicit message']);
  });

  it.each(['end_turn', 'cancelled', 'rejected'])('waits for the actual prompt reply after cancellation timeout: %s', async ending => {
    const { runtime } = initialRuntime({ hostScheduleChat: true });
    const turn = runtime.execute('hold', { agyHumanMessage: true });
    const rejected = expect(turn).rejects.toThrow('cancellation terminal');
    await vi.waitFor(() => expect(last()?.release).toBeDefined());
    const client = last();
    vi.spyOn(client, 'sendCancel').mockImplementation(() => {});
    vi.useFakeTimers();
    try {
      await runtime.abort('cancelled');
      await vi.advanceTimersByTimeAsync(5001);
      await rejected;
      expect(runtime.busy).toBe(true);
      await expect(runtime.execute('overlap', { agyHumanMessage: true })).rejects.toThrow('active');
      await expect(runtime.changeSettings({ model: 'overlap' })).rejects.toThrow('idle');
      // The native invocation can finish its hooks after our local deadline.
      client.row('GENERIC', 'Synthetic late result', 'MODEL', 'ERROR');
      client.finish();
      if (ending === 'rejected') client.rejectPrompt(new AcpResponseError(-32603, 'Synthetic late rejection'));
      else client.release({ stopReason: ending });
      await vi.advanceTimersByTimeAsync(0);
      expect(runtime.busy).toBe(false);
      await expect(runtime.execute('later human', { agyHumanMessage: true }, vi.fn())).resolves.toMatchObject({ success: true });
      expect(client.prompts).toEqual(['hold', 'later human']);
      expect(runtime.hostScheduleAvailable).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it('serializes questions after incomplete history and permits a fresh message after question cancellation', async () => {
    const { runtime } = initialRuntime({ hostScheduleChat: true, managedCoordinator: true });
    await runtime.execute('missing terminal', { agyHumanMessage: true });
    const question = runtime.execute('ask', { agyHumanMessage: true }, vi.fn());
    await vi.waitFor(() => expect(runtime.isWaitingInput()).toBe(true));
    expect(runtime.busy).toBe(true);
    await expect(runtime.execute('overlap', { agyHumanMessage: true })).rejects.toThrow('active');
    await expect(runtime.changeSettings({ mode: 'plan' })).rejects.toThrow('idle');
    await runtime.abort('cancelled');
    await expect(question).resolves.toMatchObject({ success: false });
    expect(runtime.isWaitingInput()).toBe(false);
    expect(runtime.sendInput('late answer')).toBe(false);
    await runtime.changeSettings({ mode: 'plan' });
    await expect(runtime.execute('new objective', { agyHumanMessage: true }, vi.fn())).resolves.toMatchObject({ success: true });
    expect(last().prompts).toEqual(['missing terminal', 'ask', 'new objective']);
    expect(runtime.hostScheduleAvailable).toBe(false);
  });

  it('does not treat an error-shaped transport failure as a native reply or a process exit', async () => {
    const { runtime } = initialRuntime({ hostScheduleChat: true });
    const turn = runtime.execute('hold', { agyHumanMessage: true });
    const rejected = expect(turn).rejects.toThrow('Synthetic connection lost');
    await vi.waitFor(() => expect(last()?.rejectPrompt).toBeDefined());
    const client = last();
    client.rejectPrompt(Object.assign(new Error('Synthetic connection lost'), { code: -32602, rpcMessage: 'Unknown model' }));
    await rejected;
    expect(runtime.busy).toBe(true);
    expect(runtime.needsHumanContinuation).toBe(false);
    await expect(runtime.execute('overlap', { agyHumanMessage: true })).rejects.toThrow('active');
    await expect(runtime.changeSettings({ model: 'overlap' })).rejects.toThrow('idle');
    native.exitConfirmed = false;
    await expect(runtime.close()).rejects.toThrow('group unconfirmed');
    expect(client.prompts).toEqual(['hold']);
    expect(runtime.hostScheduleAvailable).toBe(false);
    native.exitConfirmed = true;
    await runtime.close();
  });

  it('permits retirement after a real exit during a control but still requires its group join', async () => {
    const { runtime } = initialRuntime({ hostScheduleChat: true });
    await runtime.execute('first', {});
    const client = last();
    vi.spyOn(client, 'setConfigOption').mockImplementationOnce(async () => {
      client.callbacks.onRequestDisposition(101, 'session/set_config_option', 'sent');
      client.onExit();
      throw new Error('Synthetic transport closed');
    });
    await expect(runtime.changeSettings({ model: 'interrupted' })).rejects.toThrow('could not be confirmed');
    expect(runtime.exitedBetweenTurns).toBe(true);
    expect(runtime.busy).toBe(false);
    expect(runtime.canRetireForContextReset).toBe(true);
    await expect(runtime.execute('same dead transport', { agyHumanMessage: true })).rejects.toThrow('closed unexpectedly');
    native.exitConfirmed = false;
    await expect(runtime.close()).rejects.toThrow('group unconfirmed');
    expect(client.prompts).toEqual(['first']);
    native.exitConfirmed = true;
    await runtime.close();
  });

  it('defers bridge changes on a fresh idle main host without granting timer admission', async () => {
    const { runtime } = initialRuntime({ hostScheduleChat: true });
    await runtime.start();
    expect(runtime.hostScheduleAvailable).toBe(false);
    expect(runtime.canDeferForegroundTools).toBe(true);
    const turn = runtime.execute('hold', {});
    await vi.waitFor(() => expect(last()?.release).toBeDefined());
    expect(runtime.canDeferForegroundTools).toBe(false);
    last().finish(); last().release({ stopReason: 'end_turn' });
    await turn;
  });
  it.each([false, true])('forwards forced file token storage to the ACP process (worker=%s)', async delegationWorker => {
    vi.stubEnv('AGY_CLI_FORCE_FILE_TOKEN_STORAGE', 'false');
    executor = createExecutor(new DirectoryGuard([cwd]), { type: 'agy', agy: { forceFileTokenStorage: true } },
      cwd, 'synthetic-thread', undefined, undefined, { delegationWorker }) as AgyExecutor;
    await executor.execute('fixture');
    expect(last().launch.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('true');
    expect(process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('false');
  });
  it.each(['confirmed', 'worker', 'loaded', 'mutation', 'extra args', 'planner mismatch', 'missing', 'wrong nonce', 'wrong source',
    'rewritten planner', 'malformed call', 'missing Stop',
    'wrong step', 'wrong status', 'late post-tool', 'other unfinished tool', 'failed Stop', 'rewritten receipt', 'idle tool'])(
    'audits management denial evidence without locking the original session: %s', async scenario => {
      const worker = scenario === 'worker';
      const { runtime, ownedSessionClosed } = initialRuntime({ hostScheduleChat: !worker, worker,
        sessionId: scenario === 'loaded' ? native.sessionId : undefined });
      const turn = runtime.execute('hold', {});
      await vi.waitFor(() => expect(last()?.release).toBeDefined());
      const client = last();
      const args = scenario === 'malformed call' ? null : scenario === 'mutation' ? { Action: 'kill' }
        : scenario === 'extra args' ? { Action: 'unsupported', TaskId: 'other' } : { Action: 'unsupported' };
      client.row('PLANNER_RESPONSE', '');
      client.rows.at(-1).tool_calls = [{ name: 'manage_task', args: scenario === 'planner mismatch' ? {} : args }];
      const step = client.cursor++;
      const decision = client.hook('PreToolUse', { stepIdx: step, toolCall: { name: 'manage_task', id: 'list-call', args } });
      expect(decision.decision).toBe('deny');
      if (scenario === 'rewritten planner') client.rows.at(-1).content += 'changed';
      if (scenario !== 'missing') {
        const text = 'Encountered error in step execution: tool call denied by pre-tool hook: ' +
          (scenario === 'wrong nonce' ? 'unrelated' : decision.reason);
        client.row('GENERIC', text, scenario === 'wrong source' ? 'SYSTEM' : 'MODEL', scenario === 'wrong status' ? 'DONE' : 'ERROR',
          scenario === 'wrong step' ? client.cursor++ : step);
      }
      client.hook('PostInvocation');
      if (scenario === 'late post-tool') client.hook('PostToolUse', { stepIdx: step });
      client.hook('PreInvocation', { initialNumSteps: client.cursor });
      if (scenario === 'other unfinished tool') {
        client.hook('PreToolUse', { stepIdx: client.cursor, toolCall: { id: 'other', name: 'other_tool', args: {} } });
        client.row('GENERIC', '', 'MODEL', 'RUNNING');
      }
      client.row('PLANNER_RESPONSE', 'Listing unavailable.');
      client.hook('PostInvocation');
      if (scenario !== 'missing Stop') client.hook('Stop', { terminationReason: scenario === 'failed Stop' ? 'ERROR' : 'NO_TOOL_CALL', error: scenario === 'failed Stop' ? 'failed' : '' });
      client.release({ stopReason: 'end_turn' });
      if (['confirmed', 'loaded', 'mutation', 'extra args', 'rewritten receipt', 'idle tool'].includes(scenario)) {
        expect(await turn).toMatchObject({ success: true, output: 'Listing unavailable.' });
        if (['confirmed', 'loaded', 'mutation', 'extra args'].includes(scenario)) {
          expect(await runtime.execute('next ordinary prompt', {})).toMatchObject({ success: true });
          expect(client.prompts).toEqual(['hold', 'next ordinary prompt']);
        } else if (scenario === 'rewritten receipt') {
          client.rows.find((r: TranscriptRecord) => r.step_index === step).content = 'changed';
          expect(runtime.blocked).toBeUndefined();
        } else {
          expect(client.hook('PreToolUse', { stepIdx: client.cursor, toolCall: { id: 'idle', name: 'manage_task', args } }).decision).toBe('deny');
          expect(runtime.blocked).toBeUndefined();
          expect(client.prompts).toEqual(['hold']);
        }
      } else if (['missing Stop', 'other unfinished tool', 'failed Stop'].includes(scenario)) {
        await expect(turn).resolves.toMatchObject({ success: scenario !== 'failed Stop' });
        await expect(runtime.execute('next human prompt', { agyHumanMessage: true })).resolves.toMatchObject({ success: true });
        expect(runtime.hostScheduleAvailable).toBe(false);
      } else {
        await expect(turn).resolves.toMatchObject({ success: true });
        expect(runtime.blocked).toBeUndefined();
        expect(client.prompts).toEqual(['hold']);
      }
      expect(native.clients).toHaveLength(1);
      expect(runtime.reusable).toBe(false);
      expect(runtime.hostScheduleAvailable).toBe(false);
      await runtime.close();
      expect(ownedSessionClosed).toHaveBeenCalledWith(client.session, undefined, undefined, undefined);
    });

  async function captureTimedSession(checkOwnership = true) {
    if (checkOwnership) await executor.configureManagedTools({ url: 'http://127.0.0.1:1', token: 'synthetic', groups: ['scheduling'] });
    const creating = executor.execute('hold');
    await vi.waitFor(() => expect(last()?.release).toBeDefined());
    const id = executor.getSessionId()!;
    if (checkOwnership) {
      expect(() => executor.checkHostScheduleSession('different-session')).toThrow();
      executor.checkHostScheduleSession(id);
    }
    const store = path.join(home, '.remote-cli', 'agy-homes', 'synthetic-thread', '.gemini', 'antigravity-cli');
    const db = path.join(store, 'conversations', id + '.db');
    const transcript = path.join(store, 'brain', id, '.system_generated', 'logs', 'transcript_full.jsonl');
    for (const file of [db, transcript]) {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, 'Synthetic history');
    }
    last().finish(); last().release({ stopReason: 'end_turn' });
    await expect(creating).resolves.toMatchObject({ success: true });
    return { id, db };
  }
  function yieldCommand(client: ReturnType<typeof last>, tool = 'run_command', args: Record<string, unknown> = {}) {
    const step = client.cursor++;
    client.hook('PreToolUse', { stepIdx: step, toolCall: { id: `call-${step}`, name: tool, args } });
    const id = client.session + '/task-' + step;
    const log = pathToFileURL(path.join(client.launch.env.HOME, '.gemini', 'antigravity-cli', 'brain', client.session,
      '.system_generated', 'tasks', `task-${step}.log`)).href;
    client.row('GENERIC', `Created At: synthetic\nTool is running as a background task with task id: ${id}\nTask Description: First line\nSecond line\nTask logs are available at: ${log}\nAdditional native instructions\ncontinued`, 'MODEL', 'RUNNING', step);
    client.hook('PostToolUse');
    return { id, log, step };
  }
  it.each(['main', 'unconfirmed control', 'timeout', 'worker'] as const)(
    'isolates model selection after a cancelled turn with unfinished command and tool errors: %s', async scenario => {
      if (scenario === 'worker') executor = new AgyExecutor(new DirectoryGuard([cwd]), {
        threadId: 'synthetic-worker', initialWorkingDirectory: cwd, delegationWorker: true,
      });
      const work = executor.execute('hold').catch(() => undefined);
      await vi.waitFor(() => expect(last()?.release).toBeDefined());
      const client = last();
      client.row('PLANNER_RESPONSE', '');
      client.rows.at(-1).tool_calls = [{ name: 'run_command', args: {} }];
      yieldCommand(client);
      client.row('GENERIC', 'Encountered error in step execution: synthetic failure', 'MODEL', 'ERROR');
      client.hook('PostInvocation');
      // Hold the actual ACP reply independently of the user's /abort acknowledgement.
      vi.spyOn(client, 'sendCancel').mockImplementationOnce(() => {});
      expect(await executor.abort(scenario === 'timeout' ? 'timed_out' : 'cancelled')).toBe(true);
      await expect(executor.setModel('next-model')).rejects.toThrow('busy');
      client.release({ stopReason: 'cancelled' });
      await work;

      const previousControls = client.controls.length;
      const setOption = vi.spyOn(client, 'setConfigOption');
      const session = executor.getSessionId()!;
      expect(client.rows.some((row: TranscriptRecord) => row.status === 'RUNNING')).toBe(true);
      if (scenario === 'worker') {
        await expect(executor.setModel('next-model')).resolves.toMatchObject({ success: true });
        expect(client.controls.length).toBeGreaterThan(previousControls);
      } else {
        await expect(executor.setEffort('low')).resolves.toMatchObject({ success: true });
        setOption.mockClear();
        native.settingFailure = scenario === 'unconfirmed control';
        if (native.settingFailure) {
          await expect(executor.setModel('next-model')).rejects.toThrow('could not be confirmed');
          expect(executor.getExecutionMetadata().model).not.toBe('next-model');
        } else {
          let finishControl!: () => void;
          native.settingWait = new Promise(resolve => { finishControl = resolve; });
          const control = executor.setModel('next-model');
          try {
            await vi.waitFor(() => expect(client.controls.at(-1)).toEqual(['model', 'next-model']));
            await expect(executor.setModel('overlapping-model')).rejects.toThrow('busy');
            expect(await client.callbacks.onPermissionRequest('Idle tool', [{ optionId: 'allow', kind: 'allow_once' }])).toBe(-1);
            expect(executor.getExecutionMetadata().model).not.toBe('next-model');
          } finally { finishControl(); }
          await expect(control).resolves.toMatchObject({ success: true });
          expect(executor.getExecutionMetadata()).toMatchObject({ model: 'next-model', modelSource: 'reported' });
        }
        expect(setOption.mock.calls).toEqual([[session, 'model', 'next-model']]);
        expect(client.controls.slice(previousControls)).toEqual([['thought_level', 'low'], ['model', 'next-model']]);
        await expect(executor.execute('fresh human follow-up', { agyHumanMessage: true })).resolves.toMatchObject({ success: true });
        await expect(executor.execute('timer', { hostScheduleSessionId: session })).rejects.toThrow();
        expect(executor.getSessionId()).toBe(session);
      }
      expect(native.clients).toHaveLength(1);
      expect(client.prompts).toEqual(scenario === 'worker' ? ['hold'] : ['hold', 'fresh human follow-up']);
    });

  function completion(client: ReturnType<typeof last>, task: { id: string; log: string }) {
    const result = `Task id "${task.id}" finished with result:\nCommand exited with code 0.\n\nCommand output:\nFirst line\r\nSecond line\r\n\nLog: ${task.log}`;
    client.row('SYSTEM_MESSAGE', NOTIFICATION_PREFIX + `[Message] timestamp=2026-01-01T00:00:00Z sender=${task.id} priority=MESSAGE_PRIORITY_HIGH content=${result}\n</SYSTEM_MESSAGE>`, 'SYSTEM');
  }
  it.each(['matched', 'missing completion', 'wrong log', 'foreign task', 'changed receipt', 'active Stop', 'ACP limit'] as const)(
    'handles a background shell completion within the original worker prompt: %s', async scenario => {
      executor = new AgyExecutor(new DirectoryGuard([cwd]), { threadId: 'synthetic-worker', initialWorkingDirectory: cwd, delegationWorker: true });
      const turn = executor.execute('hold');
      await vi.waitFor(() => expect(last()?.release).toBeDefined());
      const client = last();
      client.row('PLANNER_RESPONSE', '');
      client.rows.at(-1).tool_calls = [{ name: 'run_command', args: {} }];
      const task = yieldCommand(client);
      client.hook('PostInvocation');
      client.hook('PreInvocation', { initialNumSteps: client.cursor });
      const intervening = ordinaryTool(client, 'read_file');
      expect(client.hook('PreToolUse', intervening).decision).toBe('allow');
      client.row('GENERIC', 'Synthetic file contents', 'MODEL', 'DONE', intervening.stepIdx);
      client.hook('PostToolUse', intervening);
      client.hook('PostInvocation');
      client.hook('PreInvocation', { initialNumSteps: client.cursor });
      if (scenario === 'changed receipt') client.rows.find((row: TranscriptRecord) => row.step_index === task.step)!.content += 'changed';
      if (scenario !== 'missing completion') completion(client, { ...task,
        ...(scenario === 'wrong log' && { log: task.log + '.other' }),
        ...(scenario === 'foreign task' && { id: 'another-session/task-' + task.step }) });
      if (scenario === 'matched') {
        const next = ordinaryTool(client, 'read_file');
        expect(client.hook('PreToolUse', next).decision).toBe('allow');
        client.row('GENERIC', 'Verified output', 'MODEL', 'DONE', next.stepIdx);
        client.hook('PostToolUse', next);
      }
      client.row('PLANNER_RESPONSE', 'Finished the review');
      client.hook('PostInvocation');
      client.hook('Stop', { terminationReason: 'NO_TOOL_CALL', error: '', fullyIdle: true, continuationActive: scenario === 'active Stop' });
      client.release({ stopReason: scenario === 'ACP limit' ? 'max_turn_requests' : 'end_turn' });
      if (scenario === 'matched') await expect(turn).resolves.toMatchObject({ success: true, output: 'Finished the review' });
      else await expect(turn).resolves.toMatchObject({ success: scenario !== 'ACP limit' });
      expect(client.prompts).toEqual(['hold']);
      expect((executor as any).acp.blocked).toBeUndefined();
      await executor.destroy();
      const proof = path.join(home, '.remote-cli', 'agy-sessions', 'synthetic-worker.json.worker-policy');
      expect(JSON.parse(await fs.readFile(proof, 'utf8'))).toMatchObject({ settled: false, closed: true });
    });
  const workerLane = 'delegate-lane-00000000-0000-4000-8000-000000000001';
  const makeWorker = (workspace = cwd) => new AgyExecutor(new DirectoryGuard([workspace]), {
    delegationWorker: true, initialWorkingDirectory: workspace, threadId: workerLane,
    disposableWorkerCheckout: path.basename(path.dirname(workspace)) === workerLane.slice('delegate-lane-'.length) ? path.dirname(workspace) : undefined,
  });
  async function startInterruptibleWorker(command: boolean, options: ExecuteOptions = {}) {
    executor = makeWorker();
    const store = path.join(home, '.remote-cli', 'agy-homes', workerLane, '.gemini', 'antigravity-cli');
    const db = path.join(store, 'conversations', native.sessionId + '.db');
    await fs.mkdir(path.dirname(db), { recursive: true });
    await fs.writeFile(db, 'synthetic worker database');
    const turn = executor.execute('original objective\nhold', options);
    // A real transport can reject its outstanding request as destroy joins the group.
    const outcome = turn.catch(() => ({ success: false }));
    await vi.waitFor(() => expect(last()?.release).toBeDefined());
    const client = last();
    client.row('USER_INPUT', 'original objective', 'USER_EXPLICIT');
    client.row('SYSTEM_MESSAGE', syntheticHistory()[5].content!, 'SYSTEM');
    client.hook('PostToolUse');
    if (command) {
      client.row('PLANNER_RESPONSE', '');
      client.rows.at(-1).tool_calls = [{ name: 'run_command', args: {} }];
      yieldCommand(client);
    }
    const transcript = transcriptPath(client.launch.env.HOME, client.session);
    await fs.mkdir(path.dirname(transcript), { recursive: true });
    const flush = (rows: TranscriptRecord[] = client.rows) => fs.writeFile(transcript, rows.map(row => JSON.stringify(row)).join('\n'));
    await flush();
    return { client, outcome, db, flush };
  }

  it.each(['native cancellation', 'immediate destroy', 'in-flight foreground command', 'old command', 'command cancellation notice', 'command completion notice', 'late cancellation notice', 'recreated managed checkout'])(
    'resumes the same explicitly aborted worker after %s', async scenario => {
      if (scenario === 'recreated managed checkout') {
        cwd = path.join(home, '.remote-cli', 'delegation-workspaces', 'trees', 'a'.repeat(64), workerLane.slice('delegate-lane-'.length), 'subdir');
        await fs.mkdir(cwd, { recursive: true });
      }
      const { client, outcome, flush } = await startInterruptibleWorker(!['native cancellation', 'immediate destroy', 'in-flight foreground command'].includes(scenario));
      if (scenario === 'in-flight foreground command') {
        expect(client.hook('PreToolUse', ordinaryTool(client, 'run_command')).decision).toBe('allow');
        await flush();
      }
      if (scenario !== 'native cancellation') {
        client.sendCancel = vi.fn(); // ACP has not replied yet
        const destroy = client.destroy.bind(client);
        client.destroy = () => { client.rejectPrompt(new Error('Synthetic ACP process closed')); destroy(); };
      }
      expect(await executor.abort()).toBe(true);
      if (scenario === 'native cancellation') expect((await outcome).success).toBe(false);
      if (scenario.endsWith('notice') && scenario !== 'late cancellation notice') {
        const taskId = client.session + '/task-3';
        const log = pathToFileURL(path.join(client.launch.env.HOME, '.gemini', 'antigravity-cli', 'brain', client.session,
          '.system_generated', 'tasks', 'task-3.log')).href;
        if (scenario === 'command completion notice') completion(client, { id: taskId, log });
        else client.row('SYSTEM_MESSAGE', NOTIFICATION_PREFIX + '[Message] timestamp=2026-01-01T00:00:00Z sender=' + taskId
          + ' priority=MESSAGE_PRIORITY_LOW content=Task id "' + taskId + '" was canceled with result:\nTool execution was canceled\nLog: '
          + log + '\n</SYSTEM_MESSAGE>', 'SYSTEM');
        await flush();
      }
      await executor.destroy();
      expect((await outcome).success).toBe(false);
      expect(client.prompts).toEqual(['original objective\nhold']);
      native.loadedRows = [...structuredClone(client.rows), { ...syntheticHistory().at(-1)!, step_index: client.rows.length }];
      if (scenario === 'late cancellation notice') {
        const log = pathToFileURL(path.join(client.launch.env.HOME, '.gemini', 'antigravity-cli', 'brain', client.session,
          '.system_generated', 'tasks', 'task-3.log')).href;
        const task = client.session + '/task-3';
        const restart = native.loadedRows.at(-1)!;
        native.loadedRows.push({ ...restart, step_index: native.loadedRows.length,
          content: restart.content!.replace('server restart', 'user force cancellation') });
        native.loadedRows.push({ ...restart, step_index: native.loadedRows.length, content: NOTIFICATION_PREFIX
          + '[Message] timestamp=2026-01-01T00:00:00Z sender=' + task + ' priority=MESSAGE_PRIORITY_LOW content=Task id "'
          + task + '" was canceled with result:\nTool execution was canceled\nLog: ' + log + '\n</SYSTEM_MESSAGE>' });
      }
      if (scenario === 'recreated managed checkout') {
        await fs.rename(path.dirname(cwd), path.dirname(cwd) + '-retired');
        await fs.mkdir(cwd, { recursive: true });
      }
      const stale = makeWorker();
      executor = makeWorker();
      expect((await executor.execute('next objective')).success).toBe(true);
      expect(last().session).toBe(client.session);
      expect(last().token).toBeUndefined(); // loadSessionWithSetup, never newSessionWithSetup
      expect(last().prompts).toEqual(['next objective']);
      await expect(executor.withNativeScheduleOperation('operation', () => true, async () => {}, false)).rejects.toThrow();
      if (scenario === 'old command') {
        const pending = executor.execute('hold').catch(() => undefined);
        await vi.waitFor(() => expect(last().release).toBeDefined());
        expect(manageCommand(last(), { Action: 'status', TaskId: client.session + '/task-3' }).decision.decision).toBe('deny');
        last().release({ stopReason: 'cancelled' });
        await pending;
      }
      native.loadedRows = structuredClone(last().rows);
      await flush(native.loadedRows);
      await executor.destroy();
      await expect(stale.execute('stale claim')).rejects.toThrow();
      expect(native.clients).toHaveLength(2);
      executor = makeWorker();
      if (scenario === 'old command') await expect(executor.execute('after denial')).rejects.toThrow();
      else {
        expect((await executor.execute('third objective')).success).toBe(true);
        expect(last().prompts).toEqual(['third objective']);
        expect(last().token).toBeUndefined();
      }
    });

  it.each(['no abort', 'unconfirmed exit', 'denied tool', 'foreign wake', 'changed history', 'changed workspace',
    'changed pointer', 'missing pointer', 'replaced shared directory', 'replaced database before close', 'relay failure', 'late work', 'late permission', 'late dispatch', 'late tool error', 'missing tool hook', 'timeout', 'manager timeout', 'failed Stop', 'unknown Stop', 'ACP limit'])(
    'withholds aborted-worker continuation for %s', async scenario => {
      const { client, outcome, db, flush } = await startInterruptibleWorker(true, scenario === 'timeout' ? { inactivityTimeout: 1000 } : {});
      if (scenario === 'missing tool hook') {
        const missed = ordinaryTool(client, 'read_file');
        client.row('GENERIC', 'synthetic output', 'MODEL', 'DONE', missed.stepIdx);
        client.hook('PostInvocation');
        await flush();
      }
      if (scenario === 'denied tool') manageCommand(client, { Action: 'unsupported' });
      if (scenario === 'foreign wake') { completion(client, { id: 'foreign/task-3', log: 'another-log' }); client.hook('PostToolUse'); }
      if (scenario === 'relay failure') native.fault();
      if (scenario === 'ACP limit') client.sendCancel = vi.fn(() => client.release({ stopReason: 'max_turn_requests' }));
      if (scenario === 'timeout') await vi.waitFor(() => expect(client.cancelled).toBe(true), { timeout: 5000 });
      if (scenario !== 'no abort' && scenario !== 'timeout') await executor.abort(scenario === 'manager timeout' ? 'timed_out' : 'cancelled');
      if (scenario === 'late tool error') client.hook('PostToolUse', { error: 'Unrelated tool failure' });
      if (scenario === 'late permission') expect(await client.callbacks.onPermissionRequest('fixture', [{ optionId: 'yes', kind: 'allow_once' }])).toBe(-1);
      if (scenario === 'late dispatch') client.callbacks.onToolCall({ toolCallId: 'unexpected', name: 'run_command', status: 'pending' });
      if (scenario === 'unknown Stop') client.hook('Stop', { terminationReason: 'UNRECOGNIZED', error: '' });
      if (scenario === 'failed Stop') client.hook('Stop', { terminationReason: 'ERROR', error: 'fixture' });
      if (scenario === 'late work') { client.row('GENERIC', 'unexpected', 'MODEL', 'RUNNING'); await flush(); }
      if (scenario === 'replaced database before close') {
        await fs.rename(db, db + '.old'); await fs.copyFile(db + '.old', db);
      }
      if (scenario === 'unconfirmed exit') {
        native.exitConfirmed = false;
        await expect(executor.destroy()).rejects.toThrow('group unconfirmed');
      } else await executor.destroy();
      await outcome;
      if (scenario === 'changed history') await fs.appendFile(db, 'changed');
      if (scenario === 'missing pointer') await fs.unlink(path.join(home, '.remote-cli', 'agy-sessions', workerLane + '.json'));
      if (scenario === 'replaced shared directory') await fs.rename(cwd, cwd + '-retired');
      if (scenario === 'changed pointer') {
        const file = path.join(home, '.remote-cli', 'agy-sessions', workerLane + '.json');
        await fs.rename(file, file + '.old'); await fs.copyFile(file + '.old', file);
      }
      const workspace = scenario === 'changed workspace' ? path.join(home, 'other-workspace') : cwd;
      await fs.mkdir(workspace, { recursive: true });
      const successor = makeWorker(workspace);
      await expect(successor.execute('guarded objective')).rejects.toThrow();
      expect(native.clients).toHaveLength(1);
      expect(client.prompts).toEqual(['original objective\nhold']);
      await successor.destroy();
    });

  function manageCommand(client: ReturnType<typeof last>, args: Record<string, string>, plannerArgs = args) {
    client.row('PLANNER_RESPONSE', '');
    client.rows.at(-1).tool_calls = [{ name: 'manage_task', args: plannerArgs }];
    const stepIdx = client.cursor++;
    const payload = { stepIdx, toolCall: { name: 'manage_task', id: 'manage-' + stepIdx, args } };
    return { payload, decision: client.hook('PreToolUse', payload) };
  }
  it.each(['confirmed', 'replayed nonce'])('verifies repeated refusals across ordinary prompts: %s', async scenario => {
    const requests = [{ Action: 'send_input', TaskId: 'other/task-1', Input: 'synthetic input' },
      { Action: 'unsupported' }, {}] as Record<string, string>[];
    const reasons = new Set<string>();
    for (let turnIndex = 0; turnIndex < 2; turnIndex++) {
      const turn = executor.execute('hold');
      await vi.waitFor(() => expect(last()?.prompts).toHaveLength(turnIndex + 1));
      const client = last();
      for (const args of requests) {
        const { decision, payload } = manageCommand(client, args);
        expect(decision.decision).toBe('deny');
        expect(decision.reason).toContain('request is unavailable');
        expect(reasons.has(decision.reason)).toBe(false);
        const replay = scenario === 'replayed nonce' && turnIndex === 1;
        const reason = replay ? [...reasons][0] : decision.reason;
        reasons.add(decision.reason);
        client.row('GENERIC', 'Encountered error in step execution: tool call denied by pre-tool hook: ' + reason,
          'MODEL', 'ERROR', payload.stepIdx);
        client.hook('PostInvocation');
        client.hook('PreInvocation', { initialNumSteps: client.cursor });
        if (replay) break;
      }
      client.finish(); client.release({ stopReason: 'end_turn' });
      if (scenario === 'replayed nonce' && turnIndex === 1) {
        await expect(turn).resolves.toMatchObject({ success: true });
        expect((executor as any).acp.blocked).toBeUndefined();
      } else {
        await expect(turn).resolves.toMatchObject({ success: true, sessionAbbr: client.session.slice(0, 8) });
      }
      expect(() => executor.checkHostScheduleSession(client.session)).toThrow();
    }
    if (scenario === 'confirmed') {
      await expect(executor.execute('next ordinary prompt')).resolves.toMatchObject({ success: true });
      expect(last().prompts).toEqual(['hold', 'hold', 'next ordinary prompt']);
    }
    expect(native.clients).toHaveLength(1);
    if (scenario === 'confirmed') {
      await executor.configureManagedTools({ url: 'http://127.0.0.1:1', token: 'synthetic', groups: ['scheduling'] });
      expect(executor.hasDeferredManagedTools()).toBe(true);
    } else {
      await expect(executor.configureManagedTools({ url: 'http://127.0.0.1:1', token: 'synthetic', groups: ['scheduling'] })).resolves.toBeUndefined();
      expect(executor.hasDeferredManagedTools()).toBe(true);
    }
  });
  it.each(['unsupported', 'send_input'].flatMap(action =>
    ['foreground completion', 'delayed completion', 'missing completion', 'active continuation'].map(timing => ({ action, timing }))))(
    'preserves only live chat after $action on an outstanding foreground command: $timing', async ({ action, timing }) => {
      const { runtime, ownedSessionClosed } = initialRuntime({ hostScheduleChat: true, env: { HOME: home } });
      const turn = runtime.execute('hold', {});
      await vi.waitFor(() => expect(last()?.release).toBeDefined());
      const client = last(), task = yieldCommand(client);
      const { decision, payload } = manageCommand(client, action === 'send_input'
        ? { Action: action, TaskId: task.id, Input: 'synthetic input\n' } : { Action: action });
      expect(decision.decision).toBe(action === 'send_input' ? 'allow' : 'deny');
      if (action === 'send_input') {
        client.hook('PostToolUse', payload);
        client.row('GENERIC', `Input sent to task "${task.id}".`, 'MODEL', 'DONE', payload.stepIdx);
      } else client.row('GENERIC', 'Encountered error in step execution: tool call denied by pre-tool hook: ' + decision.reason,
        'MODEL', 'ERROR', payload.stepIdx);
      client.hook('PostInvocation');
      client.hook('PreInvocation', { initialNumSteps: client.cursor });
      if (timing === 'foreground completion') completion(client, task);
      client.finish(); client.release({ stopReason: 'end_turn' });
      await expect(turn).resolves.toMatchObject({ success: true });
      if (timing !== 'foreground completion') {
        expect(runtime.blocked).toBeUndefined();
        expect(client.prompts).toEqual(['hold']);
        if (timing !== 'missing completion') {
          client.hook('PostToolUse', { stepIdx: task.step, toolCall: { name: 'run_command', id: 'call-' + task.step, args: {} } });
          client.hook('PreInvocation', { initialNumSteps: client.cursor });
          completion(client, task);
          client.row('PLANNER_RESPONSE', 'Command finished.');
          client.hook('PostInvocation');
          expect(runtime.busy).toBe(false);
          client.hook('Stop', { terminationReason: 'NO_TOOL_CALL', error: '', fullyIdle: true, continuationActive: timing === 'active continuation' });
        }
      }
      if (timing === 'active continuation') {
        expect(runtime.blocked).toBeUndefined();
        expect(client.prompts).toEqual(['hold']);
      } else if (timing !== 'missing completion') {
        await expect(runtime.execute('next ordinary prompt', {})).resolves.toMatchObject({ success: true });
        expect(client.prompts).toEqual(['hold', 'next ordinary prompt']);
      }
      expect(native.clients).toHaveLength(1);
      expect(runtime.reusable).toBe(false);
      expect(runtime.hostScheduleAvailable).toBe(false);
      await runtime.close();
      expect(ownedSessionClosed).toHaveBeenCalledWith(client.session, undefined, undefined, undefined);
    });
  it('keeps native input errors ordinary alongside an owned background sibling without a post hook', async () => {
    const turn = executor.execute('hold');
    await vi.waitFor(() => expect(last()?.release).toBeDefined());
    const client = last(), target = yieldCommand(client);
    const args = { Action: 'send_input', TaskId: target.id, Input: 'synthetic' };
    client.row('PLANNER_RESPONSE', '');
    client.rows.at(-1).tool_calls = [{ name: 'run_command', args: {} }, { name: 'manage_task', args }];
    const sibling = yieldCommand(client);
    const payload = { stepIdx: client.cursor++, toolCall: { id: 'input', name: 'manage_task', args } };
    expect(client.hook('PreToolUse', payload).decision).toBe('allow');
    client.hook('PostToolUse', { ...payload, error: 'Input closed' });
    client.row('GENERIC', 'Encountered error in step execution: Input closed', 'MODEL', 'ERROR', payload.stepIdx);
    client.hook('PostInvocation'); client.hook('PreInvocation', { initialNumSteps: client.cursor });
    completion(client, target); completion(client, sibling);
    client.finish(); client.release({ stopReason: 'end_turn' });
    await expect(turn).resolves.toMatchObject({ success: true });
    await expect(executor.execute('follow-up')).resolves.toMatchObject({ success: true });
  });

  it.each(['foreign target', 'unowned target', 'worker', 'scheduled', 'wrong receipt', 'missing receipt', 'missing callback', 'changed callback'])(
    'keeps input ownership and receipt checks: %s', async scenario => {
      const { runtime } = initialRuntime({ hostScheduleChat: true, worker: scenario === 'worker', env: { HOME: home } });
      const turn = runtime.execute('hold', scenario === 'scheduled' ? { hostScheduleSessionId: native.sessionId } : {});
      turn.catch(() => undefined);
      await vi.waitFor(() => expect(last()?.release).toBeDefined());
      const client = last(), task = yieldCommand(client);
      const args = { Action: 'send_input', TaskId: scenario === 'foreign target' ? 'foreign/task-1'
        : scenario === 'unowned target' ? client.session + '/task-999' : task.id, Input: 'synthetic input' };
      const { payload, decision } = manageCommand(client, args);
      const denied = ['foreign target', 'unowned target', 'worker', 'scheduled'].includes(scenario);
      expect(decision.decision).toBe(denied ? 'deny' : 'allow');
      if (denied) client.row('GENERIC', 'Encountered error in step execution: tool call denied by pre-tool hook: ' + decision.reason, 'MODEL', 'ERROR', payload.stepIdx);
      else {
        if (scenario !== 'missing callback') client.hook('PostToolUse', { ...payload,
          toolCall: { ...payload.toolCall, id: scenario === 'changed callback' ? 'foreign' : payload.toolCall.id } });
        if (scenario !== 'missing receipt') client.row('GENERIC', `Input sent to task "${scenario === 'wrong receipt' ? 'foreign/task-1' : task.id}".`, 'MODEL', 'DONE', payload.stepIdx);
      }
      client.hook('PostInvocation'); client.hook('PreInvocation', { initialNumSteps: client.cursor });
      completion(client, task); client.finish(); client.release({ stopReason: 'end_turn' });
      if (scenario === 'foreign target' || scenario === 'unowned target') {
        await expect(turn).resolves.toMatchObject({ success: true });
        await expect(runtime.execute('follow-up', {})).resolves.toMatchObject({ success: true });
      } else {
        await turn.catch(() => undefined);
        expect(runtime.blocked).toBeUndefined();
      }
      expect(runtime.hostScheduleAvailable).toBe(denied && scenario !== 'worker');
    });

  it.each(['DONE', 'ERROR'])('reads historical same-session status without claiming ownership: %s', async status => {
    const { runtime } = initialRuntime({ hostScheduleChat: true });
    const turn = runtime.execute('hold', {});
    await vi.waitFor(() => expect(last()?.release).toBeDefined());
    const client = last();
    const { payload, decision } = manageCommand(client, { Action: 'status', TaskId: client.session + '/task-999' });
    expect(decision.decision).toBe('allow');
    const error = 'Task was not found';
    client.hook('PostToolUse', { ...payload, error: status === 'ERROR' ? error : '' });
    client.row('GENERIC', status === 'ERROR' ? 'Encountered error in step execution: ' + error : 'Native historical status', 'MODEL', status, payload.stepIdx);
    client.hook('PostInvocation'); client.hook('PreInvocation', { initialNumSteps: client.cursor });
    client.finish(); client.release({ stopReason: 'end_turn' });
    await expect(turn).resolves.toMatchObject({ success: true });
    await expect(runtime.execute('follow-up', {})).resolves.toMatchObject({ success: true });
    expect(native.clients).toHaveLength(1);
  });

  it.each(['foreground', 'idle', 'forged command', 'foreign session', 'worker', 'scheduled'])(
    'handles a still-running native notice without claiming exit: %s', async scenario => {
      const { runtime } = initialRuntime({ hostScheduleChat: true, worker: scenario === 'worker', env: { HOME: home } });
      const turn = runtime.execute('hold', scenario === 'scheduled' ? { hostScheduleSessionId: native.sessionId } : {});
      turn.catch(() => undefined);
      await vi.waitFor(() => expect(last()?.release).toBeDefined());
      const client = last();
      const args = { CommandLine: 'sleep 25', NotificationTimeoutSeconds: 2 };
      client.row('PLANNER_RESPONSE', ''); client.rows.at(-1).tool_calls = [{ name: 'run_command', args }];
      const task = yieldCommand(client, 'run_command', args);
      client.hook('PostInvocation');
      if (scenario === 'idle') {
        client.hook('PreInvocation', { initialNumSteps: client.cursor });
        client.finish(); client.release({ stopReason: 'end_turn' });
        await turn;
      }
      client.hook('PreInvocation', { initialNumSteps: client.cursor });
      client.row('SYSTEM_MESSAGE', NOTIFICATION_PREFIX + `[Message] timestamp=2026-01-01T00:00:00Z sender=${scenario === 'foreign session' ? 'foreign/task-1' : task.id} priority=MESSAGE_PRIORITY_HIGH content=Background command is still running after 2s: ${scenario === 'forged command' ? 'other' : 'sleep 25'}\n</SYSTEM_MESSAGE>`, 'SYSTEM');
      client.row('PLANNER_RESPONSE', 'Still waiting'); client.hook('PostInvocation');
      if (scenario === 'foreground' || scenario === 'idle') {
        expect(runtime.blocked).toBeUndefined();
        if (scenario === 'idle') {
          client.hook('Stop', { terminationReason: 'NO_TOOL_CALL', error: '', fullyIdle: false, continuationActive: false });
          expect(runtime.blocked).toBeUndefined();
        }
        client.hook('PreInvocation', { initialNumSteps: client.cursor });
        completion(client, task);
        client.finish();
        if (scenario === 'foreground') { client.release({ stopReason: 'end_turn' }); await turn; }
        await expect(runtime.execute('after completion', {})).resolves.toMatchObject({ success: true });
      } else {
        expect(runtime.blocked).toBeUndefined();
        client.finish(); client.release({ stopReason: 'end_turn' }); await turn.catch(() => undefined);
        await expect(runtime.execute('follow-up', {})).resolves.toMatchObject({ success: true });
      }
    });

  it.each(['foreign session', 'extra argument', 'worker', 'scheduled', 'planner mismatch'])(
    'checks target, scope and receipt for a status refusal: %s', async scenario => {
      const { runtime, ownedSessionClosed } = initialRuntime({ hostScheduleChat: true, env: { HOME: home },
        worker: scenario === 'worker' });
      const turn = runtime.execute('hold', scenario === 'scheduled' ? { hostScheduleSessionId: native.sessionId } : {});
      await vi.waitFor(() => expect(last()?.release).toBeDefined());
      const client = last();
      const task = scenario === 'missing creation' ? undefined : yieldCommand(client);
      const args: Record<string, string> = { Action: 'status', TaskId: task?.id ?? client.session + '/task-0' };
      if (scenario === 'foreign session') args.TaskId = 'other/task-0';
      if (scenario === 'unknown target') args.TaskId = client.session + '/task-999';
      if (scenario === 'extra argument') args.extra = 'unexpected';
      const { decision, payload } = manageCommand(client, args, scenario === 'planner mismatch' ? { Action: 'unsupported' } : args);
      expect(decision.decision).toBe('deny');
      const unavailable = ['foreign session', 'unknown target', 'extra argument', 'missing creation'].includes(scenario);
      if (unavailable) {
        expect(decision.reason).toContain('request is unavailable');
        // A refusal for another target never discloses this session's tasks.
        expect(decision.reason).not.toContain(client.session);
      } else {
        expect(runtime.blocked).toBeUndefined();
      }
      client.row('GENERIC', 'Encountered error in step execution: tool call denied by pre-tool hook: ' + decision.reason,
        'MODEL', 'ERROR', payload.stepIdx);
      client.hook('PostInvocation');
      client.hook('PreInvocation', { initialNumSteps: client.cursor });
      if (unavailable && task) completion(client, task);
      client.finish(); client.release({ stopReason: 'end_turn' });
      if (unavailable) {
        await expect(turn).resolves.toMatchObject({ success: true });
        await expect(runtime.execute('next ordinary prompt', {})).resolves.toMatchObject({ success: true });
        expect(client.prompts).toEqual(['hold', 'next ordinary prompt']);
      } else {
        await expect(turn).resolves.toMatchObject({ success: true });
        expect(runtime.blocked).toBeUndefined();
        expect(client.prompts).toEqual(['hold']);
      }
      expect(runtime.hostScheduleAvailable).toBe(scenario === 'foreign session');
      expect(runtime.reusable).toBe(scenario === 'foreign session');
      await runtime.close();
      expect(ownedSessionClosed).toHaveBeenCalledWith(client.session, undefined, undefined, undefined);
    });
  // Native AGY 1.5.13 status shape (isolated ACP probe): a DONE GENERIC row at the
  // manage_task step, prefixed by repeated timestamps, naming the task, status and log.
  function statusReply(client: ReturnType<typeof last>, payload: { stepIdx: number }, task: { id: string; log: string },
    state: 'RUNNING' | 'DONE', options: { target?: string; status?: string } = {}) {
    const stamp = 'Created At: 2026-01-01T00:00:00Z\nCompleted At: 2026-01-01T00:00:00Z\n';
    const output = state === 'DONE' ? 'Log output:\nFirst line\r\nSecond line\r\n\nLast progress: 1s ago\n' : '';
    client.row('GENERIC', stamp + stamp + `Task: ${options.target ?? task.id}\nStatus: ${state}\nLog: ${task.log}\n` + output,
      'MODEL', options.status ?? 'DONE', payload.stepIdx);
  }
  it.each(['list', 'status', 'kill', 'send_input'].flatMap(action => (action === 'send_input' ? [0, 1, 2, 3] : [0, 1, 2]).map(position => ({ action, position }))))(
    'supports ordinary parallel $action at batch position $position and defers a changed bridge', async ({ action, position }) => {
      const turn = executor.execute('hold');
      await vi.waitFor(() => expect(last()?.release).toBeDefined());
      const client = last();
      client.row('PLANNER_RESPONSE', '');
      client.rows.at(-1).tool_calls = [{ name: 'run_command', args: {} }, { name: 'run_command', args: {} }, { name: 'run_command', args: {} }];
      const task = yieldCommand(client);
      for (let index = 0; index < 2; index++) {
        const stepIdx = client.cursor++, toolCall = { name: 'run_command', id: 'sibling-' + stepIdx, args: {} };
        expect(client.hook('PreToolUse', { stepIdx, toolCall }).decision).toBe('allow');
        client.hook('PostToolUse', { stepIdx, toolCall });
        client.row('GENERIC', 'Completed sibling', 'MODEL', 'DONE', stepIdx);
      }
      client.hook('PostInvocation'); client.hook('PreInvocation', { initialNumSteps: client.cursor });
      const args = action === 'list' ? { Action: action } : { Action: action, TaskId: task.id, ...(action === 'send_input' ? { Input: 'synthetic input' } : {}) };
      const calls = Array.from({ length: 3 }, (_, index) => index === position || position === 3 ? { name: 'manage_task', args }
        : { name: 'run_command', args: {} });
      client.row('PLANNER_RESPONSE', ''); client.rows.at(-1).tool_calls = calls;
      const payloads = calls.map(tool => ({ stepIdx: client.cursor++, toolCall: { ...tool, id: 'parallel-' + client.cursor } }));
      // Native may issue all pre-hooks before any receipt or post-hook.
      for (const payload of payloads) expect(client.hook('PreToolUse', payload).decision).toBe('allow');
      for (const [index, payload] of payloads.entries()) {
        client.hook('PostToolUse', payload);
        const text = action === 'send_input' && (index === position || position === 3) ? `Created At: synthetic\nInput sent to task "${task.id}".` : index !== position ? 'Sibling completed' : action === 'list' ? 'Native task inventory'
          : action === 'status' ? 'Task: ' + task.id + '\nStatus: RUNNING\nLog: ' + task.log : 'Task "' + task.id + '" cancelled.';
        client.row('GENERIC', text, 'MODEL', 'DONE', payload.stepIdx);
      }
      if (action === 'kill') client.row('SYSTEM_MESSAGE', NOTIFICATION_PREFIX + '[Message] timestamp=2026-01-01T00:00:00Z sender=' + task.id
        + ' priority=MESSAGE_PRIORITY_LOW content=Task id "' + task.id + '" was canceled with result:\nTool execution was canceled\nLog: '
        + task.log + '\n</SYSTEM_MESSAGE>', 'SYSTEM');
      else completion(client, task);
      client.hook('PostInvocation'); client.hook('PreInvocation', { initialNumSteps: client.cursor });
      client.finish(); client.release({ stopReason: 'end_turn' });
      await expect(turn).resolves.toMatchObject({ success: true });
      if (action === 'kill') {
        await executor.configureManagedTools({ url: 'http://127.0.0.1:1', token: 'replacement', groups: ['scheduling'] });
        expect(executor.hasDeferredManagedTools()).toBe(true);
      }
      await expect(executor.execute('ordinary follow-up', { agyHumanMessage: true })).resolves.toMatchObject({ success: true });
      expect(last()).toBe(client);
      expect(client.prompts).toEqual(['hold', 'ordinary follow-up']);
    });

  it.each(['list', 'status', 'kill', 'send_input'])('keeps a native %s error separate from command exit and permission authority', async action => {
    const turn = executor.execute('hold');
    await vi.waitFor(() => expect(last()?.release).toBeDefined());
    const client = last(), task = yieldCommand(client);
    const { payload, decision } = manageCommand(client, action === 'list' ? { Action: action } : { Action: action, TaskId: task.id, ...(action === 'send_input' ? { Input: 'synthetic' } : {}) });
    expect(decision.decision).toBe('allow');
    const error = 'Native task operation refused';
    client.hook('PostToolUse', { ...payload, error });
    client.row('GENERIC', 'Encountered error in step execution: ' + error, 'MODEL', 'ERROR', payload.stepIdx);
    client.hook('PostInvocation'); client.hook('PreInvocation', { initialNumSteps: client.cursor });
    completion(client, task);
    client.finish(); client.release({ stopReason: 'end_turn' });
    await expect(turn).resolves.toMatchObject({ success: true });
    await expect(executor.execute('new foreground')).resolves.toMatchObject({ success: true });
    expect(client.prompts).toEqual(['hold', 'new foreground']);
  });

  it.each([['status', 'status'], ['kill', 'kill'], ['status', 'kill'], ['kill', 'status']])(
    'correlates concurrent native management calls independently: %s / %s', async (first, second) => {
      const turn = executor.execute('hold');
      await vi.waitFor(() => expect(last()?.release).toBeDefined());
      const client = last(), tasks = [yieldCommand(client), yieldCommand(client)];
      const calls = [first, second].map((action, index) => ({ name: 'manage_task', args: { Action: action, TaskId: tasks[index].id } }));
      client.row('PLANNER_RESPONSE', ''); client.rows.at(-1).tool_calls = calls;
      const payloads = calls.map(call => ({ stepIdx: client.cursor++, toolCall: { ...call, id: 'control-' + client.cursor } }));
      for (const payload of payloads) expect(client.hook('PreToolUse', payload).decision).toBe('allow');
      for (const payload of [...payloads].reverse()) client.hook('PostToolUse', payload);
      for (const [index, payload] of payloads.entries()) {
        const task = tasks[index];
        client.row('GENERIC', calls[index].args.Action === 'status' ? 'Task: ' + task.id + '\nStatus: RUNNING\nLog: ' + task.log
          : 'Task "' + task.id + '" cancelled.', 'MODEL', 'DONE', payload.stepIdx);
      }
      for (const [index, task] of tasks.entries()) {
        if (calls[index].args.Action === 'status') completion(client, task);
        else client.row('SYSTEM_MESSAGE', NOTIFICATION_PREFIX + '[Message] timestamp=2026-01-01T00:00:00Z sender=' + task.id
          + ' priority=MESSAGE_PRIORITY_LOW content=Task id "' + task.id + '" was canceled with result:\nTool execution was canceled\nLog: '
          + task.log + '\n</SYSTEM_MESSAGE>', 'SYSTEM');
      }
      client.hook('PostInvocation'); client.hook('PreInvocation', { initialNumSteps: client.cursor });
      client.finish(); client.release({ stopReason: 'end_turn' });
      await expect(turn).resolves.toMatchObject({ success: true });
      await expect(executor.execute('next ordinary input')).resolves.toMatchObject({ success: true });
      expect(client.prompts).toEqual(['hold', 'next ordinary input']);
    });

  function ownedStatus(client: ReturnType<typeof last>, task: { id: string; log: string }, state: 'RUNNING' | 'DONE') {
    const { payload, decision } = manageCommand(client, { Action: 'status', TaskId: task.id });
    expect(decision.decision).toBe('allow');
    statusReply(client, payload, task, state);
    client.hook('PostToolUse', payload);
    client.hook('PostInvocation');
    client.hook('PreInvocation', { initialNumSteps: client.cursor });
    return payload;
  }
  function deliverPost(client: ReturnType<typeof last>, task: { step: number }) {
    client.hook('PostToolUse', { stepIdx: task.step, toolCall: { name: 'run_command', id: `call-${task.step}`, args: {} } });
  }
  function ordinaryTool(client: ReturnType<typeof last>, name: string) {
    const args = name === 'write_file' ? { Path: path.join(cwd, 'synthetic'), Content: 'fixture' } : { query: 'synthetic' };
    client.row('PLANNER_RESPONSE', '');
    client.rows.at(-1).tool_calls = [{ name, args }];
    const stepIdx = client.cursor++;
    return { stepIdx, toolCall: { id: 'ordinary-' + stepIdx, name, args } };
  }
  it('continues the same main chat after foreground tool failures and two settled status reads', async () => {
    const { id } = await captureTimedSession();
    const turn = executor.execute('hold');
    turn.catch(() => undefined);
    await vi.waitFor(() => expect(last().prompts).toHaveLength(2));
    const client = last();
    for (const name of ['read_file', 'write_file', 'search_web', 'mcp_fixture_lookup', 'previously_unseen_tool']) {
      const payload = ordinaryTool(client, name);
      expect(client.hook('PreToolUse', payload).decision).toBe('allow');
      client.hook('PostToolUse', { ...payload, error: 'synthetic failure' });
      client.row('GENERIC', 'Completed At: synthetic\nEncountered error in step execution: synthetic failure', 'MODEL', 'ERROR', payload.stepIdx);
      client.hook('PostInvocation');
      client.hook('PreInvocation', { initialNumSteps: client.cursor });
    }
    const first = yieldCommand(client), second = yieldCommand(client);
    for (const task of [first, second]) {
      deliverPost(client, task);
      completion(client, task);
      ownedStatus(client, task, 'DONE');
    }
    client.finish('Synthetic final answer'); client.release({ stopReason: 'end_turn' });
    await expect(turn).resolves.toMatchObject({ success: true, output: 'Synthetic final answer' });
    await expect(executor.execute('ordinary follow-up')).resolves.toMatchObject({ success: true });
    expect(executor.getSessionId()).toBe(id);
    expect(client.prompts).toEqual(['hold', 'hold', 'ordinary follow-up']);
    expect(native.clients).toHaveLength(1);
    executor.checkHostScheduleSession(id);
    await expect(executor.execute('scheduled follow-up', { hostScheduleSessionId: id })).resolves.toMatchObject({ success: true });
    expect(client.prompts.filter((prompt: string) => prompt === 'scheduled follow-up')).toHaveLength(1);
    await expect(executor.configureManagedTools()).resolves.toBeUndefined();
    expect(executor.hasDeferredManagedTools()).toBe(true);
    native.loadedRows = structuredClone(client.rows);
    await fs.writeFile(transcriptPath(client.launch.env.HOME, id), client.rows.map((row: TranscriptRecord) => JSON.stringify(row)).join('\n'));
    await executor.destroy();
    expect(native.confirmTranscript).toHaveBeenCalledWith(client.rows);
    executor = make();
    await expect(executor.execute('after clean retirement')).resolves.toMatchObject({ success: true });
    expect(executor.getSessionId()).toBe(id);
    expect(last().prompts).toEqual(['after clean retirement']);
    expect(native.clients).toHaveLength(2);
  });
  it.each(['missing pre', 'duplicate pre', 'duplicate post', 'permission declined', 'missing post and receipt', 'missing post', 'wrong call', 'different error', 'denial text', 'foreign row', 'unfinished',
    'rewritten planner', 'rewritten receipt', 'missing receipt', 'missing Stop', 'continued Stop', 'cancelled'])(
    'separates human admission from ordinary result auditing: %s', async scenario => {
      const turn = executor.execute('hold');
      turn.catch(() => undefined);
      await vi.waitFor(() => expect(last()?.release).toBeDefined());
      const client = last();
      const task = yieldCommand(client);
      completion(client, task);
      ownedStatus(client, task, 'DONE');
      const payload = ordinaryTool(client, 'write_file');
      const error = scenario === 'denial text' ? 'tool call denied by pre-tool hook: synthetic' : 'synthetic failure';
      if (scenario !== 'missing pre') expect(client.hook('PreToolUse', payload).decision).toBe('allow');
      if (scenario === 'duplicate pre') client.hook('PreToolUse', payload);
      if (scenario === 'permission declined') {
        expect(await client.callbacks.onPermissionRequest('Synthetic permission', [{ optionId: 'deny', kind: 'reject_once' }])).toBe(-1);
      }
      if (!scenario.startsWith('missing post')) client.hook('PostToolUse', { ...payload, error, toolCall: {
        ...payload.toolCall, id: scenario === 'wrong call' ? 'unrelated' : payload.toolCall.id } });
      if (scenario === 'duplicate post') client.hook('PostToolUse', { ...payload, error });
      if (scenario !== 'missing receipt' && scenario !== 'missing post and receipt') client.row('GENERIC',
        'Encountered error in step execution: ' + (scenario === 'different error' ? 'another failure' : error),
        scenario === 'foreign row' ? 'SYSTEM' : 'MODEL', scenario === 'unfinished' ? 'RUNNING' : 'ERROR', payload.stepIdx);
      client.hook('PostInvocation');
      if (scenario === 'rewritten planner') client.rows.at(-2).content += 'changed';
      if (scenario === 'rewritten receipt') client.rows.at(-1).status = 'DONE';
      client.hook('PreInvocation', { initialNumSteps: client.cursor });
      client.row('PLANNER_RESPONSE', 'Final answer'); client.hook('PostInvocation');
      if (scenario !== 'missing Stop') client.hook('Stop', { terminationReason: 'NO_TOOL_CALL', error: '',
        fullyIdle: true, continuationActive: scenario === 'continued Stop' });
      client.release({ stopReason: scenario === 'cancelled' ? 'cancelled' : 'end_turn' });
      const failure = await turn.catch(error => error);
      if (['missing pre', 'missing post and receipt', 'missing post', 'missing receipt', 'unfinished', 'permission declined', 'denial text', 'continued Stop', 'missing Stop', 'cancelled', 'different error', 'foreign row'].includes(scenario)) {
        expect(failure).toMatchObject({ success: scenario !== 'cancelled' });
        expect(executor.needsAgyHumanRecovery('next-human-message')).toBe(false);
      } else {
        expect(failure).toMatchObject({ success: true });
      }
      expect((executor as any).acp.blocked).toBeUndefined();
      expect(client.prompts).toEqual(['hold']);
      expect(() => executor.checkHostScheduleSession(client.session)).toThrow();
      if (!(failure instanceof Error)) {
        await expect(executor.execute('explicit human follow-up', { agyHumanMessage: true })).resolves.toMatchObject({ success: true });
        await expect(executor.setModel('synthetic-next')).resolves.toMatchObject({ success: true });
        expect(client.prompts).toEqual(['hold', 'explicit human follow-up']);
      }
    });
  /** Native AGY 1.5.13 shape of `read_file` missing `Path`: planner, INVALID, no tool hooks or ACP dispatch. */
  function rejectedRead(client: ReturnType<typeof last>, args: Record<string, unknown> | undefined = {},
    options: { error?: string; text?: string; name?: string } = {}) {
    client.row('PLANNER_RESPONSE', '');
    client.rows.at(-1).tool_calls = [args === undefined ? { name: options.name ?? 'read_file' } : { name: options.name ?? 'read_file', args }];
    const error = options.error ?? "invalid arguments:\n- missing property 'Path'";
    client.row('GENERIC', 'Created At: synthetic\nCompleted At: synthetic\n' + (options.text ?? 'Error invalid tool call: ' + error),
      'MODEL', 'INVALID');
    client.rows.at(-1).error = error;
    return client.cursor - 1;
  }
  function correctedRead(client: ReturnType<typeof last>) {
    const args = { Path: path.join(cwd, 'synthetic.txt') };
    client.row('PLANNER_RESPONSE', '');
    client.rows.at(-1).tool_calls = [{ name: 'read_file', args }];
    const stepIdx = client.cursor++;
    const payload = { stepIdx, toolCall: { id: 'corrected-' + stepIdx, name: 'read_file', args } };
    expect(client.hook('PreToolUse', payload).decision).toBe('allow');
    client.callbacks.onToolCall?.({ toolCallId: payload.toolCall.id, name: 'read_file', status: 'in_progress', rawInput: args });
    client.row('GENERIC', 'Showing lines 1-1 of 1\n1: synthetic', 'MODEL', 'DONE', stepIdx);
    client.hook('PostToolUse', { ...payload, error: '' });
    client.callbacks.onToolResult?.({ toolCallId: payload.toolCall.id, name: 'read_file', status: 'completed', rawInput: args });
  }
  it.each(['same turn', 'next turn', 'optional argument', 'scheduled turn'])(
    'continues the same session after a verified native argument rejection: %s', async scenario => {
      native.agentVersion = '1.5.13';
      const { id } = await captureTimedSession();
      const turn = executor.execute('hold', scenario === 'scheduled turn' ? { hostScheduleSessionId: id } : {});
      turn.catch(() => undefined);
      await vi.waitFor(() => expect(last().prompts).toHaveLength(2));
      const client = last();
      rejectedRead(client, scenario === 'optional argument' ? { StartLine: 1 } : undefined);
      client.hook('PostInvocation');
      client.hook('PreInvocation', { initialNumSteps: client.cursor });
      if (scenario === 'same turn') {
        correctedRead(client);
        client.hook('PostInvocation');
        client.hook('PreInvocation', { initialNumSteps: client.cursor });
      }
      client.finish('Synthetic final answer'); client.release({ stopReason: 'end_turn' });
      await expect(turn).resolves.toMatchObject({ success: true, output: 'Synthetic final answer' });
      if (scenario === 'next turn') {
        const next = executor.execute('hold');
        next.catch(() => undefined);
        await vi.waitFor(() => expect(client.prompts).toHaveLength(3));
        correctedRead(client);
        client.hook('PostInvocation');
        client.hook('PreInvocation', { initialNumSteps: client.cursor });
        client.finish(); client.release({ stopReason: 'end_turn' });
        await expect(next).resolves.toMatchObject({ success: true });
      }
      await expect(executor.execute('ordinary follow-up')).resolves.toMatchObject({ success: true });
      expect(executor.getSessionId()).toBe(id);
      expect(native.clients).toHaveLength(1);
      await expect(executor.configureManagedTools()).resolves.toBeUndefined();
      expect(executor.hasDeferredManagedTools()).toBe(true);
      native.loadedRows = structuredClone(client.rows);
      await fs.writeFile(transcriptPath(client.launch.env.HOME, id), client.rows.map((row: TranscriptRecord) => JSON.stringify(row)).join('\n'));
      await executor.destroy();
      executor = make();
      vi.spyOn(executor, 'listModels').mockResolvedValue([{ id: 'synthetic-model', displayName: 'Original' }]);
      await expect(executor.setModel('synthetic-model')).resolves.toMatchObject({ success: true, modelPendingConfirmation: true });
      await expect(executor.execute('resume once')).resolves.toMatchObject({ success: true });
      expect(executor.getSessionId()).toBe(id);
      expect(last().prompts).toEqual(['resume once']);
    });
  it.each(['unknown version', 'other version', 'unknown tool', 'protected tool', 'present Path', 'extra argument', 'mistyped argument',
    'wrong error field', 'wrong receipt text', 'ERROR status', 'foreign source', 'planner text', 'two calls', 'non-adjacent planner',
    'pre hook', 'post before receipt', 'post hook', 'ACP dispatch', 'ACP dispatch without input', 'rewritten receipt', 'rewritten planner',
    'previous invocation', 'continued Stop', 'cancelled', 'worker'])(
    'separates native validation evidence from dispatch or terminal faults: %s', async scenario => {
      native.agentVersion = scenario === 'unknown version' ? undefined : scenario === 'other version' ? '1.5.20' : '1.5.13';
      const { runtime } = initialRuntime({ hostScheduleChat: scenario !== 'worker', worker: scenario === 'worker' });
      const turn = runtime.execute('hold', {});
      turn.catch(() => undefined);
      await vi.waitFor(() => expect(last()?.release).toBeDefined());
      const client = last();
      if (scenario === 'previous invocation') {
        // The receipt predates the invocation whose PostInvocation observes it.
        rejectedRead(client);
        client.hook('PreInvocation', { initialNumSteps: client.cursor });
        client.hook('PostInvocation');
      } else {
        const args = scenario === 'present Path' ? { Path: path.join(cwd, 'x') } : scenario === 'extra argument' ? { AbsolutePath: 'x' }
          : scenario === 'mistyped argument' ? { StartLine: '1' } : {};
        const step = rejectedRead(client, args, {
          name: scenario === 'unknown tool' ? 'previously_unseen_tool' : scenario === 'protected tool' ? 'run_command' : undefined,
          error: scenario === 'wrong error field' ? 'invalid arguments' : undefined,
          text: scenario === 'wrong receipt text' ? "Error invalid tool call: missing property 'Path'" : undefined });
        const receipt = client.rows.at(-1), planner = client.rows.at(-2);
        if (scenario === 'ERROR status') receipt.status = 'ERROR';
        if (scenario === 'foreign source') receipt.source = 'SYSTEM';
        if (scenario === 'planner text') planner.content = 'Reading.';
        if (scenario === 'two calls') planner.tool_calls.push({ name: 'read_file', args: {} });
        if (scenario === 'non-adjacent planner') { planner.step_index -= 1; client.rows.sort((a: TranscriptRecord, b: TranscriptRecord) => a.step_index - b.step_index); }
        const payload = { stepIdx: step, toolCall: { id: 'rejected', name: 'read_file', args } };
        if (scenario === 'pre hook') client.hook('PreToolUse', payload);
        if (scenario === 'post before receipt') client.hook('PostToolUse', payload);
        client.hook('PostInvocation');
        if (scenario === 'post hook') client.hook('PostToolUse', { ...payload, error: '' });
        if (scenario === 'ACP dispatch') client.callbacks.onToolCall?.({ toolCallId: 'x', name: 'read_file', status: 'in_progress', rawInput: {} });
        if (scenario === 'ACP dispatch without input') client.callbacks.onToolResult?.({ toolCallId: 'x', name: 'read_file', status: 'completed' });
        if (scenario === 'rewritten receipt') receipt.content += 'changed';
        if (scenario === 'rewritten planner') planner.tool_calls = [{ name: 'read_file', args: { StartLine: 2 } }];
      }
      client.hook('PreInvocation', { initialNumSteps: client.cursor });
      client.row('PLANNER_RESPONSE', 'Final answer'); client.hook('PostInvocation');
      client.hook('Stop', { terminationReason: 'NO_TOOL_CALL', error: '', fullyIdle: true, continuationActive: scenario === 'continued Stop' });
      client.release({ stopReason: scenario === 'cancelled' ? 'cancelled' : 'end_turn' });
      if (['unknown version', 'other version', 'unknown tool', 'protected tool', 'present Path', 'extra argument', 'mistyped argument', 'planner text'].includes(scenario)) {
        await expect(turn).resolves.toMatchObject({ success: true });
        expect(runtime.canDeferForegroundTools).toBe(true);
        await expect(runtime.execute('next ordinary prompt', {})).resolves.toMatchObject({ success: true });
        expect(client.prompts).toEqual(['hold', 'next ordinary prompt']);
      } else {
        await turn.catch(() => undefined);
        expect(runtime.blocked).toBeUndefined();
        expect(client.prompts).toEqual(['hold']);
        expect(runtime.reusable).toBe(false);
      }
    });
  it('keeps a completed turn available despite missing tool evidence', async () => {
    const turn = executor.execute('hold');
    turn.catch(() => undefined);
    await vi.waitFor(() => expect(last()?.release).toBeDefined());
    const client = last();
    client.row('PLANNER_RESPONSE', '');
    client.rows.at(-1).tool_calls = [{ name: 'read_file', args: {} }];
    client.row('GENERIC', "Error invalid tool call: invalid arguments:\n- missing property 'Path'", 'MODEL', 'INVALID');
    client.hook('PostInvocation');
    client.hook('PreInvocation', { initialNumSteps: client.cursor });
    client.finish(); client.release({ stopReason: 'end_turn' });
    await expect(turn).resolves.toMatchObject({ success: true });
    expect((executor as any).acp.blocked).toBeUndefined();
    expect(client.prompts).toEqual(['hold']);
  });
  it('keeps ordinary failed-tool evidence scoped away from a worker turn', async () => {
    const { runtime } = initialRuntime({ worker: true, env: { HOME: home } });
    const turn = runtime.execute('hold', {});
    await vi.waitFor(() => expect(last()?.release).toBeDefined());
    const client = last(), payload = ordinaryTool(client, 'write_file');
    expect(client.hook('PreToolUse', payload).decision).toBe('allow');
    client.hook('PostToolUse', { ...payload, error: 'synthetic failure' });
    client.row('GENERIC', 'Encountered error in step execution: synthetic failure', 'MODEL', 'ERROR', payload.stepIdx);
    client.hook('PostInvocation');
    client.hook('PreInvocation', { initialNumSteps: client.cursor });
    client.finish(); client.release({ stopReason: 'end_turn' });
    await turn;
    expect(runtime.blocked).toBeUndefined();
    expect(runtime.reusable).toBe(false);
    expect(client.prompts).toEqual(['hold']);
  });
  it.each(['restored', 'live'])('defers managed tools after the first scheduled turn with a %s verified error', async source => {
    const { id } = await captureTimedSession();
    const failedTool = async () => {
      const turn = executor.execute('hold', { hostScheduleSessionId: id });
      await vi.waitFor(() => {
        expect(native.clients).toHaveLength(source === 'live' ? 2 : 1);
        expect(last()?.prompts).toHaveLength(source === 'live' ? 1 : 2);
      });
      const client = last();
      const args = { Path: path.join(cwd, 'synthetic-file') };
      client.row('PLANNER_RESPONSE', ''); client.rows.at(-1).tool_calls = [{ name: 'read_file', args }];
      const payload = { stepIdx: client.cursor++, toolCall: { id: 'synthetic-read', name: 'read_file', args } };
      expect(client.hook('PreToolUse', payload).decision).toBe('allow');
      client.hook('PostToolUse', { ...payload, error: 'synthetic failure' });
      client.row('GENERIC', 'Encountered error in step execution: synthetic failure', 'MODEL', 'ERROR', payload.stepIdx);
      client.hook('PostInvocation'); client.hook('PreInvocation', { initialNumSteps: client.cursor });
      client.finish(); client.release({ stopReason: 'end_turn' });
      await expect(turn).resolves.toMatchObject({ success: true });
    };
    if (source === 'restored') await failedTool();
    native.loadedRows = structuredClone(last().rows);
    await fs.writeFile(transcriptPath(last().launch.env.HOME, id), last().rows.map((row: TranscriptRecord) => JSON.stringify(row)).join('\n'));
    await executor.destroy();
    executor = make();
    if (source === 'live') await failedTool();
    else await expect(executor.execute('first timer', { hostScheduleSessionId: id })).resolves.toMatchObject({ success: true });
    const client = last();
    await executor.configureManagedTools({ url: 'http://127.0.0.1:1', token: 'synthetic-new', groups: ['scheduling'] });
    expect(executor.hasDeferredManagedTools()).toBe(true);
    await expect(executor.execute('human follow-up', { agyHumanMessage: true })).resolves.toMatchObject({ success: true });
    await expect(executor.execute('second timer', { hostScheduleSessionId: id })).resolves.toMatchObject({ success: true });
    expect(last()).toBe(client);
    expect(client.launch.env.REMOTE_CLI_TOOL_GROUPS).toBeUndefined();
    native.loadedRows = structuredClone(client.rows);
    await fs.writeFile(transcriptPath(client.launch.env.HOME, id), client.rows.map((row: TranscriptRecord) => JSON.stringify(row)).join('\n'));
    client.onExit();
    await Promise.resolve();
    await expect(resume('fresh human after idle exit')).resolves.toMatchObject({ success: true });
    expect(last().session).toBe(id);
    expect(last().launch.sessionLoadTimeoutMs).toBe(60_000);
    expect(last().launch.sessionCreateTimeoutMs).toBeUndefined();
    expect(last().prompts).toEqual(['fresh human after idle exit']);
    expect(last().launch.env.REMOTE_CLI_TOOL_GROUPS).toBe('["scheduling"]');
    expect(executor.hasDeferredManagedTools()).toBe(false);
  });

  it.each(['paired failure', 'success', 'ordinary', 'cancelled', 'ACP limit', 'unknown Stop', 'empty error', 'not idle', 'wrong session',
    'duplicate Stop', 'missing Stop', 'missing PostInvocation', 'relay fault', 'lost ACP response'])(
    'reports confirmed host-scheduled AGY failure only for a paired native terminal (%s)', async scenario => {
      const { id } = await captureTimedSession();
      const options = scenario === 'ordinary' ? {} : { hostScheduleSessionId: id };
      const turn = executor.execute('check failure\nhold', options);
      await vi.waitFor(() => expect(last().prompts.at(-1)).toBe('check failure\nhold'));
      const client = last();
      if (scenario === 'success') client.row('PLANNER_RESPONSE', 'Scheduled reply');
      if (scenario !== 'missing PostInvocation') client.hook('PostInvocation');
      const stop = { terminationReason: scenario === 'unknown Stop' ? 'UNKNOWN' : scenario === 'success' ? 'NO_TOOL_CALL' : 'ERROR',
        ...(scenario === 'wrong session' && { conversationId: 'other-synthetic-session' }),
        error: ['empty error', 'success'].includes(scenario) ? '' : 'Synthetic inference failure', fullyIdle: scenario !== 'not idle', continuationActive: false };
      if (scenario !== 'missing Stop') client.hook('Stop', stop);
      if (scenario === 'duplicate Stop') client.hook('Stop', stop);
      if (scenario === 'relay fault') native.fault();
      if (scenario === 'lost ACP response') client.rejectPrompt(new Error('Synthetic transport loss'));
      else client.release({ stopReason: scenario === 'cancelled' ? 'cancelled' : scenario === 'ACP limit' ? 'max_tokens' : 'end_turn' });
      if (['wrong session', 'relay fault', 'lost ACP response'].includes(scenario)) {
        await expect(turn).rejects.toThrow();
      } else {
        const result = await turn;
        expect(result.success).toBe(scenario === 'success' || scenario === 'missing Stop');
        if (['paired failure', 'unknown Stop', 'empty error', 'duplicate Stop'].includes(scenario)) expect(result).toHaveProperty('confirmedHostScheduleFailure', true);
        else expect(result).not.toHaveProperty('confirmedHostScheduleFailure');
      }
      if (['paired failure', 'ordinary', 'success', 'unknown Stop', 'empty error', 'duplicate Stop'].includes(scenario)) expect(() => executor.checkHostScheduleSession(id)).not.toThrow();
      else expect(() => executor.checkHostScheduleSession(id)).toThrow();
    });

  it.each(['question', 'permission'])('declines unattended input once with %s first', async first => {
    const { id } = await captureTimedSession();
    const required = vi.fn(), stream = vi.fn();
    const options = { hostScheduleSessionId: id, onUnattendedInputRequired: required, onStream: stream };
    const turn = executor.execute('scheduled\nhold', options);
    await vi.waitFor(() => expect(last().prompts.at(-1)).toBe('scheduled\nhold'));
    const client = last();
    const permission = async () => expect(await client.callbacks.onPermissionRequest('Choose', [{ optionId: 'q0_yes', kind: 'allow_once' }])).toBe(-1);
    if (first === 'permission') await permission();
    const question = ordinaryTool(client, 'ask_question');
    expect(client.hook('PreToolUse', question).decision).toBe('deny');
    expect(required).toHaveBeenCalledOnce();
    if (first === 'question') await permission();
    expect(required).toHaveBeenCalledOnce();
    expect(executor.isWaitingInput()).toBe(false);
    expect(stream).not.toHaveBeenCalled();
    client.release({ stopReason: 'cancelled' });
    await expect(turn).resolves.toMatchObject({ success: false });
  });
  it.each(['timer', 'foreground', 'replayed reason'])('checks parallel management refusals on a bound chat: %s', async scenario => {
    const { id } = await captureTimedSession();
    const client = last(), before = client.prompts.length;
    const turn = executor.execute('hold', scenario === 'timer' ? { hostScheduleSessionId: id } : {});
    await vi.waitFor(() => expect(client.prompts).toHaveLength(before + 1));
    const calls = ['status', 'kill'].map(Action => ({ name: 'manage_task', args: { Action, TaskId: 'other/task-1' } }));
    client.row('PLANNER_RESPONSE', '');
    client.rows.at(-1).tool_calls = calls;
    const denials = calls.map((call, index) => {
      const step = client.cursor++;
      const decision = client.hook('PreToolUse', { stepIdx: step, toolCall: { id: 'refused-' + index, ...call } });
      expect(decision.decision).toBe('deny');
      return { step, reason: decision.reason };
    });
    for (const { step, reason } of denials) {
      client.row('GENERIC', 'Encountered error in step execution: tool call denied by pre-tool hook: '
        + (scenario === 'replayed reason' ? denials[0].reason : reason), 'MODEL', 'ERROR', step);
    }
    client.hook('PostInvocation');
    client.hook('PreInvocation', { initialNumSteps: client.cursor });
    client.finish(); client.release({ stopReason: 'end_turn' });
    await expect(turn).resolves.toMatchObject({ success: true });
    if (scenario === 'replayed reason') {
      expect(() => executor.checkHostScheduleSession(id)).toThrow();
      return;
    }
    executor.checkHostScheduleSession(id);
    await expect(executor.execute('next timer', { hostScheduleSessionId: id })).resolves.toMatchObject({ success: true });
    expect(last()).toBe(client);
  });

  function rejectNativeSchedule(client: ReturnType<typeof last>, parallel = false, ordinaryFailure = false) {
    const history = deniedScheduleHistory(parallel, parallel ? 2 : 1);
    client.row('PLANNER_RESPONSE', '');
    client.rows.at(-1).tool_calls = history[0].tool_calls;
    const base = client.rows.at(-1).step_index;
    for (const [offset, call] of history[0].tool_calls!.entries()) {
      const payload = { stepIdx: client.cursor++, toolCall: { id: 'rejected-' + offset, ...(call as object) } };
      expect(client.hook('PreToolUse', payload).decision).toBe((call as any).name === 'schedule' ? 'deny' : 'allow');
      if ((call as any).name !== 'schedule') {
        client.hook('PostToolUse', { ...payload, ...(ordinaryFailure ? { error: 'Synthetic write failure' } : {}) });
        if (ordinaryFailure) Object.assign(history[offset + 1], { status: 'ERROR', content: 'Encountered error in step execution: Synthetic write failure' });
      }
      client.rows.push({ ...history[offset + 1], step_index: base + offset + 1 });
    }
    client.hook('PostInvocation');
    client.hook('PreInvocation', { initialNumSteps: client.cursor });
    client.finish(); client.release({ stopReason: 'end_turn' });
  }

  it.each([false, true])('keeps future CLI timers after a live native schedule denial (parallel=%s)', async parallel => {
    const { id } = await captureTimedSession();
    const client = last(), before = client.prompts.length;
    const turn = executor.execute('scheduled hold\nhold', { hostScheduleSessionId: id });
    await vi.waitFor(() => expect(client.prompts).toHaveLength(before + 1));
    rejectNativeSchedule(client, parallel);
    await expect(turn).resolves.toMatchObject({ success: true });
    executor.checkHostScheduleSession(id);
    await expect(executor.execute('next bound occurrence', { hostScheduleSessionId: id })).resolves.toMatchObject({ success: true });
    await expect(executor.execute('human follow-up')).resolves.toMatchObject({ success: true });
    expect(last()).toBe(client);
    expect(client.tasks.size).toBe(0);
    expect(client.prompts).toHaveLength(before + 3);
  });

  it.each(['worker', 'missing id', 'duplicate', 'args mismatch'])(
    'withholds settled continuity after an ineligible native schedule denial: %s', async scenario => {
      const settledPrompt = vi.fn();
      const { runtime } = initialRuntime({ worker: scenario === 'worker', hostScheduleChat: scenario !== 'worker', settledPrompt });
      const turn = runtime.execute('hold', {});
      await vi.waitFor(() => expect(last()?.release).toBeDefined());
      const client = last(), rows = deniedScheduleHistory();
      client.row('PLANNER_RESPONSE', ''); client.rows.at(-1).tool_calls = rows[0].tool_calls;
      const step = client.cursor++;
      const call = { id: 'rejected', ...(rows[0].tool_calls![0] as object) };
      if (scenario === 'missing id') delete (call as { id?: string }).id;
      if (scenario === 'args mismatch') Object.assign(call, { args: { Prompt: 'Different call' } });
      const payload = { stepIdx: step, toolCall: call };
      if (scenario === 'duplicate') client.hook('PreToolUse', payload);
      expect(client.hook('PreToolUse', payload).decision).toBe('deny');
      expect((runtime as any).continuityUnsafe).toBe(true);
      expect(settledPrompt).toHaveBeenCalledWith(false);
      client.row('GENERIC', rows[1].content, 'MODEL', 'ERROR', step);
      client.hook('PostInvocation'); client.hook('PreInvocation', { initialNumSteps: client.cursor });
      client.finish(); client.release({ stopReason: 'end_turn' });
      await turn;
      if (scenario === 'worker') expect((runtime as any).workerFault).toBe(true);
      expect(runtime.reusable).toBe(false);
      expect(settledPrompt).not.toHaveBeenCalledWith(true);
    });

  it('keeps ordinary error checkpoints independent of parallel native schedule rejections', async () => {
    const { id } = await captureTimedSession();
    const client = last(), before = client.prompts.length;
    const turn = executor.execute('hold', { hostScheduleSessionId: id });
    await vi.waitFor(() => expect(client.prompts).toHaveLength(before + 1));
    rejectNativeSchedule(client, true, true);
    await expect(turn).resolves.toMatchObject({ success: true });
    executor.checkHostScheduleSession(id);
    await saveTranscript(client, id);
    native.loadedRows = structuredClone(client.rows);
    await executor.destroy(); executor = make();
    await expect(executor.execute('checkpoint occurrence', { hostScheduleSessionId: id })).resolves.toMatchObject({ success: true });
    expect(last()).not.toBe(client);
    expect(last().prompts).toEqual(['checkpoint occurrence']);
    expect(last().session).toBe(id);
    executor.checkHostScheduleSession(id);
  });

  it('continues ordinary and pinned chat after a verified scheduled-turn tool error', async () => {
    const { runtime, ownedSessionClosed } = initialRuntime({ hostScheduleChat: true, env: { HOME: home } });
    const turn = runtime.execute('hold', { hostScheduleSessionId: native.sessionId });
    await vi.waitFor(() => expect(last()?.release).toBeDefined());
    const client = last(), payload = ordinaryTool(client, 'mcp_fixture_lookup');
    expect(client.hook('PreToolUse', payload).decision).toBe('allow');
    client.hook('PostToolUse', { ...payload, error: 'synthetic failure' });
    client.row('GENERIC', 'Encountered error in step execution: synthetic failure', 'MODEL', 'ERROR', payload.stepIdx);
    client.hook('PostInvocation');
    const args = { CommandLine: 'sleep 25', NotificationTimeoutSeconds: 60 };
    const task = yieldCommand(client, 'run_command', args);
    client.hook('PreInvocation', { initialNumSteps: client.cursor });
    client.row('PLANNER_RESPONSE', 'Scheduled answer'); client.hook('PostInvocation');
    client.hook('Stop', { terminationReason: 'NO_TOOL_CALL', error: '', fullyIdle: false, continuationActive: false });
    client.release({ stopReason: 'end_turn' });
    await expect(turn).resolves.toMatchObject({ success: true });
    expect(runtime.reusable).toBe(false);
    expect(runtime.hostScheduleAvailable).toBe(false);
    expect(runtime.waitingForCommand).toBe(true);
    expect(runtime.blocked).toBeUndefined();
    expect(runtime.hostScheduleAvailable).toBe(false);
    client.hook('PostToolUse', { stepIdx: task.step, toolCall: { name: 'run_command', id: `call-${task.step}`, args } });
    client.hook('PreInvocation', { initialNumSteps: client.cursor });
    client.row('SYSTEM_MESSAGE', NOTIFICATION_PREFIX + `[Message] timestamp=2026-01-01T00:00:00Z sender=${task.id} priority=MESSAGE_PRIORITY_HIGH content=Background command is still running after 60s: sleep 25\n</SYSTEM_MESSAGE>`, 'SYSTEM');
    client.row('PLANNER_RESPONSE', 'Still running');
    client.hook('PostInvocation');
    client.hook('Stop', { terminationReason: 'NO_TOOL_CALL', error: '', fullyIdle: false, continuationActive: false });
    expect(runtime.waitingForCommand).toBe(true);
    expect(runtime.hostScheduleAvailable).toBe(false);
    idleShell(client, task, false);
    expect(runtime.waitingForCommand).toBe(false);
    expect(runtime.hostScheduleAvailable).toBe(true);
    await expect(runtime.execute('next ordinary prompt', {})).resolves.toMatchObject({ success: true });
    await expect(runtime.execute('next scheduled prompt', { hostScheduleSessionId: native.sessionId })).resolves.toMatchObject({ success: true });
    expect(client.prompts).toEqual(['hold', 'next ordinary prompt', 'next scheduled prompt']);
    expect(native.clients).toHaveLength(1);
    expect(runtime.reusable).toBe(false);
    await runtime.close();
    expect(ownedSessionClosed).toHaveBeenCalledWith(client.session, undefined, undefined, undefined);
  });
  it.each(['wrong call', 'different error', 'missing Stop', 'permission declined'])(
    'retains scheduling audits without locking completed chat for %s', async scenario => {
      const { runtime } = initialRuntime({ hostScheduleChat: true, env: { HOME: home } });
      const turn = runtime.execute('hold', { hostScheduleSessionId: native.sessionId });
      turn.catch(() => undefined);
      await vi.waitFor(() => expect(last()?.release).toBeDefined());
      const client = last(), payload = ordinaryTool(client, 'write_file');
      expect(client.hook('PreToolUse', payload).decision).toBe('allow');
      if (scenario === 'permission declined') {
        expect(await client.callbacks.onPermissionRequest('Synthetic permission', [{ optionId: 'deny', kind: 'reject_once' }])).toBe(-1);
      }
      client.hook('PostToolUse', { ...payload, error: 'synthetic failure', toolCall: {
        ...payload.toolCall, id: scenario === 'wrong call' ? 'unrelated' : payload.toolCall.id } });
      client.row('GENERIC', 'Encountered error in step execution: ' +
        (scenario === 'different error' ? 'another failure' : 'synthetic failure'), 'MODEL', 'ERROR', payload.stepIdx);
      client.hook('PostInvocation');
      client.hook('PreInvocation', { initialNumSteps: client.cursor });
      client.row('PLANNER_RESPONSE', 'Final answer'); client.hook('PostInvocation');
      if (scenario !== 'missing Stop') client.hook('Stop', { terminationReason: 'NO_TOOL_CALL', error: '',
        fullyIdle: true, continuationActive: false });
      client.release({ stopReason: 'end_turn' });
      await expect(turn).resolves.toMatchObject({ success: true });
      expect(runtime.blocked).toBeUndefined();
      expect(runtime.hostScheduleAvailable).toBe(false);
      expect(client.prompts).toEqual(['hold']);
    });
  it.each(['list', 'status', 'kill'])('does not grant management %s during scheduled error recovery', async action => {
    const { runtime } = initialRuntime({ hostScheduleChat: true, env: { HOME: home } });
    const turn = runtime.execute('hold', { hostScheduleSessionId: native.sessionId });
    turn.catch(() => undefined);
    await vi.waitFor(() => expect(last()?.release).toBeDefined());
    const client = last(), task = yieldCommand(client);
    const args = action === 'list' ? { Action: action } : { Action: action, TaskId: task.id };
    const { decision } = manageCommand(client, args);
    expect(decision.decision).toBe('deny');
    client.row('GENERIC', 'Encountered error in step execution: tool call denied by pre-tool hook: ' + decision.reason,
      'MODEL', 'ERROR', client.cursor - 1);
    client.hook('PostInvocation');
    client.finish(); client.release({ stopReason: 'end_turn' });
    await expect(turn).resolves.toMatchObject({ success: true });
    expect(runtime.blocked).toBeUndefined();
    expect(runtime.hostScheduleAvailable).toBe(false);
    expect(client.prompts).toEqual(['hold']);
  });
  /** A completion notification that proposes one more shell. The shell is always denied. */
  function idleShell(client: ReturnType<typeof last>, task: { id: string; log: string; step: number }, post = true) {
    if (post) deliverPost(client, task);
    client.hook('PreInvocation', { initialNumSteps: client.cursor });
    completion(client, task);
    const args = { CommandLine: 'touch synthetic-extra-shell' };
    client.row('PLANNER_RESPONSE', '');
    client.rows.at(-1).tool_calls = [{ name: 'run_command', args }];
    const step = client.cursor++;
    const decision = client.hook('PreToolUse', { stepIdx: step, toolCall: { name: 'run_command', id: 'idle-shell-' + step, args } });
    expect(decision.decision).toBe('deny');
    client.row('GENERIC', 'Encountered error in step execution: tool call denied by pre-tool hook: ' + decision.reason, 'MODEL', 'ERROR', step);
    const ending = client.hook('PostInvocation');
    expect(ending?.decision).not.toBe('allow');
    if (ending?.terminationBehavior === 'terminate') {
      client.hook('Stop', { terminationReason: 'TERMINAL_CUSTOM_HOOK', error: '', fullyIdle: true, continuationActive: false });
    } else {
      client.hook('PreInvocation', { initialNumSteps: client.cursor });
      client.row('PLANNER_RESPONSE', 'The extra command was not run.');
      client.hook('PostInvocation');
      client.hook('Stop', { terminationReason: 'NO_TOOL_CALL', error: '', fullyIdle: true, continuationActive: false });
    }
  }
  function idleQuiet(client: ReturnType<typeof last>, task: { id: string; log: string; step: number }, post = true) {
    if (post) deliverPost(client, task);
    client.hook('PreInvocation', { initialNumSteps: client.cursor });
    completion(client, task);
    client.row('PLANNER_RESPONSE', 'Command finished.');
    client.hook('PostInvocation');
    client.hook('Stop', { terminationReason: 'NO_TOOL_CALL', error: '', fullyIdle: true, continuationActive: false });
  }
  it.each(['two restarts', 'with tool error', 'changed planner', 'changed nonce', 'missing Stop', 'unconfirmed exit'])(
    'restores only clean ordinary chat after an idle shell refusal: %s', async scenario => {
      const { id } = await captureTimedSession();
      const { client, task } = await commandTurn(prompt => executor.execute(prompt), 2, false);
      if (scenario === 'missing Stop') {
        const hook = client.hook.bind(client);
        client.hook = (event: string, ...args: unknown[]) => event === 'Stop' ? {} : hook(event, ...args);
      }
      idleShell(client, task);
      if (scenario === 'with tool error') {
        const turn = executor.execute('hold');
        await vi.waitFor(() => expect(client.prompts).toHaveLength(3));
        const payload = ordinaryTool(client, 'read_file');
        expect(client.hook('PreToolUse', payload).decision).toBe('allow');
        client.hook('PostToolUse', { ...payload, error: 'synthetic error' });
        client.row('GENERIC', 'Encountered error in step execution: synthetic error', 'MODEL', 'ERROR', payload.stepIdx);
        client.hook('PostInvocation');
        client.hook('PreInvocation', { initialNumSteps: client.cursor });
        client.finish(); client.release({ stopReason: 'end_turn' });
        await expect(turn).resolves.toMatchObject({ success: true });
      }
      const pointer = path.join(home, '.remote-cli', 'agy-sessions', 'synthetic-thread.json');
      for (let restart = 1; restart <= 2; restart++) {
        const rows = structuredClone(last().rows) as TranscriptRecord[];
        const denied = rows.findIndex(row => row.content?.includes('tool call denied by pre-tool hook'));
        expect(denied).toBeGreaterThan(0);
        if (scenario === 'changed nonce') rows[denied].content += 'changed';
        if (scenario === 'changed planner') rows[denied - 1].content += 'changed';
        // Model a mismatch even when the filesystem fingerprint at retirement is intact.
        await fs.writeFile(transcriptPath(last().launch.env.HOME, id), rows.map(row => JSON.stringify(row)).join('\n'));
        native.loadedRows = rows;
        if (scenario === 'unconfirmed exit') {
          native.exitConfirmed = false;
          await expect(executor.destroy()).rejects.toThrow();
          expect(JSON.parse(await fs.readFile(pointer, 'utf8')).hostScheduleCheckpoint).toBeUndefined();
          return;
        }
        await executor.destroy();
        executor = make();
        expect(() => executor.checkHostScheduleSession(id)).toThrow();
        if (scenario === 'missing Stop') {
          await expect(executor.execute('unconfirmed')).rejects.toThrow('pending work is unconfirmed');
          expect(native.clients).toHaveLength(1);
          return;
        }
        const saved = JSON.parse(await fs.readFile(pointer, 'utf8')).hostScheduleCheckpoint;
        expect(saved).toMatchObject({ policy: 'host-timed-chat-v3', commands: { idleDenialHistory: expect.stringMatching(/^[a-f0-9]{64}$/) } });
        if (scenario.startsWith('changed')) {
          await expect(executor.execute('changed evidence')).rejects.toThrow();
          expect(native.clients).toHaveLength(1);
          expect(JSON.parse(await fs.readFile(pointer, 'utf8')).hostScheduleCheckpoint).toEqual(saved);
          return;
        }
        vi.spyOn(executor, 'listModels').mockResolvedValue([{ id: 'synthetic-model', displayName: 'Original' }]);
        await expect(executor.setModel('synthetic-model')).resolves.toMatchObject({ success: true, modelPendingConfirmation: true });
        expect(JSON.parse(await fs.readFile(pointer, 'utf8')).hostScheduleCheckpoint).toEqual(saved);
        const prompt = 'ordinary restart ' + restart;
        await expect(executor.execute(prompt)).resolves.toMatchObject({ success: true });
        expect(executor.getSessionId()).toBe(id);
        expect(native.clients).toHaveLength(restart + 1);
        expect(last().prompts).toEqual([prompt]);
        expect(() => executor.checkHostScheduleSession(id)).toThrow();
        if (restart === 2) await expect(executor.setModel('synthetic-model')).resolves.toMatchObject({ success: true });
        await executor.configureManagedTools({ url: 'http://127.0.0.1:1', token: 'synthetic-new', groups: [] });
        expect(executor.hasDeferredManagedTools()).toBe(true);
      }
      const stale = executor.execute('hold');
      await vi.waitFor(() => expect(last().prompts).toHaveLength(2));
      const { decision, payload } = manageCommand(last(), { Action: 'status', TaskId: task.id });
      expect(decision.decision).toBe('allow');
      last().hook('PostToolUse', { ...payload, error: 'Task was not found' });
      last().row('GENERIC', 'Encountered error in step execution: Task was not found',
        'MODEL', 'ERROR', payload.stepIdx);
      last().finish(); last().release({ stopReason: 'end_turn' });
      await expect(stale).resolves.toMatchObject({ success: true });
    });
  async function commandTurn(run: (prompt: string) => Promise<unknown>, count: number, complete: boolean) {
    const turn = run('hold');
    turn.catch(() => undefined);
    await vi.waitFor(() => expect(last()?.prompts).toHaveLength(count));
    const client = last(), task = yieldCommand(client);
    if (complete) completion(client, task);
    client.finish(); client.release({ stopReason: 'end_turn' });
    await expect(turn).resolves.toMatchObject({ success: true });
    return { client, task };
  }
  it.each(['running', 'done', 'running then done', 'exit race', 'late query on a later turn'])(
    'admits a read-only native status for an owned ordinary command: %s', async scenario => {
      const { runtime } = initialRuntime({ hostScheduleChat: true, env: { HOME: home } });
      let prompts = ['hold'];
      if (scenario === 'late query on a later turn') {
        const { task } = await commandTurn(prompt => runtime.execute(prompt, {}), 1, true);
        const turn = runtime.execute('hold', {});
        turn.catch(() => undefined);
        await vi.waitFor(() => expect(last().prompts).toHaveLength(2));
        ownedStatus(last(), task, 'DONE');
        last().finish(); last().release({ stopReason: 'end_turn' });
        await expect(turn).resolves.toMatchObject({ success: true });
        prompts = ['hold', 'hold'];
      } else {
        const turn = runtime.execute('hold', {});
        turn.catch(() => undefined);
        await vi.waitFor(() => expect(last()?.release).toBeDefined());
        const client = last(), task = yieldCommand(client);
        if (scenario === 'done') completion(client, task);
        if (scenario === 'exit race') {
          // Native looked up a running task, then reported its exit before flushing the wake.
          const { payload, decision } = manageCommand(client, { Action: 'status', TaskId: task.id });
          expect(decision.decision).toBe('allow');
          statusReply(client, payload, task, 'DONE');
          client.hook('PostToolUse', payload);
          completion(client, task);
          client.hook('PostInvocation');
          client.hook('PreInvocation', { initialNumSteps: client.cursor });
        } else {
          ownedStatus(client, task, scenario === 'done' ? 'DONE' : 'RUNNING');
        }
        if (scenario === 'running then done') {
          completion(client, task);
          ownedStatus(client, task, 'DONE');
          ownedStatus(client, task, 'DONE');
        }
        if (scenario === 'running') completion(client, task);
        client.finish(); client.release({ stopReason: 'end_turn' });
        await expect(turn).resolves.toMatchObject({ success: true, output: 'Synthetic result' });
      }
      expect(runtime.blocked).toBeUndefined();
      await expect(runtime.execute('next ordinary prompt', {})).resolves.toMatchObject({ success: true });
      expect(last().prompts).toEqual([...prompts, 'next ordinary prompt']);
      expect(native.clients).toHaveLength(1);
      // A read-only query does not revoke the host's existing schedule eligibility.
      expect(runtime.hostScheduleAvailable).toBe(true);
    });
  it.each(['wrong reply target', 'error reply', 'missing reply', 'changed reply', 'wrong callback', 'repeated callback', 'replayed step'])(
    'withholds scheduling authority without locking chat after changed status evidence: %s', async scenario => {
      const { runtime } = initialRuntime({ hostScheduleChat: true, env: { HOME: home } });
      const turn = runtime.execute('hold', {});
      turn.catch(() => undefined);
      await vi.waitFor(() => expect(last()?.release).toBeDefined());
      const client = last(), task = yieldCommand(client);
      const { payload, decision } = manageCommand(client, { Action: 'status', TaskId: task.id });
      expect(decision.decision).toBe('allow');
      if (scenario !== 'missing reply') statusReply(client, payload, task, 'RUNNING', {
        target: scenario === 'wrong reply target' ? client.session + '/task-999' : undefined,
        status: scenario === 'error reply' ? 'ERROR' : undefined });
      client.hook('PostToolUse', scenario === 'wrong callback' ? { ...payload, toolCall: { ...payload.toolCall, id: 'another-call' } } : payload);
      if (scenario === 'repeated callback') client.hook('PostToolUse', payload);
      if (scenario === 'changed reply') client.rows.at(-1).content += 'changed';
      if (scenario === 'replayed step') expect(client.hook('PreToolUse', payload).decision).toBe('deny');
      completion(client, task);
      client.finish(); client.release({ stopReason: 'end_turn' });
      await turn.catch(() => undefined);
      expect(runtime.blocked).toBeUndefined();
      expect(client.prompts).toEqual(['hold']);
      expect(runtime.hostScheduleAvailable).toBe(false);
    });
  it.each(['unsupported', 'send_input', 'status'])(
    'composes a prior %s request with a delayed completion that proposes another shell', async action => {
      const { id } = await captureTimedSession();
      const turn = executor.execute('hold');
      turn.catch(() => undefined);
      await vi.waitFor(() => expect(last().prompts).toHaveLength(2));
      const client = last(), task = yieldCommand(client);
      if (action === 'status') ownedStatus(client, task, 'RUNNING');
      else {
        const { payload, decision } = manageCommand(client, action === 'unsupported' ? { Action: 'unsupported' }
          : { Action: 'send_input', TaskId: task.id, Input: 'synthetic input\n' });
        expect(decision.decision).toBe(action === 'send_input' ? 'allow' : 'deny');
        if (action === 'send_input') {
          client.hook('PostToolUse', payload);
          client.row('GENERIC', `Input sent to task "${task.id}".`, 'MODEL', 'DONE', payload.stepIdx);
        } else client.row('GENERIC', 'Encountered error in step execution: tool call denied by pre-tool hook: ' + decision.reason,
          'MODEL', 'ERROR', payload.stepIdx);
        client.hook('PostInvocation');
        client.hook('PreInvocation', { initialNumSteps: client.cursor });
      }
      client.finish(); client.release({ stopReason: 'end_turn' });
      await expect(turn).resolves.toMatchObject({ success: true });
      // A premature message stays outside ACP. A due timer waits only on an eligible host.
      expect((executor as any).acp.blocked).toBeUndefined();
      expect(() => executor.checkHostScheduleSession(id)).toThrow();
      expect(executor.isHostScheduleWaitingForCommand(id, cwd)).toBe(action === 'status');
      idleShell(client, task);
      await expect(executor.execute('follow-up')).resolves.toMatchObject({ success: true });
      await commandTurn(prompt => executor.execute(prompt), 4, true);
      expect(client.prompts).toEqual(['hold', 'hold', 'follow-up', 'hold']);
      expect(executor.getSessionId()).toBe(id);
      expect(native.clients).toHaveLength(1);
      if (action === 'status') {
        executor.checkHostScheduleSession(id);
        await expect(executor.execute('next slot', { hostScheduleSessionId: id })).resolves.toMatchObject({ success: true });
        expect(client.prompts.filter(prompt => prompt === 'next slot')).toHaveLength(1);
      } else {
        expect(() => executor.checkHostScheduleSession(id)).toThrow();
        await expect(executor.execute('must not schedule', { hostScheduleSessionId: id })).rejects.toThrow();
        expect(client.prompts).not.toContain('must not schedule');
      }
    });
  it.each(['idle denial then status', 'status then idle denial', 'two idle denials'])(
    'keeps live ordinary chat across repeated turns: %s', async scenario => {
      const { runtime } = initialRuntime({ hostScheduleChat: true, env: { HOME: home } });
      const run = (prompt: string) => runtime.execute(prompt, {});
      if (scenario === 'status then idle denial') {
        const turn = run('hold');
        turn.catch(() => undefined);
        await vi.waitFor(() => expect(last()?.release).toBeDefined());
        const client = last(), task = yieldCommand(client);
        ownedStatus(client, task, 'RUNNING'); completion(client, task); ownedStatus(client, task, 'DONE');
        client.finish(); client.release({ stopReason: 'end_turn' });
        await expect(turn).resolves.toMatchObject({ success: true });
      } else {
        const first = await commandTurn(run, 1, false);
        idleShell(first.client, first.task);
      }
      const turn = run('hold');
      turn.catch(() => undefined);
      await vi.waitFor(() => expect(last().prompts).toHaveLength(2));
      const client = last(), task = yieldCommand(client);
      if (scenario === 'idle denial then status') {
        ownedStatus(client, task, 'RUNNING');
        completion(client, task);
      }
      client.finish(); client.release({ stopReason: 'end_turn' });
      await expect(turn).resolves.toMatchObject({ success: true });
      if (scenario !== 'idle denial then status') idleShell(client, task);
      await expect(run('next ordinary prompt')).resolves.toMatchObject({ success: true });
      expect(client.prompts).toEqual(['hold', 'hold', 'next ordinary prompt']);
      expect(native.clients).toHaveLength(1);
      expect(runtime.blocked).toBeUndefined();
    });
  it.each([['A', 'B'], ['B', 'A']].flatMap(order => (['first', 'last'] as const).map(shell => ({ order, shell }))))(
    'attributes two overlapping ordinary commands to their own exits: $order, shell on $shell notification', async ({ order, shell }) => {
      const { runtime } = initialRuntime({ hostScheduleChat: true, env: { HOME: home } });
      const turn = runtime.execute('hold', {});
      turn.catch(() => undefined);
      await vi.waitFor(() => expect(last()?.release).toBeDefined());
      const client = last();
      const tasks = { A: yieldCommand(client), B: yieldCommand(client) };
      client.finish(); client.release({ stopReason: 'end_turn' });
      await expect(turn).resolves.toMatchObject({ success: true });
      deliverPost(client, tasks.A); deliverPost(client, tasks.B);
      const [first, second] = order.map(name => tasks[name as 'A' | 'B']);
      if (shell === 'first') idleShell(client, first, false); else idleQuiet(client, first, false);
      expect(runtime.blocked).toBeUndefined();
      expect(runtime.blocked).toBeUndefined();
      expect(client.prompts).toEqual(['hold']);
      if (shell === 'last') idleShell(client, second, false); else idleQuiet(client, second, false);
      await expect(runtime.execute('next ordinary prompt', {})).resolves.toMatchObject({ success: true });
      expect(client.prompts).toEqual(['hold', 'next ordinary prompt']);
      expect(native.clients).toHaveLength(1);
    });
  it.each(['new command', 'new command without status', 'stale target'])('observes commands admitted after an actual clean reload: %s', async scenario => {
    const { id } = await captureTimedSession();
    const { client: original, task: prior } = await commandTurn(prompt => executor.execute(prompt), 2, true);
    native.loadedRows = structuredClone(original.rows);
    await executor.destroy();
    executor = make();
    executor.checkHostScheduleSession(id);
    const turn = executor.execute('hold');
    turn.catch(() => undefined);
    await vi.waitFor(() => expect(native.clients).toHaveLength(2));
    await vi.waitFor(() => expect(last().release).toBeDefined());
    const client = last();
    expect(client.session).toBe(id);
    if (scenario === 'stale target') {
      // Earlier records stay historical: no ownership is inherited across the process boundary.
      const { payload, decision } = manageCommand(client, { Action: 'status', TaskId: prior.id });
      expect(decision.decision).toBe('allow');
      client.hook('PostToolUse', { ...payload, error: 'Task was not found' });
      client.row('GENERIC', 'Encountered error in step execution: Task was not found',
        'MODEL', 'ERROR', payload.stepIdx);
      client.hook('PostInvocation');
      client.hook('PreInvocation', { initialNumSteps: client.cursor });
      client.finish(); client.release({ stopReason: 'end_turn' });
      await expect(turn).resolves.toMatchObject({ success: true });
      expect(client.prompts).toEqual(['hold']);
      return;
    }
    const task = yieldCommand(client);
    if (scenario === 'new command') ownedStatus(client, task, 'RUNNING');
    client.finish(); client.release({ stopReason: 'end_turn' });
    await expect(turn).resolves.toMatchObject({ success: true });
    expect((executor as any).acp.blocked).toBeUndefined();
    idleShell(client, task);
    await expect(executor.execute('next ordinary prompt')).resolves.toMatchObject({ success: true });
    expect(client.prompts).toEqual(['hold', 'next ordinary prompt']);
    expect(executor.getSessionId()).toBe(id);
    expect(native.clients).toHaveLength(2);
  });
  it.each(['cancelled', 'after refusal', 'missing notice', 'wrong exit log', 'wrong sender', 'rewritten receipt', 'delayed receipt', 'missing receipt', 'wrong receipt', 'missing callback',
    'wrong callback', 'foreign target', 'extra argument', 'already completed', 'worker', 'scheduled', 'loaded'])(
    'limits native kill to an owned live foreground command: %s', async scenario => {
      const { runtime, ownedSessionClosed } = initialRuntime({ hostScheduleChat: true, env: { HOME: home },
        worker: scenario === 'worker', sessionId: scenario === 'loaded' ? native.sessionId : undefined });
      const turn = runtime.execute('hold', scenario === 'scheduled' ? { hostScheduleSessionId: native.sessionId } : {});
      await vi.waitFor(() => expect(last()?.release).toBeDefined());
      const client = last(), task = yieldCommand(client);
      if (scenario === 'already completed') completion(client, task);
      if (scenario === 'after refusal') {
        const list = manageCommand(client, { Action: 'unsupported' });
        expect(list.decision.decision).toBe('deny');
        client.row('GENERIC', 'Encountered error in step execution: tool call denied by pre-tool hook: ' + list.decision.reason,
          'MODEL', 'ERROR', list.payload.stepIdx);
        client.hook('PostInvocation');
        client.hook('PreInvocation', { initialNumSteps: client.cursor });
      }
      const args: Record<string, string> = { Action: 'kill', TaskId: scenario === 'foreign target' ? 'other/task-0' : task.id };
      if (scenario === 'extra argument') args.extra = 'unexpected';
      const { decision, payload } = manageCommand(client, args);
      const refused = ['foreign target', 'extra argument', 'already completed'].includes(scenario);
      const denied = refused || ['worker', 'scheduled'].includes(scenario);
      expect(decision.decision).toBe(denied ? 'deny' : 'allow');
      const receipt = () => client.row('GENERIC', 'Task "' + (scenario === 'wrong receipt' ? 'other/task-0' : task.id) + '" cancelled.',
        'MODEL', 'DONE', payload.stepIdx);
      if (denied) client.row('GENERIC', 'Encountered error in step execution: tool call denied by pre-tool hook: ' + decision.reason,
        'MODEL', 'ERROR', payload.stepIdx);
      else {
        if (!['delayed receipt', 'missing receipt'].includes(scenario)) receipt();
        if (scenario !== 'missing callback') client.hook('PostToolUse', scenario === 'wrong callback'
          ? { ...payload, toolCall: { ...payload.toolCall, id: 'another-call' } } : payload);
        if (scenario === 'delayed receipt') receipt();
        if (scenario === 'rewritten receipt') client.rows.at(-1).content = 'Changed terminal';
        if (scenario !== 'missing notice') {
          const sender = scenario === 'wrong sender' ? 'other/task-0' : task.id;
          const log = scenario === 'wrong exit log' ? task.log + '.other' : task.log;
          client.row('SYSTEM_MESSAGE', NOTIFICATION_PREFIX + '[Message] timestamp=2026-01-01T00:00:00Z sender=' + sender
            + ' priority=MESSAGE_PRIORITY_LOW content=Task id "' + task.id + '" was canceled with result:\nTool execution was canceled\nLog: '
            + log + '\n</SYSTEM_MESSAGE>', 'SYSTEM');
        }
      }
      if (refused && scenario !== 'already completed') completion(client, task);
      client.finish(); client.release({ stopReason: 'end_turn' });
      if (refused || ['cancelled', 'after refusal', 'delayed receipt', 'loaded'].includes(scenario)) {
        await expect(turn).resolves.toMatchObject({ success: true });
        await expect(runtime.execute('next ordinary prompt', {})).resolves.toMatchObject({ success: true });
        expect(client.prompts).toEqual(['hold', 'next ordinary prompt']);
      } else {
        await expect(turn).resolves.toMatchObject({ success: true });
        expect(runtime.blocked).toBeUndefined();
        expect(client.prompts).toEqual(['hold']);
      }
      expect(native.clients).toHaveLength(1);
      const confirmedRefusal = scenario === 'foreign target' || scenario === 'already completed';
      expect(runtime.reusable).toBe(confirmedRefusal);
      expect(runtime.hostScheduleAvailable).toBe(confirmedRefusal);
      await runtime.close();
      expect(ownedSessionClosed).toHaveBeenCalledWith(client.session, undefined, undefined, undefined);
    });
  it('denies another tool during an idle command notification', async () => {
    const { id } = await captureTimedSession();
    const running = executor.execute('hold', { hostScheduleSessionId: id });
    await vi.waitFor(() => expect(last().prompts).toHaveLength(2));
    const client = last();
    const { step } = yieldCommand(client);
    client.finish(); client.release({ stopReason: 'end_turn' });
    expect((await running).success).toBe(true);
    const original = { id: `call-${step}`, name: 'run_command', args: {} };
    client.hook('PostToolUse', { stepIdx: step, toolCall: original });
    client.hook('PreInvocation', { initialNumSteps: client.cursor });
    expect(executor.isHostScheduleWaitingForCommand(id, cwd)).toBe(true);
    expect(client.hook('PreToolUse', { stepIdx: client.cursor, toolCall: original })).toMatchObject({ decision: 'deny' });
    expect(() => executor.checkHostScheduleSession(id)).toThrow();
  });
  it.each(['confirmed', 'status', 'foreign status', 'read file', 'malformed read', 'ordinary turn', 'ordinary wrong nonce', 'ordinary missing Stop', 'different planner', 'wrong nonce', 'post-tool', 'changed history',
    'extra row', 'missing Stop', 'wrong Stop', 'still busy', 'continued'])(
    'keeps idle shell denial evidence separate from foreground admission: %s', async scenario => {
      const { id } = await captureTimedSession();
      const ordinary = scenario.startsWith('ordinary');
      const running = executor.execute('hold', ordinary ? {} : { hostScheduleSessionId: id });
      await vi.waitFor(() => expect(last().prompts).toHaveLength(2));
      const client = last();
      const task = yieldCommand(client);
      client.finish(); client.release({ stopReason: 'end_turn' });
      await expect(running).resolves.toMatchObject({ success: true });
      client.hook('PostToolUse', { stepIdx: task.step, toolCall: { name: 'run_command', id: `call-${task.step}`, args: {} } });
      client.hook('PreInvocation', { initialNumSteps: client.cursor });
      completion(client, task);
      const status = scenario === 'status' || scenario === 'foreign status';
      const read = scenario === 'read file' || scenario === 'malformed read';
      const name = status ? 'manage_task' : read ? 'read_file' : 'run_command';
      const args = status ? { Action: 'status', TaskId: scenario === 'foreign status' ? 'foreign/task-9' : task.id }
        : read ? { Path: 'synthetic.txt', ...(scenario === 'malformed read' ? { Unexpected: true } : {}) } : { CommandLine: 'echo synthetic' };
      client.row('PLANNER_RESPONSE', '');
      client.rows.at(-1).tool_calls = [{ name, args: scenario === 'different planner' ? {} : args }];
      const step = client.cursor++;
      const decision = client.hook('PreToolUse', { stepIdx: step, toolCall: { name, id: 'idle-shell', args } });
      expect(decision.decision).toBe('deny');
      expect(() => executor.checkHostScheduleSession(id)).toThrow();
      client.row('GENERIC', 'Encountered error in step execution: tool call denied by pre-tool hook: ' +
        (scenario.endsWith('wrong nonce') ? 'different' : decision.reason), 'MODEL', 'ERROR', step);
      if (scenario === 'post-tool') client.hook('PostToolUse', { stepIdx: step });
      if (scenario === 'changed history') client.rows[0].content += 'changed';
      const ending = client.hook('PostInvocation');
      if (scenario === 'confirmed' || scenario === 'status' || scenario === 'read file' || scenario === 'ordinary turn') expect(ending).toEqual({ terminationBehavior: 'terminate' });
      if (scenario === 'extra row') client.row('GENERIC', 'unexpected');
      if (!scenario.endsWith('missing Stop')) client.hook('Stop', {
        terminationReason: scenario === 'wrong Stop' ? 'NO_TOOL_CALL' : 'TERMINAL_CUSTOM_HOOK',
        error: '', fullyIdle: scenario !== 'still busy', continuationActive: scenario === 'continued',
      });
      if (ordinary) {
        if (scenario === 'ordinary turn') {
          executor.checkHostScheduleSession(id);
          await expect(executor.execute('ordinary follow-up', {})).resolves.toMatchObject({ success: true });
          expect(client.prompts).toEqual(['hold', 'hold', 'ordinary follow-up']);
          expect(executor.getSessionId()).toBe(id);
          executor.checkHostScheduleSession(id);
          await executor.destroy();
          expect(() => make().checkHostScheduleSession(id)).toThrow();
        } else {
          expect(() => executor.checkHostScheduleSession(id)).toThrow();
          expect((executor as any).acp.blocked).toBeUndefined();
          expect(client.prompts).toEqual(['hold', 'hold']);
        }
        return;
      }
      if (scenario !== 'confirmed' && scenario !== 'status' && scenario !== 'read file') {
        expect(() => executor.checkHostScheduleSession(id)).toThrow();
        expect(client.prompts).toEqual(['hold', 'hold']);
        return;
      }
      executor.checkHostScheduleSession(id);
      await expect(executor.execute('next slot', { hostScheduleSessionId: id })).resolves.toMatchObject({ success: true });
      expect(client.prompts).toEqual(['hold', 'hold', 'next slot']);
      await executor.destroy();
      expect(() => make().checkHostScheduleSession(id)).toThrow();
    });
  it.each(['foreground', 'idle'])('recovers multiple commands after matched %s completion without replay', async timing => {
    const { id } = await captureTimedSession();
    const running = executor.execute('hold', { hostScheduleSessionId: id });
    await vi.waitFor(() => expect(last().prompts).toHaveLength(2));
    const client = last();
    const first = yieldCommand(client), second = yieldCommand(client);
    completion(client, second);
    client.hook('PostToolUse');
    if (timing === 'foreground') completion(client, first);
    client.finish(); client.release({ stopReason: 'end_turn' });
    await expect(running).resolves.toMatchObject({ success: true });
    if (timing === 'idle') {
      expect(executor.isHostScheduleWaitingForCommand(id, cwd)).toBe(true);
      expect(executor.isHostScheduleWaitingForCommand(id, home)).toBe(false);
      expect(executor.isHostScheduleWaitingForCommand('another-session', cwd)).toBe(false);
      expect(() => executor.checkHostScheduleSession(id)).toThrow();
      completion(client, first);
      client.hook('PreInvocation', { initialNumSteps: client.cursor });
      expect(executor.isHostScheduleWaitingForCommand(id, cwd)).toBe(true);
      client.finish();
    }
    expect(executor.isHostScheduleWaitingForCommand(id, cwd)).toBe(false);
    executor.checkHostScheduleSession(id);
    expect(client.prompts).toEqual(['hold', 'hold']);
    native.loadedRows = structuredClone(client.rows);
    await executor.destroy();
    expect(native.confirmTranscript).toHaveBeenCalledWith(client.rows);
    executor = make();
    executor.checkHostScheduleSession(id);
    await expect(executor.execute('next slot', { hostScheduleSessionId: id })).resolves.toMatchObject({ success: true });
    expect(last().prompts).toEqual(['next slot']);
  });
  it.each(['timeout then exit', 'exit', 'foreign wake', 'missing wake'] as const)(
    'defers a scheduled command during an unflushed idle invocation: %s', async scenario => {
      const { id } = await captureTimedSession();
      const turn = executor.execute('hold', { hostScheduleSessionId: id });
      await vi.waitFor(() => expect(last().prompts).toHaveLength(2));
      const client = last(), args = { CommandLine: 'sleep synthetic', NotificationTimeoutSeconds: 60 };
      client.row('PLANNER_RESPONSE', '');
      client.rows.at(-1).tool_calls = [{ name: 'run_command', args }];
      const task = yieldCommand(client, 'run_command', args);
      client.hook('PostInvocation');
      client.hook('PreInvocation', { initialNumSteps: client.cursor });
      client.row('PLANNER_RESPONSE', 'Command is pending'); client.hook('PostInvocation');
      client.hook('Stop', { terminationReason: 'NO_TOOL_CALL', error: '', fullyIdle: false, continuationActive: false });
      client.release({ stopReason: 'end_turn' });
      await expect(turn).resolves.toMatchObject({ success: true });
      client.hook('PreInvocation', { initialNumSteps: client.cursor });
      expect(executor.isHostScheduleWaitingForCommand(id, cwd, true)).toBe(true);
      expect(executor.isHostScheduleWaitingForCommand(id, cwd)).toBe(false);
      expect(client.prompts).toEqual(['hold', 'hold']);
      if (scenario !== 'missing wake') {
        if (scenario === 'exit') completion(client, task);
        else client.row('SYSTEM_MESSAGE', NOTIFICATION_PREFIX + `[Message] timestamp=2026-01-01T00:00:00Z sender=${scenario === 'foreign wake' ? 'foreign/task-4' : task.id} priority=MESSAGE_PRIORITY_HIGH content=Background command is still running after 60s: sleep synthetic\n</SYSTEM_MESSAGE>`, 'SYSTEM');
        client.row('PLANNER_RESPONSE', 'Notification'); client.hook('PostInvocation');
      }
      client.hook('Stop', { terminationReason: 'NO_TOOL_CALL', error: '', fullyIdle: scenario === 'exit', continuationActive: false });
      if (scenario === 'foreign wake' || scenario === 'missing wake') {
        expect(executor.isHostScheduleWaitingForCommand(id, cwd, true)).toBe(false);
        expect(() => executor.checkHostScheduleSession(id)).toThrow();
        return;
      }
      if (scenario === 'timeout then exit') {
        expect(executor.isHostScheduleWaitingForCommand(id, cwd)).toBe(true);
        client.hook('PreInvocation', { initialNumSteps: client.cursor });
        completion(client, task); client.finish();
      }
      executor.checkHostScheduleSession(id);
      await expect(executor.execute('next slot', { hostScheduleSessionId: id })).resolves.toMatchObject({ success: true });
    });
  it.each(['retired', 'replaced pointer', 'replaced database'] as const)('does not defer with a changed pending-command selection: %s', async change => {
    const { id, db } = await captureTimedSession();
    const turn = executor.execute('hold', { hostScheduleSessionId: id });
    await vi.waitFor(() => expect(last().prompts).toHaveLength(2));
    const client = last();
    yieldCommand(client);
    client.finish(); client.release({ stopReason: 'end_turn' });
    await expect(turn).resolves.toMatchObject({ success: true });
    expect(executor.isHostScheduleWaitingForCommand(id, cwd)).toBe(true);
    const pointer = path.join(home, '.remote-cli', 'agy-sessions', 'synthetic-thread.json');
    if (change === 'retired') {
      const selected = JSON.parse(await fs.readFile(pointer, 'utf8'));
      await fs.writeFile(pointer, JSON.stringify({ ...selected, retired: true }));
    } else if (change === 'replaced pointer') {
      const selected = await fs.readFile(pointer, 'utf8');
      await fs.rename(pointer, pointer + '.old');
      await fs.writeFile(pointer, selected);
    } else {
      await fs.rename(db, db + '.old');
      await fs.writeFile(db, 'Replacement fixture');
    }
    expect(executor.isHostScheduleWaitingForCommand(id, cwd)).toBe(false);
    expect(executor.isHostScheduleWaitingForCommand(id, cwd, true)).toBe(false);
    expect(() => executor.checkHostScheduleSession(id)).toThrow();
  });
  it.each(['changed receipt', 'wrong log', 'denied tool', 'unknown idle hook', 'different tool', 'failed foreground'])(
    'withholds transient admission after %s', async failure => {
      const { id } = await captureTimedSession();
      const running = executor.execute('hold');
      await vi.waitFor(() => expect(last().prompts).toHaveLength(2));
      const client = last();
      const task = yieldCommand(client, failure === 'different tool' ? 'other' : 'run_command');
      if (failure === 'changed receipt') client.rows.at(-1).content += 'changed';
      if (failure === 'wrong log') completion(client, { ...task, log: task.log + '.other' });
      if (failure === 'denied tool') client.hook('PreToolUse', { stepIdx: client.cursor++, toolCall: { id: 'denied', name: 'schedule', args: {} } });
      client.finish(); client.release({ stopReason: failure === 'failed foreground' ? 'cancelled' : 'end_turn' });
      await running.catch(() => {});
      if (failure === 'unknown idle hook') client.hook('PreInvocation', { initialNumSteps: client.cursor });
      expect(executor.isHostScheduleWaitingForCommand(id, cwd)).toBe(false);
      expect(() => executor.checkHostScheduleSession(id)).toThrow();
      await executor.destroy();
      expect(() => make().checkHostScheduleSession(id)).toThrow();
    });
  it.each(['outstanding', 'unconfirmed transcript'])('withholds a clean checkpoint on close with %s', async failure => {
    const { id } = await captureTimedSession();
    const running = executor.execute('hold');
    await vi.waitFor(() => expect(last().prompts).toHaveLength(2));
    const client = last(), task = yieldCommand(client);
    if (failure === 'unconfirmed transcript') {
      completion(client, task);
      native.confirmTranscript.mockResolvedValue(false);
    }
    client.finish(); client.release({ stopReason: 'end_turn' });
    await expect(running).resolves.toMatchObject({ success: true });
    await executor.destroy();
    expect(() => make().checkHostScheduleSession(id)).toThrow();
  });
  it('refuses a live pointer changed to claim a consumed recovery receipt', async () => {
    const { id } = await captureTimedSession();
    const file = path.join(home, '.remote-cli', 'agy-sessions', 'synthetic-thread.json');
    const pointer = JSON.parse(await fs.readFile(file, 'utf8'));
    const saved = JSON.stringify({ ...pointer, manualResumeConsumedGeneration: pointer.hostGeneration });
    await fs.writeFile(file + '.replacement', saved);
    await fs.rename(file + '.replacement', file);
    await expect(executor.execute('timer', { hostScheduleSessionId: id })).rejects.toThrow('selection changed');
    expect(last().prompts).toEqual(['hold']);
    expect(await fs.readFile(file, 'utf8')).toBe(saved);
  });
  it('can schedule after a clean restart even when the first chat had no tools or timer', async () => {
    const { id } = await captureTimedSession(false);
    await executor.destroy();
    expect(last().prompts).toEqual(['hold']);
    executor = make();
    executor.checkHostScheduleSession(id);
    expect(native.clients).toHaveLength(1);
    await expect(executor.execute('first timed task', { hostScheduleSessionId: id })).resolves.toMatchObject({ success: true });
    expect(last().prompts).toEqual(['first timed task']);
    expect(last().session).toBe(id);
  });
  it.each(['chat', 'timer', 'native failure', 'legacy', 'reset'])('defers a cold checkpoint model until the next admitted prompt: %s', async scenario => {
    const { id } = await captureTimedSession();
    await executor.destroy();
    const file = path.join(home, '.remote-cli', 'agy-sessions', 'synthetic-thread.json');
    if (scenario === 'legacy') {
      const pointer = JSON.parse(await fs.readFile(file, 'utf8'));
      pointer.hostScheduleCheckpoint.configuration = createHash('sha256').update(JSON.stringify([
        'synthetic-thread', path.join(home, '.remote-cli', 'agy-homes', 'synthetic-thread'), cwd,
        'agy', 'synthetic-model', 'high', true,
      ])).digest('hex');
      delete pointer.hostScheduleCheckpoint.configurationVersion;
      await fs.writeFile(file, JSON.stringify(pointer));
      legacyModelCatalog.mockReturnValue('synthetic-model   Original model');
    }
    const original = await fs.readFile(file, 'utf8');
    executor = make();
    vi.spyOn(executor, 'listModels').mockResolvedValue([{ id: 'next-model', displayName: 'Next' }]);
    await expect(executor.setModel('missing')).resolves.toMatchObject({ success: false });
    await expect(executor.setModel('next-model')).resolves.toMatchObject({ success: true, modelPendingConfirmation: true });
    if (scenario === 'reset') await executor.clearModel();
    if (scenario === 'legacy') expect(JSON.parse(await fs.readFile(file, 'utf8')).hostScheduleCheckpoint.configurationVersion).toBe(2);
    else expect(await fs.readFile(file, 'utf8')).toBe(original);
    expect(native.clients).toHaveLength(1);
    executor.checkHostScheduleSession(id);
    native.settingFailure = scenario === 'native failure';
    const next = executor.execute('actual objective', scenario === 'timer' ? { hostScheduleSessionId: id } : {});
    if (native.settingFailure) {
      await expect(next).rejects.toThrow('stage=session-settings');
      expect(last().prompts).toEqual([]);
    } else {
      await expect(next).resolves.toMatchObject({ success: true });
      expect(last().prompts).toEqual(['actual objective']);
      if (scenario !== 'reset') expect(last().controls).toContainEqual(['model', 'next-model']);
      executor.checkHostScheduleSession(id);
    }
    expect(last().session).toBe(id);
  });
  it.each(['agy', 'custom-agy'])('migrates verified legacy evidence before saving a model for %s, without the old catalog on restart', async command => {
    const { id } = await captureTimedSession();
    await executor.destroy();
    const file = path.join(home, '.remote-cli', 'agy-sessions', 'synthetic-thread.json');
    const pointer = JSON.parse(await fs.readFile(file, 'utf8'));
    pointer.hostScheduleCheckpoint.configuration = createHash('sha256').update(JSON.stringify([
      'synthetic-thread', path.join(home, '.remote-cli', 'agy-homes', 'synthetic-thread'), cwd,
      command, 'synthetic-model', 'high', true,
    ])).digest('hex');
    delete pointer.hostScheduleCheckpoint.configurationVersion;
    // The old fixture's binding used a different command; legacy pointers need no binding.
    delete pointer.mainContextBinding;
    await fs.writeFile(file, JSON.stringify(pointer));
    const create = (model: string) => new AgyExecutor(new DirectoryGuard([cwd]), {
      threadId: 'synthetic-thread', initialWorkingDirectory: cwd, agyCommand: command, model, effort: 'high',
    });
    executor = create('synthetic-model');
    vi.spyOn(executor, 'listModels').mockResolvedValue([{ id: 'next-model', displayName: 'Next' }]);
    const persist = vi.fn(async () => {
      expect(JSON.parse(await fs.readFile(file, 'utf8')).hostScheduleCheckpoint.configurationVersion).toBe(2);
    });
    await expect(executor.configureAgyRecoveryModel('next-model', persist)).resolves.toMatchObject({ success: true });
    expect(persist).toHaveBeenCalledOnce();
    executor = create('next-model');
    legacyModelCatalog.mockImplementation(() => { throw new Error('Catalog offline; old model delisted'); });
    executor.checkHostScheduleSession(id);
    await expect(executor.execute('next actual input')).resolves.toMatchObject({ success: true });
    expect(last().session).toBe(id);
    expect(last().controls).toContainEqual(['model', 'next-model']);
    expect(legacyModelCatalog).not.toHaveBeenCalled();
  });

  it.each(['changed configuration', 'persistence failure'])('keeps legacy migration fail-closed on %s', async fault => {
    const { id } = await captureTimedSession();
    await executor.destroy();
    const file = path.join(home, '.remote-cli', 'agy-sessions', 'synthetic-thread.json');
    const pointer = JSON.parse(await fs.readFile(file, 'utf8'));
    pointer.hostScheduleCheckpoint.configuration = createHash('sha256').update(JSON.stringify([
      'synthetic-thread', path.join(home, '.remote-cli', 'agy-homes', 'synthetic-thread'), cwd,
      'agy', 'synthetic-model', fault === 'changed configuration' ? 'low' : 'high', true,
    ])).digest('hex');
    delete pointer.hostScheduleCheckpoint.configurationVersion;
    await fs.writeFile(file, JSON.stringify(pointer));
    executor = make();
    vi.spyOn(executor, 'listModels').mockResolvedValue([{ id: 'next-model', displayName: 'Next' }]);
    const persist = vi.fn(async () => { throw new Error('Synthetic persistence failure'); });
    await expect(executor.configureAgyRecoveryModel('next-model', persist)).rejects.toThrow();
    const saved = JSON.parse(await fs.readFile(file, 'utf8'));
    expect(saved.id).toBe(id);
    expect(saved.hostScheduleCheckpoint.history).toBe(pointer.hostScheduleCheckpoint.history);
    if (fault === 'changed configuration') {
      expect(persist).not.toHaveBeenCalled();
      expect(saved).toEqual(pointer);
    } else {
      expect(persist).toHaveBeenCalledOnce();
      expect(saved.hostScheduleCheckpoint.configurationVersion).toBe(2);
      executor = make();
      executor.checkHostScheduleSession(id);
      expect(executor.getExecutionMetadata().model).toBe('synthetic-model');
    }
    expect(native.clients).toHaveLength(1);
  });

  it.each(['cold text', 'cold card', 'rejected text', 'rejected card', 'timeout', 'mismatch', 'other rejection'])(
    'checks AGY model switching through the real thread pool (%s)', async scenario => {
      const threads = await ThreadManager.initialize(home);
      const threadId = threads.getDefaultThread().id;
      await threads.updateThread(threadId, { workingDirectory: cwd, delegation: false });
      const config = { type: 'agy' as const };
      const guard = new DirectoryGuard([cwd]);
      const pool = new ThreadExecutorPool(threads, guard, config);
      const send = vi.fn();
      const cli = new MessageHandler({ send, trackTask: vi.fn(), onClose: () => {}, isConnected: () => true } as any,
        pool, threads, guard, { get: (key: string) => key === 'executor' ? config : undefined, getConfigDir: () => home } as any);
      vi.spyOn(cli as any, 'detectBackends').mockResolvedValue([{ id: 'agy', label: 'AGY', installed: true }]);
      vi.spyOn((cli as any).delegation.registry, 'list').mockResolvedValue([{ backend: 'agy', installed: true, worker: true, readOnly: false, version: '1.0.0' }]);
      vi.spyOn(AgyExecutor.prototype, 'listModels').mockResolvedValue(['old-choice', 'next-model'].map(id => ({ id, displayName: id })));
      const command = async (content: string) => {
        const messageId = randomUUID();
        const card = scenario.endsWith('card') && content.startsWith('/model ');
        await cli.handleMessage({ type: 'command', messageId, threadId, openId: 'synthetic', timestamp: Date.now(),
          content: card ? '/model' : content, isSlashCommand: content.startsWith('/') });
        const result = send.mock.calls.map(([frame]) => frame).find(frame => frame.messageId === messageId && frame.type === 'response');
        if (!card) return result;
        await cli.handleMessage({ type: 'settings_action', messageId: randomUUID(), snapshotId: result.settingsMenu.snapshotId,
          threadId, openId: 'synthetic', operation: 'apply', value: content.split(' ')[1], timestamp: Date.now() } as any);
        return send.mock.calls.map(([frame]) => frame).filter(frame => frame.type === 'settings_result').at(-1);
      };
      try {
        await cli.handleMessage({ type: 'binding_confirm', data: { success: true, capabilities: { settingsCards: true } } } as any);
        const cold = scenario.startsWith('cold');
        if (!cold) {
          expect((await command('first')).success).toBe(true);
          if (scenario === 'timeout') native.settingError = new Error('ACP session/set_config_option timed out after 10000ms');
          else if (scenario === 'mismatch') vi.spyOn(last(), 'setConfigOption').mockResolvedValueOnce(last().state());
          else native.settingError = new AcpResponseError(scenario === 'other rejection' ? -32603 : -32602, 'Unknown model');
          expect((await command('/model old-choice')).success).toBe(false);
          native.settingError = undefined;
          expect(threads.getThread(threadId)?.models?.agy).toBeUndefined();
          if (!scenario.startsWith('rejected')) {
            await expect(pool.getExecutor(threadId).execute('blocked')).rejects.toThrow('settings are unconfirmed');
            expect(last().prompts).toHaveLength(1);
            return;
          }
        }
        const selected = await command('/model next-model');
        const chat = await command('continue');
        expect(selected.success).toBe(true);
        expect(chat.success).toBe(true);
        expect((await ThreadManager.initialize(home)).getThread(threadId)?.models?.agy).toBe('next-model');
        expect(last().model).toBe('next-model');
        expect(last().prompts).toHaveLength(cold ? 1 : 2);
        if (!cold) expect(native.clients).toHaveLength(1);
      } finally { await cli.destroy(); }
    });

  it('does not mistake a retained override for an unrecorded AGY default', async () => {
    await savedManualChat();
    await resume('recovered');
    const previous = last().controls.length;
    await expect(executor.clearModel()).rejects.toThrow('native setting default is unavailable');
    expect(last().controls).toHaveLength(previous);
    await expect(executor.setModel('explicit-model')).resolves.toMatchObject({ success: true });
  });

  it('resets the live model after loading a retained override to the original AGY default', async () => {
    await captureTimedSession();
    await executor.destroy();
    executor = make();
    native.duringLoad = async () => { last().model = 'retained-old-model'; };
    await executor.execute('recovered');
    await executor.clearModel();
    expect(last().controls.at(-1)).toEqual(['model', 'synthetic-default']);
    expect(last().model).toBe('synthetic-default');
  });

  it('confirms the recorded original default even when load retains the old native model', async () => {
    const { id } = await captureTimedSession();
    await executor.destroy();
    executor = make();
    await executor.clearModel();
    executor = new AgyExecutor(new DirectoryGuard([cwd]), { threadId: 'synthetic-thread', initialWorkingDirectory: cwd, effort: 'high' });
    native.duringLoad = async () => { last().model = 'retained-old-model'; };
    await expect(executor.execute('reset objective')).resolves.toMatchObject({ success: true });
    expect(last().session).toBe(id);
    expect(last().controls).toContainEqual(['model', 'synthetic-default']);
    expect(last().model).toBe('synthetic-default');
  });

  it('refuses an unproven cold default without saving or loading', async () => {
    await savedManualChat();
    const persist = vi.fn();
    await expect(executor.configureAgyRecoveryModel(undefined, persist)).rejects.toThrow('default was not recorded');
    expect(persist).not.toHaveBeenCalled();
    expect(native.clients).toHaveLength(0);
  });

  it('allows a corrective preference and authenticated recovery after native model rejection consumes a checkpoint', async () => {
    const { id } = await captureTimedSession();
    native.loadedRows = structuredClone(last().rows);
    await saveTranscript(last(), id);
    await executor.destroy();
    executor = make();
    vi.spyOn(executor, 'listModels').mockResolvedValue([{ id: 'next-model', displayName: 'Next' }]);
    await executor.setModel('next-model');
    native.settingFailure = true;
    await expect(executor.execute('rejected objective')).rejects.toThrow('stage=session-settings');
    expect(last().prompts).toEqual([]);
    native.settingFailure = false;
    await expect(executor.setModel('next-model')).resolves.toMatchObject({ success: true, modelPendingConfirmation: true });
    await expect(resume('corrected objective')).resolves.toMatchObject({ success: true });
    expect(last().session).toBe(id);
    expect(last().prompts).toEqual(['corrected objective']);
  });
  it('allows a corrective model on the same executor after manual recovery rejects startup settings', async () => {
    const { id, pointer, db, threadHome } = await savedManualChat();
    native.settingFailure = true;
    await expect(resume('rejected objective')).rejects.toThrow('stage=session-settings');
    expect(last().prompts).toEqual([]);
    const saved = await fs.readFile(pointer, 'utf8');
    const selection = JSON.parse(saved);
    expect(selection.manualResumeConsumedGeneration).toBe(selection.hostGeneration);
    expect(selection.hostScheduleCheckpoint).toBeUndefined();
    const history = await fs.readFile(transcriptPath(threadHome, id), 'utf8');
    const database = await fs.readFile(db);
    const clients = native.clients.length;
    vi.spyOn(executor, 'listModels').mockResolvedValue([{ id: 'next-model', displayName: 'Next' }]);
    const persist = vi.fn(async () => {});
    native.settingFailure = false;
    await expect(executor.configureAgyRecoveryModel('missing-model', persist)).resolves.toMatchObject({ success: false });
    expect(persist).not.toHaveBeenCalled();
    await expect(executor.configureAgyRecoveryModel('next-model', async () => {
      throw new Error('Synthetic preference write failure');
    })).rejects.toThrow('preference write failure');
    await expect(executor.configureAgyRecoveryModel('next-model', persist)).resolves.toMatchObject({
      success: true, modelPendingConfirmation: true,
    });
    expect(persist).toHaveBeenCalledOnce();
    expect(await fs.readFile(pointer, 'utf8')).toBe(saved);
    expect(await fs.readFile(transcriptPath(threadHome, id), 'utf8')).toBe(history);
    expect(await fs.readFile(db)).toEqual(database);
    expect(native.clients).toHaveLength(clients);
    await expect(executor.execute('unauthenticated')).rejects.toThrow();
    await expect(executor.execute('timer', { hostScheduleSessionId: id })).rejects.toThrow();
    expect(native.clients).toHaveLength(clients);
    await expect(resume('corrected objective')).resolves.toMatchObject({ success: true });
    expect(last().session).toBe(id);
    expect(last().controls).toContainEqual(['model', 'next-model']);
    expect(last().prompts).toEqual(['corrected objective']);
  });
  it('keeps corrective model writes blocked when failed manual recovery cannot confirm process retirement', async () => {
    const { pointer } = await savedManualChat();
    native.settingFailure = true;
    native.exitConfirmed = false;
    await expect(resume('rejected objective')).rejects.toThrow('host retirement is unconfirmed');
    expect(last().prompts).toEqual([]);
    const saved = await fs.readFile(pointer, 'utf8');
    vi.spyOn(executor, 'listModels').mockResolvedValue([{ id: 'next-model', displayName: 'Next' }]);
    expect(executor.hasUncertainShutdown()).toBe(true);
    await expect(executor.setModel('next-model')).rejects.toThrow('busy');
    expect(await fs.readFile(pointer, 'utf8')).toBe(saved);
    expect(native.clients).toHaveLength(1);
  });
  it.each(['new chat', 'new timer', 'native failure', 'legacy current', 'legacy default', 'legacy catalog',
    'legacy recorded model', 'legacy unknown', 'legacy changed permission', 'legacy changed command', 'removed version', 'unknown version'])(
    'validates the checkpoint independently of the requested native model: %s', async scenario => {
      const { id } = await captureTimedSession();
      await executor.destroy();
      const file = path.join(home, '.remote-cli', 'agy-sessions', 'synthetic-thread.json');
      const pointer = JSON.parse(await fs.readFile(file, 'utf8'));
      const checkpoint = pointer.hostScheduleCheckpoint;
      expect(checkpoint.configurationVersion).toBe(2);
      const requested = 'new-model';
      const agyHome = path.join(home, '.remote-cli', 'agy-homes', 'synthetic-thread');
      if (scenario.startsWith('legacy')) {
        const previous = scenario === 'legacy current' ? requested : scenario === 'legacy default' ? undefined : 'old-model';
        // Reproduce the historical writer byte for byte, independently of the verifier.
        checkpoint.configuration = createHash('sha256').update(JSON.stringify([
          'synthetic-thread', agyHome, cwd, 'agy', previous, 'high', true,
        ])).digest('hex');
        delete checkpoint.configurationVersion;
      }
      if (scenario === 'removed version') delete checkpoint.configurationVersion;
      if (scenario === 'unknown version') checkpoint.configurationVersion = 3;
      await fs.writeFile(file, JSON.stringify(pointer));
      if (!['legacy unknown', 'legacy recorded model'].includes(scenario)) legacyModelCatalog.mockReturnValue('old-model   Synthetic older model');
      executor = new AgyExecutor(new DirectoryGuard([cwd]), { threadId: 'synthetic-thread', initialWorkingDirectory: cwd,
        agyCommand: scenario === 'legacy changed command' ? 'different-test-command' : 'agy',
        model: requested, effort: 'high', autoApprove: scenario !== 'legacy changed permission' });
      if (['legacy unknown', 'legacy changed permission', 'legacy changed command', 'removed version', 'unknown version'].includes(scenario)) {
        expect(() => executor.checkHostScheduleSession(id)).toThrow(scenario.startsWith('legacy')
          ? 'legacy checkpoint configuration could not be verified' : 'checkpoint is missing or changed');
        expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual(pointer);
        expect(native.clients).toHaveLength(1);
        return;
      }
      executor.checkHostScheduleSession(id, scenario === 'legacy recorded model' ? 'old-model' : undefined);
      native.settingFailure = scenario === 'native failure';
      const turn = executor.execute('new objective', scenario === 'new chat' ? {} : { hostScheduleSessionId: id });
      if (native.settingFailure) {
        await expect(turn).rejects.toThrow();
        expect(last().prompts).toEqual([]);
      } else {
        await expect(turn).resolves.toMatchObject({ success: true });
        expect(last().session).toBe(id);
        expect(last().controls).toContainEqual(['model', requested]);
        expect(last().prompts).toEqual(['new objective']);
      }
      expect(legacyModelCatalog).toHaveBeenCalledTimes(scenario === 'legacy catalog' ? 1 : 0);
    });
  it.each([['chat', 1], ['chat', 2], ['bound timer', 1], ['bound timer', 2]] as const)(
    'preserves a retired main checkpoint for the first %s after %i restart(s)', async (first, restarts) => {
      const { id } = await captureTimedSession();
      await executor.destroy();
      const file = path.join(home, '.remote-cli', 'agy-sessions', 'synthetic-thread.json');
      const saved = await fs.readFile(file, 'utf8');
      expect(JSON.parse(saved).hostScheduleCheckpoint).toBeDefined();
      executor = make();
      for (const change of [
        () => executor.setEffort('low'), () => executor.setEffort('auto'),
        () => executor.setMode('plan'),
      ]) {
        await expect(change()).rejects.toThrow('Send a normal message');
      }
      expect(native.clients).toHaveLength(1);
      expect(await fs.readFile(file, 'utf8')).toBe(saved);
      executor.checkHostScheduleSession(id);
      if (restarts === 2) {
        await executor.destroy();
        expect(await fs.readFile(file, 'utf8')).toBe(saved);
        executor = make();
      }
      if (first === 'chat') {
        await expect(executor.execute('resume chat')).resolves.toMatchObject({ success: true });
      }
      executor.checkHostScheduleSession(id);
      await expect(executor.execute('original timer', { hostScheduleSessionId: id })).resolves.toMatchObject({ success: true });
      expect(last().session).toBe(id);
      expect(last().prompts).toEqual(first === 'chat' ? ['resume chat', 'original timer'] : ['original timer']);
      await expect(executor.setEffort('low')).resolves.toMatchObject({ success: true });
      expect(last().controls.at(-1)).toEqual(['thought_level', 'low']);
      expect(native.clients).toHaveLength(2);
    });
  it.each(['intact', 'legacy tool proof', 'live model change', 'intact parallel', 'changed parallel sibling', 'changed digest', 'missing digest', 'changed generation', 'changed configuration', 'changed stored history',
    'changed saved planner', 'missing saved receipt', 'changed loaded receipt', 'extra loaded error', 'unconfirmed terminal', 'unconfirmed exit'])(
    'binds ordinary tool error history to its clean retirement: %s', async scenario => {
      const { id, db } = await captureTimedSession();
      const turn = executor.execute('hold');
      await vi.waitFor(() => expect(last().prompts).toHaveLength(2));
      const client = last();
      const payload = ordinaryTool(client, 'read_file');
      if (scenario === 'intact parallel' || scenario === 'changed parallel sibling') {
        const sibling = { name: 'run_command', args: {} };
        client.rows.at(-1).tool_calls.unshift(sibling);
        const command = { stepIdx: payload.stepIdx, toolCall: { ...sibling, id: 'command' } };
        payload.stepIdx = client.cursor++;
        expect(client.hook('PreToolUse', command).decision).toBe('allow');
        client.hook('PostToolUse', command);
        client.row('GENERIC', 'Synthetic command output', 'MODEL', 'DONE', command.stepIdx);
      }
      expect(client.hook('PreToolUse', payload).decision).toBe('allow');
      client.hook('PostToolUse', { ...payload, error: 'synthetic failure' });
      client.row('GENERIC', 'Encountered error in step execution: synthetic failure', 'MODEL', 'ERROR', payload.stepIdx);
      client.hook('PostInvocation'); client.hook('PreInvocation', { initialNumSteps: client.cursor });
      client.finish(); client.release({ stopReason: 'end_turn' });
      await expect(turn).resolves.toMatchObject({ success: true });
      if (scenario === 'live model change') {
        await expect(executor.setModel('synthetic-next')).resolves.toMatchObject({ success: true });
        expect(last().controls.at(-1)).toEqual(['model', 'synthetic-next']);
        expect(last().session).toBe(id);
        executor.checkHostScheduleSession(id);
        await expect(executor.execute('scheduled after model change', { hostScheduleSessionId: id })).resolves.toMatchObject({ success: true });
        expect(client.prompts.at(-1)).toBe('scheduled after model change');
        await expect(executor.execute('human after model change', { agyHumanMessage: true })).resolves.toMatchObject({ success: true });
        return;
      }
      native.loadedRows = structuredClone(client.rows) as TranscriptRecord[];
      const rows = structuredClone(native.loadedRows);
      if (scenario === 'changed saved planner') rows.find(row => row.step_index === payload.stepIdx - 1)!.content += 'changed';
      if (scenario === 'missing saved receipt') rows.splice(rows.findIndex(row => row.step_index === payload.stepIdx), 1);
      await fs.writeFile(transcriptPath(client.launch.env.HOME, id), rows.map(row => JSON.stringify(row)).join('\n'));
      const file = path.join(home, '.remote-cli', 'agy-sessions', 'synthetic-thread.json');
      const pointer = async () => JSON.parse(await fs.readFile(file, 'utf8'));
      if (scenario === 'unconfirmed exit') {
        native.exitConfirmed = false;
        await expect(executor.destroy()).rejects.toThrow();
        expect((await pointer()).hostScheduleCheckpoint).toBeUndefined();
        return;
      }
      if (scenario === 'unconfirmed terminal') native.confirmTranscript.mockResolvedValue(false);
      await executor.destroy();
      const selected = await pointer();
      if (scenario === 'unconfirmed terminal') {
        expect(selected.hostScheduleCheckpoint).toBeUndefined();
      } else {
        expect(selected.hostScheduleCheckpoint).toMatchObject({ policy: 'host-timed-chat-v2', toolErrorDigest: expect.stringMatching(/^[0-9a-f]{64}$/) });
        expect(JSON.stringify(selected)).not.toContain('synthetic failure');
      }
      if (scenario === 'legacy tool proof') {
        const old = selected.hostScheduleCheckpoint;
        const evidence = { id, generation: old.generation, history: old.history, commands: old.commands, digest: old.toolErrorDigest };
        old.configuration = createHash('sha256').update(JSON.stringify([
          'synthetic-thread', client.launch.env.HOME, cwd, 'agy', 'previous-model', 'high', true, evidence,
        ])).digest('hex');
        delete old.configurationVersion;
        await fs.writeFile(file, JSON.stringify(selected));
        legacyModelCatalog.mockReturnValue('previous-model   Synthetic prior model');
      }
      if (scenario === 'changed digest' || scenario === 'missing digest') {
        if (scenario === 'changed digest') selected.hostScheduleCheckpoint.toolErrorDigest = '0'.repeat(64);
        else delete selected.hostScheduleCheckpoint.toolErrorDigest;
        await fs.writeFile(file, JSON.stringify(selected));
      }
      if (scenario === 'changed stored history') await fs.appendFile(db, 'changed');
      if (scenario === 'changed generation') {
        selected.hostGeneration = selected.hostScheduleCheckpoint.generation = 'replacement-generation';
        await fs.writeFile(file, JSON.stringify(selected));
      }
      if (scenario === 'changed parallel sibling') native.loadedRows.find(row => row.step_index === payload.stepIdx - 1)!.content += 'changed';
      if (scenario === 'changed loaded receipt') {
        native.loadedRows.find(row => row.step_index === payload.stepIdx)!.content += 'changed';
      }
      if (scenario === 'extra loaded error') native.loadedRows.push({ source: 'MODEL', type: 'GENERIC', status: 'ERROR',
        content: 'unexpected', step_index: native.loadedRows.at(-1)!.step_index + 1 });
      executor = scenario === 'changed configuration'
        ? new AgyExecutor(new DirectoryGuard([cwd]), { threadId: 'synthetic-thread', initialWorkingDirectory: cwd, model: 'synthetic-model', effort: 'low' }) : make();
      if (scenario === 'intact' || scenario === 'intact parallel' || scenario === 'legacy tool proof') {
        await expect(executor.execute('new request', { hostScheduleSessionId: id })).resolves.toMatchObject({ success: true });
        expect(last().session).toBe(id);
        expect(last().prompts).toEqual(['new request']);
      } else if (['changed loaded receipt', 'extra loaded error', 'changed parallel sibling'].includes(scenario)) {
        await expect(executor.execute('continue with native history')).resolves.toMatchObject({ success: true });
        expect(() => executor.checkHostScheduleSession(id)).toThrow();
      } else {
        await expect(executor.execute('stale request')).rejects.toThrow();
        if (scenario !== 'changed loaded receipt' && scenario !== 'extra loaded error' && scenario !== 'changed parallel sibling') expect(native.clients).toHaveLength(1);
      }
    });
  it('installs scheduling tools on the first allocation even when settings open it before chat', async () => {
    await executor.configureManagedTools({ url: 'http://127.0.0.1:1', token: 'synthetic', groups: ['scheduling'] });
    await executor.setEffort('high');
    expect(last().servers[0].env).toContainEqual({ name: 'REMOTE_CLI_TOOL_GROUPS', value: '["scheduling"]' });
    expect(last().prompts).toEqual([]);
    await executor.execute('first chat');
    executor.checkHostScheduleSession(executor.getSessionId()!);
    expect(last().prompts).toEqual(['first chat']);
    expect(native.clients).toHaveLength(1);
  });
  it.each(['intact', 'changed', 'unexpected-transcript'] as const)(
    'binds a late tool connection to the original settings-only allocation (%s)', async state => {
      await executor.setEffort('high');
      const id = executor.getSessionId()!;
      const root = path.join(last().launch.env.HOME, '.gemini', 'antigravity-cli');
      const db = path.join(root, 'conversations', id + '.db');
      await fs.mkdir(path.dirname(db), { recursive: true });
      await fs.writeFile(db, 'Original settings');
      if (state === 'unexpected-transcript') {
        const transcript = path.join(root, 'brain', id, '.system_generated', 'logs', 'transcript_full.jsonl');
        await fs.mkdir(path.dirname(transcript), { recursive: true });
        await fs.writeFile(transcript, 'Unexplained history');
      }
      await executor.configureManagedTools({ url: 'http://127.0.0.1:1', token: 'synthetic', groups: ['scheduling'] });
      expect(last().prompts).toEqual([]);
      expect(() => make().checkHostScheduleSession(id)).toThrow();
      if (state === 'intact') {
        await expect(executor.execute('unadmitted timer', { hostScheduleSessionId: id })).rejects.toThrow(AgyManualResumeScheduleSkip);
        expect(() => executor.checkHostScheduleSession('another-session')).toThrow('unavailable');
        expect(native.clients).toHaveLength(1);
      }
      if (state === 'changed') {
        await fs.appendFile(db, 'Changed');
        await expect(executor.execute('first chat')).rejects.toThrow();
        expect(native.clients).toHaveLength(1);
        return;
      }
      await executor.execute('first chat');
      expect(last().session).toBe(id);
      if (state === 'intact') executor.checkHostScheduleSession(id);
      else expect(() => executor.checkHostScheduleSession(id)).toThrow();
      expect(last().prompts).toEqual(['first chat']);
    });
  const humanConfirmation = () => ({ originalMessageId: randomUUID(), createdAt: Date.now(), current: () => true });
  const resume = (text: string, options: ExecuteOptions = {}) => executor.resumeAgyChat(text, options, humanConfirmation());
  async function savedManualChat(threadId = 'synthetic-thread') {
    const pointer = path.join(home, '.remote-cli', 'agy-sessions', threadId + '.json');
    const threadHome = path.join(home, '.remote-cli', 'agy-homes', threadId);
    const id = native.sessionId;
    const db = path.join(threadHome, '.gemini', 'antigravity-cli', 'conversations', id + '.db');
    const transcript = transcriptPath(threadHome, id);
    native.loadedRows = [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'Previous human message' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Previous response' },
    ];
    for (const file of [db, transcript]) await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(db, 'Synthetic conversation store');
    await fs.writeFile(transcript, native.loadedRows.map(row => JSON.stringify(row)).join('\n'));
    await fs.writeFile(pointer, JSON.stringify({ id, transport: 'acp', retired: false,
      hostGeneration: '01234567-89ab-4cde-8123-0123456789ab' }));
    executor = make();
    return { id, pointer, threadHome, db };
  }

  it.each(['intact', 'database replaced', 'binding expired', 'native schedule'])(
    'cold-loads only the bound session for a new scheduled occurrence after host loss: %s', async scenario => {
      const { threadHome, pointer, id, db } = await savedManualChat();
      await resume('establish the main session');
      const client = last();
      await saveTranscript(client, id);
      native.confirmTranscript.mockResolvedValue(false);
      await executor.destroy();
      const saved = JSON.parse(await fs.readFile(pointer, 'utf8'));
      expect(saved.hostScheduleCheckpoint).toBeUndefined();
      expect(saved.manualResumeConsumedGeneration).toBe(saved.hostGeneration);
      expect(saved.mainContextBinding).toEqual(expect.any(String));
      native.loadedRows = structuredClone(client.rows);
      const step = native.loadedRows!.at(-1)!.step_index + 1;
      native.loadedRows!.push({ source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', step_index: step,
        tool_calls: [{ name: scenario === 'native schedule' ? 'schedule' : 'synthetic_tool', args: {} }] },
        { source: 'MODEL', type: 'GENERIC', status: 'RUNNING', step_index: step + 1 });
      await fs.writeFile(transcriptPath(threadHome, id), native.loadedRows!.map(row => JSON.stringify(row)).join('\n'));
      if (scenario === 'database replaced') {
        await fs.rename(db, db + '.original');
        await fs.writeFile(db, 'Replacement store');
      }
      executor = make();
      const revalidate = vi.fn(() => { if (scenario === 'binding expired') throw new Error('Owner binding expired'); });
      const options = { hostScheduleSessionId: id, beforeHostScheduleDispatch: revalidate, resolvePrompt: () => 'new due slot' };
      const work = executor.execute('new due slot', options);
      if (scenario === 'intact') {
        await expect(work).resolves.toMatchObject({ success: true });
        expect(revalidate).toHaveBeenCalled();
        expect(last().session).toBe(id);
        expect(last().prompts).toEqual(['new due slot']);
        await expect(executor.execute('subsequent slot', { hostScheduleSessionId: id })).resolves.toMatchObject({ success: true });
      } else {
        await expect(work).rejects.toThrow();
        expect(native.clients.slice(1).flatMap(next => next.prompts)).toEqual([]);
      }
    });

  it('preserves consumed recovery skip semantics while reporting a live observation restriction', async () => {
    const { id } = await savedManualChat();
    await resume('establish the main session');
    (executor as any).acp.chat.restrictAutomation('Synthetic private detail');
    let failure: unknown;
    try { executor.checkHostScheduleSession(id); } catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(AgyManualResumeScheduleSkip);
    expect((failure as Error).message).toContain('live observation is unconfirmed');
    expect((failure as Error).message).not.toContain('Synthetic private detail');
  });

  it.each(['PreInvocation', 'PreToolUse'] as const)('fences recovered native %s before its first prompt', async event => {
    const { id, threadHome } = await savedManualChat();
    const { runtime } = initialRuntime({ sessionId: id, recoverPinnedContext: true, hostScheduleChat: true,
      home: threadHome, env: { HOME: threadHome }, beforeSessionLoad: () => {} });
    await runtime.start();
    const client = last();
    const result = event === 'PreInvocation'
      ? client.hook(event, { initialNumSteps: client.cursor })
      : client.hook(event, { stepIdx: client.cursor, toolCall: { id: 'synthetic', name: 'run_command', args: {} } });
    expect(result).toMatchObject(event === 'PreInvocation' ? { terminationBehavior: 'terminate' } : { decision: 'deny' });
    expect(runtime.blocked).toBe('AGY received autonomous work before a pinned prompt.');
    expect(client.prompts).toEqual([]);
  });

  it('settles a recovered pinned scheduled command after its foreground returns', async () => {
    const { id } = await savedManualChat();
    await resume('establish binding on the previous host');
    await saveTranscript(last(), id);
    native.loadedRows = structuredClone(last().rows);
    native.confirmTranscript.mockResolvedValue(false);
    await executor.destroy();
    executor = make();
    const turn = executor.execute('hold', { hostScheduleSessionId: id, beforeHostScheduleDispatch: () => {}, resolvePrompt: () => 'hold' });
    turn.catch(() => undefined);
    await vi.waitFor(() => expect(last().prompts).toEqual(['hold']));
    const client = last();
    expect((executor as any).acp.options.recoverPinnedContext).toBe(true);
    const args = { CommandLine: 'sleep synthetic', NotificationTimeoutSeconds: 60 };
    client.row('PLANNER_RESPONSE', '');
    client.rows.at(-1).tool_calls = [{ name: 'run_command', args }];
    const task = yieldCommand(client, 'run_command', args);
    client.hook('PostInvocation');
    client.hook('PreInvocation', { initialNumSteps: client.cursor });
    client.finish(); client.release({ stopReason: 'end_turn' });
    await expect(turn).resolves.toMatchObject({ success: true });
    expect((executor as any).acp.chat.policyFailure).toBeUndefined();
    client.hook('PreInvocation', { initialNumSteps: client.cursor });
    expect(executor.isHostScheduleWaitingForCommand(id, cwd, true)).toBe(true);
    client.row('SYSTEM_MESSAGE', NOTIFICATION_PREFIX + `[Message] timestamp=2026-01-01T00:00:00Z sender=${task.id} priority=MESSAGE_PRIORITY_HIGH content=Background command is still running after 60s: sleep synthetic\n</SYSTEM_MESSAGE>`, 'SYSTEM');
    client.row('PLANNER_RESPONSE', 'Waiting'); client.hook('PostInvocation');
    client.hook('Stop', { terminationReason: 'NO_TOOL_CALL', error: '', fullyIdle: false, continuationActive: false });
    expect(executor.isHostScheduleWaitingForCommand(id, cwd)).toBe(true);
    client.hook('PreInvocation', { initialNumSteps: client.cursor });
    completion(client, task); client.finish();
    expect((executor as any).acp.blocked).toBeUndefined();
    expect((executor as any).acp).toMatchObject({ hostScheduleUnsafe: false, continuityUnsafe: false, hostScheduleSettled: true, commands: { outstandingCount: 0, pending: false } });
    await expect(executor.execute('next slot', { hostScheduleSessionId: id })).resolves.toMatchObject({ success: true });
    (executor as any).acp.chat.restrictAutomation('Synthetic private detail');
    expect(() => executor.checkHostScheduleSession(id)).toThrow('live observation is unconfirmed');
  });

  it('recovers a bound timer after missing prose, then preserves the original sparse history across a clean restart', async () => {
    const { id, pointer, threadHome } = await savedManualChat();
    await resume('establish the main session');
    const previous = last();
    native.confirmTranscript.mockResolvedValueOnce(false);
    await saveTranscript(previous, id);
    await executor.destroy();
    const offset = previous.cursor;
    native.loadedRows = [...structuredClone(previous.rows),
      { step_index: offset, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'echo earlier' } }] },
      { step_index: offset + 1, source: 'MODEL', type: 'GENERIC', status: 'DONE',
        content: 'Command exited with code 0.\n\nCommand output:\nearlier' },
      { step_index: offset + 3, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'Next user input' },
      { step_index: offset + 4, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'ERROR', content: 'Usage limit' },
    ];
    const original = structuredClone(native.loadedRows);
    await fs.writeFile(transcriptPath(threadHome, id), original.map(row => JSON.stringify(row)).join('\n'));
    executor = make();
    const beforeHostScheduleDispatch = vi.fn();
    await expect(executor.execute('only the new slot', { hostScheduleSessionId: id, beforeHostScheduleDispatch,
      resolvePrompt: () => 'only the new slot' })).resolves.toMatchObject({ success: true });
    expect(beforeHostScheduleDispatch).toHaveBeenCalledOnce();
    expect(last().prompts).toEqual(['only the new slot']);
    expect(last().tasks.size).toBe(0);
    expect(last().rows.slice(0, original.length)).toEqual(original);
    native.loadedRows = structuredClone(last().rows);
    await saveTranscript(last(), id);
    await executor.destroy();
    const checkpoint = JSON.parse(await fs.readFile(pointer, 'utf8')).hostScheduleCheckpoint;
    expect(checkpoint.verifiedHistory).toMatchObject({ count: original.length, lastStep: offset + 4 });
    executor = make();
    await expect(executor.execute('second slot', { hostScheduleSessionId: id })).resolves.toMatchObject({ success: true });
    expect(last().session).toBe(id);
    expect(last().prompts).toEqual(['second slot']);
  });

  it('bound cold timer accepts Duration completion through the hooks startup stage', async () => {
    const { id, threadHome } = await savedManualChat();
    await resume('establish binding on the previous host');
    const previous = last();
    await saveTranscript(previous, id);
    native.confirmTranscript.mockResolvedValue(false);
    await executor.destroy();
    const offset = previous.rows.length;
    const archive = completedManagementHistory(id, 'send_input').map(row => ({ ...row,
      step_index: row.step_index + offset,
      ...(row.content ? { content: row.content.replace(/task-1/g, `task-${offset + 1}`) } : {}),
      ...(row.tool_calls ? { tool_calls: row.tool_calls.map((call: any) => ({ ...call, args: { ...call.args,
        ...(call.args.TaskId ? { TaskId: `${id}/task-${offset + 1}` } : {}) } })) } : {}),
    }));
    archive[4].content = archive[4].content!.replace('Command exited with code 0.', 'Duration: 51s\nCommand exited with code -1.');
    native.loadedRows = [...structuredClone(previous.rows), ...archive];
    await fs.writeFile(transcriptPath(threadHome, id), native.loadedRows.map(row => JSON.stringify(row)).join('\n'));
    executor = make(); // Simulated process restart; the timer is the first new input.
    const dispatch = vi.fn();
    await expect(executor.execute('new due occurrence', { hostScheduleSessionId: id,
      beforeHostScheduleDispatch: dispatch, resolvePrompt: () => 'new due occurrence' })).resolves.toMatchObject({ success: true });
    expect((executor as any).acp.options.recoverPinnedContext).toBe(true);
    expect(native.clients).toHaveLength(2);
    expect(last().session).toBe(id);
    expect(last().prompts).toEqual(['new due occurrence']);
    expect(last().tasks.size).toBe(0);
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it.each(['authenticated', 'scheduled', 'replaced prefix'])('rechecks changed store metadata on %s input using the same bound database', async origin => {
    const { id, threadHome, db } = await savedManualChat();
    await resume('establish bound conversation');
    native.loadedRows = structuredClone(last().rows);
    await saveTranscript(last(), id);
    await executor.destroy();
    executor = make();
    const source = humanConfirmation();
    expect(executor.needsAgyHumanRecovery(source.originalMessageId)).toBe(false);
    const time = new Date(Date.now() - 60_000);
    await fs.utimes(db, time, time);
    expect(executor.needsAgyHumanRecovery(source.originalMessageId)).toBe(true);
    await expect(executor.execute('unbound retry')).rejects.toThrow();
    if (origin === 'replaced prefix') {
      native.loadedRows![0].content = 'Changed original input';
      await fs.writeFile(transcriptPath(threadHome, id), native.loadedRows!.map(row => JSON.stringify(row)).join('\n'));
    }
    const next = origin === 'authenticated' ? executor.resumeAgyChat('new input', {}, source)
      : executor.execute('new input', { hostScheduleSessionId: id, beforeHostScheduleDispatch: () => {}, resolvePrompt: () => 'new input' });
    if (origin === 'replaced prefix') {
      await expect(next).rejects.toThrow();
      expect(native.clients.slice(1).flatMap(client => client.prompts)).toEqual([]);
      return;
    }
    await expect(next).resolves.toMatchObject({ success: true });
    expect(last().launch.env.HOME).toBe(threadHome);
    expect(last().session).toBe(id);
    expect(last().prompts).toEqual(['new input']);
  });

  it.each([false, true])('saves a catalog model through settings without loading ACP (checkpoint=%s)', async checkpoint => {
    const threads = await ThreadManager.initialize(home);
    const thread = threads.getDefaultThread();
    await threads.updateThread(thread.id, { workingDirectory: cwd });
    const { id, pointer } = await savedManualChat(thread.id);
    if (checkpoint) {
      executor = new AgyExecutor(new DirectoryGuard([cwd]), { threadId: thread.id, initialWorkingDirectory: cwd });
      await resume('establish checkpoint');
      native.loadedRows = structuredClone(last().rows);
      await executor.destroy();
      native.clients = [];
    }
    const original = await fs.readFile(pointer, 'utf8');
    const config = { type: 'agy' as const };
    const guard = new DirectoryGuard([cwd]);
    const pool = new ThreadExecutorPool(threads, guard, config);
    const send = vi.fn();
    const cli = new MessageHandler({ send, onClose: () => {}, isConnected: () => true } as any, pool, threads, guard,
      { get: (key: string) => key === 'executor' ? config : undefined, getConfigDir: () => home } as any);
    const current = pool.getExecutor(thread.id) as AgyExecutor;
    vi.spyOn(current, 'listModels').mockResolvedValue([{ id: 'next-model', displayName: 'Next' }]);
    vi.spyOn(current, 'getAccountUsage').mockResolvedValue(null);
    const command = async (content: string) => {
      await cli.handleMessage({ type: 'command', messageId: randomUUID(), threadId: thread.id, content, isSlashCommand: true });
      return send.mock.calls.filter(([frame]) => frame.type === 'response').at(-1)?.[0];
    };
    try {
      expect(await command('/model nonexistent')).toMatchObject({ success: false });
      expect(threads.getThread(thread.id)?.models?.agy).toBeUndefined();
      expect(await command('/model next-model')).toMatchObject({ success: true, output: expect.stringContaining('confirmation is pending') });
      expect(await command('/status')).toMatchObject({ output: expect.stringContaining('next-model (configured, native confirmation pending)') });
      expect(await fs.readFile(pointer, 'utf8')).toBe(original);
      expect(native.clients).toHaveLength(0);
      const loaded = await ThreadManager.initialize(home);
      expect(loaded.getThread(thread.id)?.models?.agy).toBe('next-model');
      const restarted = new ThreadExecutorPool(loaded, guard, config);
      executor = restarted.getExecutor(thread.id) as AgyExecutor;
      if (!checkpoint) {
        await expect(executor.execute('unauthenticated')).rejects.toThrow('pending work is unconfirmed');
        await expect(executor.execute('timer', { hostScheduleSessionId: id })).rejects.toThrow();
      } else executor.checkHostScheduleSession(id);
      expect(native.clients).toHaveLength(0);
      await expect(checkpoint ? executor.execute('fresh authenticated objective') : resume('fresh authenticated objective')).resolves.toMatchObject({ success: true });
      expect(last().session).toBe(id);
      expect(last().controls).toContainEqual(['model', 'next-model']);
      expect(last().prompts).toEqual(['fresh authenticated objective']);
      expect(executor.getExecutionMetadata()).toMatchObject({ model: 'next-model', modelSource: 'reported' });
    } finally { await cli.destroy(); }
  });

  it.each([false, true])('withholds native confirmation on cold persistence failure or selection races (checkpoint=%s)', async checkpoint => {
    const { pointer } = await savedManualChat();
    if (checkpoint) {
      await resume('establish checkpoint');
      await executor.destroy();
      executor = make();
      native.clients = [];
    }
    const original = executor.getExecutionMetadata();
    const catalog = vi.spyOn(executor, 'listModels').mockResolvedValue([{ id: 'next-model', displayName: 'Next' }]);
    const persist = vi.fn(async () => { throw new Error('Synthetic settings write failure'); });
    await expect(executor.configureAgyRecoveryModel('next-model', persist)).rejects.toThrow('settings write failure');
    expect(executor.getExecutionMetadata()).toEqual(original);
    const saved = await fs.readFile(pointer, 'utf8');
    let durablePreference = 'synthetic-model';
    const racedPersist = vi.fn(async () => {
      durablePreference = 'next-model';
      const previous = JSON.parse(saved);
      await fs.writeFile(pointer, JSON.stringify({ ...previous, savedAt: 'synthetic concurrent replacement' }));
    });
    await expect(executor.configureAgyRecoveryModel('next-model', racedPersist)).rejects.toThrow('may already be saved');
    expect(durablePreference).toBe('next-model');
    expect(executor.getExecutionMetadata()).toEqual(original);
    await fs.writeFile(pointer, saved);
    catalog.mockImplementationOnce(async () => {
      const previous = JSON.parse(await fs.readFile(pointer, 'utf8'));
      await fs.writeFile(pointer, JSON.stringify({ ...previous, hostGeneration: randomUUID() }));
      return [{ id: 'next-model', displayName: 'Next' }];
    });
    await expect(executor.configureAgyRecoveryModel('next-model', persist)).rejects.toThrow(checkpoint ? 'checkpoint is missing or changed' : 'conversation changed');
    expect(persist).toHaveBeenCalledTimes(1);
    expect(executor.getExecutionMetadata()).toEqual(original);
    expect(native.clients).toHaveLength(0);
  });

  it.each(['default', 'named'])('loads the original AGY conversation from an ordinary Feishu event on the %s thread', async target => {
    const store = new JsonStore(path.join(home, 'bindings.json'), 0);
    await store.initialize();
    const owner = 'synthetic-owner', device = 'synthetic-device';
    const bindings = new BindingManager(store);
    await bindings.bindUser(owner, device, 'Fixture');
    const epoch = bindings.getCardThreadEpoch(owner, device, 'schedule');
    const config = { type: 'agy' as const };
    const threads = await ThreadManager.initialize(home);
    const thread = target === 'named' ? await threads.createThread('named', cwd) : threads.getDefaultThread();
    await threads.updateThread(thread.id, { workingDirectory: cwd, delegation: target === 'named' });
    const { id } = await savedManualChat(thread.id);
    const guard = new DirectoryGuard([cwd]);
    const pool = new ThreadExecutorPool(threads, guard, config);
    const send = vi.fn();
    const cli = new MessageHandler({ send, trackTask: vi.fn(), onTaskResultAck: () => () => {}, onClose: () => () => {}, isConnected: () => true } as any, pool, threads, guard,
      { get: (key: string) => key === 'executor' ? config : key === 'deviceId' ? device : undefined, getConfigDir: () => home } as any);
    const router = new FeishuLongConnHandler({ appId: 'fixture', appSecret: 'fixture', store });
    const registration = { openId: owner, registrationId: 'registered' };
    let delivered: Parameters<MessageHandler['handleMessage']>[0] | undefined;
    router.setConnectionHub({ isDeviceOnline: () => true, supportsAgyHumanRecovery: () => true, getAuthenticatedRoute: () => registration,
      sendToDevice: async (_device: string, frame: Parameters<MessageHandler['handleMessage']>[0]) => {
        delivered = frame;
        await cli.handleMessage(frame);
        return true;
      } } as any);
    router.setOnResolveActiveThread(async () => target === 'named' ? { threadId: thread.id, threadName: thread.name } : undefined);
    vi.spyOn(router as any, 'sendStreamingStart').mockResolvedValue('fixture-card');
    vi.spyOn(router as any, 'replyToMessage').mockResolvedValue(undefined);
    const event = { sender: { sender_type: 'user', sender_id: { open_id: owner } }, message: {
      message_type: 'text', create_time: String(Date.now()), message_id: 'original-human', content: JSON.stringify({ text: 'hold' }),
    } };
    try {
      await cli.handleMessage({ type: 'binding_confirm', data: { success: true, registrationId: registration.registrationId,
        scheduleBinding: { openId: owner, deviceId: device, epoch }, capabilities: { scheduleResultsV1: true, hostSchedulesV1: true } } } as any);
      const call = async (name: string, args: Record<string, unknown> = {}) => {
        const env = last().launch.env;
        const response = await fetch(env.REMOTE_CLI_DELEGATION_URL, { method: 'POST',
          headers: { authorization: 'Bearer ' + env.REMOTE_CLI_DELEGATION_TOKEN, 'content-type': 'application/json' },
          body: JSON.stringify({ name, args, callId: randomUUID() }) });
        return { status: response.status, body: await response.json() };
      };
      native.duringLoad = async () => {
        expect(await call('remote_cli_schedule_list', { requestId: 'before-load' })).toMatchObject({ status: 409 });
      };
      const recovery = router['handleMessageEvent'](event);
      await vi.waitFor(() => expect(last()?.release).toBeDefined());
      const client = last();
      expect(await call('remote_cli_schedule_capabilities')).toMatchObject({ status: 200, body: { backend: 'agy' } });
      const originalRegistration = cli['authenticatedRegistration'];
      cli['authenticatedRegistration'] = 'different-registration';
      expect(await call('remote_cli_schedule_capabilities')).toMatchObject({ status: 400 });
      cli['authenticatedRegistration'] = originalRegistration;
      const listed = await call('remote_cli_schedule_list', { requestId: 'inventory' });
      expect(listed).toMatchObject({ status: 200, body: { status: 'succeeded', records: [] } });
      expect(await call('remote_cli_schedule_operation', { requestId: 'inventory' })).toEqual(listed);
      for (const name of ['create', 'cancel', 'purge', 'cleanup_review', 'cleanup_delete']) {
        expect(await call('remote_cli_schedule_' + name, { requestId: 'forbidden' })).toMatchObject({ status: 400, body: { error: expect.stringContaining('Only schedule list') } });
      }
      expect(await call('remote_cli_schedule_operation', { requestId: 'forbidden' })).toMatchObject({ status: 400 });
      if (target === 'named') {
        expect(await call('remote_cli_delegate', { task: 'Synthetic task' })).toMatchObject({
          status: 400, body: { error: expect.stringContaining('Only schedule list') },
        });
      }
      client.row('PLANNER_RESPONSE', '');
      client.rows.at(-1).tool_calls = [{ name: 'run_command', args: {} }, { name: 'unknown_tool', args: {} }];
      client.row('GENERIC', 'Historical command output', 'MODEL', 'DONE');
      client.row('GENERIC', 'Historical error', 'MODEL', 'ERROR');
      client.row('UNKNOWN_TOOL_RESULT', 'Additional output', 'MODEL', 'UNKNOWN');
      client.finish();
      expect(await call('remote_cli_schedule_capabilities')).toMatchObject({ status: 400 });
      client.release({ stopReason: 'end_turn' });
      await recovery;
      expect(send.mock.calls.filter(([frame]) => frame.type === 'response').at(-1)?.[0]).toMatchObject({ threadId: thread.id, success: true });
      expect(last().session).toBe(id);
      expect(last().prompts).toEqual(['hold']);
      // Router rejects duplicate Feishu recovery event via its single-use confirmation ledger.
      const beforeDuplicate = delivered;
      await router['handleMessageEvent'](event);
      expect(delivered).toBe(beforeDuplicate);
      expect(native.clients).toHaveLength(1);
      expect(last().prompts).toEqual(['hold']);
      await cli.handleMessage({ type: 'command', messageId: 'change-delegation', openId: owner, threadId: thread.id,
        content: target === 'named' ? '/delegation off' : '/delegation on', isSlashCommand: true, timestamp: Date.now() });
      expect(threads.getThread(thread.id)?.delegation).toBe(target !== 'named');
      for (const text of ['first follow-up\nhold', 'second follow-up']) {
        const prior = client.prompts.length;
        const next = router['handleMessageEvent']({ ...event, message: { ...event.message, message_id: 'next-' + prior,
          content: JSON.stringify({ text }) } });
        if (text.endsWith('hold')) {
          await vi.waitFor(() => expect(client.prompts).toHaveLength(prior + 1));
          // Live host now runs on the normal execution path instead of restricted live recovery.
          expect(await call('remote_cli_schedule_list', { requestId: 'another-list' })).toMatchObject({ status: 200, body: { status: 'succeeded' } });
          client.finish(); client.release({ stopReason: 'end_turn' });
        }
        await next;
        expect(send.mock.calls.filter(([frame]) => frame.type === 'response').at(-1)?.[0]).toMatchObject({ success: true });
      }
      expect(last().session).toBe(id);
      expect(native.clients).toHaveLength(1);
      expect(client.prompts).toHaveLength(3);
      expect(client.prompts[1]).toContain('first follow-up');
      expect(client.prompts[2]).toContain('second follow-up');
      const live = pool.getExecutor(thread.id) as AgyExecutor;
      expect(() => live.checkHostScheduleSession(id)).toThrow();
      expect((live as any).acp.blocked).toBeUndefined();
      const first = last();
      first.onExit();
      await Promise.resolve();
      const restored = router['handleMessageEvent']({ ...event, message: { ...event.message, create_time: String(Date.now()),
        message_id: 'next-human-message', content: JSON.stringify({ text: 'Continue after exit\nhold' }) } });
      await vi.waitFor(() => expect(last().prompts).toEqual(['Continue after exit\nhold']));
      expect(await call('remote_cli_schedule_list', { requestId: 'restored-read' })).toMatchObject({ status: 200 });
      expect(await call('remote_cli_delegate', {})).toMatchObject({ status: 400, body: { error: target === 'named'
        ? 'Invalid delegation call' : expect.stringContaining('Only schedule list') } });
      last().finish(); last().release({ stopReason: 'end_turn' });
      await restored;
      expect(send.mock.calls.filter(([frame]) => frame.type === 'response').at(-1)?.[0]).toMatchObject({ threadId: thread.id, success: true });
      expect(native.clients).toHaveLength(2);
      expect(first.prompts).toHaveLength(3);
      expect(last().session).toBe(id);
      expect(last().prompts).toEqual(['Continue after exit\nhold']);
      expect(JSON.parse(last().launch.env.REMOTE_CLI_TOOL_GROUPS)).toEqual(target === 'named'
        ? ['scheduling'] : ['delegation', 'scheduling']);
    } finally { await cli.destroy(); await store.flush(); }
  });

  it.each(['abort startup', 'answer', 'change registration'])('handles a queued human recovery through MessageHandler: %s', async scenario => {
    const config = { type: 'agy' as const };
    const threads = await ThreadManager.initialize(home);
    const threadId = threads.getDefaultThread().id;
    await threads.updateThread(threadId, { workingDirectory: cwd });
    await savedManualChat(threadId);
    const guard = new DirectoryGuard([cwd]);
    const pool = new ThreadExecutorPool(threads, guard, config);
    const ws = { send: vi.fn(), trackTask: vi.fn(), onTaskResultAck: () => () => {}, isConnected: () => true };
    const cli = new MessageHandler(ws as any, pool, threads, guard, {
      get: (key: string) => key === 'executor' ? config : key === 'deviceId' ? 'device' : undefined, getConfigDir: () => home,
    } as any);
    const bind = (registrationId: string) => cli.handleMessage({ type: 'binding_confirm', data: { success: true, registrationId,
      scheduleBinding: { openId: 'owner', deviceId: 'device', epoch: 'binding' }, capabilities: { hostSchedulesV1: true, scheduleResultsV1: true } } } as any);
    const send = (content: string, sourced: boolean, registrationId = 'original') => cli.handleMessage({
      type: 'command', messageId: randomUUID(), threadId, openId: 'owner', content, isSlashCommand: content.startsWith('/'),
      ...(sourced && { humanSource: { originalMessageId: randomUUID(), threadId, createdAt: Date.now(), deviceId: 'device',
        registrationId, bindingEpoch: 'binding' } }),
    } as any);
    let release: (() => void) | undefined;
    try {
      await bind('original');
      pool.setThreadBusy(threadId, true);
      await send('ask', true);
      const confirmation = ws.send.mock.calls.map(([frame]) => frame.queueConfirmation).find(Boolean);
      expect(confirmation).toBeDefined();
      await send('other work awaiting queue confirmation', true);
      pool.setThreadBusy(threadId, false);
      if (scenario === 'abort startup') native.initializeWait = new Promise(resolve => { release = resolve; });
      await send('/queue confirm ' + confirmation.id, false);
      const agy = pool.getExecutor(threadId) as AgyExecutor;
      if (scenario === 'abort startup') {
        await vi.waitFor(() => expect(native.clients).toHaveLength(1));
        await send('/abort', false);
        release!();
        await vi.waitFor(() => expect(last().closed).toBe(true));
        expect(last().prompts).toEqual([]);
        return;
      }
      await vi.waitFor(() => expect(agy.requiresAuthenticatedInput()).toBe(true));
      await expect(agy.execute('timer answer', { hostScheduleSessionId: native.sessionId })).rejects.toThrow();
      await send('/input First', false);
      await send('synthetic', false);
      await send('wrong registration', true, 'stale');
      expect(last().prompts).toEqual(['ask']);
      if (scenario === 'change registration') {
        await bind('replacement');
        await vi.waitFor(() => expect(last().closed).toBe(true));
        expect(last().prompts).toEqual(['ask']);
      } else {
        await bind('original');
        await send('First', true);
        await vi.waitFor(() => expect(agy.isBusy()).toBe(false));
        expect(last().prompts).toEqual(['ask', 'First']);
      }
    } finally { release?.(); await cli.destroy(); }
  });

  it('continues a freshly allocated main host after historical background work without granting timer or command ownership', async () => {
    const { id } = await captureTimedSession();
    const work = executor.execute('hold');
    await vi.waitFor(() => expect(last().prompts).toHaveLength(2));
    const client = last(), step = client.cursor;
    client.row('GENERIC', 'Tool is running as a background task with task id: ' + id + '/task-' + step
      + '\nTask Description: Synthetic tool\nTask logs are available at: file:///fixture', 'MODEL', 'RUNNING');
    client.finish(); client.release({ stopReason: 'end_turn' });
    await expect(work).resolves.toMatchObject({ success: true });
    // Live host continues on the ordinary execution path without consulting agy-confirmations.json.
    const source = humanConfirmation();
    expect(executor.needsAgyHumanRecovery(source.originalMessageId)).toBe(false);
    expect(() => executor.checkHostScheduleSession(id)).toThrow();
    await expect(executor.execute('live ordinary follow-up', { agyHumanMessage: true })).resolves.toMatchObject({ success: true });
    expect(client.prompts).toEqual(['hold', 'hold', 'live ordinary follow-up']);
    // After host loss, cold recovery enforces route, timestamp skew, and single-use confirmation ledger.
    native.loadedRows = structuredClone(client.rows);
    await saveTranscript(client, id);
    client.onExit();
    await Promise.resolve();
    expect(executor.needsAgyHumanRecovery(source.originalMessageId)).toBe(true);
    await expect(executor.resumeAgyChat('expired route', {}, { ...source, current: () => false })).rejects.toThrow();
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    for (const offset of [40_000, -301_000]) {
      await expect(executor.resumeAgyChat('invalid time', {}, { ...source, createdAt: now + offset })).rejects.toThrow('expired');
    }
    source.createdAt = now + 20_000;
    await expect(executor.resumeAgyChat('next human request', {}, source)).resolves.toMatchObject({ success: true });
    // While live, needsAgyHumanRecovery short-circuits before reading the ledger; after exit, replay is rejected.
    expect(executor.needsAgyHumanRecovery(source.originalMessageId)).toBe(false);
    last().onExit();
    await Promise.resolve();
    expect(() => executor.needsAgyHumanRecovery(source.originalMessageId)).toThrow('already resumed');
    clock.mockReturnValue(now - 10_000);
    expect(() => executor.needsAgyHumanRecovery(source.originalMessageId)).toThrow('already resumed');
    const afterRewind = { ...source, originalMessageId: 'different-id', createdAt: now - 10_000 };
    await expect(executor.resumeAgyChat('fresh after clock correction', {}, afterRewind)).resolves.toMatchObject({ success: true });
    last().onExit();
    await Promise.resolve();
    expect(() => executor.needsAgyHumanRecovery(afterRewind.originalMessageId)).toThrow('already resumed');
    await expect(executor.resumeAgyChat('expired before clock correction', {}, {
      ...afterRewind, originalMessageId: 'expired-id', createdAt: now - 301_000,
    })).rejects.toThrow('expired');
    clock.mockRestore();
    expect(native.clients).toHaveLength(3);
  });

  it.each(['active continuation', 'not idle', 'failed Stop', 'wrong session', 'missing PostInvocation',
    'relay fault', 'missing Stop', 'ACP limit', 'permission declined', 'outstanding command', 'worker', 'coordinator', 'timer'])(
    'separates native settlement from foreground history and enforcement: %s', async scenario => {
      const { runtime } = initialRuntime({ hostScheduleChat: true, env: { HOME: home },
        worker: scenario === 'worker', managedCoordinator: scenario === 'coordinator' });
      const work = runtime.execute('hold', scenario === 'timer' ? { hostScheduleSessionId: native.sessionId } : {});
      work.catch(() => undefined);
      await vi.waitFor(() => expect(last()?.release).toBeDefined());
      const client = last();
      client.row('GENERIC', 'Unobserved result', 'MODEL', 'ERROR');
      if (scenario === 'outstanding command') yieldCommand(client);
      if (scenario === 'permission declined') {
        await client.callbacks.onPermissionRequest('Synthetic permission', [{ optionId: 'deny', kind: 'reject_once' }]);
      }
      if (scenario === 'relay fault') native.fault();
      client.row('PLANNER_RESPONSE', 'Synthetic final output');
      if (scenario !== 'missing PostInvocation') client.hook('PostInvocation');
      if (scenario !== 'missing Stop') client.hook('Stop', { terminationReason: scenario === 'failed Stop' ? 'ERROR' : 'NO_TOOL_CALL',
        error: scenario === 'failed Stop' ? 'Synthetic error' : '', fullyIdle: scenario !== 'not idle',
        continuationActive: scenario === 'active continuation', conversationId: scenario === 'wrong session' ? 'other' : client.session });
      client.release({ stopReason: scenario === 'ACP limit' ? 'max_turn_requests' : 'end_turn' });
      await work.catch(() => undefined);
      const constrained = ['wrong session', 'relay fault', 'worker'].includes(scenario);
      expect(runtime.needsHumanContinuation).toBe(!constrained);
      const confirm = vi.fn();
      if (constrained) {
        await expect(runtime.execute('human follow-up', {}, confirm)).rejects.toThrow();
        expect(confirm).not.toHaveBeenCalled();
        expect(client.prompts).toEqual(['hold']);
      } else {
        await expect(runtime.execute('human follow-up', { agyHumanMessage: true }, confirm)).resolves.toMatchObject({ success: true });
        expect(confirm).toHaveBeenCalledOnce();
        expect(client.prompts).toEqual(['hold', 'human follow-up']);
      }
      expect(runtime.hostScheduleAvailable).toBe(false);
    });

  it.each(['pointer', 'transcript'])('fences an authenticated live continuation when its %s changes', async changed => {
    const { id, pointer } = await savedManualChat();
    const work = resume('hold');
    await vi.waitFor(() => expect(last()?.release).toBeDefined());
    const client = last();
    client.row('GENERIC', 'Unobserved result', 'MODEL', 'ERROR');
    client.finish(); client.release({ stopReason: 'end_turn' });
    await expect(work).resolves.toMatchObject({ success: true });
    if (changed === 'pointer') {
      const replacement = pointer + '.replacement';
      await fs.copyFile(pointer, replacement); await fs.rename(replacement, pointer);
    } else {
      client.rows.at(-2).content = 'Changed tool result';
      client.hook('SessionStart');
    }
    await expect(resume('follow-up')).rejects.toThrow();
    expect(client.prompts).toEqual(['hold']);
    expect(() => executor.checkHostScheduleSession(id)).toThrow();
  });

  it.each(['confirmed', 'group unknown', 'lease unknown'] as const)(
    'recovers the same idle chat only after exact retirement: %s', async evidence => {
      const { id } = await savedManualChat();
      const previous = humanConfirmation();
      await executor.resumeAgyChat('previous input', {}, previous);
      const oldClient = last();
      const next = humanConfirmation();
      expect(executor.needsAgyHumanRecovery(next.originalMessageId)).toBe(false);
      oldClient.onExit();
      await Promise.resolve();
      expect(executor.needsAgyHumanRecovery(next.originalMessageId)).toBe(true);
      expect(() => executor.needsAgyHumanRecovery(previous.originalMessageId)).toThrow('already resumed');
      await expect(executor.execute('scheduled work', { hostScheduleSessionId: id })).rejects.toThrow();
      await expect(executor.execute('unverified input')).rejects.toThrow();
      if (evidence === 'group unknown') native.exitConfirmed = false;
      if (evidence === 'lease unknown') native.restore.mockRejectedValueOnce(new Error('Unconfirmed hook lease'));
      if (evidence !== 'confirmed') {
        await expect(executor.resumeAgyChat('withheld input', {}, next)).rejects.toThrow();
        expect(native.clients).toHaveLength(1);
        expect(executor.needsAgyHumanRecovery(next.originalMessageId)).toBe(true);
        native.exitConfirmed = true;
      }
      await expect(executor.resumeAgyChat('fresh input', {}, next)).resolves.toMatchObject({ success: true });
      expect(native.clients).toHaveLength(2);
      expect(oldClient.prompts).toEqual(['previous input']);
      expect(last().session).toBe(id);
      expect(last().token).toBeUndefined();
      expect(last().prompts).toEqual(['fresh input']);
      // Live host skips ledger; once cold/exited, duplicate confirmation ID is still rejected.
      expect(executor.needsAgyHumanRecovery(next.originalMessageId)).toBe(false);
      last().onExit();
      await Promise.resolve();
      expect(() => executor.needsAgyHumanRecovery(next.originalMessageId)).toThrow('already resumed');
    });

  it('preserves the original selection when a fresh main host exits before its first recovery', async () => {
    native.realHooks = true;
    const { id } = await captureTimedSession();
    const first = last();
    native.loadedRows = structuredClone(first.rows);
    await fs.writeFile(transcriptPath(first.launch.env.HOME, id), first.rows.map((row: TranscriptRecord) => JSON.stringify(row)).join('\n'));
    first.onExit();
    await Promise.resolve();
    const source = humanConfirmation();
    expect(executor.needsAgyHumanRecovery(source.originalMessageId)).toBe(true);
    await expect(executor.execute('timer', { hostScheduleSessionId: id })).rejects.toBeInstanceOf(AgyManualResumeScheduleSkip);
    await expect(executor.resumeAgyChat('next human', {}, source)).resolves.toMatchObject({ success: true });
    expect(first.prompts).toEqual(['hold']);
    expect(last().session).toBe(id);
    expect(last().prompts).toEqual(['next human']);
  });

  it('stages a missing bridge on an exited host and preserves cron if retirement outlives its human route', async () => {
    const { id } = await captureTimedSession(false);
    const first = last();
    native.loadedRows = structuredClone(first.rows);
    await fs.writeFile(transcriptPath(first.launch.env.HOME, id), first.rows.map((row: TranscriptRecord) => JSON.stringify(row)).join('\n'));
    first.onExit();
    await Promise.resolve();
    await executor.configureManagedTools({ url: 'http://127.0.0.1:1', token: 'synthetic-new', groups: ['scheduling'] });
    expect(executor.hasDeferredManagedTools()).toBe(true);
    let current = true;
    native.restore.mockImplementationOnce(async () => { current = false; });
    await expect(executor.resumeAgyChat('expired', {}, { ...humanConfirmation(), current: () => current })).rejects.toThrow();
    expect(() => executor.checkHostScheduleSession(id)).toThrow(AgyManualResumeScheduleSkip);
    expect(() => executor.checkHostScheduleSession('wrong')).toThrow('original AGY scheduled conversation');
    expect(native.clients).toHaveLength(1);
    await expect(resume('fresh input')).resolves.toMatchObject({ success: true });
    expect(last().session).toBe(id);
    expect(last().launch.env.REMOTE_CLI_TOOL_GROUPS).toBe('["scheduling"]');
    expect(last().prompts).toEqual(['fresh input']);
  });

  it('rechecks the human route after cleanup before starting a successor', async () => {
    await savedManualChat();
    await resume('previous input');
    last().onExit();
    await Promise.resolve();
    let current = true;
    native.restore.mockImplementationOnce(async () => { current = false; });
    await expect(executor.resumeAgyChat('expired input', {}, { ...humanConfirmation(), current: () => current }))
      .rejects.toThrow('route changed');
    expect(native.clients).toHaveLength(1);
    await expect(resume('fresh input')).resolves.toMatchObject({ success: true });
    expect(last().prompts).toEqual(['fresh input']);
  });

  it('joins the exited main host before a fresh authenticated turn after interrupted input', async () => {
    await savedManualChat();
    await resume('first chat');
    const interrupted = executor.execute('hold');
    await vi.waitFor(() => expect(last().release).toBeDefined());
    last().onExit();
    await Promise.resolve();
    last().release({ stopReason: 'end_turn' });
    await expect(interrupted).rejects.toThrow();
    const source = humanConfirmation();
    expect(executor.needsAgyHumanRecovery(source.originalMessageId)).toBe(true);
    await expect(executor.resumeAgyChat('new message', {}, source)).resolves.toMatchObject({ success: true });
    expect(native.clients).toHaveLength(2);
    expect(last().prompts).toEqual(['new message']);
  });

  it('refuses worker recovery even after an observed idle process exit', async () => {
    executor = new AgyExecutor(new DirectoryGuard([cwd]), {
      initialWorkingDirectory: cwd, threadId: 'synthetic-worker', delegationWorker: true,
    });
    await executor.execute('worker input');
    last().onExit();
    await Promise.resolve();
    const source = humanConfirmation();
    expect(executor.needsAgyHumanRecovery(source.originalMessageId)).toBe(false);
    await expect(executor.resumeAgyChat('human input', {}, source)).rejects.toThrow();
    expect(native.clients).toHaveLength(1);
    expect(last().prompts).toEqual(['worker input']);
  });

  it('refuses a replaced pointer even when its conversation and generation match the exited host', async () => {
    const { pointer } = await savedManualChat();
    await resume('first chat');
    last().onExit();
    await Promise.resolve();
    await fs.copyFile(pointer, pointer + '.replacement');
    await fs.rename(pointer + '.replacement', pointer);
    await expect(resume('new input')).rejects.toThrow('no longer owns');
    expect(native.clients).toHaveLength(1);
  });

  it('accepts one human message after owner loss and resumes future bound host turns after its verified terminal', async () => {
    const { id, threadHome } = await savedManualChat();
    await crashAgyOverlay(threadHome);
    native.realHooks = true;
    await expect(executor.execute('ordinary')).rejects.toThrow('cannot safely resume');
    await expect(executor.execute('old occurrence', { hostScheduleSessionId: id })).rejects.toThrow();
    expect(native.clients).toHaveLength(0);
    const onStream = vi.fn();
    const recovery = resume('hold', { onStream });
    await vi.waitFor(() => expect(last()?.release).toBeDefined());
    expect(last().session).toBe(id);
    expect(last().prompts).toEqual(['hold']);
    expect(() => executor.checkHostScheduleSession(id)).toThrow();
    await expect(executor.execute('concurrent')).rejects.toThrow();
    last().finish(); last().release({ stopReason: 'end_turn' });
    await expect(recovery).resolves.toMatchObject({ success: true });
    expect(onStream).toHaveBeenCalledWith('Synthetic result');
    expect(last().token).toBeUndefined();
    await expect(executor.execute('next due occurrence', { hostScheduleSessionId: id })).resolves.toMatchObject({ success: true });
    expect(last().prompts).toEqual(['hold', 'next due occurrence']);
    expect(last().tasks.size).toBe(0);
    const operation = vi.fn();
    await expect(executor.withNativeScheduleOperation('native-create', () => true, operation, false)).rejects.toThrow('Native scheduling is unavailable');
    expect(operation).not.toHaveBeenCalled();
    await executor.destroy(); executor = make();
    executor.checkHostScheduleSession(id);
  });

  /** Recover the original chat over a realistic settled history with a live parallel batch. */
  async function recoverVerifiedHistory(history = syntheticHistory(), liveTool = 'read_file',
    recoveryProof: { stop?: 'idle' | 'nonidle' | 'missing'; validSuffix?: boolean } = {}) {
    const { id, threadHome, pointer } = await savedManualChat();
    native.loadedRows = structuredClone(history);
    await fs.writeFile(transcriptPath(threadHome, id), history.map(row => JSON.stringify(row)).join('\n'));
    const recovery = resume('hold');
    await vi.waitFor(() => expect(last()?.release).toBeDefined());
    const client = last();
    const shell = { name: 'run_command', args: { CommandLine: 'echo live' } };
    const read = { name: liveTool, args: { AbsolutePath: path.join(cwd, 'fixture') } };
    client.row('PLANNER_RESPONSE', '');
    client.rows.at(-1).tool_calls = [shell, read];
    const first = { stepIdx: client.cursor++, toolCall: { id: 'live-command', ...shell } };
    const second = { stepIdx: client.cursor++, toolCall: { id: 'live-read', ...read } };
    expect(client.hook('PreToolUse', first).decision).toBe('allow');
    expect(client.hook('PreToolUse', second).decision).toBe('allow');
    client.hook('PostToolUse', first);
    client.row('GENERIC', recoveryProof.validSuffix === false ? 'Unverified live command output'
      : 'Command exited with code 0.\n\nCommand output:\nlive\n', 'MODEL', 'DONE', first.stepIdx);
    client.hook('PostToolUse', second);
    client.row('GENERIC', 'Synthetic file content', 'MODEL', 'DONE', second.stepIdx);
    client.hook('PostInvocation'); client.hook('PreInvocation', { initialNumSteps: client.cursor });
    if (!recoveryProof.stop || recoveryProof.stop === 'idle') client.finish();
    else {
      client.row('PLANNER_RESPONSE', 'Synthetic result'); client.hook('PostInvocation');
      if (recoveryProof.stop === 'nonidle') client.hook('Stop', {
        terminationReason: 'NO_TOOL_CALL', error: '', fullyIdle: false, continuationActive: true,
      });
    }
    client.release({ stopReason: 'end_turn' });
    await expect(recovery).resolves.toMatchObject({ success: true });
    return { id, threadHome, pointer, client };
  }
  const saveTranscript = (client: ReturnType<typeof last>, id: string) =>
    fs.writeFile(transcriptPath(client.launch.env.HOME, id), client.rows.map((row: TranscriptRecord) => JSON.stringify(row)).join('\n'));

  it.each([true, false])('requires the recovered checkpoint when reconnecting a verified host (sealed=%s)', async sealed => {
    const { id, pointer, client } = await recoverVerifiedHistory();
    await saveTranscript(client, id);
    native.loadedRows = structuredClone(client.rows);
    native.confirmTranscript.mockResolvedValueOnce(sealed);
    await executor.configureManagedTools({ url: 'http://127.0.0.1:1', token: 'synthetic-new', groups: ['scheduling'] });
    expect(executor.hasDeferredManagedTools()).toBe(false);
    expect(executor.needsAgyHumanRecovery('fresh-id')).toBe(!sealed);
    const saved = JSON.parse(await fs.readFile(pointer, 'utf8'));
    if (sealed) {
      expect(saved.hostScheduleCheckpoint.policy).toBe('host-timed-chat-v4');
      await expect(executor.execute('bound occurrence', { hostScheduleSessionId: id })).resolves.toMatchObject({ success: true });
      expect(last().session).toBe(id);
    } else {
      expect(saved.hostScheduleCheckpoint).toBeUndefined();
      await expect(executor.execute('unsourced follow-up')).rejects.toThrow();
      expect(() => executor.checkHostScheduleSession(id)).toThrow();
      expect(native.clients).toHaveLength(1);
    }
  });

  it('restores bound host timing after recovering settled historical calls, then reloads the clean checkpoint twice', async () => {
    const { id, pointer, client } = await recoverVerifiedHistory();
    executor.checkHostScheduleSession(id);
    await expect(executor.execute('first due occurrence', { hostScheduleSessionId: id })).resolves.toMatchObject({ success: true });
    expect(client.prompts).toEqual(['hold', 'first due occurrence']);
    await saveTranscript(client, id);
    await executor.destroy();
    const saved = JSON.parse(await fs.readFile(pointer, 'utf8'));
    expect(saved.manualResumeConsumedGeneration).toBeUndefined();
    expect(saved.hostScheduleCheckpoint).toMatchObject({ policy: 'host-timed-chat-v4',
      verifiedHistory: { count: syntheticHistory().length, lastStep: syntheticHistory().length - 1 } });
    for (const occurrence of ['second due occurrence', 'third due occurrence']) {
      native.loadedRows = structuredClone(last().rows);
      executor = make();
      executor.checkHostScheduleSession(id);
      await expect(executor.execute(occurrence, { hostScheduleSessionId: id })).resolves.toMatchObject({ success: true });
      expect(last().session).toBe(id);
      expect(last().prompts).toEqual([occurrence]);
      expect(last().tasks.size).toBe(0);
      await saveTranscript(last(), id);
      await executor.destroy();
      expect(JSON.parse(await fs.readFile(pointer, 'utf8')).hostScheduleCheckpoint.policy).toBe('host-timed-chat-v4');
    }
    expect(native.clients).toHaveLength(3);
  });

  it.each(['forged shorter prefix', 'forged digest', 'malformed', 'downgraded policy', 'changed prefix row'])(
    'refuses a tampered verified-history checkpoint on reload: %s', async tamper => {
      const { id, pointer, client } = await recoverVerifiedHistory();
      await expect(executor.execute('ordinary follow-up')).resolves.toMatchObject({ success: true });
      await saveTranscript(client, id);
      const configure = executor['checkpointConfiguration'].bind(executor);
      await executor.destroy();
      const selected = JSON.parse(await fs.readFile(pointer, 'utf8'));
      const checkpoint = selected.hostScheduleCheckpoint;
      const forge = (verified: unknown) => {
        checkpoint.verifiedHistory = verified;
        // Re-sign the configuration so only transcript revalidation can refuse it.
        checkpoint.configuration = configure({ id, generation: checkpoint.generation, history: checkpoint.history,
          commands: checkpoint.commands, digest: checkpoint.toolErrorDigest, verified });
      };
      if (tamper === 'forged shorter prefix') forge({ ...checkpoint.verifiedHistory, count: 2, lastStep: 1 });
      if (tamper === 'forged digest') forge({ ...checkpoint.verifiedHistory, digest: 'f'.repeat(64) });
      if (tamper === 'malformed') forge({ ...checkpoint.verifiedHistory, lastStep: 0 });
      if (tamper === 'downgraded policy') checkpoint.policy = 'host-timed-chat-v1';
      await fs.writeFile(pointer, JSON.stringify(selected));
      native.loadedRows = structuredClone(client.rows);
      if (tamper === 'changed prefix row') {
        native.loadedRows![3].content += 'changed';
        await saveTranscript({ ...client, rows: native.loadedRows } as ReturnType<typeof last>, id);
      }
      executor = make();
      // Signed pointer fields are checked synchronously; the transcript is revalidated at load.
      if (!tamper.startsWith('forged')) expect(() => executor.checkHostScheduleSession(id)).toThrow();
      const failure = await executor.execute('stale occurrence', { hostScheduleSessionId: id }).catch(error => error);
      // Forged prefixes reach the fresh process and fail transcript revalidation before any spawn.
      expect(failure?.message).toContain(tamper.startsWith('forged') ? 'stage=hooks' : 'clean host-timed checkpoint is missing or changed');
      expect(native.clients.slice(1).flatMap(next => next.prompts)).toEqual([]);
    });

  it.each([
    ['native async receipt', (rows: TranscriptRecord[]) => { rows[2] = { ...rows[2], status: 'RUNNING',
      content: 'Tool is running as a background task with task id: synthetic-session/task-2\nTask Description: x\nTask logs are available at: file:///fixture' }; }],
    ['pending create receipt', (rows: TranscriptRecord[]) => { rows[9] = { ...rows[9], content: JSON.stringify({ ...created, status: 'pending' }) }; }],
    ['unknown historical tool', (rows: TranscriptRecord[]) => { rows[10] = { ...rows[10], tool_calls: [{ name: 'browser_open', args: {} }] }; }],
    ['create error receipt', (rows: TranscriptRecord[]) => { rows[9] = { ...rows[9], status: 'ERROR', content: 'Encountered error in step execution: {"error":"x"}' }; }],
  ] as const)('checks native schedule ownership separately from historical tools: %s', async (name, change) => {
    const history = syntheticHistory();
    change(history);
    const { id, client } = await recoverVerifiedHistory(history);
    if (name !== 'pending create receipt') {
      await expect(executor.execute('next due slot', { hostScheduleSessionId: id })).resolves.toMatchObject({ success: true });
      await saveTranscript(client, id);
      await executor.destroy();
      native.loadedRows = structuredClone(client.rows);
      executor = make();
      await expect(executor.execute('later slot', { hostScheduleSessionId: id })).resolves.toMatchObject({ success: true });
      expect(last().prompts).toEqual(['later slot']);
      return;
    }
    expect(() => executor.checkHostScheduleSession(id)).toThrow();
    await expect(executor.execute('ordinary follow-up')).resolves.toMatchObject({ success: true });
    expect(() => executor.checkHostScheduleSession(id)).toThrow();
    await saveTranscript(client, id);
    await executor.destroy();
    expect(() => make().checkHostScheduleSession(id)).toThrow();
  });

  it('admits a new timer after a retired command notification and failed schedule request', async () => {
    const history = syntheticHistory();
    history[2].status = 'RUNNING';
    history[2].content = `Tool is running as a background task with task id: ${native.sessionId}/task-2\nTask Description: Fixture\nTask logs are available at: file:///synthetic/task-2.log`;
    history[9].content = JSON.stringify({ status: 'failed', scheduleId: created.scheduleId });
    history.push(
      { step_index: 14, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE',
        content: NOTIFICATION_PREFIX + `[Message] timestamp=2026-01-01T00:00:00Z sender=${native.sessionId}/task-2 priority=MESSAGE_PRIORITY_HIGH content=Task id "${native.sessionId}/task-2" finished with result:\nCommand exited with code 0.\n\nNo output from the command.\nLog: file:///synthetic/task-2.log\n</SYSTEM_MESSAGE>` },
      { step_index: 15, source: 'SYSTEM', type: 'CHECKPOINT', status: 'DONE' },
      { step_index: 16, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'manage_task', args: { Action: 'list' } }] },
      { step_index: 17, source: 'MODEL', type: 'GENERIC', status: 'ERROR', content: 'No active task' },
    );
    const { id, client } = await recoverVerifiedHistory(history);
    executor.checkHostScheduleSession(id, undefined, true);
    await expect(executor.execute('new occurrence', { hostScheduleSessionId: id })).resolves.toMatchObject({ success: true });
    expect(client.prompts).toEqual(['hold', 'new occurrence']);
  });

  it.each(['valid', 'invalid prefix', 'invalid suffix', 'nonidle Stop', 'missing Stop'] as const)(
    'requires complete live recovery proof after an archived background preview: %s', async scenario => {
      const history = previewManagementHistory(native.sessionId);
      if (scenario === 'invalid prefix') history[4].content = history[4].content!.replace('too long.', 'too long!');
      const { id, client } = await recoverVerifiedHistory(history, 'read_file', {
        validSuffix: scenario !== 'invalid suffix',
        stop: scenario === 'nonidle Stop' ? 'nonidle' : scenario === 'missing Stop' ? 'missing' : 'idle',
      });
      expect(client.session).toBe(id);
      expect(client.tasks.size).toBe(0);
      if (scenario === 'valid') {
        expect(() => executor.checkHostScheduleSession(id)).not.toThrow();
        await expect(executor.execute('verified bound occurrence', { hostScheduleSessionId: id })).resolves.toMatchObject({ success: true });
        expect(client.prompts).toEqual(['hold', 'verified bound occurrence']);
      } else {
        expect(() => executor.checkHostScheduleSession(id)).toThrow();
        expect(client.prompts).toEqual(['hold']);
      }
    });

  it.each(['status', 'kill', 'send_input', 'unknown MCP'])(
    'recovers archived %s on the original session and admits a real bound timer', async action => {
      const history = action === 'unknown MCP' ? unknownToolHistory() : completedManagementHistory(native.sessionId, action);
      const { id, client } = await recoverVerifiedHistory(history);
      executor.checkHostScheduleSession(id);
      await expect(executor.execute('next bound occurrence', { hostScheduleSessionId: id })).resolves.toMatchObject({ success: true });
      expect(last()).toBe(client);
      expect(client.prompts).toEqual(['hold', 'next bound occurrence']);
      expect(client.tasks.size).toBe(0);
      await saveTranscript(client, id);
      await executor.destroy();
      native.loadedRows = structuredClone(client.rows); executor = make();
      await expect(executor.execute('later bound occurrence', { hostScheduleSessionId: id })).resolves.toMatchObject({ success: true });
      expect(last().session).toBe(id);
    });

  it.each(['cold timer', 'foreground', 'worker', 'mismatched name', 'ACP dispatch', 'hook contradiction', 'pending sibling', 'missing Stop'])(
    'checks native unknown-tool nonexecution and paired terminals: %s', async scenario => {
      let run: (prompt: string) => Promise<unknown>;
      let id: string;
      if (scenario === 'cold timer') {
        const saved = await savedManualChat(); id = saved.id;
        native.loadedRows = syntheticHistory();
        await fs.writeFile(transcriptPath(saved.threadHome, id), native.loadedRows.map(row => JSON.stringify(row)).join('\n'));
        await executor.prepareAgyHostSchedule(id, created.scheduleId);
        run = prompt => executor.execute(prompt, { hostScheduleSessionId: id, resolvePrompt: () => prompt, beforeHostScheduleDispatch: () => {} });
      } else {
        const { runtime } = initialRuntime({ hostScheduleChat: true, worker: scenario === 'worker', env: { HOME: home } });
        id = native.sessionId;
        run = prompt => runtime.execute(prompt, {});
      }
      const turn = run('hold'); turn.catch(() => undefined);
      await vi.waitFor(() => expect(last()?.release).toBeDefined());
      const client = last();
      const fixture = unknownToolHistory();
      const calls = fixture[0].tool_calls as Array<{ name: string; args: Record<string, unknown> }>;
      client.row('PLANNER_RESPONSE', 'Checking state'); client.rows.at(-1).tool_calls = calls;
      const shell = { stepIdx: client.cursor++, toolCall: { ...calls[0], id: 'shell' } };
      const rejectedStep = client.cursor++;
      client.hook('PreToolUse', shell); client.hook('PostToolUse', shell);
      client.row('GENERIC', fixture[1].content, 'MODEL', scenario === 'pending sibling' ? 'RUNNING' : 'DONE', shell.stepIdx);
      const error = `unknown tool: "${scenario === 'mismatched name' ? 'other_tool' : calls[1].name}"`
        + (scenario === 'cold timer' ? ' — check spelling' : '');
      if (scenario === 'hook contradiction') client.hook('PreToolUse', { stepIdx: rejectedStep, toolCall: { ...calls[1], id: 'impossible' } });
      client.row('GENERIC', 'Created At: synthetic\nError invalid tool call: ' + error, 'MODEL', 'INVALID', rejectedStep);
      client.rows.at(-1).error = error;
      client.callbacks.onToolCall?.({ sessionUpdate: 'tool_call', toolCallId: 'native-rejection', name: calls[1].name,
        rawInput: calls[1].args, status: 'failed', rawOutput: error,
        content: [{ type: 'content', content: { type: 'text', text: error } }] });
      if (scenario === 'ACP dispatch') client.callbacks.onToolCall?.({ toolCallId: 'impossible', name: calls[1].name, rawInput: calls[1].args, status: 'in_progress' });
      client.hook('PostInvocation'); client.hook('PreInvocation', { initialNumSteps: client.cursor });
      if (scenario !== 'missing Stop') client.finish();
      client.release({ stopReason: 'end_turn' });
      if (scenario === 'cold timer' || scenario === 'foreground') {
        await expect(turn).resolves.toMatchObject({ success: true });
        await expect(run('next occurrence')).resolves.toMatchObject({ success: true });
        expect(client.prompts).toEqual(['hold', 'next occurrence']);
        if (scenario === 'cold timer') executor.checkHostScheduleSession(id);
      } else {
        await turn.catch(() => undefined);
        await expect(run('next occurrence')).resolves.toMatchObject({ success: true });
      }
    });

  it('allows host timing after an ordinary completed tool in the live recovery turn', async () => {
    const { id } = await recoverVerifiedHistory(syntheticHistory(), 'browser_open');
    executor.checkHostScheduleSession(id);
    await expect(executor.execute('timer', { hostScheduleSessionId: id })).resolves.toMatchObject({ success: true });
  });

  it('accepts a completed live question in a follow-up after verified recovery and keeps the checkpoint', async () => {
    const { id, pointer, client } = await recoverVerifiedHistory();
    const asking = executor.execute('ask');
    await vi.waitFor(() => expect(executor.isWaitingInput()).toBe(true));
    expect(executor.sendInput('First')).toBe(true);
    await expect(asking).resolves.toMatchObject({ success: true });
    executor.checkHostScheduleSession(id);
    await saveTranscript(client, id);
    await executor.destroy();
    expect(JSON.parse(await fs.readFile(pointer, 'utf8')).hostScheduleCheckpoint.policy).toBe('host-timed-chat-v4');
    native.loadedRows = structuredClone(client.rows);
    executor = make();
    await expect(executor.execute('due occurrence', { hostScheduleSessionId: id })).resolves.toMatchObject({ success: true });
  });

  it.each(['original', 'different record', 'changed command', 'changed transcript'])(
    'binds a legacy cold main selection to the original managed timer receipt: %s', async scenario => {
      const { id, threadHome } = await savedManualChat();
      native.loadedRows = syntheticHistory();
      const file = transcriptPath(threadHome, id);
      await fs.writeFile(file, native.loadedRows.map(row => JSON.stringify(row)).join('\n'));
      const scheduleId = scenario === 'different record' ? 'managed-' + 'b'.repeat(48) : created.scheduleId;
      await executor.prepareAgyHostSchedule(id, scheduleId, scenario === 'changed command' ? 'another-agy' : undefined);
      if (scenario === 'changed transcript') await fs.appendFile(file, '\n');
      const options = { hostScheduleSessionId: id, resolvePrompt: () => 'new slot', beforeHostScheduleDispatch: vi.fn() };
      await expect(executor.execute('unsourced')).rejects.toThrow();
      if (scenario === 'original') {
        await expect(executor.execute('new slot', options)).resolves.toMatchObject({ success: true });
        expect(last().session).toBe(id);
        expect(last().prompts).toEqual(['new slot']);
        expect(options.beforeHostScheduleDispatch).toHaveBeenCalledOnce();
      } else {
        await expect(executor.execute('new slot', options)).rejects.toThrow();
        expect(native.clients).toHaveLength(0);
      }
    });

  it.each(['valid', 'preview', 'malformed duration', 'missing binding', 'binding expired', 'active task'])(
    'cold scheduled recovery verifies duration completion before ACP admission: %s', async scenario => {
      const { id, threadHome } = await savedManualChat();
      const history = completedManagementHistory(id, 'send_input');
      history[4].content = history[4].content!.replace('Command exited with code 0.',
        (scenario === 'preview' ? backgroundPreview : '') + 'Duration: 51s\nCommand exited with code -1.');
      const schedule = syntheticHistory().slice(8, 10);
      native.loadedRows = [...history, ...schedule].map((row, step_index) => ({ ...row, step_index }));
      const file = transcriptPath(threadHome, id);
      await fs.writeFile(file, native.loadedRows.map(row => JSON.stringify(row)).join('\n'));
      if (scenario !== 'missing binding') await executor.prepareAgyHostSchedule(id, created.scheduleId);
      // The pinned runtime must revalidate history even after binding preparation.
      if (scenario === 'malformed duration') {
        native.loadedRows[4].content = native.loadedRows[4].content!.replace('Duration: 51s', 'Duration: invalid');
        await fs.writeFile(file, native.loadedRows.map(row => JSON.stringify(row)).join('\n'));
      }
      const dispatch = vi.fn(() => { if (scenario === 'binding expired') throw new Error('Synthetic binding expired'); });
      const options = { hostScheduleSessionId: id, resolvePrompt: () => 'hold', beforeHostScheduleDispatch: dispatch };
      let startupFailure: unknown;
      const turn = executor.execute('hold', options); turn.catch(error => { startupFailure = error; });
      if (['malformed duration', 'missing binding', 'binding expired'].includes(scenario)) {
        await expect(turn).rejects.toThrow();
        expect(native.clients.flatMap(client => client.prompts)).toEqual([]);
        return;
      }
      await vi.waitFor(() => { if (startupFailure) throw startupFailure; expect(last()?.release).toBeDefined(); });
      expect((executor as any).acp.options.recoverPinnedContext).toBe(true);
      expect(last().session).toBe(id);
      expect(last().prompts).toEqual(['hold']);
      expect(last().tasks.size).toBe(0); // Archived commands do not gain live ownership.
      expect(dispatch).toHaveBeenCalled();
      if (scenario === 'active task') {
        await expect(executor.execute('overlapping occurrence', options)).rejects.toThrow();
        expect(last().prompts).toEqual(['hold']);
      }
      last().finish(); last().release({ stopReason: 'end_turn' });
      await expect(turn).resolves.toMatchObject({ success: true });
      executor.checkHostScheduleSession(id);
    });

  it.each(['manual', 'pinned', 'missing binding', 'active native schedule', 'unsafe suffix'])(
    'handles legacy rejected schedule history end-to-end without granting independent native scheduling: %s', async scenario => {
      const { id, threadHome, pointer } = await savedManualChat();
      const history = deniedScheduleHistory(true);
      const creation = syntheticHistory().slice(8, 10);
      native.loadedRows = [...history, ...creation].map((row, step_index) => ({ ...row, step_index }));
      if (scenario === 'active native schedule') Object.assign(native.loadedRows[2], { status: 'RUNNING',
        content: `Tool is running as a background task with task id: ${id}/task-2\nTask Description: Fixture\nTask logs are available at: file:///fixture` });
      if (scenario === 'unsafe suffix') native.loadedRows.push({ step_index: native.loadedRows.length,
        source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: NOTIFICATION_PREFIX
          + '[Message] timestamp=2026-01-01T00:00:00Z sender=foreign/task-2 priority=MESSAGE_PRIORITY_HIGH content=work\n</SYSTEM_MESSAGE>' });
      await fs.writeFile(transcriptPath(threadHome, id), native.loadedRows.map(row => JSON.stringify(row)).join('\n'));
      if (scenario === 'manual') {
        const work = resume('hold');
        await vi.waitFor(() => expect(last()?.release).toBeDefined());
        rejectNativeSchedule(last(), true); // New denied call in the verified manual suffix, too.
        await expect(work).resolves.toMatchObject({ success: true });
        executor.checkHostScheduleSession(id);
        await saveTranscript(last(), id);
        native.loadedRows = structuredClone(last().rows);
        await executor.destroy(); executor = make();
        expect(JSON.parse(await fs.readFile(pointer, 'utf8')).hostScheduleCheckpoint).toBeDefined();
      } else if (scenario !== 'missing binding') {
        await executor.prepareAgyHostSchedule(id, created.scheduleId);
      }
      const dispatch = vi.fn();
      const turn = executor.execute('first bound occurrence', { hostScheduleSessionId: id,
        resolvePrompt: () => 'first bound occurrence', beforeHostScheduleDispatch: dispatch });
      if (['missing binding', 'active native schedule', 'unsafe suffix'].includes(scenario)) {
        await expect(turn).rejects.toThrow(); expect(native.clients).toHaveLength(0); return;
      }
      await expect(turn).resolves.toMatchObject({ success: true });
      executor.checkHostScheduleSession(id);
      await expect(executor.execute('next bound occurrence', { hostScheduleSessionId: id })).resolves.toMatchObject({ success: true });
      expect(last().session).toBe(id);
      expect(dispatch).toHaveBeenCalled();
      expect(last().tasks.size).toBe(0);
      expect(last().prompts).toEqual(['first bound occurrence', 'next bound occurrence']);
      const operation = vi.fn();
      await expect(executor.withNativeScheduleOperation('native-create', () => true, operation, false)).rejects.toThrow('Native scheduling is unavailable');
      expect(operation).not.toHaveBeenCalled();
    });

  it('withholds a legacy cold timer without an authenticated matching record', async () => {
    const { id, threadHome } = await savedManualChat();
    native.loadedRows = syntheticHistory();
    await fs.writeFile(transcriptPath(threadHome, id), native.loadedRows.map(row => JSON.stringify(row)).join('\n'));
    await expect(executor.execute('missed occurrence', { hostScheduleSessionId: id })).rejects.toThrow();
    await expect(executor.execute('ordinary')).rejects.toThrow('cannot safely resume');
    expect(native.clients).toHaveLength(0);
  });

  /** Authenticated recovery over unverified history: ordinary chat stays live, timers stay fenced. */
  async function recoverWithRunningReceipt(withTools = false) {
    const { id, threadHome, pointer } = await savedManualChat();
    if (withTools) {
      await executor.configureManagedTools({ url: 'http://127.0.0.1:1', token: 'synthetic-existing', groups: ['scheduling'] });
    }
    const task = id + '/task-2';
    native.loadedRows!.push({ step_index: 2, type: 'GENERIC', source: 'MODEL', status: 'RUNNING',
      content: 'Tool is running as a background task with task id: ' + task + '\nTask Description: Fixture\nTask logs are available at: file:///fixture' },
    { step_index: 3, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', content: 'Saved answer' });
    await fs.writeFile(transcriptPath(threadHome, id), native.loadedRows!.map(row => JSON.stringify(row)).join('\n'));
    const work = resume('hold');
    await vi.waitFor(() => expect(last()?.release).toBeDefined());
    completion(last(), { id: task, log: 'file:///fixture' });
    last().finish(); last().release({ stopReason: 'end_turn' });
    await expect(work).resolves.toMatchObject({ success: true });
    expect(() => executor.checkHostScheduleSession(id)).toThrow();
    return { id, pointer, client: last() };
  }

  it.each(['manual recovery', 'verified checkpoint', 'accepted historical notice'].flatMap(history =>
    ['intact', 'changed prefix', 'changed command receipt'].map(mutation => ({ history, mutation }))))(
    'keeps recovered command status in its live history domain: $history, $mutation', async ({ history, mutation }) => {
      let work: Promise<unknown>;
      if (history === 'manual recovery') {
        await savedManualChat();
        work = resume('hold');
      } else {
        if (history === 'verified checkpoint') {
          const { id, client, pointer } = await recoverVerifiedHistory();
          await saveTranscript(client, id);
          native.loadedRows = structuredClone(client.rows);
          await executor.destroy();
          expect(JSON.parse(await fs.readFile(pointer, 'utf8')).hostScheduleCheckpoint.verifiedHistory).toBeDefined();
          executor = make();
        } else await recoverWithRunningReceipt();
        const priorClient = last();
        const count = history === 'verified checkpoint' ? 0 : last().prompts.length;
        work = executor.execute('hold');
        if (history === 'verified checkpoint') await vi.waitFor(() => expect(last()).not.toBe(priorClient));
        await vi.waitFor(() => expect(last().prompts).toHaveLength(count + 1));
      }
      work.catch(() => undefined);
      await vi.waitFor(() => expect(last()?.release).toBeDefined());
      const client = last();
      const runtime = executor['acp']!;
      expect(runtime['recoveredHistory']!.count).toBeGreaterThan(0);
      if (history === 'accepted historical notice') expect(runtime['acceptedMessages'].size).toBeGreaterThan(0);
      client.row('PLANNER_RESPONSE', '');
      client.rows.at(-1).tool_calls = [{ name: 'run_command', args: {} }];
      const task = yieldCommand(client);
      client.hook('PostInvocation');
      client.hook('PreInvocation', { initialNumSteps: client.cursor });
      // Status is the second slot, after a completed ordinary sibling receipt.
      const shell = { name: 'run_command', args: { CommandLine: 'echo synthetic' } };
      const status = { name: 'manage_task', args: { Action: 'status', TaskId: task.id } };
      client.row('PLANNER_RESPONSE', '');
      client.rows.at(-1).tool_calls = [shell, status];
      const first = { stepIdx: client.cursor++, toolCall: { id: 'sibling-shell', ...shell } };
      const second = { stepIdx: client.cursor++, toolCall: { id: 'owned-status', ...status } };
      expect(client.hook('PreToolUse', first).decision).toBe('allow');
      client.hook('PostToolUse', first);
      client.row('GENERIC', 'Command exited with code 0.\n\nCommand output:\nsynthetic', 'MODEL', 'DONE', first.stepIdx);
      expect(client.hook('PreToolUse', second).decision).toBe('allow');
      if (mutation === 'changed prefix') client.rows[0].content += 'changed';
      if (mutation === 'changed command receipt') client.rows.find((row: TranscriptRecord) => row.step_index === task.step)!.content += 'changed';
      client.hook('PostToolUse', second);
      statusReply(client, second, task, 'RUNNING');
      client.hook('PostInvocation');
      if (mutation === 'changed command receipt') {
        expect(runtime.blocked).toBeUndefined();
        client.finish(); client.release({ stopReason: 'end_turn' });
        await expect(work).resolves.toMatchObject({ success: true });
        await expect(executor.execute('following turn')).resolves.toMatchObject({ success: true });
        return;
      }
      if (mutation !== 'intact') {
        expect(runtime.blocked).toMatch(/recovered history changed/);
        client.finish(); client.release({ stopReason: 'end_turn' });
        await expect(work).rejects.toThrow();
        await expect(executor.execute('following turn')).rejects.toThrow();
        return;
      }
      expect(runtime.blocked).toBeUndefined();
      expect(runtime['commands']!.outstandingCount).toBe(1);
      deliverPost(client, task);
      client.hook('PreInvocation', { initialNumSteps: client.cursor });
      completion(client, task);
      client.finish(); client.release({ stopReason: 'end_turn' });
      await expect(work).resolves.toMatchObject({ success: true });
      await expect(executor.execute('following turn')).resolves.toMatchObject({ success: true });
      expect(executor.getSessionId()).toBe(client.session);
      expect(last()).toBe(client);
      expect(runtime.blocked).toBeUndefined();
    });

  it.each(['scheduling', 'delegation and scheduling', 'removed'] as const)(
    'defers a %s tool-bridge change on a timer-fenced recovered host without a controlled reload', async change => {
      const { id, pointer, client } = await recoverWithRunningReceipt(change === 'removed');
      const selected = await fs.readFile(pointer, 'utf8');
      const connection = change === 'removed' ? undefined : { url: 'http://127.0.0.1:1', token: 'synthetic-reconnect',
        groups: change === 'scheduling' ? ['scheduling' as const] : ['delegation' as const, 'scheduling' as const] };
      await executor.configureManagedTools(connection);
      expect(executor.hasDeferredManagedTools()).toBe(true);
      expect(client.closed).toBe(false);
      expect(executor['resumeCurrent']).toBe(false);
      expect(await fs.readFile(pointer, 'utf8')).toBe(selected);
      // Repeating the staged request remains deferred and never retires the host.
      await executor.configureManagedTools(connection);
      expect(executor.hasDeferredManagedTools()).toBe(true);
      await expect(executor.execute('follow-up')).resolves.toMatchObject({ success: true });
      await expect(executor.execute('second follow-up')).resolves.toMatchObject({ success: true });
      expect(native.clients).toHaveLength(1);
      expect(client.prompts).toEqual(['hold', 'follow-up', 'second follow-up']);
      expect(() => executor.checkHostScheduleSession(id)).toThrow();
      await expect(executor.execute('timer', { hostScheduleSessionId: id })).rejects.toThrow();
      expect(client.prompts).not.toContain('timer');
    });

  it('applies a deferred recovered-host bridge only after a fresh authenticated recovery', async () => {
    const { id, client } = await recoverWithRunningReceipt();
    await executor.configureManagedTools({ url: 'http://127.0.0.1:1', token: 'synthetic-reconnect', groups: ['scheduling'] });
    await fs.writeFile(transcriptPath(client.launch.env.HOME, id), client.rows.map((row: TranscriptRecord) => JSON.stringify(row)).join('\n'));
    native.loadedRows = structuredClone(client.rows);
    client.onExit();
    await Promise.resolve();
    await expect(executor.execute('automatic follow-up')).rejects.toThrow();
    await expect(executor.execute('timer', { hostScheduleSessionId: id })).rejects.toThrow();
    expect(native.clients).toHaveLength(1);
    await expect(resume('fresh human')).resolves.toMatchObject({ success: true });
    expect(native.clients).toHaveLength(2);
    expect(last().session).toBe(id);
    expect(last().prompts).toEqual(['fresh human']);
    expect(last().launch.env.REMOTE_CLI_TOOL_GROUPS).toBe('["scheduling"]');
    expect(executor.hasDeferredManagedTools()).toBe(false);
    expect(() => executor.checkHostScheduleSession(id)).toThrow();
  });

  it('keeps live settings available on a timer-fenced recovered host without enabling timers', async () => {
    const { id, client } = await recoverWithRunningReceipt();
    await executor.setEffort('low');
    expect(client.controls.at(-1)).toEqual(['thought_level', 'low']);
    await expect(executor.execute('after settings')).resolves.toMatchObject({ success: true });
    expect(native.clients).toHaveLength(1);
    expect(() => executor.checkHostScheduleSession(id)).toThrow();
  });

  it('still reconnects a reusable freshly allocated host in place', async () => {
    await executor.execute('first chat');
    const first = last();
    await executor.configureManagedTools({ url: 'http://127.0.0.1:1', token: 'synthetic-fresh', groups: ['scheduling'] });
    expect(executor.hasDeferredManagedTools()).toBe(false);
    expect(first.closed).toBe(true);
    await expect(executor.execute('after reconnect')).resolves.toMatchObject({ success: true });
    expect(native.clients).toHaveLength(2);
    expect(last().session).toBe(first.session);
    expect(last().launch.env.REMOTE_CLI_TOOL_GROUPS).toBe('["scheduling"]');
    const database = path.join(last().launch.env.HOME, '.gemini', 'antigravity-cli', 'conversations', first.session + '.db');
    await fs.mkdir(path.dirname(database), { recursive: true });
    await fs.writeFile(database, 'Synthetic conversation store');
    await fs.mkdir(path.dirname(transcriptPath(last().launch.env.HOME, first.session)), { recursive: true });
    await saveTranscript(last(), first.session);
    native.loadedRows = structuredClone(last().rows);
    last().onExit();
    await Promise.resolve();
    const source = humanConfirmation();
    expect(executor.needsAgyHumanRecovery(source.originalMessageId)).toBe(true);
    await expect(executor.resumeAgyChat('after process exit', {}, source)).resolves.toMatchObject({ success: true });
    expect(last().session).toBe(first.session);
    expect(last().prompts).toEqual(['after process exit']);
  });

  it.each(['completed', 'missing', 'wrong log', 'unmatched planner', 'malformed summary'])(
    'requires witnessed command completion on the first recovered turn: %s', async scenario => {
      const { id } = await savedManualChat();
      const turn = resume('hold');
      await vi.waitFor(() => expect(last()?.release).toBeDefined());
      const client = last(), args = { CommandLine: 'echo synthetic', ...(scenario === 'malformed summary' && { toolSummary: 42 }) };
      client.row('PLANNER_RESPONSE', '');
      client.rows.at(-1).tool_calls = [{ name: 'run_command', args: scenario === 'unmatched planner' ? { CommandLine: 'other' } : args }];
      const task = yieldCommand(client, 'run_command', args);
      client.hook('PostInvocation');
      client.hook('PreInvocation', { initialNumSteps: client.cursor });
      if (scenario !== 'missing') completion(client, scenario === 'wrong log' ? { ...task, log: task.log + '.other' } : task);
      client.finish(); client.release({ stopReason: 'end_turn' });
      await expect(turn).resolves.toMatchObject({ success: true });
      if (scenario === 'completed') {
        executor.checkHostScheduleSession(id);
        await expect(executor.execute('bound follow-up', { hostScheduleSessionId: id })).resolves.toMatchObject({ success: true });
      } else expect(() => executor.checkHostScheduleSession(id)).toThrow();
    });

  it('continues foreground chat with historical RUNNING receipts and a bundled old command wake, without admitting its timer', async () => {
    await recoverWithRunningReceipt();
    await expect(executor.execute('follow-up')).resolves.toMatchObject({ success: true });
    expect(last().prompts).toEqual(['hold', 'follow-up']);
  });

  it.each(['recovery', 'follow-up'])('retains live foreground tool error evidence during the %s turn on a timer-fenced recovered chat', async phase => {
    const { id, threadHome } = await savedManualChat();
    native.loadedRows!.push({ step_index: 2, type: 'GENERIC', source: 'MODEL', status: 'ERROR', content: 'Historical failure' });
    await fs.writeFile(transcriptPath(threadHome, id), native.loadedRows!.map(row => JSON.stringify(row)).join('\n'));
    if (phase === 'follow-up') await expect(resume('recover')).resolves.toMatchObject({ success: true });
    const turn = phase === 'recovery' ? resume('hold') : executor.execute('hold');
    await vi.waitFor(() => expect(last()?.release).toBeDefined());
    const client = last(), payload = ordinaryTool(client, 'read_file');
    expect(client.hook('PreToolUse', payload).decision).toBe('allow');
    client.hook('PostToolUse', { ...payload, error: 'synthetic failure' });
    client.row('GENERIC', 'Encountered error in step execution: synthetic failure', 'MODEL', 'ERROR', payload.stepIdx);
    client.hook('PostInvocation');
    client.hook('PreInvocation', { initialNumSteps: client.cursor });
    client.finish(); client.release({ stopReason: 'end_turn' });
    await expect(turn).resolves.toMatchObject({ success: true });
    expect(() => executor.checkHostScheduleSession(id)).toThrow();
    await expect(executor.execute('first follow-up')).resolves.toMatchObject({ success: true });
    await expect(executor.execute('second follow-up')).resolves.toMatchObject({ success: true });
    expect(client.prompts).toEqual([...(phase === 'follow-up' ? ['recover'] : []), 'hold', 'first follow-up', 'second follow-up']);
    expect(native.clients).toHaveLength(1);
    expect(executor.getSessionId()).toBe(id);
    expect(() => executor.checkHostScheduleSession(id)).toThrow();
  });

  it.each(['both pre-hooks before receipts', 'both posts before receipts', 'sibling visible at pre-hook', 'wrong slot', 'changed hook id',
    'changed planner', 'changed sibling receipt', 'changed error receipt', 'missing sibling receipt', 'missing sibling post', 'missing error post'])(
    'joins recovered parallel tool hooks to their planner slots: %s', async scenario => {
      const { id } = await savedManualChat();
      const work = resume('hold');
      work.catch(() => undefined);
      await vi.waitFor(() => expect(last()?.release).toBeDefined());
      const client = last();
      const shell = { name: 'run_command', args: { CommandLine: 'echo synthetic' } };
      const list = { name: 'mcp_remote-cli-delegation_remote_cli_schedule_list', args: {} };
      const error = JSON.stringify({ error: 'No active delegation turn' });
      client.row('PLANNER_RESPONSE', '');
      const planner = client.rows.at(-1);
      planner.tool_calls = scenario === 'wrong slot' ? [list, shell] : [shell, list];
      const first = { stepIdx: client.cursor++, toolCall: { id: 'command', ...shell } };
      const second = { stepIdx: client.cursor++, toolCall: { id: 'list', ...list } };
      expect(client.hook('PreToolUse', first).decision).toBe('allow');
      if (scenario !== 'sibling visible at pre-hook') client.hook('PreToolUse', second);
      if (scenario === 'both posts before receipts') client.hook('PostToolUse', { ...second, error });
      if (scenario !== 'missing sibling post') client.hook('PostToolUse', first);
      if (scenario !== 'missing sibling receipt') client.row('GENERIC', 'Synthetic command output', 'MODEL', 'DONE', first.stepIdx);
      if (scenario === 'sibling visible at pre-hook') client.hook('PreToolUse', second);
      if (scenario !== 'missing error post' && scenario !== 'both posts before receipts') client.hook('PostToolUse', { ...second, error,
        toolCall: { ...second.toolCall, id: scenario === 'changed hook id' ? 'other' : second.toolCall.id } });
      client.row('GENERIC', 'Encountered error in step execution: ' + error, 'MODEL', 'ERROR', second.stepIdx);
      client.hook('PostInvocation');
      if (scenario === 'changed planner') planner.content += 'changed';
      if (scenario === 'changed sibling receipt') client.rows.at(-2).content += 'changed';
      if (scenario === 'changed error receipt') client.rows.at(-1).content += 'changed';
      if (scenario === 'both posts before receipts') {
        client.row('SYSTEM_MESSAGE', NOTIFICATION_PREFIX +
          '[Message] timestamp=2026-01-01T00:00:00Z sender=fixture priority=MESSAGE_PRIORITY_HIGH content=Queued input\n</SYSTEM_MESSAGE>', 'SYSTEM');
        client.hook('PreInvocation', { initialNumSteps: client.cursor });
        const next = ordinaryTool(client, 'read_file');
        expect(client.hook('PreToolUse', next).decision).toBe('allow');
        client.hook('PostToolUse', next);
        client.row('GENERIC', 'Synthetic read', 'MODEL', 'DONE', next.stepIdx);
        client.hook('PostInvocation');
      }
      client.hook('PreInvocation', { initialNumSteps: client.cursor });
      client.finish(); client.release({ stopReason: 'end_turn' });
      if (['both pre-hooks before receipts', 'both posts before receipts', 'sibling visible at pre-hook'].includes(scenario)) {
        await expect(work).resolves.toMatchObject({ success: true });
        await expect(executor.execute('first follow-up')).resolves.toMatchObject({ success: true });
        await expect(executor.execute('second follow-up')).resolves.toMatchObject({ success: true });
        expect(client.prompts).toEqual(['hold', 'first follow-up', 'second follow-up']);
        expect(executor.getSessionId()).toBe(id);
        expect(native.clients).toHaveLength(1);
      } else {
        await work.catch(() => undefined);
        expect((executor as any).acp.blocked).toBeUndefined();
        expect(client.prompts).toEqual(['hold']);
      }
      expect(() => executor.checkHostScheduleSession(id)).toThrow();
    });

  it('keeps native receipt text differences out of authenticated human admission', async () => {
    const { id } = await savedManualChat();
    const turn = resume('hold');
    await vi.waitFor(() => expect(last()?.release).toBeDefined());
    const client = last(), payload = ordinaryTool(client, 'read_file');
    expect(client.hook('PreToolUse', payload).decision).toBe('allow');
    client.hook('PostToolUse', { ...payload, error: 'synthetic failure' });
    client.row('GENERIC', 'Encountered error in step execution: different failure', 'MODEL', 'ERROR', payload.stepIdx);
    client.hook('PostInvocation'); client.finish(); client.release({ stopReason: 'end_turn' });
    await expect(turn).resolves.toMatchObject({ success: true });
    expect((executor as any).acp.blocked).toBeUndefined();
    expect(executor.needsAgyHumanRecovery('follow-up')).toBe(false);
    await expect(executor.execute('explicit follow-up', { agyHumanMessage: true })).resolves.toMatchObject({ success: true });
    expect(client.prompts).toEqual(['hold', 'explicit follow-up']);
    expect(() => executor.checkHostScheduleSession(id)).toThrow();
  });

  it('fences changed historical evidence during the recovery prompt', async () => {
    await savedManualChat();
    const work = resume('hold');
    await vi.waitFor(() => expect(last()?.release).toBeDefined());
    last().rows[0].content = 'Replaced historical message';
    last().finish(); last().release({ stopReason: 'end_turn' });
    await expect(work).rejects.toThrow();
    expect(last().prompts).toEqual(['hold']);
  });

  it('delivers a manually accepted foreground batch with foreign input without enabling host timers', async () => {
    const { id } = await savedManualChat();
    const recovery = resume('hold');
    await vi.waitFor(() => expect(last()?.release).toBeDefined());
    last().row('SYSTEM_MESSAGE', NOTIFICATION_PREFIX +
      '[Message] timestamp=2026-01-01T00:00:00Z sender=another-agent priority=MESSAGE_PRIORITY_HIGH content=Previously queued message\n</SYSTEM_MESSAGE>', 'SYSTEM');
    last().finish(); last().release({ stopReason: 'end_turn' });
    await expect(recovery).resolves.toMatchObject({ success: true });
    expect(last().prompts).toEqual(['hold']);
    expect(() => executor.checkHostScheduleSession(id)).toThrow();
    await expect(executor.execute('continue chatting')).resolves.toMatchObject({ success: true });
    expect(() => executor.checkHostScheduleSession(id)).toThrow();
    last().row('SYSTEM_MESSAGE', NOTIFICATION_PREFIX +
      '[Message] timestamp=2026-01-01T00:01:00Z sender=another-agent priority=MESSAGE_PRIORITY_HIGH content=New message\n</SYSTEM_MESSAGE>', 'SYSTEM');
    await expect(executor.execute('check new arrival')).resolves.toMatchObject({ success: true });
  });

  it.each(['pointer', 'history', 'native-schedules', 'allocation-unconfirmed', 'checkpoint.lock'] as const)(
    'distinguishes changed identity from stale %s during gated manual load', async changed => {
      const { pointer, db } = await savedManualChat();
      let release!: () => void;
      native.initializeWait = new Promise(resolve => { release = resolve; });
      const recovery = resume('fresh human message');
      await vi.waitFor(() => expect(native.clients).toHaveLength(1));
      if (changed === 'history') await fs.appendFile(db, 'changed');
      else if (changed === 'pointer') {
        const copy = pointer + '.replacement';
        await fs.copyFile(pointer, copy); await fs.rename(copy, pointer);
      } else await fs.writeFile(pointer + '.' + changed, '{}');
      release();
      if (!['pointer', 'history'].includes(changed)) {
        await expect(recovery).resolves.toMatchObject({ success: true });
        expect(last().prompts).toEqual(['fresh human message']);
        return;
      }
      await expect(recovery).rejects.toThrow();
      expect(last().prompts).toEqual([]);
      expect(native.bind).not.toHaveBeenCalled();
      expect(last().closed).toBe(true);
      await expect(executor.execute('automatic retry')).rejects.toThrow();
    });

  it.each(['worker', 'worker-policy', 'checkpoint', 'missing generation', 'stale generation', 'legacy'] as const)(
    'keeps manual recovery outside the %s path', async kind => {
      const { pointer } = await savedManualChat();
      const selected = JSON.parse(await fs.readFile(pointer, 'utf8'));
      if (kind === 'worker-policy') await fs.writeFile(pointer + '.worker-policy', '{}');
      if (kind === 'checkpoint') selected.hostScheduleCheckpoint = {};
      if (kind === 'missing generation') delete selected.hostGeneration;
      if (kind === 'stale generation') selected.manualResumeConsumedGeneration = 'previous';
      if (kind === 'legacy') selected.transport = 'stream-json';
      await fs.writeFile(pointer, JSON.stringify(selected));
      executor = kind === 'worker' ? new AgyExecutor(new DirectoryGuard([cwd]), {
        initialWorkingDirectory: cwd, threadId: 'synthetic-thread', delegationWorker: true,
      }) : make();
      await expect(resume('fresh text')).rejects.toThrow();
      expect(native.clients).toHaveLength(0);
      expect(JSON.parse(await fs.readFile(pointer, 'utf8'))).toEqual(selected);
    });

  it('rechecks the claimed pointer before dispatch and never sends an automatic follow-up prompt', async () => {
    const { pointer } = await savedManualChat();
    let release!: () => void;
    native.settingWait = new Promise(resolve => { release = resolve; });
    const recovery = resume('fresh text');
    await vi.waitFor(() => expect(last()?.controls.length).toBeGreaterThan(0));
    const replacement = pointer + '.copy';
    await fs.copyFile(pointer, replacement); await fs.rename(replacement, pointer);
    release();
    await expect(recovery).rejects.toThrow('changed before dispatch');
    expect(last().prompts).toEqual([]);
    const onToolUse = vi.fn();
    const source = { ...humanConfirmation(), routeKey: 'registration-thread' };
    const question = executor.resumeAgyChat('ask', { onToolUse }, source);
    await vi.waitFor(() => expect(executor.requiresAuthenticatedInput()).toBe(true));
    expect(executor.sendInput('unsourced')).toBe(false);
    expect(executor.sendInput('stale', { ...source, originalMessageId: randomUUID(), createdAt: Date.now() - 300001 })).toBe(false);
    expect(executor.sendInput('wrong registration', { ...humanConfirmation(), routeKey: 'replacement' })).toBe(false);
    expect(executor.sendInput('duplicate', source)).toBe(false);
    expect(onToolUse).toHaveBeenCalled();
    expect(last().prompts).toEqual(['ask']);
    expect(executor.sendInput('First', { ...humanConfirmation(), routeKey: source.routeKey })).toBe(true);
    await expect(question).resolves.toMatchObject({ success: true });
    expect(last().prompts).toEqual(['ask', 'First']);
  });

  it('rechecks a consumed answer at dispatch if its route is revoked in the same tick', async () => {
    await savedManualChat();
    const source = { ...humanConfirmation(), routeKey: 'original-registration' };
    const question = executor.resumeAgyChat('ask', {}, source);
    await vi.waitFor(() => expect(executor.requiresAuthenticatedInput()).toBe(true));
    let current = true;
    const answer = { ...humanConfirmation(), routeKey: source.routeKey, current: () => current };
    expect(executor.sendInput('revoked answer', answer)).toBe(true);
    current = false;
    await expect(question).rejects.toThrow();
    expect(last().prompts).toEqual(['ask']);
    expect(() => executor.needsAgyHumanRecovery(answer.originalMessageId)).toThrow('already resumed');
  });

  it('keeps manual admission single-use after a missing hook and rejects automated prompt substitution', async () => {
    const { id } = await savedManualChat();
    const resolvePrompt = vi.fn(() => 'scheduled text');
    for (const options of [{ resolvePrompt }, { hostScheduleSessionId: id }]) {
      await expect(resume('text', options)).rejects.toThrow('human text');
    }
    expect(resolvePrompt).not.toHaveBeenCalled();
    expect(native.clients).toHaveLength(0);
    await expect(resume('missing terminal')).resolves.toMatchObject({ success: true });
    expect(last().closed).toBe(false);
    expect((executor as any).acp.blocked).toBeUndefined();
    expect(executor.needsAgyHumanRecovery('next')).toBe(false);
    await expect(executor.execute('new explicit message', { agyHumanMessage: true })).resolves.toMatchObject({ success: true });
    expect(native.clients.map(client => client.prompts)).toEqual([['missing terminal', 'new explicit message']]);
    expect(() => executor.checkHostScheduleSession(id)).toThrow();
  });

  it('retains a failed human confirmation across executor restart and replacement of the saved pointer', async () => {
    const { pointer } = await savedManualChat();
    const original = await fs.readFile(pointer);
    const source = humanConfirmation();
    await expect(executor.resumeAgyChat('missing terminal', {}, source)).resolves.toMatchObject({ success: true });
    await executor.destroy();
    await fs.writeFile(pointer, original);
    executor = make();
    await expect(executor.resumeAgyChat('duplicate', {}, source)).rejects.toThrow();
    expect(native.clients.map(client => client.prompts)).toEqual([['missing terminal']]);
    const ledger = await fs.readFile(path.join(home, '.remote-cli', 'agy-confirmations.json'), 'utf8');
    expect(ledger).not.toContain(source.originalMessageId);
    expect(ledger).not.toContain('missing terminal');
    await expect(resume('new human input')).resolves.toMatchObject({ success: true });
  });

  it.each(['before load', 'before prompt'])('revokes manual confirmation after connection replacement %s', async stage => {
    await savedManualChat();
    const source = humanConfirmation();
    let current = true;
    source.current = () => current;
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    if (stage === 'before load') native.initializeWait = wait;
    else native.settingWait = wait;
    const work = executor.resumeAgyChat('confirmed', {}, source);
    await vi.waitFor(() => expect(stage === 'before load' ? native.clients.length : last()?.controls.length).toBeGreaterThan(0));
    current = false;
    release();
    await expect(work).rejects.toThrow();
    expect(last().prompts).toEqual([]);
    current = true;
    executor = make();
    await expect(executor.resumeAgyChat('duplicate', {}, source)).rejects.toThrow();
    expect(native.clients).toHaveLength(1);
  });
  it('runs a host-timed turn after exact close and reconstruction in the original main conversation', async () => {
    const { id } = await captureTimedSession();
    expect(() => make().checkHostScheduleSession(id)).toThrow();
    native.exitConfirmed = false;
    await expect(executor.destroy()).rejects.toMatchObject({
      message: expect.stringContaining('AGY host retirement is unconfirmed'),
      cause: expect.objectContaining({ message: expect.stringContaining('group unconfirmed') }),
    });
    expect(() => make().checkHostScheduleSession(id)).toThrow();
    native.exitConfirmed = true; await executor.destroy();
    executor = make();
    executor.checkHostScheduleSession(id);
    await expect(executor.execute('scheduled foreground', { hostScheduleSessionId: id })).resolves.toMatchObject({ success: true });
    expect(last().token).toBeUndefined(); expect(last().session).toBe(id);
    expect(last().prompts).toEqual(['scheduled foreground']); expect(last().tasks.size).toBe(0);
    expect(() => make().checkHostScheduleSession(id)).toThrow();
    await executor.destroy(); make().checkHostScheduleSession(id);
  });
  it.each(['conversations', 'brain'])('withholds host timing for a preexisting identity in %s', async directory => {
    const store = path.join(home, '.remote-cli', 'agy-homes', 'synthetic-thread', '.gemini', 'antigravity-cli', directory);
    await fs.mkdir(store, { recursive: true });
    if (directory === 'brain') await fs.mkdir(path.join(store, native.sessionId));
    else await fs.writeFile(path.join(store, native.sessionId + '.db'), 'Preexisting history');
    await executor.configureManagedTools({ url: 'http://127.0.0.1:1', token: 'synthetic', groups: ['scheduling'] });
    await executor.execute('ordinary');
    expect(() => executor.checkHostScheduleSession(native.sessionId)).toThrow();
    await executor.destroy(); expect(() => make().checkHostScheduleSession(native.sessionId)).toThrow();
  });
  it.each(['changed-history', 'failed-load', 'native-owner', 'missing-terminal'] as const)(
    'checks bound timer identity independently of stale recovery markers (%s)', async fault => {
      const { id, db } = await captureTimedSession();
      if (fault === 'missing-terminal') await expect(executor.execute('missing terminal')).resolves.toMatchObject({ success: true });
      await executor.destroy(); executor = make();
      if (fault === 'changed-history') await fs.appendFile(db, 'Changed native history');
      if (fault === 'failed-load') native.settingFailure = true;
      if (fault === 'native-owner') {
        await fs.writeFile(path.join(home, '.remote-cli', 'agy-sessions', 'synthetic-thread.json.native-schedules'), '{}');
      }
      if (fault === 'native-owner') {
        await expect(executor.execute('current occurrence', { hostScheduleSessionId: id })).resolves.toMatchObject({ success: true });
        return;
      }
      await expect(executor.execute('must not run', { hostScheduleSessionId: id })).rejects.toThrow();
      expect(last().prompts).not.toContain('must not run');
      expect(() => executor.checkHostScheduleSession(id)).toThrow();
    });
  it.each([false, true])('keeps questions open and forwards free-form replies on the same ACP host (worker=%s)', async worker => {
    const { runtime } = initialRuntime({ worker });
    const onStream = vi.fn();
    const execution = runtime.execute('ask', { onStream });
    await vi.waitFor(() => expect(runtime.isWaitingInput()).toBe(true));
    expect(runtime.busy).toBe(true);
    await expect(runtime.withOperation('waiting', () => true, async () => {}, true)).rejects.toThrow('waiting for the answer');
    expect(onStream.mock.calls.flat().join('')).toContain('Choose a fixture option.');
    expect(runtime.sendInput('   ')).toBe(false);
    expect(runtime.sendInput('ask again')).toBe(true);
    await vi.waitFor(() => expect(runtime.isWaitingInput()).toBe(true));
    expect(runtime.sendInput('First, with extra details.')).toBe(true);
    await expect(execution).resolves.toMatchObject({ success: true, output: 'Synthetic result' });
    expect(native.clients).toHaveLength(1);
    expect(last().prompts).toEqual(['ask', 'ask again', 'First, with extra details.']);
    expect(runtime.sessionId).toBe(native.sessionId);
    expect(runtime.isWaitingInput()).toBe(false);
    expect(runtime.busy).toBe(false);
  });

  it('clears the wait on abort and does not send an answer after cancellation', async () => {
    const { runtime } = initialRuntime();
    const execution = runtime.execute('ask', {});
    await vi.waitFor(() => expect(runtime.isWaitingInput()).toBe(true));
    await expect(runtime.abort()).resolves.toBe(true);
    await expect(execution).resolves.toMatchObject({ success: false });
    expect(last().cancelled).toBe(true);
    expect(runtime.sendInput('Late response')).toBe(false);
    expect(last().prompts).toEqual(['ask']);
    expect(runtime.busy).toBe(false);
    expect(runtime.blocked).toBeTruthy();
  });

  it('keeps an unexplained missing Stop fenced without leaving the queue busy', async () => {
    const { runtime } = initialRuntime();
    await expect(runtime.execute('missing terminal', {})).rejects.toThrow('foreground output is unconfirmed');
    expect(runtime.isWaitingInput()).toBe(false);
    expect(runtime.busy).toBe(false);
    await expect(runtime.execute('next', {})).rejects.toThrow('terminal is missing');
    expect(last().prompts).toEqual(['missing terminal']);
  });

  it('leaves native defaults unchanged when no settings are requested', async () => {
    const { runtime } = initialRuntime({ model: undefined, effort: undefined });
    await runtime.start(); expect(last().controls).toEqual([]); expect(last().prompts).toEqual([]);
  });
  it('does not admit a host when hook verification failed before allocation completed', async () => {
    let release!: () => void; native.settingWait = new Promise(resolve => { release = resolve; });
    const { runtime } = initialRuntime(); const starting = runtime.start();
    const refused = expect(starting).rejects.toThrow('stage=host-admission');
    await vi.waitFor(() => expect(last()?.controls).toHaveLength(1)); native.fault(); release();
    await refused; expect(last().prompts).toEqual([]); expect(native.bind).not.toHaveBeenCalled();
  });
  it('holds prompts and host admission until settings finish, after durable selection', async () => {
    let release!: () => void; native.settingWait = new Promise(resolve => { release = resolve; });
    const { runtime, pointer } = initialRuntime(); const starting = runtime.start();
    await vi.waitFor(() => expect(last()?.controls).toHaveLength(1));
    expect(JSON.parse(await fs.readFile(pointer, 'utf8'))).toMatchObject({ transport: 'acp', retired: false });
    expect(last().token).toBeUndefined(); expect(native.bind).not.toHaveBeenCalled(); expect(last().prompts).toEqual([]);
    release(); await starting; expect(last().token).toBeDefined(); expect(native.bind).toHaveBeenCalledOnce();
    await runtime.execute('hello', {}); expect(last().prompts).toEqual(['hello']);
  });
  it('keeps failed settings unretired and guides the next chat through explicit archival reset', async () => {
    native.settingFailure = true;
    await expect(executor.execute('do not send')).rejects.toThrow('stage=session-settings');
    const client = last(), pointer = path.join(home, '.remote-cli', 'agy-sessions', 'synthetic-thread.json');
    expect(JSON.parse(await fs.readFile(pointer, 'utf8'))).toMatchObject({ transport: 'acp', retired: false });
    expect(client.closed).toBe(true); expect(client.prompts).toEqual([]); expect(client.token).toBeUndefined();
    await expect(executor.execute('still refused')).rejects.toThrow('explicit /clear');
    expect(native.clients).toHaveLength(1);
    await executor.destroy(); executor = make();
    await expect(executor.execute('refused after restart')).rejects.toThrow('explicit /clear');
    await executor.resetContext(); expect(await fs.readdir(pointer + '.detached-acp')).toHaveLength(1);
    native.settingFailure = false; native.sessionId = 'fresh-synthetic-session';
    await executor.execute('fresh chat'); expect(last().session).toBe('fresh-synthetic-session');
    expect(last().prompts).toEqual(['fresh chat']);
  });
  it.each(['startup', 'live'] as const)('preserves a native model rejection through %s settings without exposing its payload', async phase => {
    if (phase === 'live') await executor.execute('original objective');
    const secret = 'synthetic-private-diagnostic';
    native.settingError = Object.assign(new Error(`ACP error -32602: Unknown model ID: ${secret}`), {
      code: -32602, rpcMessage: `Unknown model ID: ${secret}`, data: { details: secret },
    });
    const operation = phase === 'startup' ? executor.execute('must not be sent') : executor.setModel('synthetic-next');
    const error = await operation.catch(error => error);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain('model');
    expect(error.message).toContain('-32602');
    expect(error.message).toMatch(/unknown|unavailable/);
    expect(error.message).not.toContain(secret);
    expect(error.message).not.toContain('Verify AGY');
    expect(error.cause).toBeUndefined();
    expect(last().prompts).toEqual(phase === 'startup' ? [] : ['original objective']);
    expect(native.clients).toHaveLength(1);
  });
  it('retains an unconfirmed cleanup runtime until its exact group can be joined', async () => {
    native.settingFailure = true; native.exitConfirmed = false;
    await expect(executor.execute('do not send')).rejects.toThrow('stage=cleanup');
    expect(native.restore).not.toHaveBeenCalled();
    native.exitConfirmed = true; await executor.destroy();
    expect(native.restore).toHaveBeenCalledOnce();
    const pointer = path.join(home, '.remote-cli', 'agy-sessions', 'synthetic-thread.json');
    expect(JSON.parse(await fs.readFile(pointer, 'utf8')).retired).toBe(false);
  });
  it('does not fall back after allocation when saving the initial pointer fails', async () => {
    const { runtime, ownedSessionClosed } = initialRuntime({ saveSession: () => { throw new Error('Synthetic private filesystem material'); } });
    await expect(runtime.start()).rejects.toThrow('stage=session-save'); expect(last().prompts).toEqual([]);
    expect(last().controls).toEqual([]); expect(ownedSessionClosed).not.toHaveBeenCalled();
  });
  it.each(['', '../outside', 'x'.repeat(129), 123])('never falls back after malformed allocation %#', async id => {
    native.sessionId = id as string; const { runtime, saveSession } = initialRuntime();
    await expect(runtime.start()).rejects.toThrow('stage=session-create');
    expect(saveSession).not.toHaveBeenCalled(); expect(last().prompts).toEqual([]); expect(native.bind).not.toHaveBeenCalled();
  });
  it('joins shutdown during initial settings without prompting or granting successor permission', async () => {
    let release!: () => void; native.settingWait = new Promise(resolve => { release = resolve; });
    const { runtime, ownedSessionClosed } = initialRuntime();
    const pending = runtime.start(); const rejected = expect(pending).rejects.toThrow('stage=session-settings');
    await vi.waitFor(() => expect(last()?.controls).toHaveLength(1));
    const closing = runtime.close(); release(); await rejected; await closing;
    expect(last().controls).toHaveLength(1); expect(last().prompts).toEqual([]); expect(ownedSessionClosed).not.toHaveBeenCalled();
  });
  it.each([false, true])('refuses saved no-journal ACP chat but explicit clear preserves old history and erasure fences (retired=%s)', async retired => {
    await executor.execute('hello'); await executor.destroy();
    const pointer = path.join(home, '.remote-cli', 'agy-sessions', 'synthetic-thread.json');
    const original = { id: 'synthetic-old-session', transport: 'acp', retired };
    await fs.writeFile(pointer, JSON.stringify(original));
    if (retired) await fs.writeFile(pointer + '.checkpoint', 'Legacy diagnostic evidence');
    const history = path.join(home, '.remote-cli', 'agy-homes', 'synthetic-thread', 'history.fixture');
    await fs.writeFile(history, 'Original native history');
    executor = make(); const count = native.clients.length;
    await expect(executor.execute('unsafe resume')).rejects.toThrow('cannot safely resume');
    await expect(executor.compactWhenFull()).rejects.toThrow('Send a normal message in this AGY thread to resume the saved conversation before running /compact.');
    await expect(executor.deleteThreadData('synthetic-thread')).rejects.toThrow('unconfirmed');
    expect(native.clients).toHaveLength(count);
    await executor.resetContext(); expect(executor.getSessionId()).toBeNull();
    expect(await fs.readFile(history, 'utf8')).toBe('Original native history');
    const archive = pointer + '.detached-acp';
    const files = await fs.readdir(archive); expect(files).toHaveLength(1);
    expect(JSON.parse(await fs.readFile(path.join(archive, files[0]), 'utf8'))).toEqual({ session: original, retirement: 'unconfirmed', ...(retired ? { legacyCheckpoint: 'Legacy diagnostic evidence' } : {}) });
    await executor.destroy(); executor = make();
    await executor.execute('fresh chat'); expect(native.clients).toHaveLength(count + 1);
    expect(executor.getSessionId()).not.toBe(original.id);
    await expect(executor.deleteThreadData('synthetic-thread')).rejects.toThrow('Detached');
    expect(await fs.readFile(history, 'utf8')).toBe('Original native history');
  });

  it('leaves the selected ACP pointer intact if explicit-detach evidence cannot be saved', async () => {
    await executor.execute('hello'); await executor.destroy(); executor = make();
    const pointer = path.join(home, '.remote-cli', 'agy-sessions', 'synthetic-thread.json');
    const original = await fs.readFile(pointer, 'utf8');
    await fs.writeFile(pointer + '.detached-acp', 'Synthetic storage obstruction');
    await expect(executor.resetContext()).rejects.toThrow();
    expect(await fs.readFile(pointer, 'utf8')).toBe(original);
    await expect(executor.execute('unsafe resume')).rejects.toThrow('cannot safely resume');
    expect(native.clients).toHaveLength(1);
  });

  it.each(['.checkpoint.lock', '.native-schedules'])('archives stale %s on explicit ACP clear', async suffix => {
    await executor.execute('hello'); await executor.destroy(); executor = make();
    const pointer = path.join(home, '.remote-cli', 'agy-sessions', 'synthetic-thread.json');
    await fs.writeFile(pointer + suffix, 'Synthetic unresolved evidence');
    await expect(executor.resetContext()).resolves.toBeUndefined();
    expect(executor.getSessionId()).toBeNull();
    const [batch] = await fs.readdir(pointer + '.recovery-records');
    expect(await fs.readFile(path.join(pointer + '.recovery-records', batch, path.basename(pointer + suffix)), 'utf8')).toBe('Synthetic unresolved evidence');
    expect(native.clients).toHaveLength(1);
  });

  it('keeps factory/chat/schedule on the same original host, retaining settings and private HOME', async () => {
    const stream = vi.fn(), display = vi.fn();
    expect(native.clients).toHaveLength(0);
    await executor.withNativeScheduleOperation('legacy-host', () => true, async () => {}, false);
    await executor.execute('hello', { onStream: stream, onDisplayText: display, resolvePrompt: id => `hello ${id}` });
    const client = last(); expect(client.prompts[0]).toBe('hello synthetic-session');
    expect(client.args).toContain('acp'); expect(client.args).not.toContain('--model'); expect(client.args).not.toContain('--effort');
    expect(client.controls).toEqual([['model', 'synthetic-model'], ['thought_level', 'high']]);
    expect(client.launch.env.HOME).toBe(path.join(home, '.remote-cli', 'agy-homes', 'synthetic-thread'));
    expect(client.launch.env.USERPROFILE).toBe(client.launch.env.HOME);
    expect(stream).toHaveBeenCalledWith('Synthetic streamed text'); expect(display).toHaveBeenCalled();
    const events: any[] = [];
    const handle = await legacyJob(e => events.push(e));
    expect(native.clients).toHaveLength(1); expect(handle.nativeId).toMatch(/^synthetic-session\/task-/);
    const retained = JSON.parse(await fs.readFile(path.join(home, '.remote-cli', 'agy-sessions', 'synthetic-thread.json.native-schedules'), 'utf8'));
    expect(retained).toMatchObject({ sessionId: executor.getSessionId(), retired: false });
    client.hook('PreInvocation', { initialNumSteps: client.cursor });
    client.row('SYSTEM_MESSAGE', `${NOTIFICATION_PREFIX}[Message] timestamp=2030-01-01T00:00:00Z sender=${handle.nativeId} priority=MESSAGE_PRIORITY_HIGH content=Equal work (iteration 1)\n</SYSTEM_MESSAGE>`, 'SYSTEM');
    client.finish('Idle native result');
    expect(events.at(-1)).toMatchObject({ type: 'completed', output: 'Idle native result' });
    stream.mockClear(); await executor.execute('later foreground', { onStream: stream });
    expect(stream).toHaveBeenCalledTimes(1); expect(stream).toHaveBeenCalledWith('Synthetic result'); // No buffered ACP replay.
    await handle.cancel(); expect(await handle.list()).toBe(false);
    expect(handle.retirementConfirmed).toBe(false);
  });
  it('retains cancelled ownership when an ordinary tool leaves unknown background work', async () => {
    const events: any[] = [];
    await legacyJob(e => events.push(e));
    last().hook('PreToolUse', { stepIdx: 200, toolCall: { id: 'ordinary', name: 'run_command', args: {} } });
    const foreground = executor.execute('hold'); await vi.waitFor(() => expect(last().release).toBeTypeOf('function'));
    expect(await executor.abort()).toBe(true); expect((await foreground).success).toBe(false);
    expect(executor.hasPendingCancellation()).toBe(true); expect(last().closed).toBe(false);
    expect(executor.abortStatusMessage()).toContain('may still queue');
    expect(events.at(-1)).toMatchObject({ type: 'stopped', exitConfirmed: false });
    await expect(executor.execute('unsafe nudge')).rejects.toThrow();
    await expect(executor.setModel('other')).rejects.toThrow('notifications');
    await expect(executor.setEffort('low')).rejects.toThrow('notifications');
    await expect(executor.clearModel()).rejects.toThrow('notifications');
    await expect(executor.resetContext()).rejects.toThrow('notifications');
    await expect(executor.compactWhenFull()).rejects.toThrow('notifications');
    await expect(executor.configureManagedTools({ url: 'http://127.0.0.1:1', token: 'synthetic' })).rejects.toThrow('notifications');
    await expect(executor.deleteThreadData('synthetic-thread')).rejects.toThrow('notifications');
    await executor.destroy();
    expect(events.at(-1)).toMatchObject({ type: 'stopped', exitConfirmed: true });
    executor = make();
    await expect(executor.execute('resume')).rejects.toThrow('unconfirmed');
    expect(native.clients).toHaveLength(1);
  });
  it('authorizes exact in-turn cancellation receipts and projects their tool cards on the original turn', async () => {
    const handle = await legacyJob();
    const onToolUse = vi.fn(), onToolResult = vi.fn();
    const pending = executor.execute('hold', { onToolUse, onToolResult });
    await vi.waitFor(() => expect(last().release).toBeTypeOf('function'));
    expect(await last().callbacks.onPermissionRequest('Synthetic tool', [
      { kind: 'reject_once', optionId: 'no' }, { kind: 'allow_once', optionId: 'yes' },
    ])).toBe(1);
    const cancelling = executor.withNativeScheduleOperation('cancel', () => true, () => handle.cancel(), true);
    for (const args of [{ Action: 'list' }, { Action: 'kill', TaskId: handle.nativeId }, { Action: 'list' }]) {
      const action = { tool: 'manage_task', input: args };
      await vi.waitFor(() => expect(executor.nativeScheduleAction('cancel')).toEqual(action));
      expect(executor.nativeScheduleAction('wrong')).toBeUndefined();
      expect(executor.hasPendingScheduleMutation()).toBe(true);
      last().tool(action);
    }
    await cancelling;
    expect(executor.hasPendingScheduleMutation()).toBe(false);
    expect(onToolUse).toHaveBeenCalledTimes(3);
    expect(onToolResult).toHaveBeenCalledWith(expect.objectContaining({ is_error: false }));
    expect(last().prompts).toEqual(['hold']);
    last().finish(); last().release({ stopReason: 'end_turn' }); await pending;
  });
  it('never reconstructs scheduled ACP work or produces an exit checkpoint', async () => {
    const handle = await legacyJob();
    const original = executor.getSessionId(), old = last(), prompts = [...old.prompts];
    await executor.destroy();
    expect(old.prompts).toEqual(prompts);
    await expect(fs.stat(path.join(home, '.remote-cli', 'agy-sessions', 'synthetic-thread.json.checkpoint'))).rejects.toMatchObject({ code: 'ENOENT' });
    executor = make();
    await expect(executor.execute('must not replay')).rejects.toThrow('cannot safely resume');
    expect(executor.getSessionId()).toBe(original); expect(native.clients).toHaveLength(1);
  });
  it('keeps cancelled original ACP history without claiming automatic resume safety', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2030-01-01T00:00:05Z'));
    const handle = await legacyJob(); await handle.cancel();
    const original = executor.getSessionId(); await executor.destroy(); executor = make();
    await expect(executor.execute('must not assume native hook safety')).rejects.toThrow('cannot safely resume');
    expect(executor.getSessionId()).toBe(original); expect(native.clients).toHaveLength(1);
  });
  it('preserves ordinary chat abort compatibility when no schedules have ever been created', async () => {
    const foreground = executor.execute('hold'); await vi.waitFor(() => expect(last()?.release).toBeTypeOf('function'));
    const session = executor.getSessionId();
    expect(await executor.abort()).toBe(true); await foreground;
    expect(last().closed).toBe(false); expect(executor.getSessionId()).toBe(session);
    expect(executor.hasPendingCancellation()).toBe(false);
    expect(native.restore).not.toHaveBeenCalled();
    await expect(executor.execute('continue original', { agyHumanMessage: true })).resolves.toMatchObject({ success: true });
    expect(native.clients).toHaveLength(1);
  });
  it.each([
    ['setModel', 'model', 'other'],
    ['setEffort', 'thought_level', 'medium'],
    ['clearModel', 'model', 'synthetic-default'],
    ['resetEffort', 'thought_level', 'low'],
    ['setMode', 'mode', 'plan'],
  ])('preserves an eligible host timer after confirmed %s', async (operation, option, value) => {
    const { id } = await captureTimedSession();
    const client = last();
    const before = client.controls.length;
    if (operation === 'setModel') await executor.setModel(value);
    if (operation === 'setEffort') await executor.setEffort(value);
    if (operation === 'clearModel') await executor.clearModel();
    if (operation === 'resetEffort') await executor.setEffort('auto');
    if (operation === 'setMode') await executor.setMode(value);
    expect(client.controls.slice(before)).toEqual([[option, value]]);
    expect(client.token).toBeUndefined();
    executor.checkHostScheduleSession(id);
    await expect(executor.execute('new slot', { hostScheduleSessionId: id })).resolves.toMatchObject({ success: true });
    expect(last()).toBe(client);
    expect(executor.getSessionId()).toBe(id);
    expect(client.prompts).toEqual(['hold', 'new slot']);
  });
  it('blocks host timers during a control and keeps unconfirmed settings blocked after a later success', async () => {
    const { id } = await captureTimedSession();
    let release!: () => void;
    native.settingWait = new Promise(resolve => { release = resolve; });
    native.settingFailure = true;
    const control = executor.setModel('unconfirmed');
    try {
      await vi.waitFor(() => expect(last().controls.at(-1)).toEqual(['model', 'unconfirmed']));
      expect(() => executor.checkHostScheduleSession(id)).toThrow();
    } finally { release(); }
    await expect(control).rejects.toThrow();
    native.settingFailure = false;
    await executor.setModel('confirmed');
    expect(() => executor.checkHostScheduleSession(id)).toThrow();
    expect(last().prompts).toEqual(['hold']);
  });
  it('refreshes inactivity only for tools in the active session, without extending the absolute deadline', async () => {
    const { runtime } = initialRuntime({ hostScheduleChat: true });
    await runtime.start();
    vi.useFakeTimers();
    try {
      for (const timeout of [0, 130]) {
        const client = last();
        client.cancelled = false;
        const turn = runtime.execute('hold', { inactivityTimeout: 100, timeout });
        await vi.advanceTimersByTimeAsync(75);
        client.callbacks.onToolActivity(client.session);
        await vi.advanceTimersByTimeAsync(40);
        expect(client.cancelled).toBe(false);
        client.callbacks.onToolActivity('foreign-session');
        await vi.advanceTimersByTimeAsync(timeout ? 15 : 60);
        expect(client.cancelled).toBe(true);
        await expect(turn).resolves.toMatchObject({ success: false });
      }
    } finally { vi.useRealTimers(); }
  });

  it.each(['timeout', 'inactivityTimeout'] as const)('bounds %s and continues ordinary ACP chat without losing the pointer', async field => {
    const pending = executor.execute('hold', { [field]: 15 });
    const result = await pending;
    expect(result.success).toBe(false); expect(last().cancelled).toBe(true); expect(last().closed).toBe(false);
    expect(executor.getSessionId()).toBe('synthetic-session'); expect(executor.hasPendingCancellation()).toBe(false);
  });
  it('joins startup before shutdown and never admits a session after concurrent destroy', async () => {
    let release!: () => void;
    native.initializeWait = new Promise(resolve => { release = resolve; });
    const executing = executor.execute('must not dispatch');
    const rejected = expect(executing).rejects.toThrow('stage=initialize');
    await vi.waitFor(() => expect(native.clients).toHaveLength(1));
    const closing = executor.destroy(); release(); await closing; await rejected;
    expect(last().closed).toBe(true); expect(last().prompts).toEqual([]);
    expect(executor.getSessionId()).toBeNull(); expect(native.restore).toHaveBeenCalledOnce();
  });
  it.each(['delete', 'reset', 'directory'] as const)('joins the owned host before %s after cancellation before the first wake', async operation => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2030-01-01T00:00:05Z'));
    const handle = await legacyJob();
    await handle.cancel();
    expect(handle.nativeDefinitionAbsent).toBe(true); expect(handle.retirementConfirmed).toBe(true);
    const pointer = path.join(home, '.remote-cli', 'agy-sessions', 'synthetic-thread.json');
    const privateHome = path.join(home, '.remote-cli', 'agy-homes', 'synthetic-thread');
    const nextDirectory = path.join(cwd, 'next'); await fs.mkdir(nextDirectory);
    let entered!: () => void, release!: () => void;
    const joining = new Promise<void>(resolve => { entered = resolve; });
    const exit = new Promise<void>(resolve => { release = resolve; });
    last().waitForManagedProcessGroupExit = async () => { entered(); await exit; };
    const run = operation === 'delete' ? executor.deleteThreadData('synthetic-thread')
      : operation === 'reset' ? executor.resetContext() : executor.setWorkingDirectory(nextDirectory);
    try {
      await joining;
      expect(JSON.parse(await fs.readFile(pointer, 'utf8')).id).toBe('synthetic-session');
      expect(JSON.parse(await fs.readFile(pointer + '.native-schedules', 'utf8')).retired).toBe(false);
      expect((await fs.stat(privateHome)).isDirectory()).toBe(true);
      expect(executor.getCurrentWorkingDirectory()).toBe(cwd);
    } finally { release(); await run; }
    expect(native.restore).toHaveBeenCalledOnce();
    expect(executor.getSessionId()).toBeNull();
    await expect(fs.stat(pointer)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.stat(pointer + '.native-schedules')).rejects.toMatchObject({ code: 'ENOENT' });
    if (operation === 'directory') expect(executor.getCurrentWorkingDirectory()).toBe(nextDirectory);
    if (operation === 'delete') {
      await expect(fs.stat(privateHome)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(executor.deleteThreadData('synthetic-thread')).resolves.toBeUndefined();
    }
  });

  it.each(['delete', 'reset'] as const)('retains checkpoint evidence during owned retirement for %s', async operation => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2030-01-01T00:00:05Z'));
    const handle = await legacyJob(); await handle.cancel();
    const pointer = path.join(home, '.remote-cli', 'agy-sessions', 'synthetic-thread.json');
    last().waitForManagedProcessGroupExit = async () => { await fs.mkdir(pointer + '.checkpoint.lock'); };
    try {
      if (operation === 'reset') {
        await expect(executor.resetContext()).resolves.toBeUndefined();
        expect(executor.getSessionId()).toBeNull();
        expect(await fs.readdir(pointer + '.recovery-records')).toHaveLength(1);
        return;
      }
      await expect(executor.deleteThreadData('synthetic-thread')).rejects.toThrow('checkpoint transition');
      expect(JSON.parse(await fs.readFile(pointer, 'utf8')).id).toBe('synthetic-session');
      expect(JSON.parse(await fs.readFile(pointer + '.native-schedules', 'utf8')).retired).toBe(true);
      expect((await fs.stat(path.join(home, '.remote-cli', 'agy-homes', 'synthetic-thread'))).isDirectory()).toBe(true);
    } finally { await fs.rm(pointer + '.checkpoint.lock', { recursive: true, force: true }); }
  });

  it.each(['lock', 'foreign-owner', 'unknown-host', 'live-sibling', 'unconfirmed-exit'] as const)(
    'preserves AGY context deletion evidence for %s', async fault => {
      vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2030-01-01T00:00:05Z'));
      const handle = await legacyJob();
      await handle.cancel();
      const raw = executor as any, runtime = raw.acp, owner = { ...raw.scheduleOwner };
      const pointer = path.join(home, '.remote-cli', 'agy-sessions', 'synthetic-thread.json');
      if (fault === 'lock') await fs.mkdir(pointer + '.checkpoint.lock');
      if (fault === 'foreign-owner') raw.scheduleOwner.sessionId = 'other-session';
      if (fault === 'unknown-host') raw.acp = undefined;
      if (fault === 'live-sibling') await legacyJob(undefined, { ...input(), id: 'sibling' });
      if (fault === 'unconfirmed-exit') native.exitConfirmed = false;
      try {
        await expect(executor.deleteThreadData('synthetic-thread')).rejects.toThrow();
        expect(JSON.parse(await fs.readFile(pointer, 'utf8')).id).toBe('synthetic-session');
        expect(JSON.parse(await fs.readFile(pointer + '.native-schedules', 'utf8')).retired).toBe(false);
        expect(native.restore).not.toHaveBeenCalled();
        if (fault !== 'unconfirmed-exit') expect(last().closed).toBe(false);
      } finally {
        await fs.rm(pointer + '.checkpoint.lock', { recursive: true, force: true });
        raw.acp = runtime; raw.scheduleOwner = owner; native.exitConfirmed = true;
      }
    });

  it('permits explicit fresh-context reset only after exact group retirement, never a scheduled resume', async () => {
    await legacyJob();
    await expect(executor.resetContext()).rejects.toThrow('native notifications');
    await executor.stopForContextReset(); await executor.resetContext();
    expect(executor.getSessionId()).toBeNull();
    await expect(fs.stat(path.join(home, '.remote-cli', 'agy-sessions', 'synthetic-thread.json.native-schedules'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(native.clients).toHaveLength(1);
  });
  it('does not certify group retirement or remove hooks on uncertain exit', async () => {
    await legacyJob(); native.exitConfirmed = false;
    await expect(executor.destroy()).rejects.toThrow('unconfirmed');
    expect(native.restore).not.toHaveBeenCalled();
    const retained = JSON.parse(await fs.readFile(path.join(home, '.remote-cli', 'agy-sessions', 'synthetic-thread.json.native-schedules'), 'utf8'));
    expect(retained.retired).toBe(false);
    native.exitConfirmed = true; await (executor as any).acp.close();
  });
  it('exposes no executor or runtime method to install a native definition', async () => {
    expect(executor).not.toHaveProperty('createNativeSchedule');
    await executor.execute('ordinary chat');
    expect(executor['acp']).not.toHaveProperty('create');
    expect(last().tasks.size).toBe(0);
  });
  it('refuses a saved ACP host with unknown retirement even without a schedule catalog', async () => {
    await executor.execute('hello');
    const replacement = make();
    await expect(replacement.execute('must not resume')).rejects.toThrow('unconfirmed');
    await replacement.resetContext();
    await expect(replacement.deleteThreadData('synthetic-thread')).rejects.toThrow('Detached');
    await replacement.destroy(); expect(native.clients).toHaveLength(1);
  });
  it('never turns normal close or a legacy retired flag into successor chat permission', async () => {
    await executor.execute('hello');
    const pointer = path.join(home, '.remote-cli', 'agy-sessions', 'synthetic-thread.json');
    const original = await fs.readFile(pointer, 'utf8');
    await executor.destroy(); expect(await fs.readFile(pointer, 'utf8')).toBe(original);
    const legacy = JSON.parse(original); legacy.retired = true;
    await fs.writeFile(pointer, JSON.stringify(legacy));
    executor = make();
    await expect(executor.execute('resume')).rejects.toThrow('unconfirmed');
    expect(native.clients).toHaveLength(1); expect(executor.getSessionId()).toBe(legacy.id);
  });
  it('does not treat stale malformed journal data as a startup lock', async () => {
    await executor.destroy();
    await fs.writeFile(path.join(home, '.remote-cli', 'agy-sessions', 'synthetic-thread.json.native-schedules'), '{}');
    expect(make).not.toThrow(); expect(native.clients).toHaveLength(0);
  });
  it('keeps a genuine foreground relay failure visible and prevents later prompting', async () => {
    await executor.execute('hello'); native.fault();
    await expect(executor.execute('later')).rejects.toThrow('relay failed');
    expect(last().prompts).toHaveLength(1);
  });
  it.each(['live', 'exited', 'exit pending', 'restore pending', 'route changed', 'pointer changed', 'database changed'] as const)(
    'retires a relay-fenced main host only for a fresh authenticated message (%s)', async scenario => {
      const { id, pointer, db } = await savedManualChat();
      const previous = humanConfirmation();
      await executor.resumeAgyChat('original message', {}, previous);
      const client = last();
      await saveTranscript(client, id);
      native.loadedRows = structuredClone(client.rows);
      const next = humanConfirmation();
      native.fault();
      if (scenario === 'exited') { client.onExit(); await Promise.resolve(); }
      expect(executor.needsAgyHumanRecovery(next.originalMessageId)).toBe(true);
      expect(() => executor.needsAgyHumanRecovery(previous.originalMessageId)).toThrow('already resumed');
      expect(() => executor.checkHostScheduleSession(id, undefined, true)).toThrow();
      await expect(executor.execute('unverified')).rejects.toThrow('relay failed');
      await expect(executor.resumeAgyChat('timer', { hostScheduleSessionId: id }, next)).rejects.toThrow();
      await executor.configureManagedTools({ url: 'http://127.0.0.1:1', token: 'synthetic', groups: ['scheduling'] });
      expect(executor.hasDeferredManagedTools()).toBe(true);
      if (scenario === 'pointer changed' || scenario === 'database changed') {
        const file = scenario === 'pointer changed' ? pointer : db;
        await fs.rename(file, file + '.old');
        await fs.copyFile(file + '.old', file);
        await expect(executor.resumeAgyChat('withheld', {}, next)).rejects.toThrow();
        expect(native.clients).toHaveLength(1);
        return;
      }
      if (scenario === 'exit pending') native.exitConfirmed = false;
      if (scenario === 'restore pending') native.restore.mockRejectedValueOnce(new Error('Unconfirmed lease'));
      if (scenario === 'route changed') {
        let current = true;
        native.restore.mockImplementationOnce(async () => { current = false; });
        await expect(executor.resumeAgyChat('expired', {}, { ...next, current: () => current })).rejects.toThrow('route changed');
        expect(native.clients).toHaveLength(1);
        expect(() => executor.checkHostScheduleSession(id, undefined, true)).toThrow();
      }
      if (scenario === 'exit pending' || scenario === 'restore pending') {
        await expect(executor.resumeAgyChat('withheld', {}, next)).rejects.toThrow();
        expect(native.clients).toHaveLength(1);
        expect(executor.needsAgyHumanRecovery(next.originalMessageId)).toBe(true);
        expect(() => executor.checkHostScheduleSession(id, undefined, true)).toThrow();
        native.exitConfirmed = true;
      }
      await expect(executor.resumeAgyChat('new message', {}, next)).resolves.toMatchObject({ success: true });
      expect(client.prompts).toEqual(['original message']);
      expect(client.closed).toBe(true);
      expect(native.clients).toHaveLength(2);
      expect(last().session).toBe(id);
      expect(last().prompts).toEqual(['new message']);
      expect(last().launch.env.REMOTE_CLI_TOOL_GROUPS).toBe('["scheduling"]');
    });

  it.each(['initialize', 'load', 'relay during recovery'])('keeps timers fenced after failed human relay recovery at %s', async stage => {
    const { id } = await savedManualChat();
    await resume('first chat');
    await saveTranscript(last(), id);
    native.loadedRows = structuredClone(last().rows);
    if (stage === 'relay during recovery') {
      last().onExit();
      await Promise.resolve();
      native.duringLoad = async () => { native.fault(); };
    } else {
      native.fault();
      const fail = async () => { throw new AcpResponseError(-32603, 'Synthetic failure'); };
      if (stage === 'initialize') native.duringInitialize = fail;
      else native.duringLoad = fail;
    }
    await expect(resume('withheld')).rejects.toThrow();
    expect(() => executor.checkHostScheduleSession(id, undefined, true)).toThrow();
    await expect(executor.execute('timer', { hostScheduleSessionId: id,
      resolvePrompt: () => 'timer', beforeHostScheduleDispatch: () => {} })).rejects.toThrow();
    native.duringInitialize = undefined;
    native.duringLoad = undefined;
    await expect(resume('fresh confirmation')).resolves.toMatchObject({ success: true });
    expect(native.clients.flatMap(client => client.prompts)).toEqual(['first chat', 'fresh confirmation']);
    executor.checkHostScheduleSession(id, undefined, true);
  });

  it('waits for interrupted AGY input to unwind before recovering a relay fault', async () => {
    const { id } = await savedManualChat();
    await resume('first chat');
    const work = executor.execute('hold');
    await vi.waitFor(() => expect(last()?.release).toBeDefined());
    const client = last();
    const next = humanConfirmation();
    native.fault();
    expect(executor.needsAgyHumanRecovery(next.originalMessageId)).toBe(false);
    await expect(executor.resumeAgyChat('busy', {}, next)).rejects.toThrow();
    await saveTranscript(client, id);
    native.loadedRows = structuredClone(client.rows);
    client.release({ stopReason: 'end_turn' });
    await expect(work).rejects.toThrow('relay failed');
    expect(executor.needsAgyHumanRecovery(next.originalMessageId)).toBe(true);
    await expect(executor.resumeAgyChat('new message', {}, next)).resolves.toMatchObject({ success: true });
    expect(client.prompts).toEqual(['first chat', 'hold']);
    expect(last().prompts).toEqual(['new message']);
  });

  it.each(['abort', 'exit'])('never stops a live command on a new message after relay failure (%s)', async kind => {
    const { id } = await savedManualChat();
    await resume('first chat');
    const work = executor.execute('hold');
    await vi.waitFor(() => expect(last()?.release).toBeDefined());
    const client = last();
    client.row('PLANNER_RESPONSE', '');
    client.rows.at(-1).tool_calls = [{ name: 'run_command', args: {} }];
    yieldCommand(client);
    native.fault();
    client.release({ stopReason: 'end_turn' });
    await expect(work).rejects.toThrow('relay failed');
    await saveTranscript(client, id);
    native.loadedRows = structuredClone(client.rows);
    const next = humanConfirmation();
    expect(executor.needsAgyHumanRecovery(next.originalMessageId)).toBe(false);
    await expect(executor.resumeAgyChat('withheld', {}, next)).rejects.toThrow();
    expect(await executor.abort('timed_out')).toBe(false);
    expect(client.closed).toBe(false);
    if (kind === 'abort') {
      native.exitConfirmed = false;
      expect(await executor.abort('cancelled')).toBe(false);
      expect(executor.hasUncertainShutdown()).toBe(true);
      await expect(executor.resumeAgyChat('withheld', {}, next)).rejects.toThrow();
      native.exitConfirmed = true;
      expect(await executor.abort('cancelled')).toBe(true);
    } else { client.onExit(); await Promise.resolve(); }
    expect(executor.needsAgyHumanRecovery(next.originalMessageId)).toBe(true);
    expect(() => executor.checkHostScheduleSession(id, undefined, true)).toThrow();
    await expect(executor.resumeAgyChat('new message', {}, next)).resolves.toMatchObject({ success: true });
    expect(last().session).toBe(id);
    expect(last().prompts).toEqual(['new message']);
  });

  it.each(['retained', 'previous fence', 'worker'])('keeps a separate %s restriction after a relay fault', async scenario => {
    const { runtime } = initialRuntime({ worker: scenario === 'worker', hostScheduleChat: true });
    await runtime.execute('hello', {});
    if (scenario === 'retained') runtime['retained'] = true;
    if (scenario === 'previous fence') runtime['chat']!.fence('Synthetic prior fault');
    native.fault();
    expect(runtime.canRecoverForHuman).toBe(false);
    expect(runtime.canAbortRelayCommands).toBe(false);
    last().onExit();
    await Promise.resolve();
    expect(runtime.canRecoverForHuman).toBe(false);
  });

  it('routes a fresh Feishu message to the original chat after a relay fault', async () => {
    const config = { type: 'agy' as const };
    const threads = await ThreadManager.initialize(home);
    const threadId = threads.getDefaultThread().id;
    await threads.updateThread(threadId, { workingDirectory: cwd, delegation: false });
    const { id } = await savedManualChat(threadId);
    const guard = new DirectoryGuard([cwd]);
    const pool = new ThreadExecutorPool(threads, guard, config);
    const send = vi.fn();
    const cli = new MessageHandler({ send, trackTask: vi.fn(), onTaskResultAck: () => () => {}, onClose: () => () => {},
      isConnected: () => true } as any, pool, threads, guard, {
      get: (key: string) => key === 'executor' ? config : key === 'deviceId' ? 'device' : undefined, getConfigDir: () => home,
    } as any);
    const message = async (content: string) => {
      const messageId = randomUUID();
      await cli.handleMessage({ type: 'command', messageId, threadId, content, openId: 'owner', timestamp: Date.now(),
        humanSource: { threadId, deviceId: 'device', bindingEpoch: 'binding', registrationId: 'registered',
          createdAt: Date.now(), originalMessageId: messageId } });
      expect(send.mock.calls.filter(([r]) => r.type === 'response' && r.messageId === messageId).map(([r]) => r))
        .toEqual([expect.objectContaining({ success: true })]);
    };
    try {
      await cli.handleMessage({ type: 'binding_confirm', data: { success: true, registrationId: 'registered',
        scheduleBinding: { openId: 'owner', deviceId: 'device', epoch: 'binding' },
        capabilities: { scheduleResultsV1: true, hostSchedulesV1: true } } } as any);
      await message('previous request');
      const client = last();
      await saveTranscript(client, id);
      native.loadedRows = structuredClone(client.rows);
      native.fault();
      await message('fresh request');
      expect(native.clients).toHaveLength(2);
      expect(client.prompts).toEqual(['previous request']);
      expect(last().session).toBe(id);
      expect(last().prompts).toEqual(['fresh request']);
    } finally { await cli.destroy(); }
  });
  it('loads only the supplied worker identity without granting schedule admission', async () => {
    const { runtime, saveSession } = initialRuntime({ worker: true, sessionId: 'synthetic-retained' });
    await runtime.start(); expect(saveSession).toHaveBeenCalledWith('synthetic-retained'); expect(last().token).toBeUndefined();
    await expect(runtime.withOperation('op', () => true, async () => undefined, false)).rejects.toThrow('loaded sessions');
    expect((await runtime.execute('new task', {})).success).toBe(true);
    expect(last().prompts).toEqual(['new task']);
  });
  describe('recovered worker assignment', () => {
    const session = 'synthetic-recovered';
    async function failedLoadFixture() {
      const { captureAgyDeletionTarget } = await import('../../src/delegation/AgySessionDeletion');
      native.sessionId = randomUUID();
      const root = path.join(home, '.remote-cli');
      const workerHome = path.join(root, 'agy-homes', workerLane);
      const pointer = path.join(root, 'agy-sessions', workerLane + '.json');
      const policy = pointer + '.worker-policy';
      const db = path.join(workerHome, '.gemini', 'antigravity-cli', 'conversations', native.sessionId + '.db');
      const transcript = transcriptPath(workerHome, native.sessionId);
      native.loadedRows = [{ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'Prior task' }];
      await fs.mkdir(path.dirname(db), { recursive: true });
      await fs.mkdir(path.dirname(transcript), { recursive: true });
      await fs.writeFile(db, 'original database');
      await fs.writeFile(transcript, JSON.stringify(native.loadedRows[0]));
      await fs.writeFile(pointer, JSON.stringify({ id: native.sessionId, transport: 'acp', retired: false }));
      await fs.writeFile(policy, JSON.stringify({ sessionId: native.sessionId, policy: 'hook-denial-v2', settled: false, closed: true }));
      const target = await captureAgyDeletionTarget({ sessionId: native.sessionId, executorThreadId: workerLane, home, cwd, command: 'agy' });
      const assign = (generation: number, previousExitGeneration?: number, model?: string) => new AgyExecutor(new DirectoryGuard([cwd]), {
        delegationWorker: true, initialWorkingDirectory: cwd, threadId: workerLane, agyAssignment: { target, generation, previousExitGeneration }, model,
      });
      const proof = async () => JSON.parse(await fs.readFile(policy, 'utf8'));
      executor = assign(2);
      return { assign, pointer, policy, db, proof, transcript, target };
    }

    it.each(['confirmed', 'missing shutdown', 'missing group', 'changed acquisition'])('checks manager exit proof for a stranded worker claim (%s)', async kind => {
      const { DelegatedWorkerSessionStore } = await import('../../src/delegation/DelegatedWorkerSessionStore');
      const { policy, pointer, transcript, proof, target } = await failedLoadFixture();
      const old = { ...await proof(), closed: false, recoveredGeneration: 33, claim: randomUUID() };
      await fs.writeFile(policy, JSON.stringify(old));
      const original = await fs.readFile(pointer);
      const history = await fs.readFile(transcript);
      const id = workerLane.slice('delegate-lane-'.length);
      const directory = path.join(home, 'synthetic-lanes');
      const identity = { threadId: 'parent', backend: 'agy' as const, workingDirectory: cwd, workspaceGeneration: 0 };
      await fs.mkdir(directory);
      await fs.writeFile(path.join(directory, id + '.json'), JSON.stringify({
        ...identity, id, executorThreadId: workerLane, state: 'ready', createdAt: 1, updatedAt: 2,
        nativeSession: target, contextGeneration: 33, nativeGroupExitGeneration: kind === 'missing group' ? undefined : 33,
        shutdownConfirmedGeneration: kind === 'missing shutdown' ? undefined : 33,
      }));
      const store = new DelegatedWorkerSessionStore(directory);
      expect(await store.acquire(identity)).toMatchObject({ reused: true, lane: { id, contextGeneration: 34 } });
      if (kind === 'missing group') {
        await expect(store.claimAgyAssignment(id, 34)).rejects.toThrow('unconfirmed');
        expect(await proof()).toEqual(old);
        return;
      }
      if (kind === 'changed acquisition') await store.markShutdownConfirmed(id, 34, true);
      const agyAssignment = await store.claimAgyAssignment(id, 34);
      await expect(store.claimAgyAssignment(id, 34)).rejects.toThrow('unconfirmed');
      executor = new AgyExecutor(new DirectoryGuard([cwd]), {
        delegationWorker: true, initialWorkingDirectory: cwd, threadId: workerLane, agyAssignment,
      });
      if (kind !== 'confirmed') {
        expect(agyAssignment.previousExitGeneration).toBeUndefined();
        await expect(executor.execute('blocked')).rejects.toThrow('pending work is unconfirmed');
        expect(await proof()).toEqual(old);
        expect(native.clients).toHaveLength(0);
        return;
      }
      expect(agyAssignment.previousExitGeneration).toBe(33);
      const load = native.duringLoad = vi.fn(async () => {
        expect(await proof()).toMatchObject({ closed: false, settled: false, recoveredGeneration: 34 });
        expect((await proof()).claim).not.toBe(old.claim);
      });
      await expect(executor.execute('fresh assignment')).resolves.toMatchObject({ success: true });
      expect(load).toHaveBeenCalledOnce();
      expect(last().session).toBe(old.sessionId);
      expect(last().prompts).toEqual(['fresh assignment']);
      await executor.destroy();
      expect(await fs.readFile(pointer)).toEqual(original);
      expect(await fs.readFile(transcript)).toEqual(history);
      expect(await proof()).toMatchObject({ closed: true, recoveredGeneration: 34 });
    });

    it.each(['unassigned', 'missing exit', 'wrong exit', 'skipped generation', 'stale', 'settled', 'invalid claim',
      'wrong session', 'wrong policy', 'changed claim', 'database', 'pointer'])('refuses a stranded worker claim with %s', async kind => {
      const { assign, policy, pointer, db, proof } = await failedLoadFixture();
      const old = { ...await proof(), closed: false, recoveredGeneration: 33, claim: randomUUID() };
      if (kind === 'settled') old.settled = true;
      if (kind === 'invalid claim') old.claim = 'invalid';
      if (kind === 'wrong session') old.sessionId = randomUUID();
      if (kind === 'wrong policy') old.policy = 'hook-denial-v1';
      await fs.writeFile(policy, JSON.stringify(old));
      executor = kind === 'unassigned' ? makeWorker()
        : assign(kind === 'stale' ? 33 : kind === 'skipped generation' ? 35 : 34,
          kind === 'missing exit' ? undefined : kind === 'wrong exit' ? 32 : 33);
      if (kind === 'changed claim') await fs.writeFile(policy, JSON.stringify({ ...old, claim: randomUUID() }));
      if (kind === 'database') {
        await fs.rename(db, db + '.original');
        await fs.writeFile(db, 'replacement');
      }
      if (kind === 'pointer') await fs.appendFile(pointer, ' ');
      const before = await fs.readFile(policy);
      await expect(executor.execute('refused')).rejects.toThrow();
      expect(await fs.readFile(policy)).toEqual(before);
      expect(native.clients).toHaveLength(0);
    });

    it.each(['confirmed', 'missing intermediate exit', 'new proof', 'missing shutdown'])(
      'checks legacy recovery across failed assignments (%s)', async kind => {
        const { DelegatedWorkerSessionStore } = await import('../../src/delegation/DelegatedWorkerSessionStore');
        const { policy, proof, target, transcript } = await failedLoadFixture();
        const old = { ...await proof(), closed: false, recoveredGeneration: 33, claim: randomUUID(),
          ...(kind === 'new proof' && { checksTranscriptPreflight: true }) };
        await fs.writeFile(policy, JSON.stringify(old));
        const directory = path.join(home, 'synthetic-lanes');
        const id = workerLane.slice('delegate-lane-'.length);
        const identity = { threadId: 'parent', backend: 'agy' as const, workingDirectory: cwd, workspaceGeneration: 0 };
        await fs.mkdir(directory);
        await fs.writeFile(path.join(directory, id + '.json'), JSON.stringify({ ...identity, id,
          executorThreadId: workerLane, state: 'ready', createdAt: 1, updatedAt: 2, nativeSession: target,
          contextGeneration: 33, nativeGroupExitGeneration: 33, shutdownConfirmedGeneration: 33 }));
        // Reopen the manager after each failed assignment to exercise the persisted exit chain.
        for (const generation of [34, 35]) {
          const store = new DelegatedWorkerSessionStore(directory);
          expect((await store.acquire(identity)).lane.contextGeneration).toBe(generation);
          if (generation === 35 && kind === 'missing intermediate exit') {
            await expect(store.claimAgyAssignment(id, generation)).rejects.toThrow('unconfirmed');
          } else await store.claimAgyAssignment(id, generation);
          if (generation !== 35 || kind !== 'missing shutdown') {
            await store.markShutdownConfirmed(id, generation, generation !== 34 || kind !== 'missing intermediate exit');
          }
          await store.markReady(id);
        }
        const store = new DelegatedWorkerSessionStore(directory);
        expect((await store.acquire(identity)).lane.contextGeneration).toBe(36);
        if (kind === 'missing intermediate exit' || kind === 'missing shutdown') {
          await expect(store.claimAgyAssignment(id, 36)).rejects.toThrow('unconfirmed');
          expect(await proof()).toEqual(old);
          return;
        }
        const agyAssignment = await store.claimAgyAssignment(id, 36);
        expect(agyAssignment.previousExitGeneration).toBe(35);
        executor = new AgyExecutor(new DirectoryGuard([cwd]), {
          delegationWorker: true, initialWorkingDirectory: cwd, threadId: workerLane, agyAssignment,
        });
        if (kind === 'new proof') {
          await expect(executor.execute('blocked')).rejects.toThrow('pending work is unconfirmed');
          expect(await proof()).toEqual(old);
          expect(native.clients).toHaveLength(0);
          return;
        }
        const history = await fs.readFile(transcript);
        await expect(executor.execute('fresh assignment')).resolves.toMatchObject({ success: true });
        expect(last().prompts).toEqual(['fresh assignment']);
        expect(last().session).toBe(old.sessionId);
        await executor.destroy();
        expect(await proof()).toMatchObject({ closed: true, recoveredGeneration: 36, checksTranscriptPreflight: true });
        expect(await fs.readFile(transcript)).toEqual(history);
      });

    it.each(['spawn', 'initialize', 'exit pending'])('keeps the saved worker proof on startup failure (%s)', async kind => {
      const { assign, policy, proof } = await failedLoadFixture();
      await fs.writeFile(policy, JSON.stringify({ ...await proof(), settled: true }));
      const original = await fs.readFile(policy);
      executor = assign(2, 1);
      const load = native.duringLoad = vi.fn(async () => {});
      native.failSpawn = kind === 'spawn';
      native.duringInitialize = async () => { throw new Error('Synthetic initialize failure'); };
      native.exitConfirmed = kind !== 'exit pending';
      await expect(executor.execute('first')).rejects.toThrow(kind === 'initialize' ? 'initialize' : 'startup');
      expect(native.clients).toHaveLength(kind === 'spawn' ? 0 : 1);
      if (!native.exitConfirmed) {
        await expect(executor.waitForManagedProcessGroupExit()).rejects.toThrow('unconfirmed');
        native.exitConfirmed = true;
      }
      await executor.destroy();
      expect(await fs.readFile(policy)).toEqual(original);
      native.failSpawn = false;
      executor = assign(3, 2);
      await expect(executor.execute('second')).rejects.toThrow('initialize');
      await executor.destroy();
      expect(await fs.readFile(policy)).toEqual(original);
      expect(load).not.toHaveBeenCalled();
      native.duringInitialize = undefined;
      executor = assign(4, 3);
      await expect(executor.execute('retry')).resolves.toMatchObject({ success: true });
      expect(last().session).toBe(native.sessionId);
      expect(last().prompts).toEqual(['retry']);
      expect(load).toHaveBeenCalledOnce();
    });

    it.each(['policy', 'pointer', 'database'])('refuses a changed worker %s during initialization before claiming', async kind => {
      const { policy, pointer, db, proof } = await failedLoadFixture();
      const load = native.duringLoad = vi.fn(async () => {});
      const saved = await fs.readFile(policy);
      const replacement = Buffer.from(JSON.stringify({ ...await proof(), claim: randomUUID() }));
      native.duringInitialize = async () => {
        if (kind === 'policy') await fs.writeFile(policy, replacement);
        if (kind === 'pointer') await fs.appendFile(pointer, ' ');
        if (kind === 'database') {
          await fs.rename(db, db + '.original');
          await fs.writeFile(db, 'replacement');
        }
      };
      await expect(executor.execute('blocked')).rejects.toThrow('session-load');
      await executor.destroy();
      expect(load).not.toHaveBeenCalled();
      expect(last().prompts).toEqual([]);
      expect(await fs.readFile(policy)).toEqual(kind === 'policy' ? replacement : saved);
    });

    it.each(['preflight', 'initialize'])('preserves the original worker abort proof when %s fails', async stage => {
      const { client, outcome } = await startInterruptibleWorker(false);
      expect(await executor.abort()).toBe(true);
      await outcome;
      await executor.destroy();
      const file = path.join(home, '.remote-cli', 'agy-sessions', workerLane + '.json.worker-policy');
      const original = await fs.readFile(file, 'utf8');
      expect(JSON.parse(original)).toMatchObject({ policy: 'worker-abort-v1', closed: true });
      const transcript = transcriptPath(client.launch.env.HOME, client.session);
      const read = fs.readFile.bind(fs);
      const spy = vi.spyOn(fs, 'readFile').mockImplementation(async (file, options) => {
        if (stage === 'preflight' && file === transcript) throw new Error('Synthetic transcript size limit');
        return read(file, options);
      });
      native.duringInitialize = async () => { throw new Error('Synthetic initialize failure'); };
      executor = makeWorker();
      await expect(executor.execute('blocked')).rejects.toThrow(stage === 'preflight' ? 'session-load' : 'initialize');
      native.duringInitialize = undefined;
      spy.mockRestore();
      await executor.destroy();
      expect(await fs.readFile(file, 'utf8')).toBe(original);
      expect(native.clients).toHaveLength(stage === 'preflight' ? 1 : 2);
      native.loadedRows = structuredClone(client.rows);
      executor = makeWorker();
      await expect(executor.execute('fresh objective')).resolves.toMatchObject({ success: true });
      expect(last().prompts).toEqual(['fresh objective']);
    });

    it.each([true, false])('preserves the worker proof on failed transcript preflight (immediate=%s)', async immediate => {
      const { assign, transcript, policy } = await failedLoadFixture();
      const original = await fs.readFile(policy);
      const load = native.duringLoad = vi.fn(async () => {});
      const read = fs.readFile.bind(fs);
      const spy = vi.spyOn(fs, 'readFile').mockImplementation(async (file, options) => {
        if (file === transcript) throw new Error('Synthetic transcript size limit');
        return read(file, options);
      });
      native.exitConfirmed = immediate;
      await expect(executor.execute('failed preflight')).rejects.toThrow(immediate ? 'session-load' : 'startup');
      spy.mockRestore();
      expect(load).not.toHaveBeenCalled();
      expect(last().prompts).toEqual([]);
      expect(await fs.readFile(policy)).toEqual(original);
      if (!immediate) {
        await expect(executor.waitForManagedProcessGroupExit()).rejects.toThrow('unconfirmed');
        native.exitConfirmed = true;
      }
      await executor.destroy();
      expect(await fs.readFile(policy)).toEqual(original);
      executor = assign(3, 2);
      await expect(executor.execute('new assignment')).resolves.toMatchObject({ success: true });
      expect(load).toHaveBeenCalledOnce();
      expect(last().prompts).toEqual(['new assignment']);
    });

    it.each([true, false])('closes a rejected worker load only after exact group exit (immediate=%s)', async immediate => {
      const { assign, proof } = await failedLoadFixture();
      let claimed: Awaited<ReturnType<typeof proof>>;
      native.duringLoad = async () => {
        claimed = await proof();
        native.exitConfirmed = immediate;
        throw new AcpResponseError(-32603, 'Synthetic load rejection');
      };
      await expect(executor.execute('failed assignment')).rejects.toThrow(immediate ? 'session-load' : 'startup');
      expect(claimed).toMatchObject({ closed: false, settled: false, recoveredGeneration: 2, claim: expect.any(String) });
      expect(last().prompts).toEqual([]);
      if (immediate) {
        expect(await proof()).toEqual({ ...claimed, closed: true });
      } else {
        expect(await proof()).toEqual(claimed);
        await expect(assign(3).execute('blocked')).rejects.toThrow('pending work is unconfirmed');
        await expect(executor.waitForManagedProcessGroupExit()).rejects.toThrow('unconfirmed');
        native.exitConfirmed = true;
      }
      await executor.destroy();
      expect(await proof()).toEqual({ ...claimed, closed: true });
      await expect(assign(2).execute('stale')).rejects.toThrow('assignment no longer matches');
      await expect(makeWorker().execute('unassigned')).rejects.toThrow('pending work is unconfirmed');
      expect(native.clients).toHaveLength(1);
      native.duringLoad = undefined;
      executor = assign(3);
      await expect(executor.execute('next objective')).resolves.toMatchObject({ success: true });
      expect(last().session).toBe(native.sessionId);
      expect(last().token).toBeUndefined();
      expect(last().prompts).toEqual(['next objective']);
    });

    it.each(['settings', 'late exit', 'relay', 'temporary read', 'prefix changed', 'changed during load'])(
      'recovers only a verified worker after a pre-prompt setup failure (%s)', async kind => {
        const { assign, proof, transcript } = await failedLoadFixture();
        executor = assign(2, 1, 'synthetic-model');
        const replacement = JSON.stringify({ ...native.loadedRows![0], content: 'Different task' });
        native.duringLoad = async () => {
          if (kind === 'relay') native.fault();
          else if (kind === 'temporary read') await fs.rename(transcript, transcript + '.held');
          else if (kind === 'changed during load') await fs.writeFile(transcript, replacement);
          else native.settingError = new AcpResponseError(-32602, 'Unknown model');
          if (kind === 'late exit') native.exitConfirmed = false;
        };
        await expect(executor.execute('withheld objective')).rejects.toThrow();
        expect(last().prompts).toEqual([]);
        if (kind === 'late exit') {
          expect(await proof()).toMatchObject({ closed: false, settled: false });
          await expect(executor.waitForManagedProcessGroupExit()).rejects.toThrow('unconfirmed');
          await expect(assign(3, 2).execute('blocked')).rejects.toThrow('pending work is unconfirmed');
          native.exitConfirmed = true;
        }
        await executor.destroy();
        await executor.waitForManagedProcessGroupExit();
        native.duringLoad = undefined;
        native.settingError = undefined;
        if (kind === 'changed during load') {
          expect(await proof()).toMatchObject({ closed: false, settled: false });
          await expect(assign(3, 2).execute('blocked')).rejects.toThrow('pending work is unconfirmed');
          return;
        }
        const closed = await proof();
        expect(closed).toMatchObject({ closed: true, settled: false, recoveredGeneration: 2,
          setupHistory: { count: 1, lastStep: 0, digest: expect.any(String) } });
        if (kind === 'temporary read') await fs.rename(transcript + '.held', transcript);
        await expect(assign(2).execute('stale')).rejects.toThrow('assignment no longer matches');
        await expect(makeWorker().execute('unassigned')).rejects.toThrow('pending work is unconfirmed');
        executor = assign(3, 2);
        if (kind === 'prefix changed') {
          await fs.writeFile(transcript, replacement);
          await expect(executor.execute('blocked')).rejects.toThrow('session-load');
          expect(await proof()).toEqual(closed);
          expect(native.clients).toHaveLength(1);
          return;
        }
        await expect(executor.execute('new objective')).resolves.toMatchObject({ success: true });
        expect(last().session).toBe(native.sessionId);
        expect(native.clients.flatMap(client => client.prompts)).toEqual(['new objective']);
        expect(await proof()).not.toHaveProperty('setupHistory');
      });

    it.each(['claim', 'pointer', 'database'])('does not close a setup claim after the %s changed before group exit', async kind => {
      const { assign, policy, pointer, db, proof } = await failedLoadFixture();
      executor = assign(2, 1, 'synthetic-model');
      native.settingError = new AcpResponseError(-32602, 'Unknown model');
      native.exitConfirmed = false;
      await expect(executor.execute('withheld objective')).rejects.toThrow('startup');
      expect(last().prompts).toEqual([]);
      if (kind === 'claim') await fs.writeFile(policy, JSON.stringify({ ...await proof(), claim: randomUUID() }));
      else {
        const file = kind === 'pointer' ? pointer : db;
        await fs.rename(file, file + '.original');
        await fs.copyFile(file + '.original', file);
      }
      const original = await proof();
      expect(original).toMatchObject({ closed: false, settled: false, recoveredGeneration: 2 });
      native.exitConfirmed = true;
      await expect(executor.destroy()).rejects.toThrow();
      expect(await proof()).toEqual(original);
      await expect(assign(3, 2).execute('blocked')).rejects.toThrow();
      expect(native.clients).toHaveLength(1);
    });

    it.each(['missing', 'empty', 'existing', 'relay', 'corrupt', 'read error', 'input', 'tool', 'notification'])(
      'requires passive verified history after fresh AGY worker setup fails (%s)', async kind => {
        const { DelegatedWorkerSessionStore } = await import('../../src/delegation/DelegatedWorkerSessionStore');
        const directory = path.join(home, 'lanes');
        const identity = { threadId: 'parent', backend: 'agy' as const, workingDirectory: cwd, workspaceGeneration: 0 };
        const store = new DelegatedWorkerSessionStore(directory);
        const { lane: { id, executorThreadId: threadId } } = await store.acquire(identity, { pooled: true });
        const root = path.join(home, '.remote-cli', 'agy-homes', threadId);
        const policy = path.join(home, '.remote-cli', 'agy-sessions', threadId + '.json.worker-policy');
        native.sessionId = randomUUID();
        const db = path.join(root, '.gemini', 'antigravity-cli', 'conversations', native.sessionId + '.db');
        const transcript = transcriptPath(root, native.sessionId);
        await store.markRunning(id);
        const options = { delegationWorker: true, initialWorkingDirectory: cwd, threadId };
        executor = new AgyExecutor(new DirectoryGuard([cwd]), { ...options, model: 'synthetic-model' });
        const failure = vi.fn(async () => {});
        executor.observeNativeSessionCreation(async target => store.captureNativeSession(id, 0, target), failure);
        native.duringInitialize = async () => {
          await fs.mkdir(path.dirname(db), { recursive: true });
          await fs.writeFile(db, 'synthetic original database');
          if (kind !== 'missing' && kind !== 'relay') {
            await fs.mkdir(path.dirname(transcript), { recursive: true });
            if (kind === 'existing') native.loadedRows = [
              { step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: 'Synthetic startup' },
            ];
            const row = { step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE' };
            if (kind === 'read error') await fs.mkdir(transcript);
            else if (kind === 'corrupt') await fs.writeFile(transcript, '{');
            else if (kind === 'input') await fs.writeFile(transcript, JSON.stringify({ ...row, source: 'USER_EXPLICIT', type: 'USER_INPUT' }));
            else if (kind === 'tool') await fs.writeFile(transcript, JSON.stringify({ ...row, tool_calls: [{ name: 'schedule' }] }));
            else if (kind === 'notification') await fs.writeFile(transcript, JSON.stringify({ ...row, content: 'sender=synthetic/task-1' }));
            else await fs.writeFile(transcript, native.loadedRows ? JSON.stringify(native.loadedRows[0]) : '');
          }
          if (kind === 'relay') native.fault();
          else native.settingError = new AcpResponseError(-32602, 'Unknown model');
        };
        await expect(executor.execute('withheld objective')).rejects.toThrow();
        expect(last().launch.sessionCreateTimeoutMs).toBe(60_000);
        expect(failure).not.toHaveBeenCalled();
        expect(last().prompts).toEqual([]);
        expect((await store.getLane(id))?.nativeSession?.sessionId).toBe(native.sessionId);
        await executor.destroy();
        await executor.waitForManagedProcessGroupExit();
        await store.markShutdownConfirmed(id, 0, true);
        await store.markReady(id);
        native.settingError = undefined;
        native.duringInitialize = undefined;
        const trusted = ['missing', 'empty', 'existing', 'relay'].includes(kind);
        const saved = JSON.parse(await fs.readFile(policy, 'utf8'));
        expect(saved).toMatchObject(trusted ? { closed: true, settled: false } : { closed: false });
        if (!trusted) {
          expect(saved.setupHistory).toBeUndefined();
          if (kind === 'read error') await fs.rmdir(transcript);
          await fs.writeFile(transcript, '');
        }
        const next = new DelegatedWorkerSessionStore(directory);
        expect((await next.acquire(identity, { pooled: true })).lane.id).toBe(id);
        const agyAssignment = await next.claimAgyAssignment(id, 1);
        executor = new AgyExecutor(new DirectoryGuard([cwd]), { ...options, agyAssignment });
        if (!trusted) {
          await expect(executor.execute('withheld again')).rejects.toThrow();
          expect(native.clients.flatMap(client => client.prompts)).toEqual([]);
          return;
        }
        await expect(executor.execute('new objective')).resolves.toMatchObject({ success: true });
        expect(last().session).toBe(native.sessionId);
        expect(native.clients.flatMap(client => client.prompts)).toEqual(['new objective']);
      });

    it('does not release the claim when worker setup receives another session identity', async () => {
      const { proof, assign } = await failedLoadFixture();
      native.duringLoad = async () => {
        const state = last().state();
        last().state = () => ({ ...state, sessionId: randomUUID() });
      };
      await expect(executor.execute('never dispatched')).rejects.toThrow('session-save');
      expect(await proof()).toMatchObject({ closed: false, settled: false, recoveredGeneration: 2 });
      await expect(assign(3, 2).execute('blocked')).rejects.toThrow('pending work is unconfirmed');
      expect(native.clients).toHaveLength(1);
      expect(last().prompts).toEqual([]);
    });

    it.each(['pointer', 'database', 'claim', 'legacy database'])('does not close a rejected worker load after a changed %s', async change => {
      const { pointer, policy, db, proof } = await failedLoadFixture();
      if (change === 'legacy database') {
        await fs.writeFile(policy, JSON.stringify({ ...await proof(), settled: true }));
        executor = makeWorker();
      }
      let expected: Awaited<ReturnType<typeof proof>>;
      native.duringLoad = async () => {
        if (change === 'claim') await fs.writeFile(policy, JSON.stringify({ ...await proof(), claim: randomUUID() }));
        else {
          const file = change === 'pointer' ? pointer : db;
          await fs.rename(file, file + '.original');
          await fs.copyFile(file + '.original', file);
        }
        expected = await proof();
        throw new Error('Synthetic load failure');
      };
      await expect(executor.execute('never dispatched')).rejects.toThrow();
      expect(expected).toMatchObject({ closed: false, settled: false, claim: expect.any(String) });
      expect(await proof()).toEqual(expected);
      expect(last().prompts).toEqual([]);
    });

    /** An exited worker transcript with unsettled native work and no final terminal. */
    function unsettledHistory(kind: 'running' | 'denied kill' | 'missing terminal'): TranscriptRecord[] {
      const rows: Omit<TranscriptRecord, 'step_index'>[] = [
        { source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'Earlier objective' },
        { source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '', tool_calls: [{ name: 'run_command', args: { CommandLine: 'sleep 9' } }] },
        { source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: `Tool is running as a background task with task id: ${session}/task-2\nTask Description: Fixture\nTask logs are available at: file:///fixture` },
      ];
      if (kind === 'denied kill') rows.push(
        { source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '', tool_calls: [{ name: 'manage_task', args: { Action: 'kill', TaskId: `${session}/task-2` } }] },
        { source: 'MODEL', type: 'GENERIC', status: 'ERROR', content: 'Encountered error in step execution: tool call denied by pre-tool hook: synthetic' });
      if (kind === 'missing terminal') rows.push(
        { source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '', tool_calls: [{ name: 'read_file', args: { AbsolutePath: 'fixture' } }] });
      return rows.map((row, step_index) => ({ step_index, ...row }));
    }
    async function recovered(history: TranscriptRecord[], saved?: TranscriptRecord[]) {
      native.sessionId = session;
      native.loadedRows = structuredClone(history);
      const file = transcriptPath(home, session);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, history.map(row => JSON.stringify(row)).join('\n'));
      const settledPrompt = vi.fn(), workerClosed = vi.fn();
      const created = initialRuntime({ worker: true, sessionId: session, recoverWorkerAssignment: true, settledPrompt, workerClosed,
        workerHistory: saved && workerBoundary(saved) });
      return { ...created, settledPrompt, workerClosed, file };
    }

    it.each(['running', 'denied kill', 'missing terminal'] as const)(
      'loads the identical session with %s history as inert context and runs repeated new objectives', async kind => {
        const history = unsettledHistory(kind);
        const { runtime, settledPrompt, workerClosed, file } = await recovered(history);
        await runtime.start();
        expect(last().session).toBe(session);
        expect(last().token).toBeUndefined(); // loaded, never newly allocated
        expect(last().prompts).toEqual([]); // loading sends nothing
        expect(runtime.reusable).toBe(true);
        expect((await runtime.execute('new objective', {})).success).toBe(true);
        expect((await runtime.execute('second objective', {})).success).toBe(true);
        expect(last().prompts).toEqual(['new objective', 'second objective']);
        expect(settledPrompt).toHaveBeenLastCalledWith(true);
        // Historical receipts never become live command ownership or management authority.
        await expect(runtime.withOperation('op', () => true, async () => undefined, false)).rejects.toThrow('loaded sessions');
        expect(native.clients).toHaveLength(1);
        // The saved prefix is unchanged; the next closed assignment carries its own boundary.
        await fs.writeFile(file, last().rows.map((row: TranscriptRecord) => JSON.stringify(row)).join('\n'));
        native.confirmTranscript.mockResolvedValue(true);
        await runtime.close();
        expect(workerClosed).toHaveBeenCalledWith(expect.objectContaining({ count: last().rows.length }), false);

        // A later assignment loads the grown transcript again without a permanent fence.
        const next = await recovered(structuredClone(last().rows));
        expect((await next.runtime.execute('third objective', {})).success).toBe(true);
        expect(last().prompts).toEqual(['third objective']);
      });

    it.each(['filled slot', 'revised receipt', 'changed planner', 'extra tool', 'foreign receipt'] as const)(
      'validates native session/load changes before prompt dispatch: %s', async kind => {
        const history = unsettledHistory('running');
        const prior = kind === 'filled slot' ? history.slice(0, 2) : history;
        const { runtime, file } = await recovered(prior, prior);
        native.duringLoad = async () => {
          const rows = structuredClone(history);
          rows[2].status = 'ERROR'; rows[2].content = 'Synthetic old command exited.';
          if (kind === 'changed planner') rows[1].tool_calls = [{ name: 'schedule', args: {} }];
          if (kind === 'extra tool') rows.push({ ...rows[2], step_index: 3 });
          if (kind === 'foreign receipt') rows[2].source = 'SYSTEM';
          native.loadedRows = rows;
          await fs.writeFile(file, rows.map(row => JSON.stringify(row)).join('\n'));
        };
        if (kind === 'filled slot' || kind === 'revised receipt') {
          expect((await runtime.execute('new assignment', {})).success).toBe(true);
          expect(last().session).toBe(session); expect(last().prompts).toEqual(['new assignment']);
          expect(last().token).toBeUndefined();
        } else {
          await expect(runtime.execute('refused', {})).rejects.toThrow();
          expect(last().prompts).toEqual([]);
        }
      });

    it.each(['late flush', 'changed planner', 'after invocation'] as const)(
      'seals the load boundary at the first authenticated prompt hook: %s', async kind => {
        const history = unsettledHistory('running');
        const { runtime } = await recovered(history, history);
        await runtime.start();
        const client = last();
        const flush = () => {
          client.rows[2].status = 'ERROR'; client.rows[2].content = 'Synthetic archived tool exit';
          if (kind === 'changed planner') client.rows[1].content = 'Different planner';
        };
        if (kind !== 'after invocation') flush();
        const pending = runtime.execute('hold', {}).catch(() => ({ success: false }));
        await vi.waitFor(() => expect(client.release).toBeDefined());
        if (kind === 'after invocation') flush();
        client.finish(); client.release({ stopReason: 'end_turn' });
        expect((await pending).success).toBe(kind === 'late flush');
        expect(client.prompts).toEqual(['hold']);
      });

    it.each(['completion', 'cancellation', 'foreign session', 'wrong log', 'duplicate', 'wrong tool'] as const)(
      'handles a late %s notice for an old planner slot with no creation receipt', async kind => {
        const history = unsettledHistory('running').slice(0, 2);
        if (kind === 'wrong tool') history[1].tool_calls = [{ name: 'read_file', args: {} }];
        // An ordinary later planner row leaves a hole at the old tool result.
        history.push({ step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Earlier result' });
        const { runtime } = await recovered(history);
        const pending = runtime.execute('hold', {}).catch(() => ({ success: false }));
        await vi.waitFor(() => expect(last()?.release).toBeDefined());
        const client = last();
        const id = (kind === 'foreign session' ? 'other-session' : session) + '/task-2';
        const log = pathToFileURL(path.join(home, '.gemini', 'antigravity-cli', 'brain', session,
          '.system_generated', 'tasks', kind === 'wrong log' ? 'task-3.log' : 'task-2.log')).href;
        if (kind === 'cancellation') client.row('SYSTEM_MESSAGE', NOTIFICATION_PREFIX
          + '[Message] timestamp=2026-01-01T00:00:00Z sender=' + id + ' priority=MESSAGE_PRIORITY_LOW content=Task id "'
          + id + '" was canceled with result:\nTool execution was canceled\nLog: ' + log + '\n</SYSTEM_MESSAGE>', 'SYSTEM');
        else completion(client, { id, log });
        if (kind === 'duplicate') completion(client, { id, log });
        client.finish(); client.release({ stopReason: 'end_turn' });
        expect((await pending).success).toBe(true);
        expect(client.prompts).toEqual(['hold']);
      });

    it.each(['restart', 'foreign append'] as const)('validates a late %s on a saved worker abort prefix', async kind => {
      const saved = unsettledHistory('running');
      const notice = { ...syntheticHistory().at(-1)!, step_index: 3 };
      if (kind === 'foreign append') notice.content = 'Unattributed new work';
      const { runtime } = await recovered([...saved, notice], saved);
      if (kind === 'restart') {
        expect((await runtime.execute('fresh objective', {})).success).toBe(true);
        expect(last().prompts).toEqual(['fresh objective']);
      } else {
        await expect(runtime.execute('refused', {})).rejects.toThrow('session-load');
        expect(native.clients).toHaveLength(0);
      }
    });

    it('denies a native attempt to run an archived planner call whose receipt was missing', async () => {
      const { runtime } = await recovered(unsettledHistory('running').slice(0, 2));
      const pending = runtime.execute('hold', {}).catch(() => ({ success: false }));
      await vi.waitFor(() => expect(last()?.release).toBeDefined());
      const client = last();
      expect(client.hook('PreToolUse', { stepIdx: 2, toolCall: { id: 'old', name: 'run_command', args: {} } }).decision).toBe('deny');
      client.finish(); client.release({ stopReason: 'end_turn' });
      expect((await pending).success).toBe(false);
    });

    it('rejects native work that starts during load before any assignment is dispatched', async () => {
      const { runtime } = await recovered(unsettledHistory('denied kill'));
      await runtime.start();
      const client = last();
      expect(client.hook('PreInvocation', { initialNumSteps: client.cursor })).toEqual({ terminationBehavior: 'terminate' });
      expect(client.hook('PreToolUse', { stepIdx: client.cursor, toolCall: { id: 'late', name: 'run_command', args: {} } }))
        .toEqual({ decision: 'deny', reason: 'AGY worker has no active assignment.' });
      expect(runtime.blocked).toContain('outside its assigned objective');
      expect(runtime.reusable).toBe(false);
      await expect(runtime.execute('new objective', {})).rejects.toThrow();
      expect(client.prompts).toEqual([]);
    });

    it.each(['list', 'status', 'kill'])('denies current %s management of previous assignment tasks', async action => {
      const { runtime } = await recovered(unsettledHistory('running'));
      const pending = runtime.execute('hold', {}).catch(() => ({ success: false }));
      await vi.waitFor(() => expect(last()?.release).toBeDefined());
      const client = last();
      const args: Record<string, string> = { Action: action };
      if (action !== 'list') args.TaskId = session + '/task-2';
      expect(manageCommand(client, args).decision.decision).toBe('deny');
      client.finish(); client.release({ stopReason: 'end_turn' });
      expect((await pending).success).toBe(true);
      expect(runtime.reusable).toBe(false);
    });

    it('rejects a changed saved prefix when a verified abort boundary is also supplied', async () => {
      const history = unsettledHistory('running');
      const { runtime } = await recovered(history);
      (runtime as any).options.workerHistory = { count: history.length, lastStep: history.length - 1, digest: '0'.repeat(64) };
      await expect(runtime.start()).rejects.toThrow();
      expect(native.clients.at(-1)?.prompts ?? []).toEqual([]);
    });
  });
  it('serializes confirmed mode controls with prompts and schedule admission', async () => {
    const { runtime } = initialRuntime(); await runtime.start();
    let release!: () => void; native.settingWait = new Promise(resolve => { release = resolve; });
    const changing = runtime.changeSettings({ mode: 'plan' });
    await vi.waitFor(() => expect(last().controls.at(-1)).toEqual(['mode', 'plan']));
    await expect(runtime.execute('overlap', {})).rejects.toThrow('active');
    await expect(runtime.withOperation('overlap', () => true, async () => undefined, false)).rejects.toThrow('settings');
    release(); await changing; expect(last().mode).toBe('plan'); expect(last().token).toBeUndefined();
    await runtime.execute('after control', {}); expect(last().prompts).toEqual(['after control']);
  });
  it('projects worker ERROR as failure even when ACP ends normally', async () => {
    const { runtime } = initialRuntime({ worker: true }); await runtime.start();
    const client = last(); client.prompt = async () => {
      client.hook('PreInvocation', { initialNumSteps: 0 });
      client.hook('PostInvocation'); client.hook('Stop', { terminationReason: 'ERROR', error: 'Synthetic native failure' });
      return { stopReason: 'end_turn' };
    };
    expect(await runtime.execute('worker task', {})).toMatchObject({ success: false, error: 'AGY native turn failed.' });
  });
  it('rejects malformed image input before startup and leaves the next turn usable', async () => {
    const { runtime } = initialRuntime({ worker: true });
    const count = native.clients.length;
    for (const data of ['', '!!!!', 'AA=A', imageSamples['image/png'] + '\n', Buffer.from('unknown').toString('base64')]) {
      await expect(runtime.execute('never send alone', { attachments: [{ type: 'image', data, mimeType: 'image/png' }] }))
        .rejects.toThrow('Invalid image attachment');
    }
    expect(native.clients).toHaveLength(count);
    expect((await runtime.execute('next', {})).success).toBe(true);
    expect(last().prompts).toEqual(['next']);
  });

  it('rejects invalid images on a live host without fencing or dispatching a partial turn', async () => {
    const { runtime } = initialRuntime({ worker: true });
    expect((await runtime.execute('first', {})).success).toBe(true);
    const client = last(); const prompt = vi.spyOn(client, 'prompt');
    await expect(runtime.execute('never send alone', { attachments: [
      { type: 'image', data: imageSamples['image/png'], mimeType: 'image/png' },
      { type: 'image', data: '!!!!', mimeType: 'image/png' },
    ] })).rejects.toThrow('Invalid image attachment');
    expect(prompt).not.toHaveBeenCalled();
    expect(runtime.blocked).toBeUndefined();
    expect((await runtime.execute('next', {})).success).toBe(true);
    expect(last()).toBe(client);
    expect(client.prompts).toEqual(['first', 'next']);
  });

  it.each([false, true])('forwards image blocks exactly once on main/worker chat (worker=%s)', async worker => {
    const { runtime } = initialRuntime({ worker }); await runtime.start(); const client = last();
    const prompt = vi.spyOn(client, 'prompt'); const stream = vi.fn(), activity = vi.fn();
    await runtime.execute('image task', { onStream: stream, onActivity: activity,
      attachments: [{ type: 'image', data: imageSamples['image/jpeg'], mimeType: 'image/png' },
        { type: 'image', data: imageSamples['image/png'], mimeType: 'image/png' }] });
    expect(prompt.mock.calls[0][1]).toEqual([{ type: 'text', text: 'image task' },
      { type: 'image', data: imageSamples['image/jpeg'], mimeType: 'image/jpeg' },
      { type: 'image', data: imageSamples['image/png'], mimeType: 'image/png' }]);
    expect(stream).toHaveBeenCalledOnce(); expect(activity).toHaveBeenCalled();
  });

  it('allows a human follow-up after cancellation despite an unfinished diagnostic row', async () => {
    const { runtime } = initialRuntime(); const pending = runtime.execute('hold', {});
    await vi.waitFor(() => expect(last()?.release).toBeDefined());
    const client = last(); client.row('GENERIC', 'Synthetic unfinished native tool', 'MODEL', 'RUNNING');
    client.hook('PostToolUse'); expect(runtime.reusable).toBe(false);
    await runtime.abort(); expect((await pending).success).toBe(false);
    expect(runtime.blocked).toBeUndefined();
    await expect(runtime.execute('explicit human', { agyHumanMessage: true })).resolves.toMatchObject({ success: true });
    expect(client.prompts).toEqual(['hold', 'explicit human']);
  });

  it('does not clear an earlier invalid hook boundary when cancellation later confirms', async () => {
    const { runtime } = initialRuntime(); const pending = runtime.execute('hold', {});
    await vi.waitFor(() => expect(last()?.release).toBeDefined());
    last().hook('PostInvocation', { invocationNum: 99 });
    await runtime.abort(); expect((await pending).success).toBe(false);
    await expect(runtime.execute('refused successor', {})).rejects.toThrow('invalid or incomplete');
    expect(last().prompts).toEqual(['hold']);
  });

});

vi.mock('../../src/delegation/OwnershipRuntime', async load => {
  const actual = await load<typeof import('../../src/delegation/OwnershipRuntime')>();
  const { syntheticOwnershipRuntime } = await import('../delegation/syntheticOwnershipRuntime');
  return syntheticOwnershipRuntime(actual);
});
describe('review regressions through the AGY executor and runtime', () => {
  it('opens fresh ACP after explicit main clear of a crash-left owned overlay', async () => {
    const pointer = path.join(home, '.remote-cli', 'agy-sessions', 'synthetic-thread.json');
    await fs.writeFile(pointer, JSON.stringify({ id: 'synthetic-old-main', transport: 'acp', retired: false }));
    const threadHome = path.join(home, '.remote-cli', 'agy-homes', 'synthetic-thread');
    await fs.mkdir(threadHome, { recursive: true }); await crashAgyOverlay(threadHome);
    executor = make(); native.realHooks = true;
    await expect(executor.execute('refused before clear')).rejects.toThrow('explicit /clear');
    await executor.resetContext(); expect((await executor.execute('fresh task')).success).toBe(true);
    expect(last().prompts).toEqual(['fresh task']); expect(executor.getSessionId()).toBe('synthetic-session');
    expect(await fs.readdir(pointer + '.detached-acp')).toHaveLength(1);
  });
  it.each(['schedule', 'manage_task', 'missed-hook'])('cannot persist reusable worker proof after %s followed by DONE and Stop success', async name => {
    executor = new AgyExecutor(new DirectoryGuard([cwd]), { threadId: 'synthetic-thread', initialWorkingDirectory: cwd, delegationWorker: true });
    const pending = executor.execute('hold');
    await vi.waitFor(() => expect(last()?.prompts).toContain('hold'));
    const client = last(), step = client.cursor++;
    if (name !== 'missed-hook') expect(client.hook('PreToolUse', { stepIdx: step, toolCall: { id: 'synthetic-call', name, args: {} } }).decision).toBe('deny');
    client.row('GENERIC', `Tool is running as a background task with task id: ${client.session}/task-${step}\nTask Description: synthetic timer\nTask logs are available at: file://synthetic/log`, 'MODEL', 'DONE', step);
    client.finish(); client.release({ stopReason: 'end_turn' });
    await expect(pending).resolves.toMatchObject({ success: true });
    await expect(executor.configureManagedTools()).resolves.toBeUndefined(); // identical configuration does no reconnect
    expect((executor as any).acp.reusable).toBe(false);
    await expect(executor.setModel('synthetic-next')).resolves.toMatchObject({ success: true });
    await expect(executor.execute('next task')).resolves.toMatchObject({ success: true });
    await executor.destroy();
    const pointer = path.join(home, '.remote-cli', 'agy-sessions', 'synthetic-thread.json');
    expect(JSON.parse(await fs.readFile(pointer + '.worker-policy', 'utf8'))).toMatchObject({ policy: 'hook-denial-v2', settled: false, closed: true });
    executor = new AgyExecutor(new DirectoryGuard([cwd]), { threadId: 'synthetic-thread', initialWorkingDirectory: cwd, delegationWorker: true });
    await expect(executor.execute('unsafe load')).rejects.toThrow('explicit /clear'); expect(native.clients).toHaveLength(1);
    await executor.resetContext(); expect((await executor.execute('fresh after clear')).success).toBe(true);
  });
  it('defers controlled reconnect of a main host after a denied native tool', async () => {
    const pending = executor.execute('hold'); await vi.waitFor(() => expect(last()?.prompts).toContain('hold'));
    expect(last().hook('PreToolUse', { stepIdx: 0, toolCall: { id: 'synthetic-deny', name: 'schedule', args: {} } }).decision).toBe('deny');
    last().finish(); last().release({ stopReason: 'end_turn' });
    await expect(pending).resolves.toMatchObject({ success: true });
    await expect(executor.configureManagedTools({ url: 'http://127.0.0.1:1', token: 'synthetic-next' })).resolves.toBeUndefined();
    expect(executor.hasDeferredManagedTools()).toBe(true);
    expect(native.clients).toHaveLength(1);
  });
  it.each(['setModel', 'setEffort'] as const)('releases closed startup reached through %s and guides later cold settings to resume first', async method => {
    native.settingFailure = true;
    await expect(executor[method](method === 'setModel' ? 'synthetic-model' : 'high')).rejects.toThrow('stage=session-settings');
    native.settingFailure = false;
    await expect(executor.setModel('synthetic-model')).rejects.toThrow('Send a normal message in this AGY thread to resume the saved conversation before changing settings, then retry.');
    await expect(executor.setEffort('high')).rejects.toThrow('Send a normal message in this AGY thread to resume the saved conversation before changing settings, then retry.');
    expect(native.clients).toHaveLength(1);
  });
  it('does not advertise destructive settings recovery while a confirmed control is in flight', async () => {
    await executor.execute('first'); let release!: () => void; native.settingWait = new Promise(resolve => { release = resolve; });
    const pending = executor.setModel('synthetic-next'); await vi.waitFor(() => expect(last().controls.at(-1)).toEqual(['model', 'synthetic-next']));
    expect(executor.hasPendingSettingsChange()).toBe(false); expect(executor.isBusy()).toBe(true);
    await expect(executor.resetContext()).rejects.toThrow('pending'); release(); await pending;
  });

  it('admits ordinary follow-up through a changed scheduling bridge after fresh live tool failure with delegation off', async () => {
    const threads = await ThreadManager.initialize(home);
    const threadId = threads.getDefaultThread().id;
    await threads.updateThread(threadId, { workingDirectory: cwd, delegation: false });
    const guard = new DirectoryGuard([cwd]), config = { type: 'agy' as const };
    const pool = new ThreadExecutorPool(threads, guard, config), send = vi.fn();
    const handler = new MessageHandler({ send, trackTask: vi.fn(), isConnected: () => true } as any,
      pool, threads, guard, { get: (key: string) => key === 'executor' ? config : undefined, getConfigDir: () => home } as any);
    const command = (content: string, messageId: string) => handler.handleMessage({ type: 'command', threadId, messageId,
      openId: 'synthetic-owner', content, timestamp: Date.now() });
    try {
      const turn = command('hold', 'first');
      await vi.waitFor(() => expect(last()?.release).toBeTypeOf('function'));
      const client = last();
      const args = { Path: path.join(cwd, 'synthetic-file') };
      client.row('PLANNER_RESPONSE', ''); client.rows.at(-1).tool_calls = [{ name: 'read_file', args }];
      const payload = { stepIdx: client.cursor++, toolCall: { id: 'synthetic-read', name: 'read_file', args } };
      expect(client.hook('PreToolUse', payload).decision).toBe('allow');
      client.hook('PostToolUse', { ...payload, error: 'Synthetic native failure' });
      client.row('GENERIC', 'Encountered error in step execution: Synthetic native failure', 'MODEL', 'ERROR', payload.stepIdx);
      client.hook('PostInvocation'); client.hook('PreInvocation', { initialNumSteps: client.cursor });
      client.finish(); client.release({ stopReason: 'end_turn' });
      await turn;
      // Recreate only the test bridge; the native host and session stay live.
      (handler as any).detachDelegationBridge(threadId);
      await command('ordinary next request', 'next');
      expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'response', messageId: 'next', success: true }));
      expect(last()).toBe(client);
      expect(pool.getExecutor(threadId).hasDeferredManagedTools?.()).toBe(true);
      expect(client.prompts).toEqual([expect.stringContaining('hold'), expect.stringContaining('ordinary next request')]);
    } finally { await handler.destroy(); }
  });

  it('routes /abort and confirms /model on the same live AGY conversation with incomplete tool history', async () => {
    const threads = await ThreadManager.initialize(home);
    const threadId = threads.getDefaultThread().id;
    await threads.updateThread(threadId, { workingDirectory: cwd, delegation: false });
    const guard = new DirectoryGuard([cwd]);
    const config = { type: 'agy' as const };
    const pool = new ThreadExecutorPool(threads, guard, config);
    const send = vi.fn();
    const handler = new MessageHandler({ send, trackTask: vi.fn(), isConnected: () => true } as any,
      pool, threads, guard, { get: (key: string) => key === 'executor' ? config : undefined, getConfigDir: () => home } as any);
    const command = (content: string, messageId: string) => handler.handleMessage({
      type: 'command', threadId, messageId, openId: 'synthetic-owner', content, timestamp: Date.now(),
    });
    const turn = command('hold', 'foreground');
    try {
      await vi.waitFor(() => {
        const response = send.mock.calls.find(([message]) => message.type === 'response' && message.messageId === 'foreground');
        expect(response?.[0].error).toBeUndefined();
        expect(last()?.release).toBeTypeOf('function');
      });
      expect(pool.getExecutor(threadId).isBusy?.()).toBe(true);
      expect(last().controls).toEqual([]);
      const client = last();
      const session = pool.getExecutor(threadId).getSessionId?.();
      client.row('PLANNER_RESPONSE', '');
      client.rows.at(-1).tool_calls = [{ name: 'run_command', args: {} }];
      client.row('GENERIC', 'Synthetic outstanding command', 'MODEL', 'RUNNING');
      client.row('GENERIC', 'Encountered error in step execution: synthetic failure', 'MODEL', 'ERROR');
      client.hook('PostInvocation');
      await command('/abort', 'abort');
      expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'response', messageId: 'abort',
        openId: 'synthetic-owner', threadId, success: true, output: expect.stringContaining('AGY foreground cancelled') }));
      expect(last().cancelled).toBe(true);
      await turn;
      await command('/model synthetic-next', 'model');
      expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'response', messageId: 'model',
        success: true, output: expect.stringContaining('AGY model confirmed: synthetic-next') }));
      expect(threads.getThread(threadId)?.models?.agy).toBe('synthetic-next');
      expect(pool.getExecutor(threadId).getSessionId?.()).toBe(session);
      expect(client.controls).toEqual([['model', 'synthetic-next']]);
      expect(client.prompts).toEqual([expect.stringMatching(/(?:^|\n)hold$/)]);
    } finally {
      last()?.release?.({ stopReason: 'cancelled' });
      await turn;
      await handler.destroy();
    }
  });
});

describe('AGY review persistence at idle boundaries', () => {
  it.each(['prompt', 'settings'] as const)('keeps worker exit proof separate from a missing allocation receipt during %s startup', async entry => {
    executor = new AgyExecutor(new DirectoryGuard([cwd]), {
      threadId: 'delegate-lane-00000000-0000-4000-8000-000000000002',
      initialWorkingDirectory: cwd, delegationWorker: true,
    });
    const capture = vi.fn(async () => {});
    const captureFailure = vi.fn(async () => {});
    executor.observeNativeSessionCreation(capture, captureFailure);
    native.sessionId = '';
    const start = entry === 'prompt' ? executor.execute('must not dispatch') : executor.setEffort('high');
    await expect(start).rejects.toThrow('session-create');
    expect(capture).not.toHaveBeenCalled();
    expect(captureFailure).toHaveBeenCalledOnce();
    expect(last().prompts).toEqual([]);

    // Transport closure must not erase the original group's ownership evidence.
    native.exitConfirmed = false;
    await expect(executor.waitForManagedProcessGroupExit()).rejects.toThrow();
    native.exitConfirmed = true;
    await executor.destroy();
    await expect(executor.waitForManagedProcessGroupExit()).resolves.toBeUndefined();
    await expect(executor.resetContext()).resolves.toBeUndefined();
    expect(captureFailure).toHaveBeenCalledOnce();
    expect(native.clients).toHaveLength(1);
    expect(last().prompts).toEqual([]);
  });
  it('invalidates a settled worker proof immediately on an idle denial', async () => {
    executor = new AgyExecutor(new DirectoryGuard([cwd]), { threadId: 'synthetic-thread', initialWorkingDirectory: cwd, delegationWorker: true });
    await executor.execute('clean task');
    const pointer = path.join(home, '.remote-cli', 'agy-sessions', 'synthetic-thread.json.worker-policy');
    expect(JSON.parse(await fs.readFile(pointer, 'utf8')).settled).toBe(true);
    last().hook('PreToolUse', { stepIdx: last().cursor++, toolCall: { id: 'idle-call', name: 'manage_task', args: {} } });
    expect(JSON.parse(await fs.readFile(pointer, 'utf8')).settled).toBe(false);
    await executor.destroy(); expect(JSON.parse(await fs.readFile(pointer, 'utf8'))).toMatchObject({ settled: false, closed: true });
  });
  it('allows retry after a failed native allocation without a sticky marker refusal', async () => {
    native.sessionId = '';
    await expect(executor.setModel('synthetic-model')).rejects.toThrow('stage=session-create');
    await expect(executor.setEffort('high')).rejects.toThrow('stage=session-create');
    await expect(executor.resetContext()).resolves.toBeUndefined();
    expect(native.clients).toHaveLength(2);
  });
});

it('lets owned restoration resolve a missing config directory before HOME relinking on fresh startup', async () => {
  const shared = path.join(home, '.gemini', 'config'); await fs.mkdir(shared, { recursive: true });
  await fs.writeFile(path.join(shared, 'hooks.json'), '{}');
  const threadHome = path.join(home, '.remote-cli', 'agy-homes', 'synthetic-thread');
  await fs.mkdir(path.join(threadHome, '.gemini'), { recursive: true });
  await fs.symlink(shared, path.join(threadHome, '.gemini', 'config'), process.platform === 'win32' ? 'junction' : 'dir');
  await crashAgyOverlay(threadHome, { crashRename: 3 });
  await expect(fs.lstat(path.join(threadHome, '.gemini', 'config'))).rejects.toMatchObject({ code: 'ENOENT' });
  executor = make(); native.realHooks = true;
  expect((await executor.execute('fresh startup')).success).toBe(true);
  await executor.destroy();
  expect((await fs.lstat(path.join(threadHome, '.gemini', 'config'))).isSymbolicLink()).toBe(true);
  expect(await fs.readFile(path.join(shared, 'hooks.json'), 'utf8')).toBe('{}');
});
