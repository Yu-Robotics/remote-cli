import { MessageHandler } from '../../src/client/MessageHandler';
import { BackendRegistry } from '../../src/delegation/BackendRegistry';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { randomUUID } from 'crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DelegationManager } from '../../src/delegation/DelegationManager';
import { DelegatedWorkspaceManager } from '../../src/delegation/DelegatedWorkspaceManager';
import { DirectoryGuard } from '../../src/security/DirectoryGuard';
import { WorkspaceArtifactSummary } from '../../src/delegation/DelegatedWorkspaceManager';

vi.mock('../../src/delegation/OwnershipRuntime', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/delegation/OwnershipRuntime')>();
  const { syntheticOwnershipRuntime } = await import('./syntheticOwnershipRuntime');
  return syntheticOwnershipRuntime(actual);
});

describe('global workspace maintenance inventory and lifecycle', () => {
  let home: string, root: string, manager: DelegationManager;
  const factory = vi.fn(() => { throw new Error('Maintenance must not instantiate a native host'); });
  beforeEach(async () => {
    home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-maintenance-')));
    vi.spyOn(os, 'homedir').mockReturnValue(home); vi.stubEnv('HOME', home); vi.stubEnv('USERPROFILE', home);
    root = path.join(home, '.remote-cli', 'delegation-workspaces');
    manager = new DelegationManager(new DirectoryGuard([home]), factory);
  });
  afterEach(async () => { await manager.destroy(); vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.useRealTimers(); factory.mockClear(); await fs.rm(home, { recursive: true, force: true }); });
  const record = (index: number) => ({ laneId: randomUUID(), taskId: randomUUID(), threadId: `thread-${index % 3}`,
    workspaceGeneration: index % 4, source: { root: path.join(home, `source-${index % 2}`), cwd: path.join(home, `source-${index % 2}`), commonDirectory: path.join(home, 'git'), relativeCwd: '' },
    input: { commit: 'a'.repeat(40), tree: 'b'.repeat(40) }, disposalPolicy: 1, checkoutState: 'present',
    failedCollection: { state: 'failed', taskId: '' }, cleanup: { reason: 'export-unavailable-or-oversized', attempts: 1, retryable: false, updatedAt: 1 } });
  async function seed(count: number) {
    await fs.mkdir(path.join(root, 'lanes'), { recursive: true }); await fs.mkdir(path.join(root, 'artifacts'));
    const records = Array.from({ length: count }, (_, i) => record(i));
    for (const value of records) {
      value.failedCollection.taskId = value.taskId;
      await fs.writeFile(path.join(root, 'lanes', `${value.laneId}.json`), JSON.stringify(value));
    }
    return records;
  }
  it('keeps the short cadence for scratch backlog after the workspace cursor ends', async () => {
    vi.spyOn(manager.workspaceManager, 'nextMaintenancePage').mockResolvedValue({ items: [], held: 0, hasMore: false });
    vi.spyOn(manager.workspaceManager, 'maintainIntegrationScratch').mockResolvedValue({ removed: 0, held: 0, hasMore: true });
    expect(await manager.reconcileWorkspacePage()).toEqual({ removed: 0, failed: 0, hasMore: true });
  });
  it('accepts DT_UNKNOWN entries only after lstat validation and refuses a symlink record', async context => {
    const records = await seed(1);
    const original = fs.opendir.bind(fs);
    vi.spyOn(fs, 'opendir').mockImplementation(async (...args) => {
      const handle = await original(...args); const read = handle.read.bind(handle);
      handle.read = (async () => {
        const entry = await read();
        return entry ? { name: entry.name, isFile: () => false, isSymbolicLink: () => false } : null;
      }) as typeof handle.read;
      return handle;
    });
    expect((await manager.workspaceManager.nextMaintenancePage()).items.map(value => value.taskId)).toEqual([records[0].taskId]);
    const foreign = path.join(home, 'foreign.json'); await fs.writeFile(foreign, JSON.stringify(records[0]));
    try { await fs.symlink(foreign, path.join(root, 'lanes', `${randomUUID()}.json`)); }
    catch (error) { if (['EPERM', 'EACCES', 'ENOTSUP'].includes((error as NodeJS.ErrnoException).code ?? '')) { context.skip(); return; } throw error; }
    expect((await manager.workspaceManager.nextMaintenancePage()).held).toBe(1);
    expect(await fs.readFile(foreign, 'utf8')).toContain(records[0].taskId);
  });

  it('resumes persisted cleanup through the real MessageHandler startup entry without a foreground turn', async () => {
    const { lane } = await manager.laneStore.acquire({ threadId: 'cleanup-parent', backend: 'codex', workingDirectory: home, workspaceGeneration: 0 });
    await manager.laneStore.markReady(lane.id);
    await manager.laneStore.markCleanupFailure(lane.id, 'Synthetic interrupted cleanup');
    await manager.nativeSessionDeletions.enqueue('deleted-parent', 0);
    await manager.destroy(); manager = new DelegationManager(new DirectoryGuard([home]), factory);
    const native = vi.spyOn(manager, 'reconcileNativeSessionDeletions');
    // Invoke the production entry against its actual manager; constructor transports are irrelevant here.
    const handler = Object.assign(Object.create(MessageHandler.prototype), { delegation: manager });
    await handler.reconcilePendingDelegatedWorkers();
    expect(await manager.laneStore.getLane(lane.id)).toBeDefined();
    expect((manager as any).maintenanceTimer).toBeDefined();
    await (manager as any).reconcileAuthorizedCleanup();
    expect(await manager.laneStore.getLane(lane.id)).toBeUndefined();
    expect(native).toHaveBeenCalledWith(10);
    expect(await manager.nativeSessionDeletions.requests()).toContainEqual(expect.objectContaining({ threadId: 'deleted-parent' }));
    expect(factory).not.toHaveBeenCalled();
  });

  it('does not hold unrelated non-Git worker admission behind a deletion lasting longer than setup timeout', async () => {
    await manager.destroy();
    const executor = { execute: vi.fn(async () => ({ success: true, output: 'synthetic' })), destroy: vi.fn(async () => {}),
      abort: vi.fn(async () => true), waitForExit: vi.fn(async () => {}), waitForManagedProcessGroupExit: vi.fn(async () => {}),
      resetContext: vi.fn(), getCurrentWorkingDirectory: () => home, setWorkingDirectory: vi.fn() };
    manager = new DelegationManager(new DirectoryGuard([home]), (() => executor) as any, new BackendRegistry(async () => 'synthetic'));
    const item = mockPage(); const acquire = vi.spyOn(manager.laneStore, 'acquire');
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; }), started = new Promise<void>(resolve => { entered = resolve; });
    vi.spyOn(manager.workspaceManager, 'discardFailedWorker').mockImplementation(async () => { entered(); await gate; });
    const maintenance = manager.reconcileWorkspacePage(); await started;
    // Keep the owned physical operation outstanding beyond the ordinary ten-second setup budget.
    await new Promise(resolve => setTimeout(resolve, 11_000));
    const scope = manager.begin({ thread: { id: 'independent', name: 'independent', workingDirectory: home, sessionId: null, createdAt: 0, lastActiveAt: 0 },
      cwd: home, backend: 'codex', config: { type: 'codex' }, messageId: 'synthetic', onToolUse: vi.fn(), onToolResult: vi.fn(),
      onNotice: vi.fn(), onApproval: vi.fn(), onApprovalResolved: vi.fn() });
    try {
      await scope.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Synthetic independent work' }, 'synthetic-launch');
      await vi.waitFor(() => expect(executor.execute).toHaveBeenCalled(), { timeout: 2000 });
      expect(acquire.mock.calls[0][1]?.excluded?.has(item.laneId)).toBe(true);
      expect((await scope.collectPendingResults())[0].state).toBe('succeeded');
    } finally { release(); await maintenance; await scope.close(); }
  }, 30_000);

  it('keeps a ready lane reserved only during physical reclaim and excludes it from acquisition', async () => {
    const item = mockPage(); Object.assign(item, { recoverable: true, exitConfirmed: true, disposition: 'retained' });
    vi.mocked(manager.laneStore.getLane).mockResolvedValue({ id: item.laneId, state: 'ready', threadId: item.threadId,
      workspaceGeneration: item.workspaceGeneration, workingDirectory: home } as any);
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; }), started = new Promise<void>(resolve => { entered = resolve; });
    vi.spyOn(manager.workspaceManager, 'reclaim').mockImplementation(async () => { entered(); await gate; return true; });
    const pending = manager.reconcileWorkspacePage(); await started;
    expect((manager as any).maintenanceLanes.has(item.laneId)).toBe(true);
    let admitted = false;
    await (manager as any).withAdmission(async () => { admitted = true; }); expect(admitted).toBe(true);
    release(); await pending;
    expect((manager as any).maintenanceLanes.has(item.laneId)).toBe(false);
  });

  it('clears only matching completed retry metadata and suppresses repeated unchanged hold logs', async () => {
    await seed(0); const task = randomUUID();
    await manager.workspaceManager.recordMaintenanceRetry(task);
    await manager.workspaceManager.clearMaintenanceRetry(task);
    expect(await manager.workspaceManager.maintenanceRetryDue(task)).toBe(true);
    const log = vi.spyOn(console, 'info').mockImplementation(() => {});
    (manager as any).logMaintenance('workspace-check-held', 0, 1);
    (manager as any).logMaintenance('workspace-check-held', 0, 1);
    expect(log).toHaveBeenCalledTimes(1);
    (manager as any).logMaintenance('workspace-check-held', 1, 1);
    expect(log).toHaveBeenCalledTimes(2);
  });

  it('continues past corrupt lanes across bounded pages without enumerating artifacts', async () => {
    const records = await seed(27);
    await fs.writeFile(path.join(root, 'lanes', `${randomUUID()}.json`), 'invalid');
    await fs.writeFile(path.join(root, 'artifacts', `${records[4].taskId}.json`), 'invalid');
    const seen: string[] = []; let held = 0, pages = 0;
    const opendir = vi.spyOn(fs, 'opendir');
    for (;;) {
      const page = await manager.workspaceManager.nextMaintenancePage(); pages++;
      expect(page.items.length + page.held).toBeLessThanOrEqual(10);
      seen.push(...page.items.map(item => item.taskId)); held += page.held;
      if (!page.hasMore) break;
    }
    expect(pages).toBe(3); expect(held).toBe(2);
    expect(new Set(seen)).toEqual(new Set(records.filter((_, i) => i !== 4).map(value => value.taskId)));
    expect(opendir.mock.calls.every(([directory]) => directory === path.join(root, 'lanes'))).toBe(true);
    expect(factory).not.toHaveBeenCalled();
  });
  it.each(process.platform === 'win32' ? ['metadata', 'unsafe-inode'] : ['metadata', 'unsafe-inode', 'rename'])(
    'treats a fresh installation as an empty inventory and refuses a changed root (%s)', async mode => {
    expect(await manager.workspaceManager.nextMaintenancePage()).toEqual({ items: [], held: 0, hasMore: false });
    await seed(11);
    const directory = path.join(root, 'lanes');
    const lstat = fs.lstat.bind(fs);
    const stat = await lstat(directory);
    if (mode === 'unsafe-inode') {
      stat.ino = 2 ** 54;
      expect(stat.ino + 1).toBe(stat.ino); // Reproduce the old mock's rounding failure on every host.
      vi.spyOn(fs, 'lstat').mockImplementation(async (...args) => args[0] === directory ? stat : lstat(...args));
    }
    await manager.workspaceManager.nextMaintenancePage();
    if (mode === 'rename') {
      await fs.rename(path.join(root, 'lanes'), path.join(root, 'old-lanes')); await fs.mkdir(path.join(root, 'lanes'));
    } else {
      // Windows cannot rename an open directory. Exercise the identity guard without weakening it.
      // Inode Numbers may exceed MAX_SAFE_INTEGER, where adding one need not change the value.
      const ino = stat.ino === 0 ? 1 : 0;
      expect(Number.isSafeInteger(ino)).toBe(true);
      expect(ino).not.toBe(stat.ino);
      vi.spyOn(fs, 'lstat').mockImplementation(async (...args) => args[0] === directory
        ? Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { ino }) : lstat(...args));
    }
    await expect(manager.workspaceManager.nextMaintenancePage()).rejects.toThrow('replaced');
  });
  it('persists capped backoff through restart without exhausting retries', async () => {
    await seed(0); const task = randomUUID(); let clock = Date.now(); vi.spyOn(Date, 'now').mockImplementation(() => clock);
    for (const delay of [60_000, 300_000, 900_000, 3_600_000, 3_600_000]) {
      const restored = new DelegatedWorkspaceManager(root);
      expect(await restored.maintenanceRetryDue(task)).toBe(true);
      await restored.recordMaintenanceRetry(task);
      clock += delay - 1; expect(await new DelegatedWorkspaceManager(root).maintenanceRetryDue(task)).toBe(false);
      clock++; expect(await restored.maintenanceRetryDue(task)).toBe(true);
    }
  });
  it('keeps continuation retries short across restart without erasing genuine failure backoff', async () => {
    await seed(0); const task = randomUUID(); let clock = Date.now(); vi.spyOn(Date, 'now').mockImplementation(() => clock);
    await manager.workspaceManager.recordMaintenanceRetry(task);
    clock += 60_000;
    for (let slice = 0; slice < 5; slice++) {
      const restored = new DelegatedWorkspaceManager(root);
      await restored.recordMaintenanceRetry(task, true);
      const retry = JSON.parse(await fs.readFile(path.join(root, 'reclamation-retries', `${task}.json`), 'utf8'));
      expect(retry.attempts).toBe(1);
      clock += 9_999; expect(await restored.maintenanceRetryDue(task)).toBe(false);
      clock++; expect(await new DelegatedWorkspaceManager(root).maintenanceRetryDue(task)).toBe(true);
    }
    await manager.workspaceManager.recordMaintenanceRetry(task);
    clock += 299_999; expect(await manager.workspaceManager.maintenanceRetryDue(task)).toBe(false);
    clock++; expect(await manager.workspaceManager.maintenanceRetryDue(task)).toBe(true);
  });
  const mockPage = () => {
    const item: WorkspaceArtifactSummary = { taskId: randomUUID(), laneId: randomUUID(), threadId: 'old-parent', cwd: home,
      workspaceGeneration: 3, failedCollection: true, recoverable: false, checkoutState: 'present', disposalPolicy: 1 };
    vi.spyOn(manager.workspaceManager, 'nextMaintenancePage').mockResolvedValue({ items: [item], hasMore: false, held: 0 });
    vi.spyOn(manager.laneStore, 'getLane').mockResolvedValue({ id: item.laneId, state: 'dirty', contextGeneration: 0, shutdownConfirmedGeneration: 0, nativeGroupExitGeneration: 0, threadId: item.threadId,
      workspaceGeneration: item.workspaceGeneration, workingDirectory: home } as any);
    vi.spyOn(manager.workspaceManager, 'maintenanceRetryDue').mockResolvedValue(true);
    vi.spyOn(manager.workspaceManager, 'recordMaintenanceRetry').mockResolvedValue();
    return item;
  };
  it('startup returns before deletion, never overlaps and joins an admitted operation on shutdown', async () => {
    mockPage(); let release!: () => void, entered!: () => void;
    const start = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const discard = vi.spyOn(manager.workspaceManager, 'discardFailedWorker').mockImplementation(async () => { entered(); await gate; });
    await manager.startWorkspaceMaintenance(); expect(discard).not.toHaveBeenCalled();
    const first = manager.reconcileWorkspacePage(); await start;
    const second = manager.reconcileWorkspacePage();
    let stopped = false; const shutdown = manager.destroy().then(() => { stopped = true; });
    await Promise.resolve(); expect(stopped).toBe(false); expect(discard).toHaveBeenCalledTimes(1);
    release(); await Promise.all([first, second, shutdown]); expect(stopped).toBe(true);
    expect(factory).not.toHaveBeenCalled();
  });
  it('continues backlog after ten seconds and uses a steady minute after completing the scan', async () => {
    mockPage();
    await manager.startWorkspaceMaintenance();
    vi.useFakeTimers();
    clearTimeout((manager as any).workspaceMaintenanceTimer);
    (manager as any).workspaceMaintenanceTimer = undefined;
    const page = vi.spyOn(manager, 'reconcileWorkspacePage')
      .mockResolvedValueOnce({ removed: 1, failed: 0, hasMore: true })
      .mockResolvedValue({ removed: 0, failed: 0, hasMore: false });
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    await manager.startWorkspaceMaintenance();
    await vi.advanceTimersByTimeAsync(9_999); expect(page).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1); expect(page).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10_000); expect(page).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(59_999); expect(page).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1); expect(page).toHaveBeenCalledTimes(3);
  });

  it('retries initialization after a foreign ownership hold without loading native hosts', async () => {
    vi.useFakeTimers();
    vi.spyOn(manager as any, 'ensureOwnership').mockRejectedValueOnce(new Error('Synthetic foreign owner')).mockResolvedValue(undefined);
    vi.spyOn(manager.laneStore, 'initialize').mockResolvedValue();
    const page = vi.spyOn(manager, 'reconcileWorkspacePage').mockRejectedValueOnce(new Error('Synthetic storage unavailable'))
      .mockResolvedValue({ removed: 0, failed: 0, hasMore: false });
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(manager.startWorkspaceMaintenance()).rejects.toThrow('Synthetic foreign owner');
    await vi.advanceTimersByTimeAsync(10_000); expect(page).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000); expect(page).toHaveBeenCalledTimes(2);
    expect(warning.mock.calls.flat().join(' ')).not.toContain('Synthetic');
    expect(factory).not.toHaveBeenCalled();
  });

  it.each(['owned', 'quarantined', 'preparing', 'recovery', 'native-deletion', 'pending'])(
    'preserves %s without invoking disposal', async condition => {
      const item = mockPage();
      if (condition === 'owned') (manager as any).liveTaskIds.add(item.taskId);
      if (condition === 'quarantined') vi.mocked(manager.laneStore.getLane).mockResolvedValue(undefined);
      if (condition === 'preparing') vi.mocked(manager.laneStore.getLane).mockResolvedValue({ state: 'preparing' } as any);
      if (condition === 'native-deletion') vi.mocked(manager.laneStore.getLane).mockResolvedValue({ state: 'dirty', nativeDeleteRequested: true } as any);
      if (condition === 'recovery') item.recovery = { beforeRef: 'before', targetRef: 'target' };
      if (condition === 'pending') { item.recoverable = true; item.disposition = 'pending'; }
      const discard = vi.spyOn(manager.workspaceManager, 'discardFailedWorker');
      await manager.reconcileWorkspacePage(); expect(discard).not.toHaveBeenCalled();
    });
  it('stops before the next operation after its soft budget and resumes the same page', async () => {
    const item = mockPage(), next = { ...item, taskId: randomUUID() };
    vi.mocked(manager.workspaceManager.nextMaintenancePage).mockResolvedValue({ items: [item, next], hasMore: false, held: 0 });
    let clock = Date.now(); vi.spyOn(Date, 'now').mockImplementation(() => clock);
    const discard = vi.spyOn(manager.workspaceManager, 'discardFailedWorker').mockImplementation(async () => { clock += 120_000; });
    expect(await manager.reconcileWorkspacePage()).toMatchObject({ removed: 1, hasMore: true });
    expect(await manager.reconcileWorkspacePage()).toMatchObject({ removed: 1, hasMore: false });
    expect(discard).toHaveBeenCalledTimes(2);
    expect(manager.workspaceManager.nextMaintenancePage).toHaveBeenCalledTimes(1);
  });
});
