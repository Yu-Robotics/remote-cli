import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { DELEGATION_LIMITS, DELEGATION_TEXT_PROGRESS, DelegationManager, type DelegationParent } from '../../src/delegation/DelegationManager';
import { BackendRegistry, type BackendAvailability } from '../../src/delegation/BackendRegistry';
import { captureAgyDeletionTarget } from '../../src/delegation/AgySessionDeletion';
import { detachAgySelection } from '../../src/executor/agy/AgySessionSelection';
import { DelegationStore } from '../../src/delegation/DelegationStore';
import { DelegatedWorkerSessionStore } from '../../src/delegation/DelegatedWorkerSessionStore';
import type { WorkspaceArtifactSummary } from '../../src/delegation/DelegatedWorkspaceManager';
import { DELEGATION_BACKENDS } from '../../src/delegation/contract';
import { workerConfiguration } from '../../src/delegation/WorkerPolicy';
import { DirectoryGuard } from '../../src/security/DirectoryGuard';
import type { ExecuteOptions, ExecuteResult, ExecutorExecutionMetadata, IExecutor } from '../../src/executor/IExecutor';
import { KimiExecutor } from '../../src/executor/KimiExecutor';
import { OpenCodeExecutor } from '../../src/executor/OpenCodeExecutor';
import { ZCodeExecutor } from '../../src/executor/ZCodeExecutor';
import { ThreadContextReset } from '../../src/thread/ThreadContextReset';
import { DelegationOwnership } from '../../src/delegation/DelegationOwnership';
import { ActiveDelegationWriterError, ownerRecord } from '../../src/delegation/OwnershipRuntime';
import type { AcpEventCallbacks, AcpTransport } from '../../src/executor/acp/AcpClient';
import { withKimiModes } from '../executor/kimiAcpFixture';

vi.mock('../../src/delegation/OwnershipRuntime', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/delegation/OwnershipRuntime')>();
  const { syntheticOwnershipRuntime } = await import('./syntheticOwnershipRuntime');
  return syntheticOwnershipRuntime(actual);
});

const wait = (milliseconds: number) => new Promise<void>(resolve => setTimeout(resolve, milliseconds));

describe('managed agent delegation', () => {
  let home: string;
  let guard: DirectoryGuard;
  let manager: DelegationManager;
  let expectedShutdownFailure = false;
  let parent: DelegationParent;
  let worker: IExecutor;
  let factory: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    expectedShutdownFailure = false;
    // Match native async realpath checks, including Windows short-name expansion.
    home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'delegation-test-')));
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    guard = new DirectoryGuard([home]);
    worker = {
      execute: vi.fn().mockResolvedValue({ success: true, output: 'review complete' }),
      abort: vi.fn().mockResolvedValue(true), destroy: vi.fn().mockResolvedValue(undefined),
      waitForExit: vi.fn().mockResolvedValue(undefined), waitForManagedProcessGroupExit: vi.fn().mockResolvedValue(undefined),
      deleteThreadData: vi.fn().mockResolvedValue(undefined), resetContext: vi.fn(),
      getCurrentWorkingDirectory: () => home, setWorkingDirectory: vi.fn(),
    };
    factory = vi.fn(() => worker);
    manager = new DelegationManager(guard, factory as any, new BackendRegistry(async () => 'test 1.0'));
    parent = { thread: { id: 'owner', name: 'default', workingDirectory: home, sessionId: null,
      createdAt: 0, lastActiveAt: 0, models: { codex: 'codex-model', claude: 'claude-model', pi: 'provider/model',
        agy: 'agy-model', opencode: 'opencode/model', kimi: 'kimi-model', zcode: 'zcode-model', dsh: 'dsh-model' },
      efforts: { claude: 'high', codex: 'high', pi: 'high', agy: 'high', opencode: 'high', kimi: 'high', zcode: 'high', dsh: 'high' } },
    cwd: home, messageId: 'message-1', backend: 'claude', config: { type: 'auto' }, routerVersion: () => '1.6.167',
    onToolUse: vi.fn(), onToolResult: vi.fn(), onNotice: vi.fn(), onApproval: vi.fn(() => true), onApprovalResolved: vi.fn() };
  });

  afterEach(async () => { if (expectedShutdownFailure) await expect(manager.destroy()).rejects.toThrow('storage ownership was retained'); else await manager.destroy(); vi.restoreAllMocks(); vi.unstubAllEnvs(); fs.rmSync(home, { recursive: true, force: true }); });

  it('awaits owned worker file capture before truncation and worker cleanup', async () => {
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    parent.onOutputFiles = vi.fn(async (links, cwd, _taskId, final) => {
      expect(cwd).toBe(home);
      expect(links.finish(final).paths).toEqual(['report.csv']);
      entered(); await gate;
    });
    worker.execute.mockImplementation(async (_prompt: string, options: any) => {
      options.onDisplayText?.('[report]('); options.onDisplayText?.('report.csv)');
      return { success: true, output: '[report](report.csv)' };
    });
    const scope = manager.begin(parent);
    try {
      const response = await scope.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Produce report' }, 'output-start');
      await started; expect(worker.destroy).not.toHaveBeenCalled();
      release();
      await scope.close();
      expect(parent.onOutputFiles).toHaveBeenCalledOnce();
    } finally { release(); await scope.close(); }
  });

  it('keeps worker file capture exceptions out of parent notices without losing the task result', async () => {
    parent.onOutputFiles = vi.fn(async () => { throw new Error('private-output-path-sentinel'); });
    worker.execute = vi.fn().mockResolvedValue({ success: true, output: '[report](report.csv)' });
    const scope = manager.begin(parent);
    try {
      await scope.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Produce report' }, 'private-output');
      const results = await scope.collectPendingResults();
      expect(results[0].state).toBe('succeeded'); expect(parent.onOutputFiles).toHaveBeenCalledOnce();
      expect(JSON.stringify(vi.mocked(parent.onNotice).mock.calls)).not.toMatch(/Worker output files|private-output-path-sentinel/);
    } finally { await scope.close(); }
  });

  it.each(['ready', 'dirty', 'corrupt', 'unreadable', 'legacy-owner'])(
    'allows ordinary scopes and a fresh conversation with %s historical metadata while retaining recovery state', async state => {
      const resets = new ThreadContextReset();
      const lanes = new DelegatedWorkerSessionStore(undefined, resets);
      const { lane } = await lanes.acquire({ threadId: 'historical-thread', backend: 'codex',
        workingDirectory: home, workspaceGeneration: 0 });
      if (state === 'ready') await lanes.markReady(lane.id);
      else await lanes.markDirty(lane.id, 'Synthetic interrupted legacy worker');
      const laneFile = path.join(lanes.storageDirectory, `${lane.id}.json`);
      if (state === 'corrupt') fs.writeFileSync(laneFile, '{');
      if (state === 'unreadable') {
        fs.rmSync(laneFile);
        fs.mkdirSync(laneFile);
      }
      if (state === 'legacy-owner') fs.writeFileSync(`${lanes.storageDirectory}.ownership`, 'legacy owner without exit evidence');
      const pointer = path.join(home, 'native-history');
      fs.writeFileSync(pointer, 'synthetic preserved transcript');
      const snapshot = state === 'unreadable' ? undefined : fs.readFileSync(laneFile);
      manager = new DelegationManager(guard, factory as any, new BackendRegistry(async () => 'test 1.0'),
        new DelegationStore(), undefined, undefined, new DelegatedWorkerSessionStore(lanes.storageDirectory, resets));
      for (const threadId of [parent.thread.id, 'unrelated-thread']) {
        await expect(manager.assertExecutionSafe(home, threadId)).resolves.toBeUndefined();
      }
      // This is the managed side of /new: advance the durable conversation
      // generation without loading or modifying historical worker inventory.
      await resets.begin(parent.thread.id);
      parent.thread.delegationWorkspaceGeneration = await resets.advanceGeneration(parent.thread.id);
      await resets.complete(parent.thread.id);
      await expect(manager.assertExecutionSafe(home, parent.thread.id)).resolves.toBeUndefined();
      const scope = manager.begin(parent);
      await expect(scope.collectPendingResults()).resolves.toEqual([]);
      await expect(scope.checkArtifactCloseout()).resolves.toEqual([]);
      if (state !== 'legacy-owner') {
        const task: any = await scope.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Synthetic review' }, 'launch');
        await expect(scope.invoke('remote_cli_result', { taskId: task.taskId }, 'result')).resolves.toMatchObject({ state: 'succeeded' });
      } else {
        await expect(scope.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Synthetic review' }, 'launch'))
          .rejects.toThrow('Managed delegation storage');
        expect(factory).not.toHaveBeenCalled();
        await expect(scope.checkArtifactCloseout()).resolves.toEqual([]);
      }
      await scope.close();
      if (snapshot) expect(fs.readFileSync(laneFile)).toEqual(snapshot);
      else expect(fs.statSync(laneFile).isDirectory()).toBe(true);
      expect(fs.readFileSync(pointer, 'utf8')).toBe('synthetic preserved transcript');
      await expect(manager.assertExecutionSafe(home, 'unrelated-thread')).resolves.toBeUndefined();
    });

  it('passes optional Git history reconciliation with quarantined lane metadata before fresh allocation', async () => {
    const directory = manager.laneStore.storageDirectory;
    fs.mkdirSync(directory, { recursive: true });
    const historicalFile = path.join(directory, 'unknown-history.json');
    fs.writeFileSync(historicalFile, '{');
    const source = { cwd: home, root: home, commonDirectory: home, relativeCwd: '' };
    const checkpoint = { head: 'a'.repeat(40), tree: 'b'.repeat(40), commit: 'c'.repeat(40), revision: 'synthetic-revision' };
    // Only metadata/control flow is exercised: no Git command or backend process runs.
    vi.spyOn(manager.workspaceManager, 'discover').mockResolvedValue(source);
    vi.spyOn(manager.workspaceManager, 'baseline').mockResolvedValue(checkpoint);
    const reconcile = vi.spyOn(manager.workspaceManager, 'reconcileHistoricalDelivery').mockResolvedValue([]);
    vi.spyOn(manager.workspaceManager, 'unavailableLanes').mockResolvedValue(new Set());
    vi.spyOn(manager.workspaceManager, 'prepare').mockImplementation(async (lane, _source, input, taskId) => ({
      laneId: lane.id, threadId: lane.threadId, workspaceGeneration: 0, source, input,
      directory: home, cwd: home, taskId, taskRef: `refs/remote-cli/tasks/${taskId}`,
    }));
    vi.spyOn(manager.workspaceManager, 'collect').mockImplementation(async workspace => ({
      taskId: workspace.taskId, disposition: 'applied', successful: true,
      baseCommit: checkpoint.commit, outputCommit: checkpoint.commit, changedFiles: [], filesTruncated: false,
    }));
    vi.spyOn(manager.workspaceManager, 'reclaim').mockResolvedValue(true);
    const scope = manager.begin(parent);
    const task: any = await scope.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Synthetic Git admission' }, 'launch');
    await expect(scope.invoke('remote_cli_result', { taskId: task.taskId, waitSeconds: 1 }, 'result'))
      .resolves.toMatchObject({ state: 'succeeded' });
    expect(factory).toHaveBeenCalledOnce();
    expect(reconcile.mock.calls[0][1]).toEqual([]);
    expect(await manager.laneStore.getInventoryStatus()).toEqual({ complete: false, quarantinedRecords: 1 });
    expect(fs.readFileSync(historicalFile, 'utf8')).toBe('{');
    await scope.close();
  });

  it('starts fresh workers after clean ownership release without reusing legacy dirty lanes or rewriting their history', async () => {
    const lanes = new DelegatedWorkerSessionStore();
    const ownership = new DelegationOwnership(lanes.storageDirectory);
    await ownership.acquire();
    const { lane } = await lanes.acquire({ threadId: parent.thread.id, backend: 'codex', workingDirectory: home, workspaceGeneration: 0 });
    await lanes.markDirty(lane.id, 'Historical artifact finalization failed after shutdown');
    const laneFile = path.join(lanes.storageDirectory, `${lane.id}.json`);
    const record = JSON.parse(fs.readFileSync(laneFile, 'utf8'));
    delete record.contextGeneration;
    delete record.shutdownConfirmedGeneration;
    fs.writeFileSync(laneFile, JSON.stringify(record));
    const snapshot = fs.readFileSync(laneFile);
    const pointer = path.join(home, 'legacy-native-history');
    fs.writeFileSync(pointer, 'retained history');
    await ownership.release();
    for (let restart = 0; restart < 2; restart++) {
      manager = new DelegationManager(guard, factory as any, new BackendRegistry(async () => 'test 1.0'));
      const scope = manager.begin(parent);
      const task: any = await scope.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Independent fresh task' }, 'launch');
      await expect(scope.invoke('remote_cli_result', { taskId: task.taskId }, 'result')).resolves.toMatchObject({ state: 'succeeded' });
      expect(factory.mock.calls.at(-1)?.[3]).not.toBe(lane.executorThreadId);
      expect(fs.readFileSync(laneFile)).toEqual(snapshot);
      expect(fs.readFileSync(pointer, 'utf8')).toBe('retained history');
      expect(worker.deleteThreadData).not.toHaveBeenCalled();
      await scope.close();
      await manager.destroy();
    }
  });

  it('still blocks fresh delegation when native ownership acquisition detects a live writer', async () => {
    const ownership = (manager as any).ownership as DelegationOwnership;
    vi.spyOn(ownership, 'acquire').mockRejectedValue(new ActiveDelegationWriterError('Delegation child process group still exists'));
    const scope = manager.begin(parent);
    await expect(scope.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Must not run' }, 'launch'))
      .rejects.toThrow('Cause: Delegation child process group still exists');
    expect(factory).not.toHaveBeenCalled();
    await scope.close();
  });

  it.each(['win32', 'darwin'] as const)('fails closed when the %s boot identity provider is unavailable', async platform => {
    // Inject the provider failure without spoofing filesystem/platform semantics
    // or invoking PowerShell, WMI, or sysctl on the test host.
    vi.mocked(ownerRecord).mockImplementationOnce(() => {
      throw Object.assign(new Error(`Synthetic ${platform} boot identity timeout`), { code: 'ETIMEDOUT' });
    });
    const scope = manager.begin(parent);
    await expect(scope.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Must not run' }, 'launch'))
      .rejects.toThrow(`Synthetic ${platform} boot identity timeout`);
    expect(factory).not.toHaveBeenCalled();
    await scope.close();
  });

  it('keeps detached current workers fenced until exit while allowing unrelated workspaces', async () => {
    const occupied = path.join(home, 'occupied');
    const unrelated = path.join(home, 'unrelated');
    fs.mkdirSync(occupied); fs.mkdirSync(unrelated);
    parent.cwd = occupied;
    parent.thread.workingDirectory = occupied;
    worker.getCurrentWorkingDirectory = () => occupied;
    let exit!: () => void;
    const exited = new Promise<void>(resolve => { exit = resolve; });
    vi.mocked(worker.execute).mockImplementation(() => new Promise(() => {}));
    vi.mocked(worker.waitForExit!).mockReturnValue(exited);
    const scope = manager.begin(parent);
    await scope.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Synthetic running worker' }, 'start');
    await expect(manager.assertExecutionSafe(occupied, 'other')).rejects.toThrow('may still write files');
    const closing = scope.close(true);
    try {
      await vi.waitFor(() => expect(worker.waitForExit).toHaveBeenCalled());
      await expect(manager.assertExecutionSafe(occupied, parent.thread.id)).rejects.toThrow('may still write files');
      await expect(manager.assertExecutionSafe(unrelated, 'other')).resolves.toBeUndefined();
    } finally { exit(); await closing; }
    await expect(manager.assertExecutionSafe(occupied, parent.thread.id)).resolves.toBeUndefined();
  });

  it('distinguishes unavailable evidence from observed writers without exposing storage details', async () => {
    const detail = path.join(home, 'synthetic-private-storage');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const check = vi.spyOn(DelegationOwnership.prototype, 'assertNoKnownForeignWriters').mockRejectedValue(new Error(detail));
    await expect(manager.assertExecutionSafe(home, parent.thread.id)).resolves.toBeUndefined();
    await expect(manager.assertExecutionSafe(home, 'other')).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0][0]).toContain('No worker exit was inferred');
    expect(warn.mock.calls[0][0]).not.toContain(home);
    check.mockRejectedValue(new ActiveDelegationWriterError(detail));
    const failure = manager.assertExecutionSafe(home, parent.thread.id);
    await expect(failure).rejects.toThrow('recorded native writer was detected');
    await expect(failure).rejects.not.toThrow(home);
  });

  it.each([
    ['kimi', KimiExecutor], ['opencode', OpenCodeExecutor], ['zcode', ZCodeExecutor],
  ] as const)('keeps %s thoughts out of worker final results and terminal card summaries', async (backend, Executor) => {
    parent.onProgress = vi.fn(() => true);
    parent.onTextProgress = vi.fn(() => true);
    factory.mockImplementation((_guard: DirectoryGuard, _config: unknown, cwd: string, threadId: string) => {
      let callbacks: AcpEventCallbacks;
      const transport: AcpTransport = {
        initialize: async () => ({}),
        newSession: async () => ({ sessionId: 'worker-output', configOptions: [] }),
        loadSession: async () => ({ configOptions: [] }),
        setConfigOption: async () => ({ configOptions: [] }),
        deleteSession: async () => {}, sendCancel: () => {}, destroy: () => {}, waitForExit: async () => {}, waitForManagedProcessGroupExit: async () => {},
        prompt: async () => {
          callbacks.onThoughtChunk?.({ type: 'text', text: 'PRIVATE_WORKER_REASONING' });
          callbacks.onTextChunk?.({ type: 'text', text: 'Public review result' });
          return { stopReason: 'end_turn' };
        },
      };
      return new Executor(guard, {
        initialWorkingDirectory: cwd, threadId, delegationWorker: true, sessionBaseDir: path.join(home, 'worker-sessions'),
        clientFactory: next => { callbacks = next; return backend === 'kimi' ? withKimiModes(transport) : transport; },
      });
    });
    const scope = manager.begin(parent);
    const task: any = await scope.invoke('remote_cli_delegate', { backend, objective: 'Review docs' }, 'start');
    const result = await scope.invoke('remote_cli_result', { taskId: task.taskId }, 'result');
    expect(result).toMatchObject({ state: 'succeeded', output: 'Public review result' });
    expect(parent.onProgress).toHaveBeenLastCalledWith(expect.objectContaining({
      phase: 'succeeded', summary: 'Public review result',
    }));
    expect(JSON.stringify(result)).not.toContain('PRIVATE_WORKER_REASONING');
    expect(JSON.stringify(vi.mocked(parent.onProgress).mock.calls)).not.toContain('PRIVATE_WORKER_REASONING');
    expect(JSON.stringify(vi.mocked(parent.onTextProgress).mock.calls)).not.toContain('PRIVATE_WORKER_REASONING');
  });

  it.each(DELEGATION_BACKENDS)('discovers same-backend %s workers and rejects read_only before reserving a lane', async backend => {
    parent.backend = backend;
    const scope = manager.begin(parent);
    const discovery = await scope.invoke('remote_cli_list_backends', {}, 'list') as { backends: BackendAvailability[] };
    expect(discovery.backends.find(item => item.backend === backend)).toMatchObject({
      installed: true, coordinator: true, worker: true, readOnly: false, authentication: 'unknown',
    });
    expect(discovery.backends.filter(item => item.backend !== backend).every(item => item.worker)).toBe(true);
    await expect(scope.invoke('remote_cli_delegate', { backend, objective: 'Inspect', mode: 'read_only' }, 'readonly'))
      .rejects.toThrow('Use inherit');
    expect(factory).not.toHaveBeenCalled();
    expect(parent.onToolUse).not.toHaveBeenCalled();
    expect(scope.hasTasks()).toBe(false);
    expect(scope.getLaunchRevision()).toBe(0);
    expect(manager.blocksWorkspace(home, 'other')).toBe(false);
    expect(fs.existsSync(path.join(home, '.remote-cli', 'delegation'))).toBe(false);
    const task: any = await scope.invoke('remote_cli_delegate', { backend, objective: 'Inspect without writing files', mode: 'inherit' }, 'retry');
    await expect(scope.invoke('remote_cli_result', { taskId: task.taskId }, 'result')).resolves.toMatchObject({ state: 'succeeded' });
  });

  it.each(DELEGATION_BACKENDS.flatMap(main => DELEGATION_BACKENDS.map(child => [main, child] as const)))
  ('returns a %s coordinator\'s %s child result without reusing the primary session', async (main, child) => {
    parent.backend = main;
    // Distinct synthetic values catch a lookup keyed by the coordinator instead of the worker.
    parent.thread.efforts = Object.fromEntries(DELEGATION_BACKENDS.map(backend => [backend, `${backend}-effort`]));
    const originalThread = JSON.stringify(parent.thread);
    const originalConfig = JSON.stringify(parent.config);
    const scope = manager.begin(parent);
    const started: any = await scope.invoke('remote_cli_delegate', { backend: child, objective: 'Review the patch' }, 'start');
    const result: any = await scope.invoke('remote_cli_result', { taskId: started.taskId }, 'result');
    expect(result).toMatchObject({ state: 'succeeded', output: 'review complete', backend: child });
    expect(factory.mock.calls[0][3]).toMatch(/^delegate-lane-/);
    expect(factory.mock.calls[0][3]).not.toBe(parent.thread.id);
    expect(factory.mock.calls[0][4]).toBe(parent.thread.models![child]);
    expect(factory.mock.calls[0][5]).toBe(parent.thread.efforts![child]);
    expect(factory.mock.calls[0][6]).toEqual({ lifecycleHooks: false, delegationWorker: true });
    if (child === 'claude' || child === 'codex') {
      expect(factory.mock.calls[0][1][child].sandbox).toEqual({ mode: 'danger-full-access' });
    }
    expect(worker.deleteThreadData).not.toHaveBeenCalled();
    expect(worker.resetContext).not.toHaveBeenCalled();
    expect(JSON.stringify(parent.thread)).toBe(originalThread);
    expect(JSON.stringify(parent.config)).toBe(originalConfig);
    expect(parent.onToolUse).toHaveBeenCalledTimes(1);
    expect(parent.onToolResult).toHaveBeenCalledTimes(1);
    const record = JSON.parse(fs.readFileSync(path.join(home, '.remote-cli', 'delegation', `${started.taskId}.json`), 'utf8'));
    expect(record).toMatchObject({ threadId: 'owner', parentMessageId: 'message-1', state: 'succeeded' });
  });

  it.each([true, false])('reports a retained AGY review lane and starts just one independent task (peer: %s)', async withPeer => {
    const identity = { threadId: parent.thread.id, workingDirectory: home, workspaceGeneration: 0, backend: 'agy' as const };
    const store = manager.laneStore;
    const { lane } = await store.acquire(identity, { parallelReview: true });
    const peer = withPeer && await store.acquire(identity, { parallelReview: true });
    const sessionId = 'aaaaaaaa-1111-4111-8111-111111111111';
    const sessions = path.join(home, '.remote-cli', 'agy-sessions');
    const selection = path.join(sessions, lane.executorThreadId + '.json');
    const histories = path.join(home, '.remote-cli', 'agy-homes', lane.executorThreadId, '.gemini', 'antigravity-cli', 'conversations');
    for (const directory of [sessions, histories]) fs.mkdirSync(directory, { recursive: true });
    const proof = JSON.stringify({ sessionId, policy: 'hook-denial-v1', settled: false, closed: true });
    fs.writeFileSync(selection, JSON.stringify({ id: sessionId, transport: 'acp', retired: false }));
    fs.writeFileSync(selection + '.worker-policy', proof);
    fs.writeFileSync(path.join(histories, sessionId + '.db'), 'synthetic database');
    await store.markRunning(lane.id);
    await store.captureNativeSession(lane.id, 0, await captureAgyDeletionTarget({
      sessionId, executorThreadId: lane.executorThreadId, home, cwd: home, command: 'synthetic-never-spawn',
    }));
    await store.markShutdownConfirmed(lane.id, 0, true);
    await store.markReady(lane.id);
    if (peer) await store.markReady(peer.lane.id);
    await store.clearContext(lane.id, 0, identity, async () => { expect(detachAgySelection(selection)).toBe(true); });
    const retained = await store.getLane(lane.id);
    const scope = manager.begin(parent);
    try {
      const task: any = await scope.invoke('remote_cli_delegate', {
        backend: 'agy', objective: 'Review once', parallelReview: true,
      }, 'start');
      await expect(scope.invoke('remote_cli_result', { taskId: task.taskId }, 'result'))
        .resolves.toMatchObject({ state: 'succeeded', backend: 'agy' });
      expect(factory).toHaveBeenCalledOnce();
      expect(worker.execute).toHaveBeenCalledOnce();
      expect(factory.mock.calls[0][3]).not.toBe(lane.executorThreadId);
      if (peer) expect(factory.mock.calls[0][3]).toBe(peer.lane.executorThreadId);
      expect(factory.mock.calls[0][6].agyAssignment).toBeUndefined();
      const destination = peer ? 'another ready AGY worker' : 'a fresh independent AGY worker';
      expect(parent.onNotice).toHaveBeenCalledWith(
        `AGY skipped cleared worker contexts with retained evidence (1). Using ${destination}. No earlier task was replayed.`);
      expect(await store.getLane(lane.id)).toEqual(retained);
      expect(fs.readFileSync(selection + '.worker-policy', 'utf8')).toBe(proof);
      expect(fs.existsSync(selection)).toBe(false);
    } finally { await scope.close(); }
  });

  it.each([true, false])('passes same-lane AGY recovery authority only after a confirmed shared group exit (%s)', async confirmed => {
    if (!confirmed) vi.mocked(worker.waitForManagedProcessGroupExit!).mockRejectedValue(new Error('Synthetic unconfirmed exit'));
    const sessionId = 'eeeeeeee-1111-4111-8111-111111111111';
    worker.observeNativeSessionCreation = vi.fn();
    vi.mocked(worker.execute).mockImplementationOnce(async () => {
      const executorThreadId = factory.mock.calls[0][3];
      const config = path.join(home, '.remote-cli');
      const pointers = path.join(config, 'agy-sessions');
      const histories = path.join(config, 'agy-homes', executorThreadId, '.gemini', 'antigravity-cli', 'conversations');
      for (const directory of [pointers, histories]) fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(path.join(pointers, executorThreadId + '.json'), JSON.stringify({ id: sessionId }));
      fs.writeFileSync(path.join(histories, sessionId + '.db'), 'synthetic database');
      const target = await captureAgyDeletionTarget({ sessionId, executorThreadId, home, cwd: home, command: 'agy' });
      await vi.mocked(worker.observeNativeSessionCreation!).mock.calls[0][0](target);
      return { success: false, error: 'Synthetic prior task failure' };
    });
    const scope = manager.begin(parent);
    try {
      for (const [index, state] of ['failed', 'succeeded', 'succeeded'].entries()) {
        const task: any = await scope.invoke('remote_cli_delegate', { backend: 'agy', objective: 'Objective ' + index }, 'start-' + index);
        await expect(scope.invoke('remote_cli_result', { taskId: task.taskId }, 'result-' + index)).resolves.toMatchObject({ state });
        expect(factory).toHaveBeenCalledTimes(index + 1);
        const [, , , lane, , , options] = factory.mock.calls[index];
        expect(lane).toBe(factory.mock.calls[0][3]);
        if (index === 0 || !confirmed) expect(options.agyAssignment).toBeUndefined();
        else expect(options.agyAssignment).toMatchObject({ generation: index, target: { executorThreadId: lane, sessionId } });
      }
    } finally { await scope.close(); }
  });

  it.each(['priority', null])('inherits the worker backend speed (%s) without changing coordinator preferences or native lanes', async speed => {
    parent.thread.speeds = { codex: speed };
    const scope = manager.begin(parent);
    const started: any = await scope.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Review synthetic changes' }, 'start-speed');
    expect(await scope.invoke('remote_cli_result', { taskId: started.taskId }, 'result-speed')).toMatchObject({ state: 'succeeded' });
    expect(factory.mock.calls[0][6]).toEqual({ lifecycleHooks: false, delegationWorker: true, speed });
    expect(parent.thread.speeds).toEqual({ codex: speed });
    expect(worker.resetContext).not.toHaveBeenCalled();
  });

  it('emits bounded nested progress instead of flat child tool cards when the parent supports it', async () => {
    const onProgress = vi.fn(() => true);
    parent.onProgress = onProgress;
    vi.mocked(worker.execute).mockImplementationOnce(async (_prompt, options) => {
      options.onToolUse?.({ id: 'read-1', name: 'Read', input: { file_path: 'README.md', payload: 'x'.repeat(100_000) } });
      options.onToolResult?.({ tool_use_id: 'read-1', content: 'x'.repeat(100_000), is_error: false });
      return { success: true, output: 'Review complete' };
    });

    const scope = manager.begin(parent);
    const task: any = await scope.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Review the README' }, 'start');
    await expect(scope.invoke('remote_cli_result', { taskId: task.taskId }, 'result')).resolves.toMatchObject({ state: 'succeeded' });

    expect(onProgress.mock.calls.map(([progress]) => progress.phase)).toEqual([
      'started', 'tool_use', 'tool_result', 'succeeded',
    ]);
    expect(onProgress.mock.calls[1][0].toolUse).toEqual({ id: 'read-1', name: 'Read', input: {} });
    expect(onProgress.mock.calls[2][0].toolResult).toEqual({ tool_use_id: 'read-1', content: '', is_error: false });
    expect(onProgress).toHaveBeenLastCalledWith(expect.objectContaining({
      taskId: task.taskId,
      backend: 'codex',
      phase: 'succeeded',
      summary: 'Review complete',
    }));
    expect(parent.onToolUse).not.toHaveBeenCalled();
    expect(parent.onToolResult).not.toHaveBeenCalled();
    expect(parent.onNotice).not.toHaveBeenCalled();
  });

  it.each(['claude', 'codex'] as const)('clears a same-backend %s worker without clearing the coordinator or sibling context', async backend => {
    parent.backend = backend;
    vi.stubEnv('HOME', home);
    try {
      parent.onProgress = vi.fn(() => true);
      const scope = manager.begin(parent);
      const task: any = await scope.invoke('remote_cli_delegate', { backend, objective: 'Review' }, 'launch');
      await scope.invoke('remote_cli_result', { taskId: task.taskId }, 'result');
      const progress = vi.mocked(parent.onProgress).mock.calls.at(-1)![0];
      const lane = (await manager.laneStore.lanesForThread(parent.thread.id, backend))[0];
      expect(progress.workerContext).toEqual({ laneId: lane.id, generation: 0 });
      const pointer = path.join(home, '.remote-cli', `${backend}-sessions`, `${lane.executorThreadId}.json`);
      fs.mkdirSync(path.dirname(pointer), { recursive: true });
      fs.writeFileSync(pointer, '{"threadId":"old-native-session"}');
      const coordinatorPointer = path.join(path.dirname(pointer), `${parent.thread.id}.json`);
      fs.writeFileSync(coordinatorPointer, '{"threadId":"coordinator-session"}');
      const other = await manager.laneStore.acquire({ threadId: parent.thread.id, backend: 'agy', workingDirectory: home, workspaceGeneration: 0 });
      await manager.laneStore.markReady(other.lane.id);
      await manager.resetWorkerContext(parent.thread, progress.workerContext!.laneId, progress.workerContext!.generation);
      expect(fs.existsSync(pointer)).toBe(false);
      expect(fs.readFileSync(coordinatorPointer, 'utf8')).toBe('{"threadId":"coordinator-session"}');
      expect((await manager.laneStore.lanesForThread(parent.thread.id)).map(entry => entry.id)).toContain(other.lane.id);
      expect(worker.execute).toHaveBeenCalledTimes(1);
      expect(worker.resetContext).not.toHaveBeenCalled();
      const second: any = await scope.invoke('remote_cli_delegate', { backend, objective: 'Continue with fresh context' }, 'next');
      await scope.invoke('remote_cli_result', { taskId: second.taskId }, 'next-result');
      expect(vi.mocked(parent.onProgress).mock.calls.at(-1)![0].workerContext).toEqual({ laneId: lane.id, generation: 2 });
      expect(worker.execute).toHaveBeenCalledTimes(2);
    } finally { vi.unstubAllEnvs(); }
  });

  it.each(['claude', 'codex'] as const)('protects a %s coordinator worker from historical cards through execution and confirmed exit', async backend => {
    parent.backend = backend;
    vi.stubEnv('HOME', home);
    let finishRun!: () => void;
    let confirmExit!: () => void;
    const runGate = new Promise<void>(resolve => { finishRun = resolve; });
    const exitGate = new Promise<void>(resolve => { confirmExit = resolve; });
    try {
      parent.onProgress = vi.fn(() => true);
      const scope = manager.begin(parent);
      const first: any = await scope.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Review' }, 'first');
      await scope.invoke('remote_cli_result', { taskId: first.taskId }, 'first-result');
      const historical = vi.mocked(parent.onProgress).mock.calls.at(-1)![0].workerContext!;
      let enteredRun!: () => void;
      let enteredExit!: () => void;
      const running = new Promise<void>(resolve => { enteredRun = resolve; });
      const stopping = new Promise<void>(resolve => { enteredExit = resolve; });
      vi.mocked(worker.execute).mockImplementationOnce(async () => {
        enteredRun(); await runGate; return { success: true, output: 'second result' };
      });
      vi.mocked(worker.waitForExit!).mockImplementationOnce(async () => { enteredExit(); await exitGate; });
      const second: any = await scope.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Continue review' }, 'second');
      await running;
      const lane = (await manager.laneStore.lanesForThread(parent.thread.id, 'codex'))[0];
      expect(lane).toMatchObject({ id: historical.laneId, state: 'running', contextGeneration: historical.generation + 1 });
      const pointer = path.join(home, '.remote-cli', 'codex-sessions', `${lane.executorThreadId}.json`);
      const activeSession = '{"threadId":"active-worker-session"}';
      fs.mkdirSync(path.dirname(pointer), { recursive: true });
      fs.writeFileSync(pointer, activeSession);
      const expectProtected = async () => {
        await expect(manager.resetWorkerContext(parent.thread, historical.laneId, historical.generation)).rejects.toThrow('has changed');
        await expect(manager.resetWorkerContext(parent.thread, lane.id, lane.contextGeneration!)).rejects.toThrow('active');
        expect(fs.readFileSync(pointer, 'utf8')).toBe(activeSession);
        expect(worker.resetContext).not.toHaveBeenCalled();
        expect(worker.abort).not.toHaveBeenCalled();
      };
      await expectProtected();
      finishRun();
      await stopping;
      await expectProtected();
      confirmExit();
      await expect(scope.invoke('remote_cli_result', { taskId: second.taskId }, 'second-result'))
        .resolves.toMatchObject({ state: 'succeeded', output: 'second result' });
      await expect(manager.resetWorkerContext(parent.thread, historical.laneId, historical.generation)).rejects.toThrow('has changed');
      expect(fs.readFileSync(pointer, 'utf8')).toBe(activeSession);
      await manager.resetWorkerContext(parent.thread, lane.id, lane.contextGeneration!);
      expect(fs.existsSync(pointer)).toBe(false);
      expect(worker.execute).toHaveBeenCalledTimes(2);
    } finally { finishRun(); confirmExit(); vi.unstubAllEnvs(); }
  });

  it('clears a worker whose parent selected a symlinked working directory', async () => {
    vi.stubEnv('HOME', home);
    try {
      const alias = path.join(home, 'alias');
      fs.symlinkSync(home, alias, 'dir');
      parent.cwd = alias;
      parent.thread.workingDirectory = alias;
      parent.onProgress = vi.fn(() => true);
      const scope = manager.begin(parent);
      const task: any = await scope.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Review' }, 'launch');
      await scope.invoke('remote_cli_result', { taskId: task.taskId }, 'result');
      const context = vi.mocked(parent.onProgress).mock.calls.at(-1)![0].workerContext!;
      const lane = (await manager.laneStore.lanesForThread(parent.thread.id))[0];
      expect(lane.workingDirectory).toBe(home);
      await expect(manager.resetWorkerContext(parent.thread, context.laneId, context.generation)).resolves.toBeUndefined();
      expect((await manager.laneStore.lanesForThread(parent.thread.id))[0]).toMatchObject({ id: lane.id, contextGeneration: 1 });
    } finally { vi.unstubAllEnvs(); }
  });

  it('freezes worker preferences, publishes native reports, and retains them after process cleanup', async () => {
    parent.onProgress = vi.fn(() => true);
    parent.onTextProgress = vi.fn(() => true);
    let metadata: ExecutorExecutionMetadata = { model: 'child-launch', modelSource: 'configured', reasoningEffort: 'low', effortSource: 'configured' };
    worker.getExecutionMetadata = vi.fn(() => metadata);
    vi.mocked(worker.execute).mockImplementationOnce(async (_prompt, options) => {
      metadata = { model: 'child-native', modelSource: 'reported', reasoningEffort: 'medium', effortSource: 'reported' };
      options.onDisplayText?.('Checking the patch');
      options.onToolUse?.({ id: 'read-1', name: 'Read', input: {} });
      metadata = { model: 'child-final', modelSource: 'reported', reasoningEffort: 'high', effortSource: 'reported' };
      return { success: true, output: 'Verified result' };
    });
    vi.mocked(worker.destroy).mockImplementation(async () => {
      metadata = { model: 'next-turn', modelSource: 'configured', reasoningEffort: 'low', effortSource: 'configured' };
    });
    const scope = manager.begin(parent);
    const task: any = await scope.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Review' }, 'start');
    const result: any = await scope.invoke('remote_cli_result', { taskId: task.taskId }, 'result');
    expect(result.executionMetadata).toEqual({ backend: 'codex', model: 'child-final', modelSource: 'reported', reasoningEffort: 'high', effortSource: 'reported' });
    expect(vi.mocked(parent.onProgress!).mock.calls[0][0].executionMetadata).toMatchObject({ model: 'child-launch', modelSource: 'configured' });
    expect(parent.onTextProgress).toHaveBeenCalledWith(expect.objectContaining({ executionMetadata: expect.objectContaining({ model: 'child-native', effortSource: 'reported' }) }));
    expect(parent.onProgress).toHaveBeenLastCalledWith(expect.objectContaining({ phase: 'succeeded', executionMetadata: result.executionMetadata }));
    result.executionMetadata.model = 'tampered-result';
    expect(scope.getRetainedResults()[0].executionMetadata?.model).toBe('child-final');
    expect(JSON.stringify(vi.mocked(parent.onProgress!).mock.calls)).not.toContain('claude-model');
  });

  it.each(['error', 'cancel'])('retains the last worker report when an execution ends with %s', async ending => {
    parent.onProgress = vi.fn(() => true);
    let metadata: ExecutorExecutionMetadata = { model: 'selected-worker', modelSource: 'configured', effortSource: 'default' };
    worker.getExecutionMetadata = () => metadata;
    vi.mocked(worker.execute).mockImplementationOnce(() => {
      metadata = { model: 'confirmed-worker', modelSource: 'reported', reasoningEffort: 'high', effortSource: 'reported' };
      if (ending === 'error') throw new Error('Synthetic worker error');
      return new Promise(() => undefined);
    });
    vi.mocked(worker.destroy).mockImplementation(async () => { metadata = { modelSource: 'default', effortSource: 'default' }; });
    const scope = manager.begin(parent);
    const task: any = await scope.invoke('remote_cli_delegate', { backend: 'agy', objective: 'Review' }, 'start');
    const result: any = ending === 'cancel'
      ? await scope.invoke('remote_cli_cancel', { taskId: task.taskId }, 'cancel')
      : await scope.invoke('remote_cli_result', { taskId: task.taskId }, 'result');
    expect(result).toMatchObject({ state: ending === 'cancel' ? 'cancelled' : 'failed',
      executionMetadata: { backend: 'agy', model: 'confirmed-worker', reasoningEffort: 'high', modelSource: 'reported' } });
    expect(parent.onProgress).toHaveBeenLastCalledWith(expect.objectContaining({ executionMetadata: result.executionMetadata }));
  });

  it('does not fail a worker or invent coordinator settings when its metadata getter fails', async () => {
    parent.onProgress = vi.fn(() => true);
    worker.getExecutionMetadata = () => { throw new Error('Synthetic unavailable metadata'); };
    const scope = manager.begin(parent);
    const task: any = await scope.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Review' }, 'start');
    const result: any = await scope.invoke('remote_cli_result', { taskId: task.taskId }, 'result');
    expect(result.state).toBe('succeeded');
    expect(result).not.toHaveProperty('executionMetadata');
    expect(vi.mocked(parent.onProgress!).mock.calls.every(([progress]) => progress.executionMetadata === undefined)).toBe(true);
  });

  it('coalesces public activity separately from text, keeps the terminal snapshot and cancels delayed events', async () => {
    vi.useFakeTimers();
    parent.onProgress = vi.fn(() => true);
    parent.onActivityProgress = vi.fn(() => true);
    let finish!: (result: ExecuteResult) => void;
    let options!: ExecuteOptions;
    vi.mocked(worker.execute).mockImplementation((_prompt, received) => {
      options = received;
      return new Promise(resolve => { finish = resolve; });
    });
    try {
      const scope = manager.begin(parent);
      const task: any = await scope.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Review' }, 'start');
      await vi.waitFor(() => expect(options).toBeDefined());
      options.onStream?.('PRIVATE_STREAM_REASONING');
      options.onActivity?.({ source: 'reasoning_summary', text: 'Inspecting the adapter' });
      options.onActivity?.({ source: 'plan', text: 'Verify timer cancellation' });
      await vi.advanceTimersByTimeAsync(2_500);
      expect(parent.onActivityProgress).toHaveBeenCalledOnce();
      expect(parent.onActivityProgress).toHaveBeenCalledWith(expect.objectContaining({
        taskId: task.taskId, phase: 'text', activity: { source: 'plan', text: 'Verify timer cancellation' },
      }));
      options.onActivity?.({ source: 'plan', text: 'Verify timer cancellation' });
      await vi.advanceTimersByTimeAsync(2_500);
      expect(parent.onActivityProgress).toHaveBeenCalledOnce();
      options.onActivity?.({ source: 'tool', text: 'Using Read' });
      finish({ success: true, output: 'Independent review complete' });
      const result = await scope.invoke('remote_cli_result', { taskId: task.taskId }, 'result');
      expect(result).toMatchObject({ output: 'Independent review complete' });
      expect(result).not.toHaveProperty('activity');
      expect(parent.onProgress).toHaveBeenLastCalledWith(expect.objectContaining({ phase: 'succeeded',
        activity: { source: 'tool', text: 'Using Read' }, summary: 'Independent review complete' }));
      options.onActivity?.({ source: 'plan', text: 'Late update' });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(parent.onActivityProgress).toHaveBeenCalledOnce();
      expect(JSON.stringify(vi.mocked(parent.onActivityProgress).mock.calls)).not.toContain('PRIVATE_STREAM_REASONING');
    } finally { vi.useRealTimers(); }
  });

  it('does not extend worker liveness for public activity snapshots', async () => {
    vi.useFakeTimers();
    parent.onActivityProgress = vi.fn(() => true);
    manager = new DelegationManager(guard, factory as any, new BackendRegistry(async () => '1.0'), new DelegationStore(), 3_000);
    let options!: ExecuteOptions;
    vi.mocked(worker.execute).mockImplementation((_prompt, received) => {
      options = received;
      return new Promise(() => undefined);
    });
    try {
      const scope = manager.begin(parent);
      const task: any = await scope.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Wait' }, 'start');
      await vi.waitFor(() => expect(options).toBeDefined());
      for (let index = 0; index < 3; index++) {
        options.onActivity?.({ source: 'public_text', text: `Working ${index}` });
        await vi.advanceTimersByTimeAsync(1_000);
      }
      await expect(scope.invoke('remote_cli_result', { taskId: task.taskId }, 'result')).resolves.toMatchObject({ state: 'timed_out' });
      expect(worker.abort).toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it('keeps activity behind input requests and omits the field without negotiation', async () => {
    parent.onProgress = vi.fn(() => true);
    parent.onActivityProgress = vi.fn(() => true);
    let waiting = true;
    worker.isWaitingInput = () => waiting;
    vi.mocked(worker.execute).mockImplementation(async (_prompt, options) => {
      options.onActivity?.({ source: 'public_text', text: 'Must not replace input' });
      options.onStream?.('Choose A or B');
      await Promise.resolve();
      waiting = false;
      return { success: true };
    });
    const scope = manager.begin(parent);
    const task: any = await scope.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Ask' }, 'start');
    await scope.invoke('remote_cli_result', { taskId: task.taskId }, 'result');
    expect(parent.onProgress).toHaveBeenCalledWith(expect.objectContaining({ phase: 'waiting_input' }));
    expect(parent.onActivityProgress).not.toHaveBeenCalled();
    parent.onActivityProgress = undefined;
    vi.mocked(worker.execute).mockImplementation(async (_prompt, options) => {
      options.onActivity?.({ source: 'plan', text: 'Unnegotiated' });
      return { success: true };
    });
    const other: any = await scope.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Old peer' }, 'next');
    await scope.invoke('remote_cli_result', { taskId: other.taskId }, 'other-result');
    expect(vi.mocked(parent.onProgress).mock.calls.every(([value]) => value.activity === undefined)).toBe(true);
  });

  it('resumes post-input text and activity without requiring another tool call', async () => {
    vi.useFakeTimers();
    parent.onProgress = vi.fn(() => true);
    parent.onActivityProgress = vi.fn(() => true);
    parent.onTextProgress = vi.fn(() => true);
    let waiting = true;
    worker.isWaitingInput = () => waiting;
    let options: ExecuteOptions;
    let finish: (result: ExecuteResult) => void;
    vi.mocked(worker.execute).mockImplementation((_prompt, value) => {
      options = value;
      return new Promise(resolve => { finish = resolve; });
    });
    const scope = manager.begin(parent);
    try {
      const task: any = await scope.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Ask and continue' }, 'start');
      await vi.waitFor(() => expect(worker.execute).toHaveBeenCalled());
      options!.onStream?.('Choose A or B');
      await Promise.resolve();
      options!.onActivity?.({ source: 'public_text', text: 'Still waiting' });
      await vi.advanceTimersByTimeAsync(2500);
      expect(parent.onActivityProgress).not.toHaveBeenCalled();

      waiting = false;
      options!.onApprovalResolved?.('approval-1', 'approved');
      await vi.advanceTimersByTimeAsync(2500);
      expect(parent.onApprovalResolved).toHaveBeenCalledWith('approval-1', 'approved');
      expect(parent.onActivityProgress).toHaveBeenLastCalledWith(expect.objectContaining({
        phase: 'text', waitingForInput: false, activity: { source: 'state', text: 'Working' },
      }));
      options!.onActivity?.({ source: 'public_text', text: 'Continuing with your choice' });
      options!.onDisplayText?.('Public explanation after the answer');
      await vi.advanceTimersByTimeAsync(2500);
      expect(parent.onActivityProgress).toHaveBeenLastCalledWith(expect.objectContaining({
        phase: 'text', waitingForInput: false, activity: { source: 'public_text', text: 'Continuing with your choice' },
      }));
      expect(parent.onTextProgress).toHaveBeenLastCalledWith(expect.objectContaining({ phase: 'text', waitingForInput: false }));
      expect(parent.onToolUse).not.toHaveBeenCalled();

      waiting = true;
      options!.onStream?.('Choose A or B');
      await Promise.resolve();
      expect(vi.mocked(parent.onProgress).mock.calls.filter(([value]) => value.phase === 'waiting_input')).toHaveLength(2);
      finish!({ success: true, output: 'Done' });
      await scope.invoke('remote_cli_result', { taskId: task.taskId }, 'result');
    } finally {
      await scope.close();
      vi.useRealTimers();
    }
  });

  it('buffers worker text as display-only nested progress without treating it as task activity', async () => {
    vi.useFakeTimers();
    const onTextProgress = vi.fn(() => true);
    parent.onProgress = vi.fn(() => true);
    parent.onTextProgress = onTextProgress;
    let finish!: (result: ExecuteResult) => void;
    let options!: ExecuteOptions;
    vi.mocked(worker.execute).mockImplementation((_prompt, receivedOptions) => {
      options = receivedOptions;
      return new Promise(resolve => { finish = resolve; });
    });

    try {
      const scope = manager.begin(parent);
      const task: any = await scope.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Review the README' }, 'start');
      await vi.waitFor(() => expect(options).toBeDefined());
      options.onStream?.('Private reasoning must not appear.');
      options.onDisplayText?.('First bounded worker update.');
      await Promise.resolve();
      expect(onTextProgress).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(2_500);
      expect(onTextProgress).toHaveBeenCalledWith(expect.objectContaining({
        taskId: task.taskId,
        backend: 'codex',
        phase: 'text',
        latestText: 'First bounded worker update.',
      }));
      expect(JSON.stringify(onTextProgress.mock.calls)).not.toContain('Private reasoning');
      expect(parent.onProgress).not.toHaveBeenCalledWith(expect.objectContaining({ phase: 'text' }));

      options.onDisplayText?.('\n\n## Checking evidence\n- Still reading');
      await vi.advanceTimersByTimeAsync(2_500);
      expect(onTextProgress).toHaveBeenLastCalledWith(expect.objectContaining({
        latestText: 'First bounded worker update.\n\n## Checking evidence\n- Still reading',
      }));
      options.onDisplayText?.(' the next file');
      await vi.advanceTimersByTimeAsync(2_500);
      expect(onTextProgress).toHaveBeenLastCalledWith(expect.objectContaining({
        latestText: 'First bounded worker update.\n\n## Checking evidence\n- Still reading the next file',
      }));

      finish({ success: true, output: 'Review complete' });
      await expect(scope.invoke('remote_cli_result', { taskId: task.taskId }, 'result')).resolves.toMatchObject({ state: 'succeeded' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('flushes display text before a following tool event in the same event turn', async () => {
    vi.useFakeTimers();
    const progressOrder: string[] = [];
    const onTextProgress = vi.fn(() => {
      progressOrder.push('text');
      return true;
    });
    parent.onProgress = vi.fn(progress => {
      progressOrder.push(progress.phase);
      return true;
    });
    parent.onTextProgress = onTextProgress;
    let finish!: (result: ExecuteResult) => void;
    let options!: ExecuteOptions;
    vi.mocked(worker.execute).mockImplementation((_prompt, receivedOptions) => {
      options = receivedOptions;
      return new Promise(resolve => { finish = resolve; });
    });

    try {
      const scope = manager.begin(parent);
      const task: any = await scope.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Inspect' }, 'start');
      await vi.waitFor(() => expect(options).toBeDefined());
      progressOrder.length = 0;
      onTextProgress.mockClear();
      vi.mocked(parent.onProgress).mockClear();

      options.onStream?.('Private reasoning must not appear.');
      options.onDisplayText?.('First bounded worker update.');
      options.onToolUse?.({ id: 'tool-1', name: 'Read', input: {} });
      expect(onTextProgress).toHaveBeenCalledWith(expect.objectContaining({
        taskId: task.taskId,
        phase: 'text',
        latestText: 'First bounded worker update.',
      }));
      expect(parent.onProgress).toHaveBeenCalledWith(expect.objectContaining({ phase: 'tool_use' }));
      expect(progressOrder).toEqual(['text', 'tool_use']);
      await Promise.resolve();
      expect(JSON.stringify(onTextProgress.mock.calls)).not.toContain('Private reasoning');

      progressOrder.length = 0;
      onTextProgress.mockClear();
      vi.mocked(parent.onProgress).mockClear();
      options.onDisplayText?.('Second bounded worker update.');
      options.onToolResult?.({ tool_use_id: 'tool-1', content: '', is_error: false });
      expect(onTextProgress).toHaveBeenLastCalledWith(expect.objectContaining({
        taskId: task.taskId,
        phase: 'text',
        latestText: 'Second bounded worker update.',
      }));
      expect(parent.onProgress).toHaveBeenCalledWith(expect.objectContaining({ phase: 'tool_result' }));
      expect(progressOrder).toEqual(['text', 'tool_result']);

      finish({ success: true, output: 'Done' });
      await scope.invoke('remote_cli_result', { taskId: task.taskId }, 'result');
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries later display text after a transient delivery failure', async () => {
    vi.useFakeTimers();
    const onTextProgress = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
    parent.onProgress = vi.fn(() => true);
    parent.onTextProgress = onTextProgress;
    let finish!: (result: ExecuteResult) => void;
    let options!: ExecuteOptions;
    vi.mocked(worker.execute).mockImplementation((_prompt, receivedOptions) => {
      options = receivedOptions;
      return new Promise(resolve => { finish = resolve; });
    });

    try {
      const scope = manager.begin(parent);
      const task: any = await scope.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Inspect' }, 'start');
      await vi.waitFor(() => expect(options).toBeDefined());
      options.onDisplayText?.('First update.');
      await vi.advanceTimersByTimeAsync(DELEGATION_TEXT_PROGRESS.flushMs);
      options.onDisplayText?.(' Second update.');
      await vi.advanceTimersByTimeAsync(DELEGATION_TEXT_PROGRESS.flushMs);
      expect(onTextProgress).toHaveBeenCalledTimes(2);
      expect(onTextProgress).toHaveBeenLastCalledWith(expect.objectContaining({ latestText: 'First update. Second update.' }));

      finish({ success: true, output: 'Done' });
      await scope.invoke('remote_cli_result', { taskId: task.taskId }, 'result');
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses the legacy Claude model when no per-backend model is saved', async () => {
    parent.backend = 'codex';
    parent.thread.model = 'legacy-claude-model';
    delete parent.thread.models?.claude;
    const scope = manager.begin(parent);
    const started: any = await scope.invoke('remote_cli_delegate', { backend: 'claude', objective: 'Review' }, 'start');
    await scope.invoke('remote_cli_result', { taskId: started.taskId }, 'result');
    expect(factory.mock.calls[0][4]).toBe('legacy-claude-model');
  });

  it('retains completed results until a coordinator execution successfully consumes them', async () => {
    let finish!: (result: ExecuteResult) => void;
    vi.mocked(worker.execute).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const scope = manager.begin(parent);
    expect(scope.hasTasks()).toBe(false);
    const task: any = await scope.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Inspect' }, 'start');
    expect(scope.hasTasks()).toBe(true);
    await expect(scope.invoke('remote_cli_result', { taskId: task.taskId, waitSeconds: 0 }, 'poll'))
      .resolves.toMatchObject({ state: 'running' });
    expect(scope.hasPendingResults()).toBe(true);
    await vi.waitFor(() => expect(worker.execute).toHaveBeenCalled());
    finish({ success: true, output: 'Terminal result' });
    expect(scope.hasPendingResults()).toBe(true);
    // Worker output precedes exit, lane persistence and final metadata pruning.
    // Join the terminal receipt instead of giving that I/O a one-second poll.
    await expect(scope.collectPendingResults()).resolves.toEqual([
      expect.objectContaining({ taskId: task.taskId, state: 'succeeded', output: 'Terminal result' }),
    ]);
    expect(parent.onNotice).toHaveBeenCalledWith(expect.stringContaining('Completed'));
    expect(parent.onNotice).toHaveBeenCalledOnce();
    expect(scope.hasPendingResults()).toBe(true);
    scope.beginExecution([task.taskId]);
    expect(scope.hasPendingResults()).toBe(false);
    expect(scope.getRetainedResults()).toHaveLength(1);
    scope.finishExecution(false);
    expect(scope.hasPendingResults()).toBe(true);
    scope.beginExecution();
    await scope.invoke('remote_cli_result', { taskId: task.taskId }, 'receive');
    expect(scope.hasPendingResults()).toBe(false);
    expect(scope.getRetainedResults()).toHaveLength(1);
    scope.finishExecution(true);
    expect(scope.getRetainedResults()).toEqual([]);
    await expect(scope.collectPendingResults()).resolves.toEqual([]);
  });

  it('holds completion notices and receipts until final metadata pruning settles', async () => {
    let entered!: () => void, release!: () => void;
    const pruning = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const prune = manager.store.prune.bind(manager.store);
    vi.spyOn(manager.store, 'prune').mockImplementation(async () => { entered(); await gate; await prune(); });
    const scope = manager.begin(parent);
    const task: any = await scope.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Inspect' }, 'start');
    let settled = false;
    const receipt = scope.collectPendingResults().then(value => { settled = true; return value; });
    try {
      await pruning;
      expect(worker.destroy).toHaveBeenCalledOnce();
      expect(parent.onNotice).not.toHaveBeenCalled();
      expect(settled).toBe(false); expect(scope.hasPendingResults()).toBe(true);
    } finally { release(); await receipt; }
    expect(await receipt).toEqual([expect.objectContaining({ taskId: task.taskId, state: 'succeeded' })]);
    expect(parent.onNotice).toHaveBeenCalledOnce();
    expect(parent.onNotice).toHaveBeenCalledWith(expect.stringContaining('Completed'));
    expect(scope.hasPendingResults()).toBe(true);
  });

  it('includes an in-flight launch in the completion barrier before any worker exists', async () => {
    let discover!: (version: string) => void;
    let finish!: (result: ExecuteResult) => void;
    manager = new DelegationManager(guard, factory as any, new BackendRegistry(() => new Promise(resolve => { discover = resolve; })));
    vi.mocked(worker.execute).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const scope = manager.begin(parent);
    const launch = scope.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Inspect' }, 'start');
    const collected = scope.collectPendingResults();
    expect(scope.hasPendingResults()).toBe(true);
    expect(scope.getLaunchRevision()).toBe(1);
    expect(factory).not.toHaveBeenCalled();
    discover('1.0');
    await launch;
    expect(scope.hasPendingResults()).toBe(true);
    await vi.waitFor(() => expect(worker.execute).toHaveBeenCalled());
    finish({ success: true, output: 'Launched before the barrier' });
    await expect(collected).resolves.toEqual([
      expect.objectContaining({ state: 'succeeded', output: 'Launched before the barrier' }),
    ]);
  });

  it('does not acknowledge a late tool response as part of a later coordinator execution', async () => {
    let finish!: (result: ExecuteResult) => void;
    vi.mocked(worker.execute).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const scope = manager.begin(parent);
    const task: any = await scope.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Inspect' }, 'start');
    const response = scope.invoke('remote_cli_result', { taskId: task.taskId }, 'pending-result');
    scope.finishExecution(true);
    scope.beginExecution();
    await vi.waitFor(() => expect(worker.execute).toHaveBeenCalled());
    finish({ success: true, output: 'Late worker result' });
    await response;
    scope.finishExecution(true);
    expect(scope.hasPendingResults()).toBe(true);
    expect(scope.getRetainedResults()).toEqual([
      expect.objectContaining({ taskId: task.taskId, output: 'Late worker result' }),
    ]);
  });

  it('bounds the aggregate continuation while retaining every task status and the full tool result', async () => {
    const output = `Review context\n${'"\\\n'.repeat(6000)}\nVerified conclusion`;
    vi.mocked(worker.execute).mockResolvedValue({ success: true, output });
    const scope = manager.begin(parent);
    const ids: string[] = [];
    for (let index = 0; index < 12; index++) {
      const task: any = await scope.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Inspect' }, `start-${index}`);
      ids.push(task.taskId);
      // Collection retains receipts; only successful coordinator consumption
      // may remove them. Await finalization before counting terminal notices.
      expect((await scope.collectPendingResults()).map(result => result.taskId)).toEqual(ids);
      expect(parent.onNotice).toHaveBeenCalledTimes(index + 1);
    }
    const results = await scope.collectPendingResults();
    expect(results.map(result => result.taskId)).toEqual(ids);
    expect(results.every(result => result.state === 'succeeded' && result.truncated)).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(results))).toBeLessThanOrEqual(64 * 1024);
    for (const result of results) {
      expect(result.output).toMatch(/^Review context\n/);
      expect(result.output).toMatch(/\nVerified conclusion$/);
    }
    await expect(scope.invoke('remote_cli_result', { taskId: ids[0] }, 'full'))
      .resolves.toMatchObject({ output, truncated: false });
  });

  it('finishes the completion barrier when task metadata pruning stalls after confirmed worker exit', async () => {
    const store = new DelegationStore();
    vi.spyOn(store, 'prune').mockImplementation(() => new Promise(() => undefined));
    // Real lane persistence must settle under parallel load; only pruning is intentionally stalled.
    manager = new DelegationManager(guard, factory as any, new BackendRegistry(async () => '1.0'), store, 1000, 500);
    const scope = manager.begin(parent);
    await scope.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Inspect' }, 'start');
    await expect(scope.collectPendingResults()).resolves.toEqual([expect.objectContaining({ state: 'succeeded' })]);
    expect(manager.blocksWorkspace(home, 'other')).toBe(false);
  });

  it('does not launch a worker when its initial task record cannot be persisted', async () => {
    const store = new DelegationStore(path.join(home, 'failed-records'));
    vi.spyOn(store, 'write').mockRejectedValue(new Error('Disk is full'));
    manager = new DelegationManager(guard, factory as any, new BackendRegistry(async () => '1.0'), store);
    const scope = manager.begin(parent);
    await expect(scope.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Edit files' }, 'start'))
      .rejects.toThrow('Disk is full');
    expect(factory).not.toHaveBeenCalled();
    expect(manager.blocksWorkspace(home, 'other')).toBe(false);
  });

  it('records a terminal failure when durable worker lane storage fails', async () => {
    const store = new DelegationStore();
    const laneStore = new DelegatedWorkerSessionStore(path.join(home, '.remote-cli', 'delegation-workers'));
    vi.spyOn(laneStore, 'acquire').mockRejectedValue(new Error('Lane disk is full'));
    manager = new DelegationManager(guard, factory as any, new BackendRegistry(async () => '1.0'),
      store, 1000, 10_000, laneStore);
    const scope = manager.begin(parent);

    const task: any = await scope.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Inspect' }, 'start');
    expect(task).toMatchObject({ state: 'failed', error: 'Lane disk is full' });
    await expect(scope.invoke('remote_cli_result', { taskId: task.taskId }, 'result'))
      .resolves.toMatchObject({ state: 'failed', error: 'Lane disk is full' });

    const files = fs.readdirSync(path.join(home, '.remote-cli', 'delegation'));
    expect(files).toHaveLength(1);
    const record = JSON.parse(fs.readFileSync(path.join(home, '.remote-cli', 'delegation', files[0]), 'utf8'));
    expect(record).toMatchObject({ state: 'failed', error: 'Lane disk is full' });
    expect(typeof record.finishedAt).toBe('number');
    expect(factory).not.toHaveBeenCalled();
    expect(manager.blocksWorkspace(home, 'other')).toBe(false);
  });

  it('releases the workspace when worker construction fails before a process is created', async () => {
    factory.mockImplementation(() => { throw new Error('Worker construction failed'); });
    const scope = manager.begin(parent);
    const task: any = await scope.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Inspect' }, 'start');
    await expect(scope.invoke('remote_cli_result', { taskId: task.taskId }, 'result')).resolves.toMatchObject({
      state: 'failed', error: 'Worker construction failed',
    });
    expect(manager.blocksWorkspace(home, 'other')).toBe(false);
    await expect(manager.laneStore.lanesForThread(parent.thread.id, 'codex')).resolves.toEqual([]);
  });

  it('discards a reserved lane when cancellation wins before worker construction', async () => {
    const laneStore = new DelegatedWorkerSessionStore(path.join(home, '.remote-cli', 'delegation-workers'));
    const acquireLane = laneStore.acquire.bind(laneStore);
    let acquired!: () => void;
    let release!: () => void;
    const acquisitionStarted = new Promise<void>(resolve => { acquired = resolve; });
    const releaseAcquisition = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(laneStore, 'acquire').mockImplementation(async identity => {
      const lane = await acquireLane(identity);
      acquired();
      await releaseAcquisition;
      return lane;
    });
    manager = new DelegationManager(guard, factory as any, new BackendRegistry(async () => '1.0'),
      new DelegationStore(), 1000, 10_000, laneStore);
    const scope = manager.begin(parent);
    const launch = scope.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Inspect' }, 'start');
    await acquisitionStarted;
    const close = scope.close();
    release();
    await Promise.all([launch, close]);

    expect(factory).not.toHaveBeenCalled();
    expect(manager.blocksWorkspace(home, 'other')).toBe(false);
    await expect(laneStore.lanesForThread(parent.thread.id, 'codex')).resolves.toEqual([]);
  });

  it('deduplicates a replayed call and rejects a reused ID with changed arguments', async () => {
    const scope = manager.begin(parent);
    const args = { backend: 'codex', objective: 'Inspect' };
    const [first, replay] = await Promise.all([
      scope.invoke('remote_cli_delegate', args, 'same'), scope.invoke('remote_cli_delegate', args, 'same'),
    ]);
    expect(first).toEqual(replay);
    expect(factory).toHaveBeenCalledTimes(1);
    await expect(scope.invoke('remote_cli_delegate', { ...args, objective: 'Different' }, 'same')).rejects.toThrow('reused');
  });

  it('cancels and cleans up a running worker before releasing the parent', async () => {
    let finish!: (result: ExecuteResult) => void;
    vi.mocked(worker.execute).mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    vi.mocked(worker.abort).mockImplementation(async () => { finish({ success: false, error: 'Aborted' }); return true; });
    const scope = manager.begin(parent);
    const task: any = await scope.invoke('remote_cli_delegate', { backend: 'pi', objective: 'Wait' }, 'start');
    await manager.cancelThread(parent.thread.id);
    expect(worker.abort).toHaveBeenCalledTimes(1);
    expect(worker.destroy).toHaveBeenCalledTimes(1);
    expect(parent.onToolResult).not.toHaveBeenCalled();
    expect(parent.onNotice).not.toHaveBeenCalled();
    await expect(scope.invoke('remote_cli_list_backends', {}, 'late')).rejects.toThrow('ended');
    const next = manager.begin(parent);
    await next.close();
  });

  it('does not launch work after the parent is cancelled during discovery', async () => {
    let finish!: (value: string) => void;
    manager = new DelegationManager(guard, factory as any, new BackendRegistry(() => new Promise(resolve => { finish = resolve; })));
    const scope = manager.begin(parent);
    const starting = scope.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Inspect' }, 'start');
    const failure = expect(starting).rejects.toThrow('ended');
    await scope.close();
    finish('1.0');
    await failure;
    expect(factory).not.toHaveBeenCalled();
  });

  it('reports a deleted working directory instead of a raw filesystem error and registers no scope', () => {
    fs.rmSync(home, { recursive: true, force: true });

    expect(() => manager.begin(parent)).toThrow('Working directory no longer exists');

    // No scope may survive the failure: a registered scope would reject every
    // later delegation turn on this thread until the CLI restarts.
    fs.mkdirSync(home, { recursive: true });
    const scope = manager.begin(parent);
    expect(scope.hasTasks()).toBe(false);
  });

  it('does not leak results or cancellation across parent requests', async () => {
    const first = manager.begin(parent);
    const task: any = await first.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Inspect' }, 'start');
    const other = manager.begin({ ...parent, thread: { ...parent.thread, id: 'other' }, messageId: 'other-message' });
    await expect(other.invoke('remote_cli_result', { taskId: task.taskId }, 'read')).rejects.toThrow('does not belong');
    await expect(other.invoke('remote_cli_cancel', { taskId: task.taskId }, 'cancel')).rejects.toThrow('does not belong');
  });

  it('routes approvals to the child executor and does not offer persistent child grants', async () => {
    parent.backend = 'codex';
    vi.mocked(worker.execute).mockImplementation(async (_, options) => {
      options.onApprovalRequest?.({ requestId: 'permission', kind: 'command', description: 'Write outside workspace', canRemember: true });
      options.onApprovalResolved?.('permission', 'denied');
      return { success: false, error: 'Denied' };
    });
    const scope = manager.begin(parent);
    const task: any = await scope.invoke('remote_cli_delegate', { backend: 'claude', objective: 'Inspect' }, 'start');
    await scope.invoke('remote_cli_result', { taskId: task.taskId }, 'result');
    expect(parent.onApproval).toHaveBeenCalledWith(expect.objectContaining({ canRemember: false }), worker);
    expect(parent.onApprovalResolved).toHaveBeenCalledWith('permission', 'denied');
  });

  it.each(['x', '\u{1f680}'])('retains terminal summaries beyond the former 1000-byte limit: %s', async character => {
    const output = `## Review\n${character.repeat(character === 'x' ? 1500 : 700)}\nVerified conclusion`;
    parent.onProgress = vi.fn(() => true);
    vi.mocked(worker.execute).mockResolvedValueOnce({ success: true, output });
    const scope = manager.begin(parent);
    const task: any = await scope.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Inspect' }, 'start');
    await scope.invoke('remote_cli_result', { taskId: task.taskId }, 'read');
    expect(parent.onProgress).toHaveBeenLastCalledWith(expect.objectContaining({ summary: output }));
    expect(DELEGATION_LIMITS.summaryBytes).toBe(4096);
  });

  it.each([undefined, 'invalid', '1.6.166', '1.6.167-rc.1', '1.6.167', '1.6.167+build', '1.7.0'])
  ('negotiates head/tail summary bounds from the current Router version: %s', async routerVersion => {
    parent.routerVersion = routerVersion === undefined ? undefined : () => routerVersion;
    parent.onProgress = vi.fn(() => true);
    vi.mocked(worker.execute).mockResolvedValueOnce({ success: true, output: `Review context\n${'x'.repeat(5000)}\nVerified conclusion` });
    const scope = manager.begin(parent);
    const task: any = await scope.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Inspect' }, 'start');
    await scope.invoke('remote_cli_result', { taskId: task.taskId }, 'read');
    const summary = vi.mocked(parent.onProgress).mock.calls.at(-1)![0].summary!;
    const extended = ['1.6.167', '1.6.167+build', '1.7.0'].includes(routerVersion!);
    expect(Buffer.byteLength(summary)).toBe(extended ? 4096 : 1000);
    expect(summary).toMatch(/^Review context\n/);
    expect(summary).toMatch(/\nVerified conclusion$/);
  });

  it.each(['1.6.166', undefined])('rechecks the summary budget when a worker outlives a Router reconnect: %s', async nextVersion => {
    let routerVersion: string | undefined = '1.6.167';
    parent.routerVersion = () => routerVersion;
    parent.onProgress = vi.fn(() => true);
    let finish!: (result: ExecuteResult) => void;
    vi.mocked(worker.execute).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const scope = manager.begin(parent);
    const task: any = await scope.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Inspect' }, 'start');
    routerVersion = nextVersion;
    finish({ success: true, output: `${'x'.repeat(5000)}\nVerified conclusion` });
    await scope.invoke('remote_cli_result', { taskId: task.taskId }, 'read');
    const summary = vi.mocked(parent.onProgress).mock.calls.at(-1)![0].summary!;
    expect(Buffer.byteLength(summary)).toBe(1000);
    expect(summary).toMatch(/\nVerified conclusion$/);
  });

  it.each([true, false])('bounds final output without losing the conclusion or changing success=%s', async success => {
    parent.onProgress = vi.fn(() => false);
    vi.mocked(worker.execute).mockResolvedValueOnce({ success,
      output: `Review context\n${'\u{1f680}'.repeat(100000)}\nVerified conclusion`,
      error: success ? undefined : 'Failed' });
    const scope = manager.begin(parent);
    const task: any = await scope.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Inspect' }, 'first');
    const result: any = await scope.invoke('remote_cli_result', { taskId: task.taskId }, 'read');
    expect(result).toMatchObject({ state: success ? 'succeeded' : 'failed', truncated: true });
    expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(32 * 1024);
    expect(result.output).toMatch(/^Review context\n/);
    expect(result.output).toContain('[Output truncated]');
    expect(result.output).toMatch(/\nVerified conclusion$/);
    expect(result.output).not.toContain('\ufffd');
    const terminal = vi.mocked(parent.onProgress).mock.calls.at(-1)![0];
    expect(Buffer.byteLength(terminal.summary!)).toBeLessThanOrEqual(4096);
    expect(Buffer.byteLength(terminal.summary!)).toBeGreaterThan(1000);
    expect(terminal.summary).toContain('[Output truncated]');
    expect(terminal.summary).toMatch(/\nVerified conclusion$/);
    expect(terminal.summary).not.toContain('\ufffd');
    expect(parent.onToolResult).toHaveBeenCalledWith({ tool_use_id: task.taskId,
      content: JSON.stringify(result), is_error: !success });
    if (!success) expect(parent.onNotice).toHaveBeenCalledWith(expect.stringContaining('**Reason:** <raw>Failed</raw>'));
    await expect(scope.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Retry once' }, 'second')).resolves.toHaveProperty('taskId');
  });

  it('expires a silent worker and releases its slot', async () => {
    manager = new DelegationManager(guard, factory as any, new BackendRegistry(async () => '1.0'), new DelegationStore(), 20);
    let finish!: (result: ExecuteResult) => void;
    vi.mocked(worker.execute).mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    vi.mocked(worker.abort).mockImplementation(async () => { finish({ success: false }); return true; });
    const scope = manager.begin(parent);
    const task: any = await scope.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Wait' }, 'start');
    await expect(scope.invoke('remote_cli_result', { taskId: task.taskId }, 'result')).resolves.toMatchObject({ state: 'timed_out' });
    expect(worker.abort).toHaveBeenCalledWith('timed_out');
    expect(worker.destroy).toHaveBeenCalled();
    expect(parent.onNotice).toHaveBeenCalledWith(expect.stringContaining('Timed out'));
  });

  it('does not treat text streaming as delegated-worker activity', async () => {
    manager = new DelegationManager(guard, factory as any, new BackendRegistry(async () => '1.0'), new DelegationStore(), {
      idleTimeoutMs: 100, toolIdleTimeoutMs: 400,
    });
    let finish!: (result: ExecuteResult) => void;
    let options!: ExecuteOptions;
    vi.mocked(worker.execute).mockImplementation((_prompt, receivedOptions) => {
      options = receivedOptions;
      return new Promise(resolve => { finish = resolve; });
    });
    let abortedAt = 0;
    vi.mocked(worker.abort).mockImplementation(async () => { abortedAt = Date.now(); finish({ success: false }); return true; });
    const scope = manager.begin(parent);
    const task: any = await scope.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Wait' }, 'start');
    await vi.waitFor(() => expect(options).toBeDefined());
    expect(options).toMatchObject({ timeout: 0, inactivityTimeout: 0 });

    // Keep streaming past the idle window. If onStream ever refreshed the idle
    // timer, the task would outlive the window and this waitFor would time out.
    const startedAt = Date.now();
    const streaming = setInterval(() => options.onStream?.('Still thinking'), 40);
    try {
      await vi.waitFor(() => expect(worker.abort).toHaveBeenCalled());
    } finally {
      clearInterval(streaming);
    }
    expect(abortedAt - startedAt).toBeLessThan(300);
    await expect(scope.invoke('remote_cli_result', { taskId: task.taskId }, 'result')).resolves.toMatchObject({
      state: 'timed_out', error: expect.stringContaining('without tool activity'),
    });
    expect(worker.abort).toHaveBeenCalledOnce();
  });

  it('extends a delegated task after tool events and restores the shorter idle limit after the tool completes', async () => {
    manager = new DelegationManager(guard, factory as any, new BackendRegistry(async () => '1.0'), new DelegationStore(), {
      idleTimeoutMs: 250, toolIdleTimeoutMs: 1500,
    });
    let finish!: (result: ExecuteResult) => void;
    let options!: ExecuteOptions;
    vi.mocked(worker.execute).mockImplementation((_prompt, receivedOptions) => {
      options = receivedOptions;
      return new Promise(resolve => { finish = resolve; });
    });
    let abortedAt = 0;
    vi.mocked(worker.abort).mockImplementation(async () => { abortedAt = Date.now(); finish({ success: false }); return true; });
    const scope = manager.begin(parent);
    const task: any = await scope.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Build' }, 'start');
    await vi.waitFor(() => expect(options).toBeDefined());

    await wait(75);
    options.onToolUse?.({ id: 'build', name: 'Bash', input: { command: 'make' } });
    // An active tool extends the window: without the extension the task would
    // expire after the ordinary idle limit, well before this checkpoint.
    await wait(350);
    expect(worker.abort).not.toHaveBeenCalled();

    // Once the tool reports its result, the shorter idle window applies again.
    // Invoke the result tool before the expiry so it waits for task.done and
    // returns after the final record write; the abort timestamp proves the
    // shorter window (a stale 1000ms window would blow past the 500ms bound).
    const resultAt = Date.now();
    options.onToolResult?.({ tool_use_id: 'build', content: 'build complete', is_error: false });
    await expect(scope.invoke('remote_cli_result', { taskId: task.taskId }, 'result')).resolves.toMatchObject({
      state: 'timed_out', error: expect.stringContaining('without tool activity'),
    });
    expect(worker.abort).toHaveBeenCalledOnce();
    expect(abortedAt - resultAt).toBeLessThan(800);
    const record = JSON.parse(fs.readFileSync(path.join(home, '.remote-cli', 'delegation', `${task.taskId}.json`), 'utf8'));
    expect(record).toMatchObject({ lastActivityKind: 'tool_result' });
  });

  it('does not impose a total duration cap while tool callbacks continue', async () => {
    manager = new DelegationManager(guard, factory as any, new BackendRegistry(async () => '1.0'), new DelegationStore(), {
      idleTimeoutMs: 250, toolIdleTimeoutMs: 400,
    });
    let finish!: (result: ExecuteResult) => void;
    let options!: ExecuteOptions;
    vi.mocked(worker.execute).mockImplementation((_prompt, receivedOptions) => {
      options = receivedOptions;
      return new Promise(resolve => { finish = resolve; });
    });
    vi.mocked(worker.abort).mockImplementation(async () => { finish({ success: false }); return true; });
    const scope = manager.begin(parent);
    const task: any = await scope.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Keep working' }, 'start');
    await vi.waitFor(() => expect(options).toBeDefined());

    for (let index = 0; index < 7; index++) {
      await wait(50);
      options.onToolUse?.({ id: `tool-${index}`, name: 'Bash', input: { command: 'sleep' } });
      await wait(15);
      options.onToolResult?.({ tool_use_id: `tool-${index}`, content: 'done', is_error: false });
    }
    expect(worker.abort).not.toHaveBeenCalled();
    finish({ success: true, output: 'Finished after sustained tool activity' });
    await expect(scope.invoke('remote_cli_result', { taskId: task.taskId }, 'result')).resolves.toMatchObject({
      state: 'succeeded', output: 'Finished after sustained tool activity',
    });
    const record = JSON.parse(fs.readFileSync(path.join(home, '.remote-cli', 'delegation', `${task.taskId}.json`), 'utf8'));
    expect(record).toMatchObject({ lastActivityKind: 'tool_result' });
    expect(record.lastActivityAt).toEqual(expect.any(Number));
  });

  it.each(['claude', 'codex'] as const)('keeps an unrestricted coordinator\'s %s worker unsandboxed despite target settings', async backend => {
    parent.backend = backend === 'claude' ? 'codex' : 'claude';
    const settings = { command: `custom-${backend}`, ...(backend === 'codex' ? { autoApprove: false } : {}), sandbox: {
      mode: 'workspace-write' as const, networkAccess: false, writableRoots: [home],
    } };
    parent.config[backend] = settings;
    const originalConfig = JSON.stringify(parent.config);
    const directory = path.join(home, '.remote-cli', `${backend}-sandbox`);
    fs.mkdirSync(directory, { recursive: true });
    const savedPath = path.join(directory, 'owner.json');
    const saved = JSON.stringify({ mode: 'read-only', networkAccess: false });
    fs.writeFileSync(savedPath, saved);

    const scope = manager.begin(parent);
    const discovery = await scope.invoke('remote_cli_list_backends', {}, 'list') as { backends: BackendAvailability[] };
    expect(discovery.backends.find(item => item.backend === backend))
      .toMatchObject({ worker: true, readOnly: false });
    const task: any = await scope.invoke('remote_cli_delegate', { backend, objective: 'Research without modifying files' }, 'start');
    await expect(scope.invoke('remote_cli_result', { taskId: task.taskId }, 'result'))
      .resolves.toMatchObject({ state: 'succeeded' });
    expect(factory.mock.calls[0][1][backend]).toEqual({ ...settings, sandbox: { mode: 'danger-full-access' } });
    expect(JSON.stringify(parent.config)).toBe(originalConfig);
    expect(fs.readFileSync(savedPath, 'utf8')).toBe(saved);
  });

  it.each(['claude', 'codex'] as const)('honors the %s coordinator\'s saved sandbox-off override', backend => {
    parent.config[backend] = { sandbox: { mode: 'workspace-write' } };
    const directory = path.join(home, '.remote-cli', `${backend}-sandbox`);
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'owner.json'), JSON.stringify({ mode: 'danger-full-access' }));
    const target = backend === 'claude' ? 'codex' : 'claude';
    const config = workerConfiguration(parent.config, guard, 'owner', backend, target, 'inherit');
    expect(config[target]?.sandbox).toEqual({ mode: 'danger-full-access' });
  });

  it.each(['claude', 'codex'] as const)('rejects extra read-only sandboxing for an unrestricted %s worker and allows an inherit retry', async backend => {
    parent.backend = backend === 'claude' ? 'codex' : 'claude';
    const scope = manager.begin(parent);
    await expect(scope.invoke('remote_cli_delegate', { backend, objective: 'Research', mode: 'read_only' }, 'readonly'))
      .rejects.toThrow('Use inherit');
    expect(factory).not.toHaveBeenCalled();
    expect(manager.blocksWorkspace(home, 'other')).toBe(false);
    const task: any = await scope.invoke('remote_cli_delegate', { backend, objective: 'Research without modifying files', mode: 'inherit' }, 'retry');
    await expect(scope.invoke('remote_cli_result', { taskId: task.taskId }, 'result'))
      .resolves.toMatchObject({ state: 'succeeded' });
    expect(factory).toHaveBeenCalledTimes(1);
    expect(factory.mock.calls[0][1][backend].sandbox).toEqual({ mode: 'danger-full-access' });
  });

  it.each((['claude', 'codex'] as const).flatMap(backend => (['configured', 'saved'] as const).map(source => [backend, source] as const)))
  ('blocks all managed workers for a %s coordinator with %s sandbox restrictions', async (backend, source) => {
    parent.backend = backend;
    const sandbox = { mode: 'workspace-write' as const, networkAccess: false, writableRoots: [home] };
    const savedPath = path.join(home, '.remote-cli', `${backend}-sandbox`, 'owner.json');
    if (source === 'configured') parent.config[backend] = { sandbox };
    else {
      fs.mkdirSync(path.dirname(savedPath), { recursive: true });
      fs.writeFileSync(savedPath, JSON.stringify(sandbox));
    }
    const originalConfig = JSON.stringify(parent.config);
    const scope = manager.begin(parent);
    const discovery = await scope.invoke('remote_cli_list_backends', {}, 'list') as { backends: BackendAvailability[] };
    for (const item of discovery.backends) {
      expect(item).toMatchObject({ worker: false, readOnly: false });
      await expect(scope.invoke('remote_cli_delegate', { backend: item.backend, objective: 'Inspect' }, item.backend))
        .rejects.toThrow('coordinator sandbox is enabled');
    }
    const target = backend === 'claude' ? 'codex' : 'claude';
    await expect(scope.invoke('remote_cli_delegate', { backend: target, objective: 'Inspect', mode: 'read_only' }, 'readonly'))
      .rejects.toThrow('coordinator sandbox is enabled');
    expect(factory).not.toHaveBeenCalled();
    expect(scope.getLaunchRevision()).toBe(0);
    expect(JSON.stringify(parent.config)).toBe(originalConfig);
    if (source === 'saved') expect(JSON.parse(fs.readFileSync(savedPath, 'utf8'))).toEqual(sandbox);
  });

  it('retains the workspace lease until a stopped worker actually exits', async () => {
    let exit!: () => void;
    worker.waitForExit = vi.fn(() => new Promise<void>(resolve => { exit = resolve; }));
    const scope = manager.begin(parent);
    const task: any = await scope.invoke('remote_cli_delegate', { backend: 'agy', objective: 'Read' }, 'start');
    await vi.waitFor(() => expect(worker.waitForExit).toHaveBeenCalled());
    expect(manager.blocksWorkspace(home, 'other')).toBe(true);
    exit();
    expect(await scope.invoke('remote_cli_result', { taskId: task.taskId }, 'result')).toMatchObject({ state: 'succeeded' });
    expect(manager.blocksWorkspace(home, 'other')).toBe(false);
  });

  it('finishes cancellation even when execute never settles after a successful shutdown', async () => {
    vi.mocked(worker.execute).mockImplementation(() => new Promise(() => undefined));
    const scope = manager.begin(parent);
    const task: any = await scope.invoke('remote_cli_delegate', { backend: 'pi', objective: 'Wait' }, 'start');
    await expect(scope.invoke('remote_cli_cancel', { taskId: task.taskId }, 'cancel')).resolves.toMatchObject({ state: 'cancelled' });
    expect(worker.destroy).toHaveBeenCalledOnce();
    expect(manager.blocksWorkspace(home, 'other')).toBe(false);
  });

  it('bounds stuck cleanup and blocks the workspace instead of allowing conflicting work', async () => {
    expectedShutdownFailure = true;
    manager = new DelegationManager(guard, factory as any, new BackendRegistry(async () => '1.0'), new DelegationStore(), 1000, 10);
    vi.mocked(worker.execute).mockImplementation(() => new Promise(() => undefined));
    vi.mocked(worker.abort).mockImplementation(() => new Promise(() => undefined));
    vi.mocked(worker.destroy).mockImplementation(() => new Promise(() => undefined));
    const scope = manager.begin(parent);
    const task: any = await scope.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Wait' }, 'start');
    await expect(scope.invoke('remote_cli_cancel', { taskId: task.taskId }, 'cancel')).resolves.toMatchObject({ state: 'interrupted' });
    expect(manager.blocksWorkspace(home, parent.thread.id)).toBe(true);
    expect(manager.blocksWorkspace(home, 'other')).toBe(true);
    await expect(manager.assertExecutionSafe(home, parent.thread.id)).rejects.toThrow('may still write files');
    await expect(scope.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Next' }, 'next')).rejects.toThrow('busy');
  });

  it('queues same-request followers while refusing overlapping work from other threads', async () => {
    worker.getExecutionMetadata = vi.fn(() => ({ model: 'worker-model', modelSource: 'reported', effortSource: 'unknown' }));
    vi.mocked(worker.execute).mockImplementation(() => new Promise(() => undefined));
    const scope = manager.begin(parent);
    const other = manager.begin({ ...parent, thread: { ...parent.thread, id: 'other' } });
    const task: any = await scope.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Work' }, 'start');
    const nested = path.join(home, 'nested'); fs.mkdirSync(nested);
    expect(manager.blocksWorkspace(nested, 'other')).toBe(true);
    expect(manager.blocksWorkspace(path.dirname(home), 'other')).toBe(true);
    const queued: any = await scope.invoke('remote_cli_delegate', { backend: 'pi', objective: 'Work' }, 'follower');
    expect(queued.state).toBe('queued');
    expect(queued.executionMetadata).toBeUndefined();
    expect(factory).toHaveBeenCalledTimes(1);
    await expect(other.invoke('remote_cli_delegate', { backend: 'pi', objective: 'Work' }, 'conflict')).rejects.toThrow('busy');
    const cancelled: any = await scope.invoke('remote_cli_cancel', { taskId: queued.taskId }, 'cancel-queued');
    expect(cancelled.executionMetadata).toBeUndefined();
    await scope.invoke('remote_cli_cancel', { taskId: task.taskId }, 'cancel');
    await scope.close();
    const busy = manager.begin({ ...parent, isWorkspaceBusy: () => true });
    await expect(busy.invoke('remote_cli_delegate', { backend: 'pi', objective: 'Work' }, 'busy')).rejects.toThrow('busy');
  });

  it.each(DELEGATION_BACKENDS)('returns a %s worker result after large intermediate text and tool output', async backend => {
    parent.backend = backend === 'claude' ? 'codex' : 'claude';
    vi.mocked(worker.execute).mockImplementation(async (_, options) => {
      options.onToolResult?.({ tool_use_id: 'large-read', content: 'x'.repeat(257 * 1024) });
      for (let index = 0; index < 100; index++) {
        options.onStream?.('Progress'.repeat(1024));
        options.onToolResult?.({ tool_use_id: `read-${index}`, content: 'Evidence'.repeat(1024) });
      }
      return { success: true, output: 'Verified research result' };
    });
    const scope = manager.begin(parent);
    const task: any = await scope.invoke('remote_cli_delegate', { backend, objective: 'Research' }, 'start');
    const result = { taskId: task.taskId, backend, state: 'succeeded', output: 'Verified research result', truncated: false };
    await expect(scope.invoke('remote_cli_result', { taskId: task.taskId }, 'result')).resolves.toEqual(result);
    expect(parent.onToolResult).toHaveBeenCalledTimes(1);
    expect(parent.onToolResult).toHaveBeenCalledWith({ tool_use_id: task.taskId,
      content: JSON.stringify(result), is_error: false });
    expect(worker.abort).not.toHaveBeenCalled();
    expect(worker.destroy).toHaveBeenCalledOnce();
  });

  it('caps device concurrency across independent workspaces and releases capacity on cancel', async () => {
    vi.mocked(worker.execute).mockImplementation(() => new Promise(() => undefined));
    factory.mockImplementation((_guard, _config, cwd) => ({ ...worker, getCurrentWorkingDirectory: () => cwd }));
    const scopes = Array.from({ length: 21 }, (_, index) => {
      const cwd = path.join(home, `project-${index}`); fs.mkdirSync(cwd);
      return manager.begin({ ...parent, cwd, thread: { ...parent.thread, id: `owner-${index}`, workingDirectory: cwd } });
    });
    const tasks = await Promise.all(scopes.slice(0, 20).map(scope => scope.invoke('remote_cli_delegate', { backend: 'pi', objective: 'Work' }, 'start')));
    await expect(scopes[20].invoke('remote_cli_delegate', { backend: 'pi', objective: 'Work' }, 'full')).rejects.toThrow('capacity');
    await scopes[0].invoke('remote_cli_cancel', { taskId: (tasks[0] as any).taskId }, 'cancel');
    await expect(scopes[20].invoke('remote_cli_delegate', { backend: 'pi', objective: 'Work' }, 'retry')).resolves.toHaveProperty('taskId');
  });


  it('keeps accepted FIFO followers unconstructed at global saturation and retains a slot until exact exit', async () => {
    const finishes: Array<(result: ExecuteResult) => void> = [];
    let releaseExit!: () => void;
    const exitGate = new Promise<void>(resolve => { releaseExit = resolve; });
    factory.mockImplementation((_guard, _config, cwd) => ({ ...worker,
      getCurrentWorkingDirectory: () => cwd,
      execute: vi.fn(() => new Promise<ExecuteResult>(resolve => { finishes.push(resolve); })),
      waitForManagedProcessGroupExit: cwd === path.join(home, 'fifo-project-0') ? () => exitGate : async () => {},
    }));
    const scopes = Array.from({ length: 20 }, (_, index) => {
      const cwd = path.join(home, `fifo-project-${index}`); fs.mkdirSync(cwd);
      return manager.begin({ ...parent, cwd, thread: { ...parent.thread, id: `fifo-${index}`, workingDirectory: cwd } });
    });
    const tasks = await Promise.all(scopes.map(scope => scope.invoke('remote_cli_delegate', { backend: 'pi', objective: 'Hold' }, 'start')));
    const first: any = await scopes[0].invoke('remote_cli_delegate', { backend: 'pi', objective: 'FIFO first' }, 'first');
    const cancelled: any = await scopes[0].invoke('remote_cli_delegate', { backend: 'pi', objective: 'Cancelled follower' }, 'cancelled');
    const second: any = await scopes[0].invoke('remote_cli_delegate', { backend: 'pi', objective: 'FIFO second' }, 'second');
    expect([first.state, cancelled.state, second.state]).toEqual(['queued', 'queued', 'queued']);
    expect(factory).toHaveBeenCalledTimes(20);
    await scopes[0].invoke('remote_cli_cancel', { taskId: cancelled.taskId }, 'cancel');
    expect(factory).toHaveBeenCalledTimes(20);
    const cancelRunning = scopes[0].invoke('remote_cli_cancel', { taskId: (tasks[0] as any).taskId }, 'cancel-running');
    try {
      await vi.waitFor(() => expect(worker.destroy).toHaveBeenCalled());
      expect(factory).toHaveBeenCalledTimes(20);
    } finally { releaseExit(); }
    await cancelRunning;
    await vi.waitFor(() => expect(factory).toHaveBeenCalledTimes(21));
    expect((await scopes[0].invoke('remote_cli_result', { taskId: second.taskId, waitSeconds: 0 }, 'queued-result') as any).state).toBe('queued');
    await scopes[0].invoke('remote_cli_cancel', { taskId: first.taskId }, 'release-first');
    await vi.waitFor(() => expect(factory).toHaveBeenCalledTimes(22));
    expect(finishes).toHaveLength(22);
    await scopes[0].invoke('remote_cli_cancel', { taskId: second.taskId }, 'release-second');
  });

  it('exposes a legacy AGY refusal on a real resettable worker context and clears only that lane', async () => {
    parent.onProgress = vi.fn(() => true);
    worker.execute = vi.fn().mockRejectedValueOnce(new Error('Legacy AGY worker history cannot execute over ACP. Use this worker card Clear action.'))
      .mockResolvedValue({ success: true, output: 'Fresh ACP fixture' });
    const scope = manager.begin(parent);
    const task: any = await scope.invoke('remote_cli_delegate', { backend: 'agy', objective: 'Legacy selection' }, 'legacy');
    await scope.invoke('remote_cli_result', { taskId: task.taskId }, 'legacy-result');
    const progress = vi.mocked(parent.onProgress).mock.calls.at(-1)![0];
    expect(progress.phase).toBe('failed'); expect(progress.workerContext).toBeDefined();
    const lane = (await manager.laneStore.lanesForThread(parent.thread.id, 'agy'))[0];
    const pointer = path.join(home, '.remote-cli', 'agy-sessions', `${lane.executorThreadId}.json`);
    fs.mkdirSync(path.dirname(pointer), { recursive: true }); fs.writeFileSync(pointer, JSON.stringify({ id: 'synthetic-legacy' }));
    await manager.resetWorkerContext(parent.thread, progress.workerContext!.laneId, progress.workerContext!.generation);
    expect(fs.existsSync(pointer)).toBe(false);
    const next: any = await scope.invoke('remote_cli_delegate', { backend: 'agy', objective: 'Explicitly cleared' }, 'fresh');
    expect(await scope.invoke('remote_cli_result', { taskId: next.taskId }, 'fresh-result')).toMatchObject({ state: 'succeeded' });
  });
  it('bounds sequential delegation and reports authentication failures without automatic retries', async () => {
    vi.mocked(worker.execute).mockResolvedValue({ success: false, error: 'Authentication required' });
    const scope = manager.begin(parent);
    for (let index = 0; index < 12; index++) {
      const task: any = await scope.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Work' }, `start-${index}`);
      await expect(scope.invoke('remote_cli_result', { taskId: task.taskId }, `result-${index}`))
        .resolves.toMatchObject({ state: 'failed', error: 'Authentication required' });
      expect(worker.execute).toHaveBeenCalledTimes(index + 1);
    }
    await expect(scope.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Work' }, 'overflow')).rejects.toThrow('task limit');
  });

  it('keeps task ownership and releases the worker when progress delivery fails', async () => {
    parent.onToolUse = parent.onToolResult = parent.onNotice = () => { throw new Error('Disconnected'); };
    const scope = manager.begin(parent);
    const task: any = await scope.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Work' }, 'start');
    await expect(scope.invoke('remote_cli_result', { taskId: task.taskId }, 'result')).resolves.toMatchObject({ state: 'succeeded' });
    expect(worker.destroy).toHaveBeenCalledOnce();
    expect(manager.blocksWorkspace(home, 'other')).toBe(false);
  });


  it('continues an isolated worker lane across sequential tasks without touching the direct thread session', async () => {
    const scope = manager.begin(parent);
    const first: any = await scope.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Inspect the first file' }, 'first');
    await expect(scope.invoke('remote_cli_result', { taskId: first.taskId }, 'first-result')).resolves.toMatchObject({ state: 'succeeded' });
    const laneId = factory.mock.calls[0][3];

    const second: any = await scope.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Inspect the follow-up' }, 'second');
    await expect(scope.invoke('remote_cli_result', { taskId: second.taskId }, 'second-result')).resolves.toMatchObject({ state: 'succeeded' });

    expect(factory.mock.calls[1][3]).toBe(laneId);
    expect(laneId).toMatch(/^delegate-lane-/);
    expect(worker.deleteThreadData).not.toHaveBeenCalled();
    await expect(manager.laneStore.lanesForThread(parent.thread.id, 'codex')).resolves.toEqual([
      expect.objectContaining({ executorThreadId: laneId, state: 'ready', workspaceGeneration: 0 }),
    ]);
  });

  it('deduplicates only confirmed native context across recreated workers and manager restarts', async () => {
    let nativeId: string | null = null;
    let failBeforePrompt = false;
    const prompts: string[] = [];
    factory.mockImplementation(() => ({ ...worker,
      getSessionId: () => nativeId,
      execute: vi.fn(async (prompt: string, options: ExecuteOptions) => {
        if (failBeforePrompt) {
          // Some backends recreate an empty native history under the saved ID.
          options.resolvePrompt?.(null);
          nativeId ??= 'native-first';
          return { success: false, error: 'Synthetic startup failure' };
        }
        prompts.push(options.resolvePrompt?.(nativeId) ?? prompt);
        nativeId ??= 'native-first';
        return { success: true, output: 'done' };
      }),
    }));
    const run = async (objective: string, state = 'succeeded') => {
      const scope = manager.begin(parent);
      const task: any = await scope.invoke('remote_cli_delegate', { backend: 'codex', objective }, 'start');
      await expect(scope.invoke('remote_cli_result', { taskId: task.taskId }, 'result')).resolves.toMatchObject({ state });
      await scope.close();
    };
    await run('First objective');
    await manager.destroy();
    manager = new DelegationManager(guard, factory as any, new BackendRegistry(async () => 'test 1.0'));
    await run('Second objective');
    expect(factory.mock.calls[1][3]).toBe(factory.mock.calls[0][3]);
    expect(prompts[0]).toContain('You are executing one delegated task');
    expect(prompts[1]).not.toContain('You are executing one delegated task');
    expect(prompts[1]).toContain('Second objective');
    expect(prompts[1]).toContain(home);
    expect(prompts[1]).toContain('Do not delegate');

    // A reused lane with a lost pointer must send the full instructions again.
    nativeId = null;
    failBeforePrompt = true;
    await run('Never dispatched', 'failed');
    failBeforePrompt = false;
    await run('Missing pointer');
    expect(prompts[2]).toContain('You are executing one delegated task');
    // A different native session is never initialized by the previous lane use.
    nativeId = 'native-after-reset';
    await run('After reset');
    expect(prompts[3]).toContain('You are executing one delegated task');
    await run('After reset follow-up');
    expect(prompts[4]).not.toContain('You are executing one delegated task');
  });

  it('reinitializes a fresh ACP fallback inside the same lane and preserves the next resume', async () => {
    let missingSession = false;
    let sequence = 0;
    const prompts: string[] = [];
    factory.mockImplementation((_guard, _config, cwd, threadId) => new OpenCodeExecutor(guard, {
      threadId, initialWorkingDirectory: cwd, sessionBaseDir: path.join(home, 'native-pointers'), delegationWorker: true,
      clientFactory: () => ({
        initialize: vi.fn().mockResolvedValue({}),
        newSession: vi.fn(async () => ({ sessionId: `native-${++sequence}` })),
        loadSession: vi.fn(async () => {
          if (missingSession) throw new Error('Session not found');
          return {};
        }),
        prompt: vi.fn(async (_id, blocks) => {
          prompts.push(blocks.filter(block => block.type === 'text').map(block => block.text).join(''));
          return { stopReason: 'end_turn' };
        }),
        setConfigOption: vi.fn().mockResolvedValue({}), sendCancel: vi.fn(), destroy: vi.fn(),
        waitForExit: vi.fn().mockResolvedValue(undefined),
        waitForManagedProcessGroupExit: vi.fn().mockResolvedValue(undefined),
      } as AcpTransport),
    }));
    for (let index = 0; index < 4; index++) {
      missingSession = index === 2;
      const scope = manager.begin(parent);
      const task: any = await scope.invoke('remote_cli_delegate', { backend: 'opencode', objective: `Task ${index}` }, 'start');
      await expect(scope.invoke('remote_cli_result', { taskId: task.taskId }, 'result')).resolves.toMatchObject({ state: 'succeeded' });
      await scope.close();
    }
    expect(factory.mock.calls.map(call => call[3])).toEqual(Array(4).fill(factory.mock.calls[0][3]));
    expect(prompts.map(prompt => prompt.includes('You are executing one delegated task'))).toEqual([true, false, true, false]);
    expect(sequence).toBe(2);
  });

  it('refreshes Git baseline, shared links and exports while reusing initialized native context', async () => {
    const source = { root: home, commonDirectory: home, relativeCwd: '' };
    let revision = 0;
    const prompts: string[] = [];
    vi.spyOn(manager.workspaceManager, 'discover').mockResolvedValue(source);
    vi.spyOn(manager.workspaceManager, 'baseline').mockImplementation(async () => ({
      head: 'a'.repeat(40), tree: 'b'.repeat(40), commit: String(++revision).repeat(40), revision: `revision-${revision}`,
      sharedLinks: [{ path: `shared-${revision}`, target: home, linkText: home, kind: 'dir' as const }],
    }));
    vi.spyOn(manager.workspaceManager, 'reconcileHistoricalDelivery').mockResolvedValue([]);
    vi.spyOn(manager.workspaceManager, 'unavailableLanes').mockResolvedValue(new Set());
    vi.spyOn(manager.workspaceManager, 'prepare').mockImplementation(async (lane, _source, input, taskId) => ({
      laneId: lane.id, threadId: lane.threadId, workspaceGeneration: 0, source, input,
      directory: home, cwd: home, taskId, taskRef: `refs/remote-cli/tasks/${taskId}`,
    }));
    vi.spyOn(manager.workspaceManager, 'collect').mockImplementation(async workspace => ({
      taskId: workspace.taskId, disposition: 'applied', successful: true,
      baseCommit: workspace.input.commit, outputCommit: workspace.input.commit, changedFiles: [], filesTruncated: false,
    }));
    vi.spyOn(manager.workspaceManager, 'reclaim').mockResolvedValue(true);
    factory.mockImplementation(() => ({ ...worker, getSessionId: () => 'git-session',
      execute: vi.fn(async (prompt: string, options: ExecuteOptions) => {
        prompts.push(options.resolvePrompt?.('git-session') ?? prompt);
        return { success: true, output: 'done' };
      }),
    }));
    for (let index = 1; index <= 3; index++) {
      const scope = manager.begin(parent);
      const task: any = await scope.invoke('remote_cli_delegate', {
        backend: 'codex', objective: `Objective ${index}. Do not modify source files.`, exports: [`report-${index}.txt`],
      }, 'start');
      await expect(scope.invoke('remote_cli_result', { taskId: task.taskId }, 'result')).resolves.toMatchObject({ state: 'succeeded' });
      await scope.close();
    }
    expect(factory.mock.calls.map(call => call[3])).toEqual(Array(3).fill(factory.mock.calls[0][3]));
    expect(prompts[0]).toContain('This checkout is disposable');
    for (let index = 1; index <= 3; index++) {
      const prompt = prompts[index - 1];
      expect(prompt).toContain(home);
      expect(prompt).toContain(`checkpoint ${String(index).repeat(40)}`);
      expect(prompt).toContain('Previous task changes are NOT implicitly present');
      expect(prompt).toContain('Do not merge into or edit the delivery directory');
      expect(prompt).toContain(`Shared external links: "shared-${index}"`);
      expect(prompt).toContain('NOT captured, merged, reverted, or backed up');
      expect(prompt).toContain(`Objective ${index}. Do not modify source files.`);
      expect(prompt).toContain(`Required durable output paths (relative to checkout root): ["report-${index}.txt"]`);
      if (index > 1) {
        expect(prompt).not.toContain('This checkout is disposable');
        expect(prompt).not.toContain(`shared-${index - 1}`);
        expect(prompt).not.toContain(`report-${index - 1}.txt`);
      }
    }
  });

  it('invalidates only worker state when the parent workspace generation changes', async () => {
    const scope = manager.begin(parent);
    const task: any = await scope.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Inspect' }, 'start');
    await expect(scope.invoke('remote_cli_result', { taskId: task.taskId }, 'result')).resolves.toMatchObject({ state: 'succeeded' });
    const laneId = factory.mock.calls[0][3];
    const lanePointer = path.join(home, '.remote-cli', 'codex-sessions', `${laneId}.json`);
    const directPointer = path.join(home, '.remote-cli', 'codex-sessions', `${parent.thread.id}.json`);
    fs.mkdirSync(path.dirname(lanePointer), { recursive: true });
    fs.writeFileSync(lanePointer, '{"id":"worker"}');
    fs.writeFileSync(directPointer, '{"id":"direct"}');
    await scope.close();

    expect(await manager.invalidateWorkspaceGeneration(parent.thread.id, 1)).toEqual({ removed: 1, failed: 0 });
    expect(fs.existsSync(lanePointer)).toBe(false);
    expect(fs.existsSync(directPointer)).toBe(true);

    parent = { ...parent, thread: { ...parent.thread, delegationWorkspaceGeneration: 1 } };
    const next = manager.begin(parent);
    const nextTask: any = await next.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Inspect again' }, 'next');
    await expect(next.invoke('remote_cli_result', { taskId: nextTask.taskId }, 'next-result')).resolves.toMatchObject({ state: 'succeeded' });
    expect(factory.mock.calls[1][3]).not.toBe(laneId);
  });

  it('retries exactly once with a fresh lane after an executor confirms a missing native session before dispatch', async () => {
    parent.onProgress = vi.fn(() => true);
    parent.onActivityProgress = vi.fn(() => true);
    let oldOptions!: ExecuteOptions;
    const first = {
      ...worker,
      execute: vi.fn(async (_prompt: string, options: ExecuteOptions) => {
        oldOptions = options;
        options.onActivity?.({ source: 'plan', text: 'Stale attempt' });
        return { success: false, error: 'Stored native session is missing' };
      }),
      consumeSessionResumeFailure: vi.fn(() => true),
      getExecutionMetadata: vi.fn(() => ({ model: 'stale-attempt', modelSource: 'reported', reasoningEffort: 'high', effortSource: 'reported' })),
      destroy: vi.fn().mockResolvedValue(undefined),
      waitForExit: vi.fn().mockResolvedValue(undefined), waitForManagedProcessGroupExit: vi.fn().mockResolvedValue(undefined),
    } as IExecutor;
    const second = {
      ...worker,
      execute: vi.fn(async (_prompt: string, options: ExecuteOptions) => {
        options.onActivity?.({ source: 'plan', text: 'Fresh attempt' });
        oldOptions.onActivity?.({ source: 'plan', text: 'Old callback after retry' });
        return { success: true, output: 'Fresh lane completed' };
      }),
      consumeSessionResumeFailure: vi.fn(() => false),
      getExecutionMetadata: vi.fn(() => ({ model: 'fresh-selection', modelSource: 'configured', effortSource: 'default' })),
      destroy: vi.fn().mockResolvedValue(undefined),
      waitForExit: vi.fn().mockResolvedValue(undefined), waitForManagedProcessGroupExit: vi.fn().mockResolvedValue(undefined),
    } as IExecutor;
    factory.mockImplementationOnce((_guard, _config, _cwd, id) => {
      const pointer = path.join(home, '.remote-cli', 'codex-sessions', `${id}.json`);
      fs.mkdirSync(path.dirname(pointer), { recursive: true });
      fs.writeFileSync(pointer, '{"id":"stale"}');
      return first;
    }).mockImplementationOnce(() => second);

    const scope = manager.begin(parent);
    const task: any = await scope.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Retry safely' }, 'start');
    await expect(scope.invoke('remote_cli_result', { taskId: task.taskId }, 'result')).resolves.toMatchObject({
      state: 'succeeded', output: 'Fresh lane completed',
      executionMetadata: { backend: 'codex', model: 'fresh-selection', modelSource: 'configured', effortSource: 'default' },
    });
    const retained: any = await scope.invoke('remote_cli_result', { taskId: task.taskId }, 'retained');
    expect(retained.executionMetadata.reasoningEffort).toBeUndefined();
    expect(parent.onProgress).toHaveBeenLastCalledWith(expect.objectContaining({ activity: { source: 'plan', text: 'Fresh attempt' } }));

    const firstLaneId = factory.mock.calls[0][3];
    const secondLaneId = factory.mock.calls[1][3];
    expect(first.destroy).toHaveBeenCalledOnce();
    expect(secondLaneId).not.toBe(firstLaneId);
    expect(fs.existsSync(path.join(home, '.remote-cli', 'codex-sessions', `${firstLaneId}.json`))).toBe(false);
    expect(second.execute).toHaveBeenCalledOnce();
  });

  it('quarantines a lane when a worker backend cannot confirm process exit', async () => {
    expectedShutdownFailure = true;
    const unconfirmed = { ...worker, waitForExit: undefined } as IExecutor;
    factory.mockImplementation(() => unconfirmed);
    const scope = manager.begin(parent);
    const task: any = await scope.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Inspect' }, 'start');

    await expect(scope.invoke('remote_cli_result', { taskId: task.taskId }, 'result')).resolves.toMatchObject({ state: 'interrupted' });
    expect(manager.blocksWorkspace(home, 'other')).toBe(true);
    await expect(manager.assertExecutionSafe(home, 'other')).rejects.toThrow('may still write files');
    await expect(manager.laneStore.lanesForThread(parent.thread.id, 'codex')).resolves.toEqual([
      expect.objectContaining({ state: 'dirty' }),
    ]);
  });

  it('reports cleanup failure and keeps the lane retryable when deleting worker data', async () => {
    const acquired = await manager.laneStore.acquire({
      threadId: parent.thread.id, backend: 'codex', workingDirectory: home, workspaceGeneration: 0,
    });
    await manager.laneStore.markReady(acquired.lane.id);
    const pointer = path.join(home, '.remote-cli', 'codex-sessions', `${acquired.lane.executorThreadId}.json`);
    fs.mkdirSync(pointer, { recursive: true });

    await expect(manager.deleteWorkerLanes(parent.thread.id)).rejects.toThrow('cleanup failed for 1 of 1');
    await expect(manager.laneStore.cleanupCandidates()).resolves.toEqual([
      expect.objectContaining({ id: acquired.lane.id, cleanupPending: true, cleanupAttempts: 1 }),
    ]);
  });

  describe('fair unavailable artifact retries', () => {
    const artifact = (index: number, scope: Partial<WorkspaceArtifactSummary> = {}): WorkspaceArtifactSummary => ({
      taskId: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      laneId: `10000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      threadId: parent.thread.id, workspaceGeneration: 0, cwd: home,
      exitConfirmed: true, recoverable: false,
      cleanup: { reason: 'capture-failed', attempts: 1, updatedAt: 0, retryable: false }, ...scope,
    });
    const mockInventory = (items: WorkspaceArtifactSummary[], disposable = new Set<string>()) => {
      vi.spyOn(manager.workspaceManager, 'enumerateArtifacts').mockImplementation(async (options = {}) => {
        const matches = items.filter(item => (options.threadId === undefined || item.threadId === options.threadId)
          && (options.cwd === undefined || item.cwd === options.cwd)
          && (options.workspaceGeneration === undefined || item.workspaceGeneration === options.workspaceGeneration))
          .sort((a, b) => a.taskId.localeCompare(b.taskId));
        return { items: matches.slice(0, options.limit).map(item => ({ ...item })), total: matches.length, incomplete: false };
      });
      vi.spyOn(manager.laneStore, 'getLane').mockImplementation(async id => {
        const item = items.find(value => value.laneId === id);
        return item ? { id, state: 'dirty', threadId: item.threadId, workingDirectory: item.cwd,
          contextGeneration: 0, shutdownConfirmedGeneration: 0, nativeGroupExitGeneration: 0,
          workspaceGeneration: item.workspaceGeneration } as any : undefined;
      });
      // Scheduling uses synthetic inventory; real disposal guards have separate regressions.
      vi.spyOn(manager.workspaceManager, 'retryReclamation').mockResolvedValue({ attempted: 0, reclaimed: 0, held: 0, incomplete: false });
      return vi.spyOn(manager.workspaceManager, 'discardFailedWorker').mockImplementation(async (laneId, taskId) => {
        const item = items.find(value => value.taskId === taskId && value.laneId === laneId);
        if (!item || !disposable.has(taskId)) throw new Error('Synthetic permanent disposal hold');
        item.discarded = { fingerprint: 'synthetic-fingerprint', planHash: 'synthetic-plan' };
      });
    };

    it.each(['maintenance', 'scoped closeout'] as const)(
      'reaches every candidate while throttling earlier holds during %s', async mode => {
        const items = Array.from({ length: 26 }, (_, index) => artifact(index + 1));
        const target = items[25];
        const discard = mockInventory(items, new Set([target.taskId]));
        const scan = () => mode === 'maintenance' ? manager.reconcilePendingWorkerLanes()
          : manager.pendingArtifactContext({ ...parent.thread }, home);
        await scan(); expect(discard).toHaveBeenCalledTimes(10);
        await scan(); expect(discard).toHaveBeenCalledTimes(20);
        await scan(); expect(discard).toHaveBeenCalledTimes(26);
        expect(target.discarded).toBeDefined();
        await scan(); expect(discard).toHaveBeenCalledTimes(26);
        expect(items.slice(0, 25).every(item => item.discarded === undefined)).toBe(true);
        expect(factory).not.toHaveBeenCalled();
      });

    it('does not reset capped retry backoff on human turns or lose new tasks', async () => {
      const items = [artifact(1)];
      const discard = mockInventory(items);
      await manager.reconcilePendingWorkerLanes();
      await manager.pendingArtifactContext({ ...parent.thread }, home);
      expect(discard).toHaveBeenCalledTimes(1);
      items.push(artifact(2));
      await manager.reconcilePendingWorkerLanes();
      expect(discard).toHaveBeenCalledTimes(2);
      const now = Date.now(); vi.spyOn(Date, 'now').mockReturnValue(now + 60_001);
      await manager.reconcilePendingWorkerLanes();
      expect(discard).toHaveBeenCalledTimes(4);
      await manager.reconcilePendingWorkerLanes();
      expect(discard).toHaveBeenCalledTimes(4);
    });

    it('preserves progress across threads, directories and generations', async () => {
      const groups = [
        { threadId: 'other-thread', cwd: home, workspaceGeneration: 0 },
        { threadId: parent.thread.id, cwd: path.join(home, 'other-workspace'), workspaceGeneration: 0 },
        { threadId: parent.thread.id, cwd: home, workspaceGeneration: 1 },
      ].map((scope, group) => Array.from({ length: 12 }, (_, index) => artifact((group + 1) * 100 + index, scope)));
      const targets = groups.map(group => group[11]);
      const items = groups.flat();
      const discard = mockInventory(items, new Set(targets.map(item => item.taskId)));
      for (let pass = 0; pass < 4; pass++) {
        await manager.reconcilePendingWorkerLanes();
        for (const group of groups) {
          const item = group[0];
          await manager.pendingArtifactContext({ ...parent.thread, id: item.threadId,
            delegationWorkspaceGeneration: item.workspaceGeneration }, item.cwd);
        }
      }
      expect(targets.every(item => item.discarded !== undefined)).toBe(true);
      expect(discard).toHaveBeenCalledTimes(items.length);
    });

    it('reserves each exact task across overlapping scoped and global attempts', async () => {
      const items = Array.from({ length: 12 }, (_, index) => artifact(index + 1));
      const discard = mockInventory(items);
      let enter!: () => void, release!: () => void;
      const started = new Promise<void>(resolve => { enter = resolve; });
      const gate = new Promise<void>(resolve => { release = resolve; });
      discard.mockImplementation(async (_lane, task) => { if (task === items[0].taskId) { enter(); await gate; } throw new Error('Synthetic hold'); });
      const scoped = manager.pendingArtifactContext({ ...parent.thread }, home);
      try { await started; await manager.reconcilePendingWorkerLanes(); }
      finally { release(); await scoped; }
      expect(discard).toHaveBeenCalledTimes(12);
      expect(new Set(discard.mock.calls.map(([, task]) => task)).size).toBe(12);
    });

    it('keeps the existing candidate filter while rotating retries', async () => {
      const eligible = [artifact(1), artifact(2, { disposition: 'retained', failedCollection: true })];
      const preserved = [
        artifact(3, { discarded: { fingerprint: 'synthetic-fingerprint', planHash: 'synthetic-plan' } }),
        artifact(4, { recovery: { beforeRef: 'synthetic-before', targetRef: 'synthetic-target' } }),
        artifact(5, { disposition: 'retained', failedCollection: true, recoverable: true }),
        artifact(6, { disposition: 'pending', recoverable: true }),
        artifact(7, { cleanup: undefined }),
      ];
      const items = [...eligible, ...preserved];
      const discard = mockInventory(items, new Set(items.map(item => item.taskId)));
      await manager.reconcilePendingWorkerLanes();
      await manager.pendingArtifactContext({ ...parent.thread }, home);
      expect(discard.mock.calls).toEqual(eligible.map(item => [item.laneId, item.taskId]));
    });
  });

  it('retries pending lane cleanup on reconciliation without reusing the native pointer', async () => {
    const acquired = await manager.laneStore.acquire({
      threadId: parent.thread.id, backend: 'codex', workingDirectory: home, workspaceGeneration: 0,
    });
    await manager.laneStore.markReady(acquired.lane.id);
    await manager.laneStore.markShutdownConfirmed(acquired.lane.id, acquired.lane.contextGeneration ?? 0);
    await manager.laneStore.markCleanupFailure(acquired.lane.id, 'Previous cleanup failed');
    const pointer = path.join(home, '.remote-cli', 'codex-sessions', `${acquired.lane.executorThreadId}.json`);
    fs.mkdirSync(path.dirname(pointer), { recursive: true });
    fs.writeFileSync(pointer, '{}');

    await manager.destroy();
    const restored = new DelegationManager(guard, factory as any, new BackendRegistry(async () => 'test 1.0'));
    manager = restored;
    await expect(restored.reconcilePendingWorkerLanes()).resolves.toEqual({ removed: 1, failed: 0 });
    expect(fs.existsSync(pointer)).toBe(false);
    await expect(restored.laneStore.lanesForThread(parent.thread.id)).resolves.toEqual([]);
  });

  it('keeps startup reconciliation available when a pending lane still cannot be removed', async () => {
    const acquired = await manager.laneStore.acquire({
      threadId: parent.thread.id, backend: 'codex', workingDirectory: home, workspaceGeneration: 0,
    });
    await manager.laneStore.markShutdownConfirmed(acquired.lane.id, acquired.lane.contextGeneration ?? 0);
    await manager.laneStore.markCleanupFailure(acquired.lane.id, 'Previous cleanup failed');
    const pointer = path.join(home, '.remote-cli', 'codex-sessions', `${acquired.lane.executorThreadId}.json`);
    fs.mkdirSync(pointer, { recursive: true });

    await manager.destroy();
    const restored = new DelegationManager(guard, factory as any, new BackendRegistry(async () => 'test 1.0'));
    manager = restored;
    await expect(restored.reconcilePendingWorkerLanes()).resolves.toEqual({ removed: 0, failed: 1 });
    await expect(restored.laneStore.cleanupCandidates()).resolves.toEqual([
      expect.objectContaining({ id: acquired.lane.id, cleanupPending: true, cleanupAttempts: 2 }),
    ]);
  });

  it('reports failed old-lane cleanup without undoing a workspace change', async () => {
    const acquired = await manager.laneStore.acquire({
      threadId: parent.thread.id, backend: 'codex', workingDirectory: home, workspaceGeneration: 0,
    });
    await manager.laneStore.markReady(acquired.lane.id);
    const pointer = path.join(home, '.remote-cli', 'codex-sessions', `${acquired.lane.executorThreadId}.json`);
    fs.mkdirSync(pointer, { recursive: true });

    await expect(manager.invalidateWorkspaceGeneration(parent.thread.id, 1)).resolves.toEqual({ removed: 0, failed: 1 });
    await expect(manager.laneStore.cleanupCandidates()).resolves.toEqual([
      expect.objectContaining({ id: acquired.lane.id, cleanupPending: true }),
    ]);
  });
});
