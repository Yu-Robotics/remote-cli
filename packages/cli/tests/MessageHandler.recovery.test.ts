import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { MessageHandler } from '../src/client/MessageHandler';
import { ThreadManager } from '../src/thread/ThreadManager';
import { MAX_THREADS } from '../src/thread/types';
import { ThreadExecutorPool } from '../src/thread/ThreadExecutorPool';
import { detachAgySelection } from '../src/executor/agy/AgySessionSelection';
import { AgyExecutor } from '../src/executor/AgyExecutor';
import { DirectoryGuard } from '../src/security/DirectoryGuard';
import { DelegationManager, type DelegationScope } from '../src/delegation/DelegationManager';
import { DelegatedWorkerSessionStore } from '../src/delegation/DelegatedWorkerSessionStore';
import type { ExecuteOptions, ExecuteResult, IExecutor } from '../src/executor/IExecutor';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

vi.mock('os', async importOriginal => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, homedir: () => os.homedir() };
});

vi.mock('../src/delegation/OwnershipRuntime', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/delegation/OwnershipRuntime')>();
  const { syntheticOwnershipRuntime } = await import('./delegation/syntheticOwnershipRuntime');
  return syntheticOwnershipRuntime(actual);
});

describe('managed conversation recovery', () => {
  let home: string;
  let manager: ThreadManager;
  let pool: ThreadExecutorPool;
  let handler: MessageHandler;
  let delegation: DelegationManager;
  let executor: IExecutor;
  let send: ReturnType<typeof vi.fn>;
  let threadId: string;
  let originalHome: string | undefined;

  beforeEach(async () => {
    home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'conversation-recovery-')));
    originalHome = process.env.HOME;
    process.env.HOME = home;
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    manager = await ThreadManager.initialize(home);
    threadId = manager.getDefaultThread().id;
    await manager.updateThread(threadId, { workingDirectory: home });
    executor = {
      execute: vi.fn().mockResolvedValue({ success: true, output: 'Fresh response' }),
      abort: vi.fn().mockResolvedValue(true), destroy: vi.fn().mockResolvedValue(undefined),
      waitForExit: vi.fn().mockResolvedValue(undefined), resetContext: vi.fn(),
      getCurrentWorkingDirectory: () => home, setWorkingDirectory: vi.fn(),
    };
    const guard = new DirectoryGuard([home]);
    pool = new ThreadExecutorPool(manager, guard, { type: 'codex' }, () => executor, 5);
    send = vi.fn();
    handler = new MessageHandler({ send, trackTask: vi.fn(), onClose: vi.fn(), isConnected: () => true, hasPendingTaskResults: () => false } as any,
      pool, manager, guard, { get: vi.fn(), set: vi.fn(), getAll: () => ({}), getConfigDir: () => home } as any);
    delegation = (handler as any).delegation;
  });

  afterEach(async () => {
    await handler.destroy();
    vi.restoreAllMocks();
    if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome;
    await fs.rm(home, { recursive: true, force: true });
  });

  const command = async (content: string, id = content, targetId = threadId) =>
    handler.handleMessage({ type: 'command', messageId: id, content, threadId: targetId });
  const response = (id: string) => send.mock.calls.map(([value]) => value).find(value => value.type === 'response' && value.messageId === id);

  function stubDeletionPreflight(check = vi.fn(async (_id: string, _options: { allowCurrentAgySession: boolean }) => {})) {
    Object.assign(manager, { assertThreadDeletionAllowed: check });
    return check;
  }

  async function expectChat(targetId: string, messageId: string) {
    const prompt = 'Continue the conversation after ' + messageId;
    const calls = vi.mocked(executor.execute).mock.calls.length;
    await command(prompt, messageId, targetId);
    expect(response(messageId)).toMatchObject({ success: true, threadId: targetId });
    expect(executor.execute).toHaveBeenCalledTimes(calls + 1);
    expect(executor.execute).toHaveBeenLastCalledWith(expect.stringContaining(prompt), expect.any(Object));
  }

  it('continues chat in the same thread after a blocked self-delete, retry and quota rejection', async () => {
    const target = await manager.createThread('retained', home, 'codex');
    const sessions = path.join(home, '.remote-cli', 'agy-sessions');
    await fs.mkdir(sessions, { recursive: true });
    const pointer = path.join(sessions, target.id + '.json');
    await fs.writeFile(pointer, JSON.stringify({ id: 'previous-main', transport: 'acp' }));
    expect(detachAgySelection(pointer)).toBe(true);
    const archive = pointer + '.detached-acp';
    const [entry] = await fs.readdir(archive);
    const evidence = await fs.readFile(path.join(archive, entry));
    const blocker = pointer + '.native-schedules';
    await fs.writeFile(blocker, JSON.stringify({ sessionId: 'previous-main', hostId: 'host', retired: false }));
    for (let i = 2; i < MAX_THREADS; i++) await manager.createThread('sibling-' + i, home);

    for (const id of ['delete', 'retry-delete']) {
      await command('/thread delete retained', id, target.id);
      expect(response(id)).toMatchObject({ success: false, threadId: target.id, error: expect.stringContaining('retirement is unconfirmed') });
    }
    await expectChat(target.id, 'blocked-delete');
    await command('/thread new overflow', 'create', target.id);
    expect(response('create')).toMatchObject({ success: false, threadId: target.id, error: expect.stringContaining(`Maximum ${MAX_THREADS}`) });
    await expectChat(target.id, 'quota-rejection');
    expect(manager.getThreadByName('retained')?.id).toBe(target.id);
    expect(manager.getThreadByName('overflow')).toBeUndefined();
    expect(await fs.readFile(blocker, 'utf8')).toContain('previous-main');
    expect(await fs.readFile(path.join(archive, entry))).toEqual(evidence);
  });

  it('continues chat in the caller when attachment removal fails after catalog deletion', async () => {
    const target = await manager.createThread('with-attachment', home, 'codex');
    (handler as any).config.get.mockImplementation((key: string) => key === 'serverUrl' ? 'https://router.example.com' : undefined);
    const binding = { type: 'binding_confirm', data: { success: true, capabilities: { fileTransferV1: true } } };
    await handler.handleMessage(binding);
    const fileId = 'a'.repeat(64);
    const pending = { type: 'file_pending', fileId, name: 'fixture.txt', threadId: target.id, openId: 'owner' };
    await handler.handleMessage(pending);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'file_status', fileId, status: 'admitted', threadId: target.id }));
    const remove = fs.rm.bind(fs);
    vi.spyOn(fs, 'rm').mockImplementation(async (file, options) => {
      if (typeof file === 'string' && path.basename(file) === fileId) throw new Error('Attachment directory is busy');
      return remove(file, options);
    });

    await command('/thread delete with-attachment', 'delete');
    const result = response('delete');
    expect(result).toMatchObject({ threadId });
    expect([result.output, result.error].join(' ')).toMatch(/attachment/i);
    expect((await ThreadManager.initialize(home)).getThread(target.id)).toBeUndefined();
    await expectChat(threadId, 'attachment-error');
    await command('/thread delete with-attachment', 'retry-delete');
    expect(response('retry-delete')).toMatchObject({ success: false, threadId, error: 'Thread "with-attachment" not found.' });
    await expectChat(threadId, 'missing-thread');
  });

  it('deletes a thread with two detached main sessions and preserves its isolated history through restart', async () => {
    const target = await manager.createThread('archived', home, 'agy');
    executor = new AgyExecutor(new DirectoryGuard([home]), { threadId: target.id, initialWorkingDirectory: home });
    pool.getExecutor(target.id);
    const pointer = path.join(home, '.remote-cli', 'agy-sessions', target.id + '.json');
    for (const id of ['first-main', 'second-main']) {
      await fs.writeFile(pointer, JSON.stringify({ id, transport: 'acp' }));
      detachAgySelection(pointer);
    }
    const archive = pointer + '.detached-acp';
    const entries = await fs.readdir(archive);
    expect(entries).toHaveLength(2);
    const nativeHome = path.join(home, '.remote-cli', 'agy-homes', target.id);
    await fs.mkdir(nativeHome, { recursive: true });
    const history = path.join(nativeHome, 'original-history');
    await fs.writeFile(history, 'original');
    await command('/thread delete archived');
    expect(response('/thread delete archived')).toMatchObject({ success: true });
    expect(pool.getExistingExecutor(target.id)).toBeUndefined();
    expect(manager.getThread(target.id)).toBeUndefined();
    const replacement = await manager.createThread('archived', home, 'agy');
    const loaded = await ThreadManager.initialize(home, { retryDeferredDeletion: true });
    expect(loaded.getThread(target.id)).toBeUndefined();
    expect(loaded.getThreadByName('archived')?.id).toBe(replacement.id);
    expect(await fs.readdir(archive)).toEqual(entries);
    expect(await fs.readFile(history, 'utf8')).toBe('original');
  });

  it.each(['pending', 'waiting-exit'] as const)('retains %s Worker lanes across deletion, retry and same-name replacement', async state => {
    const target = await manager.createThread('old-workers', home, 'codex');
    const lanes = [];
    for (const backend of ['codex', 'claude'] as const) {
      const lane = (await delegation.laneStore.acquire({ threadId: target.id, workingDirectory: home,
        backend, workspaceGeneration: 0 })).lane;
      await delegation.laneStore.markRunning(lane.id);
      lanes.push(lane);
    }
    const historyDir = path.join(home, '.remote-cli', 'claude-sessions');
    await fs.mkdir(historyDir, { recursive: true });
    const history = path.join(historyDir, lanes[1].executorThreadId + '.json');
    await fs.writeFile(history, 'retained history');
    const deleteTaskRecords = vi.spyOn(delegation.store, 'deleteThread');
    const taskId = '11111111-1111-4111-8111-111111111111';
    await delegation.store.write({ id: taskId, threadId: target.id, parentMessageId: 'synthetic', backend: 'codex',
      objective: 'Synthetic task', state: 'interrupted', acceptedAt: Date.now() });
    const taskFile = path.join(home, '.remote-cli', 'delegation', taskId + '.json');
    const taskRecord = await fs.readFile(taskFile, 'utf8');

    await expect(delegation.assertThreadContextResettable(target.id)).rejects.toThrow('shutdown is unconfirmed');
    await command('/clear', 'clear-old-workers', target.id);
    expect(response('clear-old-workers')).toMatchObject({ success: true });
    if (state === 'waiting-exit') await delegation.reconcileNativeSessionDeletions();
    const before = await delegation.laneStore.lanesForThread(target.id);
    vi.spyOn(manager, 'deleteThread').mockRejectedValueOnce(new Error('Synthetic catalog failure'));
    await command('/thread delete old-workers', 'delete-failed');
    expect(response('delete-failed')).toMatchObject({ success: false });
    expect(manager.getThread(target.id)).toBeDefined();
    expect(await delegation.laneStore.lanesForThread(target.id)).toEqual(before);
    const reloaded = await new DelegatedWorkerSessionStore(delegation.laneStore.storageDirectory).lanesForThread(target.id);
    expect(reloaded).toHaveLength(before.length);
    expect(reloaded).toEqual(expect.arrayContaining(before));

    await command('/thread delete old-workers', 'delete-retry');
    expect(response('delete-retry')).toMatchObject({ success: true });
    expect(response('delete-retry').output).toContain('Worker cleanup is unresolved');
    expect(deleteTaskRecords).not.toHaveBeenCalled();
    expect(await fs.readFile(taskFile, 'utf8')).toBe(taskRecord);
    const replacement = await manager.createThread('old-workers', home, 'codex');
    expect(replacement.id).not.toBe(target.id);
    const restarted = new DelegatedWorkerSessionStore(delegation.laneStore.storageDirectory);
    const retained = await restarted.lanesForThread(target.id);
    expect(retained).toHaveLength(before.length);
    expect(retained).toEqual(expect.arrayContaining(before));
    expect(await restarted.lanesForThread(replacement.id)).toEqual([]);
    expect(await fs.readFile(history, 'utf8')).toBe('retained history');
    for (const lane of before) {
      expect(lane).toMatchObject({ state: 'dirty', nativeDeleteRequested: true, cleanupPending: false,
        nativeDeletion: { state } });
      expect(lane.nativeGroupExitGeneration).toBeUndefined();
      expect(lane.shutdownConfirmedGeneration).toBeUndefined();
      await expect(restarted.remove(lane.id)).rejects.toThrow('retained');
    }
    const fresh = await restarted.acquire({ threadId: replacement.id, workingDirectory: home, backend: 'codex', workspaceGeneration: 0 });
    expect(fresh.reused).toBe(false);
    expect(lanes.map(lane => lane.id)).not.toContain(fresh.lane.id);
    await expect(restarted.clearContext(lanes[0].id, 0, { threadId: replacement.id, workingDirectory: home,
      workspaceGeneration: 0 }, async () => {})).rejects.toThrow('expired');
    (handler as any).workerContextResetSupported = true;
    await handler.handleMessage({ type: 'worker_context_reset', messageId: 'stale-worker', threadId: target.id,
      laneId: lanes[0].id, generation: 0 } as any);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'worker_context_reset_result', messageId: 'stale-worker', success: false }));
  });

  it('deletes task records when only a completed native deletion receipt remains', async () => {
    const target = await manager.createThread('completed-cleanup', home, 'codex');
    const lane = (await delegation.laneStore.acquire({ threadId: target.id, workingDirectory: home,
      backend: 'codex', workspaceGeneration: 0 })).lane;
    await delegation.laneStore.markShutdownConfirmed(lane.id, 0, true);
    await delegation.laneStore.requestNativeDeletion(target.id, 0);
    await delegation.laneStore.recordNativeDeletion(lane.id, 0, { state: 'deleted', reason: 'Native deletion confirmed' });
    const taskId = '22222222-2222-4222-8222-222222222222';
    await delegation.store.write({ id: taskId, threadId: target.id, parentMessageId: 'synthetic', backend: 'codex',
      objective: 'Synthetic task', state: 'succeeded', acceptedAt: Date.now() });

    await command('/thread delete completed-cleanup', 'delete-completed');

    expect(response('delete-completed')).toMatchObject({ success: true, output: '✅ Thread "completed-cleanup" deleted.' });
    await expect(fs.stat(path.join(home, '.remote-cli', 'delegation', taskId + '.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await delegation.laneStore.lanesForThread(target.id)).toMatchObject([{ id: lane.id, nativeDeletion: { state: 'deleted' } }]);
  });

  it('keeps task records for a retired held Worker while cleaning a ready lane', async () => {
    const target = await manager.createThread('held-worker', home, 'codex');
    const identity = { threadId: target.id, workingDirectory: home, workspaceGeneration: 0 };
    const lane = (await delegation.laneStore.acquire({ ...identity, backend: 'codex' })).lane;
    await delegation.laneStore.markRunning(lane.id);
    await delegation.laneStore.markDirty(lane.id, 'Synthetic recovery hold');
    await delegation.laneStore.markShutdownConfirmed(lane.id, 0);
    await delegation.laneStore.clearContext(lane.id, 0, identity, async () => {});
    await delegation.laneStore.requestNativeDeletion(target.id, 0);
    await delegation.laneStore.recordNativeDeletion(lane.id, 1, { state: 'held', reason: 'Synthetic ownership hold' });
    const ready = (await delegation.laneStore.acquire({ ...identity, backend: 'claude' })).lane;
    await delegation.laneStore.markReady(ready.id);
    const deleteTaskRecords = vi.spyOn(delegation.store, 'deleteThread');

    await command('/thread delete held-worker', 'delete-held');

    expect(response('delete-held')).toMatchObject({ success: true });
    expect(response('delete-held').output).toContain('Worker cleanup is unresolved');
    expect(deleteTaskRecords).not.toHaveBeenCalled();
    const retained = await delegation.laneStore.lanesForThread(target.id);
    expect(retained).toHaveLength(1);
    expect(retained[0]).toMatchObject({ id: lane.id, contextRetired: true, nativeDeletion: { state: 'held' } });
  });

  it.each(['active task', 'workspace lease', 'closing scope', 'unretired lane', 'pending cleanup', 'native identity'])(
    'blocks deletion of a thread with %s', async blocker => {
      const target = await manager.createThread('worker-blocked', home, 'codex');
      const lane = (await delegation.laneStore.acquire({ threadId: target.id, workingDirectory: home,
        backend: 'codex', workspaceGeneration: 0 })).lane;
      await delegation.laneStore.markRunning(lane.id);
      if (blocker === 'native identity') await delegation.laneStore.markPromptInitialized(lane.id, 'synthetic-session', 'git');
      if (blocker !== 'unretired lane') {
        await delegation.laneStore.requestNativeDeletion(target.id, 0);
        await delegation.laneStore.recordNativeDeletion(lane.id, 0, { state: 'waiting-exit', reason: 'unconfirmed' });
      }
      if (blocker === 'pending cleanup') await delegation.laneStore.markDirty(lane.id, 'Cleanup pending', true);
      if (blocker === 'active task') vi.spyOn(delegation, 'hasActiveTasks').mockReturnValue(true);
      if (blocker === 'workspace lease') (delegation as any).workspaces.set(home, { threadId: target.id });
      const scope = {};
      if (blocker === 'closing scope') (delegation as any).detachedThreads.set(scope, target.id);
      try {
        await command('/thread delete worker-blocked', 'blocked-delete');
        expect(response('blocked-delete')).toMatchObject({ success: false });
        expect(manager.getThread(target.id)).toBeDefined();
      } finally {
        if (blocker === 'workspace lease') (delegation as any).workspaces.clear();
        if (blocker === 'closing scope') (delegation as any).detachedThreads.delete(scope);
      }
    });

  it('allows parent logical deletion with retained AGY worker native-deletion lane while preserving lane record', async () => {
    const target = await manager.createThread('agy-retained-worker', home, 'agy');
    const lane = (await delegation.laneStore.acquire({ threadId: target.id, workingDirectory: home,
      backend: 'agy', workspaceGeneration: 0 })).lane;
    await delegation.laneStore.markRunning(lane.id);
    await delegation.laneStore.requestNativeDeletion(target.id, 0);
    await delegation.laneStore.recordNativeDeletion(lane.id, 0, { state: 'waiting-exit', reason: 'unconfirmed' });
    await command('/thread delete agy-retained-worker', 'delete-agy-retained');
    expect(response('delete-agy-retained')).toMatchObject({ success: true });
    expect(manager.getThread(target.id)).toBeUndefined();
    const lanes = await delegation.laneStore.lanesForThread(target.id);
    expect(lanes).toHaveLength(1);
    expect(lanes[0].id).toBe(lane.id);
  });

  it('excludes new work throughout self-deletion and rejects the old UUID after a same-name replacement', async () => {
    const target = await manager.createThread('retiring', home, 'agy');
    const gate = deferred<void>();
    const preflight = stubDeletionPreflight(vi.fn(async () => gate.promise));
    const sendToTarget = (content: string, messageId: string) => handler.handleMessage({
      type: 'command', content, threadId: target.id, messageId, isSlashCommand: content.startsWith('/'),
    });
    const deleting = sendToTarget('/thread delete retiring', 'self-delete');
    try {
      await vi.waitFor(() => expect(preflight).toHaveBeenCalledWith(target.id, { allowCurrentAgySession: false }));
      for (const content of ['late chat', '/clear', '/thread delete retiring']) {
        await sendToTarget(content, content);
        expect(response(content)).toMatchObject({ success: false, error: expect.stringContaining('deletion') });
      }
      await command('/thread delete retiring', 'another-caller');
      expect(response('another-caller')).toMatchObject({ success: false });
      expect(handler.tryBeginAutomaticUpdate()).toBe(false);
      expect(executor.execute).not.toHaveBeenCalled();
      expect(pool.getExistingExecutor(target.id)).toBeUndefined();
    } finally { gate.resolve(); await deleting; }
    expect(response('self-delete')).toMatchObject({ success: true });
    const replacement = await manager.createThread('retiring', home, 'agy');
    expect(replacement.id).not.toBe(target.id);
    for (const content of ['stale chat', '/thread delete retiring']) {
      await sendToTarget(content, 'stale-' + content);
      expect(response('stale-' + content)).toMatchObject({ success: false });
    }
    expect(manager.getThread(replacement.id)).toBeDefined();
    expect(executor.execute).not.toHaveBeenCalled();
  });

  it('joins the original executor before final removal and holds shutdown until deletion settles', async () => {
    const target = await manager.createThread('owned', home, 'agy');
    const exit = deferred<void>();
    executor.canRetireAgySelection = vi.fn(id => id === target.id);
    executor.retireAgySelection = vi.fn(async () => {});
    executor.deleteThreadData = vi.fn();
    executor.waitForExit = vi.fn(() => exit.promise);
    pool.getExecutor(target.id);
    const preflight = stubDeletionPreflight();
    const finalCheck = vi.spyOn(manager, 'deleteThread');
    const shutdownPool = vi.spyOn(pool, 'destroyAll');
    const deleting = command('/thread delete owned');
    let shutdown: Promise<void> | undefined;
    try {
      await vi.waitFor(() => expect(executor.waitForExit).toHaveBeenCalledOnce());
      shutdown = handler.destroy();
      expect(preflight).toHaveBeenCalledWith(target.id, { allowCurrentAgySession: true });
      expect(executor.retireAgySelection).toHaveBeenCalledWith(target.id);
      expect(executor.deleteThreadData).not.toHaveBeenCalled();
      expect(finalCheck).not.toHaveBeenCalled();
      expect(shutdownPool).not.toHaveBeenCalled();
    } finally { exit.resolve(); await deleting; await shutdown; }
    expect(finalCheck).toHaveBeenCalledWith(target.id);
    expect(shutdownPool).toHaveBeenCalledOnce();
  });

  it.each(['executor', 'queue', 'schedule', 'pending delivery', 'storage', 'worker'])(
    'rejects deletion at %s preflight before changing a worker, bridge or session', async blocker => {
      const target = await manager.createThread('guarded', home, 'agy');
      const preflight = stubDeletionPreflight();
      const bridge = { close: vi.fn() };
      (handler as any).delegationBridges.set(target.id, bridge);
      const cancel = vi.spyOn(delegation, 'cancelThread');
      const cleanup = vi.spyOn(delegation, 'deleteWorkerLanes');
      const remove = vi.spyOn(manager, 'deleteThread');
      const destroy = vi.spyOn(pool, 'destroyThread');
      if (blocker === 'executor') pool.setThreadBusy(target.id, true);
      if (blocker === 'queue') (handler as any).threadQueues.set(target.id, [{ messageId: 'queued' }]);
      if (blocker === 'schedule' || blocker === 'pending delivery') (handler as any).schedules = {
        hasCleanupContext: () => false,
        hasActiveSchedules: (id: string) => blocker === 'schedule' && id === target.id,
        hasPendingResults: (id: string) => blocker === 'pending delivery' && id === target.id,
      };
      if (blocker === 'storage') preflight.mockRejectedValue(new Error('Unconfirmed main ACP ownership'));
      if (blocker === 'worker') vi.spyOn(delegation, 'assertThreadDeletionAllowed').mockRejectedValue(new Error('Active worker'));
      await command('/thread delete guarded');
      expect(response('/thread delete guarded')).toMatchObject({ success: false });
      expect(cancel).not.toHaveBeenCalled();
      expect(cleanup).not.toHaveBeenCalled();
      expect(destroy).not.toHaveBeenCalled();
      expect(remove).not.toHaveBeenCalled();
      expect(bridge.close).not.toHaveBeenCalled();
      expect(manager.getThread(target.id)).toBeDefined();
    });

  it.each(['worker archive', 'worker allocation', 'worker recovery-records', 'worker conflict'] as const)(
    'allows parent logical deletion while retaining AGY worker native files byte-identically (%s)', async kind => {
      const target = await manager.createThread('agy-parent', home, 'agy');
      const lane = (await delegation.laneStore.acquire({ threadId: target.id, workingDirectory: home,
        backend: 'agy', workspaceGeneration: 0 })).lane;
      if (kind === 'worker conflict') {
        await delegation.laneStore.markRunning(lane.id);
        await delegation.laneStore.recordNativeCaptureFailure(lane.id, 0);
        await delegation.laneStore.markShutdownConfirmed(lane.id, 0);
        await delegation.laneStore.markDirty(lane.id, 'Capture failed after confirmed exit');
      } else {
        await delegation.laneStore.markReady(lane.id);
      }
      const other = path.join(home, 'other-home');
      process.env.HOME = other;
      const sessionsDir = path.join(other, '.remote-cli', 'agy-sessions');
      const workerHome = path.join(other, '.remote-cli', 'agy-homes', lane.executorThreadId);
      await fs.mkdir(sessionsDir, { recursive: true });
      await fs.mkdir(workerHome, { recursive: true });
      const nativeFile = path.join(workerHome, 'history.db');
      await fs.writeFile(nativeFile, 'worker-native-bytes');
      const pointer = path.join(sessionsDir, lane.executorThreadId + '.json');
      if (kind === 'worker archive') {
        await fs.writeFile(pointer, JSON.stringify({ id: 'prior-worker', transport: 'acp' }));
        detachAgySelection(pointer);
      } else if (kind === 'worker allocation') {
        await fs.writeFile(pointer + '.allocation-unconfirmed', 'alloc-evidence');
      } else if (kind === 'worker recovery-records') {
        await fs.mkdir(path.join(pointer + '.recovery-records', 'batch-1'), { recursive: true });
        await fs.writeFile(path.join(pointer + '.recovery-records', 'batch-1', 'marker'), 'rec-evidence');
      } else {
        await fs.writeFile(pointer, JSON.stringify({ id: 'conflict-worker', transport: 'acp' }));
      }
      await command('/thread delete agy-parent');
      expect(response('/thread delete agy-parent')).toMatchObject({ success: true });
      expect(manager.getThread(target.id)).toBeUndefined();
      // Native worker files must remain byte-identical on disk.
      expect(await fs.readFile(nativeFile, 'utf8')).toBe('worker-native-bytes');
      if (kind === 'worker archive') {
        expect((await fs.readdir(pointer + '.detached-acp')).length).toBeGreaterThan(0);
      } else if (kind === 'worker allocation') {
        expect(await fs.readFile(pointer + '.allocation-unconfirmed', 'utf8')).toBe('alloc-evidence');
      } else if (kind === 'worker recovery-records') {
        expect(await fs.readFile(path.join(pointer + '.recovery-records', 'batch-1', 'marker'), 'utf8')).toBe('rec-evidence');
      } else {
        expect(await fs.readFile(pointer, 'utf8')).toBe(JSON.stringify({ id: 'conflict-worker', transport: 'acp' }));
      }
    });

  it.each(['/abort', '/clear', '/new'])('completes admission cancellation once during attachment initialization via %s', async recovery => {
    const initialization = deferred<void>();
    const inbox = {
      initialize: vi.fn(() => initialization.promise), mark: vi.fn(() => 1), claim: vi.fn(),
      cancelThread: vi.fn(), release: vi.fn(), destroy: vi.fn(), hasClaim: vi.fn(() => false),
    };
    (handler as any).fileInbox = inbox;
    const original = command('Request before recovery', 'pending-admission');
    await vi.waitFor(() => expect(inbox.initialize).toHaveBeenCalledOnce());
    await command(recovery);
    // Cancellation must not wait for attachment initialization to return.
    expect(response('pending-admission')).toMatchObject({ success: false });
    expect(inbox.release).toHaveBeenCalledWith('pending-admission', true);
    initialization.resolve();
    await original;
    expect(inbox.claim).not.toHaveBeenCalled();
    expect(executor.execute).not.toHaveBeenCalled();
    expect(send.mock.calls.filter(([value]) => value.type === 'response' && value.messageId === 'pending-admission')).toHaveLength(1);
    expect(response(recovery)).toMatchObject({ success: true });
  });

  it.each(['malformed', 'unreadable'])('isolates a %s sibling generation from healthy requests and preserves its execution barrier', async failure => {
    await manager.updateThread(threadId, { delegation: false });
    const sibling = await manager.createThread('broken-sibling', home, 'codex');
    await manager.contextResets.begin(sibling.id);
    await manager.contextResets.advanceGeneration(sibling.id);
    await manager.contextResets.complete(sibling.id);
    const filename = (manager.contextResets as any).file(sibling.id) + '.generation';
    if (failure === 'malformed') await fs.writeFile(filename, '{');
    else {
      await fs.rm(filename);
      await fs.mkdir(filename);
    }
    await command('Independent conversation', 'healthy');
    expect(response('healthy')).toMatchObject({ success: true });
    expect(executor.execute).toHaveBeenCalledOnce();
    expect(pool.getSummaries().find(thread => thread.id === sibling.id)).toMatchObject({ status: 'error' });
    expect(() => pool.getExecutor(sibling.id)).toThrow('generation');
    await command('/thread list');
    expect(response('/thread list')).toMatchObject({ success: true });
    await expect(pool.switchBackend({ type: 'pi' })).rejects.toThrow('generation');
    expect(executor.destroy).not.toHaveBeenCalled();
    const loaded = await ThreadManager.initialize(home);
    expect(loaded.listThreads()).toHaveLength(2);
    expect(() => loaded.getThread(sibling.id)).toThrow('generation');
  });

  it.each([false, true])('retires an existing AGY host before catalog cleanup despite a corrupt generation (exit failure=%s)', async fail => {
    await manager.updateThread(threadId, { backend: 'agy', delegation: false });
    pool.getExecutor(threadId);
    const generationFile = (manager.contextResets as any).file(threadId) + '.generation';
    await fs.mkdir(path.dirname(generationFile), { recursive: true });
    await fs.writeFile(generationFile, '{');
    expect(() => pool.getExecutor(threadId)).toThrow('generation');
    expect(() => pool.getBackendKey(threadId)).toThrow('generation');
    const order: string[] = [];
    const failure = new Error('Synthetic AGY retirement is unconfirmed');
    vi.mocked(executor.destroy).mockImplementation(async () => {
      order.push('host');
      if (fail) throw failure;
    });
    const catalogDestroy = vi.fn(async () => { order.push('catalog'); });
    (handler as any).scheduleInitialization = Promise.resolve({
      destroy: catalogDestroy,
    });
    try {
      if (fail) {
        await expect(handler.destroy()).rejects.toBe(failure);
        expect(catalogDestroy).toHaveBeenCalled();
        expect(pool.getExistingExecutor(threadId)).toBe(executor);
      } else {
        await expect(handler.destroy()).resolves.toBeUndefined();
        expect(order).toContain('host'); expect(order).toContain('catalog');
        expect(pool.getExistingExecutor(threadId)).toBeUndefined();
      }
      expect(() => manager.getThread(threadId)).toThrow('generation');
      expect(await fs.readFile(generationFile, 'utf8')).toBe('{');
      expect(executor.execute).not.toHaveBeenCalled();
      expect(executor.resetContext).not.toHaveBeenCalled();
    } finally { vi.mocked(executor.destroy).mockResolvedValue(undefined); }
  });

  it.each(['/status', '/context'])('preserves idle, error and paused states when reading %s', async query => {
    const update = vi.spyOn(manager, 'updateThread');
    const busy = vi.spyOn(pool, 'setThreadBusy');
    const before = manager.getDefaultThread().lastActiveAt;
    await command(query, 'idle');
    expect(response('idle').output).toContain('State: idle');
    expect(response('idle').output).not.toContain('running');

    pool.setThreadError(threadId, true);
    const raw = handler as any;
    const queued = [{ threadId, messageId: 'next', content: 'Do not echo this prompt' }];
    raw.threadQueues.set(threadId, queued);
    raw.pausedQueues.add(threadId);
    raw.pendingQueueConfirmations.set('valid', { info: { threadId, expiresAt: Date.now() + 60000 }, command: queued[0] });
    raw.pendingQueueConfirmations.set('expired', { info: { threadId, expiresAt: 0 }, command: queued[0] });
    raw.hostWaiters.set(threadId, [{ cancel: vi.fn() }]);
    const next = vi.spyOn(raw, 'startNextQueuedCommand');
    await command(query, 'paused');
    expect(response('paused').output).toContain('State: error');
    expect(response('paused').output).toContain('1 confirmed, 1 awaiting confirmation, 1 scheduled waiting');
    expect(response('paused').output).toContain('Queue paused');
    expect(response('paused').output).not.toContain(queued[0].content);
    expect(pool.getStatus(threadId)).toBe('error');
    expect(raw.pausedQueues.has(threadId)).toBe(true);
    expect(raw.threadQueues.get(threadId)).toEqual(queued);
    expect(raw.pendingQueueConfirmations.size).toBe(2);
    expect(next).not.toHaveBeenCalled();
    expect(busy).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(manager.getDefaultThread().lastActiveAt).toBe(before);
    expect(executor.execute).not.toHaveBeenCalled();
  });

  it.each(['/status', '/context'])('reads a cold paused thread without initializing any executor for %s', async query => {
    await manager.updateThread(threadId, { backend: 'agy', models: { agy: 'saved' } });
    const raw = handler as any;
    raw.pausedQueues.add(threadId);
    raw.threadQueues.set(threadId, [{ threadId, messageId: 'next', content: 'Continue' }]);
    const create = vi.spyOn(pool, 'getExecutor');
    await command(query);
    expect(response(query)).toMatchObject({ success: true, cwd: home, output: expect.stringContaining('State: idle') });
    expect(response(query).output).toContain('Queue paused');
    expect(response(query).output).toContain('saved (configured, native confirmation pending)');
    expect(create).not.toHaveBeenCalled();
    expect(pool.getExistingExecutor(threadId)).toBeUndefined();
  });

  it.each(['Ordinary request', '/status', '/context'])('finishes an invalidated %s waiting for abort cleanup exactly once', async content => {
    const cleanup = deferred<void>();
    (handler as any).abortOperations.set(threadId, cleanup.promise);
    const original = command(content, 'waiting-for-abort');
    await vi.waitFor(() => expect(send.mock.calls.some(([value]) => value.messageId === 'waiting-for-abort')).toBe(true));
    const abort = command('/abort', 'repeat-abort');
    await handler.destroy();
    cleanup.resolve();
    await Promise.all([original, abort]);
    (handler as any).abortOperations.delete(threadId);
    expect(response('waiting-for-abort')).toMatchObject({ success: false });
    expect(send.mock.calls.filter(([value]) => value.type === 'response' && value.messageId === 'waiting-for-abort')).toHaveLength(1);
    expect(executor.execute).not.toHaveBeenCalled();
  });

  it('detaches legacy unknown lanes despite inaccessible ownership, preserving preferences, files and sibling threads across restart', async () => {
    await manager.updateThread(threadId, { delegation: false, backend: 'codex', models: { codex: 'model' }, efforts: { codex: 'high' } });
    const sibling = await manager.createThread('sibling', home, 'pi');
    const before = manager.getThread(threadId)!;
    const ownership = `${delegation.laneStore.storageDirectory}.ownership`;
    await fs.mkdir(path.dirname(ownership), { recursive: true });
    await fs.writeFile(ownership, 'legacy unknown owner');
    const retained = path.join(home, 'retained-worker-files');
    await fs.writeFile(retained, 'uncollected changes');
    const preflight = vi.spyOn(delegation, 'assertThreadContextResettable').mockRejectedValue(new Error('Unknown legacy exit'));
    const cleanup = vi.spyOn(delegation, 'clearThreadContexts').mockRejectedValue(new Error('Inaccessible inventory'));
    await command('/clear');
    expect(response('/clear')).toMatchObject({ success: true });
    expect(preflight).not.toHaveBeenCalled();
    expect(cleanup).not.toHaveBeenCalled();
    const loaded = await ThreadManager.initialize(home);
    expect(loaded.getThread(threadId)).toEqual({ ...before, delegationWorkspaceGeneration: 1 });
    expect(loaded.getThread(sibling.id)).toEqual(sibling);
    expect(await fs.readFile(retained, 'utf8')).toBe('uncollected changes');
    expect(await fs.readFile(ownership, 'utf8')).toBe('legacy unknown owner');
    await handler.destroy();
    manager = loaded;
    const guard = new DirectoryGuard([home]);
    pool = new ThreadExecutorPool(manager, guard, { type: 'codex' }, () => executor, 5);
    handler = new MessageHandler({ send, trackTask: vi.fn(), onClose: vi.fn(), isConnected: () => true } as any,
      pool, manager, guard, { get: vi.fn(), set: vi.fn(), getAll: () => ({}), getConfigDir: () => home } as any);
    delegation = (handler as any).delegation;
    await command('Try execution');
    expect(response('Try execution')).toMatchObject({ success: true });
    expect(executor.execute).toHaveBeenCalledOnce();
    await command('/thread new recovered');
    expect(manager.getThreadByName('recovered')).toBeDefined();
    expect(await fs.readFile(ownership, 'utf8')).toBe('legacy unknown owner');
  });

  it.each([false, true])('keeps both threads usable with legacy storage before and after reset with delegation=%s', async enabled => {
    await manager.updateThread(threadId, { delegation: enabled });
    executor.configureDelegation = vi.fn();
    const sibling = await manager.createThread('unaffected', home, 'codex');
    await manager.updateThread(sibling.id, { delegation: enabled });
    const ownership = `${delegation.laneStore.storageDirectory}.ownership`;
    await fs.mkdir(path.dirname(ownership), { recursive: true });
    await fs.writeFile(ownership, 'legacy unknown owner');

    await command('Existing conversation', 'before-reset');
    expect(response('before-reset')).toMatchObject({ success: true });
    for (const reset of ['/clear', '/new']) {
      await command(reset);
      expect(response(reset)).toMatchObject({ success: true });
      await command('Continue conversation', `after-${reset}`);
      expect(response(`after-${reset}`)).toMatchObject({ success: true });
    }
    await handler.handleMessage({ type: 'command', messageId: 'sibling-chat', content: 'Existing sibling conversation', threadId: sibling.id });
    expect(response('sibling-chat')).toMatchObject({ success: true });
    expect(executor.execute).toHaveBeenCalledTimes(4);
    expect(await fs.readFile(ownership, 'utf8')).toBe('legacy unknown owner');
  });

  it.each(['/skill:fixture', '/compact'])('allows supported native %s despite historical ownership metadata', async content => {
    await manager.updateThread(threadId, { backend: 'pi', delegation: false });
    executor.compactWhenFull = vi.fn().mockResolvedValue({ success: true });
    const ownership = `${delegation.laneStore.storageDirectory}.ownership`;
    await fs.mkdir(path.dirname(ownership), { recursive: true });
    await fs.writeFile(ownership, 'legacy unknown owner');
    await handler.handleMessage({ type: 'command', messageId: 'native-with-history', content, threadId, isSlashCommand: true });
    expect(response('native-with-history')).toMatchObject({ success: true });
    expect(content === '/compact' ? executor.compactWhenFull : executor.execute).toHaveBeenCalledOnce();
    expect(await fs.readFile(ownership, 'utf8')).toBe('legacy unknown owner');
  });

  it('keeps corrupt worker inventory intact while starting a fresh conversation', async () => {
    executor.configureDelegation = vi.fn();
    const directory = delegation.laneStore.storageDirectory;
    await fs.mkdir(directory, { recursive: true });
    const record = path.join(directory, 'interrupted-worker.json');
    await fs.writeFile(record, '{"state":');
    await command('/new');
    expect(response('/new')).toMatchObject({ success: true });
    await command('Continue after interrupted storage');
    expect(response('Continue after interrupted storage')).toMatchObject({ success: true });
    expect(executor.execute).toHaveBeenCalledOnce();
    expect(await fs.readFile(record, 'utf8')).toBe('{"state":');
  });

  it('starts ordinary managed-enabled chat without inventory or ownership initialization', async () => {
    executor.configureDelegation = vi.fn();
    const inventory = vi.spyOn(delegation, 'pendingArtifactContext').mockRejectedValue(new Error('Inventory unavailable'));
    const initialize = vi.spyOn(delegation.laneStore, 'initialize').mockRejectedValue(new Error('Legacy dirty metadata'));
    const ownership = vi.spyOn((delegation as any).ownership, 'acquire').mockRejectedValue(new Error('Ownership unavailable'));
    await command('Answer without workers');
    expect(response('Answer without workers')).toMatchObject({ success: true });
    expect(executor.execute).toHaveBeenCalledOnce();
    expect(inventory).not.toHaveBeenCalled();
    expect(initialize).not.toHaveBeenCalled();
    expect(ownership).not.toHaveBeenCalled();
  });

  it('uses verified native ownership evidence without depending on legacy inventory health', async () => {
    await (delegation as any).ownership.acquire();
    const inventory = vi.spyOn(delegation.laneStore, 'initialize').mockRejectedValue(new Error('Metadata unreadable'));
    await manager.updateThread(threadId, { delegation: false });
    await command('Direct chat after proven shutdown');
    expect(response('Direct chat after proven shutdown')).toMatchObject({ success: true });
    expect(inventory).not.toHaveBeenCalled();
  });

  it('does not reuse a direct pointer while cancelled backend preparation can still write it', async () => {
    const preparing = deferred<void>();
    executor.configureDelegation = vi.fn(() => preparing.promise);
    const original = command('Configure backend', 'preparing');
    await vi.waitFor(() => expect(executor.configureDelegation).toHaveBeenCalled());
    await command('/abort');
    await command('Too early');
    expect(response('Too early')).toMatchObject({ success: false, error: expect.stringContaining('preparation is still pending') });
    await command('/clear');
    expect(response('/clear')).toMatchObject({ success: false, error: expect.stringContaining('preparation is still pending') });
    expect(executor.destroy).not.toHaveBeenCalled();
    expect(executor.resetContext).not.toHaveBeenCalled();
    preparing.resolve();
    await original;
    await command('/new');
    expect(response('/new')).toMatchObject({ success: true });
    expect(executor.execute).not.toHaveBeenCalled();
  });

  it('aborts a hanging result collection, recovers, and ignores late callbacks and old busy completion', async () => {
    executor.configureDelegation = vi.fn();
    const collection = deferred<any[]>();
    const cleanup = deferred<void>();
    let closed = false;
    const scope: DelegationScope = {
      isClosed: () => closed, hasTasks: () => true, hasPendingResults: () => true,
      getLaunchRevision: () => 1, beginExecution: vi.fn(), finishExecution: vi.fn(),
      getRetainedResults: () => [], collectPendingResults: vi.fn(() => collection.promise),
      checkArtifactCloseout: vi.fn(async () => []), invoke: vi.fn(), waitingExecutor: () => undefined,
      waitingInputCount: () => 0, close: vi.fn(() => { closed = true; return cleanup.promise; }),
    };
    vi.spyOn(delegation, 'begin').mockReturnValueOnce(scope);
    // Register the synthetic scope so cancellation exercises the real bounded wait.
    (delegation as any).scopes.set(threadId, scope);
    let oldOptions!: ExecuteOptions;
    vi.mocked(executor.execute).mockImplementationOnce(async (_text, options) => { oldOptions = options!; return { success: true }; });
    const oldTurn = command('Old request', 'old');
    await vi.waitFor(() => expect(scope.collectPendingResults).toHaveBeenCalledOnce());
    const abort = command('/abort');
    await vi.waitFor(() => expect(executor.abort).toHaveBeenCalled());
    expect(closed).toBe(true);
    await abort;
    expect(response('/abort')).toMatchObject({ success: true });
    await command('/clear');
    expect(response('/clear')).toMatchObject({ success: true });
    (delegation as any).scopes.delete(threadId);
    await manager.updateThread(threadId, { delegation: false });
    const nextResult = deferred<ExecuteResult>();
    vi.mocked(executor.execute).mockImplementationOnce(() => nextResult.promise);
    const nextTurn = command('New request', 'next');
    await vi.waitFor(() => expect(executor.execute).toHaveBeenCalledTimes(2));
    send.mockClear();
    oldOptions.onStream?.('Late text');
    oldOptions.onToolUse?.({ id: 'late-tool', name: 'Read', input: {} });
    expect(oldOptions.onApprovalRequest?.({ requestId: 'late-approval', description: 'Late approval' } as any)).toBe(false);
    collection.resolve([]);
    cleanup.resolve();
    await oldTurn;
    expect(send).not.toHaveBeenCalled();
    expect(pool.isThreadBusy(threadId)).toBe(true);
    nextResult.resolve({ success: true });
    await nextTurn;
    expect(response('next')).toMatchObject({ success: true });
    expect(pool.isThreadBusy(threadId)).toBe(false);
  });

  it('blocks conflicting execution with delegation off but keeps management and reset available', async () => {
    await manager.updateThread(threadId, { delegation: false });
    (delegation as any).workspaces.set(home, { id: 'old-worker', threadId, quarantined: true, detached: true });
    await command('Run code');
    expect(response('Run code')).toMatchObject({ success: false, error: expect.stringContaining('confirmed worker exit') });
    expect(executor.execute).not.toHaveBeenCalled();
    await command('/clear');
    await command('/thread list');
    await command('/thread new safe');
    expect(response('/clear')).toMatchObject({ success: true });
    expect(response('/thread list')).toMatchObject({ success: true });
    expect(manager.getThreadByName('safe')).toBeDefined();
    await command('Still blocked');
    expect(executor.execute).not.toHaveBeenCalled();
    (delegation as any).workspaces.clear();
  });

  it.each(['dsh', 'codex'] as const)('reports unsupported %s native commands without requiring writer evidence', async backend => {
    await manager.updateThread(threadId, { backend });
    const safety = vi.spyOn(delegation, 'assertExecutionSafe').mockRejectedValue(new Error('Synthetic uncertain writer'));
    await handler.handleMessage({ type: 'command', messageId: 'unsupported-native',
      content: '/unsupported', threadId, isSlashCommand: true });
    expect(response('unsupported-native')).toMatchObject({ success: false,
      error: expect.stringContaining(backend === 'dsh' ? 'DSH' : 'Codex') });
    expect(safety).not.toHaveBeenCalled();
    expect(executor.execute).not.toHaveBeenCalled();
  });

  it.each(['chat', 'compact'] as const)('sends one cancellation response on shutdown before late %s completion', async mode => {
    const result = deferred<ExecuteResult>();
    const run = vi.fn(() => result.promise);
    if (mode === 'chat') executor.execute = run;
    else executor.compactWhenFull = run;
    const active = command(mode === 'chat' ? 'Wait for shutdown' : '/compact', 'shutdown-request');
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    try {
      await handler.destroy();
      await handler.destroy();
      expect(response('shutdown-request')).toMatchObject({ success: false, error: expect.stringMatching(/cancel.*shutting down/i) });
    } finally {
      result.resolve({ success: true, output: 'Late native completion' });
      await active;
    }
    expect(send.mock.calls.map(([value]) => value).filter(value => value.type === 'response' && value.messageId === 'shutdown-request')).toHaveLength(1);
  });

  it.each([
    ['/skill:fixture', false], ['/skill:fixture', true], ['/compact', false], ['/compact', true],
  ] as const)('guards native %s after bounded abort with delegation=%s until worker exit is confirmed', async (content, enabled) => {
    await manager.updateThread(threadId, { backend: 'pi', delegation: enabled });
    executor.compactWhenFull = vi.fn().mockResolvedValue({ success: true });
    let stopped = false;
    const workspaces = (delegation as any).workspaces;
    workspaces.set(home, { id: 'detached-worker', threadId, quarantined: false, detached: true,
      permitsDirectExecution: () => stopped });
    const native = (id: string) => handler.handleMessage({ type: 'command', messageId: id,
      content, threadId, isSlashCommand: true });
    try {
      pool.setThreadBusy(threadId, true);
      await command('/abort');
      expect(pool.isThreadBusy(threadId)).toBe(false);
      await native('blocked-native');
      expect(response('blocked-native')).toMatchObject({ success: false, error: expect.stringContaining('may still write files') });
      await command('/clear');
      expect(response('/clear')).toMatchObject({ success: true });
      await native('blocked-after-clear');
      expect(response('blocked-after-clear')).toMatchObject({ success: false });
      expect(executor.execute).not.toHaveBeenCalled();
      expect(executor.compactWhenFull).not.toHaveBeenCalled();
      stopped = true;
      await native('safe-native');
      expect(response('safe-native')).toMatchObject({ success: true });
      expect(content === '/compact' ? executor.compactWhenFull : executor.execute).toHaveBeenCalledOnce();
    } finally { workspaces.clear(); }
  });

  it.each(['/skill:fixture', '/compact'])('does not dispatch native %s after cancellation during writer checks', async content => {
    await manager.updateThread(threadId, { backend: 'pi', delegation: false });
    executor.compactWhenFull = vi.fn().mockResolvedValue({ success: true });
    const checking = deferred<void>();
    const guard = vi.spyOn(delegation, 'assertExecutionSafe').mockReturnValueOnce(checking.promise);
    const running = handler.handleMessage({ type: 'command', messageId: 'native-check', content, threadId, isSlashCommand: true });
    await vi.waitFor(() => expect(guard).toHaveBeenCalledOnce());
    const aborting = command('/abort');
    try {
      await vi.waitFor(() => expect(executor.abort).toHaveBeenCalledOnce());
    } finally {
      checking.resolve();
      await Promise.all([running, aborting]);
    }
    expect(executor.execute).not.toHaveBeenCalled();
    expect(executor.compactWhenFull).not.toHaveBeenCalled();
    expect(response('/abort')).toMatchObject({ success: true });
  });

  it.each(['/skill:fixture', '/compact'])('blocks native %s while cancelled backend preparation remains pending', async content => {
    await manager.updateThread(threadId, { backend: 'pi', delegation: false });
    executor.compactWhenFull = vi.fn().mockResolvedValue({ success: true });
    const preparation = deferred<void>();
    (handler as any).coordinatorPreparations.set(threadId, preparation.promise);
    try {
      await handler.handleMessage({ type: 'command', messageId: 'pending-native', content, threadId, isSlashCommand: true });
      expect(response('pending-native')).toMatchObject({ success: false, error: expect.stringContaining('preparation is still pending') });
      expect(executor.execute).not.toHaveBeenCalled();
      expect(executor.compactWhenFull).not.toHaveBeenCalled();
    } finally {
      preparation.resolve();
      (handler as any).coordinatorPreparations.delete(threadId);
    }
  });

  it('preserves model settings when recovery cancels the request before native retry preparation starts', async () => {
    await manager.updateThread(threadId, { models: { codex: 'saved-model' } });
    executor.clearModel = vi.fn();
    vi.mocked(executor.execute).mockResolvedValueOnce({ success: false, error: 'model saved-model not found' });
    vi.spyOn(handler as any, 'withCoordinatorPreparation').mockImplementationOnce(async (_id, operation) => {
      await command('/abort', 'cancel-before-retry');
      return (operation as () => Promise<unknown>)();
    });
    await command('Request before recovery', 'old-model-request');
    expect(response('cancel-before-retry')).toMatchObject({ success: true });
    expect(manager.getThread(threadId)?.models?.codex).toBe('saved-model');
    expect(executor.clearModel).not.toHaveBeenCalled();
    expect(executor.execute).toHaveBeenCalledOnce();
  });

  it('retains a direct pointer until shutdown settles, permits management, then retries reset', async () => {
    pool.getExecutor(threadId);
    const pointer = manager.getSessionFilePath(threadId);
    await fs.writeFile(pointer, 'native-pointer');
    const exit = deferred<void>();
    vi.mocked(executor.destroy).mockReturnValue(exit.promise);
    await command('/clear');
    expect(response('/clear')).toMatchObject({ success: false, error: expect.stringContaining('shutdown timed out') });
    expect(await fs.readFile(pointer, 'utf8')).toBe('native-pointer');
    expect(executor.resetContext).not.toHaveBeenCalled();
    await command('/thread new after-partial');
    await command('/thread list');
    await command('/abort');
    expect(response('/abort')).toMatchObject({ success: true });
    expect(manager.getThreadByName('after-partial')).toBeDefined();
    await command('Do not resume');
    expect(executor.execute).not.toHaveBeenCalled();
    exit.resolve();
    await command('/new');
    expect(response('/new')).toMatchObject({ success: true });
    expect(executor.destroy).toHaveBeenCalledOnce();
    expect(executor.resetContext).toHaveBeenCalledOnce();
    await expect(fs.stat(pointer)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('serializes concurrent resets and remains retryable after durable generation persistence fails', async () => {
    const hold = deferred<void>();
    const begin = manager.contextResets.begin.bind(manager.contextResets);
    vi.spyOn(manager.contextResets, 'begin').mockImplementationOnce(async id => { await begin(id); await hold.promise; });
    const first = command('/clear', 'first');
    await vi.waitFor(() => expect(manager.contextResets.isPending(threadId)).toBe(true));
    await command('/new', 'concurrent');
    expect(response('concurrent')).toMatchObject({ success: false, error: expect.stringContaining('operation') });
    const fail = vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('Synthetic reset persistence failure'));
    hold.resolve();
    await first;
    expect(response('first')).toMatchObject({ success: false });
    expect(manager.contextResets.generation(threadId)).toBe(0);
    const loaded = await ThreadManager.initialize(home);
    expect(() => loaded.contextResets.assertReady(threadId)).toThrow('incomplete');
    expect(executor.resetContext).not.toHaveBeenCalled();
    fail.mockRestore();
    await command('/new', 'retry');
    expect(response('retry')).toMatchObject({ success: true });
    expect(manager.getThread(threadId)?.delegationWorkspaceGeneration).toBe(1);
    await command('/clear', 'repeated');
    expect(manager.getThread(threadId)?.delegationWorkspaceGeneration).toBe(2);
  });

  it('releases an orphaned foreground busy flag after confirmed reset', async () => {
    pool.setThreadBusy(threadId, true);
    await command('/clear');
    expect(response('/clear')).toMatchObject({ success: true });
    expect(pool.isThreadBusy(threadId)).toBe(false);
    await command('Fresh request');
    expect(response('Fresh request')).toMatchObject({ success: true });
  });

  async function withConcurrentResetFixture(run: (fixture: {
    clearing: Promise<void>;
    initializationEntered: Promise<void>;
    destructionEntered: Promise<void>;
    abortEntered: Promise<void>;
    releaseInitialization: () => void;
    releaseDestruction: () => void;
    startAbort: () => Promise<void>;
    phase: (entered: Promise<void>, operation: Promise<void>, name: string) => Promise<void>;
  }) => Promise<void>): Promise<void> {
    pool.getExecutor(threadId);
    (pool as any).contextResetShutdownTimeoutMs = 2_000;
    const pointer = manager.getSessionFilePath(threadId);
    await fs.writeFile(pointer, 'old pointer');
    const initialization = deferred<void>();
    const initializationEntered = deferred<void>();
    const destructionEntered = deferred<void>();
    const abortEntered = deferred<void>();
    const destruction = deferred<void>();
    const abortion = deferred<boolean>();
    const begin = manager.contextResets.begin.bind(manager.contextResets);
    vi.spyOn(manager.contextResets, 'begin').mockImplementationOnce(async id => {
      initializationEntered.resolve();
      await initialization.promise;
      await begin(id);
    });
    vi.mocked(executor.destroy).mockImplementationOnce(() => {
      destructionEntered.resolve();
      return destruction.promise;
    });
    vi.mocked(executor.abort).mockResolvedValueOnce(true).mockImplementationOnce(async () => {
      abortEntered.resolve();
      await abortion.promise;
      await fs.writeFile(pointer, 'late abort write');
      return true;
    });
    const operations: Promise<void>[] = [];
    const start = (content: string, id: string) => {
      const operation = command(content, id);
      operations.push(operation);
      return operation;
    };
    // Keep the cleanup watchdog live even while a scenario controls its clock.
    const setPhaseTimeout = setTimeout;
    const clearPhaseTimeout = clearTimeout;
    const phase = async (entered: Promise<void>, operation: Promise<void>, name: string) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        // Fail inside the existing five-second test budget so finally can drain.
        await Promise.race([entered, operation.then(() => {
          throw new Error(`Command completed before ${name}`);
        }), new Promise<never>((_, reject) => {
          timer = setPhaseTimeout(() => reject(new Error(`Fixture did not enter ${name}`)), 4_000);
        })]);
      } finally { if (timer) clearPhaseTimeout(timer); }
    };
    try {
      const clearing = start('/clear', 'clearing');
      await run({ clearing, initializationEntered: initializationEntered.promise,
        destructionEntered: destructionEntered.promise, abortEntered: abortEntered.promise,
        releaseInitialization: () => initialization.resolve(), releaseDestruction: () => destruction.resolve(),
        startAbort: () => start('/abort', 'concurrent-abort'), phase });
    } finally {
      initialization.resolve();
      destruction.resolve();
      abortion.resolve(true);
      const settled = await Promise.allSettled(operations);
      for (const result of settled) if (result.status === 'rejected') throw result.reason;
    }
  }

  it('keeps reset pending when a concurrent abort can still rewrite the direct pointer', async () => {
    // Advance only the fixture clock while initialization is blocked: no real
    // filesystem operation needs to finish within the old one-second poll.
    await withConcurrentResetFixture(async fixture => {
      await fixture.phase(fixture.initializationEntered, fixture.clearing, 'reset initialization');
      const destroying = fixture.phase(fixture.destructionEntered, fixture.clearing, 'executor shutdown');
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        await vi.advanceTimersByTimeAsync(1_001);
        expect(executor.destroy).not.toHaveBeenCalled();
      } finally { vi.useRealTimers(); }
      fixture.releaseInitialization();
      await destroying;
      expect(executor.destroy).toHaveBeenCalledOnce();
      const aborting = fixture.startAbort();
      await fixture.phase(fixture.abortEntered, aborting, 'concurrent abort');
      expect(executor.abort).toHaveBeenCalledTimes(2);
      fixture.releaseDestruction();
      await fixture.clearing;
      expect(response('clearing')).toMatchObject({ success: false, error: expect.stringContaining('abort is still pending') });
      expect(manager.contextResets.isPending(threadId)).toBe(true);
    });
    const pointer = manager.getSessionFilePath(threadId);
    expect(response('concurrent-abort')).toMatchObject({ success: true });
    expect(await fs.readFile(pointer, 'utf8')).toBe('late abort write');
    await command('/new', 'retry');
    expect(response('retry')).toMatchObject({ success: true });
    await expect(fs.stat(pointer)).rejects.toMatchObject({ code: 'ENOENT' });
    await command('/clear', 'later-clear');
    expect(response('later-clear')).toMatchObject({ success: true });
  });

  it.each(['initialization', 'shutdown', 'abort'] as const)(
    'drains admitted reset work when the fixture fails during %s', async failurePhase => {
      await expect(withConcurrentResetFixture(async fixture => {
        await fixture.phase(fixture.initializationEntered, fixture.clearing, 'reset initialization');
        if (failurePhase !== 'initialization') {
          fixture.releaseInitialization();
          await fixture.phase(fixture.destructionEntered, fixture.clearing, 'executor shutdown');
          if (failurePhase === 'abort') {
            const aborting = fixture.startAbort();
            await fixture.phase(fixture.abortEntered, aborting, 'concurrent abort');
          }
        }
        throw new Error('Synthetic fixture assertion failure');
      })).rejects.toThrow('Synthetic fixture assertion failure');
      expect(response('clearing')).toBeDefined();
      expect(executor.destroy).toHaveBeenCalledOnce();
      if (failurePhase === 'abort') expect(response('concurrent-abort')).toMatchObject({ success: true });
      await command('/new', 'after-fixture-failure');
      expect(response('after-fixture-failure')).toMatchObject({ success: true });
      await expect(fs.stat(manager.getSessionFilePath(threadId))).rejects.toMatchObject({ code: 'ENOENT' });
    });

  it('rejects /thread delete default early without mutating target, workers, bridges or native executor data', async () => {
    const defaultExecutor = pool.getExecutor(threadId);
    const pointer = path.join(home, 'protected-default-session.json');
    await fs.writeFile(pointer, 'preserved default conversation');
    (defaultExecutor as any).deleteThreadData = vi.fn(async () => fs.rm(pointer));
    expect(pool.isThreadBusy(threadId)).toBe(false);
    const before = { ...manager.getThread(threadId)! };
    const bridge = { close: vi.fn().mockResolvedValue(undefined) };
    (handler as any).delegationBridges.set(threadId, bridge);

    const sibling = await manager.createThread('healthy-sibling', home, 'codex');

    stubDeletionPreflight();
    const poolDestroySpy = vi.spyOn(pool, 'destroyThread');
    const managerDeleteSpy = vi.spyOn(manager, 'deleteThread');
    const cancelThreadSpy = vi.spyOn(delegation, 'cancelThread');
    const deleteWorkerLanesSpy = vi.spyOn(delegation, 'deleteWorkerLanes');
    const deleteDelegationThreadSpy = vi.spyOn(delegation.store, 'deleteThread');
    const configSetSpy = vi.spyOn((handler as any).config, 'set');

    await handler.handleMessage({
      type: 'command',
      messageId: 'del-default-attempt',
      content: '/thread delete default',
      threadId: sibling.id,
    });

    expect(response('del-default-attempt')).toMatchObject({
      success: false,
      error: 'Cannot delete the default thread.',
    });

    expect((defaultExecutor as any).deleteThreadData).not.toHaveBeenCalled();
    expect(defaultExecutor.destroy).not.toHaveBeenCalled();
    expect(poolDestroySpy).not.toHaveBeenCalled();
    expect(managerDeleteSpy).not.toHaveBeenCalled();
    expect(cancelThreadSpy).not.toHaveBeenCalled();
    expect(deleteWorkerLanesSpy).not.toHaveBeenCalled();
    expect(deleteDelegationThreadSpy).not.toHaveBeenCalled();
    expect(configSetSpy).not.toHaveBeenCalled();
    expect(bridge.close).not.toHaveBeenCalled();
    expect((handler as any).delegationBridges.get(threadId)).toBe(bridge);
    expect(await fs.readFile(pointer, 'utf8')).toBe('preserved default conversation');
    expect((await ThreadManager.initialize(home)).getThread(threadId)).toEqual(before);

    expect(manager.getDefaultThread().id).toBe(threadId);
    expect(manager.getThread(threadId)).toBeDefined();
    expect(pool.getExistingExecutor(threadId)).toBe(defaultExecutor);
    expect(pool.isThreadBusy(threadId)).toBe(false);
    expect(manager.listThreads().map(t => t.name)).toContain('default');

    await handler.handleMessage({
      type: 'command',
      messageId: 'del-sibling-allowed',
      content: '/thread delete healthy-sibling',
      threadId,
    });

    expect(response('del-sibling-allowed')).toMatchObject({
      success: true,
      output: expect.stringContaining('healthy-sibling'),
    });
    expect(managerDeleteSpy).toHaveBeenCalledWith(sibling.id);
    expect(poolDestroySpy).toHaveBeenCalledWith(sibling.id, { forThreadDeletion: true });
    expect(manager.getThread(sibling.id)).toBeUndefined();
    expect(manager.listThreads().map(t => t.name)).not.toContain('healthy-sibling');
  });
});
