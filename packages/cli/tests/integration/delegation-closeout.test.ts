import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import childProcess from 'child_process';
import { performance } from 'perf_hooks';
import { MessageHandler } from '../../src/client/MessageHandler';
import { ThreadManager } from '../../src/thread/ThreadManager';
import { ThreadExecutorPool } from '../../src/thread/ThreadExecutorPool';
import { DirectoryGuard } from '../../src/security/DirectoryGuard';
import { DELEGATION_LIMITS, DelegationManager } from '../../src/delegation/DelegationManager';
import { DelegatedWorkspaceManager } from '../../src/delegation/DelegatedWorkspaceManager';
import { BackendRegistry } from '../../src/delegation/BackendRegistry';
import type { DelegationConnection } from '../../src/delegation/contract';
import type { ExecuteOptions, ExecuteResult } from '../../src/executor/IExecutor';
import { gitText, runGit } from '../../src/delegation/GitCheckpoint';
import { gitFixture } from '../delegation/gitFixture';
import * as closeout from '../../src/delegation/ArtifactCloseoutContinuation';
import { CloseoutPhases } from './closeoutPhases';

vi.mock('../../src/delegation/OwnershipRuntime', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/delegation/OwnershipRuntime')>();
  const { syntheticOwnershipRuntime } = await import('../delegation/syntheticOwnershipRuntime');
  return syntheticOwnershipRuntime(actual);
});

describe('code-enforced delegated artifact closeout', { timeout: 30_000 }, () => {
  let fixture: Awaited<ReturnType<typeof gitFixture>>;
  let handler: MessageHandler;
  let threads: ThreadManager;
  let pool: ThreadExecutorPool;
  let main: any;
  let socket: any;
  let connection: DelegationConnection | undefined;
  let workerWork: (cwd: string) => Promise<ExecuteResult>;
  let workerExecutions: number;
  let callCounter: number;
  let taskId: string;
  let failWorkerExit: boolean;
  let workerExitRejected: boolean;
  let activeRequest: Promise<void> | undefined;

  const message = (id: string, content: string) => ({ type: 'command' as const, messageId: id, content, openId: 'fixture-owner', timestamp: Date.now() });
  const frames = (id: string) => socket.send.mock.calls.map(([value]: any[]) => value)
    .filter((value: any) => value.messageId === id);
  const response = (id = 'parent') => frames(id).reverse().find((value: any) => value.type === 'response');
  const artifactPath = (id = taskId) => path.join(fixture.directory, '.remote-cli', 'delegation-workspaces', 'artifacts', `${id}.json`);
  const artifact = async (id = taskId) => JSON.parse(await fs.readFile(artifactPath(id), 'utf8'));
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const reply = await fetch(connection!.url, { method: 'POST', headers: { authorization: `Bearer ${connection!.token}` },
      body: JSON.stringify({ name, args, callId: `closeout-${++callCounter}` }) });
    const result = await reply.json() as any;
    if (!reply.ok) throw new Error(result.error);
    return result;
  };
  const delegate = async (readResult = true) => {
    const task = await call('remote_cli_delegate', { backend: 'claude', objective: 'Produce the requested fixture change' });
    taskId = task.taskId;
    if (readResult) await call('remote_cli_result', { taskId, waitSeconds: 25 });
    return task.taskId;
  };
  const retain = async (id = taskId) => {
    const view = await call('remote_cli_integrate', { taskId: id, action: 'inspect' });
    return call('remote_cli_integrate', { taskId: id, action: 'retain', expectedRevision: view.revision });
  };
  const run = () => activeRequest = handler.handleMessage(message('parent', 'Original task'));
  const holdWait = (after = 1) => {
    let entered!: (delay: number) => void;
    const waiting = new Promise<number>(resolve => { entered = resolve; });
    const actual = closeout.waitForArtifactCloseout;
    let calls = 0;
    const spy = vi.spyOn(closeout, 'waitForArtifactCloseout').mockImplementation((delay, signal) => {
      if (++calls < after) return actual(0, signal);
      entered(delay);
      return actual(30000, signal);
    });
    return { waiting, spy };
  };
  const enterWait = <T>(waiting: Promise<T>, active: Promise<void>) => Promise.race([
    waiting, active.then(() => { throw new Error('Request ended before the closeout wait'); }),
  ]);

  beforeEach(async () => {
    fixture = await gitFixture();
    vi.spyOn(os, 'homedir').mockReturnValue(fixture.directory);
    vi.stubEnv('HOME', fixture.directory);
    vi.stubEnv('USERPROFILE', fixture.directory);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    threads = await ThreadManager.initialize(fixture.directory);
    await threads.updateThread(threads.getDefaultThread().id, { workingDirectory: fixture.root });
    connection = undefined; callCounter = 0; workerExecutions = 0; taskId = ''; failWorkerExit = false;
    workerExitRejected = false; activeRequest = undefined;
    workerWork = async cwd => {
      await fs.writeFile(path.join(cwd, 'source.txt'), 'worker change\n');
      return { success: true, output: 'Fixture worker result' };
    };
    main = { execute: vi.fn(async () => ({ success: true, output: 'Claimed complete' })),
      configureDelegation: vi.fn(async value => { connection = value; }),
      abort: vi.fn(async () => true), destroy: vi.fn(async () => undefined), resetContext: vi.fn(),
      setWorkingDirectory: vi.fn(), getCurrentWorkingDirectory: () => fixture.root };
    const guard = new DirectoryGuard([fixture.directory]);
    const config: any = { get: vi.fn(key => key === 'executor' ? { type: 'codex' } : undefined),
      getAll: () => ({}), has: () => true, getConfigDir: () => fixture.directory };
    pool = new ThreadExecutorPool(threads, guard, { type: 'codex' }, () => main);
    socket = { send: vi.fn(), trackTask: vi.fn(), hasPendingTaskResults: () => false, isConnected: () => true };
    handler = new MessageHandler(socket, pool, threads, guard, config);
    (handler as any).delegation = new DelegationManager(guard, (_guard, _config, cwd) => ({
      execute: vi.fn(async () => { workerExecutions++; return workerWork(cwd); }),
      abort: vi.fn(async () => true), destroy: vi.fn(async () => undefined), waitForExit: vi.fn(async () => {
        if (failWorkerExit) {
          workerExitRejected = true;
          throw new Error('Synthetic unconfirmed worker exit');
        }
      }), waitForManagedProcessGroupExit: vi.fn(async () => undefined),
      resetContext: vi.fn(), setWorkingDirectory: vi.fn(), getCurrentWorkingDirectory: () => cwd,
    }), new BackendRegistry(async () => 'fixture 1.0'), undefined, undefined, undefined, undefined,
      new DelegatedWorkspaceManager(undefined, true));
    main.execute.mockImplementationOnce(async () => { await delegate(); return { success: true }; });
  });
  afterEach(async () => {
    try {
      // Enabling the mock is not evidence that a worker reached exit checking.
      // A test deadline can cancel preparation before any executor was created.
      const shutdown = handler?.destroy();
      if (workerExitRejected) await expect(shutdown).rejects.toThrow('storage ownership was retained');
      else await shutdown;
    } finally {
      // Vitest timeouts do not cancel the test body's promise. Join the request
      // before restoring its mocks or deleting its isolated filesystem.
      try { await activeRequest; }
      finally {
        vi.restoreAllMocks(); vi.unstubAllEnvs();
        await fs.rm(fixture.directory, { recursive: true, force: true });
      }
    }
  });

  for (const { mixed, prepareDelayMs, terminalSaveDelayMs } of [
    { mixed: false, prepareDelayMs: 0, terminalSaveDelayMs: 0 },
    { mixed: true, prepareDelayMs: 0, terminalSaveDelayMs: 0 },
    // Exceed the old test deadline while keeping real Git and ownership checks.
    { mixed: false, prepareDelayMs: 31_000, terminalSaveDelayMs: 0 },
    { mixed: false, prepareDelayMs: 0, terminalSaveDelayMs: 400 },
    { mixed: true, prepareDelayMs: 0, terminalSaveDelayMs: 400 },
  ]) it(`stops closeout after unconfirmed worker exit without losing artifacts (mixed=${mixed}, prepare delay=${prepareDelayMs}ms, terminal save delay=${terminalSaveDelayMs}ms)`, async () => {
    const startedAt = performance.now();
    const phase = async <T>(name: string, operation: () => Promise<T>): Promise<T> => {
      const started = performance.now();
      const log = (event: 'start' | 'complete' | 'failed') => console.info('[Unconfirmed exit phase]', JSON.stringify({
        mixed, prepareDelayMs, terminalSaveDelayMs, phase: name, event, elapsedMs: Math.round(performance.now() - startedAt),
        durationMs: Math.round(performance.now() - started),
      }));
      log('start');
      try { const result = await operation(); log('complete'); return result; }
      catch (error) { log('failed'); throw error; }
    };
    const manager = (handler as any).delegation as DelegationManager;
    const workspaces = manager.workspaceManager;
    const write = manager.store.write.bind(manager.store);
    if (terminalSaveDelayMs) vi.spyOn(manager.store, 'write').mockImplementation(async record => {
      if (record.finishedAt !== undefined) await new Promise(resolve => setTimeout(resolve, terminalSaveDelayMs));
      return write(record);
    });
    const prepare = workspaces.prepare.bind(workspaces);
    vi.spyOn(workspaces, 'prepare').mockImplementation((...args) => phase('prepare', async () => {
      if (prepareDelayMs) await new Promise(resolve => setTimeout(resolve, prepareDelayMs));
      return prepare(...args);
    }));
    let pendingResults = 0;
    const completedDelegate = async (state: 'succeeded' | 'interrupted') => {
      const id = await phase('admission', () => delegate(false));
      // Admission and result long-polls may return queued/running. Neither is a
      // terminal receipt. Poll the same task, without dispatching another worker.
      await phase('terminal-result', async () => {
        await vi.waitFor(async () => {
          const result = await call('remote_cli_result', { taskId: id, waitSeconds: 0 });
          if (result.state === 'queued' || result.state === 'running') pendingResults++;
          expect(result.state).toBe(state);
        }, { timeout: 30_000 + prepareDelayMs, interval: 250 });
      });
      return id;
    };
    const wait = vi.spyOn(closeout, 'waitForArtifactCloseout').mockRejectedValue(new Error('Unexpected closeout retry'));
    let pendingId = '';
    let heldId = '';
    let workerRoot = '';
    const work = workerWork;
    workerWork = async cwd => phase('worker', async () => { workerRoot = cwd; return work(cwd); });
    main.execute.mockReset().mockImplementationOnce(async () => {
      if (mixed) pendingId = await completedDelegate('succeeded');
      failWorkerExit = true;
      heldId = await completedDelegate('interrupted');
      // Terminal output becomes visible before the final metadata write settles.
      // Keep the exact ownership assertion, allowing that bounded write to finish.
      await vi.waitFor(async () => {
        await expect(call('remote_cli_integrate', { taskId: heldId, action: 'inspect' })).rejects.toThrow('Delivery workspace is busy');
      }, { timeout: 5_000, interval: 50 });
      return { success: true, output: 'The worker could not be cleaned up.' };
    });
    await phase('request', run);
    if (prepareDelayMs) expect(pendingResults).toBeGreaterThan(0);
    expect(workerExitRejected).toBe(true);
    expect(workerExecutions).toBe(mixed ? 2 : 1);
    expect(main.execute).toHaveBeenCalledOnce();
    expect(wait).not.toHaveBeenCalled();
    expect(response()).toMatchObject({ success: false, error: expect.stringContaining('Automatic closeout retries have stopped') });
    expect(response().error).toContain(heldId);
    expect(response().error).not.toContain('restart the CLI');
    expect(response().error).toContain('/abort');
    expect(await fs.readFile(path.join(workerRoot, 'source.txt'), 'utf8')).toBe('worker change\n');
    expect(await fs.readFile(path.join(fixture.root, 'source.txt'), 'utf8')).toBe('first\nsecond\nthird\n');
    expect((handler as any).delegation.blocksWorkspace(fixture.root, threads.getDefaultThread().id)).toBe(true);
    if (mixed) {
      expect(response().error).toContain(pendingId);
      expect(await artifact(pendingId)).toMatchObject({ disposition: 'pending' });
    }
  // Each task can spend 20 seconds in admission before a 30-second terminal
  // wait. Reserve a bounded 60-second lifecycle per task, including assertions,
  // plus the artificial delay only for the slow-preparation regression.
  }, (mixed ? 2 : 1) * 60_000 + prepareDelayMs);

  it('joins cancelled preparation before teardown without claiming an unconfirmed worker exit', async () => {
    const workspaces = ((handler as any).delegation as DelegationManager).workspaceManager;
    const prepare = workspaces.prepare.bind(workspaces);
    let entered!: () => void;
    let release!: () => void;
    const preparing = new Promise<void>(resolve => { entered = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(workspaces, 'prepare').mockImplementation(async (...args) => {
      entered();
      await held;
      return prepare(...args);
    });
    failWorkerExit = true;
    const active = run();
    try {
      await enterWait(preparing, active);
      // Start shutdown while no executor exists, then let its owned Git work
      // settle. Merely arming the exit-denial mock must not require quarantine.
      const shutdown = handler.destroy();
      release();
      await expect(shutdown).resolves.toBeUndefined();
      await active;
      expect(workerExecutions).toBe(0);
      expect(workerExitRejected).toBe(false);
      expect(await fs.readFile(path.join(fixture.root, 'source.txt'), 'utf8')).toBe('first\nsecond\nthird\n');
    } finally { release(); }
  });

  const dispose = async (id: string, action: 'apply' | 'retain') => {
    const view = await call('remote_cli_integrate', { taskId: id, action: 'inspect' });
    return call('remote_cli_integrate', { taskId: id, action, expectedRevision: view.revision });
  };
  const offers = (prompt: string) => JSON.parse(prompt.slice(prompt.lastIndexOf('\n\n') + 2)) as Array<{
    taskId: string; closeoutAttempt: number; maxCloseoutAttempts: number;
  }>;

  // One assignment includes admission/preparation, capture, finalization,
  // metadata settlement, inspection, disposition and reclaim. The outer limit
  // is only a failsafe; individual native phases and gaps are bounded below.
  const multiStageBudget = (tasks: number) => tasks * 8 * 30_000 + 5_000;
  const watchStages = (terminalSaveDelayMs = 0) => {
    const phases = new CloseoutPhases(30_000, event => console.info('[Closeout fixture phase]', JSON.stringify(event)));
    const manager = (handler as any).delegation as DelegationManager;
    const workspace = manager.workspaceManager;
    const prepare = workspace.prepare.bind(workspace);
    vi.spyOn(workspace, 'prepare').mockImplementation((...args) => phases.observe('prepare', () => prepare(...args)));
    const reclaim = workspace.reclaim.bind(workspace);
    vi.spyOn(workspace, 'reclaim').mockImplementation((...args) => phases.observe('reclaim', () => reclaim(...args)));
    const integrate = workspace.integrate.bind(workspace);
    // Integration includes its own reclamation; give each of those two serial
    // operations a phase budget, while reclaim retains its separate deadline.
    vi.spyOn(workspace, 'integrate').mockImplementation((...args) => phases.observe(
      args[2] === 'inspect' ? 'inspect' : 'disposition', () => integrate(...args), args[2] === 'inspect' ? 1 : 2));
    const internals = workspace as any;
    const finishCollection = internals.finishCollection.bind(workspace);
    const captureEnds = new Map<string, () => void>();
    vi.spyOn(internals, 'finishCollection').mockImplementation((...args: any[]) => {
      captureEnds.get(args[0].taskId)?.();
      return phases.observe('capture-finalization', () => finishCollection(...args));
    });
    const collect = workspace.collect.bind(workspace);
    vi.spyOn(workspace, 'collect').mockImplementation((...args) => {
      const end = phases.start('capture');
      captureEnds.set(args[0].taskId, end);
      // Keep the real promise attached to the manager, even after a watchdog
      // failure. Never inject a synthetic timeout into product cleanup.
      return collect(...args).then(value => {
        end(); captureEnds.delete(args[0].taskId); return value;
      }, error => {
        end(true); captureEnds.delete(args[0].taskId); throw error;
      });
    });
    const write = manager.store.write.bind(manager.store);
    vi.spyOn(manager.store, 'write').mockImplementation(record => record.finishedAt === undefined ? write(record)
      : phases.observe('terminal-metadata', async () => {
        if (terminalSaveDelayMs) await new Promise(resolve => setTimeout(resolve, terminalSaveDelayMs));
        return write(record);
      }));
    const prune = manager.store.prune.bind(manager.store);
    vi.spyOn(manager.store, 'prune').mockImplementation(() => phases.observe('metadata-prune', prune));
    const begin = manager.begin.bind(manager);
    vi.spyOn(manager, 'begin').mockImplementation(parent => {
      const scope = begin(parent);
      const pending = scope.collectPendingResults.bind(scope);
      scope.collectPendingResults = () => phases.observe('collect-unread-results', pending, 5);
      const check = scope.checkArtifactCloseout.bind(scope);
      scope.checkArtifactCloseout = async () => {
        // This real boundary joins task.done, including save/prune and settle.
        // Observing a terminal result alone does not grant durable completion.
        return phases.observe('durable-closeout', check, 8);
      };
      return scope;
    });
    const completedDelegate = async (readResult = true) => {
      phases.assertOpen();
      const id = await phases.observe('assignment', () => delegate(false));
      if (readResult) {
        // A single 25-second long poll can return queued/running. Only consume
        // the first two results; the last must reach the real continuation.
        const end = phases.start('terminal-result', 5);
        try {
          let polls = 0;
          for (;;) {
            phases.assertOpen();
            const result = await call('remote_cli_result', { taskId: id, waitSeconds: 0 });
            if (result.state !== 'queued' && result.state !== 'running') {
              expect(result.state).toBe('succeeded');
              break;
            }
            // Bound request count below the real 500-call limit even if all
            // three read results use their full five-phase time allowance.
            await new Promise(resolve => setTimeout(resolve, ++polls <= 8 ? 250 : 1_000));
          }
        } catch (error) { end(true); throw error; }
        finally { end(); }
      }
      return id;
    };
    return { phases, completedDelegate };
  };

  const runThreeStageCloseout = async (action: 'apply' | 'retain', terminalSaveDelayMs = 0) => {
    const { phases, completedDelegate } = watchStages(terminalSaveDelayMs);
    const ids: string[] = [];
    workerWork = async cwd => {
      await fs.writeFile(path.join(cwd, `stage-${workerExecutions}.txt`), `stage ${workerExecutions}\n`);
      return { success: true, output: `Stage ${workerExecutions} completed` };
    };
    main.execute.mockReset().mockImplementation(async (prompt: string) => {
      phases.assertOpen();
      if (ids.length) {
        expect(offers(prompt)).toEqual([expect.objectContaining({ taskId: ids.at(-1), closeoutAttempt: 1, maxCloseoutAttempts: 2 })]);
        expect(prompt).not.toContain('round 3 of 2');
        if (ids.length === 3) expect(prompt).toContain('Stage 3 completed');
        await dispose(ids.at(-1)!, action);
      }
      if (ids.length < 3) ids.push(await completedDelegate(ids.length !== 2));
      return { success: true };
    });
    try { await phases.wait(run()); } finally { phases.close(); }
    expect(main.execute).toHaveBeenCalledTimes(4);
    expect(workerExecutions).toBe(3);
    expect(response()).toMatchObject({ success: true });
    for (let i = 0; i < ids.length; i++) {
      expect(await artifact(ids[i])).toMatchObject({ disposition: action === 'apply' ? 'applied' : 'retained' });
      if (action === 'apply') expect(await fs.readFile(path.join(fixture.root, `stage-${i + 1}.txt`), 'utf8')).toBe(`stage ${i + 1}\n`);
      else await expect(fs.stat(path.join(fixture.root, `stage-${i + 1}.txt`))).rejects.toMatchObject({ code: 'ENOENT' });
    }
    expect(main.execute.mock.calls.filter(([prompt]: [string]) => prompt.includes('Stage 3 completed'))).toHaveLength(1);
    expect(JSON.stringify(frames('parent'))).not.toContain('The coordinator could not finish its reply');
    const completed = phases.events.filter(event => event.event === 'complete');
    for (const phase of ['assignment', 'capture', 'capture-finalization', 'terminal-metadata', 'disposition']) {
      expect(completed.filter(event => event.phase === phase)).toHaveLength(3);
    }
    expect(completed.filter(event => event.phase === 'terminal-result')).toHaveLength(2);
    expect(completed.filter(event => event.phase === 'durable-closeout').length).toBeGreaterThanOrEqual(3);
  };

  it.each(['apply', 'retain'] as const)('finishes three sequential stages with real %s and an unread final result', async action => {
    await runThreeStageCloseout(action);
  }, multiStageBudget(3));

  it('joins delayed terminal metadata before three closeouts without reading the final result', async () => {
    await runThreeStageCloseout('retain', 400);
  }, multiStageBudget(3));

  // Both branches capture three real Git artifacts, just like the sequential three-stage case.
  it.each([true, false])('bounds overlapping artifacts independently (resolve final=%s)', async resolveFinal => {
    const { phases, completedDelegate } = watchStages();
    const ids: string[] = [];
    vi.spyOn(closeout, 'waitForArtifactCloseout').mockResolvedValue(undefined);
    main.execute.mockReset()
      .mockImplementationOnce(async () => { ids.push(await completedDelegate(), await completedDelegate()); return { success: true }; })
      .mockImplementationOnce(async (prompt: string) => {
        expect(offers(prompt).map(item => item.closeoutAttempt)).toEqual([1, 1]);
        await retain(ids[0]); ids.push(await completedDelegate()); return { success: true };
      })
      .mockImplementationOnce(async (prompt: string) => {
        expect(offers(prompt)).toEqual([
          expect.objectContaining({ taskId: ids[1], closeoutAttempt: 2 }),
          expect.objectContaining({ taskId: ids[2], closeoutAttempt: 1 }),
        ]);
        await retain(ids[1]); return { success: true };
      })
      .mockImplementationOnce(async (prompt: string) => {
        expect(offers(prompt)).toEqual([expect.objectContaining({ taskId: ids[2], closeoutAttempt: 2 })]);
        if (resolveFinal) await retain(ids[2]);
        return { success: true };
      });
    try { await phases.wait(run()); } finally { phases.close(); }
    expect(main.execute).toHaveBeenCalledTimes(4);
    expect(response().success).toBe(resolveFinal);
    if (!resolveFinal) expect(response().error).toContain(`${ids[2]} (claude): pending (2/2 attempts exhausted)`);
  }, multiStageBudget(3));

  // This case captures four workers: the stuck task, two siblings, and the fresh unread task.
  it('keeps stuck artifact debt despite resolved siblings and preserves fresh unread output', async () => {
    const { phases, completedDelegate } = watchStages();
    let stuck = '', sibling = '', fresh = '';
    main.execute.mockReset()
      .mockImplementationOnce(async () => { stuck = await completedDelegate(); sibling = await completedDelegate(); return { success: true }; })
      .mockImplementationOnce(async () => { await retain(sibling); sibling = await completedDelegate(); return { success: true }; })
      .mockImplementationOnce(async () => { await retain(sibling); fresh = await completedDelegate(false); return { success: true }; });
    try { await phases.wait(run()); } finally { phases.close(); }
    expect(main.execute).toHaveBeenCalledTimes(3);
    expect(response()).toMatchObject({ success: false });
    expect(response().error).toContain(`${stuck} (claude): pending (2/2 attempts exhausted)`);
    expect(response().error).toContain(`${fresh} (claude): pending (0/2 attempts; blocked by exhausted obligation)`);
    expect(await artifact(stuck)).toMatchObject({ disposition: 'pending' });
    expect(await artifact(fresh)).toMatchObject({ disposition: 'pending' });
    expect(frames('parent').filter((frame: any) => typeof frame.chunk === 'string'
      && frame.chunk.includes('The coordinator could not finish its reply'))).toHaveLength(1);
  }, multiStageBudget(4));

  it.each(['workspace-quarantined', 'manual-recovery'] as const)('rechecks %s revealed during backoff', async status => {
    const begin = (handler as any).delegation.begin.bind((handler as any).delegation);
    let afterWait = false;
    vi.spyOn((handler as any).delegation, 'begin').mockImplementation((parent: any) => {
      const scope = begin(parent);
      const check = scope.checkArtifactCloseout.bind(scope);
      scope.checkArtifactCloseout = async () => {
        const issues = await check();
        return afterWait ? issues.map((issue: any) => ({ ...issue, status })) : issues;
      };
      return scope;
    });
    const offered = vi.spyOn(closeout.ArtifactCloseoutContinuation.prototype, 'recordOffered');
    vi.spyOn(closeout, 'waitForArtifactCloseout').mockImplementation(async () => { afterWait = true; });
    await run();
    expect(main.execute).toHaveBeenCalledTimes(2);
    expect(offered).toHaveBeenCalledOnce();
    expect(response()).toMatchObject({ success: false, error: expect.stringContaining(
      status === 'workspace-quarantined' ? 'Worker cleanup could not be confirmed' : 'requires manual recovery') });
    expect(await artifact()).toMatchObject({ disposition: 'pending' });
  });

  it('rejects an exhausted identity that reappears during a later backoff', async () => {
    const begin = (handler as any).delegation.begin.bind((handler as any).delegation);
    let checks = 0;
    vi.spyOn((handler as any).delegation, 'begin').mockImplementation((parent: any) => {
      const scope = begin(parent);
      scope.checkArtifactCloseout = async () => {
        checks++;
        // Offer A twice, then briefly observe only B; A returns during B's backoff.
        const id = checks <= 3 || checks >= 6 ? 'artifact-a' : 'artifact-b';
        return [{ taskId: id, backend: 'claude', status: checks === 3 ? 'unavailable' : 'pending' }];
      };
      return scope;
    });
    vi.spyOn(closeout, 'waitForArtifactCloseout').mockResolvedValue(undefined);
    await run();
    expect(main.execute).toHaveBeenCalledTimes(4);
    expect(response()).toMatchObject({ success: false, error: expect.stringContaining('artifact-a (claude): pending (2/2 attempts exhausted)') });
    expect(await artifact()).toMatchObject({ disposition: 'pending' });
  });

  it('bounds fresh externally observed obligations by the total continuation safety limit', async () => {
    const begin = (handler as any).delegation.begin.bind((handler as any).delegation);
    let checks = 0;
    vi.spyOn((handler as any).delegation, 'begin').mockImplementation((parent: any) => {
      const scope = begin(parent);
      scope.checkArtifactCloseout = async () => [{ taskId: `external-${++checks}`, backend: 'claude', status: 'pending' }];
      return scope;
    });
    await run();
    expect(main.execute).toHaveBeenCalledTimes(27);
    expect(workerExecutions).toBe(1);
    expect(response()).toMatchObject({ success: false, error: expect.stringContaining('stopped after 26 closeout continuations') });
    expect(response().error).toContain('external-27 (claude): pending (0/2 attempts; request safety limit reached)');
    expect(await artifact()).toMatchObject({ disposition: 'pending' });
  });

  it('does not charge manual recovery alongside an exhausted actionable artifact', async () => {
    const begin = (handler as any).delegation.begin.bind((handler as any).delegation);
    vi.spyOn((handler as any).delegation, 'begin').mockImplementation((parent: any) => {
      const scope = begin(parent);
      const check = scope.checkArtifactCloseout.bind(scope);
      scope.checkArtifactCloseout = async () => [...await check(), { taskId: 'manual-artifact', backend: 'claude', status: 'manual-recovery' }];
      return scope;
    });
    vi.spyOn(closeout, 'waitForArtifactCloseout').mockResolvedValue(undefined);
    await run();
    expect(main.execute).toHaveBeenCalledTimes(3);
    expect(main.execute.mock.calls[1][0]).not.toContain('manual-artifact');
    expect(main.execute.mock.calls[2][0]).not.toContain('manual-artifact');
    expect(response().error).toContain('2/2 attempts exhausted');
    expect(response().error).toContain('manual-artifact (claude): manual-recovery (manual recovery required)');
  });

  it('delivers unread results without spending attempts when backoff resolves all artifacts', async () => {
    const ids: string[] = [];
    const offered = vi.spyOn(closeout.ArtifactCloseoutContinuation.prototype, 'recordOffered');
    main.execute.mockReset()
      .mockImplementationOnce(async () => { ids.push(await delegate()); return { success: true }; })
      .mockImplementationOnce(async () => { ids.push(await delegate(false)); return { success: true }; })
      .mockImplementationOnce(async (prompt: string) => {
        expect(prompt).toContain('Fixture worker result');
        expect(prompt).not.toContain('artifact closeout requires attention');
        expect(prompt).toContain(ids[1]);
        return { success: true };
      });
    vi.spyOn(closeout, 'waitForArtifactCloseout').mockImplementation(async () => {
      const manager = new DelegatedWorkspaceManager();
      const owner = { threadId: threads.getDefaultThread().id, cwd: fixture.root, workspaceGeneration: 0 };
      for (const id of ids) {
        const view = await manager.integrate(owner, id, 'inspect', undefined) as { revision: string };
        await manager.integrate(owner, id, 'retain', view.revision);
      }
    });
    await run();
    expect(response()).toMatchObject({ success: true });
    expect(main.execute).toHaveBeenCalledTimes(3);
    expect(offered).toHaveBeenCalledOnce();
    for (const id of ids) expect(await artifact(id)).toMatchObject({ disposition: 'retained' });
  });

  it('stops after two unresolved closeout rounds without applying or discarding work', async () => {
    const wait = vi.spyOn(closeout, 'waitForArtifactCloseout').mockResolvedValue(undefined);
    await run();
    expect(main.execute).toHaveBeenCalledTimes(3);
    expect(main.execute.mock.calls[2][0]).toContain('closeout round 2 of 2');
    expect(wait).toHaveBeenCalledOnce();
    expect(workerExecutions).toBe(1);
    expect(response()).toMatchObject({ success: false, error: expect.stringContaining('incomplete after 2 rounds') });
    expect(await artifact()).toMatchObject({ disposition: 'pending' });
    expect(await fs.readFile(path.join(fixture.root, 'source.txt'), 'utf8')).toBe('first\nsecond\nthird\n');
    expect(await gitText(fixture.root, ['rev-parse', 'HEAD'])).toBe(fixture.head);
    expect(pool.isThreadBusy(threads.getDefaultThread().id)).toBe(false);
  });

  it('stops repeated missing-artifact inspections without recreating the artifact', async () => {
    vi.spyOn(closeout, 'waitForArtifactCloseout').mockResolvedValue(undefined);
    main.execute.mockReset().mockImplementationOnce(async () => {
      await delegate();
      await fs.rm(artifactPath());
      return { success: true };
    }).mockImplementation(async (prompt: string) => {
      if (prompt.includes('Inspect preserved work')) {
        const missingId = taskId;
        await delegate();
        await retain();
        taskId = missingId;
        return { success: true };
      }
      expect(prompt).toContain('unavailable');
      await expect(call('remote_cli_integrate', { taskId, action: 'inspect' })).rejects.toThrow('Worker artifact not found');
      return { success: true };
    });
    await run();
    expect(main.execute).toHaveBeenCalledTimes(3);
    expect(response()).toMatchObject({ success: false, error: expect.stringContaining('incomplete after 2 rounds') });
    await expect(fs.stat(artifactPath())).rejects.toMatchObject({ code: 'ENOENT' });
    expect(workerExecutions).toBe(1);
    main.execute.mockClear();
    await handler.handleMessage(message('later', 'Inspect preserved work'));
    expect(main.execute).toHaveBeenCalledTimes(3);
    expect(main.execute.mock.calls[1][0]).toContain('stored-worker');
    expect(response('later')).toMatchObject({ success: false, error: expect.stringContaining('incomplete after 2 rounds') });
    expect(workerExecutions).toBe(2);
    expect(await fs.readFile(path.join(fixture.root, 'source.txt'), 'utf8')).toBe('first\nsecond\nthird\n');
  });

  // Capture/result collection and inspect/disposition are separate serial Git lifecycles.
  // Retain also validates a fresh checkpoint and reclaims the real worker checkout.
  it.each(['apply', 'retain'])('finishes after a durable %s without replaying the request or attachments', async action => {
    const startedAt = performance.now();
    const phase = async <T>(name: string, operation: () => Promise<T>): Promise<T> => {
      const started = performance.now();
      const log = (event: 'start' | 'complete' | 'failed') => console.info('[Closeout phase]', JSON.stringify({
        action, phase: name, event, elapsedMs: Math.round(performance.now() - startedAt),
        durationMs: Math.round(performance.now() - started),
      }));
      // Emit before awaiting so a native CI timeout identifies the last entered phase.
      // Fixed labels/timings only: no paths, IDs, request bodies or raw errors.
      log('start');
      try {
        const result = await operation();
        log('complete');
        return result;
      } catch (error) {
        log('failed');
        throw error;
      }
    };
    const workspaces = ((handler as any).delegation as DelegationManager).workspaceManager;
    const prepare = workspaces.prepare.bind(workspaces), collect = workspaces.collect.bind(workspaces);
    const integrate = workspaces.integrate.bind(workspaces), reclaim = workspaces.reclaim.bind(workspaces);
    vi.spyOn(workspaces, 'prepare').mockImplementation((...args) => phase('prepare', () => prepare(...args)));
    vi.spyOn(workspaces, 'collect').mockImplementation((...args) => phase('capture', () => collect(...args)));
    vi.spyOn(workspaces, 'reclaim').mockImplementation((...args) => phase('reclaim', () => reclaim(...args)));
    vi.spyOn(workspaces, 'integrate').mockImplementation((...args) =>
      phase(args[2] === 'inspect' ? 'inspect' : action, () => integrate(...args)));
    main.execute.mockImplementationOnce(async (prompt: string, options: ExecuteOptions) => {
      expect(prompt).toContain(taskId);
      expect(prompt).not.toContain('Original task');
      expect(options.attachments).toBeUndefined();
      expect(response()).toBeUndefined();
      expect(pool.isThreadBusy(threads.getDefaultThread().id)).toBe(true);
      const view = await call('remote_cli_integrate', { taskId, action: 'inspect' });
      await call('remote_cli_integrate', { taskId, action, expectedRevision: view.revision });
      return { success: true };
    });
    await phase('request', () => handler.handleMessage({ ...message('parent', 'Original task'),
      attachments: [{ type: 'image', data: 'aW1hZ2U=', mimeType: 'image/png' }] }));
    expect(main.execute).toHaveBeenCalledTimes(2);
    expect(workerExecutions).toBe(1);
    expect(response(), response()?.error).toMatchObject({ success: true });
    expect(await artifact()).toMatchObject({ disposition: action === 'apply' ? 'applied' : 'retained' });
    expect(await fs.readFile(path.join(fixture.root, 'source.txt'), 'utf8')).toBe(action === 'apply' ? 'worker change\n' : 'first\nsecond\nthird\n');
  }, 2 * 30_000);

  it('does not require a model decision for a verified no-change artifact', async () => {
    const nativeProbe = vi.spyOn(childProcess, 'execFileSync').mockImplementation(() => {
      throw Object.assign(new Error('Synthetic native boot provider timeout'), { code: 'ETIMEDOUT' });
    });
    workerWork = async () => ({ success: true, output: 'Review only' });
    await run();
    expect(workerExecutions).toBe(1);
    expect(nativeProbe).not.toHaveBeenCalled();
    expect(main.execute).toHaveBeenCalledOnce();
    expect(response()).toMatchObject({ success: true });
    expect(await artifact()).toMatchObject({ disposition: 'applied' });
  });

  it('recognizes output ancestry before requesting any extra model turn', async () => {
    main.execute.mockReset().mockImplementationOnce(async () => {
      await delegate();
      await runGit(fixture.root, ['merge', '--ff-only', (await artifact()).output]);
      return { success: true };
    });
    await run();
    expect(main.execute).toHaveBeenCalledOnce();
    expect(response()).toMatchObject({ success: true });
    expect(await artifact()).toMatchObject({ disposition: 'applied', deliveredAtHead: await gitText(fixture.root, ['rev-parse', 'HEAD']) });
  });

  it('rereads durable disposition rather than the cached pending result', async () => {
    main.execute.mockReset().mockImplementationOnce(async () => {
      await delegate();
      const manager = new DelegatedWorkspaceManager();
      const owner = { threadId: threads.getDefaultThread().id, cwd: fixture.root, workspaceGeneration: 0 };
      const view = await manager.integrate(owner, taskId, 'inspect', undefined) as { revision: string };
      await manager.integrate(owner, taskId, 'retain', view.revision);
      return { success: true };
    });
    await run();
    expect(main.execute).toHaveBeenCalledOnce();
    expect(response()).toMatchObject({ success: true });
  });

  it.each(['missing', 'corrupt', 'foreign', 'changed-ref', 'blocked'])('keeps a %s receipt unresolved despite a cached applied result', async fault => {
    workerWork = async () => ({ success: true, output: 'No changes' });
    main.execute.mockReset().mockImplementationOnce(async () => {
      await delegate();
      const saved = await artifact();
      if (fault === 'missing') await fs.rm(artifactPath());
      if (fault === 'corrupt') await fs.writeFile(artifactPath(), '{');
      if (fault === 'foreign') await fs.writeFile(artifactPath(), JSON.stringify({ ...saved, threadId: 'another-owner' }));
      if (fault === 'changed-ref') await runGit(fixture.root, ['update-ref', `refs/remote-cli/artifacts/${taskId}`, fixture.head]);
      if (fault === 'blocked') {
        const laneFile = path.join(fixture.directory, '.remote-cli', 'delegation-workspaces', 'lanes', `${saved.laneId}.json`);
        const lane = JSON.parse(await fs.readFile(laneFile, 'utf8'));
        await fs.writeFile(laneFile, JSON.stringify({ ...lane, blocked: true }));
      }
      return { success: true };
    }).mockResolvedValue({ success: true });
    const hold = holdWait();
    const active = run();
    await enterWait(hold.waiting, active);
    expect(main.execute.mock.calls[1][0]).toContain('unavailable');
    expect(response()).toBeUndefined();
    expect(workerExecutions).toBe(1);
    await handler.handleMessage(message('abort', '/abort'));
    await active;
    expect(main.execute).toHaveBeenCalledTimes(2);
    expect(response()).toMatchObject({ success: false });
  });

  it.each([false, true])('reports a preserved checkout once and finishes other actionable artifacts (mixed=%s)', async mixed => {
    let heldId = '';
    let otherId = '';
    let laneFile = '';
    const wait = vi.spyOn(closeout, 'waitForArtifactCloseout').mockRejectedValue(new Error('Unexpected retry'));
    main.execute.mockReset().mockImplementationOnce(async () => {
      heldId = await delegate();
      const saved = await artifact(heldId);
      if (mixed) otherId = await delegate();
      laneFile = path.join(fixture.directory, '.remote-cli', 'delegation-workspaces', 'lanes', saved.laneId + '.json');
      const lane = JSON.parse(await fs.readFile(laneFile, 'utf8'));
      await fs.rm(artifactPath(heldId));
      await fs.writeFile(laneFile, JSON.stringify({ ...lane, blocked: true,
        cleanup: { reason: 'preserved-for-recovery', attempts: 1, retryable: false, updatedAt: Date.now() } }));
      return { success: true };
    }).mockImplementationOnce(async (prompt: string) => {
      expect(mixed).toBe(true);
      expect(prompt).toContain(otherId);
      expect(prompt).not.toContain(heldId);
      await retain(otherId);
      return { success: true };
    });
    await run();
    expect(wait).not.toHaveBeenCalled();
    expect(response()).toMatchObject({ success: false, error: expect.stringContaining(heldId) });
    expect(main.execute).toHaveBeenCalledTimes(mixed ? 2 : 1);
    expect(workerExecutions).toBe(mixed ? 2 : 1);
    expect(JSON.parse(await fs.readFile(laneFile, 'utf8')).cleanup.reason).toBe('preserved-for-recovery');
    await expect(fs.stat(artifactPath(heldId))).rejects.toMatchObject({ code: 'ENOENT' });
    if (mixed) expect(await artifact(otherId)).toMatchObject({ disposition: 'retained' });
    expect(pool.isThreadBusy(threads.getDefaultThread().id)).toBe(false);
    main.execute.mockReset().mockResolvedValue({ success: true, output: 'Follow-up answer' });
    await handler.handleMessage(message('follow-up', 'Continue the conversation'));
    expect(response('follow-up')).toMatchObject({ success: true });
    expect(main.execute).toHaveBeenCalledOnce();
  });

  it('settles an unavailable failed-worker obligation after actual disposal without perpetual model rounds', async () => {
    vi.spyOn(DelegatedWorkspaceManager.prototype, 'collect').mockRejectedValue(new Error('Fixture storage failure'));
    const wait = vi.spyOn(closeout, 'waitForArtifactCloseout').mockRejectedValue(new Error('Unexpected closeout retry'));
    await run();
    expect(workerExecutions).toBe(1);
    expect(main.execute).toHaveBeenCalledOnce();
    expect(wait).not.toHaveBeenCalled();
    if (process.platform === 'linux') {
      expect(response()).toMatchObject({ success: true });
      const record = JSON.parse(await fs.readFile(path.join(fixture.directory, '.remote-cli', 'delegation', `${taskId}.json`), 'utf8'));
      expect(record.state).toBe('failed'); expect(record.error).toContain('Failed worker contents were discarded');
      expect(await fs.readFile(path.join(fixture.root, 'source.txt'), 'utf8')).toBe('first\nsecond\nthird\n');
      await handler.handleMessage(message('after-failure', 'Another ordinary request'));
      expect(main.execute).toHaveBeenCalledTimes(2); expect(workerExecutions).toBe(1);
      expect(socket.send.mock.calls.map(([value]: any[]) => value).find((value: any) => value.type === 'response' && value.messageId === 'after-failure'))
        .toMatchObject({ success: true });
    } else {
      expect(response()).toMatchObject({ success: false, error: expect.stringContaining('manual recovery') });
      expect(response().error).toContain(taskId);
    }
  });

  it('retains verified failed worker edits without an extra model round or automatic application', async () => {
    workerWork = async cwd => {
      await fs.writeFile(path.join(cwd, 'source.txt'), 'partial failed work\n');
      return { success: false, error: 'Fixture failure' };
    };
    await run();
    expect(main.execute).toHaveBeenCalledOnce();
    expect(response()).toMatchObject({ success: true });
    expect(await artifact()).toMatchObject({ successful: false, disposition: 'retained' });
    expect(await fs.readFile(path.join(fixture.root, 'source.txt'), 'utf8')).toBe('first\nsecond\nthird\n');
  });

  describe('Feishu recovery after both worker and coordinator throw', () => {
    let threadId: string;
    let card: { laneId: string; generation: number };
    let ownerNotice: string;

    beforeEach(async () => {
      threadId = (await threads.createThread('review', fixture.root)).id;
      await handler.handleMessage({ type: 'binding_confirm', data: { success: true,
        capabilities: { delegationProgress: true, workerContextReset: true } } } as any);
      workerWork = async cwd => {
        await fs.writeFile(path.join(cwd, 'source.txt'), 'partial worker edit\n');
        throw new Error('Fixture worker stopped');
      };
      main.execute.mockReset().mockImplementationOnce(async () => {
        await delegate();
        throw new Error('Fixture coordinator stopped');
      });
      await handler.handleMessage({ ...message('parent', 'Prepare a change'), threadId });
      const replies = frames('parent');
      expect(response()).toMatchObject({ success: false, error: 'Fixture coordinator stopped',
        openId: 'fixture-owner', threadId });
      const terminal = replies.find((frame: any) => frame.delegationProgress?.phase === 'failed');
      expect(terminal).toMatchObject({ type: 'stream', streamType: 'delegation_progress',
        openId: 'fixture-owner', threadId, delegationProgress: { taskId, error: 'Fixture worker stopped',
          workerContext: { laneId: expect.any(String), generation: expect.any(Number) } } });
      card = terminal.delegationProgress.workerContext;
      expect(await artifact()).toMatchObject({ successful: false, disposition: 'retained', threadId, laneId: card.laneId });
      const ownerReplies = replies.filter((frame: any) => frame.openId === 'fixture-owner' && frame.threadId === threadId);
      ownerNotice = ownerReplies.flatMap((frame: any) => [frame.chunk, frame.output, frame.error,
        frame.delegationProgress?.summary, frame.delegationProgress?.error]).filter(Boolean).join('\n');
      expect(ownerNotice).toContain(taskId);
      expect(ownerNotice).toContain('Fixture worker stopped');
    });

    it('tells the owner that the partial changes were retained and accepts ordinary chat immediately', async () => {
      expect(ownerNotice).toMatch(/(?:retained|preserved|kept|saved)/i);
      expect(ownerNotice).toContain('inspect this task in the same thread');
      main.execute.mockResolvedValueOnce({ success: true, output: 'Follow-up answer' });
      await handler.handleMessage({ ...message('follow-up', 'Continue the conversation'), threadId });
      expect(response('follow-up')).toMatchObject({ success: true, openId: 'fixture-owner', threadId });
      expect(main.execute.mock.lastCall[0]).toContain('Continue the conversation');
      expect(main.resetContext).not.toHaveBeenCalled();
      expect(workerExecutions).toBe(1);
      expect(await artifact()).toMatchObject({ threadId, disposition: 'retained' });
    });

    it('clears only the addressed Worker card and keeps its partial output available on the next request', async () => {
      const clear = (id: string, target: string) => handler.handleMessage({
        type: 'worker_context_reset', messageId: id, threadId: target, ...card, timestamp: Date.now(),
      } as any);
      const lanePath = path.join(fixture.directory, '.remote-cli', 'delegation-workers', card.laneId + '.json');
      const readLane = async () => JSON.parse(await fs.readFile(lanePath, 'utf8'));
      const before = await readLane();
      await clear('wrong-thread', threads.getDefaultThread().id);
      expect(frames('wrong-thread')).toEqual([expect.objectContaining({ type: 'worker_context_reset_result',
        success: false, error: 'This Worker card has expired. Use the latest Worker card.' })]);
      expect(await readLane()).toEqual(before);
      await clear('owner-clear', threadId);
      expect(frames('owner-clear')).toEqual([expect.objectContaining({ type: 'worker_context_reset_result', success: true })]);
      expect(await readLane()).toMatchObject({ threadId, contextGeneration: card.generation + 1,
        lastClearedGeneration: card.generation });
      expect(main.resetContext).not.toHaveBeenCalled();
      main.execute.mockImplementationOnce(async (_prompt: string, options: ExecuteOptions) => {
        const view = await call('remote_cli_integrate', { taskId, action: 'inspect' });
        options.onStream?.(`Worker output: ${view.disposition} (${view.taskId})`);
        return { success: true };
      });
      await handler.handleMessage({ ...message('follow-up', `Check the saved output for ${taskId}`), threadId });
      expect(response('follow-up')).toMatchObject({ success: true, openId: 'fixture-owner', threadId });
      expect(frames('follow-up')).toContainEqual(expect.objectContaining({ streamType: 'text', openId: 'fixture-owner',
        threadId, chunk: `Worker output: retained (${taskId})` }));
      expect(workerExecutions).toBe(1);
      const saved = await artifact();
      expect(await gitText(fixture.root, ['show', `${saved.output}:source.txt`])).toBe('partial worker edit');
      expect(await fs.readFile(path.join(fixture.root, 'source.txt'), 'utf8')).toBe('first\nsecond\nthird\n');
    });
  });

  it('keeps the request launch budget across closeout rounds and new workers', async () => {
    vi.spyOn(closeout, 'waitForArtifactCloseout').mockResolvedValue(undefined);
    const ids: string[] = [];
    main.execute.mockReset().mockImplementation(async (prompt: string) => {
      if (workerExecutions) {
        expect(prompt).toContain('Fixture worker result');
        expect(prompt).toContain('artifact closeout');
      }
      if (!ids.length) {
        for (let i = 0; i < DELEGATION_LIMITS.launches; i++) ids.push(await delegate(false));
      }
      else {
        await expect(delegate(false)).rejects.toThrow('Delegated task limit reached');
        for (const id of ids) await retain(id);
      }
      return { success: true };
    });
    await run();
    expect(main.execute).toHaveBeenCalledTimes(2);
    expect(workerExecutions).toBe(DELEGATION_LIMITS.launches);
    expect(response()).toMatchObject({ success: true });
    expect(main.configureDelegation).toHaveBeenCalledOnce();
    for (const id of ids) expect(await artifact(id)).toMatchObject({ disposition: 'retained' });
  }, (DELEGATION_LIMITS.launches + 1) * 30000);

  it('does not reset the closeout limit when each round launches another worker', async () => {
    vi.spyOn(closeout, 'waitForArtifactCloseout').mockResolvedValue(undefined);
    const ids: string[] = [];
    main.execute.mockReset().mockImplementation(async () => {
      ids.push(await delegate());
      return { success: true };
    });
    await run();
    expect(main.execute).toHaveBeenCalledTimes(3);
    expect(workerExecutions).toBe(3);
    expect(response()).toMatchObject({ success: false, error: expect.stringContaining('incomplete after 2 rounds') });
    for (const id of ids) expect(await artifact(id)).toMatchObject({ disposition: 'pending' });
  });

  it('preserves compact retry semantics without consuming another closeout round', async () => {
    main.compactWhenFull = vi.fn(async () => ({ success: true }));
    main.execute.mockResolvedValueOnce({ success: false, error: 'Prompt too long' })
      .mockImplementationOnce(async () => ({ success: true }))
      .mockImplementationOnce(async () => { await retain(); return { success: true }; });
    await run();
    expect(main.execute).toHaveBeenCalledTimes(4);
    expect(main.compactWhenFull).toHaveBeenCalledOnce();
    expect(main.execute.mock.calls[1][0]).toBe(main.execute.mock.calls[2][0]);
    expect(main.execute.mock.calls[3][0]).toContain('closeout round 2');
    expect(response()).toMatchObject({ success: true });
    expect(workerExecutions).toBe(1);
  });

  it('preserves model recovery within the same closeout prompt and admission scope', async () => {
    const threadId = threads.getDefaultThread().id;
    await threads.updateThread(threadId, { models: { codex: 'synthetic-unavailable-model' } });
    main.clearModel = vi.fn(async () => undefined);
    main.execute.mockResolvedValueOnce({ success: false, error: 'Unknown Codex model' })
      .mockImplementationOnce(async () => { await retain(); return { success: true }; });
    await run();
    expect(main.execute).toHaveBeenCalledTimes(3);
    expect(main.execute.mock.calls[1][0]).toBe(main.execute.mock.calls[2][0]);
    expect(main.execute.mock.calls[2][1].attachments).toBeUndefined();
    expect(main.clearModel).toHaveBeenCalledOnce();
    expect(threads.getThread(threadId)?.models?.codex).toBeUndefined();
    expect(workerExecutions).toBe(1);
    expect(response()).toMatchObject({ success: true });
  });

  it.each(['abort', 'shutdown', 'clear'])('cancels repeated unchanged closeout during backoff on %s', async action => {
    const hold = holdWait();
    const active = run();
    expect(await enterWait(hold.waiting, active)).toBe(1000);
    expect(hold.spy.mock.calls.map(([delay]) => delay)).toEqual([1000]);
    expect(main.execute).toHaveBeenCalledTimes(2);
    expect(response()).toBeUndefined();
    const threadId = threads.getDefaultThread().id;
    expect(pool.isThreadBusy(threadId)).toBe(true);
    expect((handler as any).activeThreadOperations.get(threadId).messageId).toBe('parent');
    expect(await artifact()).toMatchObject({ disposition: 'pending' });
    expect(JSON.stringify(socket.send.mock.calls)).toContain('Continuing in 1s; use /abort to stop.');
    if (action === 'abort') {
      await handler.handleMessage(message('queued', 'Synthetic queued request'));
      const confirmation = socket.send.mock.calls.map(([value]: any[]) => value)
        .find((value: any) => value.messageId === 'queued' && value.queueConfirmation)?.queueConfirmation;
      expect(confirmation).toBeDefined();
      await handler.handleMessage(message('confirm', `/queue confirm ${confirmation.id}`));
      expect((handler as any).threadQueues.get(threadId)).toHaveLength(1);
      expect(main.execute).toHaveBeenCalledTimes(2);
      expect(response()).toBeUndefined();
    }
    // The bridge is retired while waiting; it must not admit work between turns.
    await expect(call('remote_cli_delegate', { backend: 'claude', objective: 'Must not run' })).rejects.toThrow();
    if (action === 'shutdown') await handler.destroy();
    else await handler.handleMessage(message('cancel', action === 'clear' ? '/clear' : '/abort'));
    await active;
    expect(hold.spy.mock.calls[0][1]?.aborted).toBe(true);
    expect(main.execute).toHaveBeenCalledTimes(2);
    expect(workerExecutions).toBe(1);
    expect(response()).toMatchObject({ success: false });
    expect(await artifact()).toMatchObject({ disposition: 'pending' });
    expect(await gitText(fixture.root, ['rev-parse', 'HEAD'])).toBe(fixture.head);
    expect((handler as any).activeThreadOperations.size).toBe(0);
    expect((handler as any).coordinatorPreparations.size).toBe(0);
    expect((handler as any).pausedQueues.size).toBe(0);
    expect((handler as any).threadQueues.size).toBe(0);
  });

  it('rechecks a disposition resolved during backoff without an extra model turn', async () => {
    vi.spyOn(closeout, 'waitForArtifactCloseout').mockImplementationOnce(async () => {
      expect(response()).toBeUndefined();
      const manager = new DelegatedWorkspaceManager();
      const owner = { threadId: threads.getDefaultThread().id, cwd: fixture.root, workspaceGeneration: 0 };
      const view = await manager.integrate(owner, taskId, 'inspect', undefined) as { revision: string };
      await manager.integrate(owner, taskId, 'retain', view.revision);
    });
    await run();
    expect(main.execute).toHaveBeenCalledTimes(2);
    expect(workerExecutions).toBe(1);
    expect(response()).toMatchObject({ success: true });
    expect(await artifact()).toMatchObject({ disposition: 'retained' });
  });

  it('lets the original user retain pending work in a new request after coordinator closeout fails', async () => {
    const threadId = threads.getDefaultThread().id;
    main.execute.mockResolvedValueOnce({ success: false, error: 'Fixture coordinator failure' });
    await run();
    expect(main.execute).toHaveBeenCalledTimes(2);
    expect(response()).toMatchObject({ success: false, error: 'Fixture coordinator failure', openId: 'fixture-owner', threadId });
    expect(await artifact()).toMatchObject({ disposition: 'pending' });
    const request = 'Keep the previous worker changes without applying them.';
    main.execute.mockImplementationOnce(async (_prompt: string, options: ExecuteOptions) => {
      await expect(call('remote_cli_result', { taskId, waitSeconds: 0 })).rejects.toThrow('Task does not belong to this parent request');
      const result = await retain(taskId);
      options.onStream?.(`Worker output: ${result.disposition} (${result.taskId})`);
      return { success: true };
    });
    await handler.handleMessage({ ...message('keep', request), threadId });
    expect(main.execute.mock.lastCall?.[0]).toContain(request);
    expect(response('keep')).toMatchObject({ success: true, threadId, openId: 'fixture-owner' });
    expect(frames('keep')).toContainEqual(expect.objectContaining({ streamType: 'text', threadId, openId: 'fixture-owner',
      chunk: `Worker output: retained (${taskId})` }));
    expect(await artifact()).toMatchObject({ disposition: 'retained', threadId });
    expect(await fs.readFile(path.join(fixture.root, 'source.txt'), 'utf8')).toBe('first\nsecond\nthird\n');
    expect(main.execute).toHaveBeenCalledTimes(3);
    expect(workerExecutions).toBe(1);
  });

  it.each(['abort', 'shutdown'])('stops closeout on %s and keeps pending artifacts', async action => {
    let finish!: (value: ExecuteResult) => void;
    main.execute.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    main.abort.mockImplementation(async () => { finish({ success: true }); return true; });
    main.destroy.mockImplementation(async () => { finish({ success: true }); });
    const active = run();
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'), { timeout: 10_000 });
    if (action === 'abort') await handler.handleMessage(message('abort', '/abort'));
    else await handler.destroy();
    await active;
    expect(main.execute).toHaveBeenCalledTimes(2);
    expect(response()).not.toMatchObject({ success: true });
    expect(await artifact()).toMatchObject({ disposition: 'pending' });
  });
});
