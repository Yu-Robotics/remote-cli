import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs/promises';
import path from 'path';
import { spawn } from 'child_process';
import { once } from 'events';
import { cleanupFixture, read, write, exists } from './cleanupFixture';
import { randomUUID } from 'crypto';
import { PARTIAL_RECLAIM_LIMITS } from '../../src/delegation/PartialReclaimRecovery';
import { ConflictScratchCleanup } from '../../src/delegation/ConflictScratchCleanup';
import { DelegatedWorkspaceManager } from '../../src/delegation/DelegatedWorkspaceManager';
import { cleanupDigest, recoverCleanupPublication, writeExclusiveCleanupFile } from '../../src/delegation/ExclusiveCleanupFile';
import { gitText, runGit } from '../../src/delegation/GitCheckpoint';
import * as runtime from '../../src/delegation/OwnershipRuntime';
import { BackendRegistry } from '../../src/delegation/BackendRegistry';
import type { IExecutor } from '../../src/executor/IExecutor';
import { DelegationManager } from '../../src/delegation/DelegationManager';
import { DirectoryGuard } from '../../src/security/DirectoryGuard';
import { SCRATCH_LIMITS } from '../../src/delegation/ConflictScratchInspection';

describe.skipIf(process.platform !== 'linux')('cleanup review regressions', { timeout: 90_000 }, () => {
  let f: Awaited<ReturnType<typeof cleanupFixture>>;
  beforeEach(async () => { f = await cleanupFixture(); });
  afterEach(async () => { await f.close(); }, 60_000);
  const evidence = (id: string) => path.join(f.storage, 'failed-integrations', id);
  async function current(id: string) {
    let file = path.join(evidence(id), 'intent.json');
    for (let depth = 0; depth < 8; depth++) {
      const bytes = await fs.readFile(file), link = path.join(evidence(id), `next-${cleanupDigest(bytes)}.json`);
      if (!await exists(link)) return { file, bytes, intent: JSON.parse(bytes.toString()) };
      file = path.join(evidence(id), (await read(link)).file);
    }
    throw new Error('Invalid synthetic intent chain');
  }
  it.each(['blob', 'intent.json', 'removed.json', 'gc'])('B1 resumes an actual child SIGKILL at %s publication', async point => {
    const r = await f.conflict('content', point !== 'gc');
    if (point === 'gc') await write(f.artifactFile, { ...await read(f.artifactFile), disposition: 'applied' });
    const child = spawn(process.execPath, ['--import', require.resolve('tsx'), path.join(__dirname, 'scratchCrashChild.cjs'),
      f.directory, f.storage, point], {
      cwd: f.directory, env: { ...process.env, HOME: f.directory, USERPROFILE: f.directory }, stdio: 'ignore' });
    const [code, signal] = await once(child, 'exit'); expect(code).toBeNull(); expect(signal).toBe('SIGKILL');
    await f.manager.clearMaintenanceRetry(r.id);
    const result = await f.manager.maintainIntegrationScratch(() => true);
    expect(result.held).toBe(0);
    expect(await exists(r.directory)).toBe(false);
    expect((await read(path.join(f.storage, 'scratch', r.id + '.json'))).state).toBe('reclaimed');
    if (point === 'gc') expect(await exists(evidence(r.id))).toBe(false);
    else expect((await read(path.join(evidence(r.id), 'removed.json'))).state).toBe('removed');
  });
  it('B2 survives more than eight unchanged H2 failures without renewing immutable evidence', async () => {
    const r = await f.conflict('content', true);
    const fail = f.cleanup(SCRATCH_LIMITS, { write: async next => {
      if (next.state === 'cleanup-pending') throw new Error('Synthetic transient removal hold');
    } });
    for (let attempt = 0; attempt < 10; attempt++) await expect(fail.close(r.id, r.source)).rejects.toThrow('Synthetic transient removal hold');
    expect((await current(r.id)).intent.revision).toBe(0);
    expect(await f.cleanup().close(r.id, r.source)).toBe(true);
    expect(await exists(r.directory)).toBe(false);
  });
  it('B1 accounts for another repository publication without changing its links or temp-only evidence', async () => {
    const r = await f.conflict('content', true);
    const stop = f.cleanup(SCRATCH_LIMITS, { write: async next => {
      if (next.state === 'cleanup-pending') throw new Error('Synthetic interruption');
    } });
    await expect(stop.close(r.id, r.source)).rejects.toThrow();
    const intent = path.join(evidence(r.id), 'intent.json');
    const alias = `${intent}.preparing-${randomUUID()}`; await fs.link(intent, alias);
    const orphan = path.join(evidence(r.id), `orphan.preparing-${randomUUID()}`);
    await fs.writeFile(orphan, 'Incomplete synthetic evidence');
    const other = { ...r, id: randomUUID(), source: { ...r.source, commonDirectory: path.join(f.directory, 'other-repository') } };
    await expect((f.cleanup() as any).quota(other, new Map(), 10)).resolves.toBeUndefined();
    const root = path.join(f.directory, 'another-repository'); await fs.mkdir(root);
    await runGit(root, ['init', '-b', 'main']);
    await runGit(root, ['config', 'user.name', 'Synthetic User']);
    await runGit(root, ['config', 'user.email', 'synthetic@example.com']);
    await fs.writeFile(path.join(root, 'shared.txt'), 'base');
    await runGit(root, ['add', '.']); await runGit(root, ['commit', '-m', 'Synthetic base']);
    const source = (await f.manager.discover(root))!;
    const { lane } = await f.lanes.acquire({ threadId: 'other-parent', backend: 'codex', workingDirectory: root, workspaceGeneration: 3 });
    const workspace = await f.manager.prepare(lane, source, await f.manager.baseline(source), randomUUID());
    await fs.writeFile(path.join(workspace.directory, 'shared.txt'), 'worker');
    await f.manager.confirmWorkerExit(workspace, lane.contextGeneration ?? 0);
    await f.manager.collect(workspace, true, { exitConfirmed: true });
    await fs.writeFile(path.join(root, 'shared.txt'), 'coordinator');
    const owner = { threadId: lane.threadId, cwd: root, workspaceGeneration: 3 };
    const view = await f.manager.integrate(owner, workspace.taskId, 'inspect', undefined);
    const result = await f.manager.integrate(owner, workspace.taskId, 'apply', view.revision);
    expect(result).toMatchObject({ applied: false, scratchReclaimed: true });
    expect((await fs.lstat(intent)).nlink).toBe(2); expect(await exists(alias)).toBe(true);
    expect(await fs.readFile(orphan, 'utf8')).toBe('Incomplete synthetic evidence');
    await expect((f.cleanup({ ...SCRATCH_LIMITS, globalBytes: 1 }) as any).quota(other, new Map(), 0)).rejects.toThrow();
    expect(await f.cleanup().close(r.id, r.source)).toBe(true);
    expect((await fs.lstat(intent)).nlink).toBe(1); expect(await exists(orphan)).toBe(true);
  });
  it.each(['foreign', 'extra', 'invalid-name', 'digest'])('B1 refuses %s publication topology without unlinking evidence', async variant => {
    const file = path.join(f.directory, 'publication'); await fs.writeFile(file, 'original');
    const alias = `${file}.preparing-${variant === 'invalid-name' ? 'unknown' : randomUUID()}`;
    await fs.link(file, variant === 'foreign' ? path.join(f.directory, 'unowned') : alias);
    if (variant === 'extra') await fs.link(file, path.join(f.directory, 'extra-link'));
    const before = (await fs.lstat(file)).nlink;
    await expect(recoverCleanupPublication(file, 100, { removeStaging: true,
      expectedHash: cleanupDigest(Buffer.from(variant === 'digest' ? 'changed' : 'original')) })).rejects.toThrow();
    expect((await fs.lstat(file)).nlink).toBe(before);
    expect(await fs.readFile(file, 'utf8')).toBe('original');
  });
  it('B1 protects temp-only evidence from archive GC without blocking quota inspection', async () => {
    const r = await f.conflict(); await write(f.artifactFile, { ...await read(f.artifactFile), disposition: 'applied' });
    const orphan = path.join(evidence(r.id), `unknown.preparing-${randomUUID()}`);
    await fs.writeFile(orphan, 'Incomplete synthetic evidence');
    await expect(f.cleanup().gc(r.id, r.source)).rejects.toThrow('scratch-evidence-conflict');
    expect(await exists(orphan)).toBe(true); expect(await exists(path.join(evidence(r.id), 'removed.json'))).toBe(true);
    await expect((f.cleanup() as any).quota({ ...r, id: randomUUID() }, new Map(), 10)).resolves.toBeUndefined();
  });
  it('B1 exclusive writer recovers its exact publication and preserves conflicts', async () => {
    const file = path.join(f.directory, 'publication'), bytes = Buffer.from('original');
    await fs.writeFile(file, bytes); const alias = `${file}.preparing-${randomUUID()}`; await fs.link(file, alias);
    await expect(writeExclusiveCleanupFile(file, Buffer.from('different'))).rejects.toThrow();
    expect(await exists(alias)).toBe(true);
    await writeExclusiveCleanupFile(file, bytes);
    expect(await exists(alias)).toBe(false); expect((await fs.lstat(file)).nlink).toBe(1);
  });
  it('B2 resumes unchanged revision seven and preserves all earlier evidence', async () => {
    const r = await f.conflict('content', true);
    const stop = f.cleanup(SCRATCH_LIMITS, { write: async next => {
      if (next.state === 'cleanup-pending') throw new Error('Synthetic transient removal hold');
    } });
    let original!: Buffer;
    for (let revision = 0; revision < 8; revision++) {
      await fs.writeFile(path.join(r.directory, 'independent-edit'), `revision ${revision}`);
      await expect(stop.close(r.id, r.source)).rejects.toThrow('Synthetic transient removal hold');
      expect((await current(r.id)).intent.revision).toBe(revision);
      if (!revision) original = await fs.readFile(path.join(evidence(r.id), 'intent.json'));
    }
    expect(await f.cleanup().close(r.id, r.source)).toBe(true);
    expect((await current(r.id)).intent.revision).toBe(7);
    expect(await fs.readFile(path.join(evidence(r.id), 'intent.json'))).toEqual(original);
    expect(await exists(r.directory)).toBe(false);
  });
  it('keeps bounded conflict details when fresh cleanup fails', async () => {
    vi.spyOn(ConflictScratchCleanup.prototype, 'close').mockRejectedValue(new Error('Synthetic cleanup failure'));
    const apply = f.manager.integrate.bind(f.manager); let result: any;
    vi.spyOn(f.manager, 'integrate').mockImplementation(async (...args) => {
      const value = await apply(...args); if (args[2] === 'apply') result = value; return value;
    });
    const r = await f.conflict();
    expect(result).toMatchObject({ applied: false, scratchReclaimed: false, conflicts: ['source.txt'], conflictsTruncated: false });
    expect(await exists(r.directory)).toBe(true); expect(await exists(f.artifactFile)).toBe(true);
  });
  it('does not renew retry receipts for permanently retained H2 archives', async () => {
    const r = await f.conflict('content', true);
    expect(await f.cleanup().close(r.id, r.source)).toBe(true);
    expect((await read(path.join(f.storage, 'scratch', r.id + '.json'))).archiveState).toBe('retained');
    const retries = vi.spyOn(f.manager, 'recordMaintenanceRetry');
    for (let attempt = 0; attempt < 3; attempt++) await f.manager.maintainIntegrationScratch(() => true);
    expect(retries).not.toHaveBeenCalled(); expect(await exists(evidence(r.id))).toBe(true);
  });
  it('honors a retention change during an already-started GC transaction', async () => {
    const r = await f.conflict(); await write(f.artifactFile, { ...await read(f.artifactFile), disposition: 'applied' });
    const unlink = fs.unlink.bind(fs); let deletions = 0;
    const spy = vi.spyOn(fs, 'unlink').mockImplementation(async file => {
      await unlink(file);
      if (!String(file).startsWith(evidence(r.id) + path.sep)) return;
      deletions++;
      await write(path.join(f.storage, 'scratch', r.id + '.json'), {
        ...await read(path.join(f.storage, 'scratch', r.id + '.json')), archiveState: 'retained' });
    });
    try { await expect(f.cleanup().gc(r.id, r.source)).rejects.toThrow('scratch-evidence-conflict'); }
    finally { spy.mockRestore(); }
    expect(deletions).toBe(1); expect(await exists(evidence(r.id))).toBe(true);
    expect(await f.cleanup().gc(r.id, r.source)).toBe(false);
  });
  it('reports an outstanding scratch page even when workspace inventory is exhausted', async () => {
    const r = await f.conflict('content', true);
    expect(await f.manager.maintainIntegrationScratch(() => true, 0)).toMatchObject({ removed: 0, hasMore: true });
    expect(await exists(r.directory)).toBe(true);
    expect(await f.manager.maintainIntegrationScratch(() => true)).toMatchObject({ removed: 1, hasMore: false });
  });
  async function partial(ready = false) {
    await f.collect();
    if (ready) {
      // An authentic normal completion: exact shutdown recorded, then normal ready transition.
      const worker = await read(f.workerFile); delete worker.nativeDeleteRequested; delete worker.nativeDeletion;
      await write(f.workerFile, worker);
      await f.lanes.markShutdownConfirmed(f.lane.id, 0, true); await f.lanes.markReady(f.lane.id);
    }
    const a = await read(f.artifactFile), w = await read(f.workspaceFile);
    w.checkoutState = 'reclaiming'; w.reclamation = { taskId: a.taskId, output: a.output, tree: a.tree };
    await write(f.workspaceFile, w);
    const gitdir = (await fs.readFile(path.join(w.directory, '.git'), 'utf8')).trim().slice(8);
    await fs.unlink(path.join(w.directory, '.git')); await fs.rm(gitdir, { recursive: true });
    await fs.unlink(path.join(w.directory, 'source.txt'));
    return { a, w };
  }
  it('B3 full manager reclamation bounds Git calls on 2840 tracked names and 482 missing paths', async () => {
    const bulk = path.join(f.workspace.directory, 'bulk'); await fs.mkdir(bulk);
    for (let i = 0; i < 2837; i++) await fs.writeFile(path.join(bulk, `file-${i}`), `synthetic ${i}\n`);
    const { a, w } = await partial();
    for (let i = 0; i < 481; i++) await fs.unlink(path.join(bulk, `file-${i}`));
    for (let i = 0; i < 4; i++) await fs.writeFile(path.join(w.directory, `extra-${i}`), 'disposable');
    const original = runtime.ownedSpawn; let gitCalls = 0;
    const spy = vi.spyOn(runtime, 'ownedSpawn').mockImplementation((...args: Parameters<typeof runtime.ownedSpawn>) => {
      if (args[0] === 'git' && ++gitCalls > 512) throw new Error('Synthetic Git subprocess budget exceeded');
      return original(...args);
    });
    const started = Date.now(); let removed = false;
    try {
      for (let slice = 0; slice < 3 && !removed; slice++) {
        removed = await f.manager.reclaim(a.taskId);
        if (!removed) expect((await read(f.workspaceFile)).cleanup.reason).toBe('partial-recovery-yield');
      }
    } finally { spy.mockRestore(); }
    expect(removed).toBe(true); expect(gitCalls).toBeLessThan(512); expect(Date.now() - started).toBeLessThan(30_000);
    expect(await exists(w.directory)).toBe(false);
    expect((await read(f.workspaceFile)).checkoutState).toBe('reclaimed');
  });
  it('B3 yields after partial progress, releases repository ownership, and resumes', async () => {
    const { a, w } = await partial();
    const budget = PARTIAL_RECLAIM_LIMITS.removalMilliseconds;
    const unlink = fs.unlink.bind(fs); let progressed = false;
    const spy = vi.spyOn(fs, 'unlink').mockImplementation(async file => {
      await unlink(file);
      if (String(file).startsWith(w.directory + path.sep)) { progressed = true; PARTIAL_RECLAIM_LIMITS.removalMilliseconds = 0; }
    });
    try { expect(await f.manager.reclaim(a.taskId)).toBe(false); }
    finally { spy.mockRestore(); PARTIAL_RECLAIM_LIMITS.removalMilliseconds = budget; }
    expect(progressed).toBe(true); expect(await exists(w.directory)).toBe(true);
    expect((await read(f.workspaceFile)).cleanup).toMatchObject({ reason: 'partial-recovery-yield', retryable: true });
    expect(await f.owner.withRepository(w.source.commonDirectory, async () => 'released')).toBe('released');
    const restarted = new DelegatedWorkspaceManager(f.storage, true); restarted.setOwnership(f.owner, async () => undefined);
    expect(await restarted.reclaim(a.taskId)).toBe(true); expect(await exists(w.directory)).toBe(false);
  });
  it.each(['ref', 'artifact', 'root'])('B3 refuses changed %s authority before the next unlink', async variant => {
    const { a, w } = await partial(); const unlink = fs.unlink.bind(fs); let changed = false, deletions = 0;
    const replacement = await gitText(w.source.root, ['commit-tree', a.tree, '-m', 'Synthetic changed authority']);
    expect(replacement).not.toBe(a.output);
    const spy = vi.spyOn(fs, 'unlink').mockImplementation(async file => {
      await unlink(file);
      if (!String(file).startsWith(w.directory + path.sep)) return;
      deletions++;
      if (changed) return; changed = true;
      if (variant === 'ref') await runGit(w.source.root, ['update-ref', w.taskRef, replacement]);
      if (variant === 'artifact') await write(f.artifactFile, { ...a, syntheticChanged: true });
      if (variant === 'root') { await fs.rename(w.directory, w.directory + '-saved'); await fs.mkdir(w.directory); }
    });
    try { expect(await f.manager.reclaim(a.taskId)).toBe(false); } finally { spy.mockRestore(); }
    expect(changed).toBe(true); expect(deletions).toBe(1);
    if (variant === 'ref') expect(await gitText(w.source.root, ['rev-parse', w.taskRef])).toBe(replacement);
    expect((await read(f.workspaceFile)).checkoutState).toBe('reclaiming');
    expect(await exists(w.directory)).toBe(true);
  });
  it('B4 resumes partial reclamation after the normal ready transition', async () => {
    const { a, w } = await partial(true);
    expect((await f.lanes.getLane(f.lane.id))?.state).toBe('ready');
    const removed = await f.manager.reclaim(a.taskId);
    expect(removed, JSON.stringify((await read(f.workspaceFile)).cleanup)).toBe(true); expect(await exists(w.directory)).toBe(false);
  });
  function foregroundManager() {
    return new DelegationManager(new DirectoryGuard([f.directory]), (_guard, _config, cwd) => ({
      execute: async () => ({ success: true, output: 'Synthetic foreground completion' }),
      abort: async () => true, destroy: async () => undefined, waitForExit: async () => undefined,
      waitForManagedProcessGroupExit: async () => undefined, resetContext: () => undefined,
      getCurrentWorkingDirectory: () => cwd!, setWorkingDirectory: () => undefined,
    } as IExecutor), new BackendRegistry(async () => 'synthetic 1.0'), undefined, undefined, undefined, f.lanes, f.manager);
  }
  async function foreground(coordinator: DelegationManager) {
    const scope = coordinator.begin({
      thread: { id: f.lane.threadId, name: 'synthetic', workingDirectory: f.root,
        delegationWorkspaceGeneration: 3, sessionId: null, createdAt: 0, lastActiveAt: 0 },
      cwd: f.root, messageId: randomUUID(), backend: 'codex', config: { type: 'auto' },
      onToolUse: vi.fn(), onToolResult: vi.fn(), onNotice: vi.fn(), onApproval: vi.fn(), onApprovalResolved: vi.fn(),
    });
    try {
      await scope.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Synthetic foreground work' }, randomUUID());
      const [result] = await scope.collectPendingResults();
      if (result.state !== 'succeeded') {
        expect((await read(f.workspaceFile)).blocked).toBe(true);
        expect((await f.lanes.getLane(f.lane.id))?.state).toBe('dirty');
      }
      expect(result.state, result.error).toBe('succeeded');
    } finally { await scope.close(); }
  }
  it.each(['crash', 'yield'])('F1 foreground bypasses a ready partial %s and reuses it after background completion', async variant => {
    const { a, w } = await partial(true);
    if (variant === 'yield') await write(f.workspaceFile, { ...w,
      cleanup: { reason: 'partial-recovery-yield', retryable: true, attempts: 1, updatedAt: 1 } });
    const before = await fs.readFile(f.workspaceFile), worker = await fs.readFile(f.workerFile);
    const artifact = await fs.readFile(f.artifactFile);
    const coordinator = foregroundManager();
    const acquire = vi.spyOn(f.lanes, 'acquire');
    try {
      // Exercise the real foreground acquire/prepare/finalize path before checking the filter.
      await foreground(coordinator);
      expect((await acquire.mock.results[0].value).lane.id).not.toBe(f.lane.id);
      expect((await acquire.mock.results[0].value).reused).toBe(false);
      expect((await f.manager.unavailableLanes()).has(f.lane.id)).toBe(true);
      expect(await fs.readFile(f.workspaceFile)).toEqual(before);
      expect(await fs.readFile(f.workerFile)).toEqual(worker);
      expect(await fs.readFile(f.artifactFile)).toEqual(artifact);
      const pages = await coordinator.reconcileWorkspacePage();
      expect(pages.removed).toBeGreaterThanOrEqual(1);
      expect(await exists(w.directory)).toBe(false);
      expect((await f.manager.unavailableLanes()).has(f.lane.id)).toBe(false);
      expect((await read(f.workspaceFile)).checkoutState).toBe('reclaimed');
      const other = (await acquire.mock.results[0].value).lane.id;
      const reused = await f.lanes.acquire(f.lane, { pooled: true, excluded: new Set([other]) });
      expect(reused.reused).toBe(true); expect(reused.lane.id).toBe(f.lane.id);
      const prepared = await f.manager.prepare(reused.lane, w.source, await f.manager.baseline(w.source), randomUUID());
      expect(prepared.directory).toBe(w.directory); expect(prepared.checkoutState).toBe('present');
      expect(await fs.readFile(f.artifactFile)).toEqual(artifact);
      expect((await f.manager.describe(a.taskId))?.successful).toBe(true);
    } finally { await coordinator.destroy(); }
  });
  it.each(['crash', 'yield'])('F1 defensive prepare leaves a partial %s unchanged', async variant => {
    const { w } = await partial(true);
    if (variant === 'yield') await write(f.workspaceFile, { ...w,
      cleanup: { reason: 'partial-recovery-yield', retryable: true, attempts: 1, updatedAt: 1 } });
    const before = await fs.readFile(f.workspaceFile), worker = await fs.readFile(f.workerFile);
    await expect(f.manager.prepare((await f.lanes.getLane(f.lane.id))!, w.source,
      await f.manager.baseline(w.source), randomUUID())).rejects.toThrow('Worker workspace reclamation is still in progress');
    expect(await fs.readFile(f.workspaceFile)).toEqual(before); expect(await fs.readFile(f.workerFile)).toEqual(worker);
  });
  it('F1 serializes availability observation and acquisition against cooperative maintenance', async () => {
    const { w } = await partial(true);
    await fs.rm(w.directory, { recursive: true });
    const coordinator = foregroundManager();
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const observed = new Promise<void>(resolve => { entered = resolve; });
    const unavailable = f.manager.unavailableLanes.bind(f.manager);
    vi.spyOn(f.manager, 'unavailableLanes').mockImplementationOnce(async () => {
      const excluded = await unavailable(); expect(excluded.has(f.lane.id)).toBe(false);
      entered(); await gate; return excluded;
    });
    const acquire = vi.spyOn(f.lanes, 'acquire'), reclaim = vi.spyOn(f.manager, 'reclaim');
    const admission = (coordinator as any).withAdmission.bind(coordinator);
    let queued!: () => void; const queuedMaintenance = new Promise<void>(resolve => { queued = resolve; });
    const running = foreground(coordinator);
    let maintenance: ReturnType<DelegationManager['reconcileWorkspacePage']> | undefined;
    try {
      await observed;
      vi.spyOn(coordinator as any, 'withAdmission').mockImplementation((operation: any) => { queued(); return admission(operation); });
      maintenance = coordinator.reconcileWorkspacePage();
      await queuedMaintenance;
      expect((coordinator as any).maintenanceLanes.size).toBe(0);
      release();
      await running; await maintenance;
      const acquired = await acquire.mock.results[0].value;
      expect(acquired.reused).toBe(true); expect(acquired.lane.id).toBe(f.lane.id);
      expect(reclaim.mock.calls.some(([taskId]) => taskId === w.taskId)).toBe(false);
      expect((coordinator as any).maintenanceLanes.size).toBe(0);
    } finally { release(); await Promise.allSettled([running, maintenance]); await coordinator.destroy(); }
  });
  it('F1 keeps five bounded background yields eligible and lets foreground work proceed between slices', async () => {
    for (let i = 0; i < 8; i++) await fs.writeFile(path.join(f.workspace.directory, `slice-${i}`), 'synthetic slice');
    const { a, w } = await partial(true), worker = await fs.readFile(f.workerFile);
    const coordinator = foregroundManager();
    const budget = PARTIAL_RECLAIM_LIMITS.removalMilliseconds;
    const unlink = fs.unlink.bind(fs); let deletions = 0, clock = Date.now();
    const now = vi.spyOn(Date, 'now').mockImplementation(() => clock);
    const remove = vi.spyOn(fs, 'unlink').mockImplementation(async file => {
      await unlink(file);
      if (String(file).startsWith(w.directory + path.sep)) { deletions++; PARTIAL_RECLAIM_LIMITS.removalMilliseconds = 0; }
    });
    try {
      for (let slice = 0; slice < 5; slice++) {
        PARTIAL_RECLAIM_LIMITS.removalMilliseconds = budget;
        const previous = deletions;
        const result = await coordinator.reconcileWorkspacePage();
        expect(result.hasMore).toBe(true); expect(result.failed).toBe(0);
        expect(deletions).toBe(previous + 1);
        expect((await read(f.workspaceFile)).cleanup).toMatchObject({ reason: 'partial-recovery-yield', attempts: 0, retryable: true });
        expect(await fs.readFile(f.workerFile)).toEqual(worker);
        expect((coordinator as any).maintenanceLanes.size).toBe(0);
        expect(await f.manager.maintenanceRetryDue(a.taskId)).toBe(false);
        await foreground(coordinator);
        clock += 11_000;
        expect(await f.manager.maintenanceRetryDue(a.taskId)).toBe(true);
      }
      remove.mockRestore(); PARTIAL_RECLAIM_LIMITS.removalMilliseconds = budget;
      expect(await f.manager.retryReclamation({ limit: 1 })).toMatchObject({ attempted: 1, reclaimed: 1 });
      expect(await exists(w.directory)).toBe(false);
      expect(await f.manager.maintenanceRetryDue(a.taskId)).toBe(true);
    } finally {
      remove.mockRestore(); now.mockRestore(); PARTIAL_RECLAIM_LIMITS.removalMilliseconds = budget;
      await coordinator.destroy();
    }
  });
  it.each(['complete', 'stopping', 'error', 'nonempty'])('B5 releases admission and reservations after %s while waiting for its repository', async outcome => {
    await f.collect();
    await write(f.artifactFile, { ...await read(f.artifactFile), successful: false,
      closeout: { ...(await read(f.artifactFile)).closeout, recoverable: false } });
    await write(f.workspaceFile, { ...await read(f.workspaceFile), blocked: true,
      failedCollection: { taskId: f.workspace.taskId, state: 'failed' },
      cleanup: { reason: 'capture-failed', attempts: 1, retryable: false, updatedAt: 1 } });
    await f.manager.discardFailedWorker(f.lane.id, f.workspace.taskId);
    await fs.mkdir(path.join(f.storage, 'exports', f.workspace.taskId), { recursive: true });
    const coordinator = new DelegationManager(new DirectoryGuard([f.directory]), () => { throw new Error('No native executor'); });
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; }), start = new Promise<void>(resolve => { entered = resolve; });
    const locked = f.owner.withRepository(f.workspace.source.commonDirectory, async () => { entered(); await gate; });
    await start;
    let reached!: () => void;
    const waiting = new Promise<void>(resolve => { reached = resolve; });
    const original = coordinator.workspaceManager.reconcileEmptyFailedExport.bind(coordinator.workspaceManager);
    vi.spyOn(coordinator.workspaceManager, 'reconcileEmptyFailedExport').mockImplementation(async (...args) => { reached(); return original(...args); });
    const maintenance = coordinator.reconcileWorkspacePage();
    try {
      await waiting;
      expect((coordinator as any).maintenanceLanes.has(f.lane.id)).toBe(true);
      const admitted = await Promise.race([(coordinator as any).withAdmission(async () => true),
        new Promise<boolean>(resolve => setTimeout(() => resolve(false), 200))]);
      expect(admitted).toBe(true);
      if (outcome === 'stopping') (coordinator as any).stopping = true;
      if (outcome === 'error') await write(f.workspaceFile, { ...await read(f.workspaceFile), syntheticChanged: true });
      if (outcome === 'nonempty') await fs.writeFile(path.join(f.storage, 'exports', f.workspace.taskId, 'new-output'), 'preserve');
    } finally { release(); await locked; await maintenance; await coordinator.destroy(); }
    expect((coordinator as any).maintenanceLanes.size).toBe(0);
    expect(await exists(path.join(f.storage, 'exports', f.workspace.taskId))).toBe(outcome !== 'complete');
  });
});
