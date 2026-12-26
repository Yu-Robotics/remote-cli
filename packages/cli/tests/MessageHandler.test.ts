import { CodexTaskNotifications } from '../src/executor/CodexTaskNotifications';
import { ThreadContextReset } from '../src/thread/ThreadContextReset';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'events';
import { spawn } from 'child_process';
import { mkdtemp, realpath, rm, writeFile } from 'fs/promises';
import { mkdtempSync, realpathSync } from 'fs';
import os from 'os';
import { tmpdir } from 'os';
import path from 'path';
import { MessageHandler } from '../src/client/MessageHandler';
import type { ExecuteOptions } from '../src/executor/IExecutor';
import type { OutgoingMessage } from '../src/types';
import { AutomaticUpdater } from '../src/update/AutomaticUpdater';
import { WebSocketClient } from '../src/client/WebSocketClient';
import { TaskRecovery } from '../src/client/TaskRecovery';
import { DirectoryGuard } from '../src/security/DirectoryGuard';
import { ThreadExecutorPool } from '../src/thread/ThreadExecutorPool';
import { ThreadManager } from '../src/thread/ThreadManager';
import * as localImages from '../src/utils/LocalImageDetector';
import { codexWebSearchResult } from '../src/executor/CodexWebSearch';
import { FileInbox } from '../src/files/FileInbox';

vi.mock('../src/client/WebSocketClient');

vi.mock('child_process', async (importActual) => {
  const actual = await importActual<typeof import('child_process')>();
  return { ...actual, spawn: vi.fn() };
});

const mockSpawn = vi.mocked(spawn);
const outputImage = { type: 'image' as const, mimeType: 'image/png', data: Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000b49444154789c636000020000050001a5f645400000000049454e44ae426082', 'hex',
).toString('base64') };
const testContexts = new Set<{ handler: MessageHandler; workingDirectory: string }>();

/** A fake ChildProcess with EventEmitter stdout/stderr. */
function fakeChild() {
  const child: any = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = vi.fn();
  return child;
}

/**
 * Build a minimal MessageHandler with mocked threadPool, threadManager, and executor.
 * The mock executor is bound to the 'default' thread.
 */
function buildHandler(mockExecutorOverrides: Record<string, any> = {}) {
  // The working-directory guard stats this path, so the fixture must exist.
  // Match fs.promises.realpath, including Windows short-name expansion.
  const workingDirectory = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'message-handler-cwd-')));
  vi.spyOn(os, 'homedir').mockReturnValue(workingDirectory);
  const mockExecutor: any = {
    execute: vi.fn(),
    setWorkingDirectory: vi.fn().mockResolvedValue(undefined),
    getCurrentWorkingDirectory: vi.fn(() => workingDirectory),
    resetContext: vi.fn(),
    abort: vi.fn().mockResolvedValue(true),
    destroy: vi.fn().mockResolvedValue(undefined),
    isProcessRunning: () => true, verifySettingsSelection: vi.fn(async () => {}), fenceSettings: vi.fn(),
    ...mockExecutorOverrides,
  };

  const mockWsClient: any = {
    send: vi.fn(),
    onClose: vi.fn(),
    trackTask: vi.fn(),
    hasPendingTaskResults: vi.fn(() => false),
    isConnected: vi.fn(() => true),
  };

  const directoryGuard = new DirectoryGuard(['~/test-project']);

  const mockConfig: any = {
    get: vi.fn(),
    set: vi.fn().mockResolvedValue(undefined),
    has: vi.fn(() => true),
    getAll: vi.fn(() => ({})),
    save: vi.fn().mockResolvedValue(undefined),
    getConfigDir: vi.fn(() => '/tmp/test-config'),
  };

  // Default thread stub
  const defaultThread = { id: 'default-thread-id', name: 'default', workingDirectory: '/home/user/test-project', sessionId: null, createdAt: 0, lastActiveAt: 0 };

  const mockThreadManager = {
    contextResets: new ThreadContextReset(path.join(workingDirectory, 'reset-markers')),
    getDefaultThread: vi.fn().mockReturnValue(defaultThread),
    getThread: vi.fn().mockImplementation((id: string) => id === defaultThread.id ? defaultThread : undefined),
    getThreadByName: vi.fn().mockImplementation((name: string) => name === 'default' ? defaultThread : undefined),
    listThreads: vi.fn().mockReturnValue([defaultThread]),
    activityLabels: vi.fn(() => [{ id: defaultThread.id, name: defaultThread.name }]),
    createThread: vi.fn().mockResolvedValue({ id: 'new-thread-id', name: 'thread-2', workingDirectory: '/home/user/test-project', sessionId: null, createdAt: Date.now(), lastActiveAt: Date.now() }),
    deleteThread: vi.fn().mockResolvedValue(undefined),
    updateThread: vi.fn().mockImplementation(async (id: string, updates: any) => ({ ...defaultThread, ...updates })),
    getSessionFilePath: vi.fn().mockReturnValue('/tmp/session.jsonl'),
  } as unknown as ThreadManager;

  Object.assign(mockThreadManager, { updatePreference: vi.fn(async (id: string, backend: string, kind: string, value: string | undefined, guard: (thread: any) => void) => {
    const fresh = mockThreadManager.getThread(id)!; guard(fresh);
    const field = kind === 'model' ? 'models' : kind === 'effort' ? 'efforts' : 'speeds';
    const values: any = { ...(fresh as any)[field] };
    if (kind === 'speed') values[backend] = value ?? null;
    else if (value === undefined || kind === 'effort' && value === 'auto') delete values[backend]; else values[backend] = value;
    return mockThreadManager.updateThread(id, { [field]: Object.keys(values).length ? values : undefined,
      ...(backend === 'claude' && kind === 'model' ? { model: value } : {}) });
  }) });

  const mockThreadPool = {
    getExecutor: vi.fn().mockReturnValue(mockExecutor),
    getExistingExecutor: vi.fn().mockImplementation((id: string) => mockThreadPool.getExecutor(id)),
    assertContextResettable: vi.fn(),
    assertThreadDeletionAllowed: vi.fn(),
    clearThreadContext: vi.fn(async () => { mockExecutor.resetContext(); }),
    setWorkingDirectory: vi.fn().mockResolvedValue({ cwd: '/home/user/test-project', changed: true }),
    isThreadBusy: vi.fn().mockReturnValue(false),
    setThreadBusy: vi.fn(),
    setThreadError: vi.fn(),
    getStatus: vi.fn().mockReturnValue('idle'),
    getSummaries: vi.fn().mockReturnValue([{ id: defaultThread.id, name: 'default', status: 'idle' }]),
    getBackendKey: vi.fn().mockImplementation(() => {
      const config = mockConfig.get('executor');
      const type = config?.type as string | undefined;
      return type === 'agy' ? 'agy' : type === 'codex' ? 'codex' : type === 'opencode' ? 'opencode' : type === 'kimi' ? 'kimi' : type === 'zcode' ? 'zcode' : type === 'pi' ? 'pi' : 'claude';
    }),
    destroyThread: vi.fn().mockResolvedValue(undefined),
    destroyAll: vi.fn().mockResolvedValue(undefined),
    switchBackend: vi.fn().mockResolvedValue(undefined),
  } as unknown as ThreadExecutorPool;

  const handler = new MessageHandler(
    mockWsClient,
    mockThreadPool,
    mockThreadManager,
    directoryGuard,
    mockConfig
  );
  vi.spyOn((handler as any).delegation, 'pendingArtifactContext').mockResolvedValue('');
  vi.spyOn((handler as any).delegation, 'assertThreadContextResettable').mockResolvedValue(undefined);
  vi.spyOn((handler as any).delegation, 'assertThreadDeletionAllowed').mockResolvedValue([]);
  vi.spyOn((handler as any).delegation, 'clearThreadContexts').mockResolvedValue(undefined);
  vi.spyOn((handler as any).delegation, 'requestNativeSessionDeletion').mockResolvedValue(undefined);

  const context = { handler, mockExecutor, mockWsClient, mockThreadPool, mockThreadManager, mockConfig, workingDirectory };
  testContexts.add(context);
  return context;
}

describe('MessageHandler', () => {
  let ctx: ReturnType<typeof buildHandler>;

  beforeEach(() => {
    vi.clearAllMocks();

    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});

    ctx = buildHandler();
  });

  afterEach(async () => {
    const contexts = [...testContexts];
    testContexts.clear();
    await Promise.all(contexts.map(async ({ handler, workingDirectory }) => {
      try {
        await handler.destroy();
      } finally {
        await rm(workingDirectory, { recursive: true, force: true });
      }
    }));
  });

  it.each(['/machine', '/machines', '/containers', '/search', '/view', '/replace', '/restore', '/backups', '/cancel', '/proxy'])(
    'rejects retired %s locally without logging or echoing arguments', async command => {
      const argument = 'synthetic-private-argument';
      vi.mocked(ctx.mockThreadPool.isThreadBusy).mockReturnValue(true);
      for (const [content, isSlashCommand] of [[command, true], [`  ${command.toUpperCase()}\t${argument}`, false]] as const) {
        await ctx.handler.handleMessage({ type: 'command', messageId: 'retired-command', content, isSlashCommand, timestamp: Date.now() });
        expect(ctx.mockWsClient.send).toHaveBeenLastCalledWith(expect.objectContaining({
          type: 'response', success: false, error: 'Remote machine commands have been removed.',
        }));
      }
      for (const sink of [ctx.mockWsClient.send, console.log, console.warn, console.error]) {
        expect(JSON.stringify(vi.mocked(sink).mock.calls)).not.toContain(argument);
      }
      expect(ctx.mockThreadPool.isThreadBusy).not.toHaveBeenCalled();
      expect(ctx.mockThreadPool.getExecutor).not.toHaveBeenCalled();
      expect(mockSpawn).not.toHaveBeenCalled();
    }
  );

  it('routes the next ordinary message normally after rejecting /replace', async () => {
    await ctx.handler.handleMessage({ type: 'command', messageId: 'retired-replace', content: '/replace example sample.txt' });
    ctx.mockExecutor.execute.mockResolvedValue({ success: true });
    await ctx.handler.handleMessage({ type: 'command', messageId: 'follow-up', content: 'Continue the conversation' });
    expect(ctx.mockExecutor.execute).toHaveBeenCalledWith('Continue the conversation', expect.anything());
  });

  it('resolves shared-link policy through ConfigManager only when managed admission asks for it', async () => {
    const resolve = vi.fn(() => []);
    (ctx.mockConfig as any).getSharedSymlinks = resolve;
    const workspaces = (ctx.handler as any).delegation.workspaceManager;
    expect(resolve).not.toHaveBeenCalled();
    expect(await workspaces.sharedSymlinks()).toEqual([]);
    expect(resolve).toHaveBeenCalledOnce();
    resolve.mockImplementation(() => { throw new Error('Synthetic invalid managed policy'); });
    expect(() => workspaces.sharedSymlinks()).toThrow('invalid managed policy');
  });

  it('never discovers attachment intent in aggregate backend diagnostics', async () => {
    ctx.mockThreadManager.getDefaultThread().delegation = false;
    const capture = vi.fn(async (links, context, final) => {
      expect(links.finish(final, 'attachments').paths).toEqual([]);
      expect(context.cwd).toBe(ctx.mockThreadManager.getDefaultThread().workingDirectory);
      return { unavailable: 0, omitted: false };
    });
    (ctx.handler as any).outputFiles = { capture, isEnabled: () => true, destroy: vi.fn(), disconnect: vi.fn(), disable: vi.fn() };
    ctx.mockExecutor.execute.mockResolvedValue({ success: true, output: '[report](report.csv "attachment")' });
    await ctx.handler.handleMessage({ type: 'command', messageId: 'final-file-reply', content: 'Produce report' });
    expect(capture).toHaveBeenCalledOnce();
  });

  it('captures direct file links against the producing cwd without modifying assistant output', async () => {
    ctx.mockThreadManager.getDefaultThread().delegation = false;
    const capture = vi.fn(async (links, context, final) => {
      expect(links.finish(final, 'attachments').paths).toEqual(['report.csv']);
      expect(context.cwd).toBe(ctx.mockThreadManager.getDefaultThread().workingDirectory);
      return { unavailable: 0, omitted: false };
    });
    (ctx.handler as any).outputFiles = { capture, isEnabled: () => true, destroy: vi.fn(), disconnect: vi.fn(), disable: vi.fn() };
    ctx.mockExecutor.execute.mockImplementation(async (_prompt: string, options: any) => {
      options.onStream('[private stream](credentials.json "attachment")');
      options.onToolResult?.({ tool_use_id: 'synthetic-tool', content: '[tool](secret.txt "attachment")' });
      options.onDisplayText('[report]('); options.onDisplayText('report.csv "attachment")');
      return { success: true, output: '[report](report.csv)' };
    });
    await ctx.handler.handleMessage({ type: 'command', messageId: 'file-reply', content: 'Produce report' });
    expect(capture).toHaveBeenCalledOnce();
    expect(ctx.mockExecutor.execute).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])('gates per-request attachment guidance on negotiated capability: %s', async enabled => {
    ctx.mockThreadManager.getDefaultThread().delegation = false;
    const capture = vi.fn(async () => ({ unavailable: 0, omitted: false }));
    (ctx.handler as any).outputFiles = { capture, isEnabled: () => enabled, destroy: vi.fn(), disconnect: vi.fn(), disable: vi.fn() };
    ctx.mockExecutor.execute.mockImplementation(async (prompt: string, options: any) => {
      expect(prompt.includes('[Report](./report.md "attachment")')).toBe(enabled);
      options.onDisplayText('[report](report.csv "attachment")');
      return { success: true, output: 'Report complete' };
    });
    for (const messageId of ['first-request', 'continued-request']) {
      await ctx.handler.handleMessage({ type: 'command', messageId, content: 'Produce report' });
    }
    expect(capture).toHaveBeenCalledTimes(enabled ? 2 : 0);
  });

  it('teaches attachment selection on delegated coordinator continuations as well as the first native request', async () => {
    ctx.mockThreadManager.getDefaultThread().delegation = true;
    const scope = {
      isClosed: () => false, hasPendingResults: () => false, getLaunchRevision: () => 0,
      beginExecution: vi.fn(), finishExecution: vi.fn(), getRetainedResults: () => [],
      close: vi.fn(async () => undefined), checkArtifactCloseout: async () => [], invoke: vi.fn(),
      collectPendingResults: vi.fn().mockResolvedValueOnce([{ taskId: 'synthetic-worker', status: 'completed', output: 'Worker result' }]).mockResolvedValue([]),
    };
    vi.spyOn((ctx.handler as any).delegation, 'begin').mockReturnValue(scope);
    ctx.mockExecutor.configureDelegation = vi.fn();
    (ctx.handler as any).outputFiles = { capture: vi.fn(), isEnabled: () => true, destroy: vi.fn(), disconnect: vi.fn(), disable: vi.fn() };
    ctx.mockExecutor.execute.mockImplementation(async (prompt: string) => {
      expect(prompt.match(/Output attachments: only/g)).toHaveLength(1);
      expect(prompt).toContain('[Report](./report.md "attachment")');
      return { success: true, output: 'Result' };
    });
    await ctx.handler.handleMessage({ type: 'command', messageId: 'guided-delegation', content: 'Produce report' });
    expect(ctx.mockExecutor.execute).toHaveBeenCalledTimes(2);
    expect(ctx.mockExecutor.execute.mock.calls[1][0]).toContain('Continue the original request');
  });

  it.each([false, true])('sends consent-safe basename hints only when capability is negotiated: %s', async enabled => {
    ctx.mockThreadManager.getDefaultThread().delegation = false;
    const capture = vi.fn(); (ctx.handler as any).outputFiles = { isEnabled: () => false, capture, destroy: vi.fn(), disconnect: vi.fn(), disable: vi.fn() };
    await ctx.handler.handleMessage({ type: 'binding_confirm', data: { success: true, capabilities: { outputAttachmentHintsV1: enabled } } } as any);
    const filename = path.join(ctx.workingDirectory, 'output', 'report.csv');
    ctx.mockExecutor.execute.mockImplementation(async (prompt: string, options: any) => {
      expect(prompt.includes('current approved workspace')).toBe(enabled);
      options.onStream(`[tool-like stream](secret.csv "attachment")`);
      options.onDisplayText(`[Source](ordinary.go) [Report](<${filename}> "attachment")`);
      return { success: true, output: '[diagnostic](private.csv "attachment")' };
    });
    await ctx.handler.handleMessage({ type: 'command', messageId: 'display-hints', content: 'Produce report' });
    const hints = ctx.mockWsClient.send.mock.calls.map(([m]: any) => m).filter((m: any) => m.type === 'response' && m.attachmentHints).map((m: any) => m.attachmentHints);
    expect(hints).toHaveLength(enabled ? 1 : 0);
    if (enabled) { expect(hints[0].names).toEqual(['report.csv']); expect(JSON.stringify(hints)).not.toContain(ctx.workingDirectory); }
    expect(capture).not.toHaveBeenCalled();
  });

  it('retains original display intent until authenticated output capability and prepares it without another model turn', async () => {
    ctx.mockThreadManager.getDefaultThread().delegation = false;
    let enabled = false;
    const capturePaths = vi.fn(async () => ({ unavailable: 0, omitted: false }));
    const capture = vi.fn();
    (ctx.handler as any).outputFiles = { isEnabled: () => enabled, canPrepare: () => enabled, preparationLease: () => () => enabled,
      connect: () => { enabled = true; }, capture, capturePaths, initialize: vi.fn(), destroy: vi.fn(), disconnect: vi.fn(), disable: () => { enabled = false; } };
    const capabilities = { outputAttachmentHintsV1: true, pendingOutputFilesV1: true };
    await ctx.handler.handleMessage({ type: 'binding_confirm', data: { success: true, capabilities } } as any);
    ctx.mockExecutor.execute.mockImplementation(async (_prompt: string, options: any) => {
      options.onDisplayText('[Report](output/report.csv "attachment")'); return { success: true, output: 'Done' };
    });
    await ctx.handler.handleMessage({ type: 'command', messageId: 'delayed', openId: 'owner', content: 'Produce report' } as any);
    const request = { type: 'prepare_pending_output', messageId: 'delayed', openId: 'owner',
      threadId: ctx.mockThreadManager.getDefaultThread().id, generation: 0 };
    await ctx.handler.handleMessage(request as any); expect(capturePaths).not.toHaveBeenCalled(); expect(capture).not.toHaveBeenCalled();
    await ctx.handler.handleMessage({ type: 'binding_confirm', data: { success: true, capabilities: { ...capabilities, outputFilesV1: true } } } as any);
    expect(ctx.mockWsClient.send).toHaveBeenCalledWith({ type: 'pending_outputs_ready' });
    await ctx.handler.handleMessage(request as any);
    expect(capturePaths).toHaveBeenCalledWith(['output/report.csv'], expect.objectContaining({ messageId: 'delayed', owner: 'owner', cwd: ctx.mockThreadManager.getDefaultThread().workingDirectory, generation: 0 }));
    expect(ctx.mockExecutor.execute).toHaveBeenCalledOnce();
    await ctx.handler.handleMessage(request as any); expect(capturePaths).toHaveBeenCalledOnce();
  });

  it('keeps ordinary execution independent of delegation storage when delegation is disabled', async () => {
    ctx.mockThreadManager.getDefaultThread().delegation = false;
    ctx.mockExecutor.configureDelegation = vi.fn();
    ctx.mockExecutor.execute.mockResolvedValue({ success: true, output: 'ordinary result' });
    const inventory = vi.mocked((ctx.handler as any).delegation.pendingArtifactContext)
      .mockRejectedValue(new Error('Synthetic unavailable delegation storage'));
    await ctx.handler.handleMessage({ type: 'command', messageId: 'ordinary-without-storage', content: 'Inspect' });
    expect(ctx.mockExecutor.execute).toHaveBeenCalledWith('Inspect', expect.anything());
    expect(inventory).not.toHaveBeenCalled();
    expect(ctx.mockExecutor.configureDelegation).not.toHaveBeenCalled();
  });

  it('binds private worker capture to the original parent owner and generation', async () => {
    const thread = ctx.mockThreadManager.getDefaultThread();
    thread.delegation = true; thread.delegationWorkspaceGeneration = 2;
    const scope = {
      isClosed: () => false, hasPendingResults: () => false, getLaunchRevision: () => 0,
      beginExecution: vi.fn(), finishExecution: vi.fn(), getRetainedResults: () => [],
      close: vi.fn(async () => undefined), collectPendingResults: async () => [],
      checkArtifactCloseout: async () => [], invoke: vi.fn(),
    };
    const begin = vi.spyOn((ctx.handler as any).delegation, 'begin').mockReturnValue(scope);
    ctx.mockExecutor.configureDelegation = vi.fn();
    const capture = vi.fn(async () => ({ unavailable: 0, omitted: false }));
    (ctx.handler as any).outputFiles = { capture, isEnabled: () => true, destroy: vi.fn(), disconnect: vi.fn(), disable: vi.fn() };
    ctx.mockExecutor.execute.mockResolvedValue({ success: true, output: 'Coordinator result' });
    await ctx.handler.handleMessage({ type: 'command', messageId: 'private-worker-parent', openId: 'synthetic-owner', content: 'Produce report' } as any);
    thread.delegationWorkspaceGeneration = 3;
    const parent = begin.mock.calls[0][0] as any;
    await parent.onOutputFiles({ finish: () => ({ paths: [], omitted: false }) }, ctx.workingDirectory, 'worker-task', '[report](report.csv)');
    expect(capture).toHaveBeenLastCalledWith(expect.any(Object), expect.objectContaining({ source: 'worker',
      owner: 'synthetic-owner', messageId: 'private-worker-parent', taskId: 'worker-task', generation: 2 }), '[report](report.csv)');
    await parent.onOutputFiles({ finish: () => ({ paths: [], omitted: false }) }, ctx.workingDirectory, 'review', '[source](file.ts)', true);
    expect(capture).toHaveBeenLastCalledWith(expect.any(Object), expect.objectContaining({ source: 'worker', parallelReview: true,
      taskId: 'review', generation: 2 }), '[source](file.ts)');
  });

  it.each(['closed scope', 'handler shutdown'])('does not start a coordinator after %s during backend preparation', async change => {
    let closed = false;
    const scope = {
      isClosed: () => closed, hasPendingResults: () => false, getLaunchRevision: () => 0,
      beginExecution: vi.fn(), finishExecution: vi.fn(), getRetainedResults: () => [],
      close: vi.fn(async () => { closed = true; }), collectPendingResults: async () => [],
      checkArtifactCloseout: async () => [], invoke: vi.fn(),
    };
    vi.spyOn((ctx.handler as any).delegation, 'begin').mockReturnValue(scope);
    let release!: (value: string) => void;
    const preparation = vi.fn(() => new Promise<string>(resolve => { release = resolve; }));
    ctx.mockExecutor.configureDelegation = preparation;
    ctx.mockExecutor.execute.mockResolvedValue({ success: true });
    const run = ctx.handler.handleMessage({ type: 'command', messageId: 'inventory-cancellation', content: 'Inspect' });
    await vi.waitFor(() => expect(preparation).toHaveBeenCalled());
    if (change === 'closed scope') await scope.close();
    else await ctx.handler.destroy();
    release('');
    await run;
    expect(ctx.mockExecutor.execute).not.toHaveBeenCalled();
  });

  it('keeps worker summary delivery bound to the current successful Router registration', async () => {
    const scope = {
      isClosed: () => false, hasPendingResults: () => false, getLaunchRevision: () => 0,
      beginExecution: vi.fn(), finishExecution: vi.fn(), getRetainedResults: () => [],
      close: vi.fn(async () => undefined), collectPendingResults: async () => [],
      checkArtifactCloseout: async () => [], invoke: vi.fn(),
    };
    const begin = vi.spyOn((ctx.handler as any).delegation, 'begin').mockReturnValue(scope);
    ctx.mockExecutor.configureDelegation = vi.fn();
    let finish!: (result: any) => void;
    ctx.mockExecutor.execute.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const register = (routerVersion?: unknown, success = true) => ctx.handler.handleMessage({ type: 'binding_confirm',
      data: { success, routerVersion, capabilities: { delegationProgress: true } } } as any);
    await register('1.6.167');
    const run = ctx.handler.handleMessage({ type: 'command', messageId: 'summary-version', content: 'Review' });
    try {
      await vi.waitFor(() => expect(ctx.mockExecutor.execute).toHaveBeenCalled());
      const parent = begin.mock.calls[0][0] as any;
      expect(parent.routerVersion()).toBe('1.6.167');
      await register('1.6.166', false);
      expect(parent.routerVersion()).toBe('1.6.167');
      ctx.mockWsClient.onClose.mock.calls[0][0]();
      expect(parent.routerVersion()).toBeUndefined();
      await register('1.6.168');
      expect(parent.routerVersion()).toBe('1.6.168');
      await register();
      expect(parent.routerVersion()).toBeUndefined();
      await register(167);
      expect(parent.routerVersion()).toBeUndefined();
      await register('1.6.166');
      expect(parent.routerVersion()).toBe('1.6.166');
    } finally {
      finish({ success: true, output: 'Done' });
      await run;
    }
  });

  describe('thread activity snapshots', () => {
    const snapshots = () => ctx.mockWsClient.send.mock.calls.map(([frame]: any[]) => frame)
      .filter((frame: any) => frame.type === 'thread_activity');
    const owner = { deviceId: 'device', openId: 'owner', epoch: 'one' };
    const bind = (enabled = true, scheduleBinding = owner) => {
      ctx.mockConfig.get.mockImplementation((key: string) => key === 'deviceId' ? 'device' : undefined);
      return ctx.handler.handleMessage({ type: 'binding_confirm', data: {
        success: true, scheduleBinding, capabilities: enabled
          ? { threadActivityV1: true, scheduleResultsV1: true, hostSchedulesV1: true } : {},
      } } as any);
    };
    const thread = { id: 'default-thread-id', name: 'default' };

    it.each([true, false])('tracks admitted execution, input changes without progress and settlement (%s)', async success => {
      vi.useFakeTimers();
      let finish!: (result: any) => void;
      ctx.mockExecutor.execute.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
      const waiting = ctx.mockExecutor.isWaitingInput = vi.fn(() => false);
      await bind(false);
      expect(snapshots()).toEqual([]);
      await bind();
      expect(snapshots()).toEqual([{ type: 'thread_activity', active: [] }]);
      const run = ctx.handler.handleMessage({ type: 'command', messageId: 'foreground', openId: 'owner', content: 'Inspect' });
      try {
        await vi.waitFor(() => expect(finish).toBeDefined());
        await vi.advanceTimersByTimeAsync(1000);
        expect(snapshots().at(-1)?.active).toEqual([{ ...thread, status: 'running' }]);
        waiting.mockReturnValue(true);
        await vi.advanceTimersByTimeAsync(1000);
        expect(snapshots().at(-1)?.active).toEqual([{ ...thread, status: 'waiting' }]);
        waiting.mockReturnValue(false);
        await vi.advanceTimersByTimeAsync(1000);
        expect(snapshots().at(-1)?.active).toEqual([{ ...thread, status: 'running' }]);
      } finally {
        finish?.({ success, output: 'Done' });
        await run;
        vi.useRealTimers();
      }
      expect(snapshots().at(-1)).toEqual({ type: 'thread_activity', active: [] });
    });

    it('counts explicit user actions only, including a delegated request and a live queue confirmation', async () => {
      const raw = ctx.handler as any;
      ctx.mockExecutor.isWaitingInput = () => true;
      ctx.mockExecutor.hasStructuredInput = () => false;
      raw.pausedQueues.add(thread.id);
      const worker = vi.spyOn(raw.delegation, 'hasUserRequest').mockReturnValue(true);
      await bind();
      const token = raw.beginThreadOperation(thread.id, 'request');
      raw.markExecuting(raw.activeThreadOperations.get(thread.id), ctx.mockExecutor);
      raw.threadActivity.sample();
      expect(snapshots().at(-1)?.active).toEqual([{ ...thread, status: 'waiting' }]);
      worker.mockReturnValue(false);
      raw.finishThreadOperation(thread.id, token);
      expect(snapshots().at(-1)?.active).toEqual([]);
      raw.pendingApprovalCards.set('approval', { request: { threadId: thread.id, openId: owner.openId }, binding: owner });
      expect(raw.activeThreads()[0].status).toBe('waiting');
      raw.pendingApprovalCards.clear();
      const info = { threadId: thread.id, expiresAt: Date.now() + 60000 };
      const command = { binding: owner, openId: owner.openId };
      raw.pendingQueueConfirmations.set('choice', { info, command });
      expect(raw.activeThreads()[0].status).toBe('waiting');
      info.expiresAt = Date.now() - 1;
      expect(raw.activeThreads()).toEqual([]);
      raw.pendingQueueConfirmations.clear();
      await ctx.handler.handleMessage({ type: 'status', messageId: 'refresh' } as any);
      expect(snapshots().at(-1)?.active).toEqual([]);
    });

    it('shows native compaction until the backend actually completes', async () => {
      await bind();
      let finish!: (result: { success: boolean }) => void;
      ctx.mockExecutor.compactWhenFull = vi.fn(() => new Promise(resolve => { finish = resolve; }));
      const pending = ctx.handler.handleMessage({ type: 'command', messageId: 'compact', openId: 'owner', content: '/compact' });
      await vi.waitFor(() => expect(finish).toBeDefined());
      (ctx.handler as any).threadActivity.sample();
      expect(snapshots().at(-1)?.active).toEqual([{ ...thread, status: 'running' }]);
      finish({ success: true });
      await pending;
      expect(snapshots().at(-1)?.active).toEqual([]);
    });

    it('does not present a cleanup or admission hold as ongoing execution', async () => {
      const raw = ctx.handler as any;
      await bind();
      const token = raw.beginThreadOperation(thread.id, 'work');
      raw.markExecuting(raw.activeThreadOperations.get(thread.id), ctx.mockExecutor);
      expect(raw.activeThreads()).toEqual([{ ...thread, status: 'running' }]);
      ctx.mockExecutor.isBusy = () => true;
      ctx.mockExecutor.hasUncertainShutdown = () => true;
      raw.finishThreadOperation(thread.id, token);
      expect(raw.activeThreads()).toEqual([]);
      ctx.mockExecutor.isGoalRunning = () => true;
      expect(raw.activeThreads()).toEqual([{ ...thread, status: 'running' }]);
    });

    it.each([{ ...owner, openId: 'replacement' }, { ...owner, epoch: 'two' }])(
      'filters prior operations, workers, approvals, queue choices and background goals on rebind to %o', async replacement => {
        const raw = ctx.handler as any;
        await ctx.handler.handleMessage({ type: 'binding_confirm', data: {
          success: true, capabilities: { threadActivityV1: true },
        } } as any);
        expect(snapshots()).toHaveLength(0);
        await bind();
        const token = raw.beginThreadOperation(thread.id, 'work');
        raw.markExecuting(raw.activeThreadOperations.get(thread.id), ctx.mockExecutor);
        ctx.mockExecutor.isGoalRunning = () => true;
        ctx.mockExecutor.isWaitingInput = () => true;
        vi.spyOn(raw.delegation, 'hasUserRequest').mockReturnValue(true);
        raw.pendingApprovalCards.set('approval', { request: { threadId: thread.id, openId: owner.openId }, binding: owner });
        raw.pendingQueueConfirmations.set('choice', { info: { threadId: thread.id, expiresAt: Date.now() + 60000 },
          command: { messageId: 'choice', binding: owner, openId: owner.openId } });
        ctx.mockWsClient.onClose.mock.calls[0][0]();
        raw.threadActivity.sample();
        expect(snapshots()).toHaveLength(1);
        await bind();
        expect(snapshots().at(-1)?.active).toEqual([{ ...thread, status: 'waiting' }]);
        ctx.mockWsClient.onClose.mock.calls[0][0]();
        await bind(true, replacement);
        expect(snapshots().slice(2)).toEqual([{ type: 'thread_activity', active: [] }]);
        expect(raw.pendingQueueConfirmations.size).toBe(0);
        raw.finishThreadOperation(thread.id, token);
        expect(raw.activeThreads()).toEqual([]);
        raw.pendingApprovalCards.clear();
      });
  });

  describe('coordinator public activity', () => {
    const activityMessages = () => ctx.mockWsClient.send.mock.calls.map(([value]: any[]) => value)
      .filter((value: any) => value.streamType === 'activity');
    const negotiateActivity = (enabled = true) => ctx.handler.handleMessage({ type: 'binding_confirm',
      data: { success: true, capabilities: enabled ? { activityProgress: true } : {} } } as any);

    it('sends a bounded separate snapshot and drops late callbacks after completion or the next turn', async () => {
      vi.useFakeTimers();
      let finish!: (result: any) => void;
      let options: any;
      ctx.mockExecutor.execute.mockImplementation((_prompt: string, received: any) => {
        options = received;
        return new Promise(resolve => { finish = resolve; });
      });
      try {
        await negotiateActivity();
        const run = ctx.handler.handleMessage({ type: 'command', messageId: 'activity-task', openId: 'owner', content: 'Inspect' });
        await vi.waitFor(() => expect(options).toBeDefined());
        expect(activityMessages()).toContainEqual(expect.objectContaining({ activity: { source: 'state', text: 'Working' } }));
        options.onActivity({ source: 'reasoning_summary', text: 'Checking event handling' });
        options.onActivity({ source: 'reasoning_summary', text: 'Checking timer cleanup' });
        await vi.advanceTimersByTimeAsync(2_500);
        expect(activityMessages().at(-1)).toMatchObject({ messageId: 'activity-task', threadId: 'default-thread-id', openId: 'owner',
          activity: { source: 'reasoning_summary', text: 'Checking timer cleanup' } });
        expect(ctx.mockWsClient.send.mock.calls.some(([value]: any[]) => value.chunk?.includes('Checking timer'))).toBe(false);
        const oldOptions = options;
        oldOptions.onActivity({ source: 'plan', text: 'Unsent last activity' });
        finish({ success: true, output: 'Done' });
        await run;
        const count = activityMessages().length;
        oldOptions.onActivity({ source: 'public_text', text: 'After completion' });
        await vi.advanceTimersByTimeAsync(5_000);
        expect(activityMessages()).toHaveLength(count);
        const next = ctx.handler.handleMessage({ type: 'command', messageId: 'next-task', openId: 'owner', content: 'Continue' });
        await vi.waitFor(() => expect(ctx.mockExecutor.execute).toHaveBeenCalledTimes(2));
        oldOptions.onActivity({ source: 'plan', text: 'Stale previous task' });
        await vi.advanceTimersByTimeAsync(2_500);
        expect(JSON.stringify(activityMessages())).not.toContain('Stale previous task');
        finish({ success: false, error: 'Stopped' });
        await next;
      } finally { vi.useRealTimers(); }
    });

    it('keeps pending activity behind real input requests and terminal errors', async () => {
      vi.useFakeTimers();
      let finish!: (result: any) => void;
      let options: any;
      let waiting = false;
      ctx.mockExecutor.isWaitingInput = () => waiting;
      ctx.mockExecutor.execute.mockImplementation((_prompt: string, received: any) => {
        options = received;
        return new Promise(resolve => { finish = resolve; });
      });
      try {
        await negotiateActivity();
        const run = ctx.handler.handleMessage({ type: 'command', messageId: 'input-task', content: 'Inspect' });
        await vi.waitFor(() => expect(options).toBeDefined());
        options.onActivity({ source: 'public_text', text: 'Pending prose' });
        waiting = true;
        options.onStream('Choose A or B');
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(2_500);
        expect(activityMessages().at(-1)?.activity).toEqual({ source: 'state', text: 'Waiting for your input' });
        expect(JSON.stringify(activityMessages())).not.toContain('Pending prose');
        finish({ success: false, error: 'Input cancelled' });
        await run;
        expect(ctx.mockWsClient.send.mock.calls.at(-1)[0]).toMatchObject({ type: 'response', success: false, error: 'Input cancelled' });
      } finally { vi.useRealTimers(); }
    });

    it('does not send activity to old Routers or after capability downgrade', async () => {
      vi.useFakeTimers();
      ctx.mockExecutor.execute.mockImplementation(async (_prompt: string, options: any) => {
        options.onActivity?.({ source: 'public_text', text: 'Public progress' });
        await vi.advanceTimersByTimeAsync(2_500);
        return { success: true };
      });
      try {
        await negotiateActivity();
        await negotiateActivity(false);
        await ctx.handler.handleMessage({ type: 'command', messageId: 'old-router', content: 'Inspect' });
        expect(activityMessages()).toEqual([]);
      } finally { vi.useRealTimers(); }
    });

    it('rechecks the worker-result publication barrier when a delayed snapshot flushes', async () => {
      vi.useFakeTimers();
      let pending = false;
      let options: any;
      let finish!: (result: any) => void;
      const scope = {
        isClosed: () => false, hasPendingResults: () => pending, getLaunchRevision: () => 0,
        beginExecution: vi.fn(), finishExecution: vi.fn(), getRetainedResults: () => [],
        close: vi.fn(async () => undefined), collectPendingResults: async () => [],
        checkArtifactCloseout: async () => [], invoke: vi.fn(),
      };
      vi.spyOn((ctx.handler as any).delegation, 'begin').mockReturnValue(scope);
      ctx.mockExecutor.configureDelegation = vi.fn();
      ctx.mockExecutor.execute.mockImplementation((_prompt: string, received: any) => {
        options = received;
        return new Promise(resolve => { finish = resolve; });
      });
      try {
        await negotiateActivity();
        const run = ctx.handler.handleMessage({ type: 'command', messageId: 'barrier', content: 'Review' });
        await vi.waitFor(() => expect(options).toBeDefined());
        options.onActivity({ source: 'reasoning_summary', text: 'Premature queued summary' });
        pending = true;
        await vi.advanceTimersByTimeAsync(2_500);
        expect(JSON.stringify(activityMessages())).not.toContain('Premature queued summary');
        options.onActivity({ source: 'state', text: 'Native state must not bypass the gate' });
        expect(activityMessages().at(-1)?.activity).toEqual({ source: 'state', text: 'Waiting for worker results' });
        expect(JSON.stringify(activityMessages())).not.toContain('Native state');
        pending = false;
        options.onActivity({ source: 'plan', text: 'Synthesize retrieved results' });
        await vi.advanceTimersByTimeAsync(2_500);
        expect(activityMessages().at(-1)?.activity.text).toBe('Synthesize retrieved results');
        finish({ success: true });
        await run;
      } finally { vi.useRealTimers(); }
    });
  });

  it.each(['original-user', undefined])('retires late native task cards without losing completion consumption (recipient=%j)', async recipient => {
    ctx.mockExecutor.execute.mockResolvedValue({ success: true, output: 'Started in background' });
    const adapter = (ctx.handler as any).notificationAdapter;
    adapter.enableNotification('task_notification');
    await ctx.handler.handleMessage({ type: 'command', messageId: 'launch-task', content: 'run tests', openId: recipient, timestamp: Date.now() });
    const notify = ctx.mockExecutor.execute.mock.calls[0][1].onTaskNotification;
    expect(notify).toBeTypeOf('function');
    expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'response', messageId: 'launch-task', success: true }));
    const original = ctx.mockThreadManager.getThread('default-thread-id')!;
    vi.mocked(ctx.mockThreadManager.getThread).mockImplementation(id => id === original.id ? original : { ...original, id: 'second-thread-id', name: 'thread-2' });
    await ctx.handler.handleMessage({ type: 'command', messageId: 'other-request', content: 'hello', openId: 'other-user', threadId: 'second-thread-id', timestamp: Date.now() });
    ctx.mockWsClient.send.mockClear();
    const tracker = new CodexTaskNotifications(vi.fn());
    const item = { type: 'commandExecution', id: 'native-command', command: 'npm test', status: 'inProgress' };
    tracker.handle('item/started', { turnId: 'original-turn', item }, notify);
    tracker.handle('turn/completed', { turn: { id: 'original-turn' } });
    const completion = { turnId: 'original-turn', item: { ...item, status: 'completed', exitCode: 0, aggregatedOutput: 'Native background result' } };
    expect(tracker.handle('item/completed', completion)).toBe(true);
    expect(tracker.handle('item/completed', completion)).toBe(true);
    notify({ taskId: 'native-agent', status: 'failed', summary: 'Native agent result', outputFile: '' });
    expect(ctx.mockWsClient.send).not.toHaveBeenCalled();
    vi.mocked(ctx.mockThreadManager.getThread).mockReturnValue(undefined);
    notify({ taskId: 'retired-agent', status: 'stopped', summary: 'Stopped', outputFile: '' });
    expect(ctx.mockWsClient.send).not.toHaveBeenCalled();
  });

  describe('streaming card context', () => {
    it('negotiates exact Worker reset independently of command execution and waits for CLI completion', async () => {
      const reset = vi.spyOn((ctx.handler as any).delegation, 'resetWorkerContext');
      let finish!: () => void;
      reset.mockImplementation(() => new Promise<void>(resolve => { finish = resolve; }));
      const request = { type: 'worker_context_reset', messageId: 'reset', threadId: 'default-thread-id', laneId: 'lane', generation: 3 };
      await ctx.handler.handleMessage(request);
      expect(reset).not.toHaveBeenCalled();
      await negotiate({ delegationProgress: true, workerContextReset: true });
      const pending = ctx.handler.handleMessage(request);
      expect(reset).toHaveBeenCalledWith(ctx.mockThreadManager.getThread(request.threadId), 'lane', 3);
      expect(ctx.mockWsClient.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'worker_context_reset_result' }));
      finish(); await pending;
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'worker_context_reset_result', messageId: 'reset', success: true }));
      expect(ctx.mockExecutor.execute).not.toHaveBeenCalled();
      expect(ctx.mockExecutor.resetContext).not.toHaveBeenCalled();
      reset.mockRejectedValue(new Error('private filesystem path'));
      await ctx.handler.handleMessage(request);
      expect(ctx.mockWsClient.send.mock.calls.at(-1)[0]).toMatchObject({ success: false, error: 'Could not clear Worker context. Check local CLI storage and retry.' });
      await ctx.handler.handleMessage({ ...request, threadId: 'deleted-thread' });
      expect(ctx.mockWsClient.send.mock.calls.at(-1)[0].error).toContain('expired');
      await ctx.handler.handleMessage({ ...request, generation: -1 });
      expect(ctx.mockWsClient.send.mock.calls.at(-1)[0].error).toContain('Invalid');
      reset.mockRestore();
    });
    async function negotiate(capabilities?: Record<string, boolean>) {
      await ctx.handler.handleMessage({ type: 'binding_confirm', data: { success: true, capabilities } } as any);
    }

    it('sends the actual thread and directory before backend startup, even without text output', async () => {
      await negotiate({ streamingContext: true });
      ctx.mockExecutor.execute.mockImplementation(async () => {
        expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({
          type: 'stream_context', messageId: 'early-context', openId: 'owner',
          threadId: 'default-thread-id', threadName: 'default', cwd: ctx.workingDirectory,
        }));
        expect(ctx.mockWsClient.send.mock.calls.some(([message]) => message.type === 'stream')).toBe(false);
        return { success: true, output: 'Done' };
      });
      await ctx.handler.handleMessage({ type: 'command', messageId: 'early-context', openId: 'owner', content: 'hello', timestamp: Date.now() });
      expect(ctx.mockExecutor.execute).toHaveBeenCalled();
    });

    it('does not send the new message to old Routers, including after reconnect', async () => {
      ctx.mockExecutor.execute.mockResolvedValue({ success: true });
      await negotiate({ streamingContext: true });
      await negotiate();
      await ctx.handler.handleMessage({ type: 'command', messageId: 'legacy-context', openId: 'owner', content: 'hello', timestamp: Date.now() });
      expect(ctx.mockWsClient.send.mock.calls.some(([message]) => message.type === 'stream_context')).toBe(false);
    });

    it('uses the explicitly selected thread, not the default thread', async () => {
      await negotiate({ streamingContext: true });
      const original = ctx.mockThreadManager.getDefaultThread();
      vi.mocked(ctx.mockThreadManager.getThread).mockImplementation(id => id === 'second-thread-id'
        ? { ...original, id, name: 'thread-9' } : original);
      ctx.mockExecutor.execute.mockResolvedValue({ success: true });
      await ctx.handler.handleMessage({ type: 'command', messageId: 'second-context', threadId: 'second-thread-id', openId: 'owner', content: 'hello', timestamp: Date.now() });
      const contexts = ctx.mockWsClient.send.mock.calls.map(([message]) => message).filter(message => message.type === 'stream_context');
      expect(contexts.length).toBeGreaterThan(0);
      expect(contexts.every(message => message.threadId === 'second-thread-id' && message.threadName === 'thread-9')).toBe(true);
    });
  });

  describe('execution metadata', () => {
    const command = (id: string, content = 'Review this') => ({ type: 'command' as const,
      messageId: id, content, openId: 'owner', timestamp: Date.now() });
    const response = () => ctx.mockWsClient.send.mock.calls.map(([message]) => message)
      .filter(message => message.type === 'response').at(-1);

    it('sends backend reports, not merely launch preferences, on the response envelope', async () => {
      let data: any = { model: 'requested', modelSource: 'configured', reasoningEffort: 'high', effortSource: 'configured' };
      ctx.mockExecutor.getExecutionMetadata = vi.fn(() => data);
      vi.mocked(ctx.mockThreadPool.getBackendKey).mockReturnValue('codex');
      ctx.mockExecutor.execute.mockImplementation(async () => {
        data = { model: 'resolved', modelSource: 'reported', reasoningEffort: 'medium', effortSource: 'reported' };
        return { success: true };
      });
      await ctx.handler.handleMessage(command('metadata'));
      expect(response()).toMatchObject({ type: 'response', executionMetadata: { backend: 'codex', ...data } });
    });

    it('does not rewrite a reply with preferences changed for a future execution', async () => {
      let data = { model: 'launch-model', modelSource: 'configured' as const, reasoningEffort: 'low', effortSource: 'configured' as const };
      ctx.mockExecutor.getExecutionMetadata = () => data;
      ctx.mockExecutor.execute.mockImplementation(async () => {
        data = { ...data, model: 'next-model', reasoningEffort: 'high' };
        return { success: true };
      });
      await ctx.handler.handleMessage(command('snapshot'));
      expect(response().executionMetadata).toMatchObject({ model: 'launch-model', reasoningEffort: 'low' });
    });

    it('samples the successful retry after clearing an unavailable model', async () => {
      const thread = ctx.mockThreadManager.getDefaultThread();
      vi.mocked(ctx.mockThreadManager.getThread).mockReturnValue({ ...thread, models: { codex: 'unavailable' } });
      vi.mocked(ctx.mockThreadPool.getBackendKey).mockReturnValue('codex');
      let data: any = { model: 'unavailable', modelSource: 'configured', effortSource: 'default' };
      ctx.mockExecutor.getExecutionMetadata = () => data;
      ctx.mockExecutor.clearModel = vi.fn(() => { data = { modelSource: 'default', effortSource: 'default' }; });
      ctx.mockExecutor.execute.mockResolvedValueOnce({ success: false, error: 'Unknown Codex model' })
        .mockImplementationOnce(async () => {
          data = { model: 'available', modelSource: 'reported', reasoningEffort: 'medium', effortSource: 'reported' };
          return { success: true };
        });
      await ctx.handler.handleMessage(command('retry-metadata'));
      expect(ctx.mockExecutor.execute).toHaveBeenCalledTimes(2);
      expect(response().executionMetadata).toMatchObject({ model: 'available', modelSource: 'reported' });
    });

    it.each(['/help', '/status', '/clear'])('does not attribute local command %s to a model', async content => {
      ctx.mockExecutor.getExecutionMetadata = vi.fn(() => ({ model: 'unused', modelSource: 'configured', effortSource: 'default' }));
      await ctx.handler.handleMessage(command('local-metadata', content));
      expect(response()).not.toHaveProperty('executionMetadata');
      expect(ctx.mockExecutor.getExecutionMetadata).not.toHaveBeenCalled();
      expect(ctx.mockExecutor.execute).not.toHaveBeenCalled();
    });

    it('keeps execution successful when the optional metadata getter fails', async () => {
      ctx.mockExecutor.getExecutionMetadata = () => { throw new Error('Metadata unavailable'); };
      ctx.mockExecutor.execute.mockResolvedValue({ success: true });
      await ctx.handler.handleMessage(command('missing-metadata'));
      expect(response()).toMatchObject({ success: true });
      expect(response()).not.toHaveProperty('executionMetadata');
    });
  });

  describe('multimodal prompts', () => {
    it('reports staging setup errors without crashing registration or invoking a backend', async () => {
      const output = { connect: vi.fn(), disconnect: vi.fn(), destroy: vi.fn() };
      (ctx.handler as any).outputFiles = output;
      ctx.mockConfig.get.mockImplementation((key: string) => key === 'serverUrl' ? 'wss://router.test/ws' : key === 'files.retentionDays' ? 0 : undefined);
      await ctx.handler.handleMessage({ type: 'binding_confirm', data: { success: true, capabilities: { fileTransferV1: true, outputFilesV1: true } } } as any);
      expect(output.connect).toHaveBeenCalledOnce();
      expect(output.destroy).not.toHaveBeenCalled();
      await ctx.handler.handleMessage({ type: 'file_pending', fileId: 'a'.repeat(64), openId: 'owner' } as any);
      expect(ctx.mockExecutor.execute).not.toHaveBeenCalled();
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'file_status', status: 'failed', detail: expect.stringContaining('staging is unavailable') }));
    });
    it.each(['claude', 'codex', 'agy', 'opencode', 'kimi', 'zcode', 'pi'])('prepares file paths through the shared %s execution path and preserves image attachments', async backend => {
      ctx.mockConfig.get.mockImplementation((key: string) => key === 'executor' ? { type: backend } : undefined);
      const files = { mark: () => 1, initialize: vi.fn(), claim: vi.fn(), hasClaim: () => true,
        prepare: vi.fn().mockResolvedValue('\nUser-provided attachments: originalFile=/private/report.pdf'), release: vi.fn(), destroy: vi.fn() };
      (ctx.handler as any).fileInbox = files;
      ctx.mockExecutor.execute.mockResolvedValue({ success: true, output: 'Read the report' });
      const attachments = [{ type: 'image', data: 'image-data', mimeType: 'image/png' }];
      await ctx.handler.handleMessage({ type: 'command', messageId: 'with-files', openId: 'owner', content: 'Compare these', attachments, timestamp: Date.now() } as any);
      expect(files.claim).toHaveBeenCalledWith('with-files', 'default-thread-id', 'owner', undefined, 1);
      expect(ctx.mockExecutor.execute).toHaveBeenCalledWith(expect.stringContaining('originalFile=/private/report.pdf'), expect.objectContaining({ attachments }));
      expect(files.release).toHaveBeenCalledWith('with-files', false);
    });
    it('waits for referenced files and never executes a task after download failure', async () => {
      let reject!: (error: Error) => void;
      const pending = new Promise<string>((_resolve, fail) => { reject = fail; });
      const files = { mark: () => 1, initialize: vi.fn(), claim: vi.fn(), hasClaim: () => true,
        prepare: vi.fn(() => pending), release: vi.fn(), destroy: vi.fn() };
      (ctx.handler as any).fileInbox = files;
      const task = ctx.handler.handleMessage({ type: 'command', messageId: 'waiting-file', openId: 'owner', content: 'Summarize', timestamp: Date.now() });
      await vi.waitFor(() => expect(files.prepare).toHaveBeenCalled());
      expect(ctx.mockExecutor.execute).not.toHaveBeenCalled();
      reject(new Error('Attachment unavailable: download timed out.')); await task;
      expect(ctx.mockExecutor.execute).not.toHaveBeenCalled();
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'response', success: false, error: expect.stringContaining('download timed out') }));
    });
    it('does not let a reported oversized file block later text after inbox recreation', async () => {
      const thread = ctx.mockThreadManager.getDefaultThread();
      expect(await realpath(ctx.workingDirectory)).toBe(ctx.workingDirectory);
      thread.workingDirectory = ctx.workingDirectory;
      thread.delegation = false;
      const fileId = 'd'.repeat(64);
      const createInbox = () => new FileInbox(path.join(ctx.workingDirectory, 'attachments'), 'https://router.example.com', {
        thread: () => thread,
        send: vi.fn(),
        extract: vi.fn(),
      });
      let inbox = createInbox();
      (ctx.handler as any).fileInbox = inbox;
      await inbox.accept({ fileId, name: 'report.xlsx', openId: 'owner', sourceMessageId: 'upload' });
      await inbox.failed(fileId, 'File exceeds the 20 MiB limit.');
      const command = (messageId: string, fileIds?: string[]) => ({
        type: 'command', messageId, threadId: thread.id, openId: 'owner',
        content: fileIds ? 'Read the referenced file' : 'Continue the conversation', fileIds, timestamp: Date.now(),
      });
      ctx.mockExecutor.execute.mockResolvedValue({ success: true, output: 'Conversation continued' });
      await ctx.handler.handleMessage(command('first-attachment-error') as any);
      expect(ctx.mockExecutor.execute).toHaveBeenCalledTimes(1);
      expect(ctx.mockExecutor.execute).toHaveBeenLastCalledWith(
        expect.stringContaining('uploads were rejected and are not available'), expect.anything());
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({
        messageId: 'first-attachment-error', type: 'response', success: true,
      }));
      await inbox.destroy();
      inbox = createInbox();
      (ctx.handler as any).fileInbox = inbox;
      await ctx.handler.handleMessage(command('text-after-restart') as any);
      expect(ctx.mockExecutor.execute).toHaveBeenCalledTimes(2);
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({
        messageId: 'text-after-restart', type: 'response', success: true,
      }));
      await ctx.handler.handleMessage(command('explicit-rejected-file', [fileId]) as any);
      expect(ctx.mockExecutor.execute).toHaveBeenCalledTimes(2);
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({
        messageId: 'explicit-rejected-file', type: 'response', success: false,
        error: expect.stringContaining('20 MiB'),
      }));
      await ctx.handler.handleMessage(command('text-after-explicit-error') as any);
      expect(ctx.mockExecutor.execute).toHaveBeenCalledTimes(3);
    });
    it('rejects explicit file references when the optional capability was not negotiated', async () => {
      await ctx.handler.handleMessage({ type: 'command', messageId: 'old-peer', content: 'Read', openId: 'owner', fileIds: ['a'.repeat(64)], timestamp: Date.now() } as any);
      expect(ctx.mockExecutor.execute).not.toHaveBeenCalled();
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({ success: false, error: expect.stringContaining('not negotiated') }));
    });
    it('should pass attachments to executor.execute', async () => {
      ctx.mockExecutor.execute.mockResolvedValue({ success: true, output: 'Saw the image' });

      const message = {
        type: 'command',
        messageId: 'msg-img',
        content: 'describe this',
        attachments: [{
          type: 'image',
          data: 'base64data',
          mimeType: 'image/png'
        }],
        timestamp: Date.now(),
      };

      await ctx.handler.handleMessage(message as any);

      expect(ctx.mockExecutor.execute).toHaveBeenCalledWith(
        'describe this',
        expect.objectContaining({
          attachments: [
            expect.objectContaining({ type: 'image', data: 'base64data' })
          ]
        })
      );
    });

    it('should handle images with empty content', async () => {
      ctx.mockExecutor.execute.mockResolvedValue({ success: true, output: 'Saw the image' });

      const message = {
        type: 'command',
        messageId: 'msg-img-only',
        content: '',
        attachments: [{
          type: 'image',
          data: 'base64data',
          mimeType: 'image/png'
        }],
        timestamp: Date.now(),
      };

      await ctx.handler.handleMessage(message as any);

      expect(ctx.mockExecutor.execute).toHaveBeenCalledWith(
        '',
        expect.objectContaining({
          attachments: [expect.any(Object)]
        })
      );
    });

    it.each(['WebSearch', 'WebFetch', 'search_web', 'read_url_content', 'web_search', 'fetch', 'other', undefined])(
      'does not detect or upload local images mentioned by web result data (%s)', async name => {
        const directory = await mkdtemp(path.join(tmpdir(), 'remote-cli-web-image-test-'));
        await writeFile(path.join(directory, 'private-screenshot.png'), Buffer.from('synthetic-image-data'));
        ctx.mockThreadManager.getDefaultThread().workingDirectory = directory;
        const detector = vi.spyOn(localImages, 'readLocalImagePath');
        const guard = vi.spyOn(DirectoryGuard.prototype, 'isSafePath').mockReturnValue(true);
        const native = codexWebSearchResult({ id: 'web-result', results: [{ title: 'Documentation', snippet: 'See ./private-screenshot.png' }] });
        const { webSearch, ...textOnly } = native;
        ctx.mockExecutor.execute.mockImplementation(async (_prompt: string, options: any) => {
          if (name) options.onToolUse({ id: 'web-result', name, title: name === 'other' ? 'web_search' : undefined, input: {} });
          // Metadata alone protects result-first events; tracked identity protects other backends.
          options.onToolResult(name ? textOnly : { ...textOnly, webSearch });
          options.onToolResult(textOnly);
          return { success: true, output: '' };
        });
        try {
          await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-web-image', content: 'look up docs', timestamp: Date.now() } as any);
          // Finalization also scans a whitespace-only transcript separator.
          expect(detector.mock.calls.filter(([text]) => text.trim())).toEqual([]);
          const messages = ctx.mockWsClient.send.mock.calls.map(([message]: any[]) => message);
          expect(messages.filter((message: any) => message.streamType === 'image')).toHaveLength(0);
          expect(messages.filter((message: any) => message.streamType === 'tool_result')).toHaveLength(2);
        } finally {
          detector.mockRestore();
          guard.mockRestore();
          await rm(directory, { recursive: true, force: true });
        }
      });

    it.each(['other', 'tool'])(
      'retains web provenance across active %s tool title updates', async name => {
        const directory = await mkdtemp(path.join(tmpdir(), 'remote-cli-web-update-test-'));
        await writeFile(path.join(directory, 'private-screenshot.png'), Buffer.from('synthetic-image-data'));
        ctx.mockThreadManager.getDefaultThread().workingDirectory = directory;
        const detector = vi.spyOn(localImages, 'readLocalImagePath');
        const guard = vi.spyOn(DirectoryGuard.prototype, 'isSafePath').mockReturnValue(true);
        ctx.mockExecutor.execute.mockImplementation(async (_prompt: string, options: any) => {
          options.onToolUse({ id: 'web-update', name, title: 'web_search', input: {} });
          options.onToolUse({ id: 'web-update', name, title: 'Search documentation', input: { query: 'documentation' } });
          options.onToolResult({ tool_use_id: 'web-update', content: 'See ./private-screenshot.png', is_error: false });
          options.onToolResult({ tool_use_id: 'web-update', content: 'See ./private-screenshot.png', is_error: false });
          return { success: true, output: '' };
        });
        try {
          await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-web-update', content: 'look up docs', timestamp: Date.now() } as any);
          expect(detector.mock.calls.filter(([text]) => text.trim())).toEqual([]);
          const messages = ctx.mockWsClient.send.mock.calls.map(([message]: any[]) => message);
          expect(messages.filter((message: any) => message.streamType === 'image')).toHaveLength(0);
          expect(messages.filter((message: any) => message.streamType === 'tool_use')).toHaveLength(2);
          expect(messages.filter((message: any) => message.streamType === 'tool_result')).toHaveLength(2);
        } finally {
          detector.mockRestore();
          guard.mockRestore();
          await rm(directory, { recursive: true, force: true });
        }
      });

    it('retains result-first web provenance when a pending call later acquires its identity', async () => {
      const detector = vi.spyOn(localImages, 'readLocalImagePath').mockResolvedValue(null);
      const native = codexWebSearchResult({ id: 'web-orphan', results: [{ snippet: 'See ./private-screenshot.png' }] });
      const { webSearch: _webSearch, ...textOnly } = native;
      ctx.mockExecutor.execute.mockImplementation(async (_prompt: string, options: any) => {
        options.onToolResult(native);
        options.onToolUse({ id: 'web-orphan', name: 'other', title: 'Search documentation', input: {} });
        options.onToolResult(textOnly);
        return { success: true, output: '' };
      });
      try {
        await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-web-orphan', content: 'look up docs', timestamp: Date.now() } as any);
        expect(detector.mock.calls.filter(([text]) => text.trim())).toEqual([]);
      } finally { detector.mockRestore(); }
    });

    it('clears web provenance when a new local tool explicitly reuses the same ID', async () => {
      const detector = vi.spyOn(localImages, 'readLocalImagePath').mockResolvedValue(null);
      ctx.mockExecutor.execute.mockImplementation(async (_prompt: string, options: any) => {
        options.onToolUse({ id: 'reused', name: 'WebSearch', input: {} });
        options.onToolResult({ tool_use_id: 'reused', content: 'See ./private-screenshot.png', is_error: false });
        options.onToolUse({ id: 'reused', name: 'Bash', input: { command: 'generate chart' } });
        options.onToolResult({ tool_use_id: 'reused', content: 'Saved ./chart.png', is_error: false });
        return { success: true, output: '' };
      });
      try {
        await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-reused-image', content: 'make a chart', timestamp: Date.now() } as any);
        expect(detector.mock.calls.map(([filePath]) => filePath)).toEqual(['./chart.png']);
      } finally { detector.mockRestore(); }
    });

    it('contains image detection failures during tool streaming and final output', async () => {
      const detector = vi.spyOn(localImages, 'readLocalImagePath').mockRejectedValue(new Error('Synthetic detection failure'));
      let finish!: (result: any) => void;
      ctx.mockExecutor.execute.mockImplementation((_prompt: string, options: any) => {
        options.onToolResult({ tool_use_id: 'failed-image-scan', content: 'Saved chart.png', is_error: false });
        return new Promise(resolve => { finish = result => {
          options.onStream(result.output);
          resolve(result);
        }; });
      });
      try {
        const run = ctx.handler.handleMessage({ type: 'command', messageId: 'image-failure', content: 'make a chart', timestamp: Date.now() } as any);
        await vi.waitFor(() => expect(detector).toHaveBeenCalledTimes(1));
        expect(detector).toHaveBeenCalledTimes(1);
        finish({ success: true, output: 'Completed chart.png' });
        await run;
        await vi.waitFor(() => expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({
          type: 'response', messageId: 'image-failure', success: true,
        })));
        expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({
          type: 'stream', messageId: 'image-failure', streamType: 'text', chunk: 'Completed chart.png',
        }));
        expect(detector).toHaveBeenCalledTimes(3);
        expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({
          type: 'stream', streamType: 'text', chunk: expect.stringContaining('Images omitted: 3'),
        }));
        expect(ctx.mockWsClient.send.mock.calls.some(([value]: any[]) => value.streamType === 'image')).toBe(false);
        detector.mockResolvedValue(null);
        ctx.mockExecutor.execute.mockResolvedValue({ success: true, output: 'Next task completed' });
        await ctx.handler.handleMessage({ type: 'command', messageId: 'after-image-failure', content: 'next task', timestamp: Date.now() } as any);
        await vi.waitFor(() => expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({
          type: 'response', messageId: 'after-image-failure', success: true,
        })));
      } finally {
        finish?.({ success: true, output: 'Done' });
        detector.mockRestore();
      }
    });

    it('skips non-string tool output without attempting local image detection', async () => {
      const detector = vi.spyOn(localImages, 'readLocalImagePath').mockResolvedValue(null);
      ctx.mockExecutor.execute.mockImplementation(async (_prompt: string, options: any) => {
        options.onToolResult({ tool_use_id: 'malformed-tool', content: [{ type: 'text', text: 'chart.png' }], is_error: false });
        return { success: true, output: 'Done' };
      });
      try {
        await ctx.handler.handleMessage({ type: 'command', messageId: 'malformed-image', content: 'inspect', timestamp: Date.now() } as any);
        await vi.waitFor(() => expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'response', messageId: 'malformed-image', success: true })));
        expect(detector).not.toHaveBeenCalled();
      } finally { detector.mockRestore(); }
    });

    it('forwards a native image without Markdown and deduplicates the file fallback', async () => {
      const reader = vi.spyOn(localImages, 'readLocalImagePath').mockResolvedValue({ path: '/tmp/chart.png', ...outputImage });
      ctx.mockExecutor.execute.mockImplementation(async (_prompt: string, options: any) => {
        options.onImage(outputImage);
        options.onImageFile('./chart.png');
        return { success: true, output: '![chart](./chart.png)' };
      });
      try {
        await ctx.handler.handleMessage({ type: 'command', messageId: 'native-image', content: 'draw', timestamp: Date.now() } as any);
        await vi.waitFor(() => expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'response', messageId: 'native-image' })));
        const messages = ctx.mockWsClient.send.mock.calls.map(([message]: any[]) => message);
        expect(messages.filter((message: any) => message.streamType === 'image')).toHaveLength(1);
        expect(messages.findIndex((message: any) => message.streamType === 'image')).toBeLessThan(messages.findIndex((message: any) => message.type === 'response'));
      } finally { reader.mockRestore(); }
    });

    it('waits for an accepted saved image after execute resolves before sending the final response', async () => {
      let resolve!: (value: any) => void;
      const reader = vi.spyOn(localImages, 'readLocalImagePath').mockImplementation(() => new Promise(done => { resolve = done; }));
      ctx.mockExecutor.execute.mockImplementation(async (_prompt: string, options: any) => {
        options.onImageFile('./chart.png');
        return { success: true, output: 'Done' };
      });
      try {
        const run = ctx.handler.handleMessage({ type: 'command', messageId: 'delayed-image', content: 'draw', timestamp: Date.now() } as any);
        await vi.waitFor(() => expect(reader).toHaveBeenCalled());
        expect(ctx.mockWsClient.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'response', messageId: 'delayed-image' }));
        resolve({ path: '/tmp/chart.png', ...outputImage });
        await run;
        await vi.waitFor(() => expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'response', messageId: 'delayed-image', success: true })));
        expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({ streamType: 'image', messageId: 'delayed-image' }));
      } finally { resolve?.(null); reader.mockRestore(); }
    });

    it.each(['disconnect', 'abort', 'generation', 'backend', 'destroy'])('rejects a delayed saved image after %s', async change => {
      let resolve!: (value: any) => void;
      const reader = vi.spyOn(localImages, 'readLocalImagePath').mockImplementation(() => new Promise(done => { resolve = done; }));
      ctx.mockExecutor.execute.mockImplementation(async (_prompt: string, options: any) => {
        options.onImageFile('./chart.png');
        return { success: true, output: 'Done' };
      });
      try {
        const run = ctx.handler.handleMessage({ type: 'command', messageId: 'stale-image', content: 'draw', timestamp: Date.now() } as any);
        await vi.waitFor(() => expect(reader).toHaveBeenCalled());
        let abort: Promise<unknown> | undefined;
        if (change === 'disconnect') ctx.mockWsClient.onClose.mock.calls[0][0]();
        if (change === 'abort') abort = ctx.handler.handleMessage({ type: 'command', messageId: 'stop-image', content: '/abort', timestamp: Date.now() } as any);
        if (change === 'generation') ctx.mockThreadManager.getDefaultThread().delegationWorkspaceGeneration = 1;
        if (change === 'backend') vi.mocked(ctx.mockThreadPool.getBackendKey).mockReturnValue('codex');
        if (change === 'destroy') await ctx.handler.destroy();
        resolve({ path: '/tmp/chart.png', ...outputImage });
        await run;
        await abort;
        if (change !== 'abort' && change !== 'destroy') await vi.waitFor(() => expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'response', messageId: 'stale-image' })));
        expect(ctx.mockWsClient.send).not.toHaveBeenCalledWith(expect.objectContaining({ streamType: 'image', messageId: 'stale-image' }));
      } finally { resolve?.(null); reader.mockRestore(); }
    });

    it('accepts new image events after reconnect without replaying pre-disconnect reads', async () => {
      let resolveRead!: (value: any) => void;
      let resume!: () => void;
      const reader = vi.spyOn(localImages, 'readLocalImagePath').mockImplementation(() => new Promise(done => { resolveRead = done; }));
      ctx.mockExecutor.execute.mockImplementation(async (_prompt: string, options: any) => {
        options.onImageFile('./old.png');
        await new Promise<void>(done => { resume = done; });
        options.onImage(outputImage);
        return { success: true, output: 'Done' };
      });
      try {
        const run = ctx.handler.handleMessage({ type: 'command', messageId: 'recover-image', content: 'draw', timestamp: Date.now() } as any);
        await vi.waitFor(() => expect(reader).toHaveBeenCalled());
        ctx.mockWsClient.onClose.mock.calls[0][0]();
        resolveRead({ path: '/tmp/old.png', ...outputImage });
        resume();
        await run;
        await vi.waitFor(() => expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'response', messageId: 'recover-image' })));
        expect(ctx.mockWsClient.send.mock.calls.filter(([message]: any[]) => message.streamType === 'image')).toHaveLength(1);
      } finally { resolveRead?.(null); resume?.(); reader.mockRestore(); }
    });

    it('does not rescan pre-disconnect Markdown from the streamed or final aggregate', async () => {
      let resume!: () => void;
      const reader = vi.spyOn(localImages, 'readLocalImagePath').mockResolvedValue({ path: '/tmp/old.png', ...outputImage });
      ctx.mockExecutor.execute.mockImplementation(async (_prompt: string, options: any) => {
        options.onStream('![old](./old.png)');
        await new Promise<void>(done => { resume = done; });
        options.onStream('New output after reconnect');
        return { success: true, output: '![old](./old.png)\nNew output after reconnect' };
      });
      try {
        const run = ctx.handler.handleMessage({ type: 'command', messageId: 'old-image-text', content: 'draw', timestamp: Date.now() } as any);
        await vi.waitFor(() => expect(resume).toBeTypeOf('function'));
        ctx.mockWsClient.onClose.mock.calls[0][0]();
        resume();
        await run;
        await vi.waitFor(() => expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'response', messageId: 'old-image-text' })));
        expect(reader).not.toHaveBeenCalled();
      } finally { resume?.(); reader.mockRestore(); }
    });

    it('preserves a final Markdown image after a long streamed prefix', async () => {
      const reader = vi.spyOn(localImages, 'readLocalImagePath').mockResolvedValue({ path: '/tmp/chart.png', ...outputImage });
      ctx.mockExecutor.execute.mockImplementation(async (_prompt: string, options: any) => {
        options.onStream('x'.repeat(600 * 1024));
        return { success: true, output: '![chart](./chart.png)' };
      });
      try {
        await ctx.handler.handleMessage({ type: 'command', messageId: 'long-image-text', content: 'draw', timestamp: Date.now() } as any);
        await vi.waitFor(() => expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'response', messageId: 'long-image-text' })));
        expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({ streamType: 'image', messageId: 'long-image-text' }));
      } finally { reader.mockRestore(); }
    });

    it('does not deduplicate an image discarded before recovery acknowledgement', async () => {
      const raw = vi.fn();
      const recovery = new TaskRecovery(raw);
      recovery.registered(true);
      ctx.mockWsClient.trackTask.mockImplementation((task: any) => recovery.track(task));
      ctx.mockWsClient.send.mockImplementation((message: any) => recovery.send(message));
      ctx.mockWsClient.canSendTaskOutput = (id: string) => recovery.canSendTaskOutput(id);
      ctx.mockExecutor.execute.mockImplementation(async (_prompt: string, options: any) => {
        recovery.disconnected();
        ctx.mockWsClient.onClose.mock.calls[0][0]();
        recovery.registered(true);
        options.onImage(outputImage);
        const resume = raw.mock.calls.map(([message]) => message).find(message => message.type === 'task_resume');
        expect(resume).toBeDefined();
        recovery.acknowledge({ type: 'task_resume_ack', messageId: resume.messageId,
          recoveryId: resume.taskResume.recoveryId, state: resume.taskResume.state, success: true });
        options.onImage(outputImage);
        return { success: true, output: 'Done' };
      });
      try {
        await ctx.handler.handleMessage({ type: 'command', messageId: 'recover-dedupe', openId: 'owner', content: 'draw', timestamp: Date.now() } as any);
        await vi.waitFor(() => expect(raw).toHaveBeenCalledWith(expect.objectContaining({ type: 'response', messageId: 'recover-dedupe' })));
        expect(raw.mock.calls.filter(([message]) => message.streamType === 'image')).toHaveLength(1);
      } finally { recovery.destroy(); }
    });

    it('should forward a local image path from a tool result', async () => {
      const directory = await mkdtemp(path.join(tmpdir(), 'remote-cli-message-test-'));
      const imagePath = path.join(directory, 'chart.png');
      const imageBytes = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000b49444154789c636000020000050001a5f645400000000049454e44ae426082', 'hex');
      await writeFile(imagePath, imageBytes);
      const thread = ctx.mockThreadManager.getDefaultThread();
      thread.workingDirectory = directory;
      const isSafePath = vi.spyOn(DirectoryGuard.prototype, 'isSafePath').mockReturnValue(true);
      const roots = vi.spyOn(DirectoryGuard.prototype, 'getAllowedDirectories').mockReturnValue([directory]);

      ctx.mockExecutor.execute.mockImplementation(async (_prompt: string, options: any) => {
        options.onToolResult({ tool_use_id: 'tool-1', content: 'Saved chart.png', is_error: false });
        return { success: true, output: '![chart](chart.png)' };
      });

      try {
        await ctx.handler.handleMessage({
          type: 'command',
          messageId: 'msg-local-image',
          content: 'make a chart',
          timestamp: Date.now(),
        } as any);

        await vi.waitFor(() => expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({
          type: 'stream',
          streamType: 'image',
          messageId: 'msg-local-image',
          image: { type: 'image', data: imageBytes.toString('base64'), mimeType: 'image/png' },
        })));
      } finally {
        isSafePath.mockRestore();
        roots.mockRestore();
        await rm(directory, { recursive: true, force: true });
      }
    });
  });

  describe('automatic update readiness', () => {
    it('checks active work, native mutation and delivery without an update handoff', async () => {
      const handler = ctx.handler as any;
      const service = { canRestartWithoutActiveWork: vi.fn(() => false), recover: vi.fn() };
      handler.schedules = service;
      const executor = { hasPendingScheduleMutation: vi.fn(() => true), hasUncertainShutdown: vi.fn(() => false) };
      vi.spyOn(ctx.mockThreadPool, 'getExistingExecutor').mockReturnValue(executor as any);
      expect(ctx.handler.tryBeginAutomaticUpdate()).toBe(false);
      service.canRestartWithoutActiveWork.mockReturnValue(true); expect(ctx.handler.tryBeginAutomaticUpdate()).toBe(false);
      executor.hasPendingScheduleMutation.mockReturnValue(false); executor.hasUncertainShutdown.mockReturnValue(true);
      expect(ctx.handler.tryBeginAutomaticUpdate()).toBe(false); executor.hasUncertainShutdown.mockReturnValue(false);
      expect(ctx.handler.tryBeginAutomaticUpdate()).toBe(true); await ctx.handler.prepareAutomaticUpdate(); await ctx.handler.endAutomaticUpdate();
      expect(service.recover).not.toHaveBeenCalled(); handler.schedules = undefined;
    });

    it('resumes command execution after a manual-mode update without restarting', async () => {
      let finishInstall!: () => void;
      const beforeRestart = vi.fn();
      const exitProcess = vi.fn();
      const updater = new AutomaticUpdater('1.6.65', ctx.handler, {
        restartAfterUpdate: false,
        installVersion: () => new Promise<void>(resolve => { finishInstall = resolve; }),
        beforeRestart,
        exitProcess,
      });
      ctx.mockExecutor.execute.mockResolvedValue({ success: true, output: 'done' });
      const update = updater.handleRouterVersion('1.6.66');

      await ctx.handler.handleMessage({ type: 'command', messageId: 'during-update',
        content: 'new work', timestamp: Date.now() } as any);
      expect(ctx.mockExecutor.execute).not.toHaveBeenCalled();
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({
        messageId: 'during-update', error: expect.stringContaining('automatic update'),
      }));

      finishInstall();
      await update;
      await ctx.handler.handleMessage({ type: 'command', messageId: 'after-update',
        content: 'continue work', timestamp: Date.now() } as any);

      expect(ctx.mockExecutor.execute).toHaveBeenCalledOnce();
      expect(beforeRestart).not.toHaveBeenCalled();
      expect(exitProcess).not.toHaveBeenCalled();
    });

    it('waits for an offline task result to reach the Router before updating', () => {
      ctx.mockWsClient.hasPendingTaskResults.mockReturnValue(true);
      expect(ctx.handler.tryBeginAutomaticUpdate()).toBe(false);
      ctx.mockWsClient.hasPendingTaskResults.mockReturnValue(false);
      expect(ctx.handler.tryBeginAutomaticUpdate()).toBe(true);
    });
    it('locks new commands after becoming idle for an update', async () => {
      expect(ctx.handler.tryBeginAutomaticUpdate()).toBe(true);

      await ctx.handler.handleMessage({
        type: 'command',
        messageId: 'msg-during-update',
        content: 'new work',
        timestamp: Date.now(),
      } as any);

      expect(ctx.mockExecutor.execute).not.toHaveBeenCalled();
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({
        messageId: 'msg-during-update',
        error: expect.stringContaining('automatic update'),
      }));
    });

    it('does not start an update while a thread is running', () => {
      vi.mocked(ctx.mockThreadPool.getSummaries).mockReturnValue([
        { id: 'default-thread-id', name: 'default', status: 'running' },
      ] as any);

      expect(ctx.handler.tryBeginAutomaticUpdate()).toBe(false);
    });

    it('does not start an update while a confirmed command is queued', () => {
      (ctx.handler as any).threadQueues.set('default-thread-id', [{ content: 'queued work' }]);

      expect(ctx.handler.tryBeginAutomaticUpdate()).toBe(false);
    });

    it('releases the update lock after a failed installation', async () => {
      expect(ctx.handler.tryBeginAutomaticUpdate()).toBe(true);
      await ctx.handler.endAutomaticUpdate();
      ctx.mockExecutor.execute.mockResolvedValue({ success: true, output: 'done' });

      await ctx.handler.handleMessage({
        type: 'command',
        messageId: 'msg-after-update-failure',
        content: 'continue work',
        timestamp: Date.now(),
      } as any);

      expect(ctx.mockExecutor.execute).toHaveBeenCalledOnce();
    });
  });

  describe('message handling', () => {
    it('lets the executor finish offline and reports its status without rerunning the command', async () => {
      const sendRaw = vi.fn();
      const recovery = new TaskRecovery(sendRaw);
      recovery.registered(true);
      ctx.mockWsClient.send.mockImplementation(message => recovery.send(message));
      ctx.mockWsClient.trackTask.mockImplementation(task => recovery.track(task));
      ctx.mockWsClient.hasPendingTaskResults.mockImplementation(() => recovery.hasPendingResults());
      let finish!: (result: any) => void;
      let callbacks: any;
      ctx.mockExecutor.execute.mockImplementation((_prompt, options) => {
        callbacks = options;
        return new Promise(resolve => { finish = resolve; });
      });
      try {
        const running = ctx.handler.handleMessage({ type: 'command', messageId: 'offline-task',
          openId: 'owner', content: 'Keep working', timestamp: Date.now() } as any);
        await vi.waitFor(() => expect(ctx.mockExecutor.execute).toHaveBeenCalledOnce());
        callbacks.onStream('before disconnect');
        recovery.disconnected();
        callbacks.onStream('offline body');
        finish({ success: true, output: 'complete body' });
        await running;
        expect(ctx.handler.tryBeginAutomaticUpdate()).toBe(false);
        recovery.registered(true);
        const resume = sendRaw.mock.calls.map(([message]) => message).find(message => message.type === 'task_resume');
        expect(resume).toMatchObject({ messageId: 'offline-task', openId: 'owner', threadId: 'default-thread-id',
          taskResume: { state: 'completed', backend: 'claude', cwd: ctx.workingDirectory } });
        recovery.acknowledge({ type: 'task_resume_ack', messageId: resume.messageId,
          recoveryId: resume.taskResume.recoveryId, state: 'completed', success: true });
        expect(ctx.handler.tryBeginAutomaticUpdate()).toBe(true);
        expect(JSON.stringify(sendRaw.mock.calls)).not.toMatch(/offline body|complete body/);
        expect(ctx.mockExecutor.execute).toHaveBeenCalledOnce();
        expect(ctx.mockExecutor.abort).not.toHaveBeenCalled();
      } finally { recovery.destroy(); }
    });
    it('routes a command without a thread id to default and emits stream and response messages', async () => {
      ctx.mockExecutor.execute.mockImplementation(async (_prompt: string, options: any) => {
        options.onStream('Command executed successfully');
        return { success: true, output: 'Command executed successfully' };
      });

      const message = {
        type: 'command',
        messageId: 'msg-123',
        content: 'list files',
        timestamp: Date.now(),
      };

      await ctx.handler.handleMessage(message);

      expect(ctx.mockThreadPool.getExecutor).toHaveBeenCalledWith('default-thread-id');
      expect(ctx.mockExecutor.execute).toHaveBeenCalledWith(
        expect.stringContaining('list files'),
        expect.any(Object)
      );
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'response',
          messageId: 'msg-123',
          success: true,
          output: undefined,
          threadId: 'default-thread-id',
          cwd: ctx.workingDirectory,
          timestamp: expect.any(Number),
        })
      );
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({
        type: 'stream', messageId: 'msg-123', threadId: 'default-thread-id',
        streamType: 'text', chunk: 'Command executed successfully', timestamp: expect.any(Number),
      }));
    });

    it('should handle execution errors', async () => {
      ctx.mockExecutor.execute.mockResolvedValue({
        success: false,
        error: 'Execution failed',
      });

      const message = {
        type: 'command',
        messageId: 'msg-456',
        content: 'invalid command',
        timestamp: Date.now(),
      };

      await ctx.handler.handleMessage(message);

      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'response',
          messageId: 'msg-456',
          success: false,
          error: 'Execution failed',
        })
      );
    });

    it('should ignore non-command messages', async () => {
      const message = {
        type: 'heartbeat',
        timestamp: Date.now(),
      };

      await ctx.handler.handleMessage(message);

      expect(ctx.mockExecutor.execute).not.toHaveBeenCalled();
      expect(ctx.mockWsClient.send).not.toHaveBeenCalled();
    });
  });

  describe('command shortcuts', () => {
    it('reserves /r for native resume rather than prompting the model', async () => {
      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-123', content: '/r', timestamp: Date.now() });
      expect(ctx.mockExecutor.execute).not.toHaveBeenCalled();
      expect(ctx.mockThreadPool.getExecutor).not.toHaveBeenCalled();
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({ success: false, error: expect.stringContaining('disabled') }));
    });

    it.each(['/c', '/continue'])('expands %s to the continuation prompt', async content => {
      ctx.mockExecutor.execute.mockResolvedValue({ success: true, output: 'ok' });

      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-123', content, timestamp: Date.now() });

      expect(ctx.mockExecutor.execute).toHaveBeenCalledWith(
        'Please continue from where we left off',
        expect.any(Object)
      );
    });

    it('reserves /resume before actual Feishu slash passthrough', async () => {
      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-123', content: '/resume', isSlashCommand: true, timestamp: Date.now() });
      expect(ctx.mockExecutor.execute).not.toHaveBeenCalled();
      expect(ctx.mockThreadPool.getExecutor).not.toHaveBeenCalled();
      expect(mockSpawn).not.toHaveBeenCalled();
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({ success: false, error: expect.stringContaining('disabled') }));
    });

    it('should not expand /r in middle of text', async () => {
      ctx.mockExecutor.execute.mockResolvedValue({ success: true, output: 'ok' });

      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-123', content: 'some /r text', timestamp: Date.now() });

      expect(ctx.mockExecutor.execute).toHaveBeenCalledWith(
        expect.stringContaining('some /r text'),
        expect.any(Object)
      );
    });
  });

  describe('status command', () => {
    const query = (content: string, messageId = content) => ctx.handler.handleMessage({
      type: 'command', messageId, content, isSlashCommand: true, openId: 'owner', timestamp: Date.now(),
    });
    const lastResponse = () => ctx.mockWsClient.send.mock.calls.at(-1)?.[0];

    it.each(['claude', 'codex', 'agy', 'pi', 'opencode', 'kimi', 'zcode', 'dsh'] as const)(
      'reads %s diagnostics without sending input or querying the live session', async backend => {
        vi.mocked(ctx.mockThreadPool.getBackendKey).mockReturnValue(backend);
        const executor = ctx.mockExecutor;
        executor.getSessionId = () => 'active-session';
        executor.getAccountUsage = vi.fn();
        executor.getContextUsage = vi.fn();
        executor.isWaitingInput = () => true;
        executor.sendInput = vi.fn(() => true);
        executor.requiresAuthenticatedInput = () => backend === 'agy';
        vi.mocked(ctx.mockThreadPool.isThreadBusy).mockReturnValue(true);
        const raw = ctx.handler as any;
        raw.currentOpenId = 'original-recipient';
        for (const content of ['/status', '  /context  ']) {
          await query(content);
          expect(lastResponse()).toMatchObject({ success: true, messageId: content, openId: 'owner',
            output: expect.stringContaining('State: waiting for input') });
          expect(lastResponse().output).toContain('Backend: ' + backend);
          if (content === '/status') expect(lastResponse().output).toContain('(waiting for input, backend:');
          expect(lastResponse().output).toContain('pending work');
        }
        expect(lastResponse().output).toContain('Session: active-session');
        expect(raw.currentOpenId).toBe('original-recipient');
        expect(executor.sendInput).not.toHaveBeenCalled();
        expect(executor.execute).not.toHaveBeenCalled();
        expect(executor.getAccountUsage).not.toHaveBeenCalled();
        expect(executor.getContextUsage).not.toHaveBeenCalled();
        expect(ctx.mockWsClient.trackTask).not.toHaveBeenCalled();
        expect(ctx.mockThreadPool.setThreadBusy).not.toHaveBeenCalled();
      });

    it('does not route an inspection to any of several waiting workers', async () => {
      const delegation = (ctx.handler as any).delegation;
      vi.spyOn(delegation, 'hasAmbiguousInput').mockReturnValue(true);
      await query('/status');
      expect(lastResponse()).toMatchObject({ success: true, output: expect.stringContaining('waiting for input') });
      await query('/context');
      expect(lastResponse().success).toBe(true);
      await query('/status extra');
      expect(lastResponse()).toMatchObject({ success: false, error: expect.stringContaining('Multiple workers') });
    });

    it('preserves status when an optional usage read takes time and excludes automatic upgrades during the read', async () => {
      let finish!: (usage: string) => void;
      ctx.mockExecutor.getAccountUsage = vi.fn(() => new Promise<string>(resolve => { finish = resolve; }));
      const operation = query('/status', 'slow-read');
      await vi.waitFor(() => expect(ctx.mockExecutor.getAccountUsage).toHaveBeenCalledOnce());
      try {
        expect(ctx.handler.tryBeginAutomaticUpdate()).toBe(false);
        await query('/status', 'second-read');
        expect(lastResponse()).toMatchObject({ success: true, messageId: 'second-read', output: expect.stringContaining('State: idle') });
        expect(ctx.mockExecutor.getAccountUsage).toHaveBeenCalledOnce();
      } finally {
        finish('Sample usage');
        await operation;
      }
      expect(lastResponse().output).toContain('Sample usage');
      expect(ctx.mockThreadPool.setThreadBusy).not.toHaveBeenCalled();
      expect(ctx.handler.tryBeginAutomaticUpdate()).toBe(true);
    });

    it('drops a delayed usage result after disconnect even when the same owner reconnects', async () => {
      let finish!: (usage: string) => void;
      ctx.mockExecutor.getAccountUsage = vi.fn(() => new Promise<string>(resolve => { finish = resolve; }));
      const operation = query('/status', 'before-disconnect');
      await vi.waitFor(() => expect(ctx.mockExecutor.getAccountUsage).toHaveBeenCalledOnce());
      ctx.mockWsClient.onClose.mock.calls[0][0]();
      await ctx.handler.handleMessage({ type: 'binding_confirm', data: { success: true }, timestamp: Date.now() } as any);
      finish('Sample usage');
      await operation;
      expect(ctx.mockWsClient.send).not.toHaveBeenCalledWith(expect.objectContaining({
        type: 'response', messageId: 'before-disconnect',
      }));
      expect((ctx.handler as any).messageOpenIds.has('before-disconnect')).toBe(false);
      await query('/context', 'after-reconnect');
      expect(lastResponse()).toMatchObject({ success: true, messageId: 'after-reconnect' });
    });

    it('keeps an otherwise idle confirmation pending without requesting live account usage', async () => {
      ctx.mockExecutor.getAccountUsage = vi.fn();
      const pending = (ctx.handler as any).pendingQueueConfirmations;
      pending.set('pending', { info: { threadId: 'default-thread-id', expiresAt: Date.now() + 60000 } });
      try {
        await query('/status');
        expect(lastResponse().output).toContain('0 confirmed, 1 awaiting confirmation');
        expect(pending.has('pending')).toBe(true);
        expect(ctx.mockExecutor.getAccountUsage).not.toHaveBeenCalled();
      } finally { pending.delete('pending'); }
    });

    it('keeps local context available after a native usage failure', async () => {
      ctx.mockExecutor.getContextUsage = vi.fn().mockRejectedValue(new Error('Unavailable'));
      await query('/context');
      expect(lastResponse()).toMatchObject({ success: true, output: expect.stringContaining('State: idle') });
      expect(ctx.mockThreadPool.setThreadError).not.toHaveBeenCalled();
    });

    it('should handle /status command', async () => {
      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-123', content: '/status', timestamp: Date.now() });

      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'response',
          messageId: 'msg-123',
          success: true,
          output: expect.stringContaining('test-project'),
        })
      );
      const statusResponse = vi.mocked(ctx.mockWsClient.send).mock.calls.at(-1)?.[0];
      expect(statusResponse.output).toContain('Backend: claude');
      expect(statusResponse.output).toContain('Delegation: on (current thread)');
      expect(statusResponse.output).toContain('Reasoning effort: auto');
      expect(statusResponse.output).not.toContain('Plan usage');
      expect(ctx.mockExecutor.execute).not.toHaveBeenCalled();
    });

    it('should append account usage when the active backend exposes it', async () => {
      ctx.mockConfig.get.mockReturnValue({ type: 'codex' });
      ctx.mockExecutor.getAccountUsage = vi.fn().mockResolvedValue('- 5-hour window: 72% remaining');

      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-usage', content: '/status', timestamp: Date.now() });

      const response = vi.mocked(ctx.mockWsClient.send).mock.calls.at(-1)?.[0];
      expect(response).toMatchObject({ success: true });
      expect(response.output).toContain('Plan usage (Codex CLI)');
      expect(response.output).toContain('5-hour window: 72% remaining');
      expect(ctx.mockExecutor.getAccountUsage).toHaveBeenCalledOnce();
    });

    it('should keep the normal status response when account usage fails', async () => {
      ctx.mockConfig.get.mockReturnValue({ type: 'kimi' });
      ctx.mockExecutor.getAccountUsage = vi.fn().mockRejectedValue(new Error('usage unavailable'));

      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-usage-error', content: '/status', timestamp: Date.now() });

      const response = vi.mocked(ctx.mockWsClient.send).mock.calls.at(-1)?.[0];
      expect(response).toMatchObject({ success: true });
      expect(response.output).toContain('Backend: kimi');
      expect(response.output).not.toContain('Plan usage');
    });

    it('shows DSH wallet balances without invoking a model turn', async () => {
      ctx.mockConfig.get.mockReturnValue({ type: 'dsh' });
      ctx.mockThreadPool.getBackendKey.mockReturnValue('dsh');
      ctx.mockExecutor.getAccountUsage = vi.fn().mockResolvedValue('- Recharge balance: CNY 12.34000001\n- Bonus balance: USD 0');

      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-dsh-balance', content: '/status', timestamp: Date.now() });

      const response = vi.mocked(ctx.mockWsClient.send).mock.calls.at(-1)?.[0];
      expect(response).toMatchObject({ success: true });
      expect(response.output).toContain('Backend: dsh');
      expect(response.output).toContain('Recharge balance: CNY 12.34000001');
      expect(response.output).toContain('Bonus balance: USD 0');
      expect(ctx.mockExecutor.getAccountUsage).toHaveBeenCalledOnce();
      expect(ctx.mockExecutor.execute).not.toHaveBeenCalled();
    });

    it('should show context diagnostics without invoking the executor', async () => {
      ctx.mockExecutor.getSessionId = vi.fn(() => 'session-123');

      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-context', content: '/context', timestamp: Date.now() });

      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'response',
          messageId: 'msg-context',
          success: true,
          output: expect.stringContaining('Session: session-123'),
        })
      );
      const response = vi.mocked(ctx.mockWsClient.send).mock.calls.at(-1)?.[0];
      expect(response.output).toContain('Token usage: exact usage is not exposed');
      expect(ctx.mockExecutor.execute).not.toHaveBeenCalled();
    });

    it('should show exact Pi context statistics when the backend exposes them', async () => {
      ctx.mockConfig.get.mockReturnValue({ type: 'pi' });
      ctx.mockExecutor.getContextUsage = vi.fn().mockResolvedValue({
        inputTokens: 50000,
        outputTokens: 10000,
        cacheReadTokens: 40000,
        cacheWriteTokens: 5000,
        totalTokens: 105000,
        contextTokens: 60000,
        contextWindow: 200000,
        contextPercent: 30,
      });

      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-pi-context', content: '/context', timestamp: Date.now() });

      const response = vi.mocked(ctx.mockWsClient.send).mock.calls.at(-1)?.[0];
      expect(response.output).toContain('Backend: pi');
      expect(response.output).toContain('Current context: 60,000 / 200,000 tokens (30%)');
      expect(response.output).toContain('Session cache read/write: 40,000 / 5,000 tokens');
      expect(response.output).toContain('Session total: 105,000 tokens');
      expect(ctx.mockExecutor.getContextUsage).toHaveBeenCalledOnce();
      expect(ctx.mockExecutor.execute).not.toHaveBeenCalled();
    });

    it('should list local Codex skills without invoking the executor', async () => {
      ctx.mockConfig.get.mockReturnValue({ type: 'codex' });

      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-skills', content: '/skills', timestamp: Date.now() });

      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'response',
          messageId: 'msg-skills',
          success: true,
          output: expect.stringContaining('🧩'),
        })
      );
      expect(ctx.mockExecutor.execute).not.toHaveBeenCalled();
    });
  });

  describe('help command', () => {
    it('should handle /help command', async () => {
      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-123', content: '/help', timestamp: Date.now() });

      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'response',
          messageId: 'msg-123',
          success: true,
          output: expect.stringContaining('Available commands'),
        })
      );
      const helpResponse = vi.mocked(ctx.mockWsClient.send).mock.calls.at(-1)?.[0];
      expect(helpResponse.output).toContain('/backend <index> - Switch all threads');
      expect(helpResponse.output).toContain('/backend <index> @ - Switch only the current thread');
      expect(helpResponse.output).toContain('/backend default @ - Clear the current thread override');
      expect(helpResponse.output).toContain('/context - Show current session context');
      expect(helpResponse.output).toContain('/skills - List available skills');
      expect(helpResponse.output).toContain('/clear, /new - Start a fresh conversation');
      expect(helpResponse.output).toContain('/effort [auto|level] - Open effort settings');
      expect(ctx.mockExecutor.execute).not.toHaveBeenCalled();
    });
  });

  describe('clear command', () => {
    it.each(['/clear', '/new'])('should reset context for %s', async (command) => {
      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-123', content: command, timestamp: Date.now() });

      expect(ctx.mockExecutor.resetContext).toHaveBeenCalledOnce();
      expect(ctx.mockThreadPool.clearThreadContext).toHaveBeenCalledWith('default-thread-id');
      expect((ctx.handler as any).delegation.clearThreadContexts).not.toHaveBeenCalled();
      expect(ctx.mockThreadManager.contextResets.generation('default-thread-id')).toBe(1);
      expect(ctx.mockExecutor.execute).not.toHaveBeenCalled();
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'response',
          messageId: 'msg-123',
          success: true,
        })
      );
    });
  });

  describe('cd command', () => {
    it('should handle /cd command with valid directory', async () => {
      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-123', content: '/cd ~/test-project', timestamp: Date.now() });

      expect(ctx.mockThreadPool.setWorkingDirectory).toHaveBeenCalledWith('default-thread-id', '~/test-project');
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'response', messageId: 'msg-123', success: true })
      );
    });

    it('should handle /cd command with invalid directory', async () => {
      vi.mocked(ctx.mockThreadPool.setWorkingDirectory).mockRejectedValueOnce(new Error('Directory not allowed'));

      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-123', content: '/cd /etc', timestamp: Date.now() });

      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'response',
          messageId: 'msg-123',
          success: false,
          error: expect.stringContaining('not allowed'),
        })
      );
    });
  });

  describe('model command', () => {
    it('should switch model and persist it to ThreadManager', async () => {
      ctx.mockExecutor.setModel = vi.fn().mockResolvedValue({ success: true, output: 'Model set to opus.' });

      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-model', content: '/model opus', timestamp: Date.now() });

      expect(ctx.mockExecutor.setModel).toHaveBeenCalledWith('opus', expect.any(Function));
      // Claude backend: persist under models.claude and keep the legacy
      // `model` field in sync.
      expect(ctx.mockThreadManager.updateThread).toHaveBeenCalledWith(
        'default-thread-id',
        { model: 'opus', models: { claude: 'opus' } }
      );
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'response', messageId: 'msg-model', success: true })
      );
    });

    it('should persist the model under the agy key when the AGY backend is active', async () => {
      ctx.mockConfig.get.mockImplementation((key: string) =>
        key === 'executor' ? { type: 'agy' } : undefined
      );
      ctx.mockExecutor.setModel = vi.fn().mockResolvedValue({ success: true, output: 'Model set.' });

      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-model-agy', content: '/model gemini-3.1-pro-high', timestamp: Date.now() });

      expect(ctx.mockThreadManager.updateThread).toHaveBeenCalledWith(
        'default-thread-id',
        { models: { agy: 'gemini-3.1-pro-high' } }
      );
      // Must NOT touch the legacy (claude-only) model field
      expect(ctx.mockThreadManager.updateThread).not.toHaveBeenCalledWith(
        'default-thread-id',
        expect.objectContaining({ model: expect.anything() })
      );
    });

    it('should merge with existing per-backend models', async () => {
      ctx.mockConfig.get.mockImplementation((key: string) =>
        key === 'executor' ? { type: 'codex' } : undefined
      );
      ctx.mockThreadManager.getThread.mockReturnValue({
        id: 'default-thread-id', name: 'default', workingDirectory: '/home/user/test-project',
        sessionId: null, createdAt: 0, lastActiveAt: 0,
        models: { agy: 'gemini-3.8-flash-low' },
      });
      ctx.mockExecutor.setModel = vi.fn().mockResolvedValue({ success: true, output: 'Model set.' });

      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-model-codex', content: '/model gpt-5.2-codex', timestamp: Date.now() });

      expect(ctx.mockThreadManager.updateThread).toHaveBeenCalledWith(
        'default-thread-id',
        { models: { agy: 'gemini-3.8-flash-low', codex: 'gpt-5.2-codex' } }
      );
    });

    it('should not persist model when setModel fails', async () => {
      ctx.mockExecutor.setModel = vi.fn().mockResolvedValue({ success: false, error: 'Unknown model' });

      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-model-fail', content: '/model bogus', timestamp: Date.now() });

      expect(ctx.mockThreadManager.updateThread).not.toHaveBeenCalledWith(
        'default-thread-id',
        expect.objectContaining({ model: expect.anything() })
      );
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'response', messageId: 'msg-model-fail', success: false, error: 'Unknown model' })
      );
    });

    it('should return error when executor does not support setModel', async () => {
      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-model-unsupported', content: '/model opus', timestamp: Date.now() });

      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(
        expect.objectContaining({ success: false, error: expect.stringContaining('not supported') })
      );
    });
  });

  describe('approval cards', () => {
    describe('after a disconnected foreground turn fails with an unresolved approval', () => {
      const threadId = 'default-thread-id';
      const openId = 'owner';
      const binding = { type: 'binding_confirm', data: { success: true, capabilities: { approvalCards: true } } };
      const reply = (messageId: string, taskMessageId: string) => ({
        type: 'approval_response', messageId, taskMessageId, threadId, openId, action: 'approve', timestamp: 1,
      });
      const command = (messageId: string, content: string) => ({
        type: 'command' as const, messageId, content, threadId, openId, timestamp: 1,
      });
      const approval = (requestId: string) => ({ requestId, kind: 'command' as const, description: 'Run checks', canRemember: false });

      beforeEach(async () => {
        ctx.mockConfig.getConfigDir.mockReturnValue(path.join(ctx.workingDirectory, 'config'));
        const { handler, mockExecutor, mockWsClient } = ctx;
        mockWsClient.send.mockImplementation(() => mockWsClient.isConnected());
        await handler.handleMessage(binding as any);
        mockExecutor.execute.mockImplementationOnce(async (_prompt: string, options: ExecuteOptions) => {
          options.onApprovalRequest!(approval('old-request'));
          mockWsClient.isConnected.mockReturnValue(false);
          for (const [close] of mockWsClient.onClose.mock.calls) close(1006, 'Connection lost');
          throw new Error('Synthetic terminal failure');
        });
        await handler.handleMessage(command('failed-task', 'Start work'));
        expect(mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({
          type: 'approval_request', messageId: 'old-request', taskMessageId: 'failed-task', threadId, openId,
        }));
        expect(mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({
          type: 'response', messageId: 'failed-task', threadId, success: false, error: 'Synthetic terminal failure',
        }));

        mockWsClient.send.mockClear();
        mockWsClient.isConnected.mockReturnValue(true);
        await handler.handleMessage(binding as any);
        mockExecutor.respondToApproval = vi.fn((id: string) => id === 'new-request');
        mockExecutor.execute.mockImplementationOnce(async (_prompt: string, options: ExecuteOptions) => {
          options.onApprovalRequest!(approval('new-request'));
          await handler.handleMessage(reply('old-request', 'failed-task') as any);
          await handler.handleMessage(reply('new-request', 'next-task') as any);
          return { success: true };
        });
        await handler.handleMessage(command('next-task', 'Continue working'));
      });

      it('executes the next chat once on the same thread and accepts its fresh approval', () => {
        expect(ctx.mockExecutor.execute.mock.calls.map(([prompt]: [string]) => prompt)).toEqual(['Start work', 'Continue working']);
        expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({
          type: 'approval_request', messageId: 'new-request', taskMessageId: 'next-task', threadId, openId,
        }));
        expect(ctx.mockExecutor.respondToApproval).toHaveBeenCalledWith('new-request', 'approve');
        expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({
          type: 'approval_resolved', messageId: 'new-request', status: 'approved', threadId, openId,
        }));
        const responses = ctx.mockWsClient.send.mock.calls.filter(([frame]: any[]) => frame.type === 'response');
        expect(responses).toEqual([
          [expect.objectContaining({ messageId: 'next-task', threadId, openId, success: true })],
        ]);
      });

      it('omits the failed task approval from reconnect replay', () => {
        expect(ctx.mockWsClient.send).not.toHaveBeenCalledWith(expect.objectContaining({
          type: 'approval_request', messageId: 'old-request', taskMessageId: 'failed-task',
        }));
      });

      it('discards a late reply for the failed task before it reaches the executor', () => {
        expect(ctx.mockExecutor.respondToApproval).not.toHaveBeenCalledWith('old-request', 'approve');
      });
    });

    it('negotiates cards, keeps replies bound to the original task, and replays pending requests on reconnect', async () => {
      await ctx.handler.handleMessage({ type: 'binding_confirm', data: { success: true, capabilities: { approvalCards: true } } } as any);
      let options: any;
      let finish!: (value: any) => void;
      ctx.mockExecutor.execute.mockImplementation((_prompt: string, opts: any) => { options = opts; return new Promise(resolve => { finish = resolve; }); });
      ctx.mockExecutor.respondToApproval = vi.fn().mockReturnValue(true);
      const running = ctx.handler.handleMessage({ type: 'command', messageId: 'original-task', content: 'work', openId: 'owner', timestamp: 1 });
      await vi.waitFor(() => expect(options).toBeDefined());
      const approval = { requestId: 'request-1', kind: 'command', description: 'install', canRemember: false };
      expect(options.onApprovalRequest(approval)).toBe(true);
      const packet = ctx.mockWsClient.send.mock.calls.map((call: any[]) => call[0]).find((message: any) => message.type === 'approval_request');
      expect(packet).toMatchObject({ messageId: 'request-1', taskMessageId: 'original-task', threadId: 'default-thread-id', openId: 'owner' });
      ctx.mockWsClient.send.mockClear();
      await ctx.handler.handleMessage({ type: 'binding_confirm', data: { success: true, capabilities: { approvalCards: true } } } as any);
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(packet);
      const reply = { type: 'approval_response', messageId: 'request-1', taskMessageId: 'original-task', threadId: 'default-thread-id', openId: 'owner', action: 'approve' };
      await ctx.handler.handleMessage({ ...reply, threadId: 'wrong-thread' } as any);
      await ctx.handler.handleMessage({ ...reply, openId: 'other-user' } as any);
      expect(ctx.mockExecutor.respondToApproval).not.toHaveBeenCalled();
      await ctx.handler.handleMessage(reply as any);
      expect(ctx.mockExecutor.respondToApproval).toHaveBeenCalledWith('request-1', 'approve');
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'approval_resolved', status: 'approved' }));
      await ctx.handler.handleMessage(reply as any);
      expect(ctx.mockExecutor.respondToApproval).toHaveBeenCalledTimes(1);
      ctx.mockWsClient.send.mockClear();
      await ctx.handler.handleMessage({ type: 'binding_confirm', data: { success: true, capabilities: { approvalCards: true } } } as any);
      expect(ctx.mockWsClient.send).not.toHaveBeenCalled();
      finish({ success: true });
      await running;
    });

    it('retains text fallback for old routers and failed card delivery without sending a new model prompt', async () => {
      let options: any;
      let finish!: (value: any) => void;
      ctx.mockExecutor.execute.mockImplementation((_prompt: string, opts: any) => { options = opts; return new Promise(resolve => { finish = resolve; }); });
      const running = ctx.handler.handleMessage({ type: 'command', messageId: 'task', content: 'work', openId: 'owner', timestamp: 1 });
      await vi.waitFor(() => expect(options).toBeDefined());
      expect(options.onApprovalRequest({ requestId: 'request-1', kind: 'file', description: 'write', canRemember: true, writableRoots: ['/extra'] })).toBe(false);
      expect(ctx.mockWsClient.send.mock.calls.some((call: any[]) => call[0].type === 'approval_request')).toBe(false);
      await ctx.handler.handleMessage({ type: 'approval_unavailable', messageId: 'request-1' });
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'stream', messageId: 'task', chunk: expect.stringContaining('Reply yes, no, or remember') }));
      expect(ctx.mockExecutor.execute).toHaveBeenCalledTimes(1);
      options.onApprovalResolved('request-1', 'expired');
      finish({ success: true });
      await running;
    });
  });

  describe('approval fallback replies', () => {
    it.each([
      { description: '[claude delegated task] curl -sS "https://example.com/weather"\n  | python3 -c "print(1)"', fence: '```' },
      { description: '[claude delegated task] cat <<EOF\n```sh\ncurl https://example.com/weather\n```\nEOF', fence: '````' },
    ])('preserves command formatting when approval card delivery fails: $fence', async ({ description, fence }) => {
      let options: any;
      let finish!: (value: any) => void;
      ctx.mockExecutor.execute.mockImplementation((_prompt: string, opts: any) => {
        options = opts;
        return new Promise(resolve => { finish = resolve; });
      });
      await ctx.handler.handleMessage({ type: 'binding_confirm', data: { success: true, capabilities: { approvalCards: true } } } as any);
      const running = ctx.handler.handleMessage({ type: 'command', messageId: 'weather-task', content: 'Check the weather', openId: 'owner', timestamp: 1 });
      await vi.waitFor(() => expect(options).toBeDefined());
      const handled = options.onApprovalRequest({ requestId: 'weather-approval', kind: 'command', description, canRemember: false });
      await ctx.handler.handleMessage({ type: 'approval_unavailable', messageId: 'weather-approval' });
      options.onApprovalResolved('weather-approval', 'expired');
      finish({ success: true });
      await running;

      expect(handled).toBe(true);
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({
        type: 'stream', messageId: 'weather-task',
        chunk: expect.stringContaining(`${fence}\n${description}\n${fence}`),
      }));
      expect(ctx.mockExecutor.execute).toHaveBeenCalledTimes(1);
    });

    it('routes text to a pending approval after card failure without queuing another model turn', async () => {
      let options: any;
      let finish!: (value: any) => void;
      let waiting = false;
      ctx.mockExecutor.isWaitingInput = vi.fn(() => waiting);
      ctx.mockExecutor.sendInput = vi.fn((reply: string) => {
        if (reply !== 'yes') return false;
        waiting = false;
        options.onApprovalResolved('fallback-request', 'approved');
        return true;
      });
      ctx.mockExecutor.execute.mockImplementation((_prompt: string, opts: any) => {
        options = opts;
        return new Promise(resolve => { finish = resolve; });
      });
      await ctx.handler.handleMessage({ type: 'binding_confirm', data: { success: true, capabilities: { approvalCards: true } } } as any);
      const running = ctx.handler.handleMessage({ type: 'command', messageId: 'work', content: 'work', openId: 'owner', timestamp: 1 });
      await vi.waitFor(() => expect(options).toBeDefined());
      options.onApprovalRequest({ requestId: 'fallback-request', kind: 'file', description: 'write', canRemember: false });
      waiting = true;
      await ctx.handler.handleMessage({ type: 'approval_unavailable', messageId: 'fallback-request' });
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'stream', chunk: expect.stringContaining('Reply yes, no') }));
      await ctx.handler.handleMessage({ type: 'command', messageId: 'invalid', content: 'maybe', openId: 'owner', timestamp: 2 });
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({ messageId: 'invalid', error: expect.stringContaining('Check the pending request') }));
      await ctx.handler.handleMessage({ type: 'command', messageId: 'reply', content: 'yes', openId: 'owner', timestamp: 3 });
      expect(ctx.mockExecutor.sendInput).toHaveBeenCalledWith('yes');
      expect(ctx.mockExecutor.execute).toHaveBeenCalledTimes(1);
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'approval_resolved', messageId: 'fallback-request', status: 'approved' }));
      finish({ success: true });
      await running;
    });
  });

  describe('Codex sandbox commands', () => {
    it('routes status and directory authorization to the current Codex executor', async () => {
      const ctx = buildHandler({
        getSandboxStatus: vi.fn(() => 'Codex sandbox: workspace-write'),
        configureSandbox: vi.fn().mockResolvedValue({ success: true, output: 'Directory authorized' }),
      });
      ctx.mockConfig.get.mockReturnValue({ type: 'codex' });
      await ctx.handler.handleMessage({ type: 'command', messageId: 'sandbox-status', content: '/sandbox', timestamp: Date.now() });
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({ output: 'Codex sandbox: workspace-write' }));
      await ctx.handler.handleMessage({ type: 'command', messageId: 'sandbox-allow', content: '/sandbox allow /tmp/shared project', timestamp: Date.now() });
      expect(ctx.mockExecutor.configureSandbox).toHaveBeenCalledWith('allow /tmp/shared project');
      expect(ctx.mockExecutor.execute).not.toHaveBeenCalled();
    });

    it('rejects unsupported backends and changes while a task is running', async () => {
      const ctx = buildHandler({ configureSandbox: vi.fn() });
      await ctx.handler.handleMessage({ type: 'command', messageId: 'sandbox-claude', content: '/sandbox on', timestamp: Date.now() });
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({ success: false, error: expect.stringContaining('Codex and Claude Code') }));
      ctx.mockConfig.get.mockReturnValue({ type: 'codex' });
      vi.mocked(ctx.mockThreadPool.isThreadBusy).mockReturnValue(true);
      await ctx.handler.handleMessage({ type: 'command', messageId: 'sandbox-busy', content: '/sandbox off', timestamp: Date.now() });
      expect(ctx.mockExecutor.configureSandbox).not.toHaveBeenCalled();
    });

    it('routes /sandbox to the Claude executor when it implements sandbox control', async () => {
      const ctx = buildHandler({
        getSandboxStatus: vi.fn(() => 'Claude sandbox: workspace-write'),
        configureSandbox: vi.fn().mockResolvedValue({ success: true, output: 'Claude sandbox: workspace-write' }),
      });
      await ctx.handler.handleMessage({ type: 'command', messageId: 'sandbox-claude-on', content: '/sandbox on', timestamp: Date.now() });
      expect(ctx.mockExecutor.configureSandbox).toHaveBeenCalledWith('on');
      expect(ctx.mockExecutor.execute).not.toHaveBeenCalled();
    });
  });

  describe('bare /model (native model catalogs with text fallback presentation)', () => {
    function useBackend(executorConfig: any, threadOverrides: any = {}) {
      ctx.mockConfig.get.mockImplementation((key: string) => key === 'executor' ? executorConfig : undefined);
      const thread = { id: 'default-thread-id', name: 'default', workingDirectory: ctx.workingDirectory,
        sessionId: null, createdAt: 0, lastActiveAt: 0, ...threadOverrides };
      ctx.mockThreadManager.getThread.mockImplementation((id: string) => id === thread.id ? thread : undefined);
      ctx.mockThreadManager.getDefaultThread.mockReturnValue(thread);
      return thread;
    }

    async function list(models: any[]) {
      ctx.mockExecutor.listModels = vi.fn().mockResolvedValue(models);
      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-model-list', content: '/model', timestamp: Date.now() });
      const response = ctx.mockWsClient.send.mock.calls.find((call: any[]) => call[0].messageId === 'msg-model-list' && call[0].type === 'response')[0];
      expect(mockSpawn).not.toHaveBeenCalled();
      expect(ctx.mockExecutor.execute).not.toHaveBeenCalled();
      expect(ctx.mockExecutor.listModels).toHaveBeenCalledOnce();
      return response;
    }

    it('shows the Claude per-backend selection without a model-generated listing', async () => {
      useBackend({ type: 'auto', claude: { command: path.join(ctx.workingDirectory, 'example tools', 'claude') } },
        { models: { claude: 'opus' } });
      const response = await list([{ id: 'sonnet', displayName: 'Sonnet' }, { id: 'opus', displayName: 'Opus' }]);
      expect(response.success).toBe(true);
      expect(response.output).toContain('Current model: opus');
      expect(response.output).toContain('sonnet');
    });

    it('shows AGY model IDs and readable names from the adapter catalog', async () => {
      useBackend({ type: 'agy', agy: { command: path.join(ctx.workingDirectory, 'example tools', 'agy') } },
        { models: { agy: 'gemini-3.1-pro-high' } });
      const response = await list([{ id: 'gemini-3.8-flash-high', displayName: 'Gemini Flash' },
        { id: 'gemini-3.1-pro-high', displayName: 'Gemini Pro' }]);
      expect(response.output).toContain('gemini-3.1-pro-high');
      expect(response.output).toContain('Gemini Flash');
    });

    it('shows structured Codex models and the saved current selection', async () => {
      useBackend({ type: 'codex' }, { models: { codex: 'gpt-5.2-codex' } });
      const response = await list([{ id: 'gpt-5.2-codex', displayName: 'GPT-5.2 Codex' },
        { id: 'gpt-5.3-codex', displayName: 'GPT-5.3 Codex', isDefault: true }]);
      expect(response.output).toContain('gpt-5.2-codex');
      expect(response.output).toContain('gpt-5.3-codex');
    });

    it('shows backend default instead of inferring the first catalog model is selected', async () => {
      useBackend({ type: 'agy' });
      const response = await list([{ id: 'fixture-model', displayName: 'Fixture model' }]);
      expect(response.output).toContain('Current model: backend default');
    });

    it('keeps configured state visible when the native catalog fails', async () => {
      useBackend({ type: 'agy' }, { models: { agy: 'fixture-model' } });
      ctx.mockExecutor.listModels = vi.fn().mockRejectedValue(new Error('Catalog unavailable'));
      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-model-list', content: '/model', timestamp: Date.now() });
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({ success: true,
        output: expect.stringContaining('fixture-model') }));
      expect(mockSpawn).not.toHaveBeenCalled();
    });

    it('reports absence of a native catalog without launching a model prompt', async () => {
      useBackend({ type: 'claude-persistent' });
      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-model-list', content: '/model', timestamp: Date.now() });
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({ success: true,
        output: expect.stringContaining('unavailable') }));
      expect(ctx.mockExecutor.execute).not.toHaveBeenCalled();
      expect(mockSpawn).not.toHaveBeenCalled();
    });
  });

  describe('effort command', () => {
    it('sets and persists Codex reasoning effort', async () => {
      ctx.mockConfig.get.mockImplementation((key: string) =>
        key === 'executor' ? { type: 'codex' } : undefined
      );
      ctx.mockExecutor.setEffort = vi.fn().mockResolvedValue({ success: true, output: 'Reasoning effort set to high.' });

      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-effort', content: '/effort high', timestamp: Date.now() });

      expect(ctx.mockExecutor.setEffort).toHaveBeenCalledWith('high');
      expect(ctx.mockThreadManager.updateThread).toHaveBeenCalledWith(
        'default-thread-id',
        { efforts: { codex: 'high' } }
      );
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(
        expect.objectContaining({ success: true, output: 'Reasoning effort set to high.' })
      );
    });

    it('removes the persisted Codex override after auto succeeds', async () => {
      ctx.mockConfig.get.mockImplementation((key: string) =>
        key === 'executor' ? { type: 'codex' } : undefined
      );
      ctx.mockThreadManager.getThread.mockReturnValue({
        id: 'default-thread-id', name: 'default', workingDirectory: '/home/user/test-project',
        sessionId: null, createdAt: 0, lastActiveAt: 0,
        efforts: { codex: 'high' },
      });
      ctx.mockExecutor.setEffort = vi.fn().mockResolvedValue({ success: true, output: 'Restored.' });

      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-effort-auto', content: '/effort auto', timestamp: Date.now() });

      expect(ctx.mockThreadManager.updateThread).toHaveBeenCalledWith(
        'default-thread-id',
        { efforts: undefined }
      );
    });

    it('lists Codex effort metadata for the active model', async () => {
      ctx.mockConfig.get.mockImplementation((key: string) =>
        key === 'executor' ? { type: 'codex', codex: { model: 'gpt-a' } } : undefined
      );
      ctx.mockExecutor.listModels = vi.fn().mockResolvedValue([{ id: 'gpt-a', displayName: 'GPT A', isDefault: true, defaultReasoningEffort: 'medium', supportedReasoningEfforts: ['low', 'medium', 'high'] }]);

      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-effort-list', content: '/effort', timestamp: Date.now() });

      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({
        success: true,
        output: expect.stringContaining('Model default: medium'),
      }));
    });

    it('sets and persists AGY reasoning effort', async () => {
      ctx.mockConfig.get.mockImplementation((key: string) =>
        key === 'executor' ? { type: 'agy' } : undefined
      );
      ctx.mockExecutor.setEffort = vi.fn().mockResolvedValue({ success: true, output: 'Reasoning effort set to medium.' });

      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-agy-effort', content: '/effort medium', timestamp: Date.now() });

      expect(ctx.mockExecutor.setEffort).toHaveBeenCalledWith('medium');
      expect(ctx.mockThreadManager.updateThread).toHaveBeenCalledWith(
        'default-thread-id',
        { efforts: { agy: 'medium' } }
      );
    });

    it('lists AGY effort levels without invoking the executor', async () => {
      ctx.mockConfig.get.mockImplementation((key: string) =>
        key === 'executor' ? { type: 'agy' } : undefined
      );
      ctx.mockExecutor.setEffort = vi.fn();
      ctx.mockThreadManager.getThread.mockReturnValue({
        id: 'default-thread-id', name: 'default', workingDirectory: '/home/user/test-project',
        sessionId: null, createdAt: 0, lastActiveAt: 0,
        efforts: { agy: 'low' },
      });

      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-agy-effort-list', content: '/effort', timestamp: Date.now() });

      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({
        success: true,
        output: expect.stringContaining('Supported levels: low, medium, high'),
      }));
      expect(ctx.mockExecutor.setEffort).not.toHaveBeenCalled();
    });

    it('removes only the persisted AGY override after auto succeeds', async () => {
      ctx.mockConfig.get.mockImplementation((key: string) =>
        key === 'executor' ? { type: 'agy' } : undefined
      );
      ctx.mockThreadManager.getThread.mockReturnValue({
        id: 'default-thread-id', name: 'default', workingDirectory: '/home/user/test-project',
        sessionId: null, createdAt: 0, lastActiveAt: 0,
        efforts: { agy: 'high', codex: 'medium' },
      });
      ctx.mockExecutor.setEffort = vi.fn().mockResolvedValue({ success: true, output: 'Restored.' });

      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-agy-effort-auto', content: '/effort auto', timestamp: Date.now() });

      expect(ctx.mockThreadManager.updateThread).toHaveBeenCalledWith(
        'default-thread-id',
        { efforts: { codex: 'medium' } }
      );
    });

    it('rejects an executor version without native Claude effort support', async () => {
      ctx.mockConfig.get.mockImplementation((key: string) =>
        key === 'executor' ? { type: 'claude-persistent' } : undefined
      );

      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-effort-claude', content: '/effort high', timestamp: Date.now() });

      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({
        success: false,
        error: expect.stringContaining('not supported by this Claude Code executor version'),
      }));
    });
  });

  describe('streaming output', () => {
    it('forwards opaque text item IDs through coordinator guards without tagging tools or anonymous notices', async () => {
      ctx.mockThreadManager.getDefaultThread().delegation = false;
      ctx.mockExecutor.execute.mockImplementation(async (_prompt: string, options: any) => {
        options.onStream('Pro', 1);
        options.onToolUse({ id: 'tool', name: 'Read', input: {} });
        options.onStream('gress', 1);
        options.onToolResult({ tool_use_id: 'tool', content: 'ok' });
        options.onStream('Notice');
        options.onStream('Answer', 2);
        return { success: true, output: 'Progress' };
      });
      await ctx.handler.handleMessage({ type: 'command', messageId: 'text-identity', content: 'Go', timestamp: Date.now() });
      const frames = ctx.mockWsClient.send.mock.calls.map(([frame]) => frame)
        .filter(frame => frame.type === 'stream' && ['text', 'tool_use', 'tool_result'].includes(frame.streamType));
      expect(frames.map(frame => [frame.streamType, frame.chunk, frame.textItemId])).toEqual([
        ['text', 'Pro', 1], ['tool_use', undefined, undefined], ['text', 'gress', 1],
        ['tool_result', undefined, undefined], ['text', 'Notice', undefined], ['text', 'Answer', 2],
      ]);
      expect(frames[4]).not.toHaveProperty('textItemId');
    });

    it('sends public pre-tool commentary before the tool and before executor completion', async () => {
      ctx.mockThreadManager.getDefaultThread().delegation = false;
      let framesBeforeCompletion: unknown[] = [];
      let responseSentBeforeCompletion: boolean | undefined;
      ctx.mockExecutor.execute.mockImplementation(async (_prompt: string, options: any) => {
        options.onStream("I'll inspect the fixture.\n");
        options.onToolUse({ id: 'fixture-tool', name: 'Read', input: { file_path: 'fixture.txt' } });
        framesBeforeCompletion = ctx.mockWsClient.send.mock.calls.map(([frame]) => frame)
          .filter(frame => frame.type === 'stream' && ['text', 'tool_use'].includes(frame.streamType));
        responseSentBeforeCompletion = ctx.mockWsClient.send.mock.calls.some(([frame]) => frame.type === 'response');
        return { success: true, output: "I'll inspect the fixture.\n" };
      });
      await ctx.handler.handleMessage({ type: 'command', messageId: 'commentary-task', content: 'Inspect the fixture', timestamp: Date.now() });
      expect(ctx.mockExecutor.execute).toHaveBeenCalledOnce();
      expect(framesBeforeCompletion).toMatchObject([
        { streamType: 'text', chunk: "I'll inspect the fixture.\n", messageId: 'commentary-task' },
        { streamType: 'tool_use', toolUse: { id: 'fixture-tool' }, messageId: 'commentary-task' },
      ]);
      expect(responseSentBeforeCompletion).toBe(false);
    });

    it('should handle streaming errors gracefully', async () => {
      ctx.mockWsClient.send.mockImplementation(() => { throw new Error('WebSocket send failed'); });
      ctx.mockExecutor.execute.mockImplementation(async (_prompt: string, options: any) => {
        options.onStream?.('test chunk');
        return { success: true, output: 'ok' };
      });

      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-123', content: 'test', timestamp: Date.now() });
      expect(ctx.mockExecutor.execute).toHaveBeenCalled();
    });
  });

  describe('per-thread queue confirmation', () => {
    it.each([
      ['bookkeeping', 'original', 'one'], ['preparation', 'original', 'one'],
      ['bookkeeping', 'new-owner', 'two'], ['preparation', 'original', 'two'],
    ])('rechecks a confirmed queue after %s when reconnecting as %s epoch %s', async (stage, owner, epoch) => {
      ctx.mockConfig.get.mockImplementation((key: string) => key === 'deviceId' ? 'device' : undefined);
      vi.spyOn(ctx.handler as any, 'loadScheduleCatalog').mockResolvedValue(undefined);
      const register = (openId: string, generation: string) => ctx.handler.handleMessage({
        type: 'binding_confirm', data: { success: true, capabilities: { scheduleResultsV1: true, hostSchedulesV1: true },
          scheduleBinding: { deviceId: 'device', openId, epoch: generation } },
      } as any);
      await register('original', 'one');
      let busy = true;
      ctx.mockThreadPool.isThreadBusy.mockImplementation(() => busy);
      ctx.mockThreadPool.setThreadBusy.mockImplementation((_id, value) => { busy = value; });
      ctx.mockExecutor.execute.mockResolvedValue({ success: true });
      const send = (messageId: string, content: string, openId = 'original') => ctx.handler.handleMessage({
        type: 'command', messageId, content, openId, timestamp: Date.now(),
      });
      await send('pending', 'Original private task');
      const id = ctx.mockWsClient.send.mock.calls.map(([frame]) => frame).find(frame => frame.queueConfirmation).queueConfirmation.id;
      const inbox = { initialize: vi.fn(), claim: vi.fn(), moveClaim: vi.fn(), release: vi.fn(), disconnect: vi.fn(),
        mark: vi.fn(), hasClaim: vi.fn(() => false), destroy: vi.fn() };
      (ctx.handler as any).fileInbox = inbox;
      ctx.mockWsClient.send.mockClear();
      let release!: () => void;
      const hold = new Promise<void>(resolve => { release = resolve; });
      const boundary = stage === 'bookkeeping' ? vi.mocked(ctx.mockThreadManager.updateThread)
        : vi.spyOn((ctx.handler as any).delegation, 'assertExecutionSafe');
      boundary.mockImplementationOnce(() => hold as any);
      busy = false;
      await send('confirm', `/queue confirm ${id} run`);
      await vi.waitFor(() => expect(boundary).toHaveBeenCalled());
      ctx.mockWsClient.onClose.mock.calls[0][0]();
      if (epoch !== 'one') await register(owner, epoch);
      release();
      await vi.waitFor(() => expect(busy).toBe(false));
      expect(ctx.mockExecutor.execute).not.toHaveBeenCalled();
      expect(ctx.mockWsClient.trackTask).not.toHaveBeenCalled();
      expect(JSON.stringify(ctx.mockWsClient.send.mock.calls)).not.toContain('Original private task');
      if (epoch === 'one') {
        await register(owner, epoch);
        await vi.waitFor(() => expect(ctx.mockExecutor.execute).toHaveBeenCalledTimes(1));
        expect(ctx.mockExecutor.execute.mock.calls[0][0]).toContain('Original private task');
        expect(ctx.mockWsClient.send.mock.calls.filter(([f]) => f.type === 'queue_started')).toHaveLength(1);
      } else {
        expect(inbox.release).toHaveBeenCalledWith('run', false);
        await send('list', '/queue', owner);
        expect(JSON.stringify(ctx.mockWsClient.send.mock.calls)).not.toContain('Original private task');
        expect(ctx.mockExecutor.execute).not.toHaveBeenCalled();
      }
      await vi.waitFor(() => expect(busy).toBe(false));
      await send('next', 'Fresh task', owner);
      expect(ctx.mockExecutor.execute.mock.lastCall[0]).toContain('Fresh task');
    });

    it('drops legacy queue claims on disconnect and only polls while a native occurrence is active', async () => {
      ctx.mockThreadPool.isThreadBusy.mockReturnValue(true);
      ctx.mockExecutor.abortNativeScheduledOccurrence = vi.fn();
      ctx.mockExecutor.hasActiveNativeScheduledOccurrence = vi.fn().mockReturnValue(false);
      const send = (id: string, content: string) => ctx.handler.handleMessage({
        type: 'command', messageId: id, content, openId: 'owner', timestamp: Date.now(),
      });
      await send('old', 'Legacy queued task');
      const id = ctx.mockWsClient.send.mock.calls.map(([frame]) => frame).find(frame => frame.queueConfirmation).queueConfirmation.id;
      await send('confirm', `/queue confirm ${id} old-run`);
      expect((ctx.handler as any).nativeQueueWakeups.size).toBe(0);
      ctx.mockExecutor.hasActiveNativeScheduledOccurrence.mockReturnValue(true);
      await send('continue', '/queue continue');
      expect((ctx.handler as any).nativeQueueWakeups.size).toBe(1);
      ctx.mockWsClient.onClose.mock.calls[0][0]();
      ctx.mockThreadPool.isThreadBusy.mockReturnValue(false);
      await ctx.handler.handleMessage({ type: 'binding_confirm', data: { success: true } } as any);
      ctx.mockExecutor.execute.mockResolvedValue({ success: true });
      await send('new', 'Fresh legacy task');
      expect(ctx.mockExecutor.execute.mock.calls.map(([prompt]) => prompt)).toEqual(['Fresh legacy task']);
    });

    it('discards queued work when /new starts a fresh conversation', async () => {
      (ctx.handler as any).threadQueues.set('default-thread-id', [{
        messageId: 'msg-queued',
        threadId: 'default-thread-id',
        content: 'queued command',
        enqueuedAt: Date.now(),
      }]);

      await ctx.handler.handleMessage({
        type: 'command',
        messageId: 'msg-new',
        content: '/new',
        timestamp: Date.now(),
      });

      expect(ctx.mockExecutor.resetContext).toHaveBeenCalled();
      expect((ctx.handler as any).threadQueues.has('default-thread-id')).toBe(false);
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({
        messageId: 'msg-new',
        success: true,
        output: expect.stringContaining('Permanent deletion of old managed child native sessions is queued.'),
      }));
      const resetResponse = ctx.mockWsClient.send.mock.calls.map(call => call[0])
        .find(response => response.messageId === 'msg-new' && response.success === true);
      expect(resetResponse.output).toContain('Codex, Kimi, Pi, and Claude');
      expect(resetResponse.output).toContain('supported on Linux');
    });

    it('should ask before queueing a command on a busy thread', async () => {
      ctx.mockExecutor.execute.mockImplementation(
        () => new Promise((resolve) => setTimeout(() => resolve({ success: true, output: 'ok' }), 100))
      );

      // Simulate the pool reporting busy after first command starts
      let callCount = 0;
      ctx.mockThreadPool.isThreadBusy = vi.fn().mockImplementation(() => callCount++ > 0);
      ctx.mockThreadPool.setThreadBusy = vi.fn().mockImplementation(() => {});

      const promise1 = ctx.handler.handleMessage({ type: 'command', messageId: 'msg-1', content: 'command 1', timestamp: Date.now() });
      const promise2 = ctx.handler.handleMessage({ type: 'command', messageId: 'msg-2', content: 'command 2', timestamp: Date.now() });

      await Promise.all([promise1, promise2]);

      const calls = ctx.mockWsClient.send.mock.calls;
      const queueResponse = calls.find((call: any) =>
        call[0].messageId === 'msg-2' &&
        call[0].success === false &&
        call[0].queueConfirmation?.threadId === 'default-thread-id'
      );
      expect(queueResponse).toBeDefined();
      expect(queueResponse[0].queueConfirmation.preview).toBe('command 2');
    });

    it('runs confirmed queued work after completion, announces it before output, and pauses on failure', async () => {
      const backend = 'kimi';
      ctx.mockThreadPool.getBackendKey.mockReturnValue(backend);
      let busy = false;
      ctx.mockThreadPool.isThreadBusy.mockImplementation(() => busy);
      ctx.mockThreadPool.setThreadBusy.mockImplementation((_id: string, value: boolean) => { busy = value; });
      let finishActive!: (result: { success: boolean }) => void;
      ctx.mockExecutor.execute.mockImplementationOnce(() => new Promise(resolve => { finishActive = resolve; }));
      const active = ctx.handler.handleMessage({
        type: 'command', messageId: 'active-run', content: 'Active task', openId: 'owner', timestamp: Date.now(),
      });
      await vi.waitFor(() => expect(ctx.mockExecutor.execute).toHaveBeenCalledTimes(1));

      const attachments = [{ type: 'image' as const, data: 'aW1hZ2U=', mimeType: 'image/png' }];
      for (const command of [
        { messageId: 'queued-run', content: 'Review  the image', attachments },
        { messageId: 'next-run', content: 'Next task' },
      ]) {
        await ctx.handler.handleMessage({ type: 'command', openId: 'owner', timestamp: Date.now(), ...command });
        const confirmation = ctx.mockWsClient.send.mock.calls.map((call: any[]) => call[0])
          .find((message: any) => message.messageId === command.messageId)?.queueConfirmation;
        expect(confirmation).toBeDefined();
        await ctx.handler.handleMessage({
          type: 'command', messageId: `confirm-${command.messageId}`, openId: 'owner',
          content: `/queue confirm ${confirmation.id}`, timestamp: Date.now(),
        });
      }
      expect(ctx.mockExecutor.execute).toHaveBeenCalledTimes(1);
      expect(ctx.mockWsClient.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'queue_started' }));

      ctx.mockExecutor.execute.mockImplementationOnce(async (_content: string, options: any) => {
        expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({
          type: 'queue_started', messageId: 'queued-run', openId: 'owner', threadId: 'default-thread-id',
          queueStarted: {
            threadName: 'default', backend, cwd: ctx.workingDirectory,
            preview: 'Review the image', remainingCount: 1,
          },
        }));
        options.onStream('First output');
        return { success: false, error: 'Stop before the next queued task' };
      });
      finishActive({ success: true });
      await active;
      await vi.waitFor(() => expect(ctx.mockExecutor.execute).toHaveBeenCalledTimes(2));

      expect(ctx.mockExecutor.execute).toHaveBeenCalledWith('Review  the image', expect.objectContaining({ attachments }));
      expect(ctx.mockExecutor.execute).toHaveBeenCalledTimes(2);
      const messages = ctx.mockWsClient.send.mock.calls.map((call: any[]) => call[0]);
      expect(messages.findIndex((message: any) => message.type === 'queue_started'))
        .toBeLessThan(messages.findIndex((message: any) => message.type === 'stream'));
      expect(messages.filter((message: any) => message.type === 'queue_started')).toHaveLength(1);
      await ctx.handler.handleMessage({ type: 'command', messageId: 'queue-status', content: '/queue', timestamp: Date.now() });
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({
        messageId: 'queue-status', output: expect.stringContaining('Next task'),
      }));
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({
        messageId: 'queue-status', output: expect.stringContaining('Paused after a failed task'),
      }));
    });

    it.each(['success', 'failure', 'rejection'])('preserves queue order when a dequeued task ends with %s', async (outcome) => {
      let busy = false;
      ctx.mockThreadPool.isThreadBusy.mockImplementation(() => busy);
      ctx.mockThreadPool.setThreadBusy.mockImplementation((_id: string, value: boolean) => { busy = value; });
      const completions = new Map<string, (result: { success: boolean }) => void>();
      let rejectSecond!: (error: Error) => void;
      ctx.mockExecutor.execute.mockImplementation((content: string, options: any) => {
        options.onStream(`Working on ${content}`);
        if (content === 'Fourth task') return Promise.resolve({ success: true });
        return new Promise((resolve, reject) => {
          completions.set(content, resolve);
          if (content === 'Second task') rejectSecond = reject;
        });
      });
      const send = (messageId: string, content: string) => ctx.handler.handleMessage({
        type: 'command', messageId, content, openId: 'owner', timestamp: Date.now(),
      });
      const confirmationFor = (messageId: string) => ctx.mockWsClient.send.mock.calls
        .map((call: any[]) => call[0]).find((message: any) => message.messageId === messageId)?.queueConfirmation;

      const first = send('first', 'First task');
      await vi.waitFor(() => expect(completions.has('First task')).toBe(true));
      await send('second', 'Second task');
      const second = confirmationFor('second');
      expect(second).toBeDefined();
      await send('confirm-second', `/queue confirm ${second.id} execute-second`);
      completions.get('First task')!({ success: true });
      await first;
      await vi.waitFor(() => expect(completions.has('Second task')).toBe(true));

      await send('third', 'Third task');
      const third = confirmationFor('third');
      expect(third).toMatchObject({ pendingCount: 0 });
      await send('confirm-third', `/queue confirm ${third.id} execute-third`);
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({
        messageId: 'confirm-third', output: expect.stringContaining('Queue position: 1'),
        queueReceipt: { status: 'queued', position: 1, paused: false },
      }));
      expect(ctx.mockExecutor.execute).toHaveBeenCalledTimes(2);
      if (outcome === 'rejection') rejectSecond(new Error('Claude command failed'));
      else completions.get('Second task')!({ success: outcome === 'success' });

      if (outcome !== 'success') {
        await vi.waitFor(() => expect(busy).toBe(false));
        await send('fourth', 'Fourth task');
        expect(ctx.mockExecutor.execute).toHaveBeenCalledTimes(2);
        expect(confirmationFor('fourth')).toMatchObject({ pendingCount: 1 });
        expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({
          messageId: 'execute-second', error: expect.stringContaining('Queue paused'),
        }));
        await send('confirm-fourth', `/queue confirm ${confirmationFor('fourth').id} execute-fourth`);
        expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({
          messageId: 'confirm-fourth', output: expect.stringContaining('/queue continue'),
          queueReceipt: { status: 'queued', position: 2, paused: true },
        }));
        expect(ctx.mockExecutor.execute).toHaveBeenCalledTimes(2);
        await send('resume', '/queue continue');
      }
      await vi.waitFor(() => expect(completions.has('Third task')).toBe(true));
      expect(ctx.mockExecutor.execute.mock.calls.map((call: any[]) => call[0]))
        .toEqual(['First task', 'Second task', 'Third task']);
      expect(ctx.mockWsClient.send.mock.calls.map((call: any[]) => call[0])
        .filter((message: any) => message.type === 'queue_started').map((message: any) => message.messageId))
        .toEqual(['execute-second', 'execute-third']);
      completions.get('Third task')!({ success: true });
      await vi.waitFor(() => expect(busy).toBe(false));
      if (outcome !== 'success') {
        expect(ctx.mockExecutor.execute.mock.calls.map((call: any[]) => call[0]))
          .toEqual(['First task', 'Second task', 'Third task', 'Fourth task']);
      }
    });

    it('should start queued work after the active task ends with a capacity error', async () => {
      let busy = false;
      ctx.mockThreadPool.isThreadBusy.mockImplementation(() => busy);
      ctx.mockThreadPool.setThreadBusy.mockImplementation((_id: string, value: boolean) => { busy = value; });
      let failActive!: (result: { success: boolean; error: string }) => void;
      ctx.mockExecutor.execute
        .mockImplementationOnce(() => new Promise(resolve => { failActive = resolve; }))
        .mockResolvedValueOnce({ success: true, output: 'queued work completed' });

      const active = ctx.handler.handleMessage({
        type: 'command',
        messageId: 'msg-capacity',
        content: 'active command',
        timestamp: Date.now(),
      });
      await vi.waitFor(() => expect(ctx.mockExecutor.execute).toHaveBeenCalledOnce());
      await ctx.handler.handleMessage({
        type: 'command', messageId: 'msg-queued-after-capacity', content: 'queued command', timestamp: Date.now(),
      });
      const confirmation = ctx.mockWsClient.send.mock.calls.map((call: any[]) => call[0])
        .find((message: any) => message.messageId === 'msg-queued-after-capacity').queueConfirmation;
      await ctx.handler.handleMessage({
        type: 'command', messageId: 'confirm-after-capacity', content: `/queue confirm ${confirmation.id}`, timestamp: Date.now(),
      });
      failActive({ success: false, error: 'Selected model is at capacity. Please try a different model.' });
      await active;

      await vi.waitFor(() => expect(ctx.mockExecutor.execute).toHaveBeenCalledTimes(2));
      expect(ctx.mockExecutor.execute).toHaveBeenNthCalledWith(2, 'queued command', expect.anything());
      expect((ctx.handler as any).pausedQueues.has('default-thread-id')).toBe(false);
    });

    it('does not leave an empty queue paused after its last task fails', async () => {
      (ctx.handler as any).threadQueues.set('default-thread-id', [{
        messageId: 'last-queued', threadId: 'default-thread-id', content: 'Last queued task', enqueuedAt: Date.now(),
      }]);
      ctx.mockExecutor.execute.mockRejectedValueOnce(new Error('Claude command failed'));
      await (ctx.handler as any).startNextQueuedCommand('default-thread-id');
      await ctx.handler.handleMessage({ type: 'command', messageId: 'queue-status', content: '/queue', timestamp: Date.now() });
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({
        messageId: 'queue-status', output: expect.stringContaining('No active or pending thread queues'),
      }));
    });

    it('should pause remaining work when a task taken from the queue fails', async () => {
      (ctx.handler as any).threadQueues.set('default-thread-id', [
        {
          messageId: 'msg-failing-queued',
          threadId: 'default-thread-id',
          content: 'failing queued command',
          enqueuedAt: Date.now(),
        },
        {
          messageId: 'msg-still-queued',
          threadId: 'default-thread-id',
          content: 'remaining queued command',
          enqueuedAt: Date.now(),
        },
      ]);
      ctx.mockExecutor.execute.mockResolvedValueOnce({ success: false, error: 'Task failed' });

      await (ctx.handler as any).startNextQueuedCommand('default-thread-id');

      expect(ctx.mockExecutor.execute).toHaveBeenCalledOnce();
      expect((ctx.handler as any).pausedQueues.has('default-thread-id')).toBe(true);
      expect((ctx.handler as any).threadQueues.get('default-thread-id')).toEqual([
        expect.objectContaining({ content: 'remaining queued command' }),
      ]);
    });

    it('should clear queued and pending messages when aborting', async () => {
      ctx.mockThreadPool.isThreadBusy = vi.fn().mockReturnValue(true);
      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-pending', content: 'pending command', timestamp: Date.now() });
      ctx.mockThreadPool.isThreadBusy = vi.fn().mockReturnValue(false);
      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-confirm', content: '/queue confirm invalid', timestamp: Date.now() });

      ctx.mockThreadPool.isThreadBusy = vi.fn().mockReturnValue(false);
      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-abort', content: '/abort', timestamp: Date.now() });
      const abortResponse = ctx.mockWsClient.send.mock.calls
        .map((call: any) => call[0])
        .find((message: any) => message.messageId === 'msg-abort');
      expect(abortResponse.output).toContain('No command was executing');
      expect(abortResponse.output).toContain('Cleared 1 queued message');
    });
  });

  describe('error recovery', () => {
    it('should recover from execution errors', async () => {
      ctx.mockExecutor.execute
        .mockRejectedValueOnce(new Error('First error'))
        .mockResolvedValueOnce({ success: true, output: 'ok' });

      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-1', content: 'failing command', timestamp: Date.now() });
      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-2', content: 'working command', timestamp: Date.now() });

      expect(ctx.mockExecutor.execute).toHaveBeenCalledTimes(2);
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({
        type: 'response', messageId: 'msg-1', success: false, error: expect.stringContaining('First error'),
      }));
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({
        type: 'response', messageId: 'msg-2', success: true,
      }));
    });

    it('clears a persisted unavailable Codex model and retries with the default', async () => {
      const unavailableModelError = '{"type":"error","status":400,"error":{"type":"invalid_request_error","message":"The \'gpt-5.2-codex\' model is not supported when using Codex with a ChatGPT account."}}';
      ctx.mockConfig.get.mockImplementation((key: string) =>
        key === 'executor' ? { type: 'codex' } : undefined
      );
      ctx.mockThreadManager.getThread.mockReturnValue({
        id: 'default-thread-id',
        name: 'default',
        workingDirectory: '/home/user/test-project',
        sessionId: null,
        createdAt: 0,
        lastActiveAt: 0,
        models: { agy: 'gemini-3.8-flash-low', codex: 'gpt-5.2-codex' },
      });
      ctx.mockExecutor.clearModel = vi.fn();
      ctx.mockExecutor.execute
        .mockResolvedValueOnce({ success: false, error: unavailableModelError })
        .mockResolvedValueOnce({ success: true, output: 'recovered' });

      await ctx.handler.handleMessage({
        type: 'command',
        messageId: 'msg-invalid-codex-model',
        content: 'continue the task',
        timestamp: Date.now(),
      });

      expect(ctx.mockThreadManager.updateThread).toHaveBeenCalledWith(
        'default-thread-id',
        { models: { agy: 'gemini-3.8-flash-low' } }
      );
      expect(ctx.mockExecutor.clearModel).toHaveBeenCalledOnce();
      expect(ctx.mockExecutor.execute).toHaveBeenCalledTimes(2);
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({
        type: 'stream',
        messageId: 'msg-invalid-codex-model',
        chunk: expect.stringContaining('retrying with the backend default'),
      }));
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({
        type: 'response',
        messageId: 'msg-invalid-codex-model',
        success: true,
      }));
    });
  });

  describe('cleanup', () => {
    it('should cleanup resources on destroy', async () => {
      await ctx.handler.destroy();
      expect(ctx.mockThreadPool.destroyAll).toHaveBeenCalledWith({ deleteData: false, shutdown: true });
      await expect(ctx.handler.destroy()).resolves.not.toThrow();
    });

    it('propagates shutdown failures and retries executor cleanup before reporting success', async () => {
      ctx.mockThreadPool.destroyAll.mockRejectedValueOnce(new Error('Synthetic shutdown failure'));
      await expect(ctx.handler.destroy()).rejects.toThrow('Synthetic shutdown failure');
      await expect(ctx.handler.destroy()).resolves.toBeUndefined();
      expect(ctx.mockThreadPool.destroyAll).toHaveBeenCalledTimes(2);
    });

    it('still stops direct executors when delegated cleanup rejects', async () => {
      vi.spyOn((ctx.handler as any).delegation, 'destroy').mockRejectedValueOnce(new Error('Synthetic worker shutdown failure'));
      await expect(ctx.handler.destroy()).rejects.toThrow('Synthetic worker shutdown failure');
      expect(ctx.mockThreadPool.destroyAll).toHaveBeenCalledWith({ deleteData: false, shutdown: true });
      await expect(ctx.handler.destroy()).resolves.toBeUndefined();
    });

    it('should reject messages after destroy', async () => {
      await ctx.handler.destroy();

      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-123', content: 'test', timestamp: Date.now() });

      expect(ctx.mockExecutor.execute).not.toHaveBeenCalled();
    });
  });

  describe('message validation', () => {
    it('should validate message structure', async () => {
      const invalidMessages = [
        null,
        undefined,
        {},
        { type: 'command' },
        { type: 'command', messageId: 'msg-123' },
        { messageId: 'msg-123', content: 'test' },
      ];

      for (const msg of invalidMessages) {
        await ctx.handler.handleMessage(msg as any);
      }

      expect(ctx.mockExecutor.execute).not.toHaveBeenCalled();
    });
  });

  describe('file read detection', () => {
    it('should inject hint for Chinese read commands', async () => {
      ctx.mockExecutor.execute.mockResolvedValue({ success: true, output: 'ok' });

      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-123', content: '\u8bfb\u53d6 config.ts', timestamp: Date.now() });

      expect(ctx.mockExecutor.execute).toHaveBeenCalledWith(
        expect.stringContaining('[System hint:'),
        expect.any(Object)
      );
    });

    it('should inject hint for English read commands', async () => {
      ctx.mockExecutor.execute.mockResolvedValue({ success: true, output: 'ok' });

      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-123', content: 'show file package.json', timestamp: Date.now() });

      expect(ctx.mockExecutor.execute).toHaveBeenCalledWith(
        expect.stringContaining('[System hint:'),
        expect.any(Object)
      );
    });

    it('should not inject hint for general commands', async () => {
      ctx.mockExecutor.execute.mockResolvedValue({ success: true, output: 'ok' });

      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-123', content: 'fix the login bug', timestamp: Date.now() });

      expect(ctx.mockExecutor.execute).toHaveBeenCalledWith('fix the login bug', expect.any(Object));
    });

    it('should strip --full and skip hint', async () => {
      ctx.mockExecutor.execute.mockResolvedValue({ success: true, output: 'ok' });

      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-123', content: 'read file.ts --full', timestamp: Date.now() });

      const executedContent = ctx.mockExecutor.execute.mock.calls[0][0];
      expect(executedContent).not.toContain('--full');
      expect(executedContent).not.toContain('For files exceeding 50 lines');
    });
  });

  describe('compact command', () => {
    it('does not send late AGY compaction success after /abort has completed the request', async () => {
      vi.mocked(ctx.mockThreadPool.getBackendKey).mockReturnValue('agy');
      let finish!: (result: { success: boolean; output: string }) => void;
      ctx.mockExecutor.compactWhenFull = vi.fn(() => new Promise(resolve => { finish = resolve; }));
      const pending = ctx.handler.handleMessage({ type: 'command', messageId: 'agy-in-flight', content: '/compact', timestamp: Date.now() });
      await vi.waitFor(() => expect(ctx.mockExecutor.compactWhenFull).toHaveBeenCalledOnce());
      ctx.mockExecutor.abort.mockImplementationOnce(async () => {
        finish({ success: true, output: 'Late success' });
        return true;
      });
      await ctx.handler.handleMessage({ type: 'command', messageId: 'agy-stop', content: '/abort', timestamp: Date.now() });
      await pending;
      const calls: [OutgoingMessage][] = ctx.mockWsClient.send.mock.calls;
      const responses = calls.filter(([frame]) => frame.type === 'response' && frame.messageId === 'agy-in-flight');
      expect(responses).toHaveLength(1);
      expect(responses[0][0]).toMatchObject({ success: false, error: expect.stringContaining('cancelled') });
    });
    it.each([true, false])('shows the actual AGY outcome for success=%s', async success => {
      vi.mocked(ctx.mockThreadPool.getBackendKey).mockReturnValue('agy');
      const result = success ? { success, output: 'AGY compacted the context in the current conversation.' }
        : { success, error: 'No active AGY conversation to compact.' };
      ctx.mockExecutor.compactWhenFull = vi.fn().mockResolvedValue(result);
      await ctx.handler.handleMessage({ type: 'command', messageId: 'agy-compact', content: '/compact', timestamp: Date.now() });
      expect(ctx.mockExecutor.compactWhenFull).toHaveBeenCalledOnce();
      expect(ctx.mockExecutor.execute).not.toHaveBeenCalled();
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'response', messageId: 'agy-compact', ...result }));
    });
    it('should handle /compact when executor supports it', async () => {
      ctx.mockExecutor.compactWhenFull = vi.fn().mockResolvedValue({ success: true });

      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-compact', content: '/compact', timestamp: Date.now() });

      expect(ctx.mockExecutor.compactWhenFull).toHaveBeenCalled();
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'stream', messageId: 'msg-compact', chunk: expect.stringContaining('Compressing') })
      );
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'response', messageId: 'msg-compact', success: true, output: expect.stringContaining('compressed') })
      );
      expect(ctx.mockExecutor.execute).not.toHaveBeenCalled();
    });

    it('should report error when compact fails', async () => {
      ctx.mockExecutor.compactWhenFull = vi.fn().mockResolvedValue({ success: false, error: 'Compaction failed: internal error' });

      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-compact-fail', content: '/compact', timestamp: Date.now() });

      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'response', messageId: 'msg-compact-fail', success: false, error: expect.stringContaining('Compaction failed') })
      );
    });

    it('should reject /compact when executor does not support it', async () => {
      // mockExecutor has no compactWhenFull()
      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-compact-unsupported', content: '/compact', timestamp: Date.now() });

      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'response', messageId: 'msg-compact-unsupported', success: false, error: expect.stringContaining('not supported') })
      );
      expect(ctx.mockExecutor.execute).not.toHaveBeenCalled();
    });

    it('should stream compact output chunks', async () => {
      ctx.mockExecutor.compactWhenFull = vi.fn().mockImplementation(async (onStream: (chunk: string) => void) => {
        onStream('Summarizing conversation...');
        onStream('Done.');
        return { success: true };
      });

      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-compact-stream', content: '/compact', timestamp: Date.now() });

      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'stream', messageId: 'msg-compact-stream', chunk: 'Summarizing conversation...' })
      );
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'stream', messageId: 'msg-compact-stream', chunk: 'Done.' })
      );
    });

    it('should include /compact in /help output', async () => {
      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-help', content: '/help', timestamp: Date.now() });

      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(
        expect.objectContaining({ output: expect.stringContaining('/compact') })
      );
    });
  });

  describe('Prompt too long error handling', () => {
    it.each(['success', 'second rejection', 'compact refused'] as const)('retries a proven AGY rejection at most once (%s)', async outcome => {
      vi.mocked(ctx.mockThreadPool.getBackendKey).mockReturnValue('agy');
      const overflow = { success: false, error: 'Native input limit', agyContextOverflow: 'retryable' };
      ctx.mockExecutor.execute.mockResolvedValueOnce(overflow)
        .mockResolvedValue(outcome === 'success' ? { success: true, output: 'Reply' } : overflow);
      ctx.mockExecutor.compactWhenFull = vi.fn().mockResolvedValue(outcome === 'compact refused'
        ? { success: false, error: 'No native receipt.' } : { success: true });
      await ctx.handler.handleMessage({ type: 'command', messageId: 'agy-retry', content: 'task', timestamp: Date.now() });
      expect(ctx.mockExecutor.compactWhenFull).toHaveBeenCalledOnce();
      expect(ctx.mockExecutor.execute).toHaveBeenCalledTimes(outcome === 'compact refused' ? 1 : 2);
      if (outcome !== 'compact refused') {
        const [first, second] = ctx.mockExecutor.execute.mock.calls;
        expect(second[0]).toBe(first[0]);
        expect(second[1].onApprovalRequest).toBeTypeOf('function');
      }
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({
        type: 'response', messageId: 'agy-retry', success: outcome === 'success',
        ...(outcome === 'compact refused' && { error: expect.stringContaining('No native receipt') }),
        ...(outcome === 'second rejection' && { error: expect.stringContaining('Shorten') }),
      }));
      expect(ctx.mockExecutor.resetContext).not.toHaveBeenCalled();
    });
    it.each(['manual', undefined])('does not retry AGY from an error string or unsafe overflow (%s)', async agyContextOverflow => {
      vi.mocked(ctx.mockThreadPool.getBackendKey).mockReturnValue('agy');
      ctx.mockExecutor.execute.mockResolvedValue({ success: false, error: 'Prompt too long', agyContextOverflow });
      ctx.mockExecutor.compactWhenFull = vi.fn();
      await ctx.handler.handleMessage({ type: 'command', messageId: 'agy-no-replay', content: 'task', timestamp: Date.now() });
      expect(ctx.mockExecutor.execute).toHaveBeenCalledOnce();
      expect(ctx.mockExecutor.compactWhenFull).not.toHaveBeenCalled();
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({
        type: 'response', messageId: 'agy-no-replay', success: false,
        error: agyContextOverflow ? expect.stringContaining('/compact') : 'Prompt too long',
      }));
    });
    it('should return friendly message with /compact hint on Prompt too long error', async () => {
      ctx.mockExecutor.execute.mockResolvedValue({ success: false, error: 'Prompt too long: context exceeds model limit' });

      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-toolong', content: 'do something', timestamp: Date.now() });

      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'response', messageId: 'msg-toolong', success: false, error: expect.stringContaining('/compact') })
      );
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(
        expect.objectContaining({ error: expect.stringContaining('/clear') })
      );
    });

    it('should pass through other errors unchanged', async () => {
      ctx.mockExecutor.execute.mockResolvedValue({ success: false, error: 'Some other error' });

      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-other-error', content: 'do something', timestamp: Date.now() });

      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(
        expect.objectContaining({ success: false, error: 'Some other error' })
      );
    });
  });

  describe('/thread commands', () => {
    it('should list threads on /thread list', async () => {
      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-tl', content: '/thread list', timestamp: Date.now() });

      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(
        expect.objectContaining({ success: true, output: expect.stringContaining('default') })
      );
    });

    it('should list threads on /thread (bare)', async () => {
      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-t', content: '/thread', timestamp: Date.now() });

      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(
        expect.objectContaining({ success: true, output: expect.stringContaining('Threads') })
      );
    });

    it('should create thread on /thread new', async () => {
      const existing = ctx.mockThreadManager.getDefaultThread();
      const created = { ...existing, id: 'target-id', name: 'my-feat' };
      const summaries = [{ id: existing.id, name: existing.name, status: 'idle' as const }];
      vi.mocked(ctx.mockThreadPool.getSummaries).mockImplementation(() => [...summaries]);
      vi.mocked(ctx.mockThreadManager.createThread).mockImplementationOnce(async () => {
        summaries.push({ id: created.id, name: created.name, status: 'idle' });
        return created;
      });
      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-tn', content: '/thread new my-feat', timestamp: Date.now() });

      expect(ctx.mockThreadManager.createThread).toHaveBeenCalledWith('my-feat', existing.workingDirectory, 'claude');
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'response', messageId: 'msg-tn', threadId: created.id, success: true,
          threads: [{ id: existing.id, name: existing.name, status: 'idle' }, { id: created.id, name: created.name, status: 'idle' }] })
      );
    });

    it('should delete thread on /thread delete', async () => {
      const existing = ctx.mockThreadManager.getDefaultThread();
      const targetThread = { ...existing, id: 'target-id', name: 'my-feat' };
      const survivor = { id: existing.id, name: existing.name, status: 'idle' as const };
      const target = { id: targetThread.id, name: targetThread.name, status: 'idle' as const };
      let summaries = [survivor, target];
      vi.mocked(ctx.mockThreadPool.getSummaries).mockImplementation(() => summaries);
      vi.mocked(ctx.mockThreadManager.deleteThread).mockImplementationOnce(async id => {
        summaries = summaries.filter(summary => summary.id !== id);
      });
      ctx.mockThreadManager.getThreadByName = vi.fn().mockReturnValue(targetThread);
      ctx.mockThreadPool.isThreadBusy = vi.fn().mockReturnValue(false);

      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-td', content: '/thread delete my-feat', timestamp: Date.now() });

      expect(ctx.mockThreadPool.destroyThread).toHaveBeenCalledWith('target-id', { forThreadDeletion: true });
      expect(ctx.mockThreadManager.deleteThread).toHaveBeenCalledWith('target-id');
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({
        type: 'response', messageId: 'msg-td', threadId: existing.id, success: true, threads: [survivor],
      }));
    });

    it('keeps a thread when delegated worker cleanup fails', async () => {
      const targetThread = { id: 'target-id', name: 'my-feat', workingDirectory: '/tmp', sessionId: null, createdAt: 0, lastActiveAt: 0 };
      ctx.mockThreadManager.getThreadByName = vi.fn().mockReturnValue(targetThread);
      ctx.mockThreadPool.isThreadBusy = vi.fn().mockReturnValue(false);
      vi.spyOn((ctx.handler as any).delegation, 'deleteWorkerLanes').mockRejectedValue(new Error('Delegated worker cleanup failed'));

      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-td-cleanup', content: '/thread delete my-feat', timestamp: Date.now() });

      expect(ctx.mockThreadPool.destroyThread).not.toHaveBeenCalled();
      expect(ctx.mockThreadManager.deleteThread).not.toHaveBeenCalled();
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({ success: false, error: 'Delegated worker cleanup failed' }));
    });

    it('should refuse delete on running thread', async () => {
      const targetThread = { id: 'target-id', name: 'busy', workingDirectory: '/tmp', sessionId: null, createdAt: 0, lastActiveAt: 0 };
      ctx.mockThreadManager.getThreadByName = vi.fn().mockReturnValue(targetThread);
      ctx.mockThreadPool.isThreadBusy = vi.fn().mockReturnValue(true);

      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-tdbusy', content: '/thread delete busy', timestamp: Date.now() });

      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(
        expect.objectContaining({ success: false, error: expect.stringContaining('running') })
      );
      expect(ctx.mockThreadManager.deleteThread).not.toHaveBeenCalled();
    });

    it('routes command to specified threadId', async () => {
      const otherThread = { id: 'other-id', name: 'thread-2', workingDirectory: '/tmp', sessionId: null, createdAt: 0, lastActiveAt: 0 };
      ctx.mockThreadManager.getThread = vi.fn().mockImplementation((id: string) =>
        id === 'other-id' ? otherThread : undefined
      );
      ctx.mockExecutor.execute.mockResolvedValue({ success: true });

      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-t2', content: 'hello', threadId: 'other-id', timestamp: Date.now() });

      // Pool should be asked for the other thread's executor
      expect(ctx.mockThreadPool.getExecutor).toHaveBeenCalledWith('other-id');
    });

    it('returns error when threadId does not exist', async () => {
      ctx.mockThreadManager.getThread = vi.fn().mockReturnValue(undefined);

      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-notfound', content: 'hello', threadId: 'ghost-id', timestamp: Date.now() });

      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(
        expect.objectContaining({ success: false, error: expect.stringContaining('Thread not found') })
      );
      expect(ctx.mockExecutor.execute).not.toHaveBeenCalled();
    });

    it('should auto-generate thread name when /thread new has no name', async () => {
      ctx.mockThreadManager.listThreads = vi.fn().mockReturnValue([
        { id: 'default-thread-id', name: 'default', workingDirectory: '/tmp', sessionId: null, createdAt: 0, lastActiveAt: 0 },
      ]);

      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-tn-auto', content: '/thread new', timestamp: Date.now() });

      expect(ctx.mockThreadManager.createThread).toHaveBeenCalledWith('thread-2', expect.any(String), 'claude');
    });

    it('should use timestamp fallback when all auto thread names are taken', async () => {
      const existingThreads = Array.from({ length: 98 }, (_, i) => ({
        id: `id-${i + 2}`, name: `thread-${i + 2}`, workingDirectory: '/tmp', sessionId: null, createdAt: i, lastActiveAt: i,
      }));
      existingThreads.unshift({ id: 'default-thread-id', name: 'default', workingDirectory: '/tmp', sessionId: null, createdAt: 0, lastActiveAt: 0 });
      ctx.mockThreadManager.listThreads = vi.fn().mockReturnValue(existingThreads);

      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-tn-ts', content: '/thread new', timestamp: Date.now() });

      const callArg = (ctx.mockThreadManager.createThread as any).mock.calls[0][0];
      expect(callArg).toMatch(/^thread-\d+$/);
      expect(callArg).not.toBe('thread-99');
    });

    it('should return error when /thread delete has no name argument', async () => {
      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-td-noname', content: '/thread delete', timestamp: Date.now() });

      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(
        expect.objectContaining({ success: false, error: expect.stringContaining('Usage') })
      );
    });

    it('should return error when /thread delete targets non-existent thread', async () => {
      ctx.mockThreadManager.getThreadByName = vi.fn().mockReturnValue(undefined);

      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-td-ghost', content: '/thread delete ghost', timestamp: Date.now() });

      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(
        expect.objectContaining({ success: false, error: expect.stringContaining('not found') })
      );
    });

    it('should return error when deleteThread throws', async () => {
      const targetThread = { id: 'target-id', name: 'my-thread', workingDirectory: '/tmp', sessionId: null, createdAt: 0, lastActiveAt: 0 };
      ctx.mockThreadManager.getThreadByName = vi.fn().mockReturnValue(targetThread);
      ctx.mockThreadPool.isThreadBusy = vi.fn().mockReturnValue(false);
      ctx.mockThreadManager.deleteThread = vi.fn().mockRejectedValue(new Error('Cannot delete default thread'));

      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-td-throw', content: '/thread delete my-thread', timestamp: Date.now() });

      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(
        expect.objectContaining({ success: false, error: expect.stringContaining('Cannot delete default thread') })
      );
    });

    it('should return error on unknown /thread subcommand', async () => {
      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-tu', content: '/thread foo', timestamp: Date.now() });

      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(
        expect.objectContaining({ success: false, error: expect.stringContaining('Unknown /thread subcommand') })
      );
    });

    it('should return error when /thread new fails (MAX_THREADS reached)', async () => {
      ctx.mockThreadManager.createThread = vi.fn().mockRejectedValue(new Error('Maximum 5 threads allowed'));

      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-tn-max', content: '/thread new feat', timestamp: Date.now() });

      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(
        expect.objectContaining({ success: false, error: expect.stringContaining('Maximum 5 threads allowed') })
      );
    });
  });

  describe('/abort command', () => {
    it('should abort running command and clear busy flag', async () => {
      ctx.mockThreadPool.isThreadBusy = vi.fn().mockReturnValue(true);
      ctx.mockExecutor.abort = vi.fn().mockResolvedValue(true);

      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-abort', content: '/abort', timestamp: Date.now() });

      expect(ctx.mockExecutor.abort).toHaveBeenCalled();
      expect(ctx.mockThreadPool.setThreadBusy).toHaveBeenCalledWith('default-thread-id', false);
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(
        expect.objectContaining({ success: true, output: expect.stringContaining('aborted') })
      );
    });

    it('reports request cancellation during worker closeout after the native turn ended', async () => {
      (ctx.handler as any).beginThreadOperation('default-thread-id', 'closing-request', true);
      ctx.mockExecutor.abort.mockResolvedValueOnce(false);
      await ctx.handler.handleMessage({ type: 'command', messageId: 'abort-closeout', content: '/abort', timestamp: Date.now() });
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({
        messageId: 'abort-closeout', success: true, output: expect.stringContaining('Cancelled the current request'),
      }));
    });

    it('marks only the original active request response with requestCancelled when /abort cancels it', async () => {
      let finish!: (result: any) => void;
      ctx.mockExecutor.execute.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
      ctx.mockExecutor.abort = vi.fn().mockResolvedValue(true);
      const active = ctx.handler.handleMessage({ type: 'command', messageId: 'active-request', content: 'Inspect' });
      await vi.waitFor(() => expect(ctx.mockExecutor.execute).toHaveBeenCalled());

      ctx.mockThreadPool.isThreadBusy = vi.fn().mockReturnValue(true);
      await ctx.handler.handleMessage({ type: 'command', messageId: 'abort-request', content: '/abort', timestamp: Date.now() });
      finish({ success: true, output: 'Late completion' });
      await active;

      const frames = ctx.mockWsClient.send.mock.calls.map(([frame]: any[]) => frame);
      const activeResponses = frames.filter((frame: any) => frame.type === 'response' && frame.messageId === 'active-request');
      expect(activeResponses).toHaveLength(1);
      expect(activeResponses[0]).toMatchObject({
        success: false,
        error: 'Request cancelled by conversation recovery. Worker cleanup may continue in the background.',
        requestCancelled: true,
      });
      const abortResponse = frames.find((frame: any) => frame.type === 'response' && frame.messageId === 'abort-request');
      expect(abortResponse).toMatchObject({ success: true, output: expect.stringContaining('aborted') });
      expect(abortResponse).not.toHaveProperty('requestCancelled');
    });

    it('does not mark ordinary failed responses as request cancellations', async () => {
      ctx.mockExecutor.execute.mockResolvedValueOnce({ success: false, error: 'Synthetic backend failure' });
      await ctx.handler.handleMessage({ type: 'command', messageId: 'ordinary-failure', content: 'Inspect', timestamp: Date.now() });

      const response = ctx.mockWsClient.send.mock.calls.map(([frame]: any[]) => frame)
        .find((frame: any) => frame.type === 'response' && frame.messageId === 'ordinary-failure');
      expect(response).toMatchObject({ success: false, error: 'Synthetic backend failure' });
      expect(response).not.toHaveProperty('requestCancelled');
    });

    it('should respond gracefully when abort returns false (nothing executing)', async () => {
      ctx.mockThreadPool.isThreadBusy = vi.fn().mockReturnValue(false);
      ctx.mockExecutor.abort = vi.fn().mockResolvedValue(false);

      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-abort-noop', content: '/abort', timestamp: Date.now() });

      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(
        expect.objectContaining({ success: true, output: expect.stringContaining('No command is currently executing') })
      );
    });

    it.each([false, true])('should reject an unconfirmed abort returning %s without clearing the busy fence', async aborted => {
      ctx.mockThreadPool.isThreadBusy = vi.fn().mockReturnValue(true);
      ctx.mockExecutor.abort = vi.fn().mockResolvedValue(aborted);
      ctx.mockExecutor.hasUncertainShutdown = vi.fn().mockReturnValue(true);

      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-abort-retry', content: '/abort', timestamp: Date.now() });

      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({
        success: false, error: expect.stringContaining('remains busy'),
      }));
      expect(ctx.mockThreadPool.setThreadBusy).not.toHaveBeenCalledWith('default-thread-id', false);
    });

    it('should report uncertainty to a concurrent abort waiter', async () => {
      let releaseAbort!: (result: boolean) => void;
      ctx.mockThreadPool.isThreadBusy = vi.fn().mockReturnValue(true);
      ctx.mockExecutor.abort = vi.fn().mockImplementation(() => new Promise<boolean>(resolve => { releaseAbort = resolve; }));
      ctx.mockExecutor.hasUncertainShutdown = vi.fn().mockReturnValue(true);

      const first = (ctx.handler as any).handleAbortCommand('abort-first', 'default-thread-id', ctx.mockExecutor);
      await vi.waitFor(() => expect(ctx.mockExecutor.abort).toHaveBeenCalledOnce());
      const second = (ctx.handler as any).handleAbortCommand('abort-waiter', 'default-thread-id', ctx.mockExecutor);
      expect(ctx.mockExecutor.abort).toHaveBeenCalledOnce();
      releaseAbort(true);
      await Promise.all([first, second]);

      for (const messageId of ['abort-first', 'abort-waiter']) {
        expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({
          messageId, success: false, error: expect.stringContaining('remains busy'),
        }));
      }
      expect(ctx.mockThreadPool.setThreadBusy).not.toHaveBeenCalledWith('default-thread-id', false);
    });

    it('should abort command on a specific thread (not default)', async () => {
      const otherThread = { id: 'other-id', name: 'thread-2', workingDirectory: '/tmp', sessionId: null, createdAt: 0, lastActiveAt: 0 };
      ctx.mockThreadManager.getThread = vi.fn().mockImplementation((id: string) =>
        id === 'other-id' ? otherThread : undefined
      );
      ctx.mockExecutor.abort = vi.fn().mockResolvedValue(true);

      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-abort-t2', content: '/abort', threadId: 'other-id', timestamp: Date.now() });

      expect(ctx.mockThreadPool.getExecutor).toHaveBeenCalledWith('other-id');
      expect(ctx.mockExecutor.abort).toHaveBeenCalled();
    });

    it('should notify user if abort was called when not busy (executor reset)', async () => {
      ctx.mockThreadPool.isThreadBusy = vi.fn().mockReturnValue(false);
      ctx.mockExecutor.abort = vi.fn().mockResolvedValue(true);

      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-abort-reset', content: '/abort', timestamp: Date.now() });

      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(
        expect.objectContaining({ success: true, output: expect.stringContaining('No command was executing') })
      );
    });
  });

  describe('interactive input mode', () => {
    it('should call sendInput when executor is waiting for input', async () => {
      ctx = buildHandler({
        isWaitingInput: vi.fn().mockReturnValue(true),
        sendInput: vi.fn().mockReturnValue(true),
      });

      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-input', content: 'yes', timestamp: Date.now() });

      expect(ctx.mockExecutor.sendInput).toHaveBeenCalledWith('yes');
      expect(ctx.mockExecutor.execute).not.toHaveBeenCalled();
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(
        expect.objectContaining({ success: true, output: expect.stringContaining('yes') })
      );
    });

    it.each([true, false])('reports rejected input with waiting state %s', async stillWaiting => {
      ctx = buildHandler({
        isWaitingInput: vi.fn().mockReturnValueOnce(true).mockReturnValue(stillWaiting),
        sendInput: vi.fn().mockReturnValue(false),
      });

      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-input-fail', content: 'yes', timestamp: Date.now() });

      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(
        expect.objectContaining({ success: false, error: expect.stringContaining(stillWaiting ? 'Check the pending request' : 'no longer waiting') })
      );
    });

    it('should return error when interactive input is empty', async () => {
      ctx = buildHandler({
        isWaitingInput: vi.fn().mockReturnValue(true),
        sendInput: vi.fn().mockReturnValue(true),
      });

      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-input-empty', content: '   ', timestamp: Date.now() });

      expect(ctx.mockExecutor.sendInput).not.toHaveBeenCalled();
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(
        expect.objectContaining({ success: false, error: expect.stringContaining('non-empty input') })
      );
    });
  });

  describe('status query', () => {
    it('should include thread summaries in status response', async () => {
      await ctx.handler.handleMessage({ type: 'status', messageId: 'msg-status', timestamp: Date.now() });

      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'status',
          status: expect.objectContaining({ threads: expect.any(Array) }),
        })
      );
    });
  });

  describe('/cd command', () => {
    it('changes directory without requiring old worker lane cleanup', async () => {
      vi.mocked(ctx.mockThreadPool.setWorkingDirectory).mockResolvedValueOnce({ cwd: '/new/dir', changed: true });
      vi.spyOn((ctx.handler as any).delegation, 'invalidateWorkspaceGeneration').mockResolvedValue({ removed: 0, failed: 1 });

      await ctx.handler.handleMessage({ type: 'command', messageId: 'cd-pending', content: '/cd /new/dir', timestamp: Date.now() });

      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({
        messageId: 'cd-pending', success: true, output: expect.stringContaining('Changed working directory'),
      }));
    });

    it('reports the directory change and conversation reset returned by the pool', async () => {
      vi.mocked(ctx.mockThreadPool.setWorkingDirectory).mockResolvedValueOnce({ cwd: '/new/dir', changed: true });

      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-cd', content: '/cd /new/dir', timestamp: Date.now() });

      expect(ctx.mockThreadPool.setWorkingDirectory).toHaveBeenCalledWith('default-thread-id', '/new/dir');
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(
        expect.objectContaining({ success: true, output: expect.stringContaining('Conversation context cleared for all direct and delegated backends') })
      );
    });

    it('does not claim a conversation reset when the directory is unchanged', async () => {
      vi.mocked(ctx.mockThreadPool.setWorkingDirectory).mockResolvedValueOnce({ cwd: '/new/dir', changed: false });
      await ctx.handler.handleMessage({ type: 'command', messageId: 'same-cd', content: '/cd /new/dir', timestamp: Date.now() });
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({
        success: true, output: '✅ Changed working directory to: /new/dir',
      }));
    });

    it('should return error when /cd is called without directory argument', async () => {
      await ctx.handler.handleMessage({ type: 'command', messageId: 'msg-cd-noarg', content: '/cd', timestamp: Date.now() });

      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'response', messageId: 'msg-cd-noarg', success: false, error: expect.stringContaining('Usage') })
      );
    });
  });

  describe('slash command passthrough (backend-aware)', () => {
    function useBackend(executorConfig: any) {
      ctx.mockConfig.get.mockImplementation((key: string) =>
        key === 'executor' ? executorConfig : undefined
      );
    }

    async function runSlash(content: string) {
      const child = fakeChild();
      mockSpawn.mockReturnValue(child);
      const p = ctx.handler.handleMessage({
        type: 'command',
        messageId: 'msg-slash',
        content,
        isSlashCommand: true,
        timestamp: Date.now(),
      } as any);
      await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalled());
      return { child, done: p };
    }

    it('preserves slash passthrough for a command sharing a retired prefix', async () => {
      const { child, done } = await runSlash('/search-project');
      expect(mockSpawn).toHaveBeenCalledWith('claude', ['/search-project', '--print'], expect.anything());
      child.emit('exit', 0);
      await done;
    });

    it.each(['default', 'configured'])('runs a Claude slash command using the %s executable', async mode => {
      const bin = mode === 'default' ? 'claude' : path.join(ctx.workingDirectory, 'example tools', 'claude');
      useBackend(mode === 'default' ? undefined : { type: 'auto', claude: { command: bin } });
      const command = mode === 'default' ? '/doctor' : '/usage';
      const { child, done } = await runSlash(command);

      expect(mockSpawn).toHaveBeenCalledWith(
        bin,
        [command, '--print'],
        expect.objectContaining({ cwd: ctx.workingDirectory, env: expect.objectContaining({ CLAUDECODE: '' }) })
      );

      child.stdout.emit('data', Buffer.from('fixture output'));
      child.emit('exit', 0);
      await done;

      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'response', messageId: 'msg-slash', success: true, output: 'fixture output' })
      );
    });

    it('should forward whitelisted read-only commands to agy -p on the AGY backend', async () => {
      useBackend({ type: 'agy' });
      const { child, done } = await runSlash('/usage');

      expect(mockSpawn).toHaveBeenCalledWith(
        'agy',
        ['-p', '/usage'],
        expect.objectContaining({ cwd: ctx.workingDirectory })
      );

      child.stdout.emit('data', Buffer.from('Weekly Limit Remaining 87%'));
      child.emit('exit', 0);
      await done;

      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(
        expect.objectContaining({ success: true, output: 'Weekly Limit Remaining 87%' })
      );
    });

    it('passes the configured AGY command and token storage policy to informational slash commands', async () => {
      const command = path.join(ctx.workingDirectory, 'agy-custom');
      useBackend({ type: 'agy', agy: { command, forceFileTokenStorage: true } });
      const { child, done } = await runSlash('/usage');

      expect(mockSpawn).toHaveBeenCalledWith(command, ['-p', '/usage'], expect.objectContaining({
        env: expect.objectContaining({ AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'true' }),
      }));

      child.emit('exit', 0);
      await done;
    });

    // '/help' and '/model' are handled by remote-cli built-ins and never
    // reach the passthrough, so they are not exercised here.
    it.each(['/skills', '/usage', '/quota', '/config', '/changelog', '/agents', '/permissions', '/hooks', '/credits'])(
      'should pass through %s on the AGY backend',
      async (cmd) => {
        useBackend({ type: 'agy' });
        const { child, done } = await runSlash(cmd);

        expect(mockSpawn).toHaveBeenCalledWith('agy', ['-p', cmd], expect.anything());
        child.emit('exit', 0);
        await done;
      }
    );

    it('should reject a passthrough command when the working directory is gone', async () => {
      useBackend({ type: 'agy' });
      ctx.mockExecutor.getCurrentWorkingDirectory.mockReturnValue(
        path.join(ctx.workingDirectory, 'deleted-subdirectory'));

      await ctx.handler.handleMessage({
        type: 'command',
        messageId: 'msg-slash-missing-dir',
        content: '/usage',
        isSlashCommand: true,
        timestamp: Date.now(),
      } as any);

      expect(mockSpawn).not.toHaveBeenCalled();
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(
        expect.objectContaining({
          success: false,
          error: expect.stringContaining('Working directory no longer exists'),
        })
      );
    });

    it.each([true, false])('rejects AGY /compact arguments before print mode or inference (slash flag %s)', async isSlashCommand => {
      useBackend({ type: 'agy' });
      await ctx.handler.handleMessage({
        type: 'command',
        messageId: 'msg-slash-compact',
        content: '/compact now',
        isSlashCommand,
        timestamp: Date.now(),
      } as any);

      expect(mockSpawn).not.toHaveBeenCalled();
      expect(ctx.mockExecutor.execute).not.toHaveBeenCalled();
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(
        expect.objectContaining({
          success: false,
          error: expect.stringContaining('/compact without arguments'),
        })
      );
    });

    it('should reject unknown slash commands on the AGY backend with the supported list', async () => {
      useBackend({ type: 'agy' });
      await ctx.handler.handleMessage({
        type: 'command',
        messageId: 'msg-slash-unknown',
        content: '/review',
        isSlashCommand: true,
        timestamp: Date.now(),
      } as any);

      expect(mockSpawn).not.toHaveBeenCalled();
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(
        expect.objectContaining({
          success: false,
          error: expect.stringContaining('/usage'),
        })
      );
    });

    it('should reject all slash commands on the Codex backend', async () => {
      useBackend({ type: 'codex' });
      await ctx.handler.handleMessage({
        type: 'command',
        messageId: 'msg-slash-codex',
        content: '/usage',
        isSlashCommand: true,
        timestamp: Date.now(),
      } as any);

      expect(mockSpawn).not.toHaveBeenCalled();
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(
        expect.objectContaining({
          success: false,
          error: expect.stringContaining('Codex'),
        })
      );
    });

    it('should map the cross-backend /skills command to ZCode /skill', async () => {
      useBackend({ type: 'zcode' });
      ctx.mockExecutor.execute.mockImplementation(async (_prompt: string, options: any) => {
        options.onStream('skill list');
        return { success: true, output: 'skill list' };
      });

      await ctx.handler.handleMessage({
        type: 'command',
        messageId: 'msg-slash-zcode-skills',
        content: '/skills',
        isSlashCommand: true,
        timestamp: Date.now(),
      } as any);

      expect(ctx.mockExecutor.execute).toHaveBeenCalledWith('/skill', expect.anything());
      const frame = ctx.mockWsClient.send.mock.calls.map(([message]) => message).find(message => message.chunk === 'skill list');
      expect(frame).toMatchObject({ type: 'stream', streamType: 'text' });
      expect(frame).not.toHaveProperty('textItemId');
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(
        expect.objectContaining({ success: true, output: 'skill list' })
      );
    });

    it('should surface agy stderr on non-zero exit', async () => {
      useBackend({ type: 'agy' });
      const { child, done } = await runSlash('/credits');

      child.stderr.emit('data', Buffer.from('Error: no credits info found'));
      child.emit('exit', 1);
      await done;

      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(
        expect.objectContaining({ success: false, error: expect.stringContaining('no credits info found') })
      );
    });

    it.each(['auto', 'agy'].flatMap(type => ['sdk', 'generate_session_title'].map(source => ({ type, source }))))('filters $source diagnostics only for Claude slash failures: $type', async ({ type, source }) => {
      useBackend({ type });
      const { child, done } = await runSlash(type === 'agy' ? '/credits' : '/doctor');
      const diagnostic = `[claude-code:unrecognized_model] ${JSON.stringify({ model: 'custom-provider/model', query_source: source })}\n`;
      child.stderr.emit('data', Buffer.from(diagnostic.slice(0, 15)));
      child.stderr.emit('data', Buffer.from(`${diagnostic.slice(15)}Error: request failed`));
      child.emit('exit', 1);
      await done;
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({
        success: false,
        error: type === 'agy' ? `${diagnostic}Error: request failed` : 'Error: request failed',
      }));
    });

    it.each(['sdk', 'generate_session_title'])('keeps a Claude slash failure when its only stderr was a %s diagnostic', async source => {
      useBackend({ type: 'auto' });
      const { child, done } = await runSlash('/doctor');
      child.stderr.emit('data', Buffer.from(`[claude-code:unrecognized_model] ${JSON.stringify({ model: 'custom-provider/model', query_source: source })}`));
      child.emit('exit', 1);
      await done;
      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(expect.objectContaining({
        success: false, error: 'Command failed with exit code 1',
      }));
    });

    it('should report a spawn failure with the backend label', async () => {
      useBackend({ type: 'codex' });
      // Codex never spawns; use AGY to exercise the spawn error path.
      useBackend({ type: 'agy' });
      const { child, done } = await runSlash('/usage');

      child.emit('error', new Error('spawn agy ENOENT'));
      await done;

      expect(ctx.mockWsClient.send).toHaveBeenCalledWith(
        expect.objectContaining({ success: false, error: expect.stringContaining('spawn agy ENOENT') })
      );
    });
  });
});
