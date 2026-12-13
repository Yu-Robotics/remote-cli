import { DelegatedWorkspaceManager } from '../../src/delegation/DelegatedWorkspaceManager';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { setTimeout as realDelay } from 'node:timers/promises';
import { BackendRegistry } from '../../src/delegation/BackendRegistry';
import { DELEGATION_LIMITS, DelegationManager, type DelegationParent, type DelegatedTaskResult } from '../../src/delegation/DelegationManager';
import { runGit } from '../../src/delegation/GitCheckpoint';
import type { ExecuteResult, IExecutor } from '../../src/executor/IExecutor';
import { DirectoryGuard } from '../../src/security/DirectoryGuard';
import { gitFixture } from './gitFixture';

vi.mock('../../src/delegation/OwnershipRuntime', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/delegation/OwnershipRuntime')>();
  const { syntheticOwnershipRuntime } = await import('./syntheticOwnershipRuntime');
  return syntheticOwnershipRuntime(actual);
});

// Git and filesystem phases still use wall-clock I/O while worker deadlines are virtual.
const PHASE_WAIT_OPTIONS = { timeout: 10_000 };

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

describe('managed Git phases and native worker deadlines', { timeout: 30_000 }, () => {
  let fixture: Awaited<ReturnType<typeof gitFixture>>;
  let manager: DelegationManager;
  let expectedShutdownFailure = false;
  let workerStarted: ReturnType<typeof deferred>;
  let parent: DelegationParent;
  let workers: { executor: IExecutor; cwd: string; finish: (result: ExecuteResult) => void }[];
  beforeEach(async () => {
    expectedShutdownFailure = false;
    fixture = await gitFixture();
    vi.spyOn(os, 'homedir').mockReturnValue(fixture.directory);
    vi.stubEnv('HOME', fixture.directory);
    vi.stubEnv('USERPROFILE', fixture.directory);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    workers = [];
    workerStarted = deferred();
    manager = new DelegationManager(new DirectoryGuard([fixture.directory]), (_guard, _config, cwd) => {
      let finish!: (result: ExecuteResult) => void;
      const completion = new Promise<ExecuteResult>(resolve => { finish = resolve; });
      const executor: IExecutor = {
        execute: vi.fn(() => { workerStarted.resolve(); return completion; }), abort: vi.fn(async () => true), destroy: vi.fn(async () => undefined),
        waitForExit: vi.fn(async () => undefined), waitForManagedProcessGroupExit: vi.fn(async () => undefined), resetContext: vi.fn(),
        getCurrentWorkingDirectory: () => cwd, setWorkingDirectory: vi.fn(),
      };
      workers.push({ executor, cwd, finish });
      return executor;
    }, new BackendRegistry(async () => 'fixture 1.0'), undefined, undefined, undefined, undefined,
      new DelegatedWorkspaceManager(undefined, true));
    parent = {
      thread: { id: 'fixture-owner', name: 'default', workingDirectory: fixture.root,
        sessionId: null, createdAt: 0, lastActiveAt: 0 },
      cwd: fixture.root, messageId: 'parent', backend: 'claude', config: { type: 'auto' },
      onToolUse: vi.fn(), onToolResult: vi.fn(), onNotice: vi.fn(), onProgress: vi.fn(() => true),
      onApproval: vi.fn(() => true), onApprovalResolved: vi.fn(),
    };
  });
  afterEach(async () => {
    vi.useRealTimers();
    if (expectedShutdownFailure) await expect(manager.destroy()).rejects.toThrow('storage ownership was retained');
    else await manager.destroy();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await fs.rm(fixture.directory, { recursive: true, force: true });
  });
  const start = (scope: ReturnType<DelegationManager['begin']>, id = 'task') =>
    scope.invoke('remote_cli_delegate', { backend: 'codex', objective: `Independent ${id}` }, id) as Promise<DelegatedTaskResult>;
  const result = (scope: ReturnType<DelegationManager['begin']>, taskId: string) =>
    scope.invoke('remote_cli_result', { taskId, waitSeconds: 25 }, `result-${taskId}`) as Promise<DelegatedTaskResult>;

  // Acceptance is not dispatch. Observe execution or actual terminal failure;
  // the suite's existing 30-second deadline bounds real Git preparation too.
  const waitForWorker = async (scope: ReturnType<DelegationManager['begin']>): Promise<void> => {
    await Promise.race([
      workerStarted.promise,
      scope.collectPendingResults().then(records => {
        throw new Error(`Task ended before worker dispatch: ${records.map(record => `${record.state}: ${record.error ?? 'no error'}`).join('; ')}`);
      }),
    ]);
  };

  it('bounds cancellation during hanging collection while retaining the detached scope and source lease', async () => {
    const scope = manager.begin(parent);
    const task = await start(scope);
    const gate = deferred();
    const collect = manager.workspaceManager.collect.bind(manager.workspaceManager);
    const held = vi.spyOn(manager.workspaceManager, 'collect').mockImplementation(async (...args) => {
      await gate.promise;
      return collect(...args);
    });
    workers[0].finish({ success: true });
    await vi.waitFor(() => expect(held).toHaveBeenCalledOnce(), PHASE_WAIT_OPTIONS);
    vi.mocked(parent.onProgress!).mockClear();
    const history = vi.spyOn(manager.workspaceManager, 'reconcileHistoricalDelivery');
    const cancelled = manager.cancelThread(parent.thread.id);
    expect(scope.isClosed()).toBe(true);
    await cancelled;
    expect((manager as any).detachedScopes.size).toBe(1);
    expect(manager.blocksWorkspace(fixture.root, parent.thread.id)).toBe(true);
    await expect(manager.resetWorkerLanes(parent.thread.id)).rejects.toThrow('running');
    await expect(manager.deleteWorkerLanes(parent.thread.id)).rejects.toThrow('running');
    const next = manager.begin({ ...parent, messageId: 'new-turn' });
    try {
      // The checkout remains reserved for collection, but the native writer has stopped.
      await expect(manager.assertExecutionSafe(fixture.root, parent.thread.id)).resolves.toBeUndefined();
      await expect(scope.invoke('remote_cli_integrate', { taskId: task.taskId, action: 'apply' }, 'late')).rejects.toThrow('ended');
    } finally {
      gate.resolve();
      await next.close();
      await scope.close();
    }
    expect(history).not.toHaveBeenCalled();
    expect(parent.onProgress).not.toHaveBeenCalled();
    expect(parent.onToolResult).not.toHaveBeenCalled();
    expect((manager as any).detachedScopes.size).toBe(0);
    expect(manager.blocksWorkspace(fixture.root, parent.thread.id)).toBe(false);
  });

  it.each(['baseline', 'prepare'] as const)('awaits slow %s without charging native startup or releasing its slot', async phase => {
    const gate = deferred();
    let entered = false;
    if (phase === 'prepare') {
      const baseline = manager.workspaceManager.baseline.bind(manager.workspaceManager);
      vi.spyOn(manager.workspaceManager, 'baseline').mockImplementation(async (...args) => {
        // Real Git setup can exceed waitFor's default one-second observation window.
        await realDelay(1_100);
        return baseline(...args);
      });
    }
    const original = manager.workspaceManager[phase].bind(manager.workspaceManager);
    vi.spyOn(manager.workspaceManager, phase).mockImplementation(async (...args: any[]) => {
      entered = true;
      await gate.promise;
      return (original as any)(...args);
    });
    const scope = manager.begin(parent);
    vi.useFakeTimers();
    const starting = start(scope);
    try {
      await vi.waitFor(() => expect(entered).toBe(true), PHASE_WAIT_OPTIONS);
      await vi.advanceTimersByTimeAsync(DELEGATION_LIMITS.storageTimeoutMs + 1);
      expect(workers).toHaveLength(0);
      expect((manager as any).running).toBe(1);
      expect(manager.hasActiveTasks(parent.thread.id)).toBe(true);
      expect(manager.blocksWorkspace(fixture.root, 'other')).toBe(true);
    } finally { vi.useRealTimers(); gate.resolve(); }
    const task = await starting;
    expect(task.state).toBe('running');
    workers[0].finish({ success: true });
    expect(await result(scope, task.taskId)).toMatchObject({ state: 'succeeded' });
    expect((manager as any).running).toBe(0);
    expect(manager.blocksWorkspace(fixture.root, 'other')).toBe(false);
  });

  it.each(['clean', 'reset', 'ignored file', 'hidden index', 'changed ref', 'startup entered', 'tracked edit', 'artifact temp'] as const)(
    'checks a reused checkout cancelled before dispatch, including the next turn (%s)', async variant => {
      const warm = manager.begin(parent);
      const first = await start(warm, 'warm');
      await waitForWorker(warm);
      workers[0].finish({ success: true });
      expect(await result(warm, first.taskId)).toMatchObject({ state: 'succeeded' });
      await warm.close();

      const gate = deferred();
      const entered = deferred();
      const prepare = manager.workspaceManager.prepare.bind(manager.workspaceManager);
      vi.spyOn(manager.workspaceManager, 'prepare').mockImplementationOnce(async (...args) => {
        const workspace = await prepare(...args);
        if (variant === 'ignored file') await fs.writeFile(path.join(workspace.directory, '.env'), 'keep');
        if (variant === 'hidden index') await runGit(workspace.directory, ['update-index', '--assume-unchanged', 'source.txt']);
        if (variant === 'changed ref') await runGit(workspace.directory, ['update-ref', '-d', workspace.taskRef]);
        if (variant === 'startup entered') await manager.laneStore.markRunning(workspace.laneId);
        if (variant === 'tracked edit') await fs.appendFile(path.join(workspace.directory, 'source.txt'), 'keep');
        if (variant === 'artifact temp') await fs.writeFile(path.join(fixture.directory, '.remote-cli',
          'delegation-workspaces', 'artifacts', workspace.taskId + '.json.partial.tmp'), 'keep');
        entered.resolve();
        await gate.promise;
        return workspace;
      });
      const scope = manager.begin({ ...parent, messageId: 'cancel' });
      const starting = start(scope, 'cancel');
      await entered.promise;
      const closing = scope.close(true);
      gate.resolve();
      await closing;
      const cancelled = await starting;
      expect(cancelled.state).toBe('cancelled');
      expect(workers).toHaveLength(1);
      const context = await manager.pendingArtifactContext(parent.thread, fixture.root);
      if (variant !== 'clean' && variant !== 'reset') {
        expect(context).toContain(cancelled.taskId);
        expect(context).toContain('manual-recovery');
        if (variant === 'ignored file') expect(await fs.readFile(path.join(workers[0].cwd, '.env'), 'utf8')).toBe('keep');
        return;
      }
      expect(context).toBe('');
      if (variant === 'reset') {
        expect(await manager.resetWorkerLanes(parent.thread.id)).toBe(1);
        return;
      }
      expect(await fs.readFile(path.join(workers[0].cwd, 'source.txt'), 'utf8')).toContain('first');
      workerStarted = deferred();
      const next = manager.begin({ ...parent, messageId: 'next' });
      const last = await start(next, 'next');
      await waitForWorker(next);
      expect(workers[1].cwd).toBe(workers[0].cwd);
      workers[1].finish({ success: true });
      expect(await result(next, last.taskId)).toMatchObject({ state: 'succeeded' });
      expect(await next.checkArtifactCloseout()).toEqual([]);
      await next.close();
    });

  it('waits for preparation to settle on scope cancellation and never constructs a late worker', async () => {
    const gate = deferred();
    const original = manager.workspaceManager.prepare.bind(manager.workspaceManager);
    const prepare = vi.spyOn(manager.workspaceManager, 'prepare').mockImplementation(async (...args) => {
      await gate.promise;
      return original(...args);
    });
    const scope = manager.begin(parent);
    vi.useFakeTimers();
    const starting = start(scope);
    let closed = false;
    let closing: Promise<void> | undefined;
    try {
      await vi.waitFor(() => expect(prepare).toHaveBeenCalledOnce(), PHASE_WAIT_OPTIONS);
      closing = scope.close().then(() => { closed = true; });
      await vi.advanceTimersByTimeAsync(DELEGATION_LIMITS.storageTimeoutMs + 1);
      expect(closed).toBe(false);
      expect((manager as any).running).toBe(1);
      expect(manager.blocksWorkspace(fixture.root, 'other')).toBe(true);
    } finally { vi.useRealTimers(); gate.resolve(); }
    await closing;
    expect(await starting).toMatchObject({ state: 'cancelled' });
    expect(workers).toHaveLength(0);
    expect((manager as any).running).toBe(0);
    expect(manager.blocksWorkspace(fixture.root, 'other')).toBe(false);
  });

  it.each(['baseline', 'prepare'] as const)('returns an accepted task before transport timeout during slow %s', async phase => {
    const gate = deferred();
    const phaseCompleted = deferred();
    const releaseCompletion = deferred();
    let entered = false;
    const original = manager.workspaceManager[phase].bind(manager.workspaceManager);
    vi.spyOn(manager.workspaceManager, phase).mockImplementation(async (...args: any[]) => {
      entered = true;
      await gate.promise;
      const prepared = await (original as any)(...args);
      phaseCompleted.resolve();
      await releaseCompletion.promise;
      return prepared;
    });
    const scope = manager.begin(parent);
    vi.useFakeTimers();
    const invokedAt = Date.now();
    let returnedAt: number | undefined;
    let response: DelegatedTaskResult | undefined;
    const starting = start(scope).then(value => { response = value; returnedAt = Date.now(); return value; });
    try {
      await vi.waitFor(() => expect(entered).toBe(true), PHASE_WAIT_OPTIONS);
      await vi.advanceTimersByTimeAsync(31_000);
      expect(returnedAt).toBeDefined();
      expect(returnedAt! - invokedAt).toBeLessThan(25_000);
      expect(response).toMatchObject({ state: 'queued', statusDetail: expect.stringContaining('remote_cli_result') });
      expect(await start(scope)).toEqual(response);
      expect(workers).toHaveLength(0);
      expect((manager as any).running).toBe(1);
      expect(manager.blocksWorkspace(fixture.root, 'other')).toBe(true);
      vi.useRealTimers();
      gate.resolve();
      const task = await starting;
      const dispatch = waitForWorker(scope);
      // Fail promptly if real preparation ends the task rather than reaching
      // this barrier. Neither barrier replaces any Git/filesystem operation.
      await Promise.race([phaseCompleted.promise, dispatch]);
      vi.useFakeTimers();
      try {
        // Preparation completion may still be pending beyond the old poll's
        // five-second window. No native worker deadline is running yet.
        await vi.advanceTimersByTimeAsync(5_001);
        expect(workers).toHaveLength(0);
        expect((manager as any).running).toBe(1);
        expect(manager.blocksWorkspace(fixture.root, 'other')).toBe(true);
      } finally { vi.useRealTimers(); releaseCompletion.resolve(); }
      await dispatch;
      expect(workers).toHaveLength(1);
      expect(workers[0].executor.execute).toHaveBeenCalledOnce();
      workers[0].finish({ success: true });
      expect(await result(scope, task.taskId)).toMatchObject({ state: 'succeeded' });
      expect((manager as any).running).toBe(0);
      expect(manager.blocksWorkspace(fixture.root, 'other')).toBe(false);
    } finally {
      vi.useRealTimers(); gate.resolve(); releaseCompletion.resolve();
      workers.forEach(worker => worker.finish({ success: false, error: 'Synthetic fixture teardown' }));
      await scope.close();
      await starting;
    }
  });

  it('reports preparation failure instead of waiting for a worker that cannot start', async () => {
    vi.spyOn(manager.workspaceManager, 'prepare').mockRejectedValueOnce(new Error('Synthetic preparation failure'));
    const scope = manager.begin(parent);
    try {
      const task = await start(scope);
      await expect(waitForWorker(scope)).rejects.toThrow('Task ended before worker dispatch: failed: Synthetic preparation failure');
      expect(await result(scope, task.taskId)).toMatchObject({ state: 'failed', error: expect.stringContaining('Synthetic preparation failure') });
      expect(workers).toHaveLength(0);
      expect((manager as any).running).toBe(0);
      expect(manager.blocksWorkspace(fixture.root, 'other')).toBe(false);
    } finally { await scope.close(); }
  });

  it.each(['prepare', 'collect'] as const)('acknowledges cancellation without waiting for slow %s or releasing ownership', async phase => {
    const gate = deferred();
    const entered = deferred();
    const original = manager.workspaceManager[phase].bind(manager.workspaceManager);
    vi.spyOn(manager.workspaceManager, phase).mockImplementation(async (...args: any[]) => {
      entered.resolve();
      await gate.promise;
      return (original as any)(...args);
    });
    const scope = manager.begin(parent);
    vi.useFakeTimers();
    const starting = start(scope);
    if (phase === 'collect') {
      // Let native dispatch settle without advancing its inactivity clock.
      await starting;
      expect(workers).toHaveLength(1);
      workers[0].finish({ success: true });
    }
    let cancelling: Promise<unknown> | undefined;
    try {
      await entered.promise;
      await vi.advanceTimersByTimeAsync(21_000);
      const task = await starting;
      let response: any;
      cancelling = scope.invoke('remote_cli_cancel', { taskId: task.taskId }, 'cancel')
        .then(value => { response = value; });
      await vi.advanceTimersByTimeAsync(21_000);
      expect(response).toMatchObject({ taskId: task.taskId, state: phase === 'prepare' ? 'queued' : 'running',
        statusDetail: expect.stringContaining('remote_cli_result') });
      expect((manager as any).running).toBe(1);
      expect(manager.blocksWorkspace(fixture.root, 'other')).toBe(true);
    } finally { vi.useRealTimers(); gate.resolve(); }
    await cancelling;
    const terminal = await result(scope, (await starting).taskId);
    expect(terminal.state).toBe(phase === 'prepare' ? 'cancelled' : 'succeeded');
    expect(terminal.statusDetail).toBeUndefined();
    expect(workers).toHaveLength(phase === 'prepare' ? 0 : 1);
    expect((manager as any).running).toBe(0);
    expect(manager.blocksWorkspace(fixture.root, 'other')).toBe(false);
  });

  // Queued admission, dispatch and collection accumulate real Git costs on Windows.
  it('keeps twelve preparation slots while repository metadata admission is queued', async () => {
    const gate = deferred();
    const source = (await manager.workspaceManager.discover(fixture.root))!;
    // Hold the actual repository guard, not a worker process or a Git command.
    const holding = (manager.workspaceManager as any).withRepository(source, () => gate.promise);
    const prepare = vi.spyOn(manager.workspaceManager, 'prepare');
    const scope = manager.begin(parent);
    vi.useFakeTimers();
    const starting = Array.from({ length: 12 }, (_, index) => start(scope, `queued-prepare-${index}`));
    try {
      await vi.waitFor(() => expect(prepare).toHaveBeenCalledTimes(12), PHASE_WAIT_OPTIONS);
      await expect(start(scope, 'thirteenth')).rejects.toThrow('limit');
      await vi.advanceTimersByTimeAsync(DELEGATION_LIMITS.storageTimeoutMs + 1);
      expect(workers).toHaveLength(0);
      expect((manager as any).running).toBe(12);
    } finally { vi.useRealTimers(); gate.resolve(); await holding; }
    const waitForRunning = async (initial: DelegatedTaskResult[], phase: string): Promise<DelegatedTaskResult[]> => {
      let snapshots = initial;
      const dispatchDeadline = Date.now() + 45_000;
      for (let poll = 0; poll < 45 && !snapshots.every(task => task.state === 'running'); poll++) {
        if (Date.now() >= dispatchDeadline) break;
        snapshots = await Promise.all(snapshots.map(task => scope.invoke('remote_cli_result',
          { taskId: task.taskId, waitSeconds: 0 }, `${phase}-${task.taskId}-${poll}`) as Promise<DelegatedTaskResult>));
        const terminal = snapshots.find(task => task.state !== 'queued' && task.state !== 'running');
        if (terminal) throw new Error(`Worker ended during ${phase}: ${JSON.stringify(terminal)}`);
        if (!snapshots.every(task => task.state === 'running')) await realDelay(1000);
      }
      expect(snapshots.every(task => task.state === 'running'), `${phase} snapshots: ${JSON.stringify(snapshots)}`).toBe(true);
      return snapshots;
    };
    const tasks = await waitForRunning(await Promise.all(starting), 'initial-dispatch');
    expect(tasks.every(task => task.state === 'running')).toBe(true);
    expect(new Set(workers.map(worker => worker.cwd)).size).toBe(12);
    // Preparation may reorder dispatch. Match the finished executor's checkout
    // to its task instead of assuming it belongs to the first admission.
    const prepared = await Promise.all(prepare.mock.results.map(call => call.value));
    const finishing = prepared.find(workspace => workspace?.cwd === workers[0].cwd);
    expect(finishing).toBeDefined();
    const collectionEntered = deferred();
    const collectionGate = deferred();
    const collect = manager.workspaceManager.collect.bind(manager.workspaceManager);
    vi.spyOn(manager.workspaceManager, 'collect').mockImplementation(async (...args) => {
      if (args[0].taskId === finishing!.taskId) {
        collectionEntered.resolve();
        await collectionGate.promise;
      }
      return collect(...args);
    });
    try {
      workers[0].finish({ success: true });
      await collectionEntered.promise;
      expect(workers).toHaveLength(12);
      expect((manager as any).running).toBe(12);
      expect(workers[0].executor.destroy).toHaveBeenCalled();

      // Native completion is not slot release: collection, reclamation and lane
      // metadata must settle before the occupied slot is released.
      const finished = result(scope, finishing!.taskId);
      collectionGate.resolve();
      expect(await finished).toMatchObject({ state: 'succeeded' });
      expect((manager as any).running).toBe(11);
      expect(workers).toHaveLength(12);
      workers.slice(1).forEach(worker => worker.finish({ success: true }));
      expect((await scope.collectPendingResults()).every(task => task.state === 'succeeded')).toBe(true);
    } finally { collectionGate.resolve(); }
    expect((manager as any).running).toBe(0);
  }, 120_000);

  it('reuses the AGY lane after parent abort and preserves the cancelled checkout separately', async () => {
    const first = manager.begin(parent);
    const startAgy = (scope: typeof first, objective: string) => scope.invoke(
      'remote_cli_delegate', { backend: 'agy', mode: 'inherit', objective }, 'start',
    ) as Promise<DelegatedTaskResult>;
    const previous = await startAgy(first, 'Original interrupted objective');
    await waitForWorker(first);
    const [lane] = await manager.laneStore.lanesForThread(parent.thread.id, 'agy');
    await fs.writeFile(path.join(workers[0].cwd, 'partial.txt'), 'interrupted edit');
    await manager.cancelThread(parent.thread.id);
    await first.close();
    expect(workers[0].executor.abort).toHaveBeenCalledWith('cancelled');
    expect(workers[0].executor.waitForManagedProcessGroupExit).toHaveBeenCalled();

    const next = manager.begin({ ...parent, messageId: 'follow-up' });
    const retained = await next.invoke('remote_cli_integrate', { taskId: previous.taskId, action: 'inspect' }, 'inspect');
    expect(retained).toMatchObject({ disposition: 'retained' });
    const followup = await startAgy(next, 'New follow-up objective');
    expect(workers).toHaveLength(2);
    const [active] = await manager.laneStore.lanesForThread(parent.thread.id, 'agy');
    expect(active).toMatchObject({ id: lane.id, executorThreadId: lane.executorThreadId });
    expect(workers[1].cwd).toBe(workers[0].cwd);
    await expect(fs.stat(path.join(workers[1].cwd, 'partial.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    const [prompt] = vi.mocked(workers[1].executor.execute).mock.calls[0];
    expect(prompt).toContain('New follow-up objective');
    expect(prompt).not.toContain('Original interrupted objective');
    workers[1].finish({ success: true });
    expect(await result(next, followup.taskId)).toMatchObject({ state: 'succeeded' });
    await next.close();
  });

  it('preserves an untouched warm lane after cancellation during slow baseline capture', async () => {
    const scope = manager.begin(parent);
    const first = await start(scope);
    workers[0].finish({ success: true });
    await result(scope, first.taskId);
    const lane = (await manager.laneStore.lanesForThread(parent.thread.id))[0];
    const gate = deferred();
    const original = manager.workspaceManager.baseline.bind(manager.workspaceManager);
    const baseline = vi.spyOn(manager.workspaceManager, 'baseline').mockImplementation(async (...args) => {
      await gate.promise;
      return original(...args);
    });
    vi.useFakeTimers();
    const starting = start(scope, 'cancelled-warm-lane');
    let closing: Promise<void> | undefined;
    try {
      await vi.waitFor(() => expect(baseline).toHaveBeenCalledOnce(), PHASE_WAIT_OPTIONS);
      closing = scope.close();
      await vi.advanceTimersByTimeAsync(DELEGATION_LIMITS.storageTimeoutMs + 1);
      expect((manager as any).running).toBe(1);
    } finally { vi.useRealTimers(); gate.resolve(); }
    await closing;
    expect(await starting).toMatchObject({ state: 'cancelled' });
    expect(workers).toHaveLength(1);
    expect(await manager.laneStore.lanesForThread(parent.thread.id)).toEqual([
      expect.objectContaining({ id: lane.id, state: 'ready', cleanupPending: false }),
    ]);
    expect((manager as any).running).toBe(0);
    expect(manager.blocksWorkspace(fixture.root, 'other')).toBe(false);
  });

  it('isolates persistence failure after known exit instead of quarantining the source', async () => {
    const scope = manager.begin(parent);
    const first = await start(scope);
    workers[0].finish({ success: true });
    await result(scope, first.taskId);
    const lane = (await manager.laneStore.lanesForThread(parent.thread.id))[0];
    vi.spyOn(manager.workspaceManager, 'baseline').mockRejectedValueOnce(new Error('Synthetic baseline failure'));
    vi.spyOn(manager.laneStore, 'markReady').mockRejectedValueOnce(new Error('Synthetic persistence failure'));
    const failed = await start(scope, 'failed-metadata');
    expect(await result(scope, failed.taskId)).toMatchObject({ state: 'failed',
      error: expect.stringContaining('Files were retained for manual recovery') });
    expect((await manager.laneStore.lanesForThread(parent.thread.id))[0]).toMatchObject({ id: lane.id, state: 'dirty' });
    expect((await manager.workspaceManager.unavailableLanes()).has(lane.id)).toBe(true);
    expect(workers).toHaveLength(1);
    expect((manager as any).running).toBe(0);
    expect(manager.blocksWorkspace(fixture.root, 'other')).toBe(false);
  });

  it.each(['success', 'failure'] as const)('awaits slow collection after confirmed exit and releases capacity on %s', async outcome => {
    const gate = deferred();
    const original = manager.workspaceManager.collect.bind(manager.workspaceManager);
    const collect = vi.spyOn(manager.workspaceManager, 'collect').mockImplementation(async (...args) => {
      await gate.promise;
      if (outcome === 'failure') throw new Error('Synthetic collection failure');
      return original(...args);
    });
    const scope = manager.begin(parent);
    const task = await start(scope);
    await fs.writeFile(path.join(workers[0].cwd, 'result.txt'), 'retained output\n');
    vi.useFakeTimers();
    workers[0].finish({ success: true });
    let settled = false;
    const finishing = result(scope, task.taskId).then(value => { settled = true; return value; });
    try {
      await vi.waitFor(() => expect(collect).toHaveBeenCalledOnce(), PHASE_WAIT_OPTIONS);
      expect(workers[0].executor.waitForExit).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(DELEGATION_LIMITS.storageTimeoutMs + 1);
      expect(settled).toBe(false);
      expect((manager as any).running).toBe(1);
      expect(manager.blocksWorkspace(fixture.root, 'other')).toBe(true);
    } finally { vi.useRealTimers(); gate.resolve(); }
    const terminal = await finishing;
    expect(terminal.state).toBe(outcome === 'success' ? 'succeeded' : 'failed');
    if (outcome === 'success') expect(terminal.artifact?.disposition).toBe('pending');
    else expect(terminal.error).toContain(process.platform === 'linux' ? 'Failed worker contents were discarded' : 'Cleanup remains held');
    if (outcome === 'failure' && process.platform === 'linux') await expect(fs.stat(workers[0].cwd)).rejects.toMatchObject({ code: 'ENOENT' });
    else expect(await fs.readFile(path.join(workers[0].cwd, 'result.txt'), 'utf8')).toBe('retained output\n');
    expect((manager as any).running).toBe(0);
    expect(manager.blocksWorkspace(fixture.root, 'other')).toBe(false);
    const lane = (await manager.laneStore.lanesForThread(parent.thread.id))[0];
    expect(lane.state).toBe(outcome === 'success' ? 'ready' : 'dirty');
    const next = await start(scope, 'following');
    expect(workers[1].cwd).not.toBe(workers[0].cwd);
    // Only the first collection is gated/failing.
    if (outcome === 'failure') collect.mockImplementation(original);
    workers[1].finish({ success: true });
    expect(await result(scope, next.taskId)).toMatchObject({ state: 'succeeded' });
  });

  it('blocks clearing after shutdown evidence cannot be persisted while releasing the stopped task slot', async () => {
    const scope = manager.begin(parent);
    const task = await start(scope);
    const collect = vi.spyOn(manager.workspaceManager, 'collect');
    vi.spyOn(manager.laneStore, 'markShutdownConfirmed').mockRejectedValueOnce(new Error('Synthetic exit evidence write failure'));
    workers[0].finish({ success: true });
    expect(await result(scope, task.taskId)).toMatchObject({ state: 'failed',
      error: expect.stringContaining('exit evidence write failure') });
    await scope.close();
    expect(collect).not.toHaveBeenCalled();
    expect(workers[0].executor.waitForManagedProcessGroupExit).toHaveBeenCalledOnce();
    const [lane] = await manager.laneStore.lanesForThread(parent.thread.id);
    expect(lane.state).toBe('dirty');
    expect(lane.shutdownConfirmedGeneration).toBeUndefined();
    await expect(manager.assertThreadContextResettable(parent.thread.id)).rejects.toThrow('unconfirmed');
    expect((await fs.stat(workers[0].cwd)).isDirectory()).toBe(true);
    expect((manager as any).running).toBe(0);
    expect(manager.blocksWorkspace(fixture.root, 'other')).toBe(false);
  });

  it('does not persist shutdown evidence for a quarantined setup that is still pending', async () => {
    expectedShutdownFailure = true;
    const gate = deferred();
    const original = manager.laneStore.markRunning.bind(manager.laneStore);
    const markRunning = vi.spyOn(manager.laneStore, 'markRunning').mockImplementation(async id => {
      const lane = await original(id);
      await gate.promise;
      return lane;
    });
    const scope = manager.begin(parent);
    vi.useFakeTimers();
    const starting = start(scope);
    try {
      await vi.waitFor(() => expect(markRunning).toHaveBeenCalledOnce(), PHASE_WAIT_OPTIONS);
      await vi.advanceTimersByTimeAsync(DELEGATION_LIMITS.storageTimeoutMs + 1);
      const task = await starting;
      expect(await result(scope, task.taskId)).toMatchObject({ state: 'interrupted' });
      expect(workers).toHaveLength(0);
      const [lane] = await manager.laneStore.lanesForThread(parent.thread.id);
      expect(lane.shutdownConfirmedGeneration).toBeUndefined();
      await expect(manager.laneStore.assertThreadContextResettable(parent.thread.id)).rejects.toThrow('unconfirmed');
    } finally {
      vi.useRealTimers();
      gate.resolve();
      await markRunning.mock.results[0]?.value;
      await starting;
    }
    expect(workers).toHaveLength(0);
  });

  it('rejects hidden worker edits and disposes only their unavailable failed checkout', async () => {
    const scope = manager.begin(parent);
    const task = await start(scope);
    const cwd = workers[0].cwd;
    await runGit(cwd, ['update-index', '--assume-unchanged', 'source.txt']);
    await fs.writeFile(path.join(cwd, 'source.txt'), 'hidden worker output\n');
    workers[0].finish({ success: true });
    expect(await result(scope, task.taskId)).toMatchObject({ state: 'failed',
      error: expect.stringContaining('assume-unchanged or skip-worktree') });
    expect(await manager.workspaceManager.describe(task.taskId)).toBeUndefined();
    if (process.platform === 'linux') await expect(fs.stat(cwd)).rejects.toMatchObject({ code: 'ENOENT' });
    else expect(await fs.readFile(path.join(cwd, 'source.txt'), 'utf8')).toBe('hidden worker output\n');
    expect(await fs.readFile(path.join(fixture.root, 'source.txt'), 'utf8')).toBe('first\nsecond\nthird\n');
    expect((await manager.laneStore.lanesForThread(parent.thread.id))[0]).toMatchObject({ state: 'dirty', cleanupPending: false });
    expect((manager as any).running).toBe(0);
    expect(manager.blocksWorkspace(fixture.root, 'other')).toBe(false);
  });

  it('still quarantines an unconfirmed native exit and never starts artifact collection', async () => {
    expectedShutdownFailure = true;
    const scope = manager.begin(parent);
    const task = await start(scope);
    const exit = vi.mocked(workers[0].executor.waitForExit!).mockImplementation(() => new Promise(() => undefined));
    const collect = vi.spyOn(manager.workspaceManager, 'collect');
    vi.useFakeTimers();
    try {
      workers[0].finish({ success: true });
      await vi.waitFor(() => expect(exit).toHaveBeenCalledOnce(), PHASE_WAIT_OPTIONS);
      await vi.advanceTimersByTimeAsync(DELEGATION_LIMITS.storageTimeoutMs + 1);
      expect(await result(scope, task.taskId)).toMatchObject({ state: 'interrupted' });
      expect(collect).not.toHaveBeenCalled();
      expect((await manager.laneStore.lanesForThread(parent.thread.id))[0].shutdownConfirmedGeneration).toBeUndefined();
      await expect(manager.laneStore.assertThreadContextResettable(parent.thread.id)).rejects.toThrow('unconfirmed');
      expect((manager as any).running).toBe(1);
      expect(manager.blocksWorkspace(fixture.root, 'other')).toBe(true);
      await expect(manager.assertExecutionSafe(fixture.root, 'other')).rejects.toThrow('may still write files');
    } finally { vi.useRealTimers(); }
  });
});
