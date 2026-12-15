import { imageSamples } from '../fixtures/imageSamples';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import fsp from 'fs/promises';
import os from 'os';
import path from 'path';
import { AcpResponseError, type AcpEventCallbacks, type AcpSessionSetup } from '../../src/executor/acp/AcpClient';
import { AgyAcpRuntime } from '../../src/executor/agy/AgyAcpRuntime';
import { AgyExecutor } from '../../src/executor/AgyExecutor';
import { MessageHandler } from '../../src/client/MessageHandler';
import { DirectoryGuard } from '../../src/security/DirectoryGuard';
import { settingsFailureReason } from '../../src/settings/SettingsFailure';
import { SettingsService } from '../../src/settings/SettingsService';
import { inspectAgyDeletion } from '../../src/thread/DetachedAgyDeletion';
import { ThreadExecutorPool } from '../../src/thread/ThreadExecutorPool';
import { ThreadManager } from '../../src/thread/ThreadManager';
import type { TranscriptRecord } from '../../src/scheduling/agy/transcript';

const state = vi.hoisted(() => ({
  home: '',
  clients: [] as any[],
  accept: undefined as any,
  fault: undefined as any,
  sessionId: 'synthetic-r1-session',
  failNewSession: false,
  failLoadSession: false as false | 'error' | 'rpc',
  exitConfirmed: true,
  ignoreCancel: false,
  hangConfig: false,
  modelsOutput: undefined as Error | string | undefined,
  promptBehavior: 'normal' as 'normal' | 'stream-no-stop' | 'hold' | 'max-iterations' | 'max-iterations-max-tokens' | 'native-error' | 'tool-error',
}));

vi.mock('os', async importOriginal => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, homedir: () => state.home, default: { ...actual, homedir: () => state.home } };
});

vi.mock('child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    execFile: (...args: any[]) => {
      if (args[0] === 'agy' && Array.isArray(args[1]) && args[1][0] === 'models') {
        const callback = args.at(-1);
        if (typeof callback === 'function') {
          if (state.modelsOutput instanceof Error) callback(state.modelsOutput, '', state.modelsOutput.message);
          else callback(null, state.modelsOutput ?? '', '');
        }
        return {} as any;
      }
      return (actual.execFile as any)(...args);
    },
    execFileSync: (...args: Parameters<typeof actual.execFileSync>) => {
      if (args[0] === 'agy' && Array.isArray(args[1]) && args[1][0] === 'models') {
        if (state.modelsOutput instanceof Error) throw state.modelsOutput;
        return state.modelsOutput ?? '';
      }
      return actual.execFileSync(...args);
    },
  };
});

vi.mock('../../src/native/NativeBindings', () => ({
  nativeBindings: () => ({ readChunk: () => {}, openOutputChild: () => {} }),
}));

vi.mock('../../src/scheduling/agy/AgyHookRelay', () => ({
  readAgyScheduleTranscript: async () => [],
  installAgyScheduleHooks: async () => Object.assign(async () => {}, { run: (cb: () => unknown) => cb() }),
  AgyHookRelay: class {
    constructor(_home: string, accept: any, fault: any) { state.accept = accept; state.fault = fault; }
    async start() { return { url: 'http://127.0.0.1:1/hook', token: 'synthetic-token' }; }
    bindSession() {}
    async readCheckpointTranscript() { return []; }
    async confirmsTerminal() { return true; }
    async close() {}
  },
}));

vi.mock('../../src/executor/acp/AcpClient', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/executor/acp/AcpClient')>(),
  AcpClient: class {
    session = state.sessionId;
    token: object | undefined = {};
    cursor = 0;
    rows: TranscriptRecord[] = [];
    prompts: string[] = [];
    closed = false;
    cancelled = false;
    model = 'synthetic-default';
    thought = 'low';
    mode = 'default';
    nextReqId = 1;
    release?: (value: { stopReason: string }) => void;
    rejectPendingPrompt?: (error: Error) => void;
    emitLateConfigResponse?: () => void;
    exited: Promise<void>;
    onExit!: () => void;

    constructor(
      public command: string,
      public args: string[],
      public cwd: string,
      public callbacks: AcpEventCallbacks,
      _managed: boolean,
      public launch: any,
    ) {
      state.clients.push(this);
      this.exited = new Promise(resolve => { this.onExit = resolve; });
    }

    async initialize() { return { agentInfo: { name: 'Antigravity ACP Server', version: '1.5.31' } }; }
    state() {
      return {
        sessionId: this.session,
        configOptions: [
          { id: 'model', category: 'model', type: 'select', currentValue: this.model },
          { id: 'thought_level', category: 'thought_level', type: 'select', currentValue: this.thought },
          { id: 'mode', category: 'mode', type: 'select', currentValue: this.mode },
        ],
      };
    }
    async configure(configId: string, value: string, trackDisposition = false) {
      const reqId = this.nextReqId++;
      if (trackDisposition) this.callbacks.onRequestDisposition?.(reqId, 'session/set_config_option', 'sent');
      if (state.hangConfig) {
        this.emitLateConfigResponse = () => {
          this.emitLateConfigResponse = undefined;
          if (!this.closed) this.callbacks.onRequestDisposition?.(reqId, 'session/set_config_option', 'response');
        };
        await new Promise<void>((_resolve, reject) => {
          setTimeout(() => reject(new Error('ACP request session/set_config_option timed out after 10000ms')), 10_000);
        });
      }
      if (configId === 'model') this.model = value;
      if (configId === 'thought_level') this.thought = value;
      if (configId === 'mode') this.mode = value;
      if (trackDisposition) this.callbacks.onRequestDisposition?.(reqId, 'session/set_config_option', 'response');
      return this.state();
    }
    async newSessionWithSetup(_cwd: string, _servers: unknown, setup?: AcpSessionSetup) {
      if (state.failNewSession) throw new Error('Synthetic session/new failure');
      this.token = undefined;
      const s = this.state();
      await setup?.(s, (id, value) => this.configure(id, value));
      this.token = {};
      return s;
    }
    async loadSessionWithSetup(id: string, _cwd: string, _servers: unknown, setup: AcpSessionSetup) {
      if (state.failLoadSession === 'rpc') throw new AcpResponseError(-32603, 'Synthetic session/load RPC failure');
      if (state.failLoadSession) throw new Error('Synthetic session/load failure');
      this.session = id;
      this.token = undefined;
      const s = this.state();
      await setup(s, (key, value) => this.configure(key, value));
      return s;
    }
    async setConfigOption(_id: string, key: string, value: string) {
      this.token = undefined;
      return this.configure(key, value, true);
    }
    sessionAdmission(id: string) { return id === this.session ? this.token : undefined; }
    hook(event: string, extra: Record<string, unknown> = {}) {
      return state.accept?.(event, {
        conversationId: this.session,
        cwd: this.cwd,
        hookEventName: event,
        ...(['PreInvocation', 'PostInvocation'].includes(event) ? { invocationNum: 0, initialNumSteps: 0 } : {}),
        ...extra,
      }, this.rows);
    }
    async prompt(_id: string, blocks: any[]) {
      const reqId = this.nextReqId++;
      this.callbacks.onRequestDisposition?.(reqId, 'session/prompt', 'sent');
      const text = blocks[0].text;
      this.prompts.push(text);
      if (text === '/compact') {
        this.rows.push({ step_index: this.cursor++, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE',
          content: '<USER_REQUEST>\n/compact\n</USER_REQUEST>' });
        this.hook('PreInvocation', { initialNumSteps: this.cursor });
        this.rows.push({ step_index: this.cursor++, source: 'SYSTEM', type: 'CHECKPOINT', status: 'DONE', content: 'Synthetic summary' });
        this.hook('Stop', { terminationReason: 'TERMINAL_CUSTOM_HOOK', error: '', fullyIdle: true, continuationActive: false });
        this.callbacks.onRequestDisposition?.(reqId, 'session/prompt', 'response');
        return { stopReason: 'end_turn' };
      }
      this.hook('SessionStart');
      this.hook('PreInvocation', { initialNumSteps: this.cursor });
      if (state.promptBehavior === 'hold') {
        return new Promise<{ stopReason: string }>((resolve, reject) => {
          this.release = value => {
            this.release = undefined;
            this.rejectPendingPrompt = undefined;
            if (!this.closed) this.callbacks.onRequestDisposition?.(reqId, 'session/prompt', 'response');
            resolve(value);
          };
          this.rejectPendingPrompt = error => {
            this.release = undefined;
            this.rejectPendingPrompt = undefined;
            if (!this.closed) this.callbacks.onRequestDisposition?.(reqId, 'session/prompt', 'response');
            reject(error);
          };
        });
      }
      if (state.promptBehavior === 'stream-no-stop') {
        this.callbacks.onTextChunk?.({ type: 'text', text: `Streamed: ${text}` });
        this.callbacks.onRequestDisposition?.(reqId, 'session/prompt', 'response');
        return { stopReason: 'end_turn' };
      }
      if (state.promptBehavior === 'max-iterations' || state.promptBehavior === 'max-iterations-max-tokens') {
        this.rows.push({ step_index: this.cursor++, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Partial loop output' });
        this.hook('PostInvocation');
        this.hook('Stop', { terminationReason: 'MAX_ITERATIONS', error: '', fullyIdle: true, continuationActive: false });
        this.callbacks.onRequestDisposition?.(reqId, 'session/prompt', 'response');
        return { stopReason: state.promptBehavior === 'max-iterations' ? 'end_turn' : 'max_tokens' };
      }
      if (state.promptBehavior === 'native-error') {
        this.rows.push({ step_index: this.cursor++, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Error output' });
        this.hook('PostInvocation');
        this.hook('Stop', { terminationReason: 'ERROR', error: 'Synthetic provider failure', fullyIdle: true, continuationActive: false });
        this.callbacks.onRequestDisposition?.(reqId, 'session/prompt', 'response');
        return { stopReason: 'end_turn' };
      }
      if (state.promptBehavior === 'tool-error') {
        this.rows.push({ step_index: this.cursor++, source: 'MODEL', type: 'GENERIC', status: 'ERROR', content: 'Encountered error in step execution: synthetic tool failure' });
        this.rows.push({ step_index: this.cursor++, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Handled tool error' });
        this.hook('PostInvocation');
        this.hook('Stop', { terminationReason: 'NO_TOOL_CALL', error: '', fullyIdle: true, continuationActive: false });
        this.callbacks.onRequestDisposition?.(reqId, 'session/prompt', 'response');
        return { stopReason: 'end_turn' };
      }
      this.callbacks.onTextChunk?.({ type: 'text', text: `Reply: ${text}` });
      this.rows.push({ step_index: this.cursor++, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: `Reply: ${text}` });
      this.hook('PostInvocation');
      this.hook('Stop', { terminationReason: 'NO_TOOL_CALL', error: '', fullyIdle: true, continuationActive: false });
      this.callbacks.onRequestDisposition?.(reqId, 'session/prompt', 'response');
      return { stopReason: 'end_turn' };
    }
    sendCancel() {
      this.token = undefined;
      this.cancelled = true;
      if (!state.ignoreCancel) this.release?.({ stopReason: 'cancelled' });
    }
    destroy() {
      this.closed = true;
      this.token = undefined;
      this.release?.({ stopReason: 'cancelled' });
      this.onExit();
    }
    waitForExit() { return this.exited; }
    async waitForManagedProcessGroupExit() {
      if (!state.exitConfirmed) throw new Error('Synthetic group exit unconfirmed');
    }
  },
}));

let cwd: string;
const createdExecutors: AgyExecutor[] = [];
const createdRuntimes: AgyAcpRuntime[] = [];

function agyPointer(threadId: string): string {
  return path.join(state.home, '.remote-cli', 'agy-sessions', `${threadId}.json`);
}

function createAgyExecutor(threadId = 'r1-thread', extra: Record<string, unknown> = {}): AgyExecutor {
  const exec = new AgyExecutor(new DirectoryGuard([state.home]), {
    threadId,
    initialWorkingDirectory: cwd,
    ...extra,
  });
  createdExecutors.push(exec);
  return exec;
}

function makeHumanSource(originalMessageId = 'feishu-msg-1') {
  return {
    originalMessageId,
    createdAt: Date.now(),
    current: () => true,
    routeCurrent: () => true,
    routeKey: 'synthetic-route',
  };
}

function createRuntime(options: Partial<ConstructorParameters<typeof AgyAcpRuntime>[0]> = {}): AgyAcpRuntime {
  const threadHome = path.join(state.home, '.remote-cli', 'agy-homes', 'runtime-test');
  fs.mkdirSync(threadHome, { recursive: true });
  const rt = new AgyAcpRuntime({
    command: 'agy',
    home: threadHome,
    cwd,
    threadId: 'runtime-test',
    env: { ...process.env, HOME: threadHome },
    autoApprove: true,
    saveSession: () => {},
    ownedSessionClosed: () => {},
    retainScheduleOwner: () => {},
    ...options,
  });
  createdRuntimes.push(rt);
  return rt;
}

async function seedTranscript(agyHome: string, id: string): Promise<void> {
  const dbFile = path.join(agyHome, '.gemini', 'antigravity-cli', 'conversations', `${id}.db`);
  await fsp.mkdir(path.dirname(dbFile), { recursive: true });
  await fsp.writeFile(dbFile, 'synthetic-db');
  const logFile = path.join(agyHome, '.gemini', 'antigravity-cli', 'brain', id, '.system_generated', 'logs', 'transcript_full.jsonl');
  await fsp.mkdir(path.dirname(logFile), { recursive: true });
  await fsp.writeFile(logFile, JSON.stringify({ step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'saved' }) + '\n');
}

describe('AGY R1 recovery and resilience regressions', () => {
  beforeEach(async () => {
    const tmpBase = await fsp.realpath(os.tmpdir());
    state.home = await fsp.realpath(await fsp.mkdtemp(path.join(tmpBase, 'agy-r1-test-')));
    vi.stubEnv('HOME', state.home);
    vi.stubEnv('USERPROFILE', state.home);
    cwd = path.join(state.home, 'workspace');
    await fsp.mkdir(cwd, { recursive: true });
    state.clients = [];
    state.accept = undefined;
    state.fault = undefined;
    state.sessionId = 'synthetic-r1-session';
    state.failNewSession = false;
    state.failLoadSession = false;
    state.exitConfirmed = true;
    state.ignoreCancel = false;
    state.hangConfig = false;
    state.modelsOutput = undefined;
    state.promptBehavior = 'normal';
    createdExecutors.length = 0;
    createdRuntimes.length = 0;
  });

  afterEach(async () => {
    vi.useRealTimers();
    state.exitConfirmed = true;
    state.ignoreCancel = false;
    state.hangConfig = false;
    for (const rt of createdRuntimes) await rt.close().catch(() => {});
    for (const exec of createdExecutors) await exec.destroy().catch(() => {});
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await fsp.rm(state.home, { recursive: true, force: true });
  });

  describe('F06: non-main streamed output fallback and retained projection guard', () => {
    it.each([
      { label: 'worker turn', options: { worker: true }, executeOptions: {} },
      { label: 'host-scheduled turn', options: { hostScheduleChat: true }, executeOptions: { hostScheduleSessionId: 'synthetic-r1-session' } },
      { label: 'managed continuation turn', options: { hostScheduleChat: true }, executeOptions: {} },
    ])('preserves ACP streamed text on $label when hook Stop is absent and ACP returns end_turn', async ({ options, executeOptions }) => {
      state.promptBehavior = 'stream-no-stop';
      const rt = createRuntime(options);
      await rt.start();
      const result = await rt.execute('Check status', executeOptions);
      expect(result.success).toBe(true);
      expect(result.output).toBe('Streamed: Check status');
    });

    it('does not leak buffered ACP text when native schedules are retained', async () => {
      state.promptBehavior = 'stream-no-stop';
      const rt = createRuntime({ hostScheduleChat: true });
      await rt.start();
      (rt as any).retained = true;
      const result = await rt.execute('Check retained', {});
      expect(result.success).toBe(true);
      expect(result.output).toBeUndefined();
    });

    it('reports failure when Stop terminates with MAX_ITERATIONS on ACP end_turn while keeping a575fae1 scheduling, clean-checkpoint, resume, and worker settlement parity (C4)', async () => {
      // 1. Main hostScheduleChat: truthful success=false + hostScheduleAvailable=true + clean checkpoint sealed on close.
      const closedArgs: unknown[][] = [];
      const threadHome = path.join(state.home, '.remote-cli', 'agy-homes', 'runtime-test');
      await seedTranscript(threadHome, state.sessionId);
      state.promptBehavior = 'max-iterations';
      const rt = createRuntime({
        hostScheduleChat: true,
        ownedSessionClosed: (...args) => { closedArgs.push(args); },
      });
      await rt.start();
      const result = await rt.execute('Loop task', { agyHumanMessage: true });
      expect(result.success).toBe(false);
      expect(result.output).toBe('Partial loop output');
      expect(rt.hostScheduleAvailable).toBe(true);
      await rt.close();
      expect(closedArgs).toHaveLength(1);
      expect(closedArgs[0][1]).toMatch(/^[a-f0-9]{64}$/);

      // 2. Contrast: non-end_turn stopReason (max_tokens) does NOT settle hostScheduleAvailable or seal a clean checkpoint.
      const nonEndClosed: unknown[][] = [];
      state.promptBehavior = 'max-iterations-max-tokens';
      const rtNonEnd = createRuntime({
        hostScheduleChat: true,
        ownedSessionClosed: (...args) => { nonEndClosed.push(args); },
      });
      await rtNonEnd.start();
      const nonEndRes = await rtNonEnd.execute('Truncated loop task', { agyHumanMessage: true });
      expect(nonEndRes.success).toBe(false);
      expect(rtNonEnd.hostScheduleAvailable).toBe(false);
      await rtNonEnd.close();
      expect(nonEndClosed).toHaveLength(1);
      expect(nonEndClosed[0][1]).toBeUndefined();

      // 3. Managed worker: reports failure (no false worker success), calls settledPrompt(true) during execute (a575fae1 parity),
      //    and keeps workerFault=true so close() still revokes worker settlement and continuity.
      const settledCalls: boolean[] = [];
      const workerClosedCalls: unknown[][] = [];
      state.promptBehavior = 'max-iterations';
      const workerRt = createRuntime({
        worker: true,
        settledPrompt: settled => { settledCalls.push(settled); },
        workerClosed: (...args) => { workerClosedCalls.push(args); },
      });
      await workerRt.start();
      const workerRes = await workerRt.execute('Worker bounded loop', {});
      expect(workerRes.success).toBe(false);
      expect(settledCalls).toEqual([true]);
      await workerRt.close();
      expect(settledCalls).toEqual([true, false]);
      expect(workerClosedCalls).toEqual([[undefined, false]]);

      // 4. Cold resumeAgyChat hitting MAX_ITERATIONS + end_turn: returns success=false while keeping live runtime open.
      state.promptBehavior = 'normal';
      const exec = createAgyExecutor('c4-resume-max-iter');
      await exec.execute('Seed turn', { agyHumanMessage: true });
      const savedId = exec.getSessionId()!;
      await seedTranscript(path.join(state.home, '.remote-cli', 'agy-homes', 'c4-resume-max-iter'), savedId);
      state.clients.at(-1).onExit();
      await Promise.resolve();
      await exec.destroy();

      const reloaded = createAgyExecutor('c4-resume-max-iter');
      state.promptBehavior = 'max-iterations';
      const resumeRes = await reloaded.resumeAgyChat('Resume hitting max iterations', {}, makeHumanSource('c4-resume-msg'));
      expect(resumeRes.success).toBe(false);
      expect(state.clients.at(-1).closed).toBe(false);
      expect(reloaded.isProcessRunning()).toBe(true);
    });

    it('reports failure when Stop terminates with ERROR even on ACP end_turn and keeps confirmedHostScheduleFailure parity (C4)', async () => {
      state.promptBehavior = 'native-error';
      const rt = createRuntime({ hostScheduleChat: true });
      await rt.start();
      const result = await rt.execute('Failing native turn', { hostScheduleSessionId: state.sessionId });
      expect(result.success).toBe(false);
      expect(result.error).toContain('Synthetic provider failure');
      expect(result.confirmedHostScheduleFailure).toBe(true);
      expect(rt.hostScheduleAvailable).toBe(true);
    });
  });

  describe('F04 & C3: late native replies stay on live host; explicit /abort retires unsettled timeout; child-exit cleanup', () => {
    it('keeps live host open after 5s cancel timeout so late cancel success or RPC error clears busy and admits attachments without cold resume (C3)', async () => {
      vi.useFakeTimers();
      for (const lateKind of ['cancelled', 'rpc-error'] as const) {
        const exec = createAgyExecutor(`c3-late-cancel-${lateKind}`);
        await exec.execute('Initial turn', { agyHumanMessage: true });
        const client = state.clients.at(-1);

        state.promptBehavior = 'hold';
        state.ignoreCancel = true;
        const pending = exec.execute('Slow cancel turn', { agyHumanMessage: true });
        const rejected = expect(pending).rejects.toThrow('unconfirmed');
        await vi.waitFor(() => expect(client.prompts).toHaveLength(2));

        // Normal foreground abort sends ACP cancel without closing the host.
        expect(await exec.abort('cancelled')).toBe(true);
        await vi.advanceTimersByTimeAsync(5000);
        await rejected;

        // No automatic forced retirement at the 5s local cancel deadline.
        expect(client.closed).toBe(false);
        expect(exec.isBusy()).toBe(true);
        expect(exec.hasUncertainShutdown()).toBe(false);
        // Automatic timed_out abort never triggers unsettled retirement.
        expect(await exec.abort('timed_out')).toBe(false);
        expect(client.closed).toBe(false);
        await expect(exec.execute('Overlapping blocked while unsettled', { agyHumanMessage: true })).rejects.toThrow('busy');

        // Late native reply arrives at t > 5s on the SAME live host.
        if (lateKind === 'cancelled') client.release?.({ stopReason: 'cancelled' });
        else client.rejectPendingPrompt?.(new AcpResponseError(-32000, 'Synthetic late cancel RPC rejection'));
        for (let tick = 0; tick < 6; tick++) await Promise.resolve();

        expect(exec.isBusy()).toBe(false);
        expect(client.closed).toBe(false);
        expect(exec.needsAgyHumanRecovery(`late-cancel-${lateKind}`)).toBe(false);

        // Next turn WITH attachments succeeds on the SAME live host (not newly refused by cold-resume!).
        state.promptBehavior = 'normal';
        state.ignoreCancel = false;
        const countBefore = state.clients.length;
        const withAttachment = await exec.execute('Inspect attached image', {
          agyHumanMessage: true,
          attachments: [{ type: 'image', data: imageSamples['image/png'], mimeType: 'image/png' }],
        });
        expect(withAttachment.success).toBe(true);
        expect(state.clients).toHaveLength(countBefore);
        await expect(exec.setEffort('high')).resolves.toMatchObject({ success: true });
      }
    });

    it('settles normally without retiring when cancel response arrives before the 5s timeout', async () => {
      vi.useFakeTimers();
      const exec = createAgyExecutor('cancel-before-5s');
      await exec.execute('Initial turn', { agyHumanMessage: true });

      state.promptBehavior = 'hold';
      state.ignoreCancel = true;
      const pending = exec.execute('Slow cancel turn', { agyHumanMessage: true });
      await vi.waitFor(() => expect(state.clients[0].prompts).toHaveLength(2));

      expect(await exec.abort()).toBe(true);
      await vi.advanceTimersByTimeAsync(2000);
      state.clients[0].release?.({ stopReason: 'cancelled' });
      const cancelled = await pending;
      expect(cancelled.success).toBe(false);
      expect(state.clients[0].closed).toBe(false);
      expect(exec.isBusy()).toBe(false);

      state.promptBehavior = 'normal';
      const next = await exec.execute('Follow-up on same live host', { agyHumanMessage: true });
      expect(next.success).toBe(true);
      expect(state.clients).toHaveLength(1);
    });

    it('keeps live host open after 10s set_config_option timeout so late native reply clears busy and admits attachments/settings on same runtime (C3)', async () => {
      vi.useFakeTimers();
      const exec = createAgyExecutor('c3-late-control');
      await exec.execute('Initial turn', { agyHumanMessage: true });
      const client = state.clients.at(-1);

      state.hangConfig = true;
      const modelChange = exec.setModel('synthetic-slow-model');
      const rejected = expect(modelChange).rejects.toThrow('could not be confirmed');
      await vi.advanceTimersByTimeAsync(10_000);
      await rejected;

      // No automatic retirement at the 10s control deadline; remains busy while unsettled.
      expect(client.closed).toBe(false);
      expect(exec.isBusy()).toBe(true);
      expect(exec.hasUncertainShutdown()).toBe(false);
      expect(await exec.abort('timed_out')).toBe(false);
      expect(client.closed).toBe(false);

      // Late native response (success or RPC rejection) arrives and clears disposition.
      client.emitLateConfigResponse?.();
      expect(exec.isBusy()).toBe(false);
      expect(client.closed).toBe(false);
      expect(exec.needsAgyHumanRecovery('late-control-msg')).toBe(false);

      // Follow-up chat WITH attachment and subsequent settings continue on the SAME live runtime.
      state.hangConfig = false;
      const countBefore = state.clients.length;
      const withAttachment = await exec.execute('Message with attachment after late control', {
        agyHumanMessage: true,
        attachments: [{ type: 'image', data: imageSamples['image/png'], mimeType: 'image/png' }],
      });
      expect(withAttachment.success).toBe(true);
      expect(state.clients).toHaveLength(countBefore);
      await expect(exec.setEffort('high')).resolves.toMatchObject({ success: true });
    });

    it('retires hung unsettled cancel (>5s) or control (>10s) ONLY on explicit /abort, keeps close failure attached/retryable, and enforces cold resume fence (C3)', async () => {
      vi.useFakeTimers();

      // 1. Hung cancel (>5s): explicit /abort closes with failed close retry, then cold-resumes same session.
      const execCancel = createAgyExecutor('c3-explicit-abort-cancel');
      await execCancel.execute('Initial turn', { agyHumanMessage: true });
      const cancelId = execCancel.getSessionId()!;
      await seedTranscript(path.join(state.home, '.remote-cli', 'agy-homes', 'c3-explicit-abort-cancel'), cancelId);
      const cancelClient = state.clients.at(-1);

      state.promptBehavior = 'hold';
      state.ignoreCancel = true;
      state.exitConfirmed = false;
      const stuck = execCancel.execute('Hung turn', { agyHumanMessage: true });
      const stuckSettled = expect(stuck).rejects.toThrow('unconfirmed');
      await vi.waitFor(() => expect(cancelClient.prompts).toHaveLength(2));

      expect(await execCancel.abort('cancelled')).toBe(true);
      await vi.advanceTimersByTimeAsync(5000);
      await stuckSettled;
      expect(cancelClient.closed).toBe(false);
      expect(execCancel.isBusy()).toBe(true);
      expect(execCancel.hasUncertainShutdown()).toBe(false);

      // Explicit /abort while exitConfirmed=false keeps runtime attached and shutdownUncertain=true.
      expect(await execCancel.abort('cancelled')).toBe(false);
      expect(execCancel.hasUncertainShutdown()).toBe(true);
      expect(execCancel.isBusy()).toBe(true);
      await expect(execCancel.execute('Blocked overlapping execute')).rejects.toThrow();

      // Retry explicit /abort after exit confirms: closes cleanly and enforces cold resume fence.
      state.exitConfirmed = true;
      expect(await execCancel.abort('cancelled')).toBe(true);
      expect(execCancel.hasUncertainShutdown()).toBe(false);
      expect(execCancel.isBusy()).toBe(false);
      expect(cancelClient.closed).toBe(true);
      expect(execCancel.needsAgyHumanRecovery('c3-cancel-cold')).toBe(true);

      state.promptBehavior = 'normal';
      state.ignoreCancel = false;
      const recoveredCancel = await execCancel.resumeAgyChat('Resume after explicit abort', {}, makeHumanSource('c3-cancel-cold'));
      expect(recoveredCancel.success).toBe(true);
      expect(execCancel.getSessionId()).toBe(cancelId);

      // 2. Hung control (>10s): explicit /abort closes and enforces cold resume fence.
      const execControl = createAgyExecutor('c3-explicit-abort-control');
      await execControl.execute('Initial turn', { agyHumanMessage: true });
      const controlId = execControl.getSessionId()!;
      await seedTranscript(path.join(state.home, '.remote-cli', 'agy-homes', 'c3-explicit-abort-control'), controlId);
      const controlClient = state.clients.at(-1);

      state.hangConfig = true;
      const pendingControl = execControl.setModel('synthetic-hung-model');
      const controlSettled = expect(pendingControl).rejects.toThrow('could not be confirmed');
      await vi.advanceTimersByTimeAsync(10_000);
      await controlSettled;
      expect(controlClient.closed).toBe(false);
      expect(execControl.isBusy()).toBe(true);

      expect(await execControl.abort('cancelled')).toBe(true);
      expect(controlClient.closed).toBe(true);
      expect(execControl.isBusy()).toBe(false);
      expect(execControl.needsAgyHumanRecovery('c3-control-cold')).toBe(true);

      state.hangConfig = false;
      const recoveredControl = await execControl.resumeAgyChat('Resume after control abort', {}, makeHumanSource('c3-control-cold'));
      expect(recoveredControl.success).toBe(true);
      expect(execControl.getSessionId()).toBe(controlId);

      // 3. Retained native schedules are never retired by explicit /abort.
      const execRetained = createAgyExecutor('c3-retained-no-retire');
      await execRetained.execute('Initial turn', { agyHumanMessage: true });
      const retainedClient = state.clients.at(-1);
      ((execRetained as any).acp as any).retained = true;
      ((execRetained as any).acp as any).controlUnsettled = true;
      expect(await execRetained.abort('cancelled')).toBe(false);
      expect(retainedClient.closed).toBe(false);
      ((execRetained as any).acp as any).retained = false;
      ((execRetained as any).acp as any).controlUnsettled = false;
    });

    it('routes Feishu /abort through MessageHandler to explicit unsettled retirement even while executor is busy and keeps failed-close retryable (C3)', async () => {
      vi.useFakeTimers();
      const threads = await ThreadManager.initialize(state.home);
      const thread = threads.getDefaultThread();
      await threads.updateThread(thread.id, { workingDirectory: cwd, backend: 'agy' });
      const guard = new DirectoryGuard([state.home]);
      const exec = createAgyExecutor(thread.id);
      const config: any = {
        get: vi.fn((key: string) => key === 'executor' ? { type: 'agy' } : key === 'openId' ? 'synthetic-owner' : undefined),
        getAll: () => ({}),
        has: () => true,
        getConfigDir: () => path.join(state.home, '.remote-cli'),
      };
      const pool = new ThreadExecutorPool(threads, guard, { type: 'agy' }, () => exec);
      // Register executor in the pool just as normal chat execution does.
      expect(pool.getExecutor(thread.id)).toBe(exec);
      const socket: any = { send: vi.fn(), trackTask: vi.fn(), hasPendingTaskResults: () => false, isConnected: () => true };
      const handler = new MessageHandler(socket, pool, threads, guard, config);

      try {
        await exec.execute('Initial turn', { agyHumanMessage: true });
        const savedId = exec.getSessionId()!;
        await seedTranscript(path.join(state.home, '.remote-cli', 'agy-homes', thread.id), savedId);
        const client = state.clients.at(-1);

        // Trigger a 10s control timeout leaving executor busy with an unsettled request.
        state.hangConfig = true;
        const pendingCtrl = exec.setModel('synthetic-hung-model');
        const ctrlRejected = expect(pendingCtrl).rejects.toThrow('could not be confirmed');
        await vi.advanceTimersByTimeAsync(10_000);
        await ctrlRejected;
        expect(exec.isBusy()).toBe(true);
        expect(client.closed).toBe(false);

        // Active host-scheduled occurrence ownership guard is never bypassed by /abort.
        (handler as any).hostOccurrences.set(thread.id, {
          record: { openId: 'synthetic-owner', backend: 'agy' },
          executor: exec,
        });
        await handler.handleMessage({
          type: 'command',
          messageId: 'abort-foreign-occ',
          threadId: thread.id,
          content: '/abort',
          openId: 'other-user',
          timestamp: Date.now(),
        });
        const foreignReply = socket.send.mock.calls.map(([v]: any[]) => v).find((v: any) => v.messageId === 'abort-foreign-occ' && v.type === 'response');
        expect(foreignReply).toMatchObject({ success: false });
        expect(foreignReply.error).toContain('owner');
        expect(client.closed).toBe(false);
        (handler as any).hostOccurrences.delete(thread.id);

        // First Feishu /abort with unconfirmed process-group exit reports error and keeps thread retryable.
        state.exitConfirmed = false;
        await handler.handleMessage({
          type: 'command',
          messageId: 'abort-fail-1',
          threadId: thread.id,
          content: '/abort',
          openId: 'synthetic-owner',
          timestamp: Date.now(),
        });
        const failReply = socket.send.mock.calls.map(([v]: any[]) => v).find((v: any) => v.messageId === 'abort-fail-1' && v.type === 'response');
        expect(failReply).toMatchObject({ success: false });
        expect(failReply.error).toContain('shutdown could not be confirmed');
        expect(exec.hasUncertainShutdown()).toBe(true);

        // Second Feishu /abort once exit confirms retires runtime cleanly without terminal/restart.
        state.exitConfirmed = true;
        await handler.handleMessage({
          type: 'command',
          messageId: 'abort-ok-2',
          threadId: thread.id,
          content: '/abort',
          openId: 'synthetic-owner',
          timestamp: Date.now(),
        });
        const okReply = socket.send.mock.calls.map(([v]: any[]) => v).find((v: any) => v.messageId === 'abort-ok-2' && v.type === 'response');
        expect(okReply).toMatchObject({ success: true });
        expect(client.closed).toBe(true);
        expect(exec.isBusy()).toBe(false);
        expect(exec.hasUncertainShutdown()).toBe(false);
        expect(exec.needsAgyHumanRecovery('post-mh-abort')).toBe(true);
      } finally {
        state.hangConfig = false;
        state.exitConfirmed = true;
        await handler.destroy().catch(() => {});
      }
    });

    it('clears busy, nativeRequests, controlUnsettled, and nativePending when child process actually exits under relayFault and retained state', async () => {
      const rt = createRuntime({ hostScheduleChat: true });
      await rt.start();
      const client = state.clients[0];

      // Simulate unsettled state with relayFault + retained + pending control/native request.
      state.fault?.(new Error('Synthetic hook relay fault'));
      (rt as any).retained = true;
      (rt as any).controlUnsettled = true;
      (rt as any).nativeRequests.add(1);
      (rt as any).chat.nativePending = true;
      expect(rt.busy).toBe(true);

      client.onExit();
      await Promise.resolve();
      await Promise.resolve();

      expect(rt.busy).toBe(false);
      expect((rt as any).nativeRequests.size).toBe(0);
      expect((rt as any).controlUnsettled).toBe(false);
      expect((rt as any).chat.requestPending).toBe(false);
    });
  });

  describe('C9-a: allocationUnconfirmed only set on session/new, never session/load', () => {
    it.each(['error', 'rpc'] as const)('leaves allocationUnconfirmed false without writing marker when session/load rejects (%s)', async mode => {
      state.failLoadSession = mode;
      const beforeAllocation = vi.fn();
      const rt = createRuntime({ sessionId: 'existing-session-id', validatedChatLoad: true, beforeAllocation });
      await expect(rt.start()).rejects.toThrow();
      expect(rt.allocationUnconfirmed).toBe(false);
      expect(beforeAllocation).not.toHaveBeenCalled();
      expect(fs.existsSync(agyPointer('runtime-test') + '.allocation-unconfirmed')).toBe(false);
    });

    it('does not set executor allocationUnconfirmed or call nativeCaptureFailure when worker or main resume load fails', async () => {
      const threadId = 'main-load-fail';
      const exec = createAgyExecutor(threadId);
      await exec.execute('Initial turn', { agyHumanMessage: true });
      const savedId = exec.getSessionId()!;
      await seedTranscript(path.join(state.home, '.remote-cli', 'agy-homes', threadId), savedId);
      state.clients[0].onExit();
      await Promise.resolve();
      await exec.destroy();

      const reloaded = createAgyExecutor(threadId);
      state.failLoadSession = 'rpc';
      await expect(reloaded.resumeAgyChat('Resume attempt', {}, makeHumanSource('load-fail-msg'))).rejects.toThrow();
      expect((reloaded as any).allocationUnconfirmed).toBe(false);
      expect(fs.existsSync(agyPointer(threadId) + '.allocation-unconfirmed')).toBe(false);
      expect(reloaded.canRetireAgySelection(threadId)).toBe(false);

      // Worker load failure of an existing session must not trigger nativeCaptureFailure.
      const workerId = 'delegate-lane-11111111-1111-4111-8111-111111111111';
      const workerPointer = agyPointer(workerId);
      const workerHome = path.join(state.home, '.remote-cli', 'agy-homes', workerId);
      await fsp.mkdir(path.dirname(workerPointer), { recursive: true });
      await seedTranscript(workerHome, savedId);
      await fsp.writeFile(workerPointer, JSON.stringify({ id: savedId, transport: 'acp', retired: false }));
      await fsp.writeFile(workerPointer + '.worker-policy', JSON.stringify({
        sessionId: savedId,
        policy: 'hook-denial-v2',
        settled: true,
        closed: true,
      }));
      const workerCaptureFailure = vi.fn(async () => {});
      const workerExec = createAgyExecutor(workerId, { delegationWorker: true });
      workerExec.observeNativeSessionCreation(async () => {}, workerCaptureFailure);
      await expect(workerExec.execute('Reuse worker')).rejects.toThrow();
      expect(workerCaptureFailure).not.toHaveBeenCalled();
    });

    it('sets allocationUnconfirmed true and triggers nativeCaptureFailure when session/new fails', async () => {
      state.failNewSession = true;
      const nativeCaptureFailure = vi.fn(async () => {});
      const exec = createAgyExecutor('delegate-lane-new-alloc-fail', { delegationWorker: true });
      exec.observeNativeSessionCreation(async () => {}, nativeCaptureFailure);
      await expect(exec.execute('Fresh session')).rejects.toThrow();
      expect(nativeCaptureFailure).toHaveBeenCalledTimes(1);
    });
  });

  describe('F05: corrupt session pointer quarantine in AgyExecutor constructor', () => {
    it('quarantines corrupt JSON and schema-invalid pointers durably and starts fresh while preserving agy-homes', async () => {
      const threadId = 'corrupt-ctor';
      const pointer = agyPointer(threadId);
      const threadHome = path.join(state.home, '.remote-cli', 'agy-homes', threadId);
      await fsp.mkdir(path.dirname(pointer), { recursive: true });
      await fsp.mkdir(threadHome, { recursive: true });
      await fsp.writeFile(path.join(threadHome, 'history.db'), 'preserved-bytes');
      await fsp.writeFile(pointer, '{truncated-json');

      const exec = createAgyExecutor(threadId);
      expect(exec.getSessionId()).toBeNull();
      expect(fs.existsSync(pointer)).toBe(false);
      const entries = await fsp.readdir(path.dirname(pointer));
      const quarantined = entries.find(name => name.startsWith(`${threadId}.json.corrupt-`));
      expect(quarantined).toBeDefined();
      expect(await fsp.readFile(path.join(path.dirname(pointer), quarantined!), 'utf8')).toBe('{truncated-json');
      expect(await fsp.readFile(path.join(threadHome, 'history.db'), 'utf8')).toBe('preserved-bytes');

      // Schema-invalid pointer is also quarantined.
      await fsp.writeFile(pointer, JSON.stringify({ id: '../traversal', transport: 'acp' }));
      const exec2 = createAgyExecutor(threadId);
      expect(exec2.getSessionId()).toBeNull();
      expect(fs.existsSync(pointer)).toBe(false);
    });

    it('rethrows OS EACCES error without renaming or deleting the session pointer', async () => {
      const threadId = 'eacces-ctor';
      const pointer = agyPointer(threadId);
      await fsp.mkdir(path.dirname(pointer), { recursive: true });
      const original = JSON.stringify({ id: 'valid-id', transport: 'acp' });
      await fsp.writeFile(pointer, original);

      const originalOpenSync = fs.openSync;
      const openSpy = vi.spyOn(fs, 'openSync').mockImplementation((...args) => {
        if (String(args[0]) === pointer) {
          const err = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
          throw err;
        }
        return originalOpenSync(...args);
      });
      try {
        expect(() => createAgyExecutor(threadId)).toThrow('EACCES');
        expect(await fsp.readFile(pointer, 'utf8')).toBe(original);
        const entries = await fsp.readdir(path.dirname(pointer));
        expect(entries.some(name => name.includes('.corrupt-'))).toBe(false);
      } finally {
        openSpy.mockRestore();
      }
    });

    it('preserves pre-R1 admission across constructor, /clear, /cd, pointer clear, and retain-only /thread delete for symlink, dangling symlink, hardlink, and >64 KiB pointers (C1)', async () => {
      const otherDir = path.join(state.home, 'workspace-next');
      await fsp.mkdir(otherDir, { recursive: true });
      const sessionsDir = path.join(state.home, '.remote-cli', 'agy-sessions');
      await fsp.mkdir(sessionsDir, { recursive: true });

      const probeLink = path.join(state.home, 'symlink-probe');
      const probeTarget = path.join(state.home, 'symlink-probe-target');
      await fsp.writeFile(probeTarget, 'ok');
      let symlinksSupported = true;
      try {
        await fsp.symlink(probeTarget, probeLink, 'file');
        await fsp.unlink(probeLink);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES')) symlinksSupported = false;
        else throw error;
      }

      type Shape = 'hardlink' | 'oversized' | 'valid-symlink' | 'dangling-symlink';
      const shapes: Shape[] = symlinksSupported
        ? ['hardlink', 'oversized', 'valid-symlink', 'dangling-symlink']
        : ['hardlink', 'oversized'];

      const setupShape = async (pointer: string, shape: Shape, sessionId: string) => {
        const externalTarget = path.join(state.home, `external-${shape}-${path.basename(pointer)}`);
        if (shape === 'hardlink') {
          const bytes = Buffer.from(JSON.stringify({ id: sessionId, transport: 'acp' }));
          await fsp.writeFile(externalTarget, bytes);
          await fsp.link(externalTarget, pointer);
          return { externalTarget, externalBytes: bytes, expectedId: sessionId };
        }
        if (shape === 'oversized') {
          const bytes = Buffer.from(JSON.stringify({ id: sessionId, transport: 'acp', padding: 'p'.repeat(70 * 1024) }));
          await fsp.writeFile(pointer, bytes);
          return { externalTarget: undefined, externalBytes: undefined, expectedId: sessionId };
        }
        if (shape === 'valid-symlink') {
          const bytes = Buffer.from(JSON.stringify({ id: sessionId, transport: 'acp' }));
          await fsp.writeFile(externalTarget, bytes);
          await fsp.symlink(externalTarget, pointer, 'file');
          return { externalTarget, externalBytes: bytes, expectedId: sessionId };
        }
        // dangling-symlink
        await fsp.symlink(path.join(state.home, `missing-${path.basename(pointer)}`), pointer, 'file');
        return { externalTarget: undefined, externalBytes: undefined, expectedId: null };
      };

      const manager = await ThreadManager.initialize(state.home);

      for (const shape of shapes) {
        // 1. Constructor continuity + /clear (resetContext)
        const clearId = `c1-clear-${shape}`;
        const clearPtr = agyPointer(clearId);
        const clearSetup = await setupShape(clearPtr, shape, `sess-clear-${shape}`);
        const execClear = createAgyExecutor(clearId);
        expect(execClear.getSessionId()).toBe(clearSetup.expectedId);
        await execClear.resetContext();
        expect(execClear.getSessionId()).toBeNull();
        await expect(fsp.lstat(clearPtr)).rejects.toMatchObject({ code: 'ENOENT' });
        if (clearSetup.externalTarget && clearSetup.externalBytes) {
          expect(await fsp.readFile(clearSetup.externalTarget)).toEqual(clearSetup.externalBytes);
        }

        // 2. Constructor continuity + /cd (setWorkingDirectory)
        const cdId = `c1-cd-${shape}`;
        const cdPtr = agyPointer(cdId);
        const cdSetup = await setupShape(cdPtr, shape, `sess-cd-${shape}`);
        const execCd = createAgyExecutor(cdId);
        expect(execCd.getSessionId()).toBe(cdSetup.expectedId);
        await execCd.setWorkingDirectory(otherDir);
        expect(execCd.getCurrentWorkingDirectory()).toBe(otherDir);
        await expect(fsp.lstat(cdPtr)).rejects.toMatchObject({ code: 'ENOENT' });
        if (cdSetup.externalTarget && cdSetup.externalBytes) {
          expect(await fsp.readFile(cdSetup.externalTarget)).toEqual(cdSetup.externalBytes);
        }

        // 3. ThreadManager.clearBackendSessionPointers
        const clearThread = await manager.createThread(`c1-clear-ptr-${shape}`, cwd, 'agy');
        const clearThreadPtr = agyPointer(clearThread.id);
        const clearThreadSetup = await setupShape(clearThreadPtr, shape, `sess-ptr-${shape}`);
        await manager.clearBackendSessionPointers(clearThread.id);
        await expect(fsp.lstat(clearThreadPtr)).rejects.toMatchObject({ code: 'ENOENT' });
        if (clearThreadSetup.externalTarget && clearThreadSetup.externalBytes) {
          expect(await fsp.readFile(clearThreadSetup.externalTarget)).toEqual(clearThreadSetup.externalBytes);
        }

        // 4. inspectAgyDeletion & ThreadManager.deleteThread: logical delete succeeds via retain-only
        // without erasing agy-homes or modifying external targets.
        const delThread = await manager.createThread(`c1-delete-${shape}`, cwd, 'agy');
        const delPtr = agyPointer(delThread.id);
        const delSetup = await setupShape(delPtr, shape, `sess-del-${shape}`);
        const delHome = path.join(state.home, '.remote-cli', 'agy-homes', delThread.id);
        await fsp.mkdir(delHome, { recursive: true });
        const historyFile = path.join(delHome, 'history.db');
        const historyBytes = Buffer.from(`preserved-history-${shape}\n`);
        await fsp.writeFile(historyFile, historyBytes);

        const inspection = await inspectAgyDeletion(path.join(state.home, '.remote-cli'), delThread.id, true);
        expect(inspection).toEqual({ mode: 'retain-only', archived: [] });
        await manager.deleteThread(delThread.id);
        expect(manager.getThread(delThread.id)).toBeUndefined();
        expect(await fsp.readFile(historyFile)).toEqual(historyBytes);
        expect((await fsp.lstat(delPtr)).size).toBeGreaterThanOrEqual(0);
        if (delSetup.externalTarget && delSetup.externalBytes) {
          expect(await fsp.readFile(delSetup.externalTarget)).toEqual(delSetup.externalBytes);
        }
      }

      // 5. Corrupt symlink on /thread delete: renames only the symlink aside and retains external target + agy-homes.
      if (symlinksSupported) {
        const corruptThread = await manager.createThread('c1-corrupt-symlink-delete', cwd, 'agy');
        const corruptPtr = agyPointer(corruptThread.id);
        const externalCorrupt = path.join(state.home, 'external-corrupt-delete.json');
        const corruptBytes = Buffer.from('{bad-json');
        await fsp.writeFile(externalCorrupt, corruptBytes);
        await fsp.symlink(externalCorrupt, corruptPtr, 'file');
        const corruptHome = path.join(state.home, '.remote-cli', 'agy-homes', corruptThread.id);
        await fsp.mkdir(corruptHome, { recursive: true });
        const corruptHistory = path.join(corruptHome, 'history.db');
        await fsp.writeFile(corruptHistory, 'retained-corrupt-symlink-history');

        await manager.deleteThread(corruptThread.id);
        expect(manager.getThread(corruptThread.id)).toBeUndefined();
        expect(await fsp.readFile(externalCorrupt)).toEqual(corruptBytes);
        expect(await fsp.readFile(corruptHistory, 'utf8')).toBe('retained-corrupt-symlink-history');
      }
    });
  });

  describe('F07: live host skips agy-confirmations.json and stays on normal execute path', () => {
    it('returns needsAgyHumanRecovery=false on live host after /model without reading agy-confirmations.json and rejects live resumeAgyChat', async () => {
      const exec = createAgyExecutor('live-f07');
      await exec.execute('Initial turn', { agyHumanMessage: true });
      await exec.setModel('synthetic-other-model');

      // Write an invalid/unreadable confirmation ledger to prove live host never reads it.
      const ledger = path.join(state.home, '.remote-cli', 'agy-confirmations.json');
      await fsp.writeFile(ledger, '{corrupt-ledger-must-not-be-read');

      expect(exec.needsAgyHumanRecovery('any-feishu-msg')).toBe(false);
      await expect(exec.resumeAgyChat('Should reject live recovery', {}, makeHumanSource('any-feishu-msg')))
        .rejects.toThrow('live AGY host does not require cold recovery');

      // Normal execute continues cleanly on the live host.
      const next = await exec.execute('Normal follow-up', { agyHumanMessage: true });
      expect(next.success).toBe(true);
      expect(state.clients).toHaveLength(1);
      expect(state.clients[0].prompts).toEqual(['Initial turn', 'Normal follow-up']);
    });
    it('keeps live host on normal execute and /compact path after tool error without touching agy-confirmations.json', async () => {
      const exec = createAgyExecutor('live-tool-error');
      state.promptBehavior = 'tool-error';
      const first = await exec.execute('Run failing tool', { agyHumanMessage: true });
      expect(first.success).toBe(true);

      const ledger = path.join(state.home, '.remote-cli', 'agy-confirmations.json');
      await fsp.writeFile(ledger, '{corrupt-ledger-must-not-be-read');
      expect(exec.needsAgyHumanRecovery('after-tool-error-msg')).toBe(false);

      state.promptBehavior = 'normal';
      const followUp = await exec.execute('Continue after tool error', { agyHumanMessage: true });
      expect(followUp.success).toBe(true);
      expect(state.clients).toHaveLength(1);
      expect(state.clients[0].prompts).toEqual(['Run failing tool', 'Continue after tool error']);

      state.clients[0].callbacks.onAvailableCommands(state.sessionId, ['compact']);
      const compacted = await exec.compactWhenFull();
      expect(compacted.success).toBe(true);
      expect(state.clients[0].prompts.at(-1)).toBe('/compact');
      expect(exec.getSessionId()).toBe(state.sessionId);
    });
  });

  describe('F10 & F12: redacted listModels warning and accurate cold /effort & /compact guidance', () => {
    it('logs bounded redacted console.warn when listModels fails without exposing tokens or home paths, and stays silent on success', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const secretPayload = `Auth failed Authorization: Bearer super-secret-token-12345 token=ya29.synthetic-oauth-999 path=${state.home}/secret ${'x'.repeat(300)}`;
      state.modelsOutput = new Error(secretPayload);

      const exec = createAgyExecutor('models-warn');
      await expect(exec.listModels()).rejects.toThrow('Failed to list AGY models:');

      expect(warnSpy).toHaveBeenCalledTimes(1);
      const [prefix, payload] = warnSpy.mock.calls[0]!;
      expect(prefix).toContain('[AgyExecutor]');
      const serialized = JSON.stringify(payload);
      expect(serialized).not.toContain('super-secret-token-12345');
      expect(serialized).not.toContain('ya29.synthetic-oauth-999');
      expect(serialized).not.toContain(state.home);
      expect(payload.detail.length).toBeLessThanOrEqual(200);

      warnSpy.mockClear();
      state.modelsOutput = 'synthetic-model-a\tSynthetic Model A\n';
      const models = await exec.listModels();
      expect(models).toHaveLength(1);
      expect(models[0].id).toBe('synthetic-model-a');
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('returns allowlisted non-destructive Feishu guidance for cold restarted /effort (high/auto, without checkpoint) and /compact, then allows /effort after resume', async () => {
      const expectedEffort = 'Send a normal message in this AGY thread to resume the saved conversation before changing settings, then retry.';
      const threadId = 'cold-guidance';
      const exec1 = createAgyExecutor(threadId);
      await exec1.execute('Seed session', { agyHumanMessage: true });
      const savedId = exec1.getSessionId()!;
      const threadHome = path.join(state.home, '.remote-cli', 'agy-homes', threadId);
      await seedTranscript(threadHome, savedId);
      // Simulate process loss without sealing a clean checkpoint.
      state.clients[0].onExit();
      await Promise.resolve();
      await exec1.destroy();

      // Cold thread without checkpoint: both 'high' and 'auto' return the allowlisted guidance verbatim.
      const pointer = agyPointer(threadId);
      const pointerObj = JSON.parse(await fsp.readFile(pointer, 'utf8'));
      expect(pointerObj.hostScheduleCheckpoint).toBeUndefined();
      const pointerBefore = await fsp.readFile(pointer, 'utf8');
      const execCold = createAgyExecutor(threadId);
      for (const effort of ['high', 'auto'] as const) {
        const err = await execCold.setEffort(effort).catch(e => e as Error);
        expect(err).toBeInstanceOf(Error);
        expect(err.message).toBe(expectedEffort);
        expect(err.message).not.toContain('/clear');
        expect(settingsFailureReason('agy', err.message)).toBe(expectedEffort);
      }
      expect(await fsp.readFile(pointer, 'utf8')).toBe(pointerBefore);

      await expect(execCold.compactWhenFull()).rejects.toThrow(
        'Send a normal message in this AGY thread to resume the saved conversation before running /compact.',
      );

      // After one normal human message resumes the session, live /effort succeeds.
      await execCold.resumeAgyChat('Resume before effort', {}, makeHumanSource('resume-before-effort'));
      await expect(execCold.setEffort('high')).resolves.toMatchObject({ success: true });
      expect(state.clients.at(-1).thought).toBe('high');
    });

    it('returns allowlisted guidance for cold /effort with a clean hostScheduleCheckpoint without consuming the checkpoint', async () => {
      const expectedEffort = 'Send a normal message in this AGY thread to resume the saved conversation before changing settings, then retry.';
      const threadId = 'cold-checkpoint-effort';
      const exec1 = createAgyExecutor(threadId);
      await exec1.execute('Clean turn', { agyHumanMessage: true });
      const savedId = exec1.getSessionId()!;
      const threadHome = path.join(state.home, '.remote-cli', 'agy-homes', threadId);
      await seedTranscript(threadHome, savedId);
      // Graceful destroy seals a clean hostScheduleCheckpoint onto the pointer.
      await exec1.destroy();

      const pointer = agyPointer(threadId);
      const beforeText = await fsp.readFile(pointer, 'utf8');
      const beforeObj = JSON.parse(beforeText);
      expect(beforeObj.hostScheduleCheckpoint).toBeDefined();

      const execCold = createAgyExecutor(threadId);
      const err = await execCold.setEffort('high').catch(e => e as Error);
      expect(err).toBeInstanceOf(Error);
      expect(err.message).toBe(expectedEffort);
      expect(settingsFailureReason('agy', err.message)).toBe(expectedEffort);
      // Checkpoint remains untouched and unconsumed on disk.
      expect(await fsp.readFile(pointer, 'utf8')).toBe(beforeText);
    });
  });

  describe('Non-AGY backend isolation guard', () => {
    it('preserves SettingsService catalog behavior for non-AGY backends and non-AGY thread deletion without AGY artifacts', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const service = new SettingsService({
        state: () => ({
          threadId: 'non-agy-thread',
          threadName: 'claude-work',
          coordinatorBackend: 'claude',
          followsGlobal: false,
          revision: 'rev-1',
          configuredModels: {},
          configuredEfforts: {},
          delegationEnabled: false,
        }),
        backends: async () => [{ value: 'claude', label: 'Claude Code', installed: true }],
        catalog: async () => ({
          choices: [],
          effectiveSource: 'unknown',
          supportsReset: true,
          unavailableReason: 'Catalog temporarily unavailable',
        }),
        busy: () => false,
        threads: () => ['non-agy-thread'],
        exclusive: async (_target, body) => body(),
        backend: async () => ({ success: true }),
        preference: async () => ({ success: true }),
        delegation: async () => ({ success: true }),
        delegationSupported: () => false,
      });

      const menu = await service.open('model', 'non-agy-thread', 'synthetic-user', 'claude');
      expect(menu.targetBackend).toBe('claude');
      expect(menu.unavailableReason).toBe('Catalog temporarily unavailable');
      expect(warnSpy).not.toHaveBeenCalled();

      const manager = await ThreadManager.initialize(state.home);
      const extra = await manager.createThread('claude-extra', cwd, 'claude');
      await manager.deleteThread(extra.id);
      expect(manager.getThread(extra.id)).toBeUndefined();
      const catalog = JSON.parse(await fsp.readFile(path.join(state.home, '.remote-cli', 'threads.json'), 'utf8'));
      expect(catalog.deferredAgyDeletions?.[extra.id]).toBeUndefined();
    });
  });
});
