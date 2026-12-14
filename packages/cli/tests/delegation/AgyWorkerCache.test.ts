import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { randomUUID } from 'crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { reclaimAgyWorkerCache } from '../../src/delegation/AgyWorkerCache';
import { workerLaneExecutorId, type DelegatedWorkerLane } from '../../src/delegation/DelegatedWorkerSessionStore';
import { DelegationManager } from '../../src/delegation/DelegationManager';
import { NativeSessionDeletionQueue, type NativeDeletionRequest } from '../../src/delegation/NativeSessionDeletion';
import { DirectoryGuard } from '../../src/security/DirectoryGuard';
import { exclusiveLocalVolume } from '../../src/thread/AgyDeletionVolume';

const machine = vi.hoisted(() => ({ host: 'local-host', boot: 'boot-a', namespace: 'host' }));
vi.mock('../../src/thread/AgyDeletionVolume', () => ({ exclusiveLocalVolume: vi.fn(async () => true) }));
vi.mock('../../src/delegation/OwnershipRuntime', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/delegation/OwnershipRuntime')>();
  const { syntheticOwnershipRuntime } = await import('./syntheticOwnershipRuntime');
  return { ...syntheticOwnershipRuntime(actual), bootIdentity: () => machine };
});

describe('automatic retired AGY worker cache reclamation', () => {
  let home: string, config: string, worker: string, lane: DelegatedWorkerLane, requests: NativeDeletionRequest[];
  let manager: DelegationManager | undefined;
  const factory = vi.fn(() => { throw new Error('Unexpected worker launch'); });
  const run = (overrides: Partial<DelegatedWorkerLane> = {}, options = {}) =>
    reclaimAgyWorkerCache({ ...lane, ...overrides }, requests, { dryRun: false, current: () => true, ...options });
  async function seed(...parts: string[]) {
    const file = path.join(worker, ...parts);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, 'preserve');
    return file;
  }
  const kept = async (file: string) => expect(await fs.readFile(file, 'utf8')).toBe('preserve');
  const gone = async (file: string) => expect(fs.lstat(file)).rejects.toMatchObject({ code: 'ENOENT' });
  const legacy = { nativeGroupExitGeneration: undefined, shutdownConfirmedGeneration: undefined,
    nativeDeletion: { state: 'waiting-exit' as const, reason: 'Missing legacy exit' } };

  beforeEach(async () => {
    home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'agy-cache-')));
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    machine.host = 'local-host';
    machine.boot = 'boot-a';
    const id = randomUUID();
    lane = { id, executorThreadId: workerLaneExecutorId(id), backend: 'agy', threadId: 'parent',
      workingDirectory: home, workspaceGeneration: 2, state: 'dirty', createdAt: 1, updatedAt: 2,
      nativeDeleteRequested: true, nativeDeletion: { state: 'deleted', reason: 'Completed' },
      contextGeneration: 3, nativeGroupExitGeneration: 3, shutdownConfirmedGeneration: 3 };
    config = path.join(home, '.remote-cli');
    await fs.mkdir(config);
    worker = path.join(config, 'agy-homes', lane.executorThreadId);
    const queue = new NativeSessionDeletionQueue(path.join(config, 'native-session-deletions'));
    await queue.enqueue('parent', 2);
    requests = await queue.requests();
  });
  afterEach(async () => {
    await manager?.destroy();
    manager = undefined;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.useRealTimers();
    await fs.rm(home, { recursive: true, force: true });
  });

  it('preserves active, unrelated, uncertain, conflicting and unfenced workers', async () => {
    const file = await seed('.cache', 'uv', 'archive-v0', 'item');
    for (const patch of [{ state: 'running' }, { state: 'ready' }, { backend: 'claude' }, { nativeDeleteRequested: false },
      { contextResetPending: true }, { nativeHistoryExitUnconfirmed: true }, { nativeMaintenanceExitUnconfirmed: true },
      { nativeSessionConflict: true }, { nativeGroupExitGeneration: 2 }, { cleanupPending: true }, { threadId: 'other' },
      { workspaceGeneration: 3 }, { executorThreadId: randomUUID() }, { nativeDeletion: { state: 'uncertain' } },
      { nativeDeletion: { state: 'pending' } }] as Partial<DelegatedWorkerLane>[]) {
      expect((await run(patch)).held).toBe(true);
    }
    expect((await run({}, { current: () => false })).held).toBe(true);
    requests = [];
    expect((await run()).held).toBe(true);
    await kept(file);
  });

  it.skipIf(process.platform === 'linux')('leaves unsupported platforms untouched', async () => {
    const file = await seed('.cache', 'uv', 'archive-v0', 'item');
    expect((await run()).held).toBe(true);
    await kept(file);
  });

  describe.skipIf(process.platform !== 'linux')('Linux descriptor anchored maintenance', () => {
    it('previews, bounds, resumes and repeats only known tool buckets', async () => {
      const files = await Promise.all([
        seed('.cache', 'uv', 'archive-v0', 'wheel'), seed('.cache', 'uv', '.tmpABC123', 'part'),
        seed('.cache', 'go-build', '1a', 'obj'), seed('go', 'pkg', 'mod', 'cache', 'download', 'example.com', '@v', 'mod.zip'),
        seed('.npm', '_cacache', 'content-v2', 'hash'), seed('.cache', 'node-gyp', '22.0.1', 'include', 'node', 'node.h'),
      ]);
      const protectedFiles = await Promise.all([
        seed('.gemini', 'antigravity-cli', 'cache', 'data'), seed('.gemini', 'antigravity-cli', 'conversations', 'session.db'),
        seed('.npmrc'), seed('.npm', 'config'), seed('go', 'bin', 'tool'), seed('.cache', 'uv', 'work', 'keep'),
        seed('.cache', 'uv', 'archive-v0', '.env'), seed('.cache', 'uv', 'wheels-v6', '.git', 'config'),
        seed('.cache', 'uv', 'wheels-v6', 'work'), seed('.remote-cli', 'settings'),
      ]);
      expect(await run({}, { dryRun: true })).toMatchObject({ files: 6, waiting: false });
      for (const file of files) await kept(file);
      expect(await run({}, { limit: 2 })).toMatchObject({ files: 2, partial: true });
      expect((await run()).files).toBe(4);
      expect((await run()).files).toBe(0);
      for (const file of files) await gone(file);
      for (const file of protectedFiles) await kept(file);
    });

    it('skips symlink ancestors, linked files and substituted roots', async () => {
      const external = await seed('other', 'uv', 'archive-v0', 'keep');
      await fs.symlink(path.join(worker, 'other'), path.join(worker, '.cache'));
      const file = await seed('.npm', '_cacache', 'index-v5', 'file');
      const hard = path.join(path.dirname(file), 'hard');
      await fs.link(external, hard);
      await fs.symlink(path.dirname(external), path.join(path.dirname(file), 'link'));
      expect((await run()).files).toBe(1);
      await kept(hard);
      await kept(external);
      const replaced = worker + '-old';
      await fs.rename(worker, replaced);
      await fs.symlink(replaced, worker);
      expect((await run()).held).toBe(true);
      await kept(external);
    });

    it('holds live hook owners, unknown volumes and mismatched native identities', async () => {
      const file = await seed('.cache', 'go-build', 'ff', 'obj');
      vi.mocked(exclusiveLocalVolume).mockResolvedValueOnce(false);
      expect((await run()).held).toBe(true);
      expect((await run({ nativeSession: { backend: 'agy', nativeHome: { path: worker, ino: '0' } } as any })).held).toBe(true);
      await seed('.remote-cli-agy-hooks.owner.json');
      expect((await run()).held).toBe(true);
      await kept(file);
    });

    it('requires the original host, generation, cache identity and intact observation across boots', async () => {
      const file = await seed('.cache', 'go-build', '00', 'obj');
      const saved = (await run(legacy)).observation!;
      const observed = { ...legacy, agyCacheObservation: saved };
      expect((await run(observed)).waiting).toBe(true);
      machine.boot = 'boot-b';
      machine.host = 'different';
      expect((await run(observed)).waiting).toBe(true);
      machine.host = 'local-host';
      expect((await run({ ...observed, contextGeneration: 4 })).waiting).toBe(true);
      expect((await run({ ...observed, agyCacheObservation: { ...saved, checksum: 'bad' } })).waiting).toBe(true);
      await fs.rename(path.join(worker, '.cache'), path.join(worker, 'saved'));
      await seed('.cache', 'go-build', '00', 'obj');
      expect((await run(observed)).waiting).toBe(true);
      await kept(file);
    });

    it('retries one failing cache independently and stops on revoked admission', async () => {
      const failed = await seed('.cache', 'uv', 'archive-v0', 'item');
      const other = await seed('.npm', '_cacache', 'content-v2', 'file');
      vi.spyOn(fs, 'unlink').mockRejectedValueOnce(new Error('Synthetic IO failure'));
      expect(await run()).toMatchObject({ held: true, files: 1 });
      await kept(failed);
      await gone(other);
      const inspect = fs.lstat.bind(fs);
      let allowed = true;
      vi.spyOn(fs, 'lstat').mockImplementation(async (...args) => {
        const info = await inspect(...args);
        if (path.basename(String(args[0])) === 'item') allowed = false;
        return info;
      });
      expect(await run({}, { current: () => allowed })).toMatchObject({ partial: true, files: 0 });
      await kept(failed);
      expect((await run()).files).toBe(1);
      await gone(failed);
    });

    it('starts on the existing idle timer and includes completed deletion receipts', async () => {
      const file = await seed('.cache', 'go-build', 'aa', 'obj');
      const record = path.join(config, 'delegation-workers', lane.id + '.json');
      await fs.mkdir(path.dirname(record), { recursive: true });
      await fs.writeFile(record, JSON.stringify(lane));
      manager = new DelegationManager(new DirectoryGuard([home]), factory);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      vi.spyOn(manager, 'reconcileWorkspacePage').mockResolvedValue({ removed: 0, failed: 0, hasMore: false });
      await manager.startWorkspaceMaintenance();
      await kept(file);
      await vi.advanceTimersByTimeAsync(60_000);
      await (manager as any).maintenance;
      await gone(file);
      expect(JSON.parse(await fs.readFile(record, 'utf8'))).toEqual(lane);
      expect(factory).not.toHaveBeenCalled();
    });

    it('upgrades a real legacy inventory through idle maintenance without granting native exit', async () => {
      const file = await seed('.cache', 'uv', 'archive-v0', 'data');
      const record = path.join(config, 'delegation-workers', lane.id + '.json');
      await fs.mkdir(path.dirname(record), { recursive: true });
      await fs.writeFile(record, JSON.stringify({ ...lane, ...legacy }));
      const start = async () => {
        await manager?.destroy();
        manager = new DelegationManager(new DirectoryGuard([home]), factory);
        await manager.startWorkspaceMaintenance();
        expect((manager as any).maintenanceTimer).toBeDefined();
        return manager;
      };
      const first = await start();
      const active = vi.spyOn(first, 'hasActiveTasks').mockReturnValue(true);
      await (first as any).reconcileAuthorizedCleanup();
      expect((await first.laneStore.getLane(lane.id))?.agyCacheObservation).toBeUndefined();
      active.mockRestore();
      await (first as any).reconcileAuthorizedCleanup();
      expect((await first.laneStore.getLane(lane.id))?.agyCacheObservation?.boot).toBe('boot-a');
      await ((await start()) as any).reconcileAuthorizedCleanup();
      await kept(file);
      machine.boot = 'boot-b';
      const next = await start();
      await (next as any).reconcileAuthorizedCleanup();
      await gone(file);
      const saved = JSON.parse(await fs.readFile(record, 'utf8'));
      expect(saved.nativeDeletion.state).toBe('waiting-exit');
      expect(saved.nativeGroupExitGeneration).toBeUndefined();
      expect(saved.shutdownConfirmedGeneration).toBeUndefined();
      expect(factory).not.toHaveBeenCalled();
    });
  });
});
