import { randomUUID } from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DelegatedWorkspaceManager, type DelegatedWorkspace } from '../../src/delegation/DelegatedWorkspaceManager';
import { DelegatedWorkerSessionStore } from '../../src/delegation/DelegatedWorkerSessionStore';
import { ThreadContextReset } from '../../src/thread/ThreadContextReset';
import { gitText, runGit } from '../../src/delegation/GitCheckpoint';
import * as gitCommands from '../../src/delegation/GitCheckpoint';
import { gitFixture } from './gitFixture';
import { supportsFileSymlinks } from './symlinkFixture';

// A phase deadline reports failure without cancelling the underlying Git work.
// Retain admitted calls until teardown can safely release the fixture.
function fixturePhases() {
  const pending = new Set<Promise<unknown>>();
  let closing = false;
  return {
    async run<T>(name: string, action: () => Promise<T>, timeoutMs = 30_000): Promise<T> {
      if (closing) throw new Error('Fixture is draining; no new Git phases may start');
      const call = Promise.resolve().then(action);
      pending.add(call);
      void call.then(() => pending.delete(call), () => pending.delete(call));
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([call, new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error(`Git lifecycle phase exceeded ${timeoutMs / 1000} seconds: ${name}`)), timeoutMs);
        })]);
      } finally { clearTimeout(timer); }
    },
    async drain(): Promise<void> {
      closing = true;
      await Promise.allSettled([...pending]);
    },
  };
}

// Real-Git cases execute multiple bounded commands and need headroom on slower hosts.
describe('legacy verified worker checkout reclamation and recreation', { timeout: 30_000 }, () => {
  let fixture: Awaited<ReturnType<typeof gitFixture>>;
  let manager: DelegatedWorkspaceManager;
  let phases: ReturnType<typeof fixturePhases>;
  let lanes: DelegatedWorkerSessionStore;
  let lane: Awaited<ReturnType<DelegatedWorkerSessionStore['acquire']>>['lane'];
  let workspace: DelegatedWorkspace;
  const exists = async (file: string) => fs.lstat(file).then(() => true, error => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });
  const recordPath = () => path.join(fixture.directory, 'workspaces', 'lanes', `${lane.id}.json`);
  const artifactPath = () => path.join(fixture.directory, 'workspaces', 'artifacts', `${workspace.taskId}.json`);
  const record = async () => JSON.parse(await fs.readFile(recordPath(), 'utf8'));
  const edit = async (file: string, changes: object) => {
    await fs.writeFile(file, JSON.stringify({ ...JSON.parse(await fs.readFile(file, 'utf8')), ...changes }));
  };
  const complete = async (successful = true) => {
    // Old records must retain their byte-exact, successful-only policy.
    workspace.disposalPolicy = undefined;
    await edit(recordPath(), { disposalPolicy: undefined });
    return manager.collect(workspace, successful);
  };
  const recreate = async () => manager.prepare(lane, workspace.source, await manager.baseline(workspace.source), randomUUID());
  const inspect = () => manager.integrate({ threadId: lane.threadId, cwd: fixture.root, workspaceGeneration: 0 },
    workspace.taskId, 'inspect', undefined) as Promise<any>;
  const apply = async () => manager.integrate({ threadId: lane.threadId, cwd: fixture.root, workspaceGeneration: 0 },
    workspace.taskId, 'apply', (await inspect()).revision) as Promise<any>;
  const intent = async () => {
    const artifact = await manager.describe(workspace.taskId);
    await edit(recordPath(), { checkoutState: 'reclaiming', reclamation: {
      taskId: workspace.taskId, output: artifact!.outputCommit,
      tree: await gitText(fixture.root, ['rev-parse', `${artifact!.outputCommit}^{tree}`]),
    } });
  };

  beforeEach(async () => {
    phases = fixturePhases();
    fixture = await gitFixture();
    manager = new DelegatedWorkspaceManager(path.join(fixture.directory, 'workspaces'));
    lanes = new DelegatedWorkerSessionStore(path.join(fixture.directory, 'lanes'),
      new ThreadContextReset(path.join(fixture.directory, 'resets')));
    ({ lane } = await lanes.acquire({ threadId: 'fixture-owner', backend: 'agy',
      workingDirectory: fixture.root, workspaceGeneration: 0 }));
    const source = (await manager.discover(fixture.root))!;
    workspace = await manager.prepare(lane, source, await manager.baseline(source), randomUUID());
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  }, 30_000);
  afterEach(async () => {
    // Keep mocks and the fixture intact while timed-out calls finish.
    await phases.drain();
    vi.restoreAllMocks();
    await fs.rm(fixture.directory, { recursive: true, force: true });
  }, 60_000);

  it.each([['fulfilled', 30_000], ['rejected', 120_000]] as const)(
    'drains a timed-out %s phase before fixture removal with a %i ms deadline', async (outcome, timeoutMs) => {
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const lateFile = path.join(fixture.directory, 'late-phase.txt');
      let drained = false;
      let draining: Promise<void> | undefined;
      vi.useFakeTimers();
      try {
        const running = phases.run('synthetic delayed write', async () => {
          await gate;
          await fs.writeFile(lateFile, 'synthetic phase completion\n');
          if (outcome === 'rejected') throw new Error('Synthetic admitted work failure');
        }, timeoutMs === 30_000 ? undefined : timeoutMs);
        const timedOut = expect(running).rejects.toThrow(`Git lifecycle phase exceeded ${timeoutMs / 1000} seconds: synthetic delayed write`);
        await vi.advanceTimersByTimeAsync(timeoutMs);
        await timedOut;
        draining = phases.drain().then(() => { drained = true; });
        await Promise.resolve();
        expect(drained).toBe(false);
        expect(await exists(fixture.directory)).toBe(true);
        const unadmitted = vi.fn(async () => undefined);
        await expect(phases.run('late admission', unadmitted)).rejects.toThrow('Fixture is draining');
        expect(unadmitted).not.toHaveBeenCalled();
        release();
        await draining;
        expect(drained).toBe(true);
        expect(await fs.readFile(lateFile, 'utf8')).toBe('synthetic phase completion\n');
      } finally {
        release();
        vi.useRealTimers();
        await draining;
        await phases.drain();
      }
    });

  it('removes only a verified no-change checkout while preserving every artifact and history ref', async () => {
    const artifact = await complete();
    const refs = await gitText(fixture.root, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/remote-cli']);
    expect(await manager.reclaim(workspace.taskId)).toBe(true);
    expect(await exists(workspace.directory)).toBe(false);
    expect(await gitText(fixture.root, ['worktree', 'list', '--porcelain'])).not.toContain(workspace.directory);
    expect(await record()).toMatchObject({ checkoutState: 'reclaimed', taskId: workspace.taskId });
    expect(await manager.describe(workspace.taskId)).toEqual(artifact);
    expect(await gitText(fixture.root, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/remote-cli'])).toBe(refs);
    expect(await manager.reclaim(workspace.taskId)).toBe(false);
  });

  it.each(['failure-first', 'reader-first'] as const)(
    'drains active file readers before rejecting cleanup after another reader fails (%s)', async order => {
    const artifact = await complete();
    const open = fs.open.bind(fs);
    const signal = () => {
      let resolve!: () => void;
      const promise = new Promise<void>(done => { resolve = done; });
      return { promise, resolve };
    };
    const gate = signal();
    const reading = signal();
    const failing = signal();
    const arrivals: string[] = [];
    vi.spyOn(fs, 'open').mockImplementation(async (file, ...args) => {
      if (file === path.join(workspace.directory, '.gitignore')) {
        if (order === 'reader-first') await reading.promise;
        arrivals.push('failure');
        failing.resolve();
        throw new Error('Synthetic file reader failure');
      }
      if (file === path.join(workspace.directory, 'source.txt')) {
        if (order === 'failure-first') await failing.promise;
        arrivals.push('reader');
        reading.resolve();
        await gate.promise;
      }
      return open(file, ...args);
    });
    let settled = false;
    const reclaiming = manager.reclaim(workspace.taskId).finally(() => { settled = true; });
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      // Neither reader's arrival implies that the other has reached fs.open.
      // Fail before the test timeout, then release every gate and drain below.
      await Promise.race([
        Promise.all([reading.promise, failing.promise]),
        reclaiming.then(() => { throw new Error('Reclamation finished before both file readers arrived'); }),
        new Promise<never>((_resolve, reject) => {
          deadline = setTimeout(() => reject(new Error('File readers did not reach their gates')), 5000);
        }),
      ]);
      expect(arrivals).toEqual(order === 'failure-first' ? ['failure', 'reader'] : ['reader', 'failure']);
      expect(await exists(workspace.directory)).toBe(true);
      expect(settled).toBe(false);
    } finally {
      clearTimeout(deadline);
      reading.resolve();
      failing.resolve();
      gate.resolve();
      // Assertions and synchronization failures must not race afterEach's rm.
      await reclaiming;
    }
    expect(await reclaiming).toBe(false);
    expect(await exists(workspace.directory)).toBe(true);
    expect(await manager.describe(workspace.taskId)).toEqual(artifact);
  });

  it('automatically reclaims applied output and recreates at the same path on a fresh delivery baseline', async () => {
    await fs.writeFile(path.join(workspace.cwd, 'source.txt'), 'delivered worker result\n');
    await complete();
    expect(await manager.reclaim(workspace.taskId)).toBe(false);
    const index = await fs.readFile(path.join(fixture.root, '.git', 'index'));
    expect(await apply()).toMatchObject({ applied: true, disposition: 'applied' });
    expect(await exists(workspace.directory)).toBe(false);
    expect(await fs.readFile(path.join(fixture.root, '.git', 'index'))).toEqual(index);
    await fs.writeFile(path.join(fixture.root, 'sibling.txt'), 'integrated sibling\n');
    manager = new DelegatedWorkspaceManager(path.join(fixture.directory, 'workspaces'));
    const next = await recreate();
    expect(next.cwd).toBe(workspace.cwd);
    expect(next.laneId).toBe(workspace.laneId);
    expect(next.input.commit).not.toBe(workspace.input.commit);
    expect(await fs.readFile(path.join(next.cwd, 'sibling.txt'), 'utf8')).toBe('integrated sibling\n');
    expect(await fs.readFile(path.join(next.cwd, 'source.txt'), 'utf8')).toBe('delivered worker result\n');
    expect(await manager.describe(workspace.taskId)).toMatchObject({ disposition: 'applied', changedFiles: ['source.txt'] });
    expect(await manager.reclaim(workspace.taskId)).toBe(false);
    expect(await exists(next.directory)).toBe(true);
  });

  for (const name of ['.env', 'node_modules/local.txt', 'unknown.txt', 'empty-extra-directory', 'stray-symlink']) {
  it.skipIf(name === 'stray-symlink' && !supportsFileSymlinks)(
    `preserves an unaccounted ${name} instead of trusting Git removal protection`, async () => {
      await complete();
      const file = path.join(workspace.directory, name);
      if (name === 'empty-extra-directory') await fs.mkdir(file);
      else if (name === 'stray-symlink') await fs.symlink('source.txt', file, 'file');
      else { await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, 'private fixture\n'); }
      expect(await manager.reclaim(workspace.taskId)).toBe(false);
      expect(await exists(file)).toBe(true);
      expect((await record()).checkoutState).toBe('present');
    });
  }

  it.each(['--assume-unchanged', '--skip-worktree'])('detects hidden tracked changes with %s', async flag => {
    await complete();
    await runGit(workspace.directory, ['update-index', flag, 'source.txt']);
    const file = path.join(workspace.directory, 'source.txt');
    await fs.writeFile(file, 'hidden unsaved worker bytes\n');
    expect(await gitText(workspace.directory, ['status', '--porcelain'])).toBe('');
    expect(await manager.reclaim(workspace.taskId)).toBe(false);
    await expect(recreate()).rejects.toThrow('hidden index state');
    expect(await fs.readFile(file, 'utf8')).toBe('hidden unsaved worker bytes\n');
  });

  it.skipIf(!supportsFileSymlinks)('hashes tracked symlinks and executable modes without following link targets', async () => {
    await runGit(fixture.root, ['config', 'core.symlinks', 'true']);
    await fs.symlink('source.txt', path.join(workspace.directory, 'link'), 'file');
    if (process.platform !== 'win32') await fs.chmod(path.join(workspace.directory, 'source.txt'), 0o755);
    await complete();
    expect(await apply()).toMatchObject({ applied: true });
    expect(await exists(workspace.directory)).toBe(false);
    expect(await fs.readlink(path.join(fixture.root, 'link'))).toBe('source.txt');
  });

  it('retains normal line-ending transformations without blocking ordinary checkout reuse', async () => {
    await complete();
    expect(await manager.reclaim(workspace.taskId)).toBe(true);
    await fs.writeFile(path.join(fixture.root, '.gitattributes'), 'source.txt text eol=crlf\n');
    workspace = await recreate();
    expect(await fs.readFile(path.join(workspace.cwd, 'source.txt'), 'utf8')).toContain('\r\n');
    await complete();
    expect(await gitText(workspace.cwd, ['status', '--porcelain'])).toBe('');
    expect(await manager.reclaim(workspace.taskId)).toBe(false);
    expect((await recreate()).cwd).toBe(workspace.cwd);
  });

  it.each(['failed', 'retained', 'blocked', 'recovery'])('does not reclaim a %s receipt', async condition => {
    await complete(condition !== 'failed');
    if (condition === 'retained') await edit(artifactPath(), { disposition: 'retained' });
    if (condition === 'blocked') await manager.preserveLane(lane.id);
    if (condition === 'recovery') await edit(artifactPath(), { recovery: { beforeRef: 'refs/fixture/before', targetRef: 'refs/fixture/target' } });
    expect(await manager.reclaim(workspace.taskId)).toBe(false);
    expect(await exists(workspace.directory)).toBe(true);
  });

  it('preserves a pending artifact and an unresolved delivery application', async () => {
    await fs.writeFile(path.join(workspace.directory, 'pending.txt'), 'not delivered\n');
    await complete();
    expect(await manager.reclaim(workspace.taskId)).toBe(false);
    expect(await exists(workspace.directory)).toBe(true);
    await expect(recreate()).rejects.toThrow('unresolved artifacts');
  });

  it('keeps a locked checkout and preserves task success when removal fails', async () => {
    await complete();
    await runGit(fixture.root, ['worktree', 'lock', workspace.directory]);
    expect(await manager.reclaim(workspace.taskId)).toBe(false);
    expect(await exists(workspace.directory)).toBe(true);
    await runGit(fixture.root, ['worktree', 'unlock', workspace.directory]);
    const original = gitCommands.runGit;
    vi.spyOn(gitCommands, 'runGit').mockImplementation(async (cwd, args, ...rest) => {
      if (args[0] === 'worktree' && args[1] === 'remove' && args[2] === workspace.directory) throw new Error('Fixture removal failure');
      return original(cwd, args, ...rest);
    });
    expect(await manager.reclaim(workspace.taskId)).toBe(false);
    expect(await record()).toMatchObject({ checkoutState: 'reclaiming' });
    expect(await manager.describe(workspace.taskId)).toMatchObject({ successful: true, disposition: 'applied' });
    expect((await recreate()).cwd).toBe(workspace.cwd);
  });

  it.each(['intact', 'removed'])('resolves an interrupted intent only when the %s checkout is verified', async condition => {
    await complete();
    await intent();
    if (condition === 'removed') await runGit(fixture.root, ['worktree', 'remove', workspace.directory]);
    manager = new DelegatedWorkspaceManager(path.join(fixture.directory, 'workspaces'));
    expect((await manager.unavailableLanes()).has(lane.id)).toBe(false);
    expect((await recreate()).cwd).toBe(workspace.cwd);
    expect(await record()).toMatchObject({ checkoutState: 'present' });
  });

  it('refuses a missing legacy checkout without an intent and a removed path still registered in Git', async () => {
    await complete();
    await edit(recordPath(), { checkoutState: undefined });
    await runGit(fixture.root, ['worktree', 'remove', workspace.directory]);
    await expect(recreate()).rejects.toThrow('reclamation receipt');
    const next = await manager.prepare({ ...lane, id: randomUUID() }, workspace.source,
      await manager.baseline(workspace.source), randomUUID());
    workspace = next;
    lane = { ...lane, id: next.laneId };
    await complete();
    await intent();
    await fs.rm(workspace.directory, { recursive: true });
    await expect(recreate()).rejects.toThrow('partially registered');
    expect(await gitText(fixture.root, ['worktree', 'list', '--porcelain'])).toContain(workspace.directory.split(path.sep).join('/'));
  });

  it('never overwrites an occupied reclaimed path, including a foreign symlink', async () => {
    await complete();
    expect(await manager.reclaim(workspace.taskId)).toBe(true);
    await fs.symlink(fixture.root, workspace.directory, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(recreate()).rejects.toThrow('occupied');
    expect((await fs.lstat(workspace.directory)).isSymbolicLink()).toBe(true);
    expect(await fs.realpath(workspace.directory)).toBe(fixture.root);
  });

  it.each(['task', 'output', 'history', 'receipt', 'lifecycle'])('rejects a corrupted %s identity before deletion', async corruption => {
    await complete();
    if (corruption === 'task') await edit(recordPath(), { taskRef: 'refs/heads/main' });
    if (corruption === 'output') await runGit(fixture.root, ['update-ref', workspace.taskRef, fixture.head]);
    if (corruption === 'history') await runGit(fixture.root, ['update-ref', '-d', `refs/remote-cli/worker-history/${workspace.taskId}`]);
    if (corruption === 'receipt') { await intent(); await edit(recordPath(), { reclamation: { taskId: workspace.taskId, output: fixture.head, tree: fixture.head } }); }
    if (corruption === 'lifecycle') await edit(recordPath(), { checkoutState: 'unknown' });
    expect(await manager.reclaim(workspace.taskId)).toBe(false);
    expect(await exists(workspace.directory)).toBe(true);
  });

  it('collects, applies, reclaims and reuses repositories beyond the former size and file-count limits', async () => {
    await phases.run('collect the initial checkout', () => complete());
    expect(await phases.run('reclaim the initial checkout', () => manager.reclaim(workspace.taskId))).toBe(true);
    const size = 129 * 1024 * 1024;
    await phases.run('seed the large repository', async () => {
      const largeFile = path.join(fixture.root, 'large.dat');
      await fs.writeFile(largeFile, 'synthetic large file\n');
      await fs.truncate(largeFile, size);
      await fs.mkdir(path.join(fixture.root, 'many'));
      const count = 10_001;
      for (let offset = 0; offset < count; offset += 128) {
        // A failed write must not leave sibling writes racing fixture removal.
        const writes = await Promise.allSettled(Array.from({ length: Math.min(128, count - offset) }, (_, index) =>
          fs.writeFile(path.join(fixture.root, 'many', `${offset + index}.txt`), 'fixture\n')));
        for (const write of writes) if (write.status === 'rejected') throw write.reason;
      }
    });
    const index = await fs.readFile(path.join(fixture.root, '.git', 'index'));
    const directory = workspace.directory;
    const baseline = await phases.run('capture the large delivery baseline', () => manager.baseline(workspace.source));
    workspace = await phases.run('prepare the large checkout', () => manager.prepare(lane, workspace.source, baseline, randomUUID()), gitCommands.CHECKPOINT_LIMITS.checkoutMs);
    expect(workspace.directory).toBe(directory);
    expect((await fs.stat(path.join(workspace.cwd, 'large.dat'))).size).toBe(size);
    expect(await fs.readFile(path.join(workspace.cwd, 'many', '10000.txt'), 'utf8')).toBe('fixture\n');
    await fs.writeFile(path.join(workspace.cwd, 'source.txt'), 'large repository worker result\n');
    expect(await phases.run('collect the large worker output', () => complete()))
      .toMatchObject({ disposition: 'pending', changedFiles: ['source.txt'] });
    const inspection = await phases.run('inspect the large worker output', () => inspect());
    expect(await phases.run('apply and reclaim the large worker output', () => manager.integrate(
      { threadId: lane.threadId, cwd: fixture.root, workspaceGeneration: 0 }, workspace.taskId, 'apply', inspection.revision), gitCommands.CHECKPOINT_LIMITS.checkoutMs))
      .toMatchObject({ applied: true, disposition: 'applied' });
    expect(await fs.readFile(path.join(fixture.root, 'source.txt'), 'utf8')).toBe('large repository worker result\n');
    expect(await fs.readFile(path.join(fixture.root, '.git', 'index'))).toEqual(index);
    expect(await phases.run('verify the unchanged delivery HEAD', () => gitText(fixture.root, ['rev-parse', 'HEAD']))).toBe(fixture.head);
    expect(await exists(directory)).toBe(false);
    const nextBaseline = await phases.run('capture the integrated delivery baseline', () => manager.baseline(workspace.source));
    workspace = await phases.run('recreate the integrated large checkout', () =>
      manager.prepare(lane, workspace.source, nextBaseline, randomUUID()), gitCommands.CHECKPOINT_LIMITS.checkoutMs);
    expect(workspace.directory).toBe(directory);
    expect((await fs.stat(path.join(workspace.cwd, 'large.dat'))).size).toBe(size);
    expect(await fs.readFile(path.join(workspace.cwd, 'source.txt'), 'utf8')).toBe('large repository worker result\n');
    await phases.run('collect the unchanged large checkout', () => complete());
    expect(await phases.run('reclaim the unchanged large checkout', () => manager.reclaim(workspace.taskId))).toBe(true);
    expect(await exists(directory)).toBe(false);
    // Keep ordinary phases at 30 seconds and honor the existing native checkout
    // bound for the three phases that materialize the large working tree.
  }, 10 * 30_000 + 3 * gitCommands.CHECKPOINT_LIMITS.checkoutMs + 30_000);

  it('serializes prepare behind a removal and shares the guard across manager instances', async () => {
    await complete();
    const original = gitCommands.runGit;
    let release!: () => void;
    let removing!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const entered = new Promise<void>(resolve => { removing = resolve; });
    vi.spyOn(gitCommands, 'runGit').mockImplementation(async (cwd, args, ...rest) => {
      if (args[0] === 'worktree' && args[1] === 'remove' && args[2] === workspace.directory) {
        removing(); await gate;
      }
      return original(cwd, args, ...rest);
    });
    const reclaiming = manager.reclaim(workspace.taskId);
    await entered;
    const other = new DelegatedWorkspaceManager(path.join(fixture.directory, 'workspaces'));
    let prepared = false;
    const preparing = other.prepare(lane, workspace.source, await manager.baseline(workspace.source), randomUUID())
      .then(value => { prepared = true; return value; });
    await Promise.resolve();
    expect(prepared).toBe(false);
    release();
    expect(await reclaiming).toBe(true);
    expect((await preparing).cwd).toBe(workspace.cwd);
    expect(await exists(workspace.directory)).toBe(true);
  });
});
