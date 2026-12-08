import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs/promises';
import path from 'path';
import { randomUUID } from 'crypto';
import { cleanupFixture, read, write, exists } from './cleanupFixture';
import { DelegationManager, type DelegationParent } from '../../src/delegation/DelegationManager';
import { BackendRegistry } from '../../src/delegation/BackendRegistry';
import { DirectoryGuard } from '../../src/security/DirectoryGuard';
import { runGit, gitText } from '../../src/delegation/GitCheckpoint';
import type { IExecutor } from '../../src/executor/IExecutor';
import { MessageHandler } from '../../src/client/MessageHandler';

describe.skipIf(process.platform !== 'linux')('cleanup continuity through the production worker topology', { timeout: 180_000 }, () => {
  let f: Awaited<ReturnType<typeof cleanupFixture>>;
  let coordinator: DelegationManager | undefined;
  beforeEach(async () => { f = await cleanupFixture(); });
  afterEach(async () => { await coordinator?.destroy(); await f.close(); }, 60_000);
  it('passes held pages across three repositories and runs fresh, reused and restarted tasks after reclamation', async () => {
    const repos = [f.root];
    for (let i = 1; i < 3; i++) {
      const root = path.join(f.directory, `repository-${i}`); await fs.mkdir(root);
      await runGit(root, ['init', '-b', 'main']); await runGit(root, ['config', 'user.name', 'Test User']);
      await runGit(root, ['config', 'user.email', 'test@example.com']);
      await fs.writeFile(path.join(root, 'source.txt'), 'source sentinel\n');
      await runGit(root, ['add', '.']); await runGit(root, ['commit', '-m', 'Synthetic repository']); repos.push(root);
    }
    const seeded: { laneId: string; taskId: string; directory: string; workerFile: string }[] = [];
    for (let i = 0; i < 27; i++) {
      const root = repos[i % 3], source = (await f.manager.discover(root))!;
      const { lane } = await f.lanes.acquire({ threadId: `historical-${i}`, backend: 'codex', workingDirectory: root, workspaceGeneration: 3 });
      const workspace = await f.manager.prepare(lane, source, await f.manager.baseline(source), randomUUID());
      await f.manager.confirmWorkerExit(workspace, 0); await f.manager.collect(workspace, true, { exitConfirmed: true, exports: [] });
      const workerFile = path.join(f.cliRoot, 'delegation-workers', lane.id + '.json');
      await write(workerFile, { ...await read(workerFile), state: 'dirty', shutdownConfirmedGeneration: 0,
        nativeDeleteRequested: true, nativeDeletion: { state: 'waiting-exit', reason: 'Synthetic missing group proof' } });
      seeded.push({ laneId: lane.id, taskId: workspace.taskId, directory: workspace.directory, workerFile });
    }
    seeded.sort((a, b) => a.laneId.localeCompare(b.laneId));
    for (const item of seeded.slice(-3)) await write(item.workerFile, { ...await read(item.workerFile), nativeGroupExitGeneration: 0,
      nativeDeletion: { state: 'deleted', reason: 'Synthetic exact deletion' } });
    const nativeSentinel = path.join(f.directory, 'native-sentinel'); await fs.writeFile(nativeSentinel, 'untouched history');
    const sourceProof = await Promise.all(repos.map(async root => [await gitText(root, ['rev-parse', 'HEAD']), await fs.readFile(path.join(root, '.git', 'index'))]));
    await f.owner.release();
    let executions = 0; const workerDirectories: string[] = [];
    const create = () => new DelegationManager(new DirectoryGuard([f.directory]), (_guard, _config, cwd) => {
      workerDirectories.push(cwd!);
      return { execute: async () => { executions++; await fs.writeFile(path.join(cwd!, 'delivered.txt'), `synthetic task ${executions}\n`); return { success: true, output: 'Synthetic completed task' }; },
        abort: async () => true, destroy: async () => undefined, waitForExit: async () => undefined,
        waitForManagedProcessGroupExit: async () => undefined, resetContext: () => undefined,
        getCurrentWorkingDirectory: () => cwd!, setWorkingDirectory: () => undefined } as unknown as IExecutor;
    }, new BackendRegistry(async () => 'synthetic 1.0'));
    coordinator = create();
    const handler = Object.assign(Object.create(MessageHandler.prototype), { delegation: coordinator });
    await handler.reconcilePendingDelegatedWorkers();
    let removed = 0;
    for (let page = 0; page < 8; page++) { const result = await coordinator.reconcileWorkspacePage(); removed += result.removed; if (!result.hasMore) break; }
    expect(removed).toBe(3);
    for (const item of seeded.slice(0, -3)) expect(await exists(item.directory)).toBe(true);
    for (const item of seeded.slice(-3)) { expect(await exists(item.directory)).toBe(false); expect((await read(item.workerFile)).nativeDeleteRequested).toBe(true); }
    const run = async (repo: number, turn: number) => {
      const parent: DelegationParent = { thread: { id: `foreground-${repo}`, name: 'default', workingDirectory: repos[repo], sessionId: null, createdAt: 0, lastActiveAt: 0 },
        cwd: repos[repo], messageId: `turn-${turn}`, backend: 'codex', config: { type: 'auto' }, onToolUse: vi.fn(), onToolResult: vi.fn(),
        onNotice: vi.fn(), onApproval: vi.fn(), onApprovalResolved: vi.fn() };
      const scope = coordinator!.begin(parent);
      try {
        await scope.invoke('remote_cli_delegate', { backend: 'codex', objective: 'Write a synthetic deliverable' }, `launch-${turn}`);
        const [result] = await scope.collectPendingResults(); expect(result.state).toBe('succeeded');
        const inspected: any = await scope.invoke('remote_cli_integrate', { taskId: result.taskId, action: 'inspect' }, `inspect-${turn}`);
        await scope.invoke('remote_cli_integrate', { taskId: result.taskId, action: 'retain', expectedRevision: inspected.revision }, `retain-${turn}`);
        expect(await scope.checkArtifactCloseout()).toEqual([]);
        expect(await exists(workerDirectories.at(-1)!)).toBe(false);
      } finally { await scope.close(); }
    };
    for (let repo = 0; repo < 3; repo++) { await run(repo, 1); await run(repo, 2); expect(workerDirectories.at(-1)).toBe(workerDirectories.at(-2)); }
    await coordinator.destroy(); coordinator = create();
    for (let repo = 0; repo < 3; repo++) await run(repo, 3);
    expect(executions).toBe(9);
    expect(await fs.readFile(nativeSentinel, 'utf8')).toBe('untouched history');
    for (let i = 0; i < 3; i++) {
      expect(await gitText(repos[i], ['rev-parse', 'HEAD'])).toBe(sourceProof[i][0]);
      expect(await fs.readFile(path.join(repos[i], '.git', 'index'))).toEqual(sourceProof[i][1]);
      expect(await exists(path.join(repos[i], 'delivered.txt'))).toBe(false);
    }
  });
});
