import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { DELEGATION_LIMITS, DelegationManager, type DelegationParent, type DelegatedTaskResult } from '../../src/delegation/DelegationManager';
import { BackendRegistry } from '../../src/delegation/BackendRegistry';
import { DelegationStore, type DelegatedTaskRecord } from '../../src/delegation/DelegationStore';
import { DirectoryGuard } from '../../src/security/DirectoryGuard';
import type { ExecuteResult, IExecutor } from '../../src/executor/IExecutor';

vi.mock('../../src/delegation/OwnershipRuntime', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/delegation/OwnershipRuntime')>();
  const { syntheticOwnershipRuntime } = await import('./syntheticOwnershipRuntime');
  return syntheticOwnershipRuntime(actual);
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(next => { resolve = next; });
  return { promise, resolve };
}

function controlledWorker(cwd: string, started: () => void) {
  const completion = deferred<ExecuteResult>();
  const executor: IExecutor = {
    execute: vi.fn(() => { started(); return completion.promise; }), abort: vi.fn().mockResolvedValue(true),
    destroy: vi.fn().mockResolvedValue(undefined), waitForExit: vi.fn().mockResolvedValue(undefined), waitForManagedProcessGroupExit: vi.fn().mockResolvedValue(undefined),
    resetContext: vi.fn(), getCurrentWorkingDirectory: () => cwd, setWorkingDirectory: vi.fn(),
  };
  return { executor, finish: completion.resolve };
}

describe('multiple accepted delegated tasks', () => {
  let directory: string;
  let guard: DirectoryGuard;
  let manager: DelegationManager;
  let expectedShutdownFailure = false;
  let parent: DelegationParent;
  let workers: ReturnType<typeof controlledWorker>[];
  let workerStarts: ReturnType<typeof deferred<void>>[];
  let factory: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    expectedShutdownFailure = false;
    // Match native async realpath checks, including Windows short-name expansion.
    directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'delegation-queue-test-')));
    vi.spyOn(os, 'homedir').mockReturnValue(directory);
    vi.stubEnv('HOME', directory);
    vi.stubEnv('USERPROFILE', directory);
    guard = new DirectoryGuard([directory]);
    workers = [];
    workerStarts = [];
    factory = vi.fn((_guard, _config, cwd) => {
      const started = workerStarts[workers.length] ??= deferred<void>();
      const worker = controlledWorker(cwd, started.resolve);
      workers.push(worker);
      return worker.executor;
    });
    manager = new DelegationManager(guard, factory as any, new BackendRegistry(async () => 'test 1.0'));
    parent = {
      thread: { id: 'owner', name: 'default', workingDirectory: directory, sessionId: null, createdAt: 0, lastActiveAt: 0 },
      cwd: directory, messageId: 'message-1', backend: 'claude', config: { type: 'auto' },
      onToolUse: vi.fn(), onToolResult: vi.fn(), onNotice: vi.fn(), onProgress: vi.fn(() => true),
      onApproval: vi.fn(() => true), onApprovalResolved: vi.fn(),
    };
  });

  afterEach(async () => {
    if (expectedShutdownFailure) await expect(manager.destroy()).rejects.toThrow('storage ownership was retained'); else await manager.destroy();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const delegate = (scope: ReturnType<DelegationManager['begin']>, id: string, backend = 'codex') =>
    scope.invoke('remote_cli_delegate', { backend, objective: `Independent review ${id}` }, id) as Promise<DelegatedTaskResult>;
  const review = (scope: ReturnType<DelegationManager['begin']>, id: string, backend = 'codex') =>
    scope.invoke('remote_cli_delegate', { backend, parallelReview: true, objective: `Inspect ${id} without edits` }, id) as Promise<DelegatedTaskResult>;
  const status = (scope: ReturnType<DelegationManager['begin']>, taskId: string, id = 'status') =>
    scope.invoke('remote_cli_result', { taskId, waitSeconds: 0 }, id) as Promise<DelegatedTaskResult>;
  const readRecord = (taskId: string): DelegatedTaskRecord =>
    JSON.parse(fs.readFileSync(path.join(directory, '.remote-cli', 'delegation', `${taskId}.json`), 'utf8'));
  // Construction precedes execute admission. Join that event under the test
  // deadline instead of polling real filesystem finalization with a 1 s timeout.
  const workerStarted = async (index: number) => {
    await (workerStarts[index] ??= deferred<void>()).promise;
    expect(workers[index].executor.execute).toHaveBeenCalledOnce();
    return workers[index];
  };

  it('starts independent shared reviews together up to the request limit, without granting a sandbox', async () => {
    const scope = manager.begin(parent);
    const args = { backend: 'codex', objective: 'Inspect without edits', parallelReview: true };
    await expect(scope.invoke('remote_cli_delegate', { ...args, parallelReview: 'true' }, 'invalid')).rejects.toThrow('boolean');
    await expect(scope.invoke('remote_cli_delegate', { ...args, mode: 'read_only' }, 'mode')).rejects.toThrow('inherit');
    await expect(scope.invoke('remote_cli_delegate', { ...args, exports: ['file'] }, 'exports')).rejects.toThrow('Git');
    const tasks = await Promise.all(Array.from({ length: 12 }, (_, index) =>
      review(scope, 'reader-' + index, ['codex', 'agy', 'kimi'][index % 3])));
    expect(tasks.map(task => task.state)).toEqual(Array(12).fill('running'));
    expect(new Set(factory.mock.calls.map(call => call[3])).size).toBe(12);
    expect(workers.every(worker => worker.executor.getCurrentWorkingDirectory() === directory)).toBe(true);
    expect(fs.existsSync(path.join(directory, '.git'))).toBe(false);
    expect(manager.blocksWorkspace(directory, 'other')).toBe(true);
    await expect(review(scope, 'overflow')).rejects.toThrow('limit');
    await expect(scope.invoke('remote_cli_integrate', { taskId: tasks[0].taskId }, 'integrate')).rejects.toThrow('shared workspace');
    for (const { executor, finish } of workers) {
      expect(vi.mocked(executor.execute).mock.calls[0][0]).toContain('Do not create, edit or delete files');
      finish({ success: true });
    }
    expect((await scope.collectPendingResults()).every(task => task.state === 'succeeded' && !task.artifact)).toBe(true);
    expect(manager.blocksWorkspace(directory, 'other')).toBe(false);
  });

  it('holds a FIFO writer behind all earlier reviews and starts the next reviews together after the writer exits', async () => {
    parent.onOutputFiles = vi.fn(async () => undefined);
    const scope = manager.begin(parent);
    const first = await review(scope, 'first');
    const second = await review(scope, 'second');
    const writer = await delegate(scope, 'writer');
    const later = await review(scope, 'later');
    const last = await review(scope, 'last');
    expect([writer, later, last].map(task => task.state)).toEqual(['queued', 'queued', 'queued']);
    expect(parent.onNotice).toHaveBeenCalledWith(expect.stringContaining('Waiting for a worker slot and workspace access'));
    workers[0].finish({ success: false, error: 'Independent failure' });
    await scope.invoke('remote_cli_result', { taskId: first.taskId }, 'first-done');
    expect(factory).toHaveBeenCalledTimes(2);
    const citation = '[Source](source.ts)';
    workers[1].finish({ success: true, output: citation });
    const exclusive = await workerStarted(2);
    expect(parent.onOutputFiles).toHaveBeenCalledWith(expect.anything(), directory, second.taskId, citation, true);
    expect(vi.mocked(exclusive.executor.execute).mock.calls[0][0]).not.toContain('non-writing review');
    expect(await status(scope, later.taskId)).toMatchObject({ state: 'queued' });
    expect(readRecord(last.taskId).startedAt).toBeUndefined();
    exclusive.finish({ success: true, output: citation });
    await workerStarted(4);
    expect(parent.onOutputFiles).toHaveBeenCalledWith(expect.anything(), directory, writer.taskId, citation, false);
    expect(new Set(factory.mock.calls.slice(3).map(call => call[3]))).toEqual(new Set(factory.mock.calls.slice(0, 2).map(call => call[3])));
    workers.slice(3).forEach(worker => worker.finish({ success: true }));
    await scope.collectPendingResults();
    const lanes = await manager.laneStore.lanesForThread(parent.thread.id);
    expect(lanes).toHaveLength(3);
    expect(lanes.every(lane => lane.state === 'ready')).toBe(true);
  });

  it('allows a queued review to join active reviews after cancelling the intervening writer', async () => {
    const scope = manager.begin(parent);
    await review(scope, 'first');
    const writer = await delegate(scope, 'writer');
    const next = await review(scope, 'next', 'agy');
    expect(next.state).toBe('queued');
    await scope.invoke('remote_cli_cancel', { taskId: writer.taskId }, 'cancel');
    await workerStarted(1);
    expect(readRecord(writer.taskId).startedAt).toBeUndefined();
    expect(await status(scope, next.taskId)).toMatchObject({ state: 'running' });
    workers.forEach(worker => { worker.executor.isWaitingInput = () => true; });
    expect(manager.hasAmbiguousInput(parent.thread.id)).toBe(true);
    expect(manager.hasUserRequest(parent.thread.id)).toBe(true);
    workers.forEach(worker => { worker.executor.hasStructuredInput = () => false; });
    expect(manager.hasUserRequest(parent.thread.id)).toBe(false);
    expect(manager.hasAmbiguousInput(parent.thread.id)).toBe(true);
    workers.forEach(worker => worker.finish({ success: true }));
    await scope.collectPendingResults();
  });

  it('does not reuse a review lane until process-group exit and repeats the constraint on resume', async () => {
    const scope = manager.begin(parent);
    const entered = deferred<void>();
    const release = deferred<void>();
    const first = await review(scope, 'first');
    const session = 'synthetic-review';
    workers[0].executor.getSessionId = () => session;
    vi.mocked(workers[0].executor.waitForManagedProcessGroupExit!).mockImplementation(async () => {
      entered.resolve();
      await release.promise;
    });
    try {
      workers[0].finish({ success: true });
      await entered.promise;
      await review(scope, 'overlap');
      expect(factory.mock.calls[1][3]).not.toBe(factory.mock.calls[0][3]);
      release.resolve();
      await scope.invoke('remote_cli_result', { taskId: first.taskId }, 'first-result');
      await review(scope, 'resume');
      expect(factory.mock.calls[2][3]).toBe(factory.mock.calls[0][3]);
      const resumed = vi.mocked(workers[2].executor.execute).mock.calls[0][1]!.resolvePrompt!(session);
      expect(resumed).not.toContain('isolated worker session');
      expect(resumed).toContain('Do not create, edit or delete files');
      workers.slice(1).forEach(worker => worker.finish({ success: true }));
      await scope.collectPendingResults();
    } finally { release.resolve(); }
  });

  it('gives review transport and process-group exit independent cleanup deadlines', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const scope = manager.begin(parent);
    const entered = deferred<void>();
    const group = deferred<void>();
    await review(scope, 'first');
    const writer = await delegate(scope, 'writer');
    vi.mocked(workers[0].executor.waitForExit!).mockImplementation(() => {
      entered.resolve();
      return new Promise(resolve => setTimeout(resolve, 6000));
    });
    vi.mocked(workers[0].executor.waitForManagedProcessGroupExit!).mockImplementation(() => {
      group.resolve();
      return new Promise(resolve => setTimeout(resolve, 6000));
    });
    workers[0].finish({ success: true });
    await entered.promise;
    await vi.advanceTimersByTimeAsync(6000);
    await group.promise;
    await vi.advanceTimersByTimeAsync(5000);
    expect(await status(scope, writer.taskId)).toMatchObject({ state: 'queued' });
    await vi.advanceTimersByTimeAsync(1000);
    (await workerStarted(1)).finish({ success: true });
    expect((await scope.collectPendingResults()).map(task => task.state)).toEqual(['succeeded', 'succeeded']);
  });

  it('cancels one running review without releasing a queued writer ahead of its sibling', async () => {
    const scope = manager.begin(parent);
    const first = await review(scope, 'first');
    await review(scope, 'second');
    const writer = await delegate(scope, 'writer');
    await expect(scope.invoke('remote_cli_cancel', { taskId: first.taskId }, 'cancel')).resolves.toMatchObject({ state: 'cancelled' });
    expect(workers[1].executor.abort).not.toHaveBeenCalled();
    expect(await status(scope, writer.taskId)).toMatchObject({ state: 'queued' });
    workers[1].finish({ success: true });
    (await workerStarted(2)).finish({ success: true });
    await scope.collectPendingResults();
    expect(manager.blocksWorkspace(directory, 'other')).toBe(false);
  });

  it('keeps the workspace reserved when the reviewer cannot confirm process-group exit', async () => {
    expectedShutdownFailure = true;
    const scope = manager.begin(parent);
    await review(scope, 'no-group');
    delete workers[0].executor.waitForManagedProcessGroupExit;
    workers[0].finish({ success: true });
    expect(await scope.collectPendingResults()).toMatchObject([{ state: 'interrupted' }]);
    expect(manager.blocksWorkspace(directory, 'other')).toBe(true);
  });

  it('fences queued writers and reviews on uncertain review exit without cancelling a running sibling', async () => {
    const scope = manager.begin(parent);
    const first = await review(scope, 'first');
    await review(scope, 'second');
    const writer = await delegate(scope, 'writer');
    const later = await review(scope, 'later');
    vi.mocked(workers[0].executor.waitForManagedProcessGroupExit!).mockRejectedValue(new Error('Unknown group'));
    workers[0].finish({ success: true });
    await expect(scope.invoke('remote_cli_result', { taskId: first.taskId }, 'first-done')).resolves.toMatchObject({ state: 'interrupted' });
    expect(workers[1].executor.abort).not.toHaveBeenCalled();
    workers[1].finish({ success: true });
    await scope.collectPendingResults();
    for (const task of [writer, later]) {
      expect(readRecord(task.taskId).state).toBe('interrupted');
      expect(readRecord(task.taskId).startedAt).toBeUndefined();
    }
    expect(factory).toHaveBeenCalledTimes(2);
    expect(manager.blocksWorkspace(directory, parent.thread.id)).toBe(true);
    vi.mocked(workers[0].executor.waitForManagedProcessGroupExit!).mockResolvedValue(undefined);
    await manager.assertExecutionSafe(directory, parent.thread.id);
    expect(manager.blocksWorkspace(directory, 'other')).toBe(false);
    expect(factory).toHaveBeenCalledTimes(2);
  });

  it('drains independent FIFO tasks after early return, isolates failures, and acknowledges only a successful continuation', async () => {
    const scope = manager.begin(parent);
    const first = await delegate(scope, 'first');
    const second = await delegate(scope, 'second', 'agy');
    const third = await delegate(scope, 'third', 'dsh');
    expect(first.state).toBe('running');
    expect(second.state).toBe('queued');
    expect(third.state).toBe('queued');
    expect(readRecord(second.taskId)).toMatchObject({ state: 'queued', acceptedAt: expect.any(Number) });
    expect(readRecord(second.taskId).startedAt).toBeUndefined();
    expect(factory).toHaveBeenCalledTimes(1);
    expect(vi.mocked(parent.onProgress!).mock.calls.map(([event]) => event.phase)).toEqual(['started']);

    scope.finishExecution(true);
    const collected = scope.collectPendingResults();
    // If an assertion fails, close rejects this collector. Observe it now and
    // join it before teardown can restore mocks or another test's clock.
    void collected.catch(() => undefined);
    const finalizationEntered = deferred<void>();
    const finalize = deferred<void>();
    const markReady = manager.laneStore.markReady.bind(manager.laneStore);
    vi.spyOn(manager.laneStore, 'markReady').mockImplementation(async id => {
      if (workers.length === 2) { finalizationEntered.resolve(); await finalize.promise; }
      return markReady(id);
    });
    try {
      workers[0].finish({ success: false, error: 'Authentication required' });
      await workerStarted(1);
      expect(workers).toHaveLength(2);
      expect(workers[0].executor.waitForExit).toHaveBeenCalledOnce();
      expect(factory.mock.calls[1][1].type).toBe('agy');
      expect(await status(scope, third.taskId, 'third-queued')).toMatchObject({ state: 'queued' });
      workers[1].finish({ success: true, output: 'Second independent finding' });
      await finalizationEntered.promise;
      expect(workers).toHaveLength(2);
      expect(await status(scope, third.taskId, 'third-awaiting-finalization')).toMatchObject({ state: 'queued' });
      expect(manager.blocksWorkspace(directory, 'other')).toBe(true);
      finalize.resolve();
      await workerStarted(2);
      expect(workers).toHaveLength(3);
      expect(factory.mock.calls[2][1].type).toBe('dsh');
      workers[2].finish({ success: true, output: 'Third independent finding' });
      const results = await collected;
      expect(results.map(result => [result.taskId, result.state])).toEqual([
        [first.taskId, 'failed'], [second.taskId, 'succeeded'], [third.taskId, 'succeeded'],
      ]);
      expect(vi.mocked(workers[2].executor.execute).mock.calls[0][0]).not.toContain('Second independent finding');
      expect(manager.blocksWorkspace(directory, 'other')).toBe(false);
      expect(scope.hasPendingResults()).toBe(true);
      const ids = results.map(result => result.taskId);
      scope.beginExecution(ids);
      scope.finishExecution(false);
      expect(scope.getRetainedResults()).toHaveLength(3);
      scope.beginExecution(ids);
      scope.finishExecution(true);
      expect(await scope.collectPendingResults()).toEqual([]);
    } finally {
      finalize.resolve();
      await scope.close();
      await Promise.allSettled([collected]);
    }
  });

  it('cancels one queued task without a worker or terminal progress phase, leaving its sibling runnable', async () => {
    const scope = manager.begin(parent);
    const first = await delegate(scope, 'first');
    const second = await delegate(scope, 'second', 'agy');
    const third = await delegate(scope, 'third', 'dsh');
    const cancelled = await scope.invoke('remote_cli_cancel', { taskId: second.taskId }, 'cancel');
    expect(cancelled).toMatchObject({ state: 'cancelled', error: expect.stringContaining('before') });
    expect(readRecord(second.taskId).startedAt).toBeUndefined();
    expect(vi.mocked(parent.onProgress!).mock.calls.some(([event]) => event.taskId === second.taskId)).toBe(false);
    expect(parent.onToolResult).not.toHaveBeenCalled();
    expect(parent.onNotice).toHaveBeenCalledWith(expect.stringContaining('Not started'));
    expect(workers[0].executor.abort).not.toHaveBeenCalled();
    expect(factory).toHaveBeenCalledTimes(1);
    workers[0].finish({ success: true, output: 'First' });
    await workerStarted(1);
    expect(workers).toHaveLength(2);
    expect(factory.mock.calls[1][1].type).toBe('dsh');
    workers[1].finish({ success: true, output: 'Third' });
    expect((await scope.collectPendingResults()).map(result => result.state)).toEqual(['succeeded', 'cancelled', 'succeeded']);
    expect(await status(scope, first.taskId, 'first-final')).toMatchObject({ state: 'succeeded' });
  });

  it('deduplicates concurrent admissions and keeps the cumulative quota after queued cancellations', async () => {
    const scope = manager.begin(parent);
    const attempts = await Promise.allSettled(Array.from({ length: 13 }, (_, index) => delegate(scope, `task-${index}`)));
    const accepted = attempts.filter((item): item is PromiseFulfilledResult<DelegatedTaskResult> => item.status === 'fulfilled').map(item => item.value);
    expect(accepted).toHaveLength(12);
    expect(new Set(accepted.map(task => task.taskId)).size).toBe(12);
    expect(attempts[12]).toMatchObject({ status: 'rejected', reason: expect.objectContaining({ message: 'Delegated task limit reached' }) });
    expect(factory).toHaveBeenCalledTimes(1);
    expect(await delegate(scope, 'task-1')).toEqual(accepted[1]);
    await expect(scope.invoke('remote_cli_delegate', { backend: 'agy', objective: 'Changed' }, 'task-1')).rejects.toThrow('reused');
    await Promise.all(accepted.slice(1).map(task => scope.invoke('remote_cli_cancel', { taskId: task.taskId }, `cancel-${task.taskId}`)));
    await expect(delegate(scope, 'new-task')).rejects.toThrow('task limit');
    await scope.invoke('remote_cli_cancel', { taskId: accepted[0].taskId }, 'cancel-first');
    expect((await scope.collectPendingResults()).every(result => result.state === 'cancelled')).toBe(true);
    expect(factory).toHaveBeenCalledTimes(1);
  });

  it('counts accepted setup failures but rolls back an unaccepted initial write failure', async () => {
    const store = new DelegationStore();
    vi.spyOn(store, 'write').mockRejectedValueOnce(new Error('Initial disk failure'));
    manager = new DelegationManager(guard, factory as any, new BackendRegistry(async () => '1.0'), store);
    vi.spyOn(manager.laneStore, 'acquire').mockRejectedValue(new Error('Lane disk failure'));
    const scope = manager.begin(parent);
    await expect(delegate(scope, 'unaccepted')).rejects.toThrow('Initial disk failure');
    expect(manager.blocksWorkspace(directory, 'other')).toBe(false);
    for (let index = 0; index < 12; index++) {
      expect(await delegate(scope, `accepted-${index}`)).toMatchObject({ state: 'failed', error: 'Lane disk failure' });
    }
    await expect(delegate(scope, 'overflow')).rejects.toThrow('task limit');
    expect((await scope.collectPendingResults())).toHaveLength(12);
    expect(factory).not.toHaveBeenCalled();
  });

  it.each(['claude', 'codex'] as const)('keeps a %s coordinator shared workspace serial until worker exit and lane readiness', async backend => {
    parent.backend = backend;
    const exited = deferred<void>();
    const ready = deferred<void>();
    const exitEntered = deferred<void>();
    const readyEntered = deferred<void>();
    const secondStarted = deferred<void>();
    const markReady = manager.laneStore.markReady.bind(manager.laneStore);
    vi.spyOn(manager.laneStore, 'markReady').mockImplementationOnce(async id => {
      readyEntered.resolve();
      await ready.promise;
      return markReady(id);
    });
    const scope = manager.begin(parent);
    try {
      await delegate(scope, 'first');
      vi.mocked(workers[0].executor.waitForExit!).mockImplementation(async () => {
        exitEntered.resolve();
        await exited.promise;
      });
      const second = await delegate(scope, 'second');
      vi.mocked(parent.onProgress!).mockImplementation(event => {
        if (event.taskId === second.taskId && event.phase === 'started') secondStarted.resolve();
        return true;
      });
      workers[0].finish({ success: true });
      await exitEntered.promise;
      expect(factory).toHaveBeenCalledTimes(1);
      expect(manager.blocksWorkspace(directory, 'other')).toBe(true);
      exited.resolve();
      await readyEntered.promise;
      expect(factory).toHaveBeenCalledTimes(1);
      expect(await status(scope, second.taskId)).toMatchObject({ state: 'queued' });
      ready.resolve();
      // Native exit, durable lane readiness and successor startup are separate
      // phases. Join their events under the test deadline, not a 1s polling wait.
      await secondStarted.promise;
      expect(workers).toHaveLength(2);
      expect(factory.mock.calls[1][3]).toBe(factory.mock.calls[0][3]);
      expect(factory.mock.calls[1][3]).not.toBe(parent.thread.id);
      workers[1].finish({ success: true });
      await scope.collectPendingResults();
      expect(manager.blocksWorkspace(directory, 'other')).toBe(false);
    } finally {
      exited.resolve(); ready.resolve();
      await scope.close();
    }
  });

  it('quarantines uncertain exits and terminates queued siblings without starting them', async () => {
    expectedShutdownFailure = true;
    manager = new DelegationManager(guard, factory as any, new BackendRegistry(async () => '1.0'), new DelegationStore(), 1000, 20);
    const scope = manager.begin(parent);
    await delegate(scope, 'first');
    vi.mocked(workers[0].executor.waitForExit!).mockImplementation(() => new Promise(() => undefined));
    const second = await delegate(scope, 'second', 'agy');
    workers[0].finish({ success: true });
    const results = await scope.collectPendingResults();
    expect(results).toHaveLength(2);
    expect(results.every(result => result.state === 'interrupted')).toBe(true);
    expect(readRecord(second.taskId).startedAt).toBeUndefined();
    expect(factory).toHaveBeenCalledTimes(1);
    expect(manager.blocksWorkspace(directory, parent.thread.id)).toBe(true);
    await expect(delegate(scope, 'later')).rejects.toThrow('busy');
  });

  it.each(['generation', 'busy', 'deleted'] as const)('revalidates the %s workspace at dequeue and reports a not-started failure', async kind => {
    let busy = false;
    parent.isWorkspaceBusy = () => busy;
    const scope = manager.begin(parent);
    await delegate(scope, 'first');
    const second = await delegate(scope, 'second');
    if (kind === 'generation') parent.thread.delegationWorkspaceGeneration = 1;
    else if (kind === 'busy') busy = true;
    else {
      const project = path.join(directory, 'project');
      fs.mkdirSync(project);
      parent.cwd = project;
      fs.rmdirSync(project);
    }
    workers[0].finish({ success: true });
    const results = await scope.collectPendingResults();
    expect(results[1]).toMatchObject({ taskId: second.taskId, state: 'failed' });
    expect(readRecord(second.taskId).startedAt).toBeUndefined();
    expect(factory).toHaveBeenCalledTimes(1);
    expect(manager.blocksWorkspace(directory, 'other')).toBe(false);
  });

  it('closes the queue before a pending lane acquisition can create a late worker', async () => {
    const acquired = deferred<void>();
    const release = deferred<void>();
    const acquire = manager.laneStore.acquire.bind(manager.laneStore);
    vi.spyOn(manager.laneStore, 'acquire').mockImplementationOnce(async identity => {
      const lane = await acquire(identity);
      acquired.resolve();
      await release.promise;
      return lane;
    });
    const scope = manager.begin(parent);
    const first = delegate(scope, 'first');
    await acquired.promise;
    const second = await delegate(scope, 'second', 'agy');
    expect(second.state).toBe('queued');
    const closed = scope.close();
    release.resolve();
    await closed;
    expect(await first).toMatchObject({ state: 'cancelled' });
    expect(readRecord(second.taskId)).toMatchObject({ state: 'cancelled' });
    expect(factory).not.toHaveBeenCalled();
    expect(manager.blocksWorkspace(directory, 'other')).toBe(false);
    expect(await manager.laneStore.lanesForThread(parent.thread.id)).toEqual([]);
  });

  it('does not reset an older queue deadline when another task is submitted', async () => {
    manager = new DelegationManager(guard, factory as any, new BackendRegistry(async () => '1.0'), new DelegationStore(),
      { idleTimeoutMs: 5000, toolIdleTimeoutMs: 5000, queueTimeoutMs: 100 });
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const scope = manager.begin(parent);
    await delegate(scope, 'first');
    const second = await delegate(scope, 'second');
    await vi.advanceTimersByTimeAsync(60);
    const third = await delegate(scope, 'third');
    await vi.advanceTimersByTimeAsync(40);
    expect(await status(scope, second.taskId, 'expired')).toMatchObject({ state: 'timed_out', error: expect.stringContaining('not started') });
    expect(await status(scope, third.taskId, 'still-queued')).toMatchObject({ state: 'queued' });
    expect(factory).toHaveBeenCalledTimes(1);
    await scope.close();
  });

  it('reserves first-task slots while initial persistence is pending, without oversubscribing the device', async () => {
    const release = deferred<void>();
    const write = manager.store.write.bind(manager.store);
    const writes = vi.spyOn(manager.store, 'write').mockImplementation(async record => {
      if (record.state === 'queued') await release.promise;
      return write(record);
    });
    const scopes = Array.from({ length: 21 }, (_, index) => {
      const cwd = path.join(directory, `project-${index}`); fs.mkdirSync(cwd);
      return manager.begin({ ...parent, cwd, thread: { ...parent.thread, id: `owner-${index}`, workingDirectory: cwd } });
    });
    const launches = scopes.slice(0, 20).map((scope, index) => delegate(scope, `first-${index}`));
    await vi.waitFor(() => expect(writes).toHaveBeenCalledTimes(20));
    expect(factory).not.toHaveBeenCalled();
    await expect(delegate(scopes[20], 'full-during-persistence')).rejects.toThrow('capacity');
    release.resolve();
    expect((await Promise.all(launches)).every(task => task.state === 'running')).toBe(true);
    expect(factory).toHaveBeenCalledTimes(20);
  });

  it('fences a provisional write after close and preserves the later request on the same thread', async () => {
    const release = deferred<void>();
    const write = manager.store.write.bind(manager.store);
    const writes = vi.spyOn(manager.store, 'write').mockImplementationOnce(async record => {
      await release.promise;
      return write(record);
    });
    const scope = manager.begin(parent);
    const launch = delegate(scope, 'before-close');
    await vi.waitFor(() => expect(writes).toHaveBeenCalledOnce());
    await scope.close();
    const next = manager.begin(parent);
    release.resolve();
    const task = await launch;
    expect(task.state).toBe('cancelled');
    expect(readRecord(task.taskId).startedAt).toBeUndefined();
    expect(factory).not.toHaveBeenCalled();
    expect(manager.blocksWorkspace(directory, 'other')).toBe(false);
    expect(await delegate(next, 'next-scope')).toMatchObject({ state: 'running' });
    expect(factory).toHaveBeenCalledOnce();
    expect(manager.hasActiveTasks(parent.thread.id)).toBe(true);
    expect(manager.blocksWorkspace(directory, 'other')).toBe(true);
  });

  const delayLaneAcquisition = (failure?: Error) => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const acquired = deferred<void>();
    const release = deferred<void>();
    const acquire = manager.laneStore.acquire.bind(manager.laneStore);
    const acquisitions = vi.spyOn(manager.laneStore, 'acquire').mockImplementationOnce(async (...args) => {
      const lane = await acquire(...args);
      acquired.resolve();
      await release.promise;
      if (failure) throw failure;
      return lane;
    });
    return { acquired: acquired.promise, release: release.resolve, acquisitions };
  };

  it.each([false, true])('releases a timed-out acquisition only after the unstarted lane is preserved (review=%s)', async parallel => {
    const gate = delayLaneAcquisition();
    const preserving = deferred<void>();
    const persist = deferred<void>();
    const markDirty = manager.laneStore.markDirty.bind(manager.laneStore);
    vi.spyOn(manager.laneStore, 'markDirty').mockImplementationOnce(async (...args) => {
      preserving.resolve();
      await persist.promise;
      return markDirty(...args);
    });
    const scope = manager.begin(parent);
    const launch = (parallel ? review : delegate)(scope, 'starting');
    await gate.acquired;
    const queued = await delegate(scope, 'follower', 'agy');
    await vi.advanceTimersByTimeAsync(DELEGATION_LIMITS.storageTimeoutMs);
    const first = await launch;
    expect(first).toMatchObject({ state: 'interrupted', error: expect.stringContaining('timed out before launch') });
    expect((await scope.collectPendingResults()).map(result => result.state)).toEqual(['interrupted', 'interrupted']);
    await scope.close();
    await expect(manager.assertExecutionSafe(directory, parent.thread.id)).rejects.toThrow('may still write');
    gate.release();
    await preserving.promise;
    await manager.cancelThread(parent.thread.id);
    expect(manager.blocksWorkspace(directory, 'other')).toBe(true);
    persist.resolve();
    await vi.waitFor(() => expect(manager.blocksWorkspace(directory, 'other')).toBe(false));
    await manager.assertExecutionSafe(directory, parent.thread.id);
    const [lane] = await manager.laneStore.lanesForThread(parent.thread.id);
    expect(lane).toMatchObject({ state: 'dirty', cleanupPending: true, cleanupError: expect.stringContaining('after its task ended') });
    expect(lane.shutdownConfirmedGeneration).toBeUndefined();
    expect(readRecord(first.taskId).startedAt).toBeUndefined();
    expect(readRecord(queued.taskId).startedAt).toBeUndefined();
    expect(factory).not.toHaveBeenCalled();
    expect((manager as any).running).toBe(0);
    expect((manager as any).liveTaskIds.size).toBe(0);
    expect((manager as any).detachedScopes.size).toBe(0);
    const next = manager.begin(parent);
    expect(await (parallel ? review : delegate)(next, 'retry')).toMatchObject({ state: 'running' });
    expect(factory).toHaveBeenCalledOnce();
    expect(factory.mock.calls[0][3]).not.toBe(lane.executorThreadId);
    workers[0].finish({ success: true });
    await next.collectPendingResults();
  });

  it('releases late and waiting reviews without clearing a sibling whose process group is unconfirmed', async () => {
    const scope = manager.begin(parent);
    await review(scope, 'seed');
    workers[0].finish({ success: true });
    await scope.collectPendingResults();
    const [prior] = await manager.laneStore.lanesForThread(parent.thread.id);
    await review(scope, 'sibling', 'agy');
    const group = vi.mocked(workers[1].executor.waitForManagedProcessGroupExit!);
    group.mockRejectedValue(new Error('Group still active'));

    const gate = delayLaneAcquisition();
    const admission = vi.spyOn(manager as any, 'withAdmission');
    const late = review(scope, 'late');
    await gate.acquired;
    const waiting = review(scope, 'waiting');
    await vi.waitFor(() => expect(admission).toHaveBeenCalledTimes(2));
    await vi.advanceTimersByTimeAsync(DELEGATION_LIMITS.storageTimeoutMs);
    expect((await Promise.all([late, waiting])).map(result => result.state)).toEqual(['interrupted', 'interrupted']);
    workers[1].finish({ success: false });
    await scope.collectPendingResults();
    expect((manager as any).running).toBe(3);
    gate.release();
    await vi.waitFor(() => expect((manager as any).running).toBe(1));
    expect(gate.acquisitions).toHaveBeenCalledOnce();
    expect(factory).toHaveBeenCalledTimes(2);
    const preserved = await manager.laneStore.getLane(prior.id);
    expect(preserved).toMatchObject({ state: 'dirty', cleanupPending: true,
      contextGeneration: (prior.contextGeneration ?? 0) + 1, nativeGroupExitGeneration: (prior.contextGeneration ?? 0) + 1 });
    expect(preserved?.shutdownConfirmedGeneration).toBeUndefined();
    await expect(manager.assertExecutionSafe(directory, parent.thread.id)).rejects.toThrow('may still write');
    group.mockResolvedValue(undefined);
    await manager.assertExecutionSafe(directory, parent.thread.id);
    expect(manager.blocksWorkspace(directory, 'other')).toBe(false);
    expect((manager as any).running).toBe(0);
  });

  it('keeps the reservation when late acquisition settles before terminal reporting', async () => {
    const gate = delayLaneAcquisition();
    const writing = deferred<void>();
    const persist = deferred<void>();
    const write = manager.store.write.bind(manager.store);
    vi.spyOn(manager.store, 'write').mockImplementation(async record => {
      if (record.finishedAt !== undefined) {
        writing.resolve();
        await persist.promise;
      }
      return write(record);
    });
    const dirty = vi.spyOn(manager.laneStore, 'markDirty');
    const scope = manager.begin(parent);
    const launch = review(scope, 'starting');
    await gate.acquired;
    await vi.advanceTimersByTimeAsync(DELEGATION_LIMITS.storageTimeoutMs);
    await writing.promise;
    gate.release();
    await vi.waitFor(() => expect(dirty).toHaveBeenCalledOnce());
    await dirty.mock.results[0].value;
    await expect(manager.assertExecutionSafe(directory, parent.thread.id)).rejects.toThrow('may still write');
    expect((manager as any).running).toBe(1);
    persist.resolve();
    expect((await launch).state).toBe('interrupted');
    await vi.waitFor(() => expect(manager.blocksWorkspace(directory, 'other')).toBe(false));
    expect(factory).not.toHaveBeenCalled();
  });

  it.each(['acquire', 'markDirty'])('preserves the block after a late %s failure', async stage => {
    expectedShutdownFailure = true;
    // An unrelated rejection with identical text must never certify a safe stop.
    const gate = delayLaneAcquisition(stage === 'acquire' ? new Error('Worker setup timed out before launch.') : undefined);
    const dirty = vi.spyOn(manager.laneStore, 'markDirty').mockRejectedValueOnce(new Error('Storage unavailable'));
    const scope = manager.begin(parent);
    const launch = review(scope, 'starting');
    await gate.acquired;
    await vi.advanceTimersByTimeAsync(DELEGATION_LIMITS.storageTimeoutMs);
    expect((await launch).state).toBe('interrupted');
    gate.release();
    if (stage === 'acquire') {
      await expect(gate.acquisitions.mock.results[0].value).rejects.toThrow('timed out before launch');
      expect(dirty).not.toHaveBeenCalled();
    } else {
      await vi.waitFor(() => expect(dirty).toHaveBeenCalledOnce());
    }
    await scope.close();
    await expect(manager.assertExecutionSafe(directory, parent.thread.id)).rejects.toThrow('may still write');
    expect(factory).not.toHaveBeenCalled();
    expect((manager as any).running).toBe(1);
  });

  it('recognizes a terminal timestamp of zero and acknowledges its result', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(0);
    const scope = manager.begin(parent);
    const task = await delegate(scope, 'epoch-task');
    workers[0].finish({ success: true, output: 'Epoch result' });
    await scope.collectPendingResults();
    expect(readRecord(task.taskId)).toMatchObject({ startedAt: 0, finishedAt: 0 });
    expect(await status(scope, task.taskId)).toMatchObject({ state: 'succeeded', output: 'Epoch result' });
    scope.finishExecution(true);
    expect(scope.hasPendingResults()).toBe(false);
    expect(await scope.collectPendingResults()).toEqual([]);
  });

  it.each([false, true])('keeps the global execution cap without charging queued followers another slot (review=%s)', async parallel => {
    const launch = parallel ? review : delegate;
    const scopes = Array.from({ length: 21 }, (_, index) => {
      const cwd = path.join(directory, `project-${index}`); fs.mkdirSync(cwd);
      return manager.begin({ ...parent, cwd, thread: { ...parent.thread, id: `owner-${index}`, workingDirectory: cwd } });
    });
    const initial = await Promise.all(scopes.slice(0, 20).map((scope, index) => launch(scope, `first-${index}`)));
    const follower = await launch(scopes[0], 'follower');
    expect(follower.state).toBe('queued');
    expect(factory).toHaveBeenCalledTimes(20);
    await expect(delegate(scopes[20], 'full')).rejects.toThrow('capacity');
    const firstWorker = workers.find(worker => worker.executor.getCurrentWorkingDirectory() === path.join(directory, parallel ? 'project-2' : 'project-0'))!;
    firstWorker.finish({ success: true });
    await workerStarted(20);
    expect(workers).toHaveLength(21);
    await expect(delegate(scopes[20], 'still-full')).rejects.toThrow('capacity');
    await scopes[1].invoke('remote_cli_cancel', { taskId: initial[1].taskId }, 'cancel');
    expect(await delegate(scopes[20], 'retry')).toMatchObject({ state: 'running' });
    expect(factory).toHaveBeenCalledTimes(22);
  });

  it('rejects cross-root overlap immediately instead of creating mutually waiting queues', async () => {
    parent.isWorkspaceBusy = () => true;
    const first = manager.begin(parent);
    const other = manager.begin({ ...parent, thread: { ...parent.thread, id: 'other' }, isWorkspaceBusy: () => true });
    const attempts = await Promise.allSettled([delegate(first, 'a'), delegate(other, 'b')]);
    expect(attempts.every(result => result.status === 'rejected')).toBe(true);
    expect(factory).not.toHaveBeenCalled();
    expect(first.hasPendingResults()).toBe(false);
    expect(other.hasPendingResults()).toBe(false);
  });

  it('advertises shared review scheduling and keeps unmarked tasks serial on older peers', async () => {
    parent.onProgress = undefined;
    const scope = manager.begin(parent);
    expect(await scope.invoke('remote_cli_list_backends', {}, 'list')).toMatchObject({
      maxConcurrentChildren: 12, maxTasksPerRequest: 12, scheduling: 'shared-directory', queueTimeoutSeconds: 3600,
      parallelReview: expect.stringContaining('No write protection'),
    });
    await delegate(scope, 'first');
    const second = await delegate(scope, 'second');
    expect(parent.onToolUse).toHaveBeenCalledTimes(1);
    expect(parent.onNotice).toHaveBeenCalledWith(expect.stringContaining('queued'));
    await scope.invoke('remote_cli_cancel', { taskId: second.taskId }, 'cancel');
    expect(parent.onToolResult).not.toHaveBeenCalled();
    workers[0].finish({ success: true });
    await scope.collectPendingResults();
    expect(parent.onToolResult).toHaveBeenCalledTimes(1);
  });
});
