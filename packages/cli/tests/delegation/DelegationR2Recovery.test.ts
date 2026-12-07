import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'crypto';
import { spawn, type ChildProcess } from 'child_process';
import fs from 'fs/promises';
import syncFs from 'fs';
import os from 'os';
import path from 'path';
import { MessageHandler } from '../../src/client/MessageHandler';
import { ThreadManager } from '../../src/thread/ThreadManager';
import { ThreadExecutorPool } from '../../src/thread/ThreadExecutorPool';
import { DirectoryGuard } from '../../src/security/DirectoryGuard';
import { DELEGATION_LIMITS, DelegationManager, type DelegationParent } from '../../src/delegation/DelegationManager';
import { DelegatedWorkspaceManager, type DelegatedWorkspace } from '../../src/delegation/DelegatedWorkspaceManager';
import { DelegatedWorkerSessionStore, workerLaneExecutorId, type DelegatedWorkerLane } from '../../src/delegation/DelegatedWorkerSessionStore';
import { BackendRegistry } from '../../src/delegation/BackendRegistry';
import { DelegationStore } from '../../src/delegation/DelegationStore';
import type { DelegationConnection } from '../../src/delegation/contract';
import type { ExecuteResult, IExecutor } from '../../src/executor/IExecutor';
import * as GitCheckpoint from '../../src/delegation/GitCheckpoint';
import { encodeOwner, processBirth } from '../../src/delegation/OwnershipRuntime';
import * as LaneCleanup from '../../src/delegation/DelegatedWorkerLaneCleanup';
import * as closeout from '../../src/delegation/ArtifactCloseoutContinuation';
import { gitFixture } from './gitFixture';

vi.mock('../../src/delegation/OwnershipRuntime', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/delegation/OwnershipRuntime')>();
  const { syntheticOwnershipRuntime } = await import('./syntheticOwnershipRuntime');
  return syntheticOwnershipRuntime(actual);
});

const SYNTHETIC_HOST = { host: 'synthetic-manager-host', boot: 'synthetic-manager-boot', namespace: 'host' };

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function getDeadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
  const pid = child.pid!;
  await new Promise<void>(resolve => { child.once('close', () => resolve()); });
  return pid;
}

async function spawnLiveGroup(): Promise<{ child: ChildProcess; stop: () => Promise<void> }> {
  const detached = process.platform !== 'win32';
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached, stdio: 'ignore' });
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', () => resolve());
    child.once('error', reject);
  });
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    const closed = child.exitCode !== null || child.signalCode !== null
      ? Promise.resolve()
      : new Promise<void>(resolve => { child.once('close', () => resolve()); });
    try {
      if (detached && child.pid) process.kill(-child.pid, 'SIGKILL');
      else child.kill('SIGKILL');
    } catch { /* already exited */ }
    await closed;
  };
  return { child, stop };
}

describe('R2 delegation recovery: Part B sidecar retirement, R6/G1 AGY logical retirement, and Part A exit reaper', { timeout: 60_000 }, () => {
  let fixture: Awaited<ReturnType<typeof gitFixture>>;
  let managers: DelegationManager[];
  let handlers: MessageHandler[];
  let activeChildren: Array<() => Promise<void>>;

  const workspacesRoot = () => path.join(fixture.directory, '.remote-cli', 'delegation-workspaces');
  const workersRoot = () => path.join(fixture.directory, '.remote-cli', 'delegation-workers');
  const retiredPath = (taskId: string) => path.join(workspacesRoot(), 'retired-obligations', `${taskId}.json`);
  const artifactPath = (taskId: string) => path.join(workspacesRoot(), 'artifacts', `${taskId}.json`);
  const laneWorkspacePath = (laneId: string) => path.join(workspacesRoot(), 'lanes', `${laneId}.json`);
  const laneRecordPath = (laneId: string) => path.join(workersRoot(), `${laneId}.json`);

  const createManager = (
    factory?: typeof import('../../src/executor').createExecutor,
    options: { cleanupMs?: number; reprobeDelaysMs?: readonly number[]; fastReprobeWaitMs?: number } = {},
  ) => {
    const guard = new DirectoryGuard([fixture.directory]);
    const defaultFactory: any = (_guard: DirectoryGuard, _config: any, cwd: string) => ({
      execute: vi.fn(async () => ({ success: true, output: 'Synthetic worker done' })),
      abort: vi.fn(async () => true),
      destroy: vi.fn(async () => undefined),
      waitForExit: vi.fn(async () => undefined),
      waitForManagedProcessGroupExit: vi.fn(async () => undefined),
      resetContext: vi.fn(),
      setWorkingDirectory: vi.fn(),
      getCurrentWorkingDirectory: () => cwd,
    });
    const manager = new DelegationManager(
      guard,
      factory ?? defaultFactory,
      new BackendRegistry(async () => 'fixture 1.0'),
      new DelegationStore(),
      undefined,
      options.cleanupMs ?? 5_000,
      new DelegatedWorkerSessionStore(),
      new DelegatedWorkspaceManager(undefined, true),
      undefined,
      undefined,
      options.reprobeDelaysMs ?? [25, 25, 25, 25, 25],
      options.fastReprobeWaitMs,
    );
    managers.push(manager);
    return manager;
  };

  const makeParent = (threadId: string, cwd = fixture.root, workspaceGeneration = 0): DelegationParent => ({
    thread: {
      id: threadId,
      name: threadId,
      workingDirectory: cwd,
      delegationEnabled: true,
      delegationWorkspaceGeneration: workspaceGeneration,
      createdAt: 1,
      updatedAt: 1,
    } as any,
    messageId: `msg-${randomUUID().slice(0, 8)}`,
    backend: 'agy',
    config: { type: 'agy' } as any,
    cwd,
    onToolUse: vi.fn(),
    onToolResult: vi.fn(),
    onNotice: vi.fn(),
    onApproval: vi.fn(() => false),
    onApprovalResolved: vi.fn(),
  });

  /**
   * Seed a realistic pre-collect historical orphan lane + real Git worktree + optional
   * AGY native files without an artifact file, simulating a prior crashed or quarantined CLI.
   */
  async function seedOrphanLane(options: {
    threadId: string;
    backend?: 'agy' | 'codex' | 'claude';
    laneState?: 'preparing' | 'running' | 'dirty';
    editWorktree?: string;
    workspaceOverrides?: Partial<DelegatedWorkspace>;
    laneOverrides?: Partial<DelegatedWorkerLane>;
    createAgyNativeFiles?: boolean;
    createNativeSession?: boolean;
    removeArtifactsDir?: boolean;
  }) {
    const backend = options.backend ?? 'agy';
    const laneId = randomUUID();
    const taskId = randomUUID();
    const executorThreadId = workerLaneExecutorId(laneId);
    const seedWorkspaceManager = new DelegatedWorkspaceManager(undefined, true);
    const source = (await seedWorkspaceManager.discover(fixture.root))!;
    const input = await seedWorkspaceManager.baseline(source);
    const lane: DelegatedWorkerLane = {
      id: laneId,
      executorThreadId,
      threadId: options.threadId,
      backend,
      workingDirectory: fixture.root,
      workspaceGeneration: 0,
      state: options.laneState ?? 'running',
      createdAt: Date.now() - 10_000,
      updatedAt: Date.now() - 10_000,
      ...options.laneOverrides,
    };
    const workspace = await seedWorkspaceManager.prepare(lane, source, input, taskId);
    if (options.editWorktree !== undefined) {
      await fs.writeFile(path.join(workspace.cwd, 'source.txt'), options.editWorktree);
    }
    if (options.workspaceOverrides) {
      await fs.writeFile(laneWorkspacePath(laneId), JSON.stringify({ ...workspace, ...options.workspaceOverrides }));
    }
    await fs.mkdir(workersRoot(), { recursive: true, mode: 0o700 });
    let finalLane = lane;
    if (options.createAgyNativeFiles && backend === 'agy') {
      const pointerDir = path.join(fixture.directory, '.remote-cli', 'agy-sessions');
      const homeDir = path.join(fixture.directory, '.remote-cli', 'agy-homes', executorThreadId, '.gemini', 'antigravity-cli', 'conversations');
      await fs.mkdir(pointerDir, { recursive: true });
      await fs.mkdir(homeDir, { recursive: true });
      const sessionId = randomUUID();
      const pointerFile = path.join(pointerDir, `${executorThreadId}.json`);
      await fs.writeFile(pointerFile, JSON.stringify({ id: sessionId, transport: 'acp' }));
      await fs.writeFile(path.join(homeDir, `${sessionId}.db`), 'SQLite format 3\0orphan native history bytes');
      if (options.createNativeSession) {
        finalLane = {
          ...finalLane,
          initializedPrompt: { sessionId, workspaceKind: 'git' },
        };
      }
    }
    await fs.writeFile(laneRecordPath(laneId), JSON.stringify(finalLane));
    if (options.removeArtifactsDir) {
      await fs.rm(path.join(workspacesRoot(), 'artifacts'), { recursive: true, force: true });
    }
    return { laneId, taskId, executorThreadId, workspace, source, input };
  }

  beforeEach(async () => {
    fixture = await gitFixture();
    managers = [];
    handlers = [];
    activeChildren = [];
    vi.spyOn(os, 'homedir').mockReturnValue(fixture.directory);
    vi.stubEnv('HOME', fixture.directory);
    vi.stubEnv('USERPROFILE', fixture.directory);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(async () => {
    for (const stop of activeChildren.splice(0)) await stop();
    for (const handler of handlers.splice(0)) await handler.destroy().catch(() => undefined);
    for (const manager of managers.splice(0)) await manager.destroy().catch(() => undefined);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await fs.rm(fixture.directory, { recursive: true, force: true });
  });

  describe('Part B: durable sidecar metadata-only retirement', () => {
    it('B1: silently retires a restart orphan on a new AGY review in 1 main turn with zero Git calls and byte-identical worktree', async () => {
      const threads = await ThreadManager.initialize(fixture.directory);
      const thread = threads.getDefaultThread();
      await threads.updateThread(thread.id, { workingDirectory: fixture.root });

      const orphan = await seedOrphanLane({
        threadId: thread.id,
        backend: 'agy',
        laneState: 'running',
        editWorktree: 'dirty pre-collect orphan bytes\n',
      });
      const beforeWorktreeBytes = await fs.readFile(path.join(orphan.workspace.cwd, 'source.txt'));
      const beforeTaskRef = await GitCheckpoint.gitText(fixture.root, ['rev-parse', orphan.workspace.taskRef]);

      // Verify retirement itself spawns zero Git subprocesses.
      const runGitSpy = vi.spyOn(GitCheckpoint, 'runGit');
      const gitTextSpy = vi.spyOn(GitCheckpoint, 'gitText');
      const inspectManager = createManager();
      const context = await inspectManager.pendingArtifactContext(thread, fixture.root);
      expect(context).toBe('');
      expect(runGitSpy).not.toHaveBeenCalled();
      expect(gitTextSpy).not.toHaveBeenCalled();
      const marker = JSON.parse(await fs.readFile(retiredPath(orphan.taskId), 'utf8'));
      expect(marker).toMatchObject({
        version: 1,
        laneId: orphan.laneId,
        taskId: orphan.taskId,
        reason: 'no-artifact-record',
      });
      await expect(fs.stat(artifactPath(orphan.taskId))).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await fs.readFile(path.join(orphan.workspace.cwd, 'source.txt'))).toEqual(beforeWorktreeBytes);
      expect(await GitCheckpoint.gitText(fixture.root, ['rev-parse', orphan.workspace.taskRef])).toBe(beforeTaskRef);
      await inspectManager.destroy();
      runGitSpy.mockRestore();
      gitTextSpy.mockRestore();

      // Recreate MessageHandler + DelegationManager (second restart): idempotent, 1 main turn, no warnings.
      let connection: DelegationConnection | undefined;
      let callCounter = 0;
      const call = async (name: string, args: Record<string, unknown> = {}) => {
        const reply = await fetch(connection!.url, {
          method: 'POST',
          headers: { authorization: `Bearer ${connection!.token}` },
          body: JSON.stringify({ name, args, callId: `partb-${++callCounter}` }),
        });
        const data = await reply.json() as any;
        if (!reply.ok) throw new Error(data.error);
        return data;
      };
      const main: any = {
        execute: vi.fn(async () => {
          const started = await call('remote_cli_delegate', { backend: 'agy', objective: 'Read-only review' });
          await call('remote_cli_result', { taskId: started.taskId, waitSeconds: 25 });
          return { success: true, output: 'Clean single-turn review' };
        }),
        configureDelegation: vi.fn(async value => { connection = value; }),
        abort: vi.fn(async () => true),
        destroy: vi.fn(async () => undefined),
        resetContext: vi.fn(),
        setWorkingDirectory: vi.fn(),
        getCurrentWorkingDirectory: () => fixture.root,
      };
      const guard = new DirectoryGuard([fixture.directory]);
      const config: any = {
        get: vi.fn(key => key === 'executor' ? { type: 'codex' } : undefined),
        getAll: () => ({}),
        has: () => true,
        getConfigDir: () => fixture.directory,
      };
      const pool = new ThreadExecutorPool(threads, guard, { type: 'codex' }, () => main);
      const socket: any = { send: vi.fn(), trackTask: vi.fn(), hasPendingTaskResults: () => false, isConnected: () => true };
      const handler = new MessageHandler(socket, pool, threads, guard, config);
      handlers.push(handler);
      (handler as any).delegation = createManager();

      await handler.handleMessage({
        type: 'command',
        messageId: 'review-turn',
        content: 'Run AGY review',
        openId: 'fixture-owner',
        timestamp: Date.now(),
      });

      const frames = socket.send.mock.calls.map(([value]: any[]) => value).filter((value: any) => value.messageId === 'review-turn');
      const finalReply = frames.reverse().find((value: any) => value.type === 'response');
      expect(finalReply).toMatchObject({ success: true });
      expect(main.execute).toHaveBeenCalledOnce();
      expect(JSON.stringify(frames)).not.toContain(orphan.taskId);
      expect(await fs.readFile(path.join(orphan.workspace.cwd, 'source.txt'))).toEqual(beforeWorktreeBytes);
      expect(await GitCheckpoint.gitText(fixture.root, ['rev-parse', orphan.workspace.taskRef])).toBe(beforeTaskRef);
    });

    it('retires a persisted missing artifact through startup paging without opening the original conversation', async () => {
      const orphan = await seedOrphanLane({ threadId: 'startup-retirement', backend: 'agy' });
      const manager = createManager();
      const handler = Object.assign(Object.create(MessageHandler.prototype), { delegation: manager });
      await handler.reconcilePendingDelegatedWorkers();
      await manager.reconcileWorkspacePage();
      expect(JSON.parse(await fs.readFile(retiredPath(orphan.taskId), 'utf8'))).toMatchObject({
        laneId: orphan.laneId, taskId: orphan.taskId, reason: 'no-artifact-record' });
      expect((await fs.lstat(orphan.workspace.cwd)).isDirectory()).toBe(true);
    });

    it('B2: only strict ENOENT with existing artifacts directory retires; missing artifacts dir and EACCES/EIO keep obligation without throwing', async () => {
      const missingDirOrphan = await seedOrphanLane({
        threadId: 'thread-b2-missing',
        laneState: 'running',
        removeArtifactsDir: true,
      });
      const manager1 = createManager();
      const parent1 = makeParent('thread-b2-missing');
      const ctxMissing = await manager1.pendingArtifactContext(parent1.thread, fixture.root);
      expect(ctxMissing).toContain(missingDirOrphan.taskId);
      await expect(fs.stat(retiredPath(missingDirOrphan.taskId))).rejects.toMatchObject({ code: 'ENOENT' });
      await manager1.destroy();

      for (const errCode of ['EACCES', 'EIO'] as const) {
        const ioOrphan = await seedOrphanLane({
          threadId: `thread-b2-${errCode}`,
          laneState: 'running',
        });
        const manager = createManager();
        const origLstat = fs.lstat.bind(fs);
        const targetArtifact = artifactPath(ioOrphan.taskId);
        const lstatSpy = vi.spyOn(fs, 'lstat').mockImplementation(((p: any, ...rest: any[]) => {
          if (String(p) === targetArtifact) {
            return Promise.reject(Object.assign(new Error(`Simulated ${errCode}`), { code: errCode }));
          }
          return (origLstat as any)(p, ...rest);
        }) as typeof fs.lstat);
        try {
          const ctx = await manager.pendingArtifactContext(makeParent(`thread-b2-${errCode}`).thread, fixture.root);
          expect(ctx).toContain(ioOrphan.taskId);
          await expect(fs.stat(retiredPath(ioOrphan.taskId))).rejects.toMatchObject({ code: 'ENOENT' });
        } finally {
          lstatSpy.mockRestore();
          await manager.destroy();
        }
      }
    });

    it('B3: never retires valid artifacts, corrupt JSON, oversized artifacts, or stray .tmp siblings', async () => {
      // Corrupt artifact JSON
      const corrupt = await seedOrphanLane({ threadId: 'thread-b3-corrupt', laneState: 'running' });
      await fs.writeFile(artifactPath(corrupt.taskId), '{broken-json');

      // Oversized artifact (>128 KiB)
      const oversized = await seedOrphanLane({ threadId: 'thread-b3-oversized', laneState: 'running' });
      await fs.writeFile(artifactPath(oversized.taskId), 'x'.repeat(130 * 1024));

      // Stray .tmp sibling next to missing artifact
      const strayTmp = await seedOrphanLane({ threadId: 'thread-b3-tmp', laneState: 'running' });
      await fs.writeFile(`${artifactPath(strayTmp.taskId)}.${randomUUID()}.tmp`, '{"partial":true}');

      // Valid pending artifact
      const validPending = await seedOrphanLane({ threadId: 'thread-b3-pending', laneState: 'running' });
      await fs.writeFile(artifactPath(validPending.taskId), JSON.stringify({
        taskId: validPending.taskId,
        laneId: validPending.laneId,
        threadId: 'thread-b3-pending',
        workspaceGeneration: 0,
        source: validPending.source,
        input: validPending.input,
        output: validPending.input.commit,
        tree: validPending.input.tree,
        originalHead: validPending.input.head,
        successful: true,
        disposition: 'pending',
        createdAt: Date.now(),
      }));

      const manager = createManager();
      for (const [threadId, item] of [
        ['thread-b3-corrupt', corrupt],
        ['thread-b3-oversized', oversized],
        ['thread-b3-tmp', strayTmp],
        ['thread-b3-pending', validPending],
      ] as const) {
        const ctx = await manager.pendingArtifactContext(makeParent(threadId).thread, fixture.root);
        expect(ctx).toContain(item.taskId);
        await expect(fs.stat(retiredPath(item.taskId))).rejects.toMatchObject({ code: 'ENOENT' });
      }
    });

    it('B4: never retires lanes with pendingTaskId, blocked, cleanup hold, or failedCollection', async () => {
      const withPending = await seedOrphanLane({ threadId: 'thread-b4-1', laneState: 'running' });
      await fs.writeFile(laneWorkspacePath(withPending.laneId), JSON.stringify({ ...withPending.workspace, pendingTaskId: withPending.taskId }));

      const withBlocked = await seedOrphanLane({ threadId: 'thread-b4-2', laneState: 'running', workspaceOverrides: { blocked: true } });
      const withCleanup = await seedOrphanLane({
        threadId: 'thread-b4-3',
        laneState: 'running',
        workspaceOverrides: { cleanup: { reason: 'capture-failed', attempts: 1, retryable: false, updatedAt: Date.now() } },
      });
      const withFailedCollection = await seedOrphanLane({
        threadId: 'thread-b4-4',
        laneState: 'running',
        workspaceOverrides: { failedCollection: { taskId: randomUUID(), state: 'failed' } },
      });
      // Match failedCollection.taskId to workspace.taskId.
      await fs.writeFile(laneWorkspacePath(withFailedCollection.laneId), JSON.stringify({
        ...withFailedCollection.workspace,
        failedCollection: { taskId: withFailedCollection.taskId, state: 'failed' },
      }));

      const manager = createManager();
      for (const [threadId, item] of [
        ['thread-b4-1', withPending],
        ['thread-b4-2', withBlocked],
        ['thread-b4-3', withCleanup],
        ['thread-b4-4', withFailedCollection],
      ] as const) {
        const ctx = await manager.pendingArtifactContext(makeParent(threadId).thread, fixture.root);
        expect(ctx).toContain(item.taskId);
        await expect(fs.stat(retiredPath(item.taskId))).rejects.toMatchObject({ code: 'ENOENT' });
      }
    });

    it('B5 & B6: excludes liveTaskIds / active scopes and serializes with paused collect() under withLane', async () => {
      const collectEntered = createDeferred<void>();
      const releaseCollect = createDeferred<void>();
      const workerStarted = createDeferred<void>();
      const finishWorker = createDeferred<ExecuteResult>();

      const manager = createManager((_guard, _config, cwd) => ({
        execute: vi.fn(async () => {
          workerStarted.resolve();
          return finishWorker.promise;
        }),
        abort: vi.fn(async () => true),
        destroy: vi.fn(async () => undefined),
        waitForExit: vi.fn(async () => undefined),
        waitForManagedProcessGroupExit: vi.fn(async () => undefined),
        resetContext: vi.fn(),
        setWorkingDirectory: vi.fn(),
        getCurrentWorkingDirectory: () => cwd,
      }));

      const origCollect = manager.workspaceManager.collect.bind(manager.workspaceManager);
      vi.spyOn(manager.workspaceManager, 'collect').mockImplementation(async (workspace, successful, opts) => {
        // Hold the lane lock before artifact write to test B6 race serialization.
        return (manager.workspaceManager as any).withLane(workspace.laneId, async () => {
          collectEntered.resolve();
          await releaseCollect.promise;
          return (manager.workspaceManager as any).collectLocked(workspace, successful, opts ?? {});
        });
      });

      const parent = makeParent('thread-b5-b6');
      const scope = manager.begin(parent);
      const launchPromise = scope.invoke('remote_cli_delegate', { backend: 'agy', objective: 'Edit file' }, 'b5-launch') as Promise<{ taskId: string }>;
      await workerStarted.promise;
      const { taskId } = await launchPromise;

      // B5: While worker is active (and in liveTaskIds), retirement refuses.
      const activeCtx = await manager.pendingArtifactContext(parent.thread, fixture.root);
      expect(activeCtx).toContain(taskId);
      await expect(fs.stat(retiredPath(taskId))).rejects.toMatchObject({ code: 'ENOENT' });

      // B6: Worker finishes and enters collect() under withLane; kick off retirement concurrently.
      finishWorker.resolve({ success: true, output: 'done' });
      await collectEntered.promise;
      const [lane] = await manager.laneStore.lanesForThread('thread-b5-b6');
      const concurrentRetire = manager.workspaceManager.retireMissingArtifactObligation(lane.id, taskId, () => true);
      releaseCollect.resolve();
      const retireOutcome = await concurrentRetire;
      expect(retireOutcome).toBe('ineligible');
      await expect(fs.stat(artifactPath(taskId))).resolves.toBeDefined();
      await expect(fs.stat(retiredPath(taskId))).rejects.toMatchObject({ code: 'ENOENT' });
      await scope.close();
      expect(origCollect).toBeDefined();
    });

    it('B7, B8, B9 & B10: reacquired lane ignores old marker, write failures stay non-throwing, cap 2 stays global, and closeoutRemovedLane skips reclaim', async () => {
      // B7: Old marker bound to (laneId, taskId1) is ignored when workspace moves to taskId2.
      const laneA = await seedOrphanLane({ threadId: 'thread-b7', laneState: 'running' });
      const manager1 = createManager();
      expect(await manager1.pendingArtifactContext(makeParent('thread-b7').thread, fixture.root)).toBe('');
      expect(syncFs.existsSync(retiredPath(laneA.taskId))).toBe(true);
      const newTaskId = randomUUID();
      await fs.writeFile(laneWorkspacePath(laneA.laneId), JSON.stringify({
        ...laneA.workspace,
        taskId: newTaskId,
        taskRef: `refs/remote-cli/tasks/${newTaskId}`,
      }));
      // Verify old marker does NOT satisfy newTaskId.
      const closeoutSummary = await manager1.workspaceManager.getLaneCloseout(laneA.laneId);
      expect(closeoutSummary?.taskId).toBe(newTaskId);
      expect(closeoutSummary?.retired).toBeUndefined();
      await manager1.destroy();

      // B8: Marker write failure keeps obligation without throwing into the request.
      const failWriteOrphan = await seedOrphanLane({ threadId: 'thread-b8', laneState: 'running' });
      const manager2 = createManager();
      const retireSpy = vi.spyOn(manager2.workspaceManager, 'retireMissingArtifactObligation')
        .mockRejectedValueOnce(Object.assign(new Error('Synthetic ENOSPC'), { code: 'ENOSPC' }));
      const ctxB8 = await manager2.pendingArtifactContext(makeParent('thread-b8').thread, fixture.root);
      expect(retireSpy).toHaveBeenCalledOnce();
      expect(ctxB8).toContain(failWriteOrphan.taskId);
      await manager2.destroy();

      // B10: read-only assertLaneArtifactsClosable accepts a Part B retired sidecar without calling reclaim,
      // while normal closeoutRemovedLane (allowRetiredObligation=false) still refuses it for non-AGY/normal removal.
      const b10Orphan = await seedOrphanLane({ threadId: 'thread-b10', laneState: 'running' });
      const manager3 = createManager();
      await manager3.pendingArtifactContext(makeParent('thread-b10').thread, fixture.root);
      const reclaimSpy = vi.spyOn(manager3.workspaceManager, 'reclaim');
      const [b10Lane] = await manager3.laneStore.lanesForThread('thread-b10');
      await expect((manager3 as any).assertLaneArtifactsClosable(b10Lane, { allowRetiredObligation: true })).resolves.toHaveLength(1);
      expect(reclaimSpy).not.toHaveBeenCalled();
      await expect((manager3 as any).closeoutRemovedLane(b10Lane)).rejects.toThrow('artifact-recovery-required');
      expect(reclaimSpy).not.toHaveBeenCalled();
      await manager3.destroy();

      // B9: With a retired orphan present, a genuine ignored pending artifact still fails after exactly 2 rounds.
      const threads = await ThreadManager.initialize(fixture.directory);
      const thread = threads.getDefaultThread();
      await threads.updateThread(thread.id, { workingDirectory: fixture.root });
      const retiredOrphan = await seedOrphanLane({ threadId: thread.id, laneState: 'running' });
      vi.spyOn(closeout, 'waitForArtifactCloseout').mockResolvedValue(undefined);
      let connection: DelegationConnection | undefined;
      let counter = 0;
      const call = async (name: string, args: Record<string, unknown> = {}) => {
        const reply = await fetch(connection!.url, {
          method: 'POST',
          headers: { authorization: `Bearer ${connection!.token}` },
          body: JSON.stringify({ name, args, callId: `b9-${++counter}` }),
        });
        const data = await reply.json() as any;
        if (!reply.ok) throw new Error(data.error);
        return data;
      };
      let pendingTaskId = '';
      const main: any = {
        execute: vi.fn()
          .mockImplementationOnce(async () => {
            const started = await call('remote_cli_delegate', { backend: 'claude', objective: 'Make real change' });
            pendingTaskId = started.taskId;
            await call('remote_cli_result', { taskId: pendingTaskId, waitSeconds: 25 });
            return { success: true };
          })
          .mockResolvedValue({ success: true }),
        configureDelegation: vi.fn(async value => { connection = value; }),
        abort: vi.fn(async () => true),
        destroy: vi.fn(async () => undefined),
        resetContext: vi.fn(),
        setWorkingDirectory: vi.fn(),
        getCurrentWorkingDirectory: () => fixture.root,
      };
      const guard = new DirectoryGuard([fixture.directory]);
      const config: any = {
        get: vi.fn(key => key === 'executor' ? { type: 'codex' } : undefined),
        getAll: () => ({}),
        has: () => true,
        getConfigDir: () => fixture.directory,
      };
      const pool = new ThreadExecutorPool(threads, guard, { type: 'codex' }, () => main);
      const socket: any = { send: vi.fn(), trackTask: vi.fn(), hasPendingTaskResults: () => false, isConnected: () => true };
      const handler = new MessageHandler(socket, pool, threads, guard, config);
      handlers.push(handler);
      (handler as any).delegation = createManager((_g, _c, cwd) => ({
        execute: vi.fn(async () => {
          await fs.writeFile(path.join(cwd, 'source.txt'), 'real pending work\n');
          return { success: true, output: 'Edited' };
        }),
        abort: vi.fn(async () => true),
        destroy: vi.fn(async () => undefined),
        waitForExit: vi.fn(async () => undefined),
        waitForManagedProcessGroupExit: vi.fn(async () => undefined),
        resetContext: vi.fn(),
        setWorkingDirectory: vi.fn(),
        getCurrentWorkingDirectory: () => cwd,
      }));

      await handler.handleMessage({
        type: 'command',
        messageId: 'b9-cap',
        content: 'Do work',
        openId: 'fixture-owner',
        timestamp: Date.now(),
      });
      const reply = socket.send.mock.calls.map(([v]: any[]) => v).reverse()
        .find((v: any) => v.type === 'response' && v.messageId === 'b9-cap');
      expect(main.execute).toHaveBeenCalledTimes(1 + DELEGATION_LIMITS.closeoutRounds);
      expect(reply).toMatchObject({ success: false, error: expect.stringContaining('incomplete after 2 rounds') });
      expect(reply.error).toContain(pendingTaskId);
      expect(reply.error).not.toContain(retiredOrphan.taskId);
    });
  });

  describe('R6 & G1: AGY-only logical reset and parent thread delete', () => {
    it.each([
      ['single restart (running -> dirty)', 'running', false],
      ['double restart (persisted dirty at startup)', 'running', true],
      ['quarantine -> restart (already dirty on disk)', 'dirty', false],
    ] as const)('R6: AGY restart orphan (%s) succeeds on /delegation reset and /thread delete while keeping old files byte-identical and allocating a fresh lane', async (_label, initialState, doubleRestart) => {
      const threads = await ThreadManager.initialize(fixture.directory);
      const targetThread = await threads.createThread('agy-orphan', fixture.root, 'agy');
      const orphan = await seedOrphanLane({
        threadId: targetThread.id,
        backend: 'agy',
        laneState: initialState,
        editWorktree: 'preserved orphan worktree bytes\n',
        createAgyNativeFiles: true,
        createNativeSession: true,
      });

      const pointerFile = path.join(fixture.directory, '.remote-cli', 'agy-sessions', `${orphan.executorThreadId}.json`);
      const homeRoot = path.join(fixture.directory, '.remote-cli', 'agy-homes', orphan.executorThreadId);
      const beforePointer = await fs.readFile(pointerFile);
      const beforeWorktree = await fs.readFile(path.join(orphan.workspace.cwd, 'source.txt'));
      const convDir = path.join(homeRoot, '.gemini', 'antigravity-cli', 'conversations');
      const [dbName] = await fs.readdir(convDir);
      const beforeDb = await fs.readFile(path.join(convDir, dbName));

      if (doubleRestart) {
        const firstRestart = createManager();
        await firstRestart.laneStore.lanesForThread(targetThread.id);
        await firstRestart.destroy();
      }

      const cleanupSpy = vi.spyOn(LaneCleanup, 'cleanupDelegatedWorkerLane');
      const clearSpy = vi.spyOn(LaneCleanup, 'clearDelegatedWorkerContext');
      const manager = createManager();
      const reclaimSpy = vi.spyOn(manager.workspaceManager, 'reclaim');

      // /delegation reset retires logically without touching files, git, or native deletion queue.
      expect(await manager.resetWorkerLanes(targetThread.id, 'agy')).toBe(1);
      expect(cleanupSpy).not.toHaveBeenCalled();
      expect(clearSpy).not.toHaveBeenCalled();
      expect(reclaimSpy).not.toHaveBeenCalled();

      const [retired] = await manager.laneStore.lanesForThread(targetThread.id, 'agy');
      expect(retired).toMatchObject({
        id: orphan.laneId,
        state: 'dirty',
        contextRetired: true,
        contextResetPending: false,
        cleanupPending: false,
        lastClearedGeneration: 0,
        contextGeneration: 1,
        nativeHistoryExitUnconfirmed: true,
      });
      expect(retired.nativeDeleteRequested).toBeUndefined();
      expect(retired.shutdownConfirmedGeneration).toBeUndefined();

      // Old files remain byte-identical.
      expect(await fs.readFile(pointerFile)).toEqual(beforePointer);
      expect(await fs.readFile(path.join(convDir, dbName))).toEqual(beforeDb);
      expect(await fs.readFile(path.join(orphan.workspace.cwd, 'source.txt'))).toEqual(beforeWorktree);

      // New delegation allocates a fresh lane with fresh executorThreadId, home, and worktree.
      const launchedExecutorIds: string[] = [];
      const freshManager = createManager((_g, _c, cwd, executorId) => {
        launchedExecutorIds.push(executorId);
        return {
          execute: vi.fn(async () => ({ success: true, output: 'Fresh AGY worker' })),
          abort: vi.fn(async () => true),
          destroy: vi.fn(async () => undefined),
          waitForExit: vi.fn(async () => undefined),
          waitForManagedProcessGroupExit: vi.fn(async () => undefined),
          resetContext: vi.fn(),
          setWorkingDirectory: vi.fn(),
          getCurrentWorkingDirectory: () => cwd,
        };
      });
      await manager.destroy();
      const scope = freshManager.begin(makeParent(targetThread.id));
      const newTask = await scope.invoke('remote_cli_delegate', { backend: 'agy', objective: 'Fresh task' }, 'fresh-1') as { taskId: string };
      await scope.invoke('remote_cli_result', { taskId: newTask.taskId, waitSeconds: 25 }, 'fresh-2');
      await scope.close();
      expect(launchedExecutorIds).toHaveLength(1);
      expect(launchedExecutorIds[0]).not.toBe(orphan.executorThreadId);

      // /thread delete also succeeds silently without erasing the retired orphan's files.
      await freshManager.deleteWorkerLanes(targetThread.id);
      expect(await fs.readFile(pointerFile)).toEqual(beforePointer);
      expect(await fs.readFile(path.join(convDir, dbName))).toEqual(beforeDb);
      expect(await fs.readFile(path.join(orphan.workspace.cwd, 'source.txt'))).toEqual(beforeWorktree);
    });

    it('R6: direct parent /thread delete via MessageHandler retires an AGY restart orphan silently with no Feishu warning', async () => {
      const threads = await ThreadManager.initialize(fixture.directory);
      const targetThread = await threads.createThread('delete-me', fixture.root, 'agy');
      const orphan = await seedOrphanLane({
        threadId: targetThread.id,
        backend: 'agy',
        laneState: 'running',
        editWorktree: 'untouched delete bytes\n',
        createAgyNativeFiles: true,
      });
      const pointerFile = path.join(fixture.directory, '.remote-cli', 'agy-sessions', `${orphan.executorThreadId}.json`);
      const beforePointer = await fs.readFile(pointerFile);
      const beforeWorktree = await fs.readFile(path.join(orphan.workspace.cwd, 'source.txt'));

      const guard = new DirectoryGuard([fixture.directory]);
      const config: any = { get: vi.fn(key => key === 'executor' ? { type: 'agy' } : undefined), getAll: () => ({}), has: () => true, getConfigDir: () => fixture.directory };
      const pool = new ThreadExecutorPool(threads, guard, { type: 'agy' }, () => ({
        execute: vi.fn(async () => ({ success: true, output: 'ok' })),
        abort: vi.fn(async () => true),
        destroy: vi.fn(async () => undefined),
        resetContext: vi.fn(),
        setWorkingDirectory: vi.fn(),
        getCurrentWorkingDirectory: () => fixture.root,
      }));
      const socket: any = { send: vi.fn(), trackTask: vi.fn(), hasPendingTaskResults: () => false, isConnected: () => true };
      const handler = new MessageHandler(socket, pool, threads, guard, config);
      handlers.push(handler);
      (handler as any).delegation = createManager();

      await handler.handleMessage({
        type: 'command',
        messageId: 'del-agy-orphan',
        content: '/thread delete delete-me',
        openId: 'fixture-owner',
        timestamp: Date.now(),
      });
      const reply = socket.send.mock.calls.map(([v]: any[]) => v).reverse()
        .find((v: any) => v.type === 'response' && v.messageId === 'del-agy-orphan');
      expect(reply).toMatchObject({ success: true, output: '✅ Thread "delete-me" deleted.' });
      expect(threads.getThread(targetThread.id)).toBeUndefined();
      expect(await fs.readFile(pointerFile)).toEqual(beforePointer);
      expect(await fs.readFile(path.join(orphan.workspace.cwd, 'source.txt'))).toEqual(beforeWorktree);
    });

    it('R6: keeps non-AGY (codex/claude) reset and thread-delete gates strictly refused on the same restart-orphan shape', async () => {
      for (const backend of ['codex', 'claude'] as const) {
        const threadId = `non-agy-${backend}`;
        const orphan = await seedOrphanLane({ threadId, backend, laneState: 'running' });
        const manager = createManager();
        // Part B retires the missing-artifact obligation, but R6 MUST NOT unlock non-AGY reset/delete!
        expect(await manager.pendingArtifactContext(makeParent(threadId).thread, fixture.root)).toBe('');
        expect(syncFs.existsSync(retiredPath(orphan.taskId))).toBe(true);

        await expect(manager.resetWorkerLanes(threadId, backend)).rejects.toThrow('cleanup failed for 1 of 1');
        const [heldNonAgy] = await manager.laneStore.lanesForThread(threadId, backend);
        expect(heldNonAgy.cleanupError).toContain('artifact-recovery-required');
        await expect(manager.assertThreadDeletionAllowed(threadId)).rejects.toThrow('shutdown is unconfirmed');
        await expect(manager.deleteWorkerLanes(threadId)).rejects.toThrow('shutdown is unconfirmed');
        await manager.destroy();
      }
    });

    it('R6: still refuses in-process dirty AGY lanes, active scopes, and lanes with a real pending/recovery artifact', async () => {
      // 1. In-process markDirty (NOT loaded dirty at startup) is refused even with a Part B sidecar.
      const manager = createManager();
      const acquired = await manager.laneStore.acquire({
        threadId: 'in-proc-dirty',
        backend: 'agy',
        workingDirectory: fixture.root,
        workspaceGeneration: 0,
      });
      await manager.laneStore.markRunning(acquired.lane.id);
      const source = (await manager.workspaceManager.discover(fixture.root))!;
      const input = await manager.workspaceManager.baseline(source);
      const taskId = randomUUID();
      await manager.workspaceManager.prepare(acquired.lane, source, input, taskId);
      await manager.laneStore.markDirty(acquired.lane.id, 'In-process unconfirmed exit');
      // Even if a Part B marker is written for that taskId, startupDirtyLanes does NOT contain acquired.lane.id!
      expect(await manager.pendingArtifactContext(makeParent('in-proc-dirty').thread, fixture.root)).toBe('');
      await expect(manager.resetWorkerLanes('in-proc-dirty', 'agy')).rejects.toThrow('cleanup failed for 1 of 1');
      const [heldInProc] = await manager.laneStore.lanesForThread('in-proc-dirty', 'agy');
      expect(heldInProc.cleanupError).toContain('artifact-recovery-required');
      await expect(manager.deleteWorkerLanes('in-proc-dirty')).rejects.toThrow('shutdown is unconfirmed');
      await manager.destroy();

      // 2. Lane with a real pending artifact is still refused (via pre-R2 closeout hold on reset and unconfirmed shutdown on delete).
      const realPending = await seedOrphanLane({ threadId: 'real-pending', backend: 'agy', laneState: 'running' });
      await fs.writeFile(artifactPath(realPending.taskId), JSON.stringify({
        taskId: realPending.taskId,
        laneId: realPending.laneId,
        threadId: 'real-pending',
        workspaceGeneration: 0,
        source: realPending.source,
        input: realPending.input,
        output: realPending.input.commit,
        tree: realPending.input.tree,
        originalHead: realPending.input.head,
        successful: true,
        disposition: 'pending',
        createdAt: Date.now(),
      }));
      const manager2 = createManager();
      await expect(manager2.resetWorkerLanes('real-pending', 'agy')).rejects.toThrow('cleanup failed for 1 of 1');
      const [heldLane] = await manager2.laneStore.lanesForThread('real-pending', 'agy');
      expect(heldLane.cleanupError).toContain('artifact-recovery-required');
      expect(syncFs.existsSync(artifactPath(realPending.taskId))).toBe(true);
      await expect(manager2.deleteWorkerLanes('real-pending')).rejects.toThrow('shutdown is unconfirmed');
      await manager2.destroy();
    });

    it('F1: preserves pre-R2 resetWorkerLanes behavior for non-AGY cleanupPending and dirty lanes without Part B sidecars, while blocking Part B-retired non-AGY orphans', async () => {
      // 1. Non-AGY (codex) cleanupPending=true without shutdownConfirmedGeneration (e.g. after /cd or failed cleanup) and no Part B sidecar.
      const cleanupThread = 'f1-codex-cleanup-pending';
      const setupManager = createManager();
      const acquired = await setupManager.laneStore.acquire({
        threadId: cleanupThread,
        backend: 'codex',
        workingDirectory: fixture.root,
        workspaceGeneration: 0,
      });
      await setupManager.laneStore.markReady(acquired.lane.id);
      await setupManager.laneStore.invalidateGeneration(cleanupThread, 1);
      const pointer = path.join(fixture.directory, '.remote-cli', 'codex-sessions', `${acquired.lane.executorThreadId}.json`);
      await fs.mkdir(path.dirname(pointer), { recursive: true });
      await fs.writeFile(pointer, '{"id":"codex-old"}');
      await setupManager.destroy();

      const manager1 = createManager();
      const [beforeCleanupReset] = await manager1.laneStore.lanesForThread(cleanupThread, 'codex');
      expect(beforeCleanupReset).toMatchObject({ state: 'dirty', cleanupPending: true });
      expect(beforeCleanupReset.shutdownConfirmedGeneration).toBeUndefined();
      expect(await manager1.resetWorkerLanes(cleanupThread, 'codex')).toBe(1);
      expect(syncFs.existsSync(pointer)).toBe(false);
      expect(await manager1.laneStore.lanesForThread(cleanupThread, 'codex')).toEqual([]);
      await manager1.destroy();

      // 2. Non-AGY (claude) dirty shared-directory lane with no workspace record / no Part B sidecar resets as in pre-R2.
      const dirtyThread = 'f1-claude-dirty-no-workspace';
      const setup2 = createManager();
      const claudeLane = await setup2.laneStore.acquire({
        threadId: dirtyThread,
        backend: 'claude',
        workingDirectory: fixture.root,
        workspaceGeneration: 0,
      });
      await setup2.laneStore.markDirty(claudeLane.lane.id, 'Pre-R2 non-git dirty lane');
      const claudePointer = path.join(fixture.directory, '.remote-cli', 'claude-sessions', `${claudeLane.lane.executorThreadId}.json`);
      await fs.mkdir(path.dirname(claudePointer), { recursive: true });
      await fs.writeFile(claudePointer, '{"id":"claude-old"}');
      await setup2.destroy();

      const manager2 = createManager();
      expect(await manager2.resetWorkerLanes(dirtyThread, 'claude')).toBe(1);
      expect(syncFs.existsSync(claudePointer)).toBe(false);
      expect(await manager2.laneStore.lanesForThread(dirtyThread, 'claude')).toEqual([]);
      await manager2.destroy();

      // 3. Non-AGY restart orphan WITH a missing-artifact workspace stays refused both before and after Part B runs.
      const orphanThread = 'f1-codex-orphan-refused';
      const codexOrphan = await seedOrphanLane({ threadId: orphanThread, backend: 'codex', laneState: 'running' });
      const codexPtr = path.join(fixture.directory, '.remote-cli', 'codex-sessions', `${codexOrphan.executorThreadId}.json`);
      await fs.mkdir(path.dirname(codexPtr), { recursive: true });
      await fs.writeFile(codexPtr, '{"id":"codex-orphan"}');

      const manager3 = createManager();
      // Before pendingArtifactContext writes a Part B sidecar: refused by closeoutRemovedLane (pre-R2 shape).
      await expect(manager3.resetWorkerLanes(orphanThread, 'codex')).rejects.toThrow('cleanup failed for 1 of 1');
      expect(syncFs.existsSync(codexPtr)).toBe(true);
      expect(syncFs.existsSync(retiredPath(codexOrphan.taskId))).toBe(false);
      // After pendingArtifactContext writes a Part B sidecar: still refused by closeoutRemovedLane (pre-R2 shape, no preflight).
      expect(await manager3.pendingArtifactContext(makeParent(orphanThread).thread, fixture.root)).toBe('');
      expect(syncFs.existsSync(retiredPath(codexOrphan.taskId))).toBe(true);
      await expect(manager3.resetWorkerLanes(orphanThread, 'codex')).rejects.toThrow('cleanup failed for 1 of 1');
      expect(syncFs.existsSync(codexPtr)).toBe(true);
      await manager3.destroy();
    });

    it('C2: preserves pre-R2 partial-success resetWorkerLanes when a thread mixes healthy lanes with a Part B-retired non-AGY orphan', async () => {
      // 1. Mixed non-AGY thread: healthy ready claude lane + dirty codex orphan with Part B sidecar.
      const mixedThread = 'c2-mixed-non-agy';
      const codexOrphan = await seedOrphanLane({ threadId: mixedThread, backend: 'codex', laneState: 'running' });
      const codexPtr = path.join(fixture.directory, '.remote-cli', 'codex-sessions', `${codexOrphan.executorThreadId}.json`);
      await fs.mkdir(path.dirname(codexPtr), { recursive: true });
      await fs.writeFile(codexPtr, '{"id":"codex-orphan-keep"}');

      const manager1 = createManager();
      const readyClaude = await manager1.laneStore.acquire({
        threadId: mixedThread,
        backend: 'claude',
        workingDirectory: fixture.root,
        workspaceGeneration: 0,
      });
      await manager1.laneStore.markReady(readyClaude.lane.id);
      const claudePtr = path.join(fixture.directory, '.remote-cli', 'claude-sessions', `${readyClaude.lane.executorThreadId}.json`);
      await fs.mkdir(path.dirname(claudePtr), { recursive: true });
      await fs.writeFile(claudePtr, '{"id":"claude-ready-remove"}');

      expect(await manager1.pendingArtifactContext(makeParent(mixedThread).thread, fixture.root)).toBe('');
      expect(syncFs.existsSync(retiredPath(codexOrphan.taskId))).toBe(true);

      await expect(manager1.resetWorkerLanes(mixedThread)).rejects.toThrow('cleanup failed for 1 of 2 lane(s). 1 lane(s) were removed');
      // Healthy ready lane was removed; Part B-retired non-AGY orphan was refused and preserved.
      expect(syncFs.existsSync(claudePtr)).toBe(false);
      expect(await manager1.laneStore.lanesForThread(mixedThread, 'claude')).toEqual([]);
      expect(syncFs.existsSync(codexPtr)).toBe(true);
      const [remainingCodex] = await manager1.laneStore.lanesForThread(mixedThread, 'codex');
      expect(remainingCodex.id).toBe(codexOrphan.laneId);
      expect(remainingCodex.cleanupError).toContain('artifact-recovery-required');
      await manager1.destroy();

      // 2. Three-way mixed thread: eligible AGY restart orphan + healthy ready claude lane + Part B-retired codex orphan.
      const threeWayThread = 'c2-three-way-mixed';
      const agyOrphan = await seedOrphanLane({ threadId: threeWayThread, backend: 'agy', laneState: 'running', createAgyNativeFiles: true });
      const nonAgyOrphan = await seedOrphanLane({ threadId: threeWayThread, backend: 'codex', laneState: 'running' });
      const nonAgyPtr = path.join(fixture.directory, '.remote-cli', 'codex-sessions', `${nonAgyOrphan.executorThreadId}.json`);
      await fs.mkdir(path.dirname(nonAgyPtr), { recursive: true });
      await fs.writeFile(nonAgyPtr, '{"id":"codex-threeway-keep"}');
      const agyPtr = path.join(fixture.directory, '.remote-cli', 'agy-sessions', `${agyOrphan.executorThreadId}.json`);
      const beforeAgyPtr = await fs.readFile(agyPtr);

      const manager2 = createManager();
      const healthyClaude = await manager2.laneStore.acquire({
        threadId: threeWayThread,
        backend: 'claude',
        workingDirectory: fixture.root,
        workspaceGeneration: 0,
      });
      await manager2.laneStore.markReady(healthyClaude.lane.id);

      await expect(manager2.resetWorkerLanes(threeWayThread)).rejects.toThrow('cleanup failed for 1 of 2 lane(s). 1 lane(s) were removed');
      const [retiredAgy] = await manager2.laneStore.lanesForThread(threeWayThread, 'agy');
      expect(retiredAgy.contextRetired).toBe(true);
      expect(await fs.readFile(agyPtr)).toEqual(beforeAgyPtr);
      expect(await manager2.laneStore.lanesForThread(threeWayThread, 'claude')).toEqual([]);
      expect(syncFs.existsSync(nonAgyPtr)).toBe(true);
      const [heldCodex] = await manager2.laneStore.lanesForThread(threeWayThread, 'codex');
      expect(heldCodex.cleanupError).toContain('artifact-recovery-required');
      await manager2.destroy();
    });

    it('lazy retired-obligations initialization: stray non-directory at retired-obligations does not block delegation admission', async () => {
      const strayPath = path.join(workspacesRoot(), 'retired-obligations');
      await fs.mkdir(workspacesRoot(), { recursive: true });
      const strayBytes = Buffer.from('stray-non-directory-file\n');
      await fs.writeFile(strayPath, strayBytes);

      // Normal delegation prepare/collect/reclaim succeeds despite stray non-directory at retired-obligations.
      const manager = createManager((_g, _c, cwd) => ({
        execute: vi.fn(async () => {
          await fs.writeFile(path.join(cwd, 'source.txt'), 'stray-path-ok\n');
          return { success: true, output: 'ok' };
        }),
        abort: vi.fn(async () => true),
        destroy: vi.fn(async () => undefined),
        waitForExit: vi.fn(async () => undefined),
        waitForManagedProcessGroupExit: vi.fn(async () => undefined),
        resetContext: vi.fn(),
        setWorkingDirectory: vi.fn(),
        getCurrentWorkingDirectory: () => cwd,
      }));
      const parent = makeParent('stray-retired-dir-normal');
      const scope = manager.begin(parent);
      const task = await scope.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Normal work' }, 'stray-1') as { taskId: string };
      const res = await scope.invoke('remote_cli_result', { taskId: task.taskId, waitSeconds: 25 }, 'stray-2') as any;
      expect(res.state).toBe('succeeded');
      const inspected = await scope.invoke('remote_cli_integrate', { taskId: task.taskId, action: 'inspect' }, 'stray-3a') as any;
      await scope.invoke('remote_cli_integrate', { taskId: task.taskId, action: 'retain', expectedRevision: inspected.revision }, 'stray-3b');
      await scope.close();
      expect(await manager.resetWorkerLanes(parent.thread.id, 'codex')).toBe(1);

      // With an eligible missing-artifact orphan, pendingArtifactContext degrades non-fatally (keeps obligation, does not throw or overwrite stray file).
      const orphan = await seedOrphanLane({ threadId: 'stray-retired-dir-orphan', backend: 'agy', laneState: 'running' });
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const ctx = await manager.pendingArtifactContext(makeParent('stray-retired-dir-orphan').thread, fixture.root);
        expect(ctx).toContain(orphan.taskId);
        expect(await fs.readFile(strayPath)).toEqual(strayBytes);
      } finally {
        warnSpy.mockRestore();
      }
      await manager.destroy();
    });

    it('F6: detached scope without active tasks or workspace lease does not block pre-R2 non-AGY resetWorkerLanes, but still blocks R2 AGY logical retirement', async () => {
      // 1. Pre-R2 non-AGY lane reset succeeds even when a detached scope is tracked for the thread without a workspace lease.
      const nonAgyThread = 'f6-detached-non-agy';
      const manager1 = createManager();
      const codex = await manager1.laneStore.acquire({
        threadId: nonAgyThread,
        backend: 'codex',
        workingDirectory: fixture.root,
        workspaceGeneration: 0,
      });
      await manager1.laneStore.markReady(codex.lane.id);
      const syntheticScope = { close: vi.fn(async () => undefined) } as any;
      const pendingClose = createDeferred<void>();
      (manager1 as any).detachedScopes.set(syntheticScope, pendingClose.promise);
      (manager1 as any).detachedThreads.set(syntheticScope, nonAgyThread);

      expect(await manager1.resetWorkerLanes(nonAgyThread, 'codex')).toBe(1);
      expect(await manager1.laneStore.lanesForThread(nonAgyThread, 'codex')).toEqual([]);

      (manager1 as any).detachedScopes.delete(syntheticScope);
      (manager1 as any).detachedThreads.delete(syntheticScope);
      pendingClose.resolve();
      await manager1.destroy();

      // 2. R2 AGY restart orphan is still blocked from logical retirement while a detached scope exists for that thread.
      const agyThread = 'f6-detached-agy-orphan';
      const agyOrphan = await seedOrphanLane({ threadId: agyThread, backend: 'agy', laneState: 'running', createAgyNativeFiles: true });
      const manager2 = createManager();
      expect(await manager2.pendingArtifactContext(makeParent(agyThread).thread, fixture.root)).toBe('');
      expect(syncFs.existsSync(retiredPath(agyOrphan.taskId))).toBe(true);

      const agyDetachedScope = { close: vi.fn(async () => undefined) } as any;
      const agyClose = createDeferred<void>();
      (manager2 as any).detachedScopes.set(agyDetachedScope, agyClose.promise);
      (manager2 as any).detachedThreads.set(agyDetachedScope, agyThread);

      await expect(manager2.resetWorkerLanes(agyThread, 'agy')).rejects.toThrow('cleanup failed for 1 of 1');
      const [stillDirty] = await manager2.laneStore.lanesForThread(agyThread, 'agy');
      expect(stillDirty.contextRetired).toBeUndefined();
      expect(stillDirty.cleanupError).toContain('artifact-recovery-required');

      (manager2 as any).detachedScopes.delete(agyDetachedScope);
      (manager2 as any).detachedThreads.delete(agyDetachedScope);
      agyClose.resolve();
      await manager2.destroy();

      // Once a detached scope has cleared before resetWorkerLanes, AGY logical retirement succeeds cleanly.
      const agyClearThread = 'f6-detached-agy-cleared';
      await seedOrphanLane({ threadId: agyClearThread, backend: 'agy', laneState: 'running', createAgyNativeFiles: true });
      const manager3 = createManager();
      const clearedScope = { close: vi.fn(async () => undefined) } as any;
      (manager3 as any).detachedScopes.set(clearedScope, Promise.resolve());
      (manager3 as any).detachedThreads.set(clearedScope, agyClearThread);
      (manager3 as any).detachedScopes.delete(clearedScope);
      (manager3 as any).detachedThreads.delete(clearedScope);
      expect(await manager3.resetWorkerLanes(agyClearThread, 'agy')).toBe(1);
      await manager3.destroy();
    });

    it('F5: assertThreadDeletionAllowed preflight and R6 logical retirement never call reclaim() on older settled artifacts, while normal ready-lane reset still reclaims', async () => {
      for (const mode of ['g1-delete', 'r6-reset'] as const) {
        const threadId = `f5-${mode}`;
        const orphan = await seedOrphanLane({
          threadId,
          backend: 'agy',
          laneState: 'running',
          editWorktree: `f5-preserved-${mode}\n`,
          createAgyNativeFiles: true,
          ...(mode === 'g1-delete' ? {
            createNativeSession: true,
            laneOverrides: {
              state: 'dirty',
              cleanupPending: false,
              nativeDeleteRequested: true,
              nativeDeletion: { state: 'pending', reason: 'Parent reset requested permanent native session deletion' },
            },
          } : {}),
        });
        // Add an older settled (applied, exitConfirmed, recoverable) artifact on the same reused lane.
        const olderTaskId = randomUUID();
        await fs.writeFile(artifactPath(olderTaskId), JSON.stringify({
          taskId: olderTaskId,
          laneId: orphan.laneId,
          threadId,
          workspaceGeneration: 0,
          source: orphan.source,
          input: orphan.input,
          output: orphan.input.commit,
          tree: orphan.input.tree,
          originalHead: orphan.input.head,
          successful: true,
          disposition: 'applied',
          createdAt: Date.now() - 10_000,
          closeout: { taskId: olderTaskId, exitConfirmedAt: Date.now() - 9_000, recoverable: true },
        }));

        const pointerFile = path.join(fixture.directory, '.remote-cli', 'agy-sessions', `${orphan.executorThreadId}.json`);
        const beforePointer = await fs.readFile(pointerFile);
        const beforeWorktree = await fs.readFile(path.join(orphan.workspace.cwd, 'source.txt'));

        const manager = createManager();
        const reclaimSpy = vi.spyOn(manager.workspaceManager, 'reclaim');

        if (mode === 'g1-delete') {
          await expect(manager.assertThreadDeletionAllowed(threadId)).resolves.toEqual([]);
          expect(reclaimSpy).not.toHaveBeenCalled();
          expect(await manager.deleteWorkerLanes(threadId)).toBe(0);
          expect(reclaimSpy).not.toHaveBeenCalled();
        } else {
          await expect(manager.assertThreadDeletionAllowed(threadId)).resolves.toHaveLength(1);
          expect(reclaimSpy).not.toHaveBeenCalled();
          expect(await manager.resetWorkerLanes(threadId, 'agy')).toBe(1);
          expect(reclaimSpy).not.toHaveBeenCalled();
        }
        expect(await fs.readFile(pointerFile)).toEqual(beforePointer);
        expect(await fs.readFile(path.join(orphan.workspace.cwd, 'source.txt'))).toEqual(beforeWorktree);
        await manager.destroy();
      }

      // Legitimate ready-lane reset still reclaims its settled checkout via closeoutRemovedLane.
      const normalThread = 'f5-normal-ready-reclaim';
      const normalManager = createManager();
      const readyLane = await normalManager.laneStore.acquire({
        threadId: normalThread,
        backend: 'codex',
        workingDirectory: fixture.root,
        workspaceGeneration: 0,
      });
      const source = (await normalManager.workspaceManager.discover(fixture.root))!;
      const input = await normalManager.workspaceManager.baseline(source);
      const settledTaskId = randomUUID();
      await normalManager.workspaceManager.prepare(readyLane.lane, source, input, settledTaskId);
      await fs.writeFile(artifactPath(settledTaskId), JSON.stringify({
        taskId: settledTaskId,
        laneId: readyLane.lane.id,
        threadId: normalThread,
        workspaceGeneration: 0,
        source,
        input,
        output: input.commit,
        tree: input.tree,
        originalHead: input.head,
        successful: true,
        disposition: 'applied',
        createdAt: Date.now() - 5_000,
        closeout: { taskId: settledTaskId, exitConfirmedAt: Date.now() - 4_000, recoverable: true },
      }));
      await normalManager.laneStore.markReady(readyLane.lane.id);
      const normalReclaimSpy = vi.spyOn(normalManager.workspaceManager, 'reclaim').mockResolvedValueOnce(true);
      expect(await normalManager.resetWorkerLanes(normalThread, 'codex')).toBe(1);
      expect(normalReclaimSpy).toHaveBeenCalledWith(settledTaskId);
      await normalManager.destroy();
    });

    it('R6: crash after persisting retirement intent stays retired and non-reusable after restart', async () => {
      const orphan = await seedOrphanLane({ threadId: 'crash-after-intent', backend: 'agy', laneState: 'running', createAgyNativeFiles: true });
      const manager1 = createManager();
      await manager1.pendingArtifactContext(makeParent('crash-after-intent').thread, fixture.root);
      const retired = await manager1.laneStore.retireRestartOrphanAgyLane(orphan.laneId, 0);
      expect(retired).toMatchObject({ contextRetired: true, contextGeneration: 1, lastClearedGeneration: 0, nativeHistoryExitUnconfirmed: true });
      await manager1.destroy();

      // Restart store/manager: lane remains retired and acquire() allocates a fresh lane.
      const manager2 = createManager();
      const [reloaded] = await manager2.laneStore.lanesForThread('crash-after-intent', 'agy');
      expect(reloaded).toMatchObject({ id: orphan.laneId, contextRetired: true, contextGeneration: 1, nativeHistoryExitUnconfirmed: true });
      const fresh = await manager2.laneStore.acquire({
        threadId: 'crash-after-intent',
        backend: 'agy',
        workingDirectory: fixture.root,
        workspaceGeneration: 0,
      });
      expect(fresh.reused).toBe(false);
      expect(fresh.lane.id).not.toBe(orphan.laneId);
      await expect(manager2.laneStore.markReady(orphan.laneId)).rejects.toThrow('retired');
    });

    it.each(['after-restart', 'before-restart'] as const)('G1: AGY orphan with /clear nativeDeleteRequested (%s) allows /thread delete while retaining record and exit-gated deletion queue', async timing => {
      const orphan = await seedOrphanLane({
        threadId: `g1-${timing}`,
        backend: 'agy',
        laneState: 'running',
        createAgyNativeFiles: true,
        createNativeSession: true,
        ...(timing === 'before-restart' ? {
          laneOverrides: {
            state: 'dirty',
            cleanupPending: false,
            nativeDeleteRequested: true,
            nativeDeletion: { state: 'pending', reason: 'Parent reset requested permanent native session deletion' },
          },
        } : {}),
      });
      const pointerFile = path.join(fixture.directory, '.remote-cli', 'agy-sessions', `${orphan.executorThreadId}.json`);
      const beforePointer = await fs.readFile(pointerFile);

      const manager = createManager();
      if (timing === 'after-restart') {
        await manager.requestNativeSessionDeletion(`g1-${timing}`, 0);
      }
      // /delegation reset skips nativeDeleteRequested lanes and leaves them untouched.
      expect(await manager.resetWorkerLanes(`g1-${timing}`, 'agy')).toBe(0);
      // /thread delete allows logical deletion while retaining lane record and pending native deletion intent.
      await expect(manager.assertThreadDeletionAllowed(`g1-${timing}`)).resolves.toEqual([]);
      expect(await manager.deleteWorkerLanes(`g1-${timing}`)).toBe(0);
      const [retained] = await manager.laneStore.lanesForThread(`g1-${timing}`, 'agy');
      expect(retained).toMatchObject({ id: orphan.laneId, state: 'dirty', nativeDeleteRequested: true });
      expect(retained.contextRetired).toBeUndefined();
      expect(await fs.readFile(pointerFile)).toEqual(beforePointer);

      // Native deletion queue remains strictly exit-gated (waiting-exit, no files erased).
      await manager.reconcileNativeSessionDeletions();
      const [afterReconcile] = await manager.laneStore.lanesForThread(`g1-${timing}`, 'agy');
      expect(['pending', 'waiting-exit', 'held']).toContain(afterReconcile.nativeDeletion?.state);
      expect(await fs.readFile(pointerFile)).toEqual(beforePointer);
      await manager.destroy();

      // Non-AGY (codex) with nativeDeleteRequested + initializedPrompt is STILL refused by /thread delete!
      await seedOrphanLane({
        threadId: `g1-codex-${timing}`,
        backend: 'codex',
        laneState: 'dirty',
        laneOverrides: {
          cleanupPending: false,
          nativeDeleteRequested: true,
          nativeDeletion: { state: 'pending', reason: 'Parent reset requested permanent native session deletion' },
          initializedPrompt: { sessionId: randomUUID(), workspaceKind: 'git' },
        },
      });
      const codexManager = createManager();
      await expect(codexManager.assertThreadDeletionAllowed(`g1-codex-${timing}`)).rejects.toThrow('shutdown is unconfirmed');
    });

    it('R6-7: live foreign writer in ownership journal blocks BOTH assertExecutionSafe and reset/delete; dead-owner orphan recovers ownership and permits AGY logical retirement', async () => {
      const threadId = 'journal-thread';
      const orphan = await seedOrphanLane({
        threadId,
        backend: 'agy',
        laneState: 'running',
        editWorktree: 'journal preserved worktree\n',
        createAgyNativeFiles: true,
      });
      const pointerFile = path.join(fixture.directory, '.remote-cli', 'agy-sessions', `${orphan.executorThreadId}.json`);
      const beforePointer = await fs.readFile(pointerFile);
      const beforeLaneBytes = await fs.readFile(laneRecordPath(orphan.laneId));

      const deadOwnerPid = await getDeadPid();
      const liveGroup = await spawnLiveGroup();
      activeChildren.push(liveGroup.stop);

      const token = randomUUID();
      const launchId = randomUUID();
      const ownershipFile = `${workersRoot()}.ownership`;
      const journalFile = `${ownershipFile}.children`;
      await fs.writeFile(ownershipFile, encodeOwner({
        version: 2,
        token,
        pid: deadOwnerPid,
        birth: '1',
        ...SYNTHETIC_HOST,
      }));
      await fs.writeFile(journalFile, [
        token,
        JSON.stringify({ id: launchId, event: 'reserve' }),
        JSON.stringify({
          id: launchId,
          event: 'spawn',
          pid: liveGroup.child.pid!,
          group: process.platform !== 'win32',
          birth: processBirth(liveGroup.child.pid!),
        }),
      ].join('\n') + '\n');

      const manager = createManager();
      // 1. Live foreign writer blocks BOTH execution AND reset/delete with zero lane mutation.
      await expect(manager.assertExecutionSafe(fixture.root, threadId)).rejects.toThrow('recorded native writer');
      await expect(manager.resetWorkerLanes(threadId, 'agy')).rejects.toThrow('Managed delegation storage could not be verified');
      await expect(manager.deleteWorkerLanes(threadId)).rejects.toThrow('Managed delegation storage could not be verified');
      expect(await fs.readFile(laneRecordPath(orphan.laneId))).toEqual(beforeLaneBytes);

      // 2. Kill the foreign writer group.
      await liveGroup.stop();
      if (process.platform === 'win32') {
        // On Windows, dead-group proof without reboot requires an explicit absent record.
        await fs.appendFile(journalFile, JSON.stringify({ id: launchId, event: 'absent' }) + '\n');
      }

      // Dead-owner + dead-journaled-group orphan does NOT block execution, recovers ownership, and retires AGY lane.
      await expect(manager.assertExecutionSafe(fixture.root, threadId)).resolves.toBeUndefined();
      expect(await manager.resetWorkerLanes(threadId, 'agy')).toBe(1);
      const [retired] = await manager.laneStore.lanesForThread(threadId, 'agy');
      expect(retired).toMatchObject({ id: orphan.laneId, contextRetired: true, contextGeneration: 1, nativeHistoryExitUnconfirmed: true });
      expect(await fs.readFile(pointerFile)).toEqual(beforePointer);
      expect(await fs.readFile(path.join(orphan.workspace.cwd, 'source.txt'), 'utf8')).toBe('journal preserved worktree\n');
    });
  });

  describe('Part A: bounded same-handle exit reaper and exact-once resource release', () => {
    it('A1 & A5: re-probes same owned executor handle without process.kill, resumes finalization once, releases slot/lease/detached maps, and pumps queued work', async () => {
      const started = performance.now();
      type Phase = 'reprobe-confirmed' | 'collect-start' | 'collect-complete' | 'collect-failed' | 'resources-released' | 'release-timeout';
      const phases: Phase[] = [];
      const mark = (phase: Phase) => {
        phases.push(phase);
        // Closed phase names and elapsed time only: no task identifiers, paths or native output.
        console.info('[Exit reaper fixture]', JSON.stringify({ phase, elapsedMs: Math.round(performance.now() - started) }));
      };
      let groupFailuresRemaining = 2;
      let groupCalls = 0;
      let killCallsDuringReprobe = -1;
      const killSpy = vi.spyOn(process, 'kill');
      const workers: Array<{ cwd: string }> = [];

      const manager = createManager((_g, _c, cwd) => {
        workers.push({ cwd });
        const index = workers.length;
        return {
          execute: vi.fn(async () => {
            await fs.writeFile(path.join(cwd, 'source.txt'), `worker-${index} edit\n`);
            return { success: true, output: `worker-${index}` };
          }),
          abort: vi.fn(async () => true),
          destroy: vi.fn(async () => undefined),
          waitForExit: vi.fn(async () => undefined),
          waitForManagedProcessGroupExit: vi.fn(async () => {
            if (index === 1) {
              groupCalls++;
              if (groupFailuresRemaining-- > 0) throw new Error('Transient group still exiting');
              killCallsDuringReprobe = killSpy.mock.calls.length;
              mark('reprobe-confirmed');
            }
          }),
          resetContext: vi.fn(),
          setWorkingDirectory: vi.fn(),
          getCurrentWorkingDirectory: () => cwd,
        };
      }, { reprobeDelaysMs: [20, 20, 20, 20, 20] });

      const collect = manager.workspaceManager.collect.bind(manager.workspaceManager);
      let collectionCalls = 0;
      const collectSpy = vi.spyOn(manager.workspaceManager, 'collect').mockImplementation(async (...args) => {
        const traced = ++collectionCalls === 1;
        if (traced) mark('collect-start');
        try {
          const result = await collect(...args); // Keep real Git capture and verification.
          if (traced) mark('collect-complete');
          return result;
        } catch (error) {
          if (traced) mark('collect-failed');
          throw error;
        }
      });
      const parent = makeParent('parta-retry');
      const scope = manager.begin(parent);
      const task = await scope.invoke('remote_cli_delegate', { backend: 'agy', objective: 'Transient slow exit' }, 'a1-launch') as { taskId: string };
      const result = await scope.invoke('remote_cli_result', { taskId: task.taskId, waitSeconds: 25 }, 'a1-res') as any;
      expect(result.state).toBe('interrupted');
      expect(result.error).not.toContain('CLI restarts');
      await scope.close();

      // Immediately after initial failure: quarantined, slot occupied, detached scope retained, task in liveTaskIds.
      expect((manager as any).running).toBe(1);
      expect((manager as any).detachedScopes.size).toBe(1);
      expect((manager as any).detachedThreads.size).toBe(1);
      expect((manager as any).liveTaskIds.has(task.taskId)).toBe(true);
      expect(manager.blocksWorkspace(fixture.root, 'other-thread')).toBe(true);

      // Register a waiting pump callback to verify Part A calls pumps once exit confirms and releases capacity.
      const pumpSpy = vi.fn();
      (manager as any).pumps.add(pumpSpy);

      // Clear any process.kill(-gitPid, 0) calls from earlier git spawns before observing re-probe calls.
      killSpy.mockClear();

      // This includes real Git capture/verification and durable release after the 20ms re-probes.
      // Use the complex-fixture 30s aggregate budget without changing any runtime deadline.
      try {
        await vi.waitFor(() => {
          expect((manager as any).running).toBe(0);
          expect((manager as any).workspaces.size).toBe(0);
          expect((manager as any).detachedScopes.size).toBe(0);
          expect((manager as any).detachedThreads.size).toBe(0);
          expect((manager as any).liveTaskIds.has(task.taskId)).toBe(false);
        }, { timeout: 30_000 });
        mark('resources-released');
      } catch (error) {
        mark('release-timeout');
        throw error;
      }
      expect(phases).toEqual(['reprobe-confirmed', 'collect-start', 'collect-complete', 'resources-released']);

      (manager as any).pumps.delete(pumpSpy);
      expect(pumpSpy).toHaveBeenCalled();
      expect(groupCalls).toBe(3); // 1 initial failure + 1st retry failure + 2nd retry success
      expect(collectSpy).toHaveBeenCalledOnce();
      expect(collectSpy.mock.calls[0][1]).toBe(false);
      expect(collectSpy.mock.calls[0][2]).toMatchObject({ exitConfirmed: true });
      expect(killCallsDuringReprobe).toBe(0);

      // F4: recovered task record preserves 'interrupted' outcome (never fabricates 'succeeded')
      // while clearing the obsolete "remains blocked" wording.
      const recoveredRecord = JSON.parse(await fs.readFile(path.join(fixture.directory, '.remote-cli', 'delegation', `${task.taskId}.json`), 'utf8'));
      expect(recoveredRecord.state).toBe('interrupted');
      expect(recoveredRecord.error).not.toContain('remains blocked');
      expect(recoveredRecord.error).toContain('later confirmed');

      // Execution and follow-up delegation work immediately on the same workspace.
      await expect(manager.assertExecutionSafe(fixture.root, 'parta-retry')).resolves.toBeUndefined();
      const nextScope = manager.begin(makeParent('parta-retry'));
      const second = await nextScope.invoke('remote_cli_delegate', { backend: 'agy', objective: 'Follow-up after recovery' }, 'a1-next') as { taskId: string };
      await expect(nextScope.invoke('remote_cli_result', { taskId: second.taskId, waitSeconds: 25 }, 'a1-next-res'))
        .resolves.toMatchObject({ state: 'succeeded' });
      await nextScope.close();
      await expect(manager.destroy()).resolves.toBeUndefined();
    }, 90_000); // Two bounded 25s result waits, the 30s release wait, and real Git setup/teardown.

    it('A2: stops timers after bounded attempts when exit never confirms, keeps overlapping quarantine only, preserves files, and destroy() still rejects', async () => {
      let groupCalls = 0;
      let workerCwd = '';
      const otherDir = path.join(fixture.directory, 'unrelated-workspace');
      await fs.mkdir(otherDir, { recursive: true });

      const manager = createManager((_g, _c, cwd) => {
        if (!workerCwd) workerCwd = cwd;
        return {
          execute: vi.fn(async () => {
            if (cwd === workerCwd) await fs.writeFile(path.join(cwd, 'source.txt'), 'unconfirmed preserved bytes\n');
            return { success: true, output: 'ok' };
          }),
          abort: vi.fn(async () => true),
          destroy: vi.fn(async () => undefined),
          waitForExit: vi.fn(async () => undefined),
          waitForManagedProcessGroupExit: vi.fn(async () => {
            if (cwd === workerCwd) {
              groupCalls++;
              throw new Error('Persistent D-state hang');
            }
          }),
          resetContext: vi.fn(),
          setWorkingDirectory: vi.fn(),
          getCurrentWorkingDirectory: () => cwd,
        };
      }, { reprobeDelaysMs: [10, 10, 10] });

      const scope = manager.begin(makeParent('parta-hang'));
      const task = await scope.invoke('remote_cli_delegate', { backend: 'agy', objective: 'Hang' }, 'a2-1') as { taskId: string };
      await scope.invoke('remote_cli_result', { taskId: task.taskId, waitSeconds: 25 }, 'a2-2');
      await scope.close();

      await vi.waitFor(() => expect(groupCalls).toBe(4), { timeout: 3_000 }); // 1 initial + 3 bounded retries
      await new Promise(resolve => setTimeout(resolve, 60));
      expect(groupCalls).toBe(4); // Timers stopped!

      // Overlapping workspace stays blocked; unrelated workspace still works!
      await expect(manager.assertExecutionSafe(fixture.root, 'other')).rejects.toThrow('may still write files');
      await expect(manager.assertExecutionSafe(otherDir, 'unrelated')).resolves.toBeUndefined();
      const unrelatedScope = manager.begin(makeParent('unrelated', otherDir));
      const otherTask = await unrelatedScope.invoke('remote_cli_delegate', { backend: 'agy', objective: 'Unrelated work' }, 'a2-other') as { taskId: string };
      await expect(unrelatedScope.invoke('remote_cli_result', { taskId: otherTask.taskId, waitSeconds: 25 }, 'a2-other-res'))
        .resolves.toMatchObject({ state: 'succeeded' });
      await unrelatedScope.close();

      // Physical files remain on disk and destroy() still rejects.
      expect(await fs.readFile(path.join(workerCwd, 'source.txt'), 'utf8')).toBe('unconfirmed preserved bytes\n');
      await expect(manager.destroy()).rejects.toThrow('storage ownership was retained');
      managers = managers.filter(item => item !== manager);
    });

    it('A3: /abort and assertExecutionSafe trigger immediate on-demand re-probes and coalesce exact-once release', async () => {
      let allowExit = false;
      const manager = createManager((_g, _c, cwd) => ({
        execute: vi.fn(async () => ({ success: true, output: 'done' })),
        abort: vi.fn(async () => true),
        destroy: vi.fn(async () => undefined),
        waitForExit: vi.fn(async () => undefined),
        waitForManagedProcessGroupExit: vi.fn(async () => {
          if (!allowExit) throw new Error('Still exiting');
        }),
        resetContext: vi.fn(),
        setWorkingDirectory: vi.fn(),
        getCurrentWorkingDirectory: () => cwd,
      }), { reprobeDelaysMs: [60_000] }); // Long timer so only on-demand triggers fire!

      const scope = manager.begin(makeParent('parta-ondemand'));
      const task = await scope.invoke('remote_cli_delegate', { backend: 'agy', objective: 'Work' }, 'a3-1') as { taskId: string };
      await scope.invoke('remote_cli_result', { taskId: task.taskId, waitSeconds: 25 }, 'a3-2');
      await scope.close();
      expect((manager as any).running).toBe(1);

      // While exit is still unconfirmed, assertExecutionSafe rejects promptly without canceling the scheduled backoff timer.
      await expect(manager.assertExecutionSafe(fixture.root, 'parta-ondemand')).rejects.toThrow('may still write files');
      expect((manager as any).quarantinedReprobes.get(task.taskId)?.timer).toBeDefined();

      allowExit = true;
      // Trigger both /abort (cancelThread) and assertExecutionSafe concurrently: must coalesce and release exactly once!
      await Promise.all([
        manager.cancelThread('parta-ondemand'),
        manager.assertExecutionSafe(fixture.root, 'parta-ondemand'),
      ]);
      expect((manager as any).running).toBe(0);
      expect((manager as any).workspaces.size).toBe(0);
      expect((manager as any).detachedScopes.size).toBe(0);
      await expect(manager.destroy()).resolves.toBeUndefined();
    });

    it('A4: collect() failure after confirmed exit keeps existing catch behavior (preserveLane + markDirty) while releasing slot and lease', async () => {
      let allowExit = false;
      const manager = createManager((_g, _c, cwd) => ({
        execute: vi.fn(async () => ({ success: true, output: 'done' })),
        abort: vi.fn(async () => true),
        destroy: vi.fn(async () => undefined),
        waitForExit: vi.fn(async () => undefined),
        waitForManagedProcessGroupExit: vi.fn(async () => {
          if (!allowExit) throw new Error('Still exiting');
        }),
        resetContext: vi.fn(),
        setWorkingDirectory: vi.fn(),
        getCurrentWorkingDirectory: () => cwd,
      }), { reprobeDelaysMs: [60_000] });

      const preserveSpy = vi.spyOn(manager.workspaceManager, 'preserveLane');
      vi.spyOn(manager.workspaceManager, 'collect').mockRejectedValueOnce(new Error('Synthetic post-exit collect failure'));

      const scope = manager.begin(makeParent('parta-collect-fail'));
      const task = await scope.invoke('remote_cli_delegate', { backend: 'agy', objective: 'Work' }, 'a4-1') as { taskId: string };
      await scope.invoke('remote_cli_result', { taskId: task.taskId, waitSeconds: 25 }, 'a4-2');
      await scope.close();

      allowExit = true;
      await manager.assertExecutionSafe(fixture.root, 'parta-collect-fail');
      expect(preserveSpy).toHaveBeenCalledOnce();
      expect((manager as any).running).toBe(0);
      expect((manager as any).workspaces.size).toBe(0);
      expect((manager as any).liveTaskIds.has(task.taskId)).toBe(false);
      const [lane] = await manager.laneStore.lanesForThread('parta-collect-fail', 'agy');
      expect(lane.state).toBe('dirty');
      expect(lane.shutdownConfirmedGeneration).toBe(0);
      const failedPostExit = JSON.parse(await fs.readFile(path.join(fixture.directory, '.remote-cli', 'delegation', `${task.taskId}.json`), 'utf8'));
      expect(failedPostExit.state).toBe('interrupted');
      expect(failedPostExit.error).toContain('Synthetic post-exit collect failure');
      expect(failedPostExit.error).not.toContain('remains blocked');
      await expect(manager.destroy()).resolves.toBeUndefined();
    });

    it('F2: assertExecutionSafe waits bounded real event-loop time for delayed async exit and bounds/coalesces genuinely hung exits', async () => {
      // 1. Real async delayed exit (~120ms, far beyond microtasks): first assertExecutionSafe confirms and unblocks!
      let allowDelayedExit = false;
      const manager1 = createManager((_g, _c, cwd) => ({
        execute: vi.fn(async () => ({ success: true, output: 'done' })),
        abort: vi.fn(async () => true),
        destroy: vi.fn(async () => {
          if (allowDelayedExit) await new Promise(resolve => setTimeout(resolve, 60));
        }),
        waitForExit: vi.fn(async () => undefined),
        waitForManagedProcessGroupExit: vi.fn(async () => {
          if (!allowDelayedExit) throw new Error('Still exiting');
          await new Promise(resolve => setTimeout(resolve, 60));
        }),
        resetContext: vi.fn(),
        setWorkingDirectory: vi.fn(),
        getCurrentWorkingDirectory: () => cwd,
      }), { reprobeDelaysMs: [60_000], fastReprobeWaitMs: 1_500 });

      const scope1 = manager1.begin(makeParent('f2-delayed-exit'));
      const task1 = await scope1.invoke('remote_cli_delegate', { backend: 'agy', objective: 'Delayed exit' }, 'f2-1') as { taskId: string };
      await scope1.invoke('remote_cli_result', { taskId: task1.taskId, waitSeconds: 25 }, 'f2-2');
      await scope1.close();
      expect((manager1 as any).running).toBe(1);

      allowDelayedExit = true;
      await expect(manager1.assertExecutionSafe(fixture.root, 'f2-delayed-exit')).resolves.toBeUndefined();
      expect((manager1 as any).running).toBe(0);
      expect((manager1 as any).workspaces.size).toBe(0);
      expect((manager1 as any).detachedScopes.size).toBe(0);
      await expect(manager1.destroy()).resolves.toBeUndefined();

      // 2. Genuinely hung waitForExit(): rejects promptly at bounded fastReprobeWaitMs (not cleanupMs),
      // coalesces concurrent assertExecutionSafe probes, keeps backoff timer, and destroy() still rejects without hanging.
      let destroyCalls = 0;
      const manager2 = createManager((_g, _c, cwd) => ({
        execute: vi.fn(async () => ({ success: true, output: 'done' })),
        abort: vi.fn(async () => true),
        destroy: vi.fn(async () => { destroyCalls++; }),
        waitForExit: vi.fn(() => new Promise<void>(() => undefined)),
        waitForManagedProcessGroupExit: vi.fn(async () => undefined),
        resetContext: vi.fn(),
        setWorkingDirectory: vi.fn(),
        getCurrentWorkingDirectory: () => cwd,
      }), { cleanupMs: 400, reprobeDelaysMs: [60_000], fastReprobeWaitMs: 120 });

      const scope2 = manager2.begin(makeParent('f2-hung-exit'));
      const task2 = await scope2.invoke('remote_cli_delegate', { backend: 'agy', objective: 'Hung exit' }, 'f2-3') as { taskId: string };
      await scope2.invoke('remote_cli_result', { taskId: task2.taskId, waitSeconds: 25 }, 'f2-4');
      await scope2.close();
      const destroyCallsAfterQuarantine = destroyCalls;

      const startedAt = Date.now();
      const [firstAttempt, secondAttempt] = await Promise.allSettled([
        manager2.assertExecutionSafe(fixture.root, 'f2-hung-exit'),
        manager2.assertExecutionSafe(fixture.root, 'other-thread'),
      ]);
      const elapsedMs = Date.now() - startedAt;
      expect(firstAttempt.status).toBe('rejected');
      expect(secondAttempt.status).toBe('rejected');
      expect(String((firstAttempt as PromiseRejectedResult).reason)).toContain('may still write files');
      expect(elapsedMs).toBeGreaterThanOrEqual(80);
      expect(elapsedMs).toBeLessThan(3_000);
      // Concurrent calls coalesced onto a single probe attempt.
      expect(destroyCalls).toBe(destroyCallsAfterQuarantine + 1);
      // Backoff timer stayed armed.
      expect((manager2 as any).quarantinedReprobes.get(task2.taskId)?.timer).toBeDefined();
      await expect(manager2.destroy()).rejects.toThrow('storage ownership was retained');
      managers = managers.filter(item => item !== manager2);
    });

    it('A6: executor without waitForManagedProcessGroupExit stays quarantined with honest non-recovery message', async () => {
      const manager = createManager((_g, _c, cwd) => ({
        execute: vi.fn(async () => ({ success: true, output: 'done' })),
        abort: vi.fn(async () => true),
        destroy: vi.fn(async () => undefined),
        waitForExit: vi.fn(async () => undefined),
        // waitForManagedProcessGroupExit intentionally omitted
        resetContext: vi.fn(),
        setWorkingDirectory: vi.fn(),
        getCurrentWorkingDirectory: () => cwd,
      }), { reprobeDelaysMs: [10, 10] });

      const scope = manager.begin(makeParent('parta-no-group'));
      const task = await scope.invoke('remote_cli_delegate', { backend: 'agy', objective: 'No group proof' }, 'a6-1') as { taskId: string };
      const result = await scope.invoke('remote_cli_result', { taskId: task.taskId, waitSeconds: 25 }, 'a6-2') as any;
      expect(result.state).toBe('interrupted');
      expect(result.error).toContain('cannot verify managed process-group exit');
      expect(result.error).not.toContain('retried');
      expect(result.error).not.toContain('CLI restarts');
      expect((manager as any).quarantinedReprobes.size).toBe(0);
      await scope.close();
      await expect(manager.destroy()).rejects.toThrow('storage ownership was retained');
      managers = managers.filter(item => item !== manager);
    });

    it.each([false, true])('F7: setup quarantine before executor construction does not blame backend process-group capability (delayed metadata: %s)', async delayedMetadata => {
      const gate = createDeferred<void>();
      const managerSetup = createManager(undefined, { cleanupMs: 50, reprobeDelaysMs: [10] });
      const metadataGate = createDeferred<void>();
      const metadataStarted = createDeferred<void>();
      const metadataFinished = createDeferred<void>();
      let metadataPending = false;
      const originalWrite = managerSetup.store.write.bind(managerSetup.store);
      vi.spyOn(managerSetup.store, 'write').mockImplementation(async record => {
        if (record.finishedAt !== undefined) {
          metadataPending = true;
          metadataStarted.resolve();
          if (delayedMetadata) await metadataGate.promise;
        }
        await originalWrite(record);
      });
      const originalPrune = managerSetup.store.prune.bind(managerSetup.store);
      vi.spyOn(managerSetup.store, 'prune').mockImplementation(async () => {
        await originalPrune();
        metadataPending = false;
        metadataFinished.resolve();
      });
      const origMarkRunning = managerSetup.laneStore.markRunning.bind(managerSetup.laneStore);
      const markRunningSpy = vi.spyOn(managerSetup.laneStore, 'markRunning').mockImplementationOnce(async id => {
        const lane = await origMarkRunning(id);
        await gate.promise;
        return lane;
      });
      const nonGitDir = path.join(fixture.directory, 'non-git-f7');
      await fs.mkdir(nonGitDir, { recursive: true });
      const scopeSetup = managerSetup.begin(makeParent('f7-setup-hang', nonGitDir));
      vi.useFakeTimers();
      const starting = scopeSetup.invoke('remote_cli_delegate', { backend: 'agy', objective: 'Setup hang' }, 'f7-1') as Promise<{ taskId: string }>;
      try {
        await vi.waitFor(() => expect(markRunningSpy).toHaveBeenCalledOnce(), { timeout: 5_000 });
        await vi.advanceTimersByTimeAsync(DELEGATION_LIMITS.storageTimeoutMs + 1);
        const setupTask = await starting;
        const setupRes = await scopeSetup.invoke('remote_cli_result', { taskId: setupTask.taskId, waitSeconds: 0 }, 'f7-2') as any;
        expect(setupRes.state).toBe('interrupted');
        expect(setupRes.error).toContain('Worker setup or cleanup could not be confirmed');
        expect(setupRes.error).not.toContain('this backend cannot verify managed process-group exit');
        await metadataStarted.promise;
        if (delayedMetadata) {
          // Reproduce a terminal write that outlives the cleanup deadline.
          await vi.advanceTimersByTimeAsync(51);
          vi.useRealTimers();
          gate.resolve();
          await markRunningSpy.mock.results[0]?.value;
          await expect(managerSetup.destroy()).rejects.toThrow('storage ownership was retained');
          // The old teardown reached fixture removal with this write outstanding.
          expect(metadataPending).toBe(true);
        }
      } finally {
        vi.useRealTimers();
        gate.resolve();
        metadataGate.resolve();
        await markRunningSpy.mock.results[0]?.value;
        await starting.catch(() => undefined);
        // A deadline and retained ownership do not cancel the store operation.
        // Join both the terminal write and its subsequent prune before rm.
        await metadataFinished.promise;
      }
      expect(metadataPending).toBe(false);
      await expect(managerSetup.destroy()).rejects.toThrow('storage ownership was retained');
      managers = managers.filter(item => item !== managerSetup);
    });
  });
});
