import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { vi } from 'vitest';
import { randomUUID } from 'crypto';
import { gitFixture } from './gitFixture';
import { DelegatedWorkspaceManager, type Artifact, type IntegrationScratchReceipt } from '../../src/delegation/DelegatedWorkspaceManager';
import { DelegatedWorkerSessionStore } from '../../src/delegation/DelegatedWorkerSessionStore';
import { DelegationOwnership } from '../../src/delegation/DelegationOwnership';
import { ConflictScratchCleanup } from '../../src/delegation/ConflictScratchCleanup';
import { SCRATCH_LIMITS } from '../../src/delegation/ConflictScratchInspection';
import { gitText, runGit } from '../../src/delegation/GitCheckpoint';

export const read = async <T = any>(file: string): Promise<T> => JSON.parse(await fs.readFile(file, 'utf8'));
export const write = async (file: string, value: unknown) => fs.writeFile(file, JSON.stringify(value));
export const exists = (file: string) => fs.lstat(file).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; });

export async function cleanupFixture(withTemplate = false) {
  const bootstrapHome = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cleanup-bootstrap-')));
  const homedir = vi.spyOn(os, 'homedir').mockReturnValue(bootstrapHome);
  vi.stubEnv('HOME', bootstrapHome); vi.stubEnv('USERPROFILE', bootstrapHome);
  let fixture: Awaited<ReturnType<typeof gitFixture>>;
  try { fixture = await gitFixture(); } finally { await fs.rm(bootstrapHome, { recursive: true, force: true }); }
  homedir.mockReturnValue(fixture.directory);
  vi.stubEnv('HOME', fixture.directory); vi.stubEnv('USERPROFILE', fixture.directory);
  const gitconfig = path.join(fixture.directory, 'gitconfig'); await fs.writeFile(gitconfig, '');
  vi.stubEnv('GIT_CONFIG_GLOBAL', gitconfig); vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  const root = path.join(fixture.directory, '.remote-cli'), storage = path.join(root, 'delegation-workspaces');
  const lanes = new DelegatedWorkerSessionStore(path.join(root, 'delegation-workers'));
  const { lane } = await lanes.acquire({ threadId: 'synthetic-parent', backend: 'codex', workingDirectory: fixture.root, workspaceGeneration: 3 });
  const manager = new DelegatedWorkspaceManager(storage, true);
  const owner = new DelegationOwnership(path.join(root, 'fixture-owner')); await owner.acquire();
  manager.setOwnership(owner, async () => undefined);
  const source = (await manager.discover(fixture.root))!;
  if (withTemplate) {
    await fs.writeFile(path.join(fixture.root, '.env.example'), 'SYNTHETIC=example\n');
    await runGit(fixture.root, ['add', '--force', '.env.example']);
    await runGit(fixture.root, ['commit', '-m', 'Track synthetic environment example']);
  }
  const workspace = await manager.prepare(lane, source, await manager.baseline(source), randomUUID());
  const artifactFile = path.join(storage, 'artifacts', workspace.taskId + '.json');
  const workspaceFile = path.join(storage, 'lanes', lane.id + '.json');
  const workerFile = path.join(root, 'delegation-workers', lane.id + '.json');
  const integrationOwner = { threadId: lane.threadId, cwd: fixture.root, workspaceGeneration: 3 };
  const collect = async () => {
    await manager.confirmWorkerExit(workspace, lane.contextGeneration ?? 0);
    await manager.collect(workspace, true, { exitConfirmed: true, exports: [] });
    const artifact = await read<Artifact>(artifactFile); artifact.disposition = 'applied';
    await write(artifactFile, artifact);
    const current = await read(workspaceFile); delete current.pendingTaskId; await write(workspaceFile, current);
    await write(workerFile, { ...await read(workerFile), state: 'dirty', shutdownConfirmedGeneration: lane.contextGeneration ?? 0,
      nativeGroupExitGeneration: lane.contextGeneration ?? 0, nativeDeleteRequested: true,
      nativeDeletion: { state: 'deleted', reason: 'Synthetic completed deletion' } });
    return artifact;
  };
  const conflict = async (kind = 'content', legacy = false): Promise<IntegrationScratchReceipt> => {
    if (kind === 'rename') await fs.rename(path.join(workspace.directory, 'source.txt'), path.join(workspace.directory, 'worker-name'));
    else if (kind === 'delete') await fs.unlink(path.join(workspace.directory, 'source.txt'));
    else await fs.writeFile(path.join(workspace.directory, 'source.txt'), kind === 'binary' ? Buffer.from([0, 4, 5]) : 'worker edit\n');
    await manager.confirmWorkerExit(workspace, lane.contextGeneration ?? 0);
    await manager.collect(workspace, true, { exitConfirmed: true });
    if (kind === 'rename') await fs.rename(path.join(fixture.root, 'source.txt'), path.join(fixture.root, 'coordinator-name'));
    else await fs.writeFile(path.join(fixture.root, 'source.txt'), kind === 'binary' ? Buffer.from([0, 7, 8]) : 'coordinator edit\n');
    // Legacy fixtures use the unchanged unsupported-disposal path, not injected cleanup behavior.
    const integration = legacy ? new DelegatedWorkspaceManager(storage, false) : manager;
    integration.setOwnership(owner, async () => undefined);
    const inspected: any = await integration.integrate(integrationOwner, workspace.taskId, 'inspect', undefined);
    const result: any = await integration.integrate(integrationOwner, workspace.taskId, 'apply', inspected.revision);
    if (result.applied !== false) throw new Error('Expected real merge conflict');
    const record = (await manager.enumerateIntegrationScratch()).items.at(-1)!;
    return record;
  };
  const cleanup = (limits = SCRATCH_LIMITS, hooks: { active?: () => Promise<void>; write?: (r: IntegrationScratchReceipt) => Promise<void> } = {}) =>
    new ConflictScratchCleanup(storage, {
      readRecord: id => read(path.join(storage, 'scratch', id + '.json')),
      writeRecord: async r => { await hooks.write?.(r); await write(path.join(storage, 'scratch', r.id + '.json'), r); },
      artifact: async () => read<Artifact>(artifactFile),
      registration: async r => {
        const blocks = (await gitText(fixture.root, ['-c', 'core.quotePath=false', 'worktree', 'list', '--porcelain'])).split('\n\n');
        const block = blocks.find(block => block.split('\n').includes('worktree ' + r.directory));
        if (!block) return undefined;
        return { head: block.split('\n').find(line => line.startsWith('HEAD '))?.slice(5), locked: block.includes('\nlocked') };
      },
      checkActive: hooks.active ?? (async () => undefined),
    }, limits);
  return { ...fixture, cliRoot: root, storage, lanes, lane, manager, owner, workspace, artifactFile, workspaceFile, workerFile,
    integrationOwner, collect, conflict, cleanup, close: async () => { await owner.release(); vi.restoreAllMocks(); vi.unstubAllEnvs(); await fs.rm(fixture.directory, { recursive: true, force: true }); } };
}
