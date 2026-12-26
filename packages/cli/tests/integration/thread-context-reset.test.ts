import { AgyAcpRuntime } from '../../src/executor/agy/AgyAcpRuntime';
import { AgyExecutor } from '../../src/executor/AgyExecutor';
import { detachAgySelection } from '../../src/executor/agy/AgySessionSelection';
import { captureAgyDeletionTarget } from '../../src/delegation/AgySessionDeletion';
import { crashAgyOverlay } from '../scheduling/agyHookCrashFixture';
import { randomUUID } from 'crypto';
import { captureCodexDeletionTarget } from '../../src/delegation/NativeSessionDeletion';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs/promises';
import fsSync, { existsSync, readFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { isMainThread } from 'worker_threads';
import { MessageHandler } from '../../src/client/MessageHandler';
import { ThreadManager } from '../../src/thread/ThreadManager';
import { ThreadExecutorPool } from '../../src/thread/ThreadExecutorPool';
import { DirectoryGuard } from '../../src/security/DirectoryGuard';
import { DelegationManager } from '../../src/delegation/DelegationManager';
import { DelegatedWorkerSessionStore, type DelegatedWorkerLane } from '../../src/delegation/DelegatedWorkerSessionStore';
import { DELEGATION_BACKENDS, type DelegationBackend } from '../../src/delegation/contract';
import type { IExecutor } from '../../src/executor/IExecutor';
import type { ExecutorConfig } from '../../src/types/config';
import { DshExecutor } from '../../src/executor/DshExecutor';
import { runGit } from '../../src/delegation/GitCheckpoint';
import { completedLegacyDiscard, LegacyWorkspaceCleanup } from '../../src/delegation/LegacyWorkspaceCleanup';

vi.mock('../../src/delegation/OwnershipRuntime', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/delegation/OwnershipRuntime')>();
  const { syntheticOwnershipRuntime } = await import('../delegation/syntheticOwnershipRuntime');
  return syntheticOwnershipRuntime(actual);
});

// This file never launches an ACP backend. The fresh-worker startup assertion
// uses the production runtime/overlay with an allocation-only synthetic transport.
vi.mock('../../src/executor/acp/AcpClient', () => ({ AcpClient: class {
  private exit!: () => void;
  private exited = new Promise<void>(resolve => { this.exit = resolve; });
  async initialize() { return {}; }
  async newSessionWithSetup(_cwd: string, _mcp: unknown, setup: any) {
    const session = { sessionId: 'synthetic-new-worker', configOptions: [] };
    await setup(session, () => { throw new Error('Unexpected settings control'); }); return session;
  }
  async loadSessionWithSetup() { throw new Error('Fresh worker must never load old history'); }
  async prompt() { throw new Error('No model prompt in reset fixture'); }
  sessionAdmission() { return {}; }
  destroy() { this.exit(); }
  waitForExit() { return this.exited; }
  async waitForManagedProcessGroupExit() {}
} }));

describe('thread-wide conversation reset', () => {
  let home: string;
  let project: string;
  let threads: ThreadManager;
  let pool: ThreadExecutorPool;
  let handler: MessageHandler;
  let expectedShutdownFailure = false;
  let delegation: DelegationManager;
  let threadId: string;
  let siblingId: string;
  let sent: any[];
  let requestNumber: number;
  let factory: ReturnType<typeof vi.fn>;
  let current: IExecutor;
  const originalHomedir = os.homedir.bind(os);
  const pointer = (backend: string, id: string) => path.join(home, '.remote-cli', `${backend}-sessions`, `${id}.json`);
  const write = async (file: string, value = 'preserved fixture') => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, value);
    return file;
  };
  const send = async (content: string, target = threadId) => {
    const messageId = `request-${++requestNumber}`;
    await handler.handleMessage({ type: 'command', messageId, threadId: target, content,
      isSlashCommand: content.startsWith('/'), timestamp: Date.now() } as any);
    return sent.filter(message => message.type === 'response' && message.messageId === messageId).at(-1);
  };
  const attach = () => {
    const guard = new DirectoryGuard([home]);
    const config: ExecutorConfig = { type: 'codex' };
    factory = vi.fn((_guard, _config, cwd, id) => {
      const saved = existsSync(pointer('codex', id)) ? readFileSync(pointer('codex', id), 'utf8') : null;
      return { saved, execute: vi.fn(async () => ({ success: true, output: 'Fresh answer' })),
        getCurrentWorkingDirectory: () => cwd, setWorkingDirectory: vi.fn(), resetContext: vi.fn(),
        abort: vi.fn(), destroy: vi.fn(async () => {}), waitForExit: vi.fn(async () => {}) };
    });
    pool = new ThreadExecutorPool(threads, guard, config, factory);
    sent = [];
    requestNumber = 0;
    handler = new MessageHandler({ send: message => sent.push(message), isConnected: () => true } as any,
      pool, threads, guard, { get: key => key === 'executor' ? config : undefined,
        getSharedSymlinks: () => [],
        getConfigDir: () => path.join(home, '.remote-cli') } as any);
    delegation = (handler as any).delegation;
  };
  const reload = async () => {
    await handler.destroy();
    threads = await ThreadManager.initialize(home);
    attach();
  };
  const lane = async (backend: DelegationBackend, owner = threadId, generation = 3) => {
    const result = await delegation.laneStore.acquire({ threadId: owner, backend, workingDirectory: project,
      workspaceGeneration: generation }, { pooled: true });
    await write(pointer(backend, result.lane.executorThreadId), backend === 'agy' ? JSON.stringify({ id: 'synthetic-old-worker' }) : 'old worker conversation');
    if (backend === 'dsh') await write(pointer(backend, result.lane.executorThreadId).replace('.json', '.handoff.json'), 'old worker summary');
    return result.lane;
  };
  const ready = async (...lanes: DelegatedWorkerLane[]) => {
    for (const value of lanes) await delegation.laneStore.markReady(value.id);
  };
  const seedDirect = async () => {
    for (const backend of DELEGATION_BACKENDS) {
      await write(pointer(backend, threadId), backend === 'agy' ? JSON.stringify({ id: 'old-direct-conversation' }) : 'old direct conversation');
      await write(pointer(backend, siblingId), backend === 'agy' ? JSON.stringify({ id: 'sibling-conversation' }) : 'sibling conversation');
    }
    await write(pointer('dsh', threadId).replace('.json', '.handoff.json'), 'old compact summary');
  };
  const assertBlocked = async () => {
    expect(() => pool.getExecutor(threadId)).toThrow('incomplete');
    await expect(delegation.laneStore.acquire({ threadId, backend: 'codex', workingDirectory: project, workspaceGeneration: 3 },
      { pooled: true })).rejects.toThrow('incomplete');
    expect(() => delegation.begin({ thread: threads.getThread(threadId)!, cwd: project,
      backend: 'codex', config: { type: 'codex' }, messageId: 'blocked', onToolUse: vi.fn(), onToolResult: vi.fn(), onNotice: vi.fn() }))
      .toThrow('incomplete');
    await expect(pool.switchThreadBackend(threadId, 'pi')).rejects.toThrow('incomplete');
    await expect(pool.switchBackend({ type: 'pi' })).rejects.toThrow('incomplete');
    for (const command of ['ordinary prompt', '/skills', '/compact', '/backend 1 @', '/resume', '/session detach', '/model']) {
      expect(await send(command)).toMatchObject({ success: false, error: expect.stringContaining('incomplete') });
    }
    expect(factory).not.toHaveBeenCalled();
  };

  beforeEach(async () => {
    expect(isMainThread).toBe(true);
    expectedShutdownFailure = false;
    home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'thread-context-reset-')));
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.spyOn(os, 'homedir').mockImplementation(() => process.env.HOME || process.env.USERPROFILE || originalHomedir());
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    project = path.join(home, 'project');
    await fs.mkdir(project);
    threads = await ThreadManager.initialize(home);
    threadId = threads.getDefaultThread().id;
    siblingId = (await threads.createThread('sibling', project, 'pi')).id;
    await threads.updateThread(threadId, { workingDirectory: project, delegationWorkspaceGeneration: 3,
      sessionId: 'old-session', delegation: false, backend: 'codex', models: { codex: 'saved-model' }, efforts: { codex: 'high' } });
    attach();
  });
  afterEach(async () => {
    if (expectedShutdownFailure) await expect(handler.destroy()).rejects.toThrow('storage ownership was retained');
    else await handler?.destroy();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await fs.rm(home, { recursive: true, force: true });
  });

  it('routes the actual worker-card clear handler for a legacy AGY lane without erasing history', async () => {
    const worker = await lane('agy'); await ready(worker);
    await write(pointer('agy', worker.executorThreadId), JSON.stringify({ id: 'synthetic-legacy-worker' }));
    const history = await write(path.join(home, '.remote-cli', 'agy-homes', worker.executorThreadId, 'history.fixture'), 'Synthetic original history');
    (handler as any).workerContextResetSupported = true;
    await handler.handleMessage({ type: 'worker_context_reset', messageId: 'synthetic-clear-card', threadId,
      laneId: worker.id, generation: worker.contextGeneration ?? 0 } as any);
    expect(sent).toContainEqual(expect.objectContaining({ type: 'worker_context_reset_result', messageId: 'synthetic-clear-card', success: true }));
    expect(existsSync(pointer('agy', worker.executorThreadId))).toBe(false);
    expect(await fs.readFile(history, 'utf8')).toBe('Synthetic original history');
    expect(factory).not.toHaveBeenCalled();
    const next = await delegation.laneStore.acquire({ threadId, backend: 'agy', workingDirectory: project, workspaceGeneration: 3 }, { pooled: true });
    expect(next.lane.id).toBe(worker.id); expect(next.lane.contextGeneration).toBe(2);
    await delegation.laneStore.markReady(next.lane.id);
  });

  async function savedAgyWorker(settled: boolean, groupExit = true) {
    const worker = await lane('agy');
    const id = randomUUID();
    const selection = pointer('agy', worker.executorThreadId);
    const policy = selection + '.worker-policy';
    const proof = JSON.stringify({ sessionId: id, policy: 'hook-denial-v2', settled, closed: true, claim: randomUUID() });
    const history = await write(path.join(home, '.remote-cli', 'agy-homes', worker.executorThreadId,
      '.gemini', 'antigravity-cli', 'conversations', id + '.db'), 'Original database');
    await write(selection, JSON.stringify({ id, transport: 'acp', retired: false, savedAt: new Date().toISOString() }));
    await write(policy, proof);
    const target = await captureAgyDeletionTarget({ sessionId: id, executorThreadId: worker.executorThreadId,
      home, cwd: project, command: 'synthetic-never-spawn' });
    const store = delegation.laneStore;
    await store.markRunning(worker.id);
    await store.captureNativeSession(worker.id, worker.contextGeneration ?? 0, target);
    await store.markShutdownConfirmed(worker.id, worker.contextGeneration ?? 0, groupExit);
    await ready(worker);
    const identity = { threadId, backend: 'agy' as const, workingDirectory: project, workspaceGeneration: 3 };
    return { worker, selection, policy, proof, target, history, identity };
  }

  it.each([true, false])('clears a real worker proof and admits fresh AGY allocation (settled: %s)', async settled => {
    const { worker, selection, policy, proof, target, history, identity } = await savedAgyWorker(settled);
    (handler as any).workerContextResetSupported = true;
    await handler.handleMessage({ type: 'worker_context_reset', messageId: 'clear-proof', threadId, laneId: worker.id, generation: 0 } as any);
    expect(sent).toContainEqual(expect.objectContaining({ type: 'worker_context_reset_result', messageId: 'clear-proof', success: true }));
    expect(existsSync(selection)).toBe(false);
    expect(existsSync(policy)).toBe(false);
    const archive = selection + '.recovery-records';
    const [batch] = await fs.readdir(archive);
    expect(await fs.readFile(path.join(archive, batch, path.basename(policy)), 'utf8')).toBe(proof);
    await reload();
    const next = await delegation.laneStore.acquire(identity, { pooled: true });
    expect(next.lane).toMatchObject({ id: worker.id, contextGeneration: 2, nativeSessionHistory: [target] });
    await delegation.laneStore.markRunning(worker.id);
    const executor = new AgyExecutor(new DirectoryGuard([home]), { threadId: worker.executorThreadId,
      delegationWorker: true, initialWorkingDirectory: project, agyCommand: 'synthetic-never-spawn' });
    try {
      const runtime: AgyAcpRuntime = await (executor as any).runtime();
      await runtime.start();
      expect(JSON.parse(await fs.readFile(policy, 'utf8')).sessionId).toBe('synthetic-new-worker');
    } finally { await executor.destroy(); }
    await delegation.laneStore.markShutdownConfirmed(worker.id, 2, true);
    await ready(worker);
    await delegation.resetWorkerContext(threads.getThread(threadId)!, worker.id, 0);
    expect(JSON.parse(await fs.readFile(selection, 'utf8')).id).toBe('synthetic-new-worker');
    expect(await fs.readFile(history, 'utf8')).toBe('Original database');
  });

  it('repairs a verified pre-upgrade Clear even after a failed retry and restart', async () => {
    const { worker, selection, policy, proof, identity, history, target } = await savedAgyWorker(false);
    const store = delegation.laneStore;
    await store.clearContext(worker.id, 0, identity, async () => { expect(detachAgySelection(selection)).toBe(true); });
    // Model a previous release advancing the generation without ever starting a new native session.
    await fs.rename(policy, policy + '.held');
    const retry = await store.acquire(identity, { pooled: true });
    await store.markRunning(retry.lane.id);
    await store.markShutdownConfirmed(worker.id, 2, true);
    await ready(worker);
    await fs.rename(policy + '.held', policy);
    await reload();
    const next = await delegation.laneStore.acquire(identity, { pooled: true });
    expect(next.lane).toMatchObject({ id: worker.id, contextGeneration: 3, lastClearedGeneration: 0, nativeSessionHistory: [target] });
    expect(existsSync(policy)).toBe(false);
    const archive = selection + '.recovery-records';
    const [batch] = await fs.readdir(archive);
    expect(await fs.readFile(path.join(archive, batch, path.basename(policy)), 'utf8')).toBe(proof);
    expect(await fs.readFile(history, 'utf8')).toBe('Original database');
    await ready(worker);
  });

  it('finishes an interrupted pre-upgrade detach with the pending creation receipt after restart', async () => {
    const { worker, selection, policy, identity, history, target } = await savedAgyWorker(false);
    await expect(delegation.laneStore.clearContext(worker.id, 0, identity, async () => {
      expect(detachAgySelection(selection)).toBe(true);
      throw new Error('Synthetic interruption');
    })).rejects.toThrow('Synthetic interruption');
    await reload();
    expect(await delegation.laneStore.getLane(worker.id)).toMatchObject({
      state: 'dirty', contextResetPending: true, nativeSession: target,
    });
    await delegation.resetWorkerContext(threads.getThread(threadId)!, worker.id, 0);
    expect(existsSync(policy)).toBe(false);
    expect(await delegation.laneStore.getLane(worker.id)).toMatchObject({
      contextResetPending: false, nativeSessionHistory: [target], lastClearedGeneration: 0,
    });
    expect(await fs.readFile(history, 'utf8')).toBe('Original database');
  });

  it.each(['original', 'mismatched', 'new'])('never rewrites a selection that appeared after Clear (%s)', async scenario => {
    const { worker, selection, policy, proof, identity } = await savedAgyWorker(true);
    const store = delegation.laneStore;
    const prior = JSON.parse(await fs.readFile(selection, 'utf8'));
    const peer = await store.acquire(identity, { pooled: true, excluded: new Set([worker.id]) });
    await ready(peer.lane);
    await store.clearContext(worker.id, 0, identity, async () => { expect(detachAgySelection(selection)).toBe(true); });
    const id = scenario === 'original' ? prior.id : randomUUID();
    const replacement = JSON.stringify({ ...prior, id });
    const nextProof = scenario === 'mismatched' ? proof : JSON.stringify({ ...JSON.parse(proof), sessionId: id });
    await write(selection, replacement);
    await write(policy, nextProof);
    const acquire = store.acquire(identity, { pooled: true });
    if (scenario !== 'new') await expect(acquire).rejects.toThrow('continuation proof');
    else {
      await expect(acquire).resolves.toMatchObject({ reused: true, lane: { id: worker.id } });
      await ready(worker);
    }
    expect(await store.getLane(peer.lane.id)).toMatchObject({ state: 'ready' });
    expect(await fs.readFile(selection, 'utf8')).toBe(replacement);
    expect(await fs.readFile(policy, 'utf8')).toBe(nextProof);
    expect(existsSync(selection + '.recovery-records')).toBe(false);
  });

  it('keeps a mismatched live proof and the selected session together on a refused Clear', async () => {
    const { worker, selection, policy, proof } = await savedAgyWorker(false);
    const saved = await fs.readFile(selection);
    const other = JSON.stringify({ ...JSON.parse(proof), sessionId: randomUUID() });
    await write(policy, other);
    await expect(delegation.resetWorkerContext(threads.getThread(threadId)!, worker.id, 0)).rejects.toThrow('continuation proof');
    expect(await fs.readFile(selection)).toEqual(saved);
    expect(await fs.readFile(policy, 'utf8')).toBe(other);
    expect(existsSync(selection + '.detached-acp')).toBe(false);
    expect(existsSync(selection + '.recovery-records')).toBe(false);
  });

  it.each(['historical', 'late current'])('retires only the selected AGY worker after exact exit (%s)', async mode => {
    const first = await savedAgyWorker(true, false);
    const current = mode === 'historical' ? await savedAgyWorker(false) : first;
    const { worker, selection, policy, proof, target, history, identity } = current;
    const generation = worker.contextGeneration ?? 0;
    expect(worker.id).toBe(first.worker.id);
    if (mode === 'late current') {
      await expect(delegation.resetWorkerContext(threads.getThread(threadId)!, worker.id, generation)).rejects.toThrow('continuation proof');
      expect(await fs.readFile(policy, 'utf8')).toBe(proof);
      expect(existsSync(selection)).toBe(true);
      await delegation.laneStore.markShutdownConfirmed(worker.id, generation, true);
    }
    await reload();
    expect(await delegation.laneStore.getLane(worker.id)).toMatchObject({
      nativeHistoryExitUnconfirmed: true, nativeGroupExitGeneration: generation, nativeSession: target,
    });
    await write(selection + '.checkpoint', 'Original checkpoint');
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    vi.stubEnv('HOME', home + path.sep);
    (handler as any).workerContextResetSupported = true;
    await handler.handleMessage({ type: 'worker_context_reset', messageId: 'explicit-retirement', threadId,
      laneId: worker.id, generation } as any);
    expect(sent).toContainEqual(expect.objectContaining({ type: 'worker_context_reset_result', messageId: 'explicit-retirement', success: true }));
    expect(existsSync(selection)).toBe(false);
    expect(existsSync(policy)).toBe(false);
    const [batch] = await fs.readdir(selection + '.recovery-records');
    expect(await fs.readFile(path.join(selection + '.recovery-records', batch, path.basename(policy)), 'utf8')).toBe(proof);
    const [saved] = await fs.readdir(selection + '.detached-acp');
    expect(JSON.parse(await fs.readFile(path.join(selection + '.detached-acp', saved), 'utf8')))
      .toMatchObject({ session: { id: target.sessionId }, legacyCheckpoint: 'Original checkpoint' });
    expect(factory).not.toHaveBeenCalled();
    await reload();
    await delegation.resetWorkerContext(threads.getThread(threadId)!, worker.id, generation);
    const retired = await delegation.laneStore.getLane(worker.id);
    expect(retired).toMatchObject({ state: 'dirty', contextRetired: true, contextResetPending: false,
      nativeHistoryExitUnconfirmed: true, lastClearedGeneration: generation, contextGeneration: generation + 1,
      nativeSessionHistory: mode === 'historical' ? [first.target, target] : [target] });
    expect(retired?.nativeSession).toBeUndefined();
    expect(await delegation.laneStore.cleanupCandidates()).toEqual([]);
    expect(await delegation.laneStore.nativeDeletionCandidates()).toEqual([]);
    const next = await delegation.laneStore.acquire(identity, { pooled: true });
    expect(next.reused).toBe(false);
    await ready(next.lane);
    await delegation.requestNativeSessionDeletion(threadId, identity.workspaceGeneration);
    await delegation.reconcileNativeSessionDeletions();
    expect((await delegation.laneStore.getLane(worker.id))?.nativeDeletion?.state).toBe('waiting-exit');
    for (const file of [first.history, history]) expect(await fs.readFile(file, 'utf8')).toBe('Original database');
  });

  it.each(['policy', 'archive', 'unlink'])('retries historical AGY retirement after interrupted %s persistence', async step => {
    await savedAgyWorker(true, false);
    const { worker, selection, history, policy, proof, target } = await savedAgyWorker(false);
    const rename = fsSync.renameSync;
    const unlink = fsSync.unlinkSync;
    const stopAfterPolicy = vi.spyOn(fsSync, 'renameSync').mockImplementation((source, destination) => {
      rename(source, destination);
      if (step === 'policy' && source === policy) throw new Error('Interrupted policy archive');
    });
    const stopAtUnlink = vi.spyOn(fsSync, 'unlinkSync').mockImplementation(file => {
      if (file === selection && step === 'archive') throw new Error('Interrupted selection archive');
      unlink(file);
      if (file === selection && step === 'unlink') throw new Error('Interrupted pointer removal');
    });
    try {
      await expect(delegation.resetWorkerContext(threads.getThread(threadId)!, worker.id, 1)).rejects.toThrow('continuation proof');
    } finally { stopAfterPolicy.mockRestore(); stopAtUnlink.mockRestore(); }
    expect(await delegation.laneStore.getLane(worker.id)).toMatchObject({
      state: 'dirty', contextResetPending: true, nativeSession: target, nativeHistoryExitUnconfirmed: true,
    });
    expect(existsSync(policy)).toBe(false);
    expect(existsSync(selection)).toBe(step !== 'unlink');
    await reload();
    await delegation.resetWorkerContext(threads.getThread(threadId)!, worker.id, 1);
    expect(await delegation.laneStore.getLane(worker.id)).toMatchObject({ contextRetired: true, nativeHistoryExitUnconfirmed: true });
    expect(existsSync(selection)).toBe(false);
    const batches = await fs.readdir(selection + '.recovery-records');
    expect(batches).toHaveLength(1);
    expect(await fs.readFile(path.join(selection + '.recovery-records', batches[0], path.basename(policy)), 'utf8')).toBe(proof);
    expect(await fs.readdir(selection + '.detached-acp')).toHaveLength(1);
    expect(await fs.readFile(history, 'utf8')).toBe('Original database');
    expect(factory).not.toHaveBeenCalled();
  });

  it.each(['pointer', 'database', 'owner'])('preserves a replacement %s during historical AGY selection archival', async kind => {
    await savedAgyWorker(true, false);
    const { worker, selection, history, target } = await savedAgyWorker(false);
    const original = await fs.readFile(selection, 'utf8');
    const replacement = JSON.stringify({ id: randomUUID(), transport: 'acp', retired: false });
    const rename = fsSync.renameSync;
    const replace = vi.spyOn(fsSync, 'renameSync').mockImplementation((source, destination) => {
      rename(source, destination);
      if (path.dirname(String(destination)) !== selection + '.detached-acp') return;
      if (kind === 'pointer') fsSync.writeFileSync(selection, replacement);
      if (kind === 'owner') fsSync.writeFileSync(pointer('agy', siblingId), original);
      if (kind === 'database') {
        rename(history, history + '.held');
        fsSync.writeFileSync(history, 'Replacement');
      }
    });
    try {
      await expect(delegation.resetWorkerContext(threads.getThread(threadId)!, worker.id, 1)).rejects.toThrow('continuation proof');
    } finally { replace.mockRestore(); }
    await reload();
    await expect(delegation.resetWorkerContext(threads.getThread(threadId)!, worker.id, 1)).rejects.toThrow('continuation proof');
    expect(await fs.readFile(selection, 'utf8')).toBe(kind === 'pointer' ? replacement : original);
    expect(await fs.readFile(history, 'utf8')).toBe(kind === 'database' ? 'Replacement' : 'Original database');
    expect(await delegation.laneStore.getLane(worker.id)).toMatchObject({
      state: 'dirty', contextResetPending: true, nativeSession: target, nativeHistoryExitUnconfirmed: true,
    });
  });

  it('keeps parent /clear on the native deletion queue without detaching an AGY worker with a historical exit hold', async () => {
    await savedAgyWorker(true, false);
    const { worker, selection, history, policy, proof, target } = await savedAgyWorker(false);
    const before = await fs.readFile(selection);
    expect(await send('/clear')).toMatchObject({ success: true });
    await delegation.reconcileNativeSessionDeletions();
    expect(await delegation.laneStore.getLane(worker.id)).toMatchObject({
      nativeDeleteRequested: true, nativeSession: target, nativeHistoryExitUnconfirmed: true, nativeDeletion: { state: 'waiting-exit' },
    });
    expect(await fs.readFile(selection)).toEqual(before);
    expect(await fs.readFile(policy, 'utf8')).toBe(proof);
    expect(await fs.readFile(history, 'utf8')).toBe('Original database');
    expect(factory).not.toHaveBeenCalled();
  });

  it.each(['replaced pointer', 'replaced database', 'other owner', 'missing proof', 'wrong session', 'unclosed proof',
    'allocation', 'capture conflict', 'missing receipt', 'current group missing', 'different home', 'invalid claim', 'other lane', 'unsafe checkpoint'])
    ('keeps historical AGY Clear fenced for %s', async fault => {
      await savedAgyWorker(true, false);
      const { worker, selection, history, policy, proof, target, identity } = await savedAgyWorker(false, fault !== 'current group missing');
      if (fault === 'other lane') {
        const store = delegation.laneStore;
        const { lane: other } = await store.acquire(identity, { pooled: true, excluded: new Set([worker.id]) });
        await store.markPromptInitialized(other.id, target.sessionId, 'git');
        await ready(other);
      }
      if (fault === 'missing receipt') {
        const store = delegation.laneStore;
        const prior = (await store.getLane(worker.id))!;
        delete prior.nativeSession;
        await write(path.join(store.storageDirectory, worker.id + '.json'), JSON.stringify(prior));
        await reload();
      }
      if (fault === 'capture conflict') await delegation.laneStore.recordNativeCaptureFailure(worker.id, 1);
      if (fault === 'different home') vi.spyOn(os, 'homedir').mockReturnValue(project);
      if (fault === 'replaced pointer') await write(selection, JSON.stringify({ id: target.sessionId, transport: 'acp', retired: true }));
      if (fault === 'replaced database') { await fs.rename(history, history + '.held'); await write(history, 'Replacement'); }
      if (fault === 'other owner') await write(pointer('agy', siblingId), JSON.stringify({ id: target.sessionId }));
      if (fault === 'missing proof') await fs.unlink(policy);
      if (fault === 'wrong session') await write(policy, JSON.stringify({ ...JSON.parse(proof), sessionId: randomUUID() }));
      if (fault === 'unclosed proof') await write(policy, JSON.stringify({ ...JSON.parse(proof), closed: false }));
      if (fault === 'invalid claim') await write(policy, JSON.stringify({ ...JSON.parse(proof), claim: false }));
      if (fault === 'allocation') await write(selection + '.allocation-unconfirmed');
      if (fault === 'unsafe checkpoint') await fs.mkdir(selection + '.checkpoint');
      const before = await fs.readFile(selection);
      const retained = existsSync(policy) && await fs.readFile(policy);
      await expect(delegation.resetWorkerContext(threads.getThread(threadId)!, worker.id, 1)).rejects.toThrow('continuation proof');
      expect(await fs.readFile(selection)).toEqual(before);
      expect(existsSync(policy) && await fs.readFile(policy)).toEqual(retained);
      expect(existsSync(selection + '.detached-acp')).toBe(false);
      expect(existsSync(selection + '.recovery-records')).toBe(false);
      const pending = await delegation.laneStore.getLane(worker.id);
      expect(pending).toMatchObject({ state: 'dirty', contextResetPending: true, nativeHistoryExitUnconfirmed: true });
      expect(pending?.nativeSession).toEqual(fault === 'missing receipt' ? undefined : target);
    });

  it.each(['.recovery-records', '.detached-acp'])('never acknowledges a partial clear at %s and permits a retry', async suffix => {
    const { worker, selection, policy, proof, history } = await savedAgyWorker(true);
    const obstruction = await write(selection + suffix);
    (handler as any).workerContextResetSupported = true;
    await handler.handleMessage({ type: 'worker_context_reset', messageId: 'blocked-clear', threadId, laneId: worker.id, generation: 0 } as any);
    expect(sent).toContainEqual(expect.objectContaining({ type: 'worker_context_reset_result', messageId: 'blocked-clear', success: false }));
    expect(await delegation.laneStore.getLane(worker.id)).toMatchObject({ state: 'dirty', contextResetPending: true });
    expect(existsSync(selection)).toBe(true);
    if (suffix === '.recovery-records') expect(await fs.readFile(policy, 'utf8')).toBe(proof);
    await fs.unlink(obstruction);
    await reload();
    await delegation.resetWorkerContext(threads.getThread(threadId)!, worker.id, 0);
    expect(existsSync(selection)).toBe(false);
    expect(existsSync(policy)).toBe(false);
    const archive = selection + '.recovery-records';
    const batches = await fs.readdir(archive);
    expect(batches).toHaveLength(1);
    expect(await fs.readFile(path.join(archive, batches[0], path.basename(policy)), 'utf8')).toBe(proof);
    expect(await fs.readFile(history, 'utf8')).toBe('Original database');
  });

  it.each(['missing archive', 'legacy policy', 'missing exit'])('preserves a cleared lane with %s and uses only an eligible AGY peer', async fault => {
    const { worker, selection, policy, proof, identity, history } = await savedAgyWorker(false);
    const store = delegation.laneStore;
    const peer = await store.acquire(identity, { pooled: true, excluded: new Set([worker.id]) });
    const review = await store.acquire(identity, { parallelReview: true });
    const shared = await store.acquire(identity, { excluded: new Set([worker.id]) });
    const excluded = await store.acquire(identity, { pooled: true, excluded: new Set([worker.id]) });
    await ready(peer.lane, review.lane, shared.lane, excluded.lane);
    await store.clearContext(worker.id, 0, identity, async () => { expect(detachAgySelection(selection)).toBe(true); });
    const directory = selection + '.detached-acp';
    const file = path.join(directory, (await fs.readdir(directory))[0]);
    if (fault === 'missing archive') await fs.unlink(file);
    if (fault === 'legacy policy') await write(policy, JSON.stringify({ ...JSON.parse(proof), policy: 'hook-denial-v1' }));
    const before = await fs.readFile(policy);
    const prior = (await store.getLane(worker.id))!;
    if (fault === 'missing exit') {
      // Old Clear records can lack exact exit. New Clear must refuse to create this state.
      delete prior.nativeGroupExitGeneration;
      prior.nativeHistoryExitUnconfirmed = true;
    }
    // Keep the poisoned lane newest even on hosts with coarse clock precision.
    prior.updatedAt += 1000;
    await write(path.join(store.storageDirectory, worker.id + '.json'), JSON.stringify(prior));
    await reload();
    const options = { pooled: true, excluded: new Set([excluded.lane.id]) };
    const next = await delegation.laneStore.acquire(identity, options);
    expect(next).toMatchObject({ reused: true, lane: { id: peer.lane.id, backend: 'agy' }, skippedClearedAgyLanes: 1 });
    if (fault === 'missing exit') {
      await expect(delegation.laneStore.acquire(identity, options)).rejects.toThrow('exit');
    } else {
      const fresh = await delegation.laneStore.acquire(identity, options);
      expect(fresh).toMatchObject({ reused: false, lane: { ...identity, pooled: true }, skippedClearedAgyLanes: 1 });
      expect(fresh.lane.executorThreadId).not.toBe(worker.executorThreadId);
      expect(fresh.lane.nativeSessionHistory).toBeUndefined();
      await ready(fresh.lane);
    }
    expect(await delegation.laneStore.getLane(worker.id)).toEqual(prior);
    for (const other of [review, shared, excluded]) {
      expect(await delegation.laneStore.getLane(other.lane.id)).toMatchObject({ state: 'ready' });
    }
    expect(await fs.readFile(policy)).toEqual(before);
    expect(await fs.readFile(history, 'utf8')).toBe('Original database');
    expect(existsSync(selection)).toBe(false);
    expect(existsSync(selection + '.recovery-records')).toBe(false);
    expect(existsSync(file)).toBe(fault !== 'missing archive');
    await ready(next.lane);
  });

  it.each(['eligible', 'git', 'no peer', 'other mode', 'peer exit missing', 'peer policy open', 'marker changed',
    'missing marker', 'unknown group', 'new pointer', 'new policy', 'scheduled', 'new prompt', 'replaced database'])(
    'preserves a cleared worker with an unconfirmed allocation and checks its AGY peer (%s)', async kind => {
      const { worker, selection, history, identity, policy, proof } = await savedAgyWorker(false);
      const store = delegation.laneStore;
      const options = kind === 'git' ? { pooled: true } : { parallelReview: true };
      await store.clearContext(worker.id, 0, identity, async () => {
        await fs.unlink(policy);
        expect(detachAgySelection(selection)).toBe(true);
      });
      // Reconstruct a completed Clear followed by a failed session/new, with
      // both exit receipts but no prompt, client selection or capture receipt.
      const prior = (await store.getLane(worker.id))!;
      const candidate = await store.acquire(identity, { ...options, excluded: new Set([worker.id]) });
      const peer = candidate.lane;
      const peerSelection = pointer('agy', peer.executorThreadId);
      const sessionId = randomUUID();
      await write(peerSelection, JSON.stringify({ id: sessionId, transport: 'acp', retired: false }));
      await write(peerSelection + '.worker-policy', JSON.stringify({ ...JSON.parse(proof), sessionId, closed: kind !== 'peer policy open' }));
      await write(path.join(home, '.remote-cli', 'agy-homes', peer.executorThreadId,
        '.gemini', 'antigravity-cli', 'conversations', sessionId + '.db'), 'Synthetic peer database');
      const target = await captureAgyDeletionTarget({ sessionId, executorThreadId: peer.executorThreadId,
        home, cwd: project, command: 'synthetic-never-spawn' });
      await store.markRunning(peer.id);
      await store.captureNativeSession(peer.id, 0, target);
      await store.markShutdownConfirmed(peer.id, 0, kind !== 'peer exit missing');
      await ready(peer);
      const marker = selection + '.allocation-unconfirmed';
      if (kind !== 'missing marker') await write(marker, JSON.stringify({ kind: kind === 'marker changed' ? 'unknown' : 'agy-acp-allocation' }));
      if (kind === 'scheduled') await write(selection + '.native-schedules');
      if (kind === 'new pointer') await write(selection, JSON.stringify({ id: randomUUID(), transport: 'acp' }));
      if (kind === 'new policy') await write(policy, proof);
      if (kind === 'replaced database') { await fs.rename(history, history + '.held'); await write(history, 'Replacement'); }
      if (kind === 'new prompt') prior.initializedPrompt = { workspaceKind: 'shared', sessionId: randomUUID() };
      const saved = { ...prior, ...options, updatedAt: Date.now() + 1000, lastClearedGeneration: 1, contextGeneration: 3,
        shutdownConfirmedGeneration: 3, nativeGroupExitGeneration: kind === 'unknown group' ? undefined : 3, nativeSessionConflict: true };
      await write(path.join(store.storageDirectory, worker.id + '.json'), JSON.stringify(saved));
      if (kind === 'other mode') {
        await write(path.join(store.storageDirectory, peer.id + '.json'), JSON.stringify({ ...await store.getLane(peer.id), parallelReview: undefined }));
      }
      await reload();
      const current = delegation.laneStore;
      const original = await current.getLane(worker.id);
      const next = current.acquire(identity, { ...options, excluded: kind === 'no peer' ? new Set([peer.id]) : undefined });
      if (kind === 'eligible' || kind === 'git') {
        await expect(next).resolves.toMatchObject({ reused: true, lane: { id: peer.id, backend: 'agy' }, skippedClearedAgyLanes: 1 });
        await expect(current.claimAgyAssignment(peer.id, 1)).resolves.toMatchObject({ target, generation: 1 });
        await current.markShutdownConfirmed(peer.id, 1, true);
        await current.markReady(peer.id);
      } else {
        await expect(next).rejects.toThrow(/AGY worker/);
        expect(await current.getLane(peer.id)).toMatchObject({ state: 'ready' });
      }
      expect(await current.getLane(worker.id)).toEqual(original);
      expect(existsSync(selection)).toBe(kind === 'new pointer');
      expect(existsSync(policy)).toBe(kind === 'new policy');
      if (kind !== 'missing marker') expect(JSON.parse(await fs.readFile(marker, 'utf8')).kind)
        .toBe(kind === 'marker changed' ? 'unknown' : 'agy-acp-allocation');
      expect(await fs.readFile(history, 'utf8')).toBe(kind === 'replaced database' ? 'Replacement' : 'Original database');
    });

  it.each(['changed archive', 'incomplete archive', 'replaced database', 'different session', 'newer proof', 'unclosed proof',
    'allocation', 'schedule', 'capture conflict', 'exclusive assignment'])
    ('keeps an ambiguous pre-upgrade proof in place after a %s', async fault => {
      const { worker, selection, policy, proof, identity, history } = await savedAgyWorker(false);
      await delegation.laneStore.clearContext(worker.id, 0, identity, async () => {
        expect(detachAgySelection(selection)).toBe(true);
      });
      const directory = selection + '.detached-acp';
      const file = path.join(directory, (await fs.readdir(directory))[0]);
      if (fault === 'incomplete archive') await fs.rename(file, file + '.tmp');
      if (fault === 'allocation') await write(selection + '.allocation-unconfirmed');
      if (fault === 'schedule') await write(selection + '.native-schedules');
      if (fault === 'capture conflict') await delegation.laneStore.recordNativeCaptureFailure(worker.id, 1);
      if (fault === 'exclusive assignment') {
        const store = delegation.laneStore;
        const prior = (await store.getLane(worker.id))!;
        await write(path.join(store.storageDirectory, worker.id + '.json'), JSON.stringify({ ...prior, pooled: false }));
        await reload();
        await fs.unlink(file);
      }
      if (fault === 'changed archive') {
        const saved = JSON.parse(await fs.readFile(file, 'utf8'));
        saved.session.retired = true;
        await write(file, JSON.stringify(saved));
      }
      if (fault === 'replaced database') {
        await fs.rename(history, history + '.original');
        await write(history, 'Replacement database');
      }
      if (fault === 'different session') await write(policy, JSON.stringify({ ...JSON.parse(proof), sessionId: randomUUID() }));
      if (fault === 'newer proof') await write(policy, JSON.stringify({ ...JSON.parse(proof), recoveredGeneration: 1 }));
      if (fault === 'unclosed proof') await write(policy, JSON.stringify({ ...JSON.parse(proof), closed: false }));
      const before = await fs.readFile(policy);
      await expect(delegation.laneStore.acquire(identity, { pooled: fault !== 'exclusive assignment' })).rejects.toThrow('continuation proof');
      expect(await fs.readFile(policy)).toEqual(before);
      expect(await delegation.laneStore.getLane(worker.id)).toMatchObject({ state: 'ready', contextGeneration: 1 });
      expect(existsSync(selection + '.recovery-records')).toBe(false);
    });

  it('preserves an ordinary continuation and refuses an unrelated missing selection', async () => {
    const { worker, selection, policy, proof, identity } = await savedAgyWorker(true);
    await delegation.laneStore.acquire(identity, { pooled: true });
    expect(await fs.readFile(policy, 'utf8')).toBe(proof);
    await fs.unlink(selection);
    const executor = new AgyExecutor(new DirectoryGuard([home]), { threadId: worker.executorThreadId,
      delegationWorker: true, initialWorkingDirectory: project, agyCommand: 'synthetic-never-spawn' });
    try { await expect(executor.execute('No replacement')).rejects.toThrow('saved AGY worker selection is missing'); }
    finally { await executor.destroy(); }
    expect(await fs.readFile(policy, 'utf8')).toBe(proof);
    await ready(worker);
  });

  it('recovers crash-left hooks after the real worker-card clear without replacing history', async () => {
    const worker = await lane('agy'); await ready(worker);
    const workerHome = path.join(home, '.remote-cli', 'agy-homes', worker.executorThreadId);
    await fs.mkdir(workerHome, { recursive: true }); await crashAgyOverlay(workerHome);
    await write(pointer('agy', worker.executorThreadId), JSON.stringify({ id: 'synthetic-old-worker', transport: 'acp' }));
    const history = await write(path.join(workerHome, 'history.fixture'), 'Synthetic native history');
    (handler as any).workerContextResetSupported = true;
    await handler.handleMessage({ type: 'worker_context_reset', messageId: 'crash-clear', threadId, laneId: worker.id, generation: 0 } as any);
    expect(sent).toContainEqual(expect.objectContaining({ type: 'worker_context_reset_result', messageId: 'crash-clear', success: true }));
    const allocated = vi.fn();
    const runtime = new AgyAcpRuntime({ command: 'synthetic-never-spawn', home: workerHome, cwd: project, threadId: worker.executorThreadId,
      env: {}, autoApprove: true, worker: true, saveSession: allocated, ownedSessionClosed: vi.fn(), retainScheduleOwner: vi.fn(),
      mapTool: (name, input) => ({ name, input }) });
    try { await runtime.start(); expect(allocated).toHaveBeenCalledOnce(); expect(allocated).toHaveBeenCalledWith('synthetic-new-worker'); }
    finally { await runtime.close(); }
    expect(await fs.readFile(history, 'utf8')).toBe('Synthetic native history');
    expect(await fs.readdir(pointer('agy', worker.executorThreadId) + '.detached-acp')).toHaveLength(1);
    expect(existsSync(pointer('agy', worker.executorThreadId))).toBe(false);
  });
  it.each(['.allocation-unconfirmed', '.native-schedules', '.checkpoint.lock'])('archives AGY-specific %s evidence while clearing the worker context', async suffix => {
    const worker = await lane('agy'); await ready(worker);
    await write(pointer('agy', worker.executorThreadId), JSON.stringify({ id: 'synthetic-old-worker', transport: 'acp' }));
    const saved = await fs.readFile(pointer('agy', worker.executorThreadId));
    const evidence = await write(pointer('agy', worker.executorThreadId) + suffix, 'Synthetic unresolved evidence');
    (handler as any).workerContextResetSupported = true;
    await handler.handleMessage({ type: 'worker_context_reset', messageId: 'uncertain-clear', threadId, laneId: worker.id, generation: 0 } as any);
    expect(sent).toContainEqual(expect.objectContaining({ type: 'worker_context_reset_result', messageId: 'uncertain-clear', success: true }));
    const selection = pointer('agy', worker.executorThreadId);
    expect(existsSync(selection)).toBe(false);
    const [snapshot] = await fs.readdir(selection + '.detached-acp');
    expect(JSON.parse(await fs.readFile(path.join(selection + '.detached-acp', snapshot), 'utf8')).session).toEqual(JSON.parse(saved.toString()));
    const [batch] = await fs.readdir(selection + '.recovery-records');
    expect(await fs.readFile(path.join(selection + '.recovery-records', batch, path.basename(evidence)), 'utf8')).toBe('Synthetic unresolved evidence');
    expect(factory).not.toHaveBeenCalled();
  });

  it('explicit clear archives an inactive ACP selection without executing or erasing the original conversation', async () => {
    const session = { id: 'synthetic-old-agy', transport: 'acp', retired: true };
    await write(pointer('agy', threadId), JSON.stringify(session));
    const history = await write(path.join(home, '.remote-cli', 'agy-homes', threadId, 'history'), 'Original native history');
    expect(pool.getExistingExecutor(threadId)).toBeUndefined();
    expect(await send('/clear')).toMatchObject({ success: true });
    expect(factory).not.toHaveBeenCalled();
    const archive = pointer('agy', threadId) + '.detached-acp';
    const [name] = await fs.readdir(archive);
    expect(JSON.parse(await fs.readFile(path.join(archive, name), 'utf8')).session).toEqual(session);
    expect(await fs.readFile(history, 'utf8')).toBe('Original native history');
    await reload(); expect(await send('ordinary fresh chat')).toMatchObject({ success: true });
    expect(factory).toHaveBeenCalledOnce();
  });

  it.each(['/clear', '/new'])('queues A and B for permanent deletion on %s without touching main, siblings or newer generations', async command => {
    const a = await lane('codex');
    const b = await lane('codex');
    const sibling = await lane('codex', siblingId);
    const future = await lane('codex', threadId, 4);
    await ready(a, b, sibling, future);
    const nativeHome = path.join(home, '.codex');
    await fs.mkdir(nativeHome);
    vi.stubEnv('CODEX_HOME', nativeHome);
    const ids = new Map<string, string>();
    for (const value of [a, b, sibling, future]) {
      const sessionId = randomUUID(); ids.set(value.id, sessionId);
      await write(pointer('codex', value.executorThreadId), JSON.stringify({ id: sessionId }));
      await delegation.laneStore.captureNativeSession(value.id, 0, await captureCodexDeletionTarget({
        sessionId, executorThreadId: value.executorThreadId, home, nativeHome, cwd: project, command: 'synthetic-codex' }));
      await delegation.laneStore.markShutdownConfirmed(value.id, 0, true);
    }
    const nativeThread = (id: string) => ({ id, sessionId: id, cwd: project, source: 'appServer',
      status: { type: 'notLoaded' }, ephemeral: false, turns: [], cliVersion: '0.166.0',
      createdAt: 1, updatedAt: 1, modelProvider: 'synthetic', preview: '', projectId: null });
    const request = vi.fn(async (method: string, params: any) => method === 'thread/read'
      ? { thread: nativeThread(params.threadId) }
      : method === 'thread/list' ? { data: params.archived ? [] : [...ids.values()].map(nativeThread), nextCursor: null } : {});
    const maintenance = vi.fn(() => ({ start: vi.fn(async () => {}), stop: vi.fn(async () => {}),
      getServerVersion: () => '0.166.0', request }));
    (delegation as any).nativeDeletionClientFactory = maintenance;
    const artifacts = await write(path.join(home, 'immutable-export'), 'preserved result');
    await seedDirect();
    const foregroundPointer = JSON.stringify({ id: randomUUID() });
    await write(pointer('codex', siblingId), foregroundPointer);
    expect(await send(command)).toMatchObject({ success: true, output: expect.stringContaining('queued') });
    expect(maintenance).not.toHaveBeenCalled();
    expect(threads.contextResets.isPending(threadId)).toBe(false);
    expect(await delegation.nativeSessionDeletions.requests()).toEqual([expect.objectContaining({ threadId, throughGeneration: 3 })]);
    // Simulate a restart after the reset marker was removed but before cleanup.
    await reload();
    (delegation as any).nativeDeletionClientFactory = maintenance;
    await delegation.reconcileNativeSessionDeletions();
    expect(request.mock.calls.filter(([method]) => method === 'thread/delete').map(([, params]) => params.threadId).sort())
      .toEqual([ids.get(a.id), ids.get(b.id)].sort());
    await delegation.reconcileNativeSessionDeletions();
    expect(request.mock.calls.filter(([method]) => method === 'thread/delete')).toHaveLength(2);
    expect(await fs.readFile(artifacts, 'utf8')).toBe('preserved result');
    expect(await fs.readFile(pointer('codex', siblingId), 'utf8')).toBe(foregroundPointer);
    expect((await delegation.laneStore.lanesForThread(siblingId))[0].nativeDeleteRequested).toBeUndefined();
    expect((await delegation.laneStore.lanesForThread(threadId)).find(value => value.id === future.id)?.nativeDeleteRequested).toBeUndefined();
  });

  it('keeps a durable deletion request through a failed main reset and a retry after restart', async () => {
    const worker = await lane('codex');
    current = pool.getExecutor(threadId);
    vi.mocked(current.waitForExit!).mockRejectedValueOnce(new Error('Synthetic exit failure'));
    expect(await send('/clear')).toMatchObject({ success: false });
    expect(await delegation.nativeSessionDeletions.requests()).toHaveLength(1);
    expect((await delegation.laneStore.lanesForThread(threadId))[0].nativeDeleteRequested).toBe(true);
    await reload();
    expect(await send('/new')).toMatchObject({ success: true });
    await delegation.reconcileNativeSessionDeletions();
    expect((await delegation.laneStore.lanesForThread(threadId)).find(value => value.id === worker.id)?.nativeDeletion?.state).toBe('waiting-exit');
  });

  it('does not cross the reset boundary if the separate native deletion intent cannot be persisted', async () => {
    const worker = await lane('codex');
    await ready(worker);
    await seedDirect();
    const failure = vi.spyOn(delegation.nativeSessionDeletions, 'enqueue').mockRejectedValueOnce(new Error('Synthetic queue failure'));
    expect(await send('/clear')).toMatchObject({ success: false });
    expect(threads.contextResets.generation(threadId, 3)).toBe(3);
    expect(existsSync(pointer('codex', threadId))).toBe(true);
    expect(existsSync(pointer('codex', worker.executorThreadId))).toBe(true);
    expect(threads.contextResets.isPending(threadId)).toBe(true);
    failure.mockRestore();
    expect(await send('/new')).toMatchObject({ success: true });
    expect(await delegation.nativeSessionDeletions.requests()).toHaveLength(1);
  });

  it.each(['/clear', '/new'])('detaches every direct backend and pooled worker with %s, preserving files and sibling state', async command => {
    const lanes = [await lane('codex'), ...await Promise.all(DELEGATION_BACKENDS.map(backend => lane(backend)))];
    const sibling = await lane('codex', siblingId);
    await ready(...lanes, sibling);
    await seedDirect();
    const preserved = [
      await write(path.join(project, 'source.txt')),
      await write(path.join(home, '.remote-cli', 'delegation-workspaces', 'trees', 'owned', 'work.txt')),
      await write(path.join(home, '.remote-cli', 'delegation-workspaces', 'artifacts', 'saved.json')),
      await write(path.join(home, '.remote-cli', 'pi-sessions', 'store', 'archived.jsonl')),
      await write(path.join(home, '.remote-cli', 'codex-sandbox', `${threadId}.json`)),
      await write(path.join(home, '.remote-cli', 'agy-homes', lanes.find(value => value.backend === 'agy')!.executorThreadId, 'login.json')),
      await write(path.join(home, '.remote-cli', 'agy-homes', lanes.find(value => value.backend === 'agy')!.executorThreadId, 'brain', 'archive.json')),
      await write(path.join(home, '.remote-cli', 'claude-sandbox', `${lanes[0].executorThreadId}.json`)),
    ];
    const metadata = { ...threads.getThread(threadId)! };
    const siblingMetadata = { ...threads.getThread(siblingId)! };
    current = pool.getExecutor(threadId);
    expect(await send(command)).toMatchObject({ success: true, output: expect.stringContaining('managed workers') });
    expect(current.destroy).toHaveBeenCalledOnce();
    expect(current.waitForExit).toHaveBeenCalledOnce();
    expect(current.resetContext).toHaveBeenCalledOnce();
    expect(current.abort).toHaveBeenCalled();
    expect(factory).toHaveBeenCalledTimes(1);
    for (const backend of DELEGATION_BACKENDS) {
      expect(existsSync(pointer(backend, threadId))).toBe(false);
      expect(await fs.readFile(pointer(backend, siblingId), 'utf8')).toBe(backend === 'agy' ? JSON.stringify({ id: 'sibling-conversation' }) : 'sibling conversation');
    }
    expect(existsSync(pointer('dsh', threadId).replace('.json', '.handoff.json'))).toBe(false);
    for (const value of lanes) {
      expect(existsSync(pointer(value.backend, value.executorThreadId))).toBe(true);
      if (value.backend === 'dsh') expect(existsSync(pointer('dsh', value.executorThreadId).replace('.json', '.handoff.json'))).toBe(true);
    }
    expect(await fs.readFile(pointer('codex', sibling.executorThreadId), 'utf8')).toBe('old worker conversation');
    for (const file of preserved) expect(await fs.readFile(file, 'utf8')).toBe('preserved fixture');
    expect(threads.getThread(threadId)).toEqual({ ...metadata, sessionId: null, delegationWorkspaceGeneration: 4 });
    expect(threads.getThread(siblingId)).toEqual(siblingMetadata);
    const reloaded = new DelegatedWorkerSessionStore(undefined, threads.contextResets);
    const saved = await reloaded.lanesForThread(threadId);
    expect(saved).toHaveLength(lanes.length);
    expect(saved.every(value => value.state === 'dirty' && value.nativeDeleteRequested && value.workspaceGeneration === 3)).toBe(true);
    for (const value of lanes) {
      await expect(reloaded.acquire(value, { pooled: true })).rejects.toThrow('generation has changed');
      const next = await reloaded.acquire({ ...value, workspaceGeneration: 4 }, { pooled: true });
      expect(next.reused).toBe(false);
      expect(lanes.some(old => old.id === next.lane.id)).toBe(false);
      expect(existsSync(pointer(next.lane.backend, next.lane.executorThreadId))).toBe(false);
    }
    await expect(delegation.resetWorkerContext(threads.getThread(threadId)!, lanes[0].id, 0)).rejects.toThrow();
    expect((pool.getExecutor(threadId) as any).saved).toBeNull();
  });

  it.each(['/clear', '/new'].flatMap(command =>
    (process.platform === 'linux' ? ['native', 'unsupported-mounts'] : ['native']).map(cleanup => ({ command, cleanup }))))(
    'recovers with $command after aborting a worker before its required export exists ($cleanup)', async ({ command, cleanup }) => {
    // Exercise export finalization with synthetic process-group evidence on every host.
    (delegation.workspaceManager as any).disposalSupported = true;
    const canDiscard = process.platform === 'linux' && cleanup === 'native';
    const unavailableMounts = vi.fn(async (): Promise<string[]> => {
      throw new Error('Mount-boundary verification is unavailable on this platform; discard is disabled');
    });
    if (cleanup === 'unsupported-mounts') {
      // Run the real ownership/exit checks, injecting only the unsupported mount capability.
      const discard = LegacyWorkspaceCleanup.prototype.discardFailedWorker;
      vi.spyOn(LegacyWorkspaceCleanup.prototype, 'discardFailedWorker').mockImplementation(function (this: LegacyWorkspaceCleanup, ...args) {
        expect(this.root).toBe(path.join(home, '.remote-cli'));
        return discard.call(new LegacyWorkspaceCleanup(this.root, { mountPoints: unavailableMounts }), ...args);
      });
    }
    await runGit(project, ['init', '-b', 'main']);
    await runGit(project, ['config', 'user.name', 'Test User']);
    await runGit(project, ['config', 'user.email', 'test@example.com']);
    await write(path.join(project, 'source.txt'), 'original source\n');
    await runGit(project, ['add', '.']);
    await runGit(project, ['commit', '-m', 'Initial synthetic fixture']);
    await threads.updateThread(threadId, { delegation: true });
    await seedDirect();
    current = pool.getExecutor(threadId);
    vi.mocked(current.abort).mockResolvedValue(true);
    const siblingMetadata = { ...threads.getThread(siblingId)! };
    let enterExecution!: () => void;
    const executing = new Promise<void>(resolve => { enterExecution = resolve; });
    const worker: IExecutor = {
      execute: vi.fn(() => { enterExecution(); return new Promise(() => {}); }), abort: vi.fn(async () => true),
      destroy: vi.fn(async () => {}), waitForExit: vi.fn(async () => {}),
      waitForManagedProcessGroupExit: vi.fn(async () => {}), resetContext: vi.fn(),
      getCurrentWorkingDirectory: () => project, setWorkingDirectory: vi.fn(),
    };
    let workerDirectory = '';
    (delegation as any).factory = vi.fn((_guard, _config, cwd) => {
      workerDirectory = cwd;
      worker.getCurrentWorkingDirectory = () => cwd;
      return worker;
    });
    vi.spyOn((delegation as any).registry, 'get').mockResolvedValue({ backend: 'codex', installed: true });
    const scope = delegation.begin({ thread: threads.getThread(threadId)!, cwd: project,
      backend: 'codex', config: { type: 'codex' }, messageId: 'aborted-parent',
      onToolUse: vi.fn(), onToolResult: vi.fn(), onNotice: vi.fn(),
      onApproval: vi.fn(() => true), onApprovalResolved: vi.fn() });
    const task: any = await scope.invoke('remote_cli_delegate', {
      backend: 'codex', objective: 'Prepare a synthetic export', exports: ['unfinished.txt'],
    }, 'start');
    const setup = scope.collectPendingResults();
    try {
      // Acceptance can precede execution. Surface setup failure without polling a queued result.
      await Promise.race([executing, setup.then(() => { throw new Error('Worker ended before execution entry'); })]);
      expect(worker.execute).toHaveBeenCalledOnce();
      const workerLane = (await delegation.laneStore.lanesForThread(threadId))[0];
      await write(pointer('codex', workerLane.executorThreadId), 'old worker conversation');
      const partialFile = await write(path.join(workerDirectory, 'partial.txt'), 'partial worker output\n');
      const archive = await write(path.join(home, '.remote-cli', 'codex-archive', 'history.jsonl'));
      pool.setThreadBusy(threadId, true);
      expect(await send('/abort')).toMatchObject({ success: true });
      // Abort has a bounded response; the original scope still owns finalization.
      await scope.close();
      await Promise.allSettled([setup]);
      expect(worker.waitForExit).toHaveBeenCalled();
      expect(worker.waitForManagedProcessGroupExit).toHaveBeenCalled();
      expect(scope.getRetainedResults()).toMatchObject([{ taskId: task.taskId, state: 'cancelled' }]);
      expect((await delegation.laneStore.lanesForThread(threadId))[0]).toMatchObject({ state: 'dirty' });
      const artifact = await delegation.workspaceManager.describe(task.taskId);
      const workspaceRoot = path.join(home, '.remote-cli', 'delegation-workspaces');
      const discarded = await completedLegacyDiscard(workspaceRoot, workerLane.id, task.taskId);
      expect(artifact).toBeUndefined(); // Missing required exports fail before artifact creation on every platform.
      if (canDiscard) {
        // A verified completed receipt proves both checkout and Git registration removal.
        expect(discarded).toBeDefined();
        expect(scope.getRetainedResults()[0].error).toContain('Failed worker contents were discarded');
        await expect(fs.lstat(workerDirectory)).rejects.toMatchObject({ code: 'ENOENT' });
        expect(await delegation.pendingArtifactContext(threads.getThread(threadId)!, project)).toBe('');
      } else {
        expect(discarded).toBeUndefined();
        expect(scope.getRetainedResults()[0].error).toContain('Cleanup remains held');
        expect(await fs.readFile(partialFile, 'utf8')).toBe('partial worker output\n');
        await expect(fs.lstat(path.join(workspaceRoot, 'artifacts', `${task.taskId}.json`))).rejects.toMatchObject({ code: 'ENOENT' });
        const held = JSON.parse(await fs.readFile(path.join(workspaceRoot, 'lanes', `${workerLane.id}.json`), 'utf8'));
        expect(held).toMatchObject({ laneId: workerLane.id, taskId: task.taskId, blocked: true,
          failedCollection: { taskId: task.taskId, state: 'cancelled' },
          exitConfirmation: { taskId: task.taskId, contextGeneration: workerLane.contextGeneration ?? 0 },
          cleanup: { reason: 'capture-failed', retryable: false } });
        expect(held.exitConfirmation.confirmedAt).toBeGreaterThan(0);
        expect(held.cleanup.updatedAt).toBeGreaterThanOrEqual(held.exitConfirmation.confirmedAt);
        expect(held.directory).toBe(workerDirectory);
        expect((await delegation.laneStore.lanesForThread(threadId))[0]).toMatchObject({
          shutdownConfirmedGeneration: workerLane.contextGeneration ?? 0,
          nativeGroupExitGeneration: workerLane.contextGeneration ?? 0 });
        const pending = await delegation.pendingArtifactContext(threads.getThread(threadId)!, project);
        expect(pending).toContain(task.taskId);
        expect(JSON.parse(pending.slice(pending.lastIndexOf('\n') + 1))).toContainEqual({
          taskId: task.taskId, backend: 'stored-worker', status: 'unavailable' });
        if (cleanup === 'unsupported-mounts') expect(unavailableMounts).toHaveBeenCalled();
      }

      expect(await send(command)).toMatchObject({ success: true });
      expect(existsSync(pointer('codex', threadId))).toBe(false);
      expect(await fs.readFile(pointer('codex', workerLane.executorThreadId), 'utf8')).toBe('old worker conversation');
      if (!canDiscard) expect(await fs.readFile(partialFile, 'utf8')).toBe('partial worker output\n');
      expect(await completedLegacyDiscard(workspaceRoot, workerLane.id, task.taskId)).toEqual(discarded);
      expect(await fs.readFile(archive, 'utf8')).toBe('preserved fixture');
      expect(await fs.readFile(path.join(project, 'source.txt'), 'utf8')).toBe('original source\n');
      expect(threads.getThread(siblingId)).toEqual(siblingMetadata);
      for (const backend of DELEGATION_BACKENDS) expect(await fs.readFile(pointer(backend, siblingId), 'utf8')).toBe(backend === 'agy' ? JSON.stringify({ id: 'sibling-conversation' }) : 'sibling conversation');
      expect(await delegation.workspaceManager.describe(task.taskId)).toEqual(artifact);
      expect((await delegation.laneStore.lanesForThread(threadId))[0])
        .toMatchObject({ state: 'dirty', workspaceGeneration: 3, shutdownConfirmedGeneration: 0 });
      expect(await send('/clear')).toMatchObject({ success: true });
      expect(await send('Fresh direct chat')).toMatchObject({ success: true });
      expect((pool.getExecutor(threadId) as any).saved).toBeNull();
    } finally {
      await scope.close(true);
      await Promise.allSettled([setup]);
    }
  }, 30_000); // Includes real Git checkout, worker shutdown, and artifact cleanup.

  it('blocks every old context after later direct-pointer cleanup fails, including reload, and allows an explicit retry', async () => {
    const worker = await lane('codex');
    await ready(worker);
    await seedDirect();
    current = pool.getExecutor(threadId);
    const original = fs.rm.bind(fs);
    const fail = vi.spyOn(fs, 'rm').mockImplementation(async (file, options) => {
      if (String(file) === pointer('opencode', threadId)) throw new Error('Synthetic pointer failure');
      return original(file, options);
    });
    expect(await send('/clear')).toMatchObject({ success: false, error: expect.stringContaining('retry /clear') });
    expect(existsSync(pointer('claude', threadId))).toBe(false);
    expect(existsSync(pointer('opencode', threadId))).toBe(true);
    expect(existsSync(pointer('codex', worker.executorThreadId))).toBe(true);
    fail.mockRestore();
    await reload();
    await assertBlocked();
    expect(await send('/new')).toMatchObject({ success: true });
    expect(existsSync(pointer('codex', worker.executorThreadId))).toBe(true);
    expect(factory).not.toHaveBeenCalled();
    expect((pool.getExecutor(threadId) as any).saved).toBeNull();
  });

  it('detaches safely without unlinking old worker pointers, even when their storage is unwritable', async () => {
    const lanes = [await lane('codex'), await lane('codex'), await lane('dsh')];
    await ready(...lanes);
    const original = fs.unlink.bind(fs);
    const fail = vi.spyOn(fs, 'unlink').mockImplementation(async file => {
      if (String(file) === pointer('codex', lanes[1].executorThreadId)) throw new Error('Synthetic worker failure');
      return original(file);
    });
    expect(await send('/clear')).toMatchObject({ success: true });
    fail.mockRestore();
    await reload();
    expect(threads.getThread(threadId)?.delegationWorkspaceGeneration).toBe(4);
    expect(await send('Fresh direct chat')).toMatchObject({ success: true });
    for (const value of lanes) expect(existsSync(pointer(value.backend, value.executorThreadId))).toBe(true);
  });

  it('does not touch any pointer when reset intent cannot be persisted, and retries safely', async () => {
    await seedDirect();
    const original = fs.open.bind(fs);
    const fail = vi.spyOn(fs, 'open').mockImplementation(async (file, ...args: any[]) => {
      if (String(file).endsWith('.pending')) throw new Error('Synthetic intent failure');
      return (original as any)(file, ...args);
    });
    expect(await send('/new')).toMatchObject({ success: false });
    for (const backend of DELEGATION_BACKENDS) expect(existsSync(pointer(backend, threadId))).toBe(true);
    expect(() => pool.getExecutor(threadId)).toThrow('incomplete');
    fail.mockRestore();
    expect(await send('/clear')).toMatchObject({ success: true });
    expect(factory).not.toHaveBeenCalled();
  });

  it('honors interrupted thread intent at startup before any pointer or worker has been cleared', async () => {
    const worker = await lane('codex');
    await ready(worker);
    await seedDirect();
    await threads.contextResets.begin(threadId);
    await reload();
    await assertBlocked();
    expect(await send('/clear', siblingId)).toMatchObject({ success: true });
    expect(existsSync(pointer('codex', threadId))).toBe(true);
    expect(await send('/clear')).toMatchObject({ success: true });
    expect(existsSync(pointer('codex', threadId))).toBe(false);
  });

  it.each(['enumeration', 'record-read'] as const)('completes an interrupted reset independently of an inventory %s failure', async operation => {
    const worker = await lane('codex');
    await ready(worker);
    await seedDirect();
    await threads.contextResets.begin(threadId);
    await reload();
    // Establish verified native ownership before making legacy metadata inaccessible.
    await delegation.reconcilePendingWorkerLanes();
    const directory = path.join(home, '.remote-cli', 'delegation-workers');
    const record = path.join(directory, `${worker.id}.json`);
    const readdir = fs.readdir.bind(fs);
    const readFile = fs.readFile.bind(fs);
    const failure = Object.assign(new Error('Synthetic inventory access failure'), { code: 'EACCES' });
    const fault = operation === 'enumeration'
      ? vi.spyOn(fs, 'readdir').mockImplementation((...args: any[]) => {
        if (String(args[0]) === directory) return Promise.reject(failure);
        return (readdir as any)(...args);
      })
      : vi.spyOn(fs, 'readFile').mockImplementation((...args: any[]) => {
        if (String(args[0]) === record) return Promise.reject(failure);
        return (readFile as any)(...args);
      });

    expect(await send('/clear')).toMatchObject({ success: true });
    expect(threads.contextResets.isPending(threadId)).toBe(false);
    expect(existsSync(pointer('codex', threadId))).toBe(false);
    expect(await readFile(pointer('codex', worker.executorThreadId), 'utf8')).toBe('old worker conversation');
    expect(factory).not.toHaveBeenCalled();
    expect(await send('ordinary prompt')).toMatchObject({ success: true });
    fault.mockRestore();
    await reload();
    expect((pool.getExecutor(threadId) as any).saved).toBeNull();
  });

  it('does not require lane metadata writes to detach the conversation', async () => {
    const lanes = [await lane('codex'), await lane('codex'), await lane('pi')];
    await ready(...lanes);
    const original = fs.rename.bind(fs);
    let writes = 0;
    const fail = vi.spyOn(fs, 'rename').mockImplementation(async (source, destination) => {
      if (String(destination).endsWith(`${lanes[1].id}.json`) && ++writes === 1) throw new Error('Synthetic lane persist failure');
      return original(source, destination);
    });
    expect(await send('/clear')).toMatchObject({ success: true });
    expect(writes).toBe(1);
    expect(await delegation.nativeSessionDeletions.requests()).toHaveLength(1);
    expect(existsSync(pointer('codex', lanes[1].executorThreadId))).toBe(true);
    expect(existsSync(pointer('pi', lanes[2].executorThreadId))).toBe(true);
    fail.mockRestore();
    await reload();
    expect(threads.getThread(threadId)?.delegationWorkspaceGeneration).toBe(4);
    expect(await send('/new')).toMatchObject({ success: true });
    expect((await delegation.laneStore.lanesForThread(threadId)).every(value => !value.contextResetPending && value.nativeDeleteRequested && value.state === 'dirty')).toBe(true);
  });

  it('retains reset intent when thread metadata persistence fails without changing unrelated persistence semantics', async () => {
    await seedDirect();
    const original = fs.rename.bind(fs);
    const fail = vi.spyOn(fs, 'rename').mockImplementation(async (source, destination) => {
      if (String(destination) === path.join(home, '.remote-cli', 'threads.json')) throw new Error('Synthetic metadata failure');
      return original(source, destination);
    });
    expect(await send('/clear')).toMatchObject({ success: false });
    expect(existsSync(pointer('codex', threadId))).toBe(false);
    fail.mockRestore();
    await reload();
    expect(threads.getThread(threadId)!.sessionId).toBe('old-session');
    await assertBlocked();
    expect(await send('/clear')).toMatchObject({ success: true });
    expect((await ThreadManager.initialize(home)).getThread(threadId)!.sessionId).toBeNull();
  });

  it('excludes concurrent commands until a successful reset has detached the current native process', async () => {
    await seedDirect();
    current = pool.getExecutor(threadId);
    let finish!: () => void;
    vi.mocked(current.waitForExit!).mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    const resetting = send('/clear');
    await vi.waitFor(() => expect(finish).toBeDefined());
    const next = send('fresh task');
    expect(current.execute).not.toHaveBeenCalled();
    expect(await send('/new')).toMatchObject({ success: false, error: expect.stringContaining('operation') });
    expect(await send('/resume')).toMatchObject({ success: false, error: expect.stringContaining('incomplete') });
    finish();
    expect(await resetting).toMatchObject({ success: true });
    await next;
    expect(factory).toHaveBeenCalledTimes(2);
    const fresh = factory.mock.results[1].value;
    expect(fresh.saved).toBeNull();
    expect(fresh.execute).toHaveBeenCalledWith('fresh task', expect.any(Object));
    expect(current.execute).not.toHaveBeenCalled();
  });

  it.each(['preparing', 'running', 'dirty', 'cleanup-pending', 'queued', 'quarantined', 'native-busy', 'queue', 'queue-confirmation', 'busy'])(
    'detaches %s worker obligations while retaining direct process safeguards', async state => {
      await seedDirect();
      const worker = await lane('codex');
      if (state === 'running') await delegation.laneStore.markRunning(worker.id);
      else if (state === 'dirty' || state === 'cleanup-pending') await delegation.laneStore.markDirty(worker.id, 'Unconfirmed exit', state === 'cleanup-pending');
      else if (state !== 'preparing') await ready(worker);
      current = pool.getExecutor(threadId);
      if (state === 'native-busy') current.isBusy = () => true;
      if (state === 'queued') vi.spyOn(delegation, 'hasActiveTasks').mockReturnValue(true);
      if (state === 'quarantined') {
        expectedShutdownFailure = true;
        (delegation as any).workspaces.set(project, { id: 'lease', threadId, quarantined: true });
      }
      if (state === 'queue') (handler as any).threadQueues.set(threadId, [{ content: 'queued prompt' }]);
      if (state === 'queue-confirmation') (handler as any).pendingQueueConfirmations.set('pending', { info: { threadId } });
      if (state === 'busy') pool.setThreadBusy(threadId, true);
      expect(await send('/clear')).toMatchObject({ success: state !== 'native-busy' });
      expect(threads.contextResets.isPending(threadId)).toBe(state === 'native-busy');
      expect(existsSync(pointer('codex', threadId))).toBe(state === 'native-busy');
      expect(existsSync(pointer('codex', worker.executorThreadId))).toBe(true);
      expect(current.abort).toHaveBeenCalled();
      if (state === 'native-busy') {
        expect(current.destroy).not.toHaveBeenCalled();
        current.isBusy = () => false;
        expect(await send('/new')).toMatchObject({ success: true });
      } else {
        expect(current.destroy).toHaveBeenCalled();
        expect(threads.getThread(threadId)?.delegationWorkspaceGeneration).toBe(4);
      }
    });

  it('keeps the reset pending when direct process exit cannot be confirmed', async () => {
    await seedDirect();
    current = pool.getExecutor(threadId);
    vi.mocked(current.waitForExit!).mockRejectedValueOnce(new Error('Synthetic unconfirmed exit'));
    expect(await send('/clear')).toMatchObject({ success: false });
    expect(existsSync(pointer('codex', threadId))).toBe(true);
    expect(() => pool.getExecutor(threadId)).toThrow('incomplete');
    expect(current.abort).toHaveBeenCalled();
    expect(await send('/clear')).toMatchObject({ success: true });
  });

  it('drops the active DSH in-memory handoff as well as its saved compact summary', async () => {
    await write(pointer('dsh', threadId).replace('.json', '.handoff.json'),
      JSON.stringify({ text: 'old compact context', cwd: project, sourceSessionId: 'old-dsh' }));
    const dsh = new DshExecutor(new DirectoryGuard([home]), { initialWorkingDirectory: project, threadId });
    const state = (dsh as any).state;
    expect(state.handoff.text).toBe('old compact context');
    factory.mockReturnValueOnce(dsh);
    pool.getExecutor(threadId);
    expect(await send('/new')).toMatchObject({ success: true });
    expect(state.handoff).toBeUndefined();
    expect(dsh.getSessionId()).toBeNull();
    expect(existsSync(pointer('dsh', threadId).replace('.json', '.handoff.json'))).toBe(false);
  });
});
