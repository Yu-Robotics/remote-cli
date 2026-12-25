import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { DelegatedWorkerSessionStore, type DelegatedWorkerLaneIdentity } from '../../src/delegation/DelegatedWorkerSessionStore';
import { hasLegacyDiscardTombstone } from '../../src/delegation/LegacyWorkspaceCleanup';
import { clearDelegatedWorkerContext } from '../../src/delegation/DelegatedWorkerLaneCleanup';
import { DELEGATION_BACKENDS } from '../../src/delegation/contract';
import { ClaudePersistentExecutor } from '../../src/executor/ClaudePersistentExecutor';
import { DirectoryGuard } from '../../src/security/DirectoryGuard';

describe('Worker context reset', () => {
  let testHome: string;
  let store: DelegatedWorkerSessionStore;
  let identity: DelegatedWorkerLaneIdentity;
  beforeEach(async () => {
    testHome = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'worker-context-reset-')));
    vi.stubEnv('HOME', testHome);
    vi.stubEnv('USERPROFILE', testHome);
    vi.spyOn(os, 'homedir').mockReturnValue(testHome);
    identity = { threadId: 'parent', backend: 'codex', workingDirectory: path.join(testHome, 'workspace'), workspaceGeneration: 0 };
    await fs.mkdir(identity.workingDirectory);
    store = new DelegatedWorkerSessionStore(path.join(testHome, 'lanes'));
  });
  afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); await fs.rm(testHome, { recursive: true, force: true }); });

  it('canonicalizes a temporary-root alias before reset and reuse while retaining the production path guard', async context => {
    const actual = path.join(testHome, 'temporary-root');
    const alias = path.join(testHome, 'temporary-root-alias');
    await fs.mkdir(actual);
    try { await fs.symlink(actual, alias, process.platform === 'win32' ? 'junction' : 'dir'); }
    catch (error) {
      if (['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP'].includes((error as NodeJS.ErrnoException).code ?? '')) {
        context.skip(); return;
      }
      throw error;
    }
    const aliasedHome = await fs.mkdtemp(path.join(alias, 'worker-context-reset-'));
    const canonicalHome = await fs.realpath(aliasedHome);
    const directory = path.join(canonicalHome, 'lanes');
    const canonical = new DelegatedWorkerSessionStore(directory);
    const { lane } = await canonical.acquire(identity);
    await canonical.markReady(lane.id);
    const clear = vi.fn(async () => {});
    await canonical.clearContext(lane.id, 0, identity, clear);
    const reloaded = new DelegatedWorkerSessionStore(directory);
    expect((await reloaded.acquire(identity)).lane).toMatchObject({ id: lane.id, contextGeneration: 2 });
    expect(clear).toHaveBeenCalledTimes(1);
    await expect(hasLegacyDiscardTombstone(path.join(aliasedHome, 'lanes'), lane.id))
      .rejects.toThrow('Noncanonical or symbolic-link directory');
  });

  it('resets only the selected lane, persists its epoch, and rejects a card after reuse', async () => {
    const { lane } = await store.acquire(identity, { pooled: true });
    const other = await store.acquire(identity, { pooled: true });
    await store.markReady(lane.id);
    await store.markReady(other.lane.id);
    const clear = vi.fn(async () => {});
    await store.clearContext(lane.id, 0, identity, clear);
    await store.clearContext(lane.id, 0, identity, clear);
    expect(clear).toHaveBeenCalledTimes(1);
    expect(await store.lanesForThread('parent')).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: lane.id, state: 'ready', contextGeneration: 1 }),
      expect.objectContaining({ id: other.lane.id, state: 'ready' }),
    ]));
    const reloaded = new DelegatedWorkerSessionStore(path.join(testHome, 'lanes'));
    const next = await reloaded.acquire(identity, { pooled: true, excluded: new Set([other.lane.id]) });
    expect(next.lane).toMatchObject({ id: lane.id, contextGeneration: 2 });
    await reloaded.markRunning(lane.id);
    await reloaded.clearContext(lane.id, 0, identity, clear);
    expect(clear).toHaveBeenCalledTimes(1);
    expect((await reloaded.lanesForThread('parent')).find(entry => entry.id === lane.id))
      .toMatchObject({ state: 'running', contextGeneration: 2 });
    await reloaded.markReady(lane.id);
    await expect(reloaded.clearContext(lane.id, 1, identity, clear)).rejects.toThrow('has changed');
    expect(clear).toHaveBeenCalledTimes(1);
  });

  it('rejects a historical reset queued behind acquisition without invoking cleanup', async () => {
    const { lane } = await store.acquire(identity);
    await store.markReady(lane.id);
    const clear = vi.fn(async () => {});
    const acquiring = store.acquire(identity);
    const clearing = store.clearContext(lane.id, 0, identity, clear);
    await expect(clearing).rejects.toThrow('has changed');
    expect((await acquiring).lane).toMatchObject({ id: lane.id, state: 'preparing', contextGeneration: 1 });
    expect(clear).not.toHaveBeenCalled();
    await expect(store.clearContext(lane.id, 1, identity, clear)).rejects.toThrow('active');
    expect(clear).not.toHaveBeenCalled();
  });

  it('rejects active, quarantined, wrong-owner, wrong-workspace and invalid references', async () => {
    const { lane } = await store.acquire(identity);
    const clear = vi.fn(async () => {});
    await expect(store.clearContext(lane.id, 0, identity, clear)).rejects.toThrow('active');
    await store.markRunning(lane.id);
    await expect(store.clearContext(lane.id, 0, identity, clear)).rejects.toThrow('active');
    await store.markDirty(lane.id, 'Unconfirmed exit');
    await expect(store.clearContext(lane.id, 0, identity, clear)).rejects.toThrow('unconfirmed');
    await store.markReady(lane.id);
    for (const change of [{ threadId: 'another' }, { workingDirectory: path.join(testHome, 'other') }, { workspaceGeneration: 1 }]) {
      await expect(store.clearContext(lane.id, 0, { ...identity, ...change }, clear)).rejects.toThrow('expired');
    }
    await expect(store.clearContext('../outside', 0, identity, clear)).rejects.toThrow('Invalid');
    await expect(store.clearContext(lane.id, -1, identity, clear)).rejects.toThrow('Invalid');
    await store.markDirty(lane.id, 'Deletion requested', true);
    await expect(store.clearContext(lane.id, 0, identity, clear)).rejects.toThrow('unconfirmed');
    expect(clear).not.toHaveBeenCalled();
  });

  it('serializes reset with acquisition and safely retries interrupted resets after restart', async () => {
    const { lane } = await store.acquire(identity);
    await store.markReady(lane.id);
    await expect(store.clearContext(lane.id, 0, identity, async () => { throw new Error('disk unavailable'); })).rejects.toThrow('disk');
    expect((await store.lanesForThread('parent'))[0]).toMatchObject({ state: 'dirty', contextResetPending: true });
    const reloaded = new DelegatedWorkerSessionStore(path.join(testHome, 'lanes'));
    let finish!: () => void;
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const resetting = reloaded.clearContext(lane.id, 0, identity, async () => {
      entered(); await new Promise<void>(resolve => { finish = resolve; });
    });
    await Promise.race([started, resetting.then(() => { throw new Error('Reset completed before entering cleanup'); })]);
    let acquired = false;
    const acquire = reloaded.acquire(identity).then(result => { acquired = true; return result; });
    await Promise.resolve(); expect(acquired).toBe(false);
    finish(); await resetting;
    expect((await acquire).lane).toMatchObject({ id: lane.id, contextGeneration: 2, contextResetPending: false });
  });

  it('preserves recovery holds and files when a stopped lane clear is interrupted and retried after restart', async () => {
    const { lane } = await store.acquire(identity, { pooled: true });
    await store.markRunning(lane.id);
    await store.markShutdownConfirmed(lane.id, 0);
    await store.markDirty(lane.id, 'Required export is missing', true);
    const directory = path.join(testHome, '.remote-cli', 'codex-sessions');
    await fs.mkdir(directory, { recursive: true });
    const pointer = path.join(directory, `${lane.executorThreadId}.json`);
    await fs.writeFile(pointer, 'old worker pointer');
    const retained = path.join(identity.workingDirectory, 'partial.txt');
    await fs.writeFile(retained, 'retained output');
    await expect(store.clearContext(lane.id, 0, identity, async value => {
      await clearDelegatedWorkerContext(value, testHome);
      throw new Error('Synthetic interrupted clear');
    })).rejects.toThrow('interrupted');
    const restarted = new DelegatedWorkerSessionStore(path.join(testHome, 'lanes'));
    await restarted.clearContext(lane.id, 0, identity, value => clearDelegatedWorkerContext(value, testHome));
    expect((await restarted.lanesForThread('parent'))[0]).toMatchObject({
      state: 'dirty', contextRetired: true, contextResetPending: false, cleanupPending: true,
      shutdownConfirmedGeneration: 1, cleanupError: 'Required export is missing',
    });
    expect(await fs.readFile(retained, 'utf8')).toBe('retained output');
    await expect(fs.stat(pointer)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(restarted.assertThreadContextResettable('parent')).resolves.toBeUndefined();
    const clearAgain = vi.fn(async () => {});
    await restarted.clearContext(lane.id, 0, identity, clearAgain);
    await expect(restarted.clearContext(lane.id, 1, identity, clearAgain)).rejects.toThrow('unconfirmed');
    expect(clearAgain).not.toHaveBeenCalled();
    const next = await restarted.acquire(identity, { pooled: true });
    expect(next.reused).toBe(false);
    expect(next.lane.id).not.toBe(lane.id);
    expect(next.lane.shutdownConfirmedGeneration).toBeUndefined();
  });

  it('invalidates shutdown confirmation on reuse and rejects confirmation for an earlier acquisition', async () => {
    const { lane } = await store.acquire(identity);
    await store.markRunning(lane.id);
    await store.markShutdownConfirmed(lane.id, 0);
    await expect(store.clearContext(lane.id, 0, identity, async () => {})).rejects.toThrow('active');
    await store.markReady(lane.id);
    const next = await store.acquire(identity);
    expect(next.lane).toMatchObject({ id: lane.id, contextGeneration: 1 });
    expect(next.lane.shutdownConfirmedGeneration).toBeUndefined();
    await expect(store.markShutdownConfirmed(lane.id, 0)).rejects.toThrow('changed');
    await store.markDirty(lane.id, 'New attempt has no confirmed exit');
    await expect(store.clearContext(lane.id, 1, identity, async () => {})).rejects.toThrow('unconfirmed');
  });

  it('clears pointers after failed cleanup of a ready lane without removing its recovery hold', async () => {
    const { lane } = await store.acquire(identity);
    await store.markReady(lane.id);
    await store.markForReset(identity.threadId);
    await store.markCleanupFailure(lane.id, 'Checkout reclamation failed');
    const clear = vi.fn(async () => {});
    await store.clearContext(lane.id, 0, identity, clear);
    expect(clear).toHaveBeenCalledOnce();
    expect((await store.lanesForThread(identity.threadId))[0]).toMatchObject({
      state: 'dirty', contextRetired: true, cleanupPending: true, cleanupError: 'Checkout reclamation failed',
    });
  });

  it.each([-1, 1])('rejects a persisted shutdown confirmation for an invalid or stale acquisition (%s)', async generation => {
    const { lane } = await store.acquire(identity);
    const file = path.join(testHome, 'lanes', `${lane.id}.json`);
    await fs.writeFile(file, JSON.stringify({ ...lane, shutdownConfirmedGeneration: generation }));
    const preserved = await fs.readFile(file);
    const restarted = new DelegatedWorkerSessionStore(path.join(testHome, 'lanes'));
    await expect(restarted.assertThreadContextResettable('parent')).rejects.toThrow('inventory is incomplete');
    expect(await restarted.getInventoryStatus()).toEqual({ complete: false, quarantinedRecords: 1 });
    const fresh = await restarted.acquire(identity);
    expect(fresh.reused).toBe(false);
    expect(fresh.lane.id).not.toBe(lane.id);
    expect(await fs.readFile(file)).toEqual(preserved);
  });

  it.each(['preparing', 'running', 'ready'] as const)(
    'does not revive a superseded shared lane or schedule its %s replacement for cleanup', async state => {
      const { lane } = await store.acquire(identity);
      await store.markReady(lane.id);
      await expect(store.clearContext(lane.id, 0, identity, async () => { throw new Error('Synthetic reset failure'); }))
        .rejects.toThrow('Synthetic');
      const reloaded = new DelegatedWorkerSessionStore(path.join(testHome, 'lanes'));
      const replacement = (await reloaded.acquire(identity)).lane;
      if (state !== 'preparing') await reloaded.markRunning(replacement.id);
      if (state === 'ready') await reloaded.markReady(replacement.id);
      const directory = path.join(testHome, '.remote-cli', 'codex-sessions');
      await fs.mkdir(directory, { recursive: true });
      const oldPointer = path.join(directory, `${lane.executorThreadId}.json`);
      const newPointer = path.join(directory, `${replacement.executorThreadId}.json`);
      await fs.writeFile(oldPointer, 'old pointer');
      await fs.writeFile(newPointer, 'new pointer');
      const clear = vi.fn(async value => clearDelegatedWorkerContext(value, testHome));
      await reloaded.clearContext(lane.id, 0, identity, clear);
      await reloaded.clearContext(lane.id, 0, identity, clear);
      expect(clear).toHaveBeenCalledTimes(1);
      await expect(fs.stat(oldPointer)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await fs.readFile(newPointer, 'utf8')).toBe('new pointer');
      expect(await reloaded.lanesForThread('parent')).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: lane.id, state: 'dirty', contextResetPending: false, lastClearedGeneration: 0 }),
        expect.objectContaining({ id: replacement.id, state }),
      ]));
      await reloaded.markReady(replacement.id);
      const restarted = new DelegatedWorkerSessionStore(path.join(testHome, 'lanes'));
      expect(await restarted.cleanupCandidates()).toEqual([]);
      expect((await restarted.acquire(identity)).lane.id).toBe(replacement.id);
      expect(await restarted.cleanupCandidates()).toEqual([]);
    });

  it.each([false, true])('preserves retry safety when persisted pooling mode is %s', async pooled => {
    const { lane } = await store.acquire(identity, { pooled });
    await store.markReady(lane.id);
    await expect(store.clearContext(lane.id, 0, identity, async () => { throw new Error('Synthetic reset failure'); }))
      .rejects.toThrow('Synthetic');
    if (!pooled) {
      // Old CLI versions did not persist the lane's scheduling mode.
      const file = path.join(testHome, 'lanes', `${lane.id}.json`);
      const saved = JSON.parse(await fs.readFile(file, 'utf8'));
      delete saved.pooled;
      await fs.writeFile(file, JSON.stringify(saved));
    }
    const reloaded = new DelegatedWorkerSessionStore(path.join(testHome, 'lanes'));
    const replacement = (await reloaded.acquire(identity, { pooled })).lane;
    await reloaded.markReady(replacement.id);
    await reloaded.clearContext(lane.id, 0, identity, async () => {});
    const lanes = await reloaded.lanesForThread('parent');
    expect(lanes.find(value => value.id === lane.id)?.state).toBe(pooled ? 'ready' : 'dirty');
    expect(lanes.find(value => value.id === replacement.id)?.state).toBe('ready');
    expect(await reloaded.cleanupCandidates()).toEqual([]);
  });

  it.each(DELEGATION_BACKENDS)('disconnects %s without deleting settings, transcripts or workspace files', async backend => {
    const { lane } = await store.acquire({ ...identity, backend });
    const root = path.join(testHome, '.remote-cli');
    const pointer = path.join(root, `${backend}-sessions`, `${lane.executorThreadId}.json`);
    const retained = [path.join(root, 'agy-homes', lane.executorThreadId, 'auth.json'),
      path.join(root, 'claude-sandbox', `${lane.executorThreadId}.json`),
      path.join(root, 'codex-sandbox', `${lane.executorThreadId}.json`),
      path.join(root, 'pi-sessions', 'store', 'transcript.jsonl'),
      path.join(testHome, 'workspace', 'result.txt'),
      path.join(root, `${backend}-sessions`, 'other-worker.json')];
    for (const file of [pointer, ...retained]) {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, JSON.stringify({ sessionFile: retained[3], value: 'preserve' }));
    }
    const handoff = path.join(root, 'dsh-sessions', `${lane.executorThreadId}.handoff.json`);
    if (backend === 'dsh') await fs.writeFile(handoff, 'seed');
    vi.stubEnv('HOME', testHome); vi.spyOn(os, 'homedir').mockReturnValue(testHome);
    await clearDelegatedWorkerContext(lane);
    await clearDelegatedWorkerContext(lane, testHome);
    await expect(fs.stat(pointer)).rejects.toMatchObject({ code: 'ENOENT' });
    if (backend === 'dsh') await expect(fs.stat(handoff)).rejects.toMatchObject({ code: 'ENOENT' });
    for (const file of retained) expect(await fs.readFile(file, 'utf8')).toContain('preserve');
  });

  it('refuses non-lane IDs and never recursively removes a directory in place of a pointer', async () => {
    const { lane } = await store.acquire(identity);
    await expect(clearDelegatedWorkerContext({ ...lane, executorThreadId: 'main-thread' }, testHome)).rejects.toThrow('Invalid');
    const pointer = path.join(testHome, '.remote-cli', 'codex-sessions', `${lane.executorThreadId}.json`);
    await fs.mkdir(pointer, { recursive: true });
    await expect(clearDelegatedWorkerContext(lane, testHome)).rejects.toThrow('Expected a file');
    expect((await fs.stat(pointer)).isDirectory()).toBe(true);
  });

  it.each(['missing exit', 'unsafe proof', 'invalid JSON', 'unknown policy', 'wrong generation', 'capture conflict'])
    ('preserves the AGY selection and proof when a clear lacks reliable evidence (%s)', async reason => {
      const agy = { ...identity, backend: 'agy' as const };
      const { lane } = await store.acquire(agy);
      const sessions = path.join(testHome, '.remote-cli', 'agy-sessions');
      const pointer = path.join(sessions, lane.executorThreadId + '.json');
      const session = JSON.stringify({ id: 'synthetic-session', transport: 'acp', retired: false });
      const proof = reason === 'invalid JSON' ? 'invalid-private-marker' : JSON.stringify({
        sessionId: 'synthetic-session', closed: true, settled: false,
        policy: reason === 'unknown policy' ? 'unknown' : 'hook-denial-v2',
        recoveredGeneration: reason === 'wrong generation' ? 5 : undefined,
      });
      await fs.mkdir(sessions, { recursive: true });
      await fs.writeFile(pointer, session);
      await fs.writeFile(pointer + '.worker-policy', proof);
      if (reason === 'unsafe proof') await fs.link(pointer + '.worker-policy', path.join(testHome, 'linked-proof'));
      await store.markRunning(lane.id);
      if (reason === 'capture conflict') await store.recordNativeCaptureFailure(lane.id, 0);
      await store.markShutdownConfirmed(lane.id, 0, reason !== 'missing exit');
      await store.markReady(lane.id);
      await expect(store.clearContext(lane.id, 0, agy, clearDelegatedWorkerContext)).rejects.toThrow('continuation proof');
      expect(await fs.readFile(pointer, 'utf8')).toBe(session);
      expect(await fs.readFile(pointer + '.worker-policy', 'utf8')).toBe(proof);
      expect(await store.getLane(lane.id)).toMatchObject({ state: 'dirty', contextResetPending: true });
      expect((await store.acquire(agy)).lane.id).not.toBe(lane.id);
    });

  it.each(['worker-abort-v1', 'hook-denial-v1'])('archives a matching %s policy only for the requested worker', async policy => {
    const agy = { ...identity, backend: 'agy' as const };
    const { lane } = await store.acquire(agy, { pooled: true });
    const sessions = path.join(testHome, '.remote-cli', 'agy-sessions');
    const pointer = path.join(sessions, lane.executorThreadId + '.json');
    const other = path.join(sessions, 'parent.json.worker-policy');
    await fs.mkdir(sessions, { recursive: true });
    await fs.writeFile(pointer, JSON.stringify({ id: 'synthetic-session', transport: 'acp', retired: false }));
    await fs.writeFile(other, 'retained');
    const proof = JSON.stringify({ sessionId: 'synthetic-session', policy, settled: true, closed: true });
    await fs.writeFile(pointer + '.worker-policy', proof);
    await store.markRunning(lane.id);
    await store.markShutdownConfirmed(lane.id, 0, true);
    await store.markReady(lane.id);
    await store.clearContext(lane.id, 0, agy, clearDelegatedWorkerContext);
    const archive = pointer + '.recovery-records';
    const [batch] = await fs.readdir(archive);
    expect(await fs.readFile(path.join(archive, batch, path.basename(pointer) + '.worker-policy'), 'utf8')).toBe(proof);
    expect(await fs.readFile(other, 'utf8')).toBe('retained');
    await expect(fs.lstat(pointer + '.worker-policy')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('starts a fresh Claude executor after clearing while leaving the parent conversation intact', async () => {
    vi.stubEnv('HOME', testHome); vi.spyOn(os, 'homedir').mockReturnValue(testHome);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const { lane } = await store.acquire({ ...identity, backend: 'claude', workingDirectory: testHome });
    const directory = path.join(testHome, '.remote-cli', 'claude-sessions');
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, `${lane.executorThreadId}.json`), JSON.stringify({ id: 'old-worker-session' }));
    await fs.writeFile(path.join(directory, 'parent.json'), JSON.stringify({ id: 'parent-session' }));
    const guard = new DirectoryGuard([testHome]);
    const create = (id: string) => new ClaudePersistentExecutor(guard, testHome, id, undefined, undefined, undefined, false);
    const old = create(lane.executorThreadId);
    expect(old.getSessionId()).toBe('old-worker-session');
    await old.destroy();
    await clearDelegatedWorkerContext(lane);
    const fresh = create(lane.executorThreadId);
    const parent = create('parent');
    expect(fresh.getSessionId()).toBeNull();
    expect(parent.getSessionId()).toBe('parent-session');
    await fresh.destroy(); await parent.destroy();
  });
});
