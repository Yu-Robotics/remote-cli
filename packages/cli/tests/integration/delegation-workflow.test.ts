import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import childProcess from 'child_process';
import { MessageHandler } from '../../src/client/MessageHandler';
import { ThreadManager } from '../../src/thread/ThreadManager';
import { isDelegationEnabled } from '../../src/thread/DelegationSettings';
import { ThreadExecutorPool } from '../../src/thread/ThreadExecutorPool';
import { DirectoryGuard } from '../../src/security/DirectoryGuard';
import { DelegationManager } from '../../src/delegation/DelegationManager';
import { BackendRegistry } from '../../src/delegation/BackendRegistry';
import type { DelegationConnection } from '../../src/delegation/contract';
import type { ExecuteOptions, ExecuteResult } from '../../src/executor/IExecutor';

vi.mock('../../src/delegation/OwnershipRuntime', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/delegation/OwnershipRuntime')>();
  const { syntheticOwnershipRuntime } = await import('../delegation/syntheticOwnershipRuntime');
  return syntheticOwnershipRuntime(actual);
});

function signal<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

// Deadlines bound observation, not the underlying filesystem or request work.
// Keep admitted work alive until teardown releases fake executors and drains it.
function fixturePhases() {
  const pending = new Set<Promise<unknown>>();
  const releases = new Set<() => void>();
  let closing = false;
  const track = <T>(action: () => Promise<T>): Promise<T> => {
    if (closing) return Promise.reject(new Error('Fixture is draining; no new phase may start'));
    const work = Promise.resolve().then(() => {
      if (closing) throw new Error('Fixture is draining; no new phase may start');
      return action();
    });
    pending.add(work);
    void work.then(() => pending.delete(work), () => pending.delete(work));
    return work;
  };
  const beginDrain = () => {
    closing = true;
    for (const release of releases) release();
    releases.clear();
  };
  const run = async <T>(name: string, action: () => Promise<T>, timeoutMs = 30_000): Promise<T> => {
    const work = track(action);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([work, new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Integration phase exceeded ${timeoutMs / 1000} seconds: ${name}`));
          beginDrain();
        }, timeoutMs);
      })]);
    } finally { clearTimeout(timer); }
  };
  return {
    track, run, beginDrain,
    releaseOnDrain(release: () => void) {
      if (closing) release();
      else releases.add(release);
    },
    wait<T>(name: string, ready: Promise<T>, active: Promise<unknown>, failure?: () => string | undefined): Promise<T> {
      return run(name, () => Promise.race([ready, active.then(() => {
        const error = failure?.();
        throw new Error(`Request completed before integration phase: ${name}${error ? `: ${error}` : ''}`);
      })]));
    },
    async drain() {
      beginDrain();
      while (pending.size) await Promise.allSettled([...pending]);
    },
  };
}

describe('delegation in the existing thread workflow', () => {
  let home: string;
  let threads: ThreadManager;
  let pool: ThreadExecutorPool;
  let handler: MessageHandler;
  let main: any;
  let worker: any;
  let socket: any;
  let otherExecutors: Map<string, any>;
  let connection: DelegationConnection | undefined;
  let callCounter = 0;
  let phases: ReturnType<typeof fixturePhases>;
  let sentListeners: Set<(value: any) => void>;

  const call = (name: string, args: Record<string, unknown> = {}) => phases.track(async () => {
    const response = await fetch(connection!.url, { method: 'POST',
      headers: { authorization: `Bearer ${connection!.token}` },
      body: JSON.stringify({ name, args, callId: `call-${++callCounter}` }) });
    const result = await response.json() as any;
    if (!response.ok) throw new Error(result.error);
    return result;
  });
  const trackRequests = (value: MessageHandler): MessageHandler => {
    const handle = value.handleMessage.bind(value);
    vi.spyOn(value, 'handleMessage').mockImplementation(request => phases.track(() => handle(request)));
    return value;
  };
  const heldResult = (enter: (finish: (result: ExecuteResult) => void) => void) => phases.track(() =>
    new Promise<ExecuteResult>(resolve => {
      phases.releaseOnDrain(() => resolve({ success: false, error: 'Fixture drained' }));
      enter(resolve);
    }));

  beforeEach(async () => {
    phases = fixturePhases();
    // Use the same native canonicalization as durable queue ownership checks.
    home = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'delegation-workflow-')));
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    threads = await ThreadManager.initialize(home);
    await threads.updateThread(threads.getDefaultThread().id, { workingDirectory: home });
    connection = undefined; callCounter = 0;
    main = { isProcessRunning: () => true, waitForExit: vi.fn(async () => undefined), execute: vi.fn(async () => ({ success: true, output: 'answer' })),
      configureDelegation: vi.fn(async value => { connection = value; }),
      abort: vi.fn(async () => true), destroy: vi.fn(async () => undefined), resetContext: vi.fn(),
      setWorkingDirectory: vi.fn(async () => undefined), getCurrentWorkingDirectory: () => home };
    worker = { execute: vi.fn(async () => ({ success: true, output: 'child answer' })),
      abort: vi.fn(async () => true), destroy: vi.fn(async () => undefined), waitForExit: vi.fn(async () => undefined), deleteThreadData: vi.fn(async () => undefined),
      resetContext: vi.fn(), setWorkingDirectory: vi.fn(), getCurrentWorkingDirectory: () => home };
    const guard = new DirectoryGuard([home]);
    const config: any = { get: vi.fn(key => key === 'executor' ? { type: 'codex' } : undefined),
      getAll: () => ({}), has: () => true, getConfigDir: () => home };
    otherExecutors = new Map();
    pool = new ThreadExecutorPool(threads, guard, { type: 'codex' }, (_guard, _config, _cwd, id) => otherExecutors.get(id!) ?? main);
    sentListeners = new Set();
    socket = { send: vi.fn(value => { for (const listener of sentListeners) listener(value); }),
      trackTask: vi.fn(), hasPendingTaskResults: () => false, isConnected: () => true };
    handler = trackRequests(new MessageHandler(socket, pool, threads, guard, config));
    (handler as any).delegation = new DelegationManager(guard, () => worker, new BackendRegistry(async () => 'test 1.0'));
  });

  afterEach(async () => {
    phases.beginDrain();
    try { await handler?.destroy(); }
    finally {
      try { await phases.drain(); }
      finally { vi.restoreAllMocks(); vi.unstubAllEnvs(); }
    }
    await fs.promises.rm(home, { recursive: true, force: true });
  });

  const message = (id: string, content: string) => ({ type: 'command' as const, messageId: id, content, openId: 'owner', timestamp: Date.now() });
  const responseFor = (id: string) => socket.send.mock.calls.map(([value]: any[]) => value).reverse().find((value: any) => value.type === 'response' && value.messageId === id);
  const observe = <T>(name: string, ready: Promise<T>, active: Promise<unknown>) =>
    phases.wait(name, ready, active, () => responseFor('parent')?.error);
  const sent = (matches: (value: any) => boolean): Promise<void> => {
    const ready = signal();
    const listener = (value: any) => {
      if (matches(value)) { sentListeners.delete(listener); ready.resolve(); }
    };
    sentListeners.add(listener);
    for (const [value] of socket.send.mock.calls) listener(value);
    phases.releaseOnDrain(() => { sentListeners.delete(listener); ready.resolve(); });
    return ready.promise;
  };

  it('launches and collects a fake worker when native boot discovery is unavailable', async () => {
    const nativeProbe = vi.spyOn(childProcess, 'execFileSync').mockImplementation(() => {
      throw Object.assign(new Error('Synthetic native boot provider timeout'), { code: 'ETIMEDOUT' });
    });
    main.execute.mockImplementationOnce(async () => {
      const task = await call('remote_cli_delegate', { backend: 'claude', objective: 'Synthetic review' });
      expect(await call('remote_cli_result', { taskId: task.taskId })).toMatchObject({ state: 'succeeded' });
      return { success: true };
    });
    await handler.handleMessage(message('no-native-boot', 'Review the fixture'));
    expect(responseFor('no-native-boot')).toMatchObject({ success: true });
    expect(worker.execute).toHaveBeenCalledOnce();
    expect(nativeProbe).not.toHaveBeenCalled();
  });

  it('makes default-on tools available on new and restored threads without automatically launching workers', async () => {
    const newThread = await threads.createThread('new-thread', home);
    const fresh = { ...main, execute: vi.fn(async () => ({ success: true })), configureDelegation: vi.fn() };
    otherExecutors.set(newThread.id, fresh);
    // Reload an existing thread whose stored metadata has never contained this preference.
    await handler.destroy();
    threads = await ThreadManager.initialize(home);
    const guard = new DirectoryGuard([home]);
    const config: any = { get: () => ({ type: 'codex' }), getAll: () => ({}), has: () => true, getConfigDir: () => home };
    pool = new ThreadExecutorPool(threads, guard, { type: 'codex' }, (_guard, _config, _cwd, id) => otherExecutors.get(id!) ?? main);
    handler = trackRequests(new MessageHandler(socket, pool, threads, guard, config));
    (handler as any).delegation = new DelegationManager(guard, () => worker, new BackendRegistry(async () => 'test 1.0'));
    main.execute.mockImplementationOnce(async () => {
      const discovery = await call('remote_cli_list_backends');
      expect(discovery.backends.some((backend: any) => backend.backend === 'dsh' && backend.worker)).toBe(true);
      return { success: true };
    });

    await handler.handleMessage(message('restored-default', 'Continue my saved conversation'));
    await handler.handleMessage({ ...message('new-default', 'Ordinary new-thread work'), threadId: newThread.id });

    for (const executor of [main, fresh]) {
      expect(executor.configureDelegation).toHaveBeenCalledWith(expect.objectContaining({ url: expect.any(String), token: expect.any(String) }));
      expect(executor.execute).toHaveBeenCalledWith(expect.stringContaining('Remote CLI delegation is enabled'), expect.anything());
    }
    expect(responseFor('restored-default')?.success).toBe(true);
    expect(responseFor('new-default')?.success).toBe(true);
    expect(worker.execute).not.toHaveBeenCalled();
    const saved = await ThreadManager.initialize(home);
    for (const thread of [saved.getDefaultThread(), saved.getThread(newThread.id)!]) {
      expect(thread.delegation).toBeUndefined();
      expect(thread.delegationBackends).toEqual(['codex']);
      expect(isDelegationEnabled(thread)).toBe(true);
    }
  });

  it('allows opting out before the first turn without reconfiguring unused native sessions', async () => {
    main.configureDelegation.mockRejectedValue(new Error('Unused native sessions must not be reconfigured'));
    await handler.handleMessage(message('disable', '/delegation off'));
    await handler.handleMessage(message('ordinary', 'Continue normally'));
    expect(responseFor('disable')?.success).toBe(true);
    expect(responseFor('ordinary')?.success).toBe(true);
    expect(main.execute).toHaveBeenCalledWith('Continue normally', expect.anything());
    expect(main.configureDelegation).not.toHaveBeenCalled();
    expect(worker.execute).not.toHaveBeenCalled();
    expect(threads.getDefaultThread().delegationBackends).toBeUndefined();
    expect((await ThreadManager.initialize(home)).getDefaultThread().delegation).toBe(false);
  });

  it('keeps explicitly disabled requests independent of delegation setup', async () => {
    await threads.updateThread(threads.getDefaultThread().id, { delegation: false });
    main.configureDelegation.mockRejectedValue(new Error('Delegation setup must not run'));
    main.listModels = vi.fn(async () => []);
    main.execute.mockImplementation(async (prompt: string, options: ExecuteOptions) => {
      options.onStream?.(prompt);
      return { success: true };
    });
    await handler.handleMessage(message('first', 'Ordinary request'));
    await handler.handleMessage(message('disable', '/delegation off'));
    await handler.handleMessage(message('models', '/model'));
    await handler.handleMessage(message('second', 'Continue normally'));
    expect(main.execute.mock.calls.map(([prompt]: any[]) => prompt)).toEqual(['Ordinary request', 'Continue normally']);
    expect(main.configureDelegation).not.toHaveBeenCalled();
    expect(worker.execute).not.toHaveBeenCalled();
    expect(responseFor('first')?.success).toBe(true);
    expect(responseFor('disable')?.success).toBe(true);
    expect(responseFor('models')?.success).toBe(true);
    expect(responseFor('second')?.success).toBe(true);
    expect(threads.getDefaultThread().delegationBackends).toBeUndefined();
    expect(fs.existsSync(path.join(home, '.remote-cli', 'delegation'))).toBe(false);
  });

  it('keeps status and context outside a running queued turn and preserves FIFO delivery', async () => {
    const threadId = threads.getDefaultThread().id;
    await threads.updateThread(threadId, { delegation: false });
    const first = signal(), second = signal();
    let finishFirst!: (result: ExecuteResult) => void;
    let finishSecond!: (result: ExecuteResult) => void;
    main.execute.mockImplementationOnce(() => heldResult(resolve => { finishFirst = resolve; first.resolve(); }))
      .mockImplementationOnce(() => heldResult(resolve => { finishSecond = resolve; second.resolve(); }));
    main.getAccountUsage = vi.fn();
    main.getContextUsage = vi.fn();
    const active = handler.handleMessage(message('parent', 'First task'));
    await observe('first task started', first.promise, active);
    for (const id of ['second', 'third']) {
      await handler.handleMessage(message(id, id));
      await handler.handleMessage(message('confirm-' + id, '/queue confirm ' + responseFor(id).queueConfirmation.id));
    }
    finishFirst({ success: true });
    await active;
    await phases.run('second task started', () => second.promise);
    await handler.handleMessage(message('fourth', 'Awaiting a decision'));
    const before = threads.getDefaultThread().lastActiveAt;
    const update = vi.spyOn(threads, 'updateThread');
    for (const command of ['/status', '/context']) {
      await handler.handleMessage({ ...message(command, command), isSlashCommand: true });
      const response = responseFor(command);
      expect(response).toMatchObject({ success: true, threadId, openId: 'owner' });
      expect(response.output).toContain('State: running');
      expect(response.output).toContain('Queue: 1 confirmed, 1 awaiting confirmation');
      expect(response.output).not.toContain('Awaiting a decision');
      expect(pool.getStatus(threadId)).toBe('running');
      expect(socket.trackTask).not.toHaveBeenCalledWith(expect.objectContaining({ messageId: command }));
    }
    expect(update).not.toHaveBeenCalled();
    expect(threads.getDefaultThread().lastActiveAt).toBe(before);
    expect(main.getAccountUsage).not.toHaveBeenCalled();
    expect(main.getContextUsage).not.toHaveBeenCalled();
    expect(main.execute).toHaveBeenCalledTimes(2);
    await handler.handleMessage(message('confirm-fourth', '/queue confirm ' + responseFor('fourth').queueConfirmation.id));
    finishSecond({ success: true });
    await phases.run('queue drained', () => sent(value => value.type === 'response' && value.messageId === 'fourth' && value.success));
    expect(main.execute.mock.calls.map(([prompt]: string[]) => prompt))
      .toEqual(['First task', 'second', 'third', 'Awaiting a decision']);
    expect(socket.send.mock.calls.map(([value]: any[]) => value).filter((v: any) => v.type === 'queue_started')
      .map((v: any) => v.messageId)).toEqual(['second', 'third', 'fourth']);
    expect(responseFor('second').success).toBe(true);
  });

  it('reports each thread delegation setting without initializing delegation', async () => {
    const delegatedThread = await threads.createThread('delegated', home);
    await threads.updateThread(delegatedThread.id, { delegation: true });
    const disabledThread = await threads.createThread('disabled', home);
    await threads.updateThread(disabledThread.id, { delegation: false });
    const delegated = { ...main, execute: vi.fn(), configureDelegation: vi.fn() };
    otherExecutors.set(delegatedThread.id, delegated);
    const discover = vi.spyOn(BackendRegistry.prototype, 'list');
    const begin = vi.spyOn(DelegationManager.prototype, 'begin');

    await handler.handleMessage(message('default-status', '/status'));
    await handler.handleMessage({ ...message('delegated-status', '/status'), threadId: delegatedThread.id });
    await handler.handleMessage({ ...message('disabled-status', '/status'), threadId: disabledThread.id });

    expect(responseFor('default-status')).toMatchObject({ success: true });
    expect(responseFor('default-status').output).toContain('Thread: default');
    expect(responseFor('default-status').output).toContain('Delegation: on (current thread)');
    expect(responseFor('delegated-status')).toMatchObject({ success: true });
    expect(responseFor('delegated-status').output).toContain('Thread: delegated');
    expect(responseFor('delegated-status').output).toContain('Delegation: on (current thread)');
    expect(responseFor('disabled-status').output).toContain('Delegation: off (current thread)');
    expect(discover).not.toHaveBeenCalled();
    expect(begin).not.toHaveBeenCalled();
    expect(main.configureDelegation).not.toHaveBeenCalled();
    expect(delegated.configureDelegation).not.toHaveBeenCalled();
    expect(main.execute).not.toHaveBeenCalled();
    expect(delegated.execute).not.toHaveBeenCalled();
    expect(worker.execute).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(home, '.remote-cli', 'delegation'))).toBe(false);
    const saved = await ThreadManager.initialize(home);
    expect(saved.getDefaultThread().delegation).toBeUndefined();
    expect(saved.getThread(delegatedThread.id)?.delegation).toBe(true);
    expect(saved.getThread(disabledThread.id)?.delegation).toBe(false);
  });

  it('resets persisted worker lanes without changing the preference or direct conversation', async () => {
    const thread = threads.getDefaultThread();
    const delegated = (handler as any).delegation as DelegationManager;
    const acquired = await delegated.laneStore.acquire({
      threadId: thread.id,
      backend: 'codex',
      workingDirectory: home,
      workspaceGeneration: thread.delegationWorkspaceGeneration ?? 0,
    });
    await delegated.laneStore.markRunning(acquired.lane.id);
    await delegated.laneStore.markReady(acquired.lane.id);
    const pointer = path.join(home, '.remote-cli', 'codex-sessions', `${acquired.lane.executorThreadId}.json`);
    await fs.promises.mkdir(path.dirname(pointer), { recursive: true });
    await fs.promises.writeFile(pointer, '{"id":"worker"}');
    // An unrelated reset fence must stay owned by this fixture, not the host home.
    await delegated.nativeSessionDeletions.enqueue('other-parent', 0);
    const fences = await delegated.nativeSessionDeletions.requests();
    expect(fences).toMatchObject([{ threadId: 'other-parent', home: { path: home } }]);

    await handler.handleMessage(message('reset', '/delegation reset codex'));

    expect(responseFor('reset')).toMatchObject({ success: true, output: expect.stringContaining('1 lane removed') });
    await expect(delegated.laneStore.lanesForThread(thread.id, 'codex')).resolves.toEqual([]);
    expect(fs.existsSync(pointer)).toBe(false);
    expect(threads.getDefaultThread().delegation).toBeUndefined();
    expect(isDelegationEnabled(threads.getDefaultThread())).toBe(true);
    expect(main.configureDelegation).not.toHaveBeenCalled();
    expect(await delegated.nativeSessionDeletions.requests()).toEqual(fences);
  });

  it('restores owned cleanup across a CLI restart without touching an unused backend', async () => {
    await handler.handleMessage(message('enable', '/delegation on'));
    await handler.handleMessage(message('managed', 'Use this coordinator'));
    await handler.handleMessage(message('disable', '/delegation off'));
    const restored = await ThreadManager.initialize(home);
    expect(restored.getDefaultThread()).toMatchObject({ delegation: false, delegationBackends: ['codex'] });
    await handler.destroy();
    threads = restored;
    const guard = new DirectoryGuard([home]);
    const config: any = { get: () => ({ type: 'codex' }), getAll: () => ({}), has: () => true, getConfigDir: () => home };
    pool = new ThreadExecutorPool(threads, guard, { type: 'codex' }, () => main);
    handler = trackRequests(new MessageHandler(socket, pool, threads, guard, config));
    main.configureDelegation.mockClear();
    main.listModels = vi.fn(async () => []);
    await handler.handleMessage(message('models', '/model'));
    expect(main.listModels).toHaveBeenCalledOnce();
    expect(main.configureDelegation).toHaveBeenCalledWith(undefined);
    expect(main.configureDelegation.mock.invocationCallOrder[0]).toBeLessThan(main.listModels.mock.invocationCallOrder[0]);
    expect(responseFor('models')?.success).toBe(true);
    await handler.handleMessage(message('restored', 'Resume ordinary work'));
    expect(main.configureDelegation).toHaveBeenCalledWith(undefined);
    expect(main.execute).toHaveBeenLastCalledWith('Resume ordinary work', expect.anything());
    main.configureDelegation.mockClear();
    await pool.switchThreadBackend(threads.getDefaultThread().id, 'pi');
    await handler.handleMessage(message('unused', 'Use another backend normally'));
    expect(main.configureDelegation).not.toHaveBeenCalled();
    expect(responseFor('unused')?.success).toBe(true);
  });

  it('blocks an opted-out thread until the delegated writer releases its workspace', async () => {
    await handler.handleMessage(message('enable', '/delegation on'));
    const ordinaryThread = await threads.createThread('ordinary', home);
    await threads.updateThread(ordinaryThread.id, { delegation: false });
    const ordinary = { ...main, execute: vi.fn(async () => ({ success: true })), configureDelegation: vi.fn() };
    otherExecutors.set(ordinaryThread.id, ordinary);
    let finish!: (result: ExecuteResult) => void;
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    worker.execute.mockImplementationOnce(() => heldResult(resolve => { finish = resolve; entered(); }));
    worker.abort.mockImplementation(async () => { finish?.({ success: false }); return true; });
    main.execute.mockImplementationOnce(async () => {
      const task = await call('remote_cli_delegate', { backend: 'claude', objective: 'Review' });
      await call('remote_cli_result', { taskId: task.taskId });
      return { success: true };
    });
    const active = phases.track(() => handler.handleMessage(message('managed', 'Review')));
    try {
      // Observe the execution phase, not the wall-clock duration of admission.
      await Promise.race([started, active.then(() => { throw new Error('Managed request ended before worker execution'); })]);
      expect(worker.execute).toHaveBeenCalledOnce();
      await handler.handleMessage({ ...message('ordinary', 'Ordinary work'), threadId: ordinaryThread.id });
      expect(responseFor('ordinary')).toMatchObject({ success: false, error: expect.stringContaining('may still write files') });
      expect(ordinary.execute).not.toHaveBeenCalled();
      expect(ordinary.configureDelegation).not.toHaveBeenCalled();
      expect(worker.abort).not.toHaveBeenCalled();
    } finally {
      finish?.({ success: true, output: 'Review complete' });
      await active;
    }
    expect(responseFor('managed')?.success).toBe(true);
    await handler.handleMessage({ ...message('ordinary-retry', 'Ordinary work'), threadId: ordinaryThread.id });
    expect(responseFor('ordinary-retry')?.success).toBe(true);
    expect(ordinary.execute).toHaveBeenCalledWith('Ordinary work', expect.anything());
    expect(ordinary.configureDelegation).not.toHaveBeenCalled();
  });

  it('returns same-backend and cross-backend worker results without reentering the coordinator executor', async () => {
    worker.configureDelegation = vi.fn();
    await handler.handleMessage(message('enable', '/delegation on'));
    expect(responseFor('enable').output).toContain('🤝 **Agent delegation**');
    expect(responseFor('enable').output).toContain('**Backend availability**');
    expect(responseFor('enable').output).toContain('Same-backend workers use independent sessions');
    main.execute.mockImplementationOnce(async () => {
      const discovery = await call('remote_cli_list_backends');
      expect(discovery.backends.find((item: any) => item.backend === 'codex')).toMatchObject({ worker: true, readOnly: false });
      for (const backend of ['codex', 'claude']) {
        const task = await call('remote_cli_delegate', { backend, objective: 'Inspect' });
        const result = await call('remote_cli_result', { taskId: task.taskId });
        expect(result).toMatchObject({ state: 'succeeded', output: 'child answer' });
      }
      return { success: true, output: 'Verified managed worker results' };
    });
    await handler.handleMessage(message('parent', 'Inspect this'));
    expect(responseFor('parent')).toMatchObject({ success: true });
    expect(worker.execute).toHaveBeenCalledTimes(2);
    expect(worker.configureDelegation).not.toHaveBeenCalled();
    expect(main.execute).toHaveBeenCalledOnce();
  });

  it.each((['claude', 'codex'] as const).flatMap(backend => (['configured', 'saved'] as const).map(source => [backend, source] as const)))
  ('keeps the %s coordinator menu and worker discovery consistent with %s sandbox restrictions', async (backend, source) => {
    await handler.destroy();
    const guard = new DirectoryGuard([home]);
    const executorConfig: any = { type: backend === 'claude' ? 'claude-persistent' : backend };
    const sandbox = { mode: 'workspace-write', networkAccess: false };
    if (source === 'configured') executorConfig[backend] = { sandbox };
    else {
      const saved = path.join(home, '.remote-cli', `${backend}-sandbox`, `${threads.getDefaultThread().id}.json`);
      fs.mkdirSync(path.dirname(saved), { recursive: true });
      fs.writeFileSync(saved, JSON.stringify(sandbox));
    }
    const config: any = { get: () => executorConfig, getAll: () => ({}), has: () => true, getConfigDir: () => home };
    pool = new ThreadExecutorPool(threads, guard, executorConfig, () => main);
    handler = trackRequests(new MessageHandler(socket, pool, threads, guard, config));
    (handler as any).delegation = new DelegationManager(guard, () => worker, new BackendRegistry(async () => 'test 1.0'));
    await handler.handleMessage(message('restricted-menu', '/delegation'));
    const menu = responseFor('restricted-menu').output;
    expect(menu).toContain("<text_tag color='blue'>Coordinator</text_tag>");
    expect(menu).not.toContain('Coordinator + Worker');
    expect(menu).not.toContain("<text_tag color='green'>Installed</text_tag>");
    main.execute.mockImplementationOnce(async () => {
      const discovery = await call('remote_cli_list_backends');
      expect(discovery.backends.every((item: any) => !item.worker && !item.readOnly)).toBe(true);
      await expect(call('remote_cli_delegate', { backend, objective: 'Inspect' })).rejects.toThrow('coordinator sandbox is enabled');
      return { success: true };
    });
    await handler.handleMessage(message('restricted-turn', 'Inspect worker eligibility'));
    expect(responseFor('restricted-turn').success).toBe(true);
    expect(worker.execute).not.toHaveBeenCalled();
  });

  it('persists opt-in, returns child progress in the original reply, and drains the next queued message', async () => {
    await handler.handleMessage(message('enable', '/delegation on'));
    expect((await ThreadManager.initialize(home)).getDefaultThread().delegation).toBe(true);
    let finish!: (result: ExecuteResult) => void;
    const started = signal();
    worker.execute.mockImplementationOnce(() => heldResult(resolve => {
      finish = resolve; started.resolve();
    }));
    worker.abort.mockImplementation(async () => { finish?.({ success: false, error: 'Aborted' }); return true; });
    main.execute.mockImplementationOnce(async () => {
      const task = await call('remote_cli_delegate', { backend: 'claude', objective: 'Review' });
      const result = await call('remote_cli_result', { taskId: task.taskId });
      expect(result.output).toBe('review complete');
      return { success: true };
    });
    const active = phases.track(() => handler.handleMessage(message('parent', 'Review this')));
    await observe('worker executing', started.promise, active);
    expect(worker.execute).toHaveBeenCalledOnce();
    await handler.handleMessage(message('next', 'Continue'));
    const confirmation = responseFor('next').queueConfirmation;
    await handler.handleMessage(message('confirm', `/queue confirm ${confirmation.id}`));
    expect(main.execute).toHaveBeenCalledTimes(1);
    finish({ success: true, output: 'review complete' });
    await active;
    await phases.run('next queued response delivered', () => sent(value => value.type === 'response' && value.messageId === 'next' && value.success));
    expect(responseFor('next')?.success).toBe(true);
    expect(main.execute).toHaveBeenCalledTimes(2);
    expect(worker.execute).toHaveBeenCalledTimes(1);
    expect(socket.send.mock.calls.map(([value]: any[]) => value).some((value: any) => value.messageId === 'parent' && value.streamType === 'tool_use')).toBe(true);
    await handler.handleMessage(message('disable', '/delegation off'));
    expect((await ThreadManager.initialize(home)).getDefaultThread().delegation).toBe(false);
    await handler.handleMessage(message('ordinary', 'Ordinary request'));
    expect(main.execute).toHaveBeenLastCalledWith('Ordinary request', expect.anything());
  });

  it('sends child tool progress as nested updates when the Router advertises support', async () => {
    await handler.handleMessage({ type: 'binding_confirm', data: { success: true, capabilities: { delegationProgress: true } } } as any);
    await handler.handleMessage(message('enable', '/delegation on'));
    worker.execute.mockImplementationOnce(async (_prompt: string, options: ExecuteOptions) => {
      options.onToolUse?.({ id: 'inspect-1', name: 'Read', input: { file_path: 'README.md' } });
      options.onToolResult?.({ tool_use_id: 'inspect-1', content: 'complete', is_error: false });
      return { success: true, output: 'Nested review complete' };
    });
    main.execute.mockImplementationOnce(async () => {
      const task = await call('remote_cli_delegate', { backend: 'claude', objective: 'Review the README' });
      await call('remote_cli_result', { taskId: task.taskId });
      return { success: true, output: 'Coordinator conclusion' };
    });

    await handler.handleMessage(message('parent', 'Review this'));

    const progress = socket.send.mock.calls.map(([value]: any[]) => value)
      .filter((value: any) => value.messageId === 'parent' && value.streamType === 'delegation_progress');
    expect(progress.map((value: any) => value.delegationProgress.phase)).toEqual([
      'started', 'tool_use', 'tool_result', 'succeeded',
    ]);
    expect(progress.at(-1)?.delegationProgress).toMatchObject({
      backend: 'claude', summary: 'Nested review complete',
    });
    expect(socket.send.mock.calls.map(([value]: any[]) => value)
      .some((value: any) => value.messageId === 'parent' && value.streamType === 'tool_use')).toBe(false);
  });

  it('enables delegated worker text only after the Router confirms the additive capability', async () => {
    const manager = (handler as any).delegation as DelegationManager;
    const originalBegin = manager.begin.bind(manager);
    const parents: any[] = [];
    vi.spyOn(manager, 'begin').mockImplementation((parent: any) => {
      parents.push(parent);
      return originalBegin(parent);
    });

    await handler.handleMessage({ type: 'binding_confirm', data: { success: true, capabilities: { delegationProgress: true } } } as any);
    await handler.handleMessage(message('enable', '/delegation on'));
    await handler.handleMessage(message('baseline', 'Use a worker'));
    expect(parents.at(-1)?.onProgress).toEqual(expect.any(Function));
    expect(parents.at(-1)?.onTextProgress).toBeUndefined();

    await handler.handleMessage({ type: 'binding_confirm', data: { success: true, capabilities: {
      delegationProgress: true,
      delegationProgressText: true,
    } } } as any);
    await handler.handleMessage(message('latest', 'Use a worker again'));
    const textProgress = parents.at(-1)?.onTextProgress;
    expect(textProgress).toEqual(expect.any(Function));
    expect(textProgress({ taskId: 'worker-1', backend: 'claude', phase: 'text', latestText: 'Worker update' })).toBe(true);
    expect(socket.send.mock.calls.map(([value]: any[]) => value)).toContainEqual(expect.objectContaining({
      messageId: 'latest',
      streamType: 'delegation_progress',
      delegationProgress: expect.objectContaining({ phase: 'text', latestText: 'Worker update' }),
    }));
  });

  it('negotiates worker activity independently of display text and strips it after downgrade', async () => {
    const parents: any[] = [];
    const delegation = (handler as any).delegation as DelegationManager;
    const begin = delegation.begin.bind(delegation);
    vi.spyOn(delegation, 'begin').mockImplementation(parent => { parents.push(parent); return begin(parent); });
    await handler.handleMessage({ type: 'binding_confirm', data: { success: true, capabilities: { activityProgress: true } } } as any);
    await handler.handleMessage(message('main-only', 'Inspect'));
    expect(parents.at(-1).onActivityProgress).toBeUndefined();
    await handler.handleMessage({ type: 'binding_confirm', data: { success: true, capabilities: {
      delegationProgress: true, activityProgress: true,
    } } } as any);
    await handler.handleMessage(message('worker-activity', 'Inspect'));
    expect(parents.at(-1).onTextProgress).toBeUndefined();
    const callback = parents.at(-1).onActivityProgress;
    expect(callback).toEqual(expect.any(Function));
    const progress = { taskId: 'worker-1', backend: 'claude', phase: 'text', activity: { source: 'plan', text: 'Review the behavior' } };
    expect(callback(progress)).toBe(true);
    expect(socket.send.mock.calls.at(-1)[0]).toMatchObject({ messageId: 'worker-activity', streamType: 'delegation_progress', delegationProgress: progress });
    await handler.handleMessage({ type: 'binding_confirm', data: { success: true, capabilities: { delegationProgress: true } } } as any);
    callback({ ...progress, phase: 'tool_use' });
    expect(socket.send.mock.calls.at(-1)[0].delegationProgress.activity).toBeUndefined();
    await handler.handleMessage(message('old-peer', 'Inspect'));
    expect(parents.at(-1).onActivityProgress).toBeUndefined();
  });

  it('resends a child approval after registration and sends the decision only to the child', async () => {
    await handler.handleMessage(message('enable', '/delegation on'));
    await handler.handleMessage({ type: 'binding_confirm', data: { success: true, capabilities: { approvalCards: true } } } as any);
    let finish!: (result: ExecuteResult) => void;
    worker.execute.mockImplementationOnce((_prompt: string, options: ExecuteOptions) => heldResult(resolve => {

      finish = resolve;
      worker.respondToApproval = vi.fn((id: string) => { options.onApprovalResolved?.(id, 'approved'); finish({ success: true }); return true; });
      options.onApprovalRequest?.({ requestId: 'child-approval', kind: 'command', description: 'Write a file', canRemember: false });
    }));
    worker.abort.mockImplementation(async () => { finish?.({ success: false, error: 'Aborted' }); return true; });
    main.respondToApproval = vi.fn();
    main.execute.mockImplementationOnce(async () => {
      const task = await call('remote_cli_delegate', { backend: 'claude', objective: 'Work' });
      await call('remote_cli_result', { taskId: task.taskId });
      return { success: true };
    });
    const active = phases.track(() => handler.handleMessage(message('parent', 'Work')));
    await observe('child approval delivered', sent(value => value.type === 'approval_request'), active);
    expect(socket.send.mock.calls.some(([value]: any[]) => value.type === 'approval_request')).toBe(true);
    await handler.handleMessage({ type: 'binding_confirm', data: { success: true, capabilities: { approvalCards: true } } } as any);
    expect(socket.send.mock.calls.filter(([value]: any[]) => value.type === 'approval_request')).toHaveLength(2);
    await handler.handleMessage({ type: 'approval_response', messageId: 'child-approval', taskMessageId: 'parent',
      threadId: threads.getDefaultThread().id, openId: 'wrong-user', action: 'approve', timestamp: Date.now() } as any);
    expect(worker.respondToApproval).not.toHaveBeenCalled();
    await handler.handleMessage({ type: 'approval_response', messageId: 'child-approval', taskMessageId: 'parent',
      threadId: threads.getDefaultThread().id, openId: 'owner', action: 'remember', timestamp: Date.now() } as any);
    expect(worker.respondToApproval).not.toHaveBeenCalled();
    await handler.handleMessage({ type: 'approval_response', messageId: 'child-approval', taskMessageId: 'parent',
      threadId: threads.getDefaultThread().id, openId: 'owner', action: 'approve', timestamp: Date.now() } as any);
    await active;
    expect(worker.respondToApproval).toHaveBeenCalledWith('child-approval', 'approve');
    expect(main.respondToApproval).not.toHaveBeenCalled();
  });

  it('uses text approval for a delegated worker when an older Router advertises no card capability', async () => {
    await handler.handleMessage({ type: 'binding_confirm', data: { success: true } } as any);
    await handler.handleMessage(message('enable', '/delegation on'));
    let waiting = false;
    let cardSupported: boolean | undefined;
    worker.isWaitingInput = () => waiting;
    worker.execute.mockImplementationOnce((_prompt: string, options: ExecuteOptions) => heldResult(resolve => {
      waiting = true;
      worker.sendInput = vi.fn((input: string) => {
        if (input !== 'yes') return false;
        waiting = false;
        options.onApprovalResolved?.('legacy-approval', 'approved');
        resolve({ success: true, output: 'Approved worker result' });
        return true;
      });
      worker.abort.mockImplementation(async () => { waiting = false; resolve({ success: false }); return true; });
      cardSupported = options.onApprovalRequest?.({ requestId: 'legacy-approval', kind: 'command', description: 'Write a file', canRemember: false });
      if (!cardSupported) options.onStream?.('Approval required: Write a file. Reply yes or no.');
    }));
    main.sendInput = vi.fn();
    main.execute.mockImplementationOnce(async (_prompt: string, options: ExecuteOptions) => {
      const task = await call('remote_cli_delegate', { backend: 'claude', objective: 'Work' });
      const result = await call('remote_cli_result', { taskId: task.taskId });
      options.onStream?.(result.output);
      return { success: true, output: result.output };
    });
    const active = phases.track(() => handler.handleMessage(message('parent', 'Work')));
    await observe('legacy child approval delivered', sent(value =>
      value.type === 'stream' && value.messageId === 'parent' && value.chunk?.includes('Approval required:')), active);
    expect(socket.send.mock.calls.some(([value]: any[]) => value.chunk?.includes('Approval required:'))).toBe(true);
    expect(cardSupported).toBe(false);
    await handler.handleMessage(message('answer', 'yes'));
    await active;
    expect(worker.sendInput).toHaveBeenCalledWith('yes');
    expect(main.sendInput).not.toHaveBeenCalled();
    expect(responseFor('parent')).toMatchObject({ success: true });
    expect(socket.send.mock.calls.some(([value]: any[]) =>
      value.type === 'stream' && value.messageId === 'parent' && value.chunk === 'Approved worker result')).toBe(true);
    expect(socket.send.mock.calls.some(([value]: any[]) => value.type === 'approval_request' || value.type === 'approval_resolved')).toBe(false);
  });

  it('cancels default-enabled children before acknowledging abort and permits the next task', async () => {
    expect(threads.getDefaultThread().delegation).toBeUndefined();
    let finishWorker!: (result: ExecuteResult) => void;
    let finishMain!: (result: ExecuteResult) => void;
    const entered = signal();
    worker.execute.mockImplementationOnce(() => heldResult(resolve => {
      finishWorker = resolve;
    }));
    worker.abort.mockImplementation(async () => { finishWorker({ success: false, error: 'Aborted' }); return true; });
    main.execute.mockImplementationOnce(async () => {
      await call('remote_cli_delegate', { backend: 'pi', objective: 'Wait' });
      return heldResult(resolve => {
        finishMain = resolve; entered.resolve();

      });
    });
    main.abort.mockImplementation(async () => { finishMain({ success: false, error: 'Aborted' }); return true; });
    const active = phases.track(() => handler.handleMessage(message('parent', 'Work')));
    await observe('coordinator holding after child admission', entered.promise, active);
    expect(finishMain).toBeTypeOf('function');
    await handler.handleMessage(message('abort', '/abort'));
    await active;
    expect(worker.destroy).toHaveBeenCalledOnce();
    expect(responseFor('abort').success).toBe(true);
    await handler.handleMessage(message('later', 'Continue'));
    expect(responseFor('later').success).toBe(true);
  });

  it('rejects ambiguous worker input without sending it to the parent or an arbitrary child', async () => {
    vi.spyOn((handler as any).delegation, 'hasAmbiguousInput').mockReturnValue(true);
    main.sendInput = vi.fn();
    worker.sendInput = vi.fn();
    await handler.handleMessage(message('ambiguous', 'yes'));
    expect(responseFor('ambiguous')).toMatchObject({ success: false, error: expect.stringContaining('Multiple workers') });
    expect(main.sendInput).not.toHaveBeenCalled();
    expect(worker.sendInput).not.toHaveBeenCalled();
  });

  it('keeps artifact-control tool output out of ordinary tool cards', async () => {
    main.execute.mockImplementationOnce(async (_prompt: string, options: ExecuteOptions) => {
      options.onToolUse?.({ id: 'integrate-control', name: 'mcp__remote-cli-delegation__remote_cli_integrate', input: {} });
      options.onToolResult?.({ tool_use_id: 'integrate-control', content: 'private artifact metadata' });
      return { success: true, output: 'Delivered summary' };
    });
    await handler.handleMessage(message('integrate-parent', 'Inspect result'));
    expect(socket.send.mock.calls.some(([value]: any[]) => JSON.stringify(value).includes('private artifact metadata'))).toBe(false);
    expect(responseFor('integrate-parent').success).toBe(true);
  });

  it('routes explicitly addressed delegated approvals across waiting workers and validates their owner', async () => {
    vi.spyOn((handler as any).delegation, 'hasAmbiguousInput').mockReturnValue(true);
    const threadId = threads.getDefaultThread().id;
    const child = { respondToApproval: vi.fn(() => true) };
    const pending = (handler as any).pendingApprovalCards as Map<string, any>;
    pending.set('approval-fixture', { delegated: true, executor: child,
      request: { threadId, openId: 'owner' } });
    await handler.handleMessage(message('addressed', 'yes approval-fixture'));
    expect(child.respondToApproval).toHaveBeenCalledWith('approval-fixture', 'approve');
    expect(responseFor('addressed').success).toBe(true);
    expect(pending.has('approval-fixture')).toBe(false);
    pending.set('foreign-approval', { delegated: true, executor: child,
      request: { threadId, openId: 'another-owner' } });
    await handler.handleMessage(message('foreign-approval-input', 'yes foreign-approval'));
    expect(responseFor('foreign-approval-input').success).toBe(false);
    expect(child.respondToApproval).toHaveBeenCalledOnce();
  });

  it('returns a worker question through the parent card and routes the answer to that worker', async () => {
    await handler.handleMessage(message('enable', '/delegation on'));
    let waiting = false;
    worker.isWaitingInput = () => waiting;
    worker.execute.mockImplementationOnce((_prompt: string, options: ExecuteOptions) => heldResult(resolve => {
      worker.sendInput = vi.fn(() => { waiting = false; resolve({ success: true, output: 'Selected A' }); return true; });
      options.onStream?.('Choose A or B');
      waiting = true;
      worker.abort.mockImplementation(async () => { waiting = false; resolve({ success: false }); return true; });
    }));
    main.execute.mockImplementationOnce(async () => {
      const task = await call('remote_cli_delegate', { backend: 'pi', objective: 'Ask a question' });
      await call('remote_cli_result', { taskId: task.taskId });
      return { success: true };
    });
    const active = phases.track(() => handler.handleMessage(message('parent', 'Choose')));
    await observe('worker question delivered', sent(value => value.messageId === 'parent' && value.chunk?.includes('Choose A or B')), active);
    expect(socket.send.mock.calls.some(([value]: any[]) => value.chunk?.includes('Choose A or B'))).toBe(true);
    for (const command of ['/status', '/context']) {
      await handler.handleMessage({ ...message(command, command), isSlashCommand: true });
      expect(responseFor(command)).toMatchObject({ success: true, output: expect.stringContaining('State: waiting for input') });
      expect(worker.sendInput).not.toHaveBeenCalled();
    }
    await handler.handleMessage(message('input', 'A'));
    await active;
    expect(worker.sendInput).toHaveBeenCalledWith('A');
    expect(main.execute).toHaveBeenCalledOnce();
  });

  it('collects every accepted task before continuation and keeps the next user message queued', async () => {
    let finishFirst!: (result: ExecuteResult) => void;
    let finishSecond!: (result: ExecuteResult) => void;
    let queuedId!: string;
    const accepted = signal();
    const firstStarted = signal();
    worker.execute.mockImplementationOnce(() => heldResult(resolve => {
      finishFirst = resolve; firstStarted.resolve();
    }));
    const secondStarted = signal();
    const secondWorker = { ...worker, execute: vi.fn(() => heldResult(resolve => {
      finishSecond = resolve; secondStarted.resolve();
    })),
      abort: vi.fn(async () => true), destroy: vi.fn(async () => undefined), waitForExit: vi.fn(async () => undefined) };
    const factory = vi.fn().mockReturnValueOnce(worker).mockReturnValueOnce(secondWorker);
    (handler as any).delegation = new DelegationManager(new DirectoryGuard([home]), factory,
      new BackendRegistry(async () => 'test 1.0'));
    main.execute.mockImplementationOnce(async (_prompt: string, options: ExecuteOptions) => {
      await call('remote_cli_delegate', { backend: 'claude', objective: 'First independent review' });
      const second = await call('remote_cli_delegate', { backend: 'agy', objective: 'Second independent review' });
      expect(second.state).toBe('queued');
      queuedId = second.taskId;
      accepted.resolve();
      options.onStream?.('Premature summary of all reviews');
      return { success: true };
    }).mockImplementationOnce(async (prompt: string, options: ExecuteOptions) => {
      expect(prompt).toContain('First authentication failure');
      expect(prompt).toContain('Second verified result');
      expect(prompt).toContain(queuedId);
      expect(prompt).not.toContain('Original request with attachment');
      expect(options.attachments).toBeUndefined();
      options.onStream?.('Combined review conclusion');
      return { success: true, output: 'Combined review conclusion' };
    });
    const active = phases.track(() => handler.handleMessage({ ...message('parent', 'Original request with attachment'),
      attachments: [{ type: 'image' as const, data: 'aW1hZ2U=', mimeType: 'image/png' }] }));
    await observe('both tasks accepted and first worker executing', Promise.all([accepted.promise, firstStarted.promise]), active);
    expect(queuedId).toBeTypeOf('string');
    expect(factory).toHaveBeenCalledOnce();
    expect(responseFor('parent')).toBeUndefined();
    const nextSent = sent(value => value.type === 'response' && value.messageId === 'next' && value.success);
    await phases.run('queue the next user message', () => handler.handleMessage(message('next', 'Next independent user request')));
    const confirmation = responseFor('next').queueConfirmation;
    await phases.run('confirm the next queued message', () => handler.handleMessage(message('confirm', `/queue confirm ${confirmation.id}`)));
    finishFirst({ success: false, error: 'First authentication failure' });
    await observe('second worker executing', secondStarted.promise, active);
    expect(secondWorker.execute).toHaveBeenCalledOnce();
    expect(worker.waitForExit).toHaveBeenCalledOnce();
    expect(main.execute).toHaveBeenCalledOnce();
    expect(pool.isThreadBusy(threads.getDefaultThread().id)).toBe(true);
    finishSecond({ success: true, output: 'Second verified result' });
    await phases.run('collect both results and continue the parent', () => active);
    await phases.run('deliver the next queued response', () => nextSent);
    expect(responseFor('next')?.success).toBe(true);
    expect(main.execute).toHaveBeenCalledTimes(3);
    expect(factory).toHaveBeenCalledTimes(2);
    expect(responseFor('parent')).toMatchObject({ success: true });
    const text = socket.send.mock.calls.map(([value]: any[]) => value)
      .filter((value: any) => value.messageId === 'parent' && value.streamType === 'text');
    expect(JSON.stringify(text)).toContain('Combined review conclusion');
    expect(JSON.stringify(text)).not.toContain('Premature summary of all reviews');
  }, 6 * 30_000 + 5_000);

  it.each(['abort', 'shutdown', 'failure'] as const)('never starts a queued sibling after coordinator %s', async action => {
    let queuedId!: string;
    const accepted = signal();
    const started = signal();
    worker.execute.mockImplementationOnce(() => heldResult(resolve => {
      started.resolve();
    }));
    const factory = vi.fn(() => worker);
    (handler as any).delegation = new DelegationManager(new DirectoryGuard([home]), factory,
      new BackendRegistry(async () => 'test 1.0'));
    main.execute.mockImplementationOnce(async () => {
      await call('remote_cli_delegate', { backend: 'claude', objective: 'Active review' });
      await started.promise;
      queuedId = (await call('remote_cli_delegate', { backend: 'agy', objective: 'Queued review' })).taskId;
      accepted.resolve();
      return action === 'failure' ? { success: false, error: 'Coordinator failure' } : { success: true };
    });
    const active = phases.track(() => handler.handleMessage(message('parent', 'Review independently')));
    await observe('queued sibling accepted after first execution starts', accepted.promise, active);
    expect(queuedId).toBeTypeOf('string');
    await phases.run('cancel or fail the coordinator', async () => {
      if (action === 'abort') await handler.handleMessage(message('abort', '/abort'));
      else if (action === 'shutdown') await handler.destroy();
    });
    await phases.run('settle the cancelled request', () => active);
    expect(factory).toHaveBeenCalledOnce();
    expect(worker.abort).toHaveBeenCalledOnce();
    expect(worker.destroy).toHaveBeenCalledOnce();
    expect(main.execute).toHaveBeenCalledOnce();
    expect(responseFor('parent').success).toBe(false);
    const record = JSON.parse(fs.readFileSync(path.join(home, '.remote-cli', 'delegation', `${queuedId}.json`), 'utf8'));
    expect(record).toMatchObject({ state: 'cancelled' });
    expect(record.startedAt).toBeUndefined();
  }, 3 * 30_000 + 5_000);

  it('waits for a verbose worker and resumes the coordinator with its conclusion before draining the queue', async () => {
    await handler.handleMessage({ type: 'binding_confirm', data: { success: true, capabilities: { activityProgress: true } } } as any);
    await handler.handleMessage(message('enable', '/delegation on'));
    fs.writeFileSync(path.join(home, 'stale.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+cZYsAAAAASUVORK5CYII=', 'base64'));
    let finish!: (result: ExecuteResult) => void;
    const started = signal();
    const returned = signal();
    let staleOptions!: ExecuteOptions;
    worker.execute.mockImplementationOnce((_prompt: string, options: ExecuteOptions) => heldResult(resolve => {
      options.onToolResult?.({ tool_use_id: 'research', content: 'Large evidence'.repeat(30000) });
      options.onStream?.('Research progress'.repeat(30000));
      finish = resolve; started.resolve();
    }));
    worker.abort.mockImplementation(async () => { finish({ success: false }); return true; });
    main.execute.mockImplementationOnce(async (_prompt: string, options: ExecuteOptions) => {
      staleOptions = options;
      options.onStream?.('Starting the review.');
      await call('remote_cli_delegate', { backend: 'claude', objective: 'Inspect' });
      options.onStream?.('Still waiting for the worker.');
      options.onPlanMode?.('A stale waiting plan');
      options.onActivity?.({ source: 'reasoning_summary', text: 'A premature coordinator conclusion' });
      options.onImage?.({ type: 'image', data: 'c3RhbGU=', mimeType: 'image/png' });
      returned.resolve();
      return { success: true, output: 'Still waiting for the worker.\n![stale image](./stale.png)' };
    }).mockImplementationOnce(async (prompt: string, options: ExecuteOptions) => {
      expect(prompt).toContain('Verified child result');
      expect(prompt).toContain('succeeded');
      expect(prompt).toContain('"truncated":true');
      expect(prompt).not.toContain('Unique original request');
      expect(options.attachments).toBeUndefined();
      staleOptions.onStream?.('Late stale waiting text');
      staleOptions.onActivity?.({ source: 'plan', text: 'Late stale activity' });
      options.onStream?.('The review is complete.');
      return { success: true, output: 'The review is complete.' };
    });
    const attachments = [{ type: 'image' as const, data: 'aW1hZ2U=', mimeType: 'image/png' }];
    const active = phases.track(() => handler.handleMessage({ ...message('parent', 'Unique original request'), attachments }));
    await observe('verbose worker executing and coordinator returning', Promise.all([started.promise, returned.promise]), active);
    expect(await main.execute.mock.results[0].value).toMatchObject({ success: true });
    expect(responseFor('parent')).toBeUndefined();
    expect(pool.isThreadBusy(threads.getDefaultThread().id)).toBe(true);
    expect(worker.abort).not.toHaveBeenCalled();
    await handler.handleMessage(message('next', 'Continue'));
    const confirmation = responseFor('next').queueConfirmation;
    await handler.handleMessage(message('confirm', `/queue confirm ${confirmation.id}`));
    expect(main.execute).toHaveBeenCalledTimes(1);
    finish({ success: true, output: `Review context\n${'x'.repeat(40 * 1024)}\nVerified child result` });
    await active;
    await phases.run('next response after verbose worker', () => sent(value => value.type === 'response' && value.messageId === 'next' && value.success));
    expect(responseFor('next')?.success).toBe(true);
    expect(main.execute).toHaveBeenCalledTimes(3);
    expect(main.execute.mock.calls[0][1].attachments).toEqual(attachments);
    expect(worker.execute).toHaveBeenCalledOnce();
    const activity = socket.send.mock.calls.map(([value]: any[]) => value).filter((value: any) => value.streamType === 'activity');
    expect(activity).toContainEqual(expect.objectContaining({ activity: { source: 'state', text: 'Waiting for worker results' } }));
    expect(JSON.stringify(activity)).not.toContain('premature coordinator');
    expect(JSON.stringify(activity)).not.toContain('Late stale activity');
    expect(worker.destroy).toHaveBeenCalledOnce();
    expect(responseFor('parent').success).toBe(true);
    const output = socket.send.mock.calls.map(([value]: any[]) => value).filter((value: any) => value.messageId === 'parent');
    expect(JSON.stringify(output)).toContain('Starting the review.');
    expect(output).toContainEqual(expect.objectContaining({
      streamType: 'text', chunk: '\n🧩 Delegated results received. Preparing the reply...\n',
    }));
    expect(JSON.stringify(output)).toContain('The review is complete.');
    expect(JSON.stringify(output)).not.toMatch(/Still waiting|stale waiting|c3RhbGU=/);
    expect(output.some((value: any) => value.streamType === 'image')).toBe(false);
  });

  it('compacts a rejected result continuation without repeating the original work or attachments', async () => {
    await handler.handleMessage(message('enable', '/delegation on'));
    main.compactWhenFull = vi.fn(async () => {
      await expect(call('remote_cli_list_backends')).rejects.toThrow('No active delegation turn');
      return { success: true };
    });
    main.execute.mockImplementationOnce(async () => {
      await call('remote_cli_delegate', { backend: 'claude', objective: 'Inspect once' });
      return { success: true };
    }).mockResolvedValueOnce({ success: false, error: 'Prompt too long' })
      .mockImplementationOnce(async (prompt: string, options: ExecuteOptions) => {
        expect(prompt).toContain('child answer');
        expect(prompt).not.toContain('Original task marker');
        expect(options.attachments).toBeUndefined();
        options.onStream?.('The recovered summary.');
        return { success: true };
      });
    await handler.handleMessage({ ...message('parent', 'Original task marker'),
      attachments: [{ type: 'image', data: 'aW1hZ2U=', mimeType: 'image/png' }] });
    expect(main.execute).toHaveBeenCalledTimes(3);
    expect(main.execute.mock.calls[1][0]).toBe(main.execute.mock.calls[2][0]);
    expect(main.compactWhenFull).toHaveBeenCalledOnce();
    expect(worker.execute).toHaveBeenCalledOnce();
    expect(responseFor('parent')).toMatchObject({ success: true });
    const text = socket.send.mock.calls.map(([value]: any[]) => value)
      .filter((value: any) => value.messageId === 'parent' && value.streamType === 'text');
    expect(JSON.stringify(text)).toContain('The recovered summary.');
    expect(JSON.stringify(text)).not.toContain('Completed delegated results:');
  });

  it.each(['unavailable compaction', 'failed compaction', 'failed retry', 'exception'])
    ('displays retained worker results when continuation recovery ends with %s', async failure => {
      await handler.handleMessage(message('enable', '/delegation on'));
      if (failure !== 'unavailable compaction') {
        main.compactWhenFull = vi.fn(async () => ({ success: failure !== 'failed compaction', error: 'Compaction failed' }));
      }
      worker.execute.mockResolvedValueOnce({ success: true, output: 'Saved work\n```example\ncode\n```' });
      main.execute.mockImplementationOnce(async () => {
        await call('remote_cli_delegate', { backend: 'claude', objective: 'Inspect' });
        return { success: true };
      }).mockImplementation(async () => {
        if (failure === 'exception') throw new Error('Connection lost');
        return { success: false, error: 'Prompt too long' };
      });
      await handler.handleMessage(message('parent', 'Work'));
      expect(main.execute).toHaveBeenCalledTimes(failure === 'failed retry' ? 3 : 2);
      expect(worker.execute).toHaveBeenCalledOnce();
      expect(responseFor('parent')).toMatchObject({ success: false });
      const text = socket.send.mock.calls.map(([value]: any[]) => value)
        .filter((value: any) => value.messageId === 'parent' && value.streamType === 'text');
      expect(JSON.stringify(text)).toContain('Completed delegated results:');
      expect(JSON.stringify(text)).toContain('Saved work');
      expect(JSON.stringify(text)).toContain('````text');
    });

  it('retains explicitly fetched worker results when the coordinator fails before completing its reply', async () => {
    await handler.handleMessage(message('enable', '/delegation on'));
    main.execute.mockImplementationOnce(async () => {
      const child = await call('remote_cli_delegate', { backend: 'claude', objective: 'Inspect' });
      await call('remote_cli_result', { taskId: child.taskId });
      return { success: false, error: 'Connection lost' };
    });
    await handler.handleMessage(message('parent', 'Work'));
    expect(main.execute).toHaveBeenCalledOnce();
    expect(worker.execute).toHaveBeenCalledOnce();
    expect(responseFor('parent')).toMatchObject({ success: false, error: 'Connection lost' });
    const text = socket.send.mock.calls.map(([value]: any[]) => value)
      .filter((value: any) => value.messageId === 'parent' && value.streamType === 'text');
    expect(JSON.stringify(text)).toContain('Completed delegated results:');
    expect(JSON.stringify(text)).toContain('child answer');
  });

  it('acknowledges only the supplied batch when a continuation starts another worker', async () => {
    await handler.handleMessage(message('enable', '/delegation on'));
    worker.execute.mockResolvedValueOnce({ success: true, output: 'First worker result' })
      .mockResolvedValueOnce({ success: true, output: 'Second worker result' });
    main.execute.mockImplementationOnce(async () => {
      await call('remote_cli_delegate', { backend: 'claude', objective: 'First inspection' });
      return { success: true };
    }).mockImplementationOnce(async (prompt: string, options: ExecuteOptions) => {
      expect(prompt).toContain('First worker result');
      await call('remote_cli_delegate', { backend: 'claude', objective: 'Second inspection' });
      options.onStream?.('Premature second result summary');
      return { success: true };
    }).mockImplementationOnce(async (prompt: string, options: ExecuteOptions) => {
      expect(prompt).toContain('Second worker result');
      expect(prompt).not.toContain('First worker result');
      options.onStream?.('Both inspections completed.');
      return { success: true };
    });
    await handler.handleMessage(message('parent', 'Work'));
    expect(worker.execute).toHaveBeenCalledTimes(2);
    expect(main.execute).toHaveBeenCalledTimes(3);
    expect(responseFor('parent')).toMatchObject({ success: true });
    const text = socket.send.mock.calls.map(([value]: any[]) => value)
      .filter((value: any) => value.messageId === 'parent' && value.streamType === 'text');
    expect(JSON.stringify(text)).toContain('Both inspections completed.');
    expect(JSON.stringify(text)).not.toContain('Premature second result summary');
  });

  it('does not retry a continuation that launched another worker before failing', async () => {
    await handler.handleMessage(message('enable', '/delegation on'));
    main.compactWhenFull = vi.fn(async () => ({ success: true }));
    main.execute.mockImplementationOnce(async () => {
      await call('remote_cli_delegate', { backend: 'claude', objective: 'First inspection' });
      return { success: true };
    }).mockImplementationOnce(async () => {
      const child = await call('remote_cli_delegate', { backend: 'claude', objective: 'Second inspection' });
      await call('remote_cli_result', { taskId: child.taskId });
      return { success: false, error: 'Prompt too long' };
    });
    await handler.handleMessage(message('parent', 'Work'));
    expect(main.execute).toHaveBeenCalledTimes(2);
    expect(worker.execute).toHaveBeenCalledTimes(2);
    expect(main.compactWhenFull).not.toHaveBeenCalled();
    expect(responseFor('parent')).toMatchObject({ success: false, error: 'Prompt too long' });
  });

  it('does not resume or display failure results when aborted during continuation compaction', async () => {
    await handler.handleMessage(message('enable', '/delegation on'));
    let finishCompact!: (result: ExecuteResult) => void;
    const entered = signal();
    main.compactWhenFull = vi.fn(() => heldResult(resolve => {
      finishCompact = resolve; entered.resolve();
    }));
    main.abort.mockImplementation(async () => { finishCompact({ success: true }); return true; });
    main.execute.mockImplementationOnce(async () => {
      await call('remote_cli_delegate', { backend: 'claude', objective: 'Inspect' });
      return { success: true };
    }).mockResolvedValueOnce({ success: false, error: 'Prompt too long' });
    const active = phases.track(() => handler.handleMessage(message('parent', 'Work')));
    await observe('continuation compaction entered', entered.promise, active);
    expect(finishCompact).toBeTypeOf('function');
    await handler.handleMessage(message('abort', '/abort'));
    await active;
    expect(main.execute).toHaveBeenCalledTimes(2);
    expect(responseFor('parent')).toMatchObject({ success: false, error: expect.stringMatching(/cancel/i) });
    const text = socket.send.mock.calls.map(([value]: any[]) => value)
      .filter((value: any) => value.messageId === 'parent' && value.streamType === 'text');
    expect(JSON.stringify(text)).not.toContain('Completed delegated results:');
  });

  it('suppresses stale prose after child completion until its final result is retrieved', async () => {
    await handler.handleMessage(message('enable', '/delegation on'));
    main.execute.mockImplementationOnce(async (_prompt: string, options: ExecuteOptions) => {
      const task = await call('remote_cli_delegate', { backend: 'claude', objective: 'Inspect' });
      await phases.run('completed child progress delivered', () => sent(value => value.chunk?.includes('Completed</text_tag>')));
      expect(socket.send.mock.calls.some(([value]: any[]) => value.chunk?.includes('Completed</text_tag>'))).toBe(true);
      options.onStream?.('The worker is still running.');
      const result = await call('remote_cli_result', { taskId: task.taskId });
      options.onStream?.(`Final answer: ${result.output}`);
      return { success: true };
    });
    await handler.handleMessage(message('parent', 'Work'));
    expect(main.execute).toHaveBeenCalledOnce();
    const output = JSON.stringify(socket.send.mock.calls);
    expect(output).not.toContain('The worker is still running.');
    expect(output).toContain('Final answer: child answer');
  });

  it.each(['abort', 'shutdown'])('does not resume an early-returned coordinator after %s during host waiting', async action => {
    await phases.run('enable delegation', () => handler.handleMessage(message('enable', '/delegation on')));
    let finish!: (result: ExecuteResult) => void;
    const started = signal();
    const returned = signal();
    worker.execute.mockImplementationOnce(() => heldResult(resolve => {
      finish = resolve; started.resolve();
    }));
    worker.abort.mockImplementation(async () => { finish({ success: false, error: 'Aborted' }); return true; });
    main.execute.mockImplementationOnce(async () => {
      await call('remote_cli_delegate', { backend: 'claude', objective: 'Wait' });
      returned.resolve();
      return { success: true };
    });
    const active = phases.track(() => handler.handleMessage(message('parent', 'Work')));
    await observe('worker executing and coordinator returning', Promise.all([started.promise, returned.promise]), active);
    expect(await main.execute.mock.results[0].value).toMatchObject({ success: true });
    await phases.run('cancel the host waiting request', async () => {
      if (action === 'abort') await handler.handleMessage(message('abort', '/abort'));
      else await handler.destroy();
    });
    await phases.run('settle host waiting cancellation', () => active);
    expect(main.execute).toHaveBeenCalledOnce();
    expect(responseFor('parent')).toMatchObject({ success: false, error: expect.stringMatching(/cancel/i) });
    if (action === 'abort') expect(responseFor('abort').success).toBe(true);
    expect(worker.destroy).toHaveBeenCalledOnce();
  }, 4 * 30_000 + 5_000);

  it('cancels unfinished children on coordinator failure without replaying the user request', async () => {
    await handler.handleMessage(message('enable', '/delegation on'));
    let finish!: (result: ExecuteResult) => void;
    worker.execute.mockImplementationOnce(() => heldResult(resolve => { finish = resolve; }));
    worker.abort.mockImplementation(async () => { finish({ success: false }); return true; });
    main.compactWhenFull = vi.fn(async () => ({ success: true }));
    main.execute.mockImplementationOnce(async () => {
      await call('remote_cli_delegate', { backend: 'claude', objective: 'Inspect' });
      return { success: false, error: 'Prompt too long' };
    });
    await handler.handleMessage(message('parent', 'Work'));
    expect(main.execute).toHaveBeenCalledOnce();
    expect(main.compactWhenFull).not.toHaveBeenCalled();
    expect(worker.abort).toHaveBeenCalledOnce();
    expect(worker.destroy).toHaveBeenCalledOnce();
    expect(responseFor('parent')).toMatchObject({ success: false, error: 'Prompt too long' });
  });

  it.each(['failed', 'timed_out'])('hands a %s child result back to an early-returned coordinator without retrying the child', async state => {
    await handler.handleMessage(message('enable', '/delegation on'));
    if (state === 'failed') worker.execute.mockResolvedValue({ success: false, error: 'Quota exhausted' });
    else {
      const guard = new DirectoryGuard([home]);
      (handler as any).delegation = new DelegationManager(guard, () => worker, new BackendRegistry(async () => 'test 1.0'), undefined, 20);
      worker.execute.mockImplementationOnce(() => heldResult(() => undefined));
    }
    main.execute.mockImplementationOnce(async () => {
      await call('remote_cli_delegate', { backend: 'claude', objective: 'Inspect' });
      return { success: true };
    }).mockImplementationOnce(async (prompt: string, options: ExecuteOptions) => {
      expect(prompt).toContain(state);
      expect(prompt).toContain(state === 'failed' ? 'Quota exhausted' : 'without tool activity');
      const notices = socket.send.mock.calls.map(([value]: any[]) => value)
        .filter((value: any) => value.messageId === 'parent' && value.streamType === 'text')
        .map((value: any) => value.chunk).join('');
      expect(notices).toContain('Claude Code · Delegated task');
      if (state === 'failed') expect(notices).toContain('**Reason:** <raw>Quota exhausted</raw>');
      else expect(notices).toContain('**Reason:** <raw>Delegated task stopped after');
      options.onStream?.('The worker could not finish the request.');
      return { success: true };
    });
    await handler.handleMessage(message('parent', 'Work'));
    expect(main.execute).toHaveBeenCalledTimes(2);
    expect(worker.execute).toHaveBeenCalledOnce();
    expect(responseFor('parent')).toMatchObject({ success: true });
  });

  it('relays genuine coordinator questions emitted before the waiting flag is set while a child is active', async () => {
    await phases.run('enable delegation', () => handler.handleMessage(message('enable', '/delegation on')));
    let waiting = false;
    const started = signal();
    const questionSent = sent(value => value.messageId === 'parent' && value.chunk?.includes('Choose output language'));
    let finishChild!: (result: ExecuteResult) => void;
    worker.execute.mockImplementationOnce(() => heldResult(resolve => {
      finishChild = resolve; started.resolve();
    }));
    worker.abort.mockImplementation(async () => { finishChild({ success: false }); return true; });
    main.isWaitingInput = () => waiting;
    main.execute.mockImplementationOnce(async (_prompt: string, options: ExecuteOptions) => {
      const task = await call('remote_cli_delegate', { backend: 'claude', objective: 'Inspect' });
      await started.promise;
      await new Promise<void>(resolve => {
        phases.releaseOnDrain(resolve);
        main.sendInput = vi.fn(() => { waiting = false; resolve(); return true; });
        options.onStream?.('Choose output language: A or B');
        waiting = true;
      });
      finishChild({ success: true, output: 'Complete' });
      await call('remote_cli_result', { taskId: task.taskId });
      options.onStream?.('Final answer');
      return { success: true };
    });
    const active = phases.track(() => handler.handleMessage(message('parent', 'Work')));
    await observe('question delivered before the waiting flag', questionSent, active);
    expect(JSON.stringify(socket.send.mock.calls)).toContain('Choose output language');
    await phases.run('answer the coordinator question', () => handler.handleMessage(message('input', 'A')));
    await phases.run('collect the child and deliver the final answer', () => active);
    expect(main.sendInput).toHaveBeenCalledWith('A');
    expect(main.execute).toHaveBeenCalledOnce();
    expect(responseFor('parent')).toMatchObject({ success: true });
  }, 4 * 30_000 + 5_000);

  it('rejects unsupported coordinators without changing the selected backend or ordinary execution', async () => {
    delete main.configureDelegation;
    await handler.handleMessage(message('enable', '/delegation on'));
    expect(responseFor('enable')).toMatchObject({ success: false, error: expect.stringContaining('does not support delegation') });
    expect(threads.getDefaultThread().delegation).toBeUndefined();
    await handler.handleMessage(message('ordinary', 'Ordinary work'));
    expect(main.execute).toHaveBeenLastCalledWith('Ordinary work', expect.anything());
    expect(worker.execute).not.toHaveBeenCalled();
    await handler.handleMessage(message('disable', '/delegation off'));
    expect(responseFor('disable')?.success).toBe(true);
    expect(threads.getDefaultThread().delegation).toBe(false);
  });
});

describe('delegation workflow fixture phase boundaries', () => {
  it('waits for the worker entry signal while admission is delayed', async () => {
    vi.useFakeTimers();
    const phases = fixturePhases();
    const admission = signal();
    const started = signal();
    const finish = signal();
    let entered = false;
    const active = phases.track(async () => {
      await admission.promise;
      entered = true;
      started.resolve();
      await finish.promise;
    });
    phases.releaseOnDrain(() => { admission.resolve(); finish.resolve(); });
    const observed = phases.wait('worker entry', started.promise, active);
    try {
      await vi.advanceTimersByTimeAsync(1_500);
      expect(entered).toBe(false);
      admission.resolve();
      await observed;
      expect(entered).toBe(true);
    } finally {
      await phases.drain();
      vi.useRealTimers();
    }
  });

  it.each(['completion', 'rejection'] as const)('reports premature request %s before a worker starts', async outcome => {
    const phases = fixturePhases();
    const started = signal();
    const active = phases.track(async () => {
      if (outcome === 'rejection') throw new Error('Synthetic setup rejected');
    });
    try {
      await expect(phases.wait('worker entry', started.promise, active, () => 'Synthetic setup failed'))
        .rejects.toThrow(outcome === 'rejection' ? 'Synthetic setup rejected' : 'worker entry: Synthetic setup failed');
    } finally { await phases.drain(); }
  });

  it('refuses a scheduled action when draining starts before its entry', async () => {
    const phases = fixturePhases();
    const action = vi.fn(async () => undefined);
    const scheduled = phases.track(action);
    const rejected = expect(scheduled).rejects.toThrow('Fixture is draining');
    await phases.drain();
    await rejected;
    expect(action).not.toHaveBeenCalled();
  });

  it.each(['completion', 'rejection'] as const)('drains late %s before releasing the fixture after assertion failure', async outcome => {
    const phases = fixturePhases();
    const finish = signal();
    const entered = signal();
    let fixtureReleased = false;
    const work = phases.track(async () => {
      entered.resolve();
      await finish.promise;
      expect(fixtureReleased).toBe(false);
      if (outcome === 'rejection') throw new Error('Synthetic late rejection');
    });
    const settled = Promise.allSettled([work]);
    await entered.promise;
    try {
      let drain!: Promise<void>;
      try {
        expect('Synthetic actual').toBe('Synthetic expected');
      } catch {
        drain = phases.drain().then(() => { fixtureReleased = true; });
      }
      await Promise.resolve();
      expect(fixtureReleased).toBe(false);
      await expect(phases.run('late command', async () => undefined)).rejects.toThrow('Fixture is draining');
      finish.resolve();
      await drain;
      expect(fixtureReleased).toBe(true);
      expect((await settled)[0].status).toBe(outcome === 'rejection' ? 'rejected' : 'fulfilled');
    } finally {
      finish.resolve();
      await phases.drain();
    }
  });

  it('retains timed-out work, bounds the phase and refuses subsequent admission while draining', async () => {
    vi.useFakeTimers();
    const phases = fixturePhases();
    const finish = signal();
    let lateFinished = false;
    let drained = false;
    const action = vi.fn(async () => { await finish.promise; lateFinished = true; });
    const phase = phases.run('slow durable setup', action);
    const timeout = expect(phase).rejects.toThrow('Integration phase exceeded 30 seconds: slow durable setup');
    try {
      await vi.advanceTimersByTimeAsync(30_000);
      await timeout;
      const drain = phases.drain().then(() => { drained = true; });
      await Promise.resolve();
      expect(drained).toBe(false);
      const next = vi.fn(async () => undefined);
      await expect(phases.run('late setup', next)).rejects.toThrow('Fixture is draining');
      expect(next).not.toHaveBeenCalled();
      phases.releaseOnDrain(finish.resolve);
      await drain;
      expect(lateFinished).toBe(true);
      expect(action).toHaveBeenCalledOnce();
    } finally {
      finish.resolve();
      await phases.drain();
      vi.useRealTimers();
    }
  });
});
