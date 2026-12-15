/** Regression coverage for process-stop abort and owned cleanup.
 * No native process, network listener, model, or real native schedule is started.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import syncFs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import net from 'node:net';
import { spawn } from 'child_process';

vi.mock('child_process', () => {
  const denied = () => { throw new Error('Probe forbids child processes'); };
  return { spawn: vi.fn(denied), exec: denied, execFile: denied, execSync: denied,
    execFileSync: denied, spawnSync: denied, fork: denied, default: { spawn: denied, exec: denied, execFile: denied } };
});

import { ClaudePersistentExecutor } from '../src/executor/ClaudePersistentExecutor';
import { DirectoryGuard } from '../src/security/DirectoryGuard';
import { MessageHandler } from '../src/client/MessageHandler';
import { ThreadContextReset } from '../src/thread/ThreadContextReset';
import { ManagedToolBridge } from '../src/managed/ManagedToolBridge';
import { ClaudeSessionSchedules, SCHEDULE_HOOK } from '../src/scheduling/claude/ClaudeSessionSchedules';
import { ScheduleService } from '../src/scheduling/ScheduleService';
import { ScheduleToolOperations } from '../src/scheduling/ScheduleToolScope';
import { claudeCodeHooks } from '../src/hooks/ClaudeCodeHooks';

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(accept => { resolve = accept; });
  return { promise, resolve };
}
let root: string;
const filesystemPlatform = process.platform;
const nativeFsync = syncFs.fsyncSync;
let persistencePlatforms: NodeJS.Platform[];
let executors: ClaudePersistentExecutor[];
let handlers: MessageHandler[];
beforeEach(async () => {
  persistencePlatforms = [];
  // Observe actual fsync calls without weakening the filesystem durability checks.
  vi.spyOn(syncFs, 'fsyncSync').mockImplementation(fd => {
    persistencePlatforms.push(process.platform);
    return nativeFsync(fd);
  });
  vi.mocked(spawn).mockReset().mockImplementation(() => { throw new Error('Probe forbids child processes'); });
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'abort-framework-probe-')));
  vi.spyOn(os, 'homedir').mockReturnValue(root);
  for (const name of ['HOME', 'USERPROFILE']) vi.stubEnv(name, root);
  vi.stubGlobal('fetch', () => { throw new Error('Probe forbids network fetch'); });
  vi.spyOn(net.Socket.prototype, 'connect').mockImplementation(() => { throw new Error('Probe forbids network connections'); });
  vi.spyOn(net.Server.prototype, 'listen').mockImplementation(() => { throw new Error('Probe forbids network listeners'); });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  executors = []; handlers = [];
});
afterEach(async () => {
  const teardownPlatform = process.platform;
  for (const handler of handlers) await handler.destroy();
  for (const executor of executors) {
    const raw = executor as any;
    raw.sessionSchedules?.processClosed(); raw.claudeProcess = null;
    // Settle fixture waiters even if an assertion interrupted normal teardown.
    raw.cancelInputWaiters();
    await executor.destroy();
  }
  vi.clearAllTimers(); vi.useRealTimers();
  vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals();
  await fs.rm(root, { recursive: true, force: true });
  expect(teardownPlatform).toBe(filesystemPlatform);
  expect(persistencePlatforms.filter(platform => platform !== filesystemPlatform)).toEqual([]);
});
function executor() {
  const value = new ClaudePersistentExecutor(new DirectoryGuard([root]), root, 'synthetic-thread',
    undefined, undefined, 'forbidden-native-executable', false);
  executors.push(value);
  return value;
}
function fakePipe(raw: any) {
  const frames: any[] = [];
  const child: any = new EventEmitter();
  child.stdin = { writable: true, write: vi.fn((line: string) => { frames.push(JSON.parse(line)); return true; }),
    end: vi.fn(() => queueMicrotask(() => child.emit('close', 0))) };
  child.kill = vi.fn();
  raw.claudeProcess = child;
  return { frames, child };
}
function nativePipe() {
  const pipe = fakePipe({});
  pipe.child.stdout = new EventEmitter(); pipe.child.stderr = new EventEmitter();
  vi.mocked(spawn).mockReturnValueOnce(pipe.child);
  return pipe;
}
function makeHandler(main: any) {
  let busy = false;
  const thread = { id: 'thread', name: 'Synthetic thread', workingDirectory: root, delegation: false };
  const pool: any = { getExecutor: () => main, getExistingExecutor: () => main,
    isThreadBusy: () => busy, setThreadBusy: (_id: string, value: boolean) => { busy = value; },
    setThreadError: vi.fn(), getSummaries: () => [], getBackendKey: () => 'claude', destroyAll: vi.fn(async () => {}) };
  const threads: any = { getThread: () => thread, getDefaultThread: () => thread, listThreads: () => [thread],
    updateThread: vi.fn(async () => {}), contextResets: new ThreadContextReset(path.join(root, 'resets')) };
  const ws: any = { isConnected: () => true, send: vi.fn(() => true), trackTask: vi.fn(), hasPendingTaskResults: () => false };
  const config: any = { get: () => undefined, getConfigDir: () => path.join(root, 'config'), getSharedSymlinks: () => [] };
  const handler = new MessageHandler(ws, pool, threads, new DirectoryGuard([root]), config);
  handlers.push(handler);
  const raw = handler as any;
  vi.spyOn(raw.delegation, 'assertExecutionSafe').mockResolvedValue(undefined);
  vi.spyOn(raw.delegation, 'cancelThread').mockResolvedValue(undefined);
  return { handler, raw, ws, pool };
}

describe('Claude abort cleanup ownership', () => {
  it.each(['delayed-close', 'unconfirmed-close'] as const)(
    'reset retains captured-child admission until %s settles, then permits a fresh context', async mode => {
      vi.useFakeTimers();
      const native = executor();
      const first = nativePipe();
      const warmup = native.execute('Synthetic pre-reset turn');
      await vi.advanceTimersByTimeAsync(1000);
      first.child.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'synthetic-old-session' }) + '\n'));
      first.child.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'result', is_error: false, result: 'Synthetic result' }) + '\n'));
      expect((await warmup).success).toBe(true);
      first.child.stdin.end.mockImplementation(() => {});
      native.resetContext();
      expect(native.getSessionId()).toBeNull();
      expect(native.hasUncertainShutdown()).toBe(true);
      const blocked = await native.execute('Must not dispatch while reset is stopping');
      expect(blocked).toEqual({ success: false, error: 'Native cleanup is still pending. Retry after cleanup.' });
      expect(spawn).toHaveBeenCalledOnce();
      expect(first.frames.filter(frame => frame.type === 'user')).toHaveLength(1);

      if (mode === 'unconfirmed-close') {
        await vi.advanceTimersByTimeAsync(9001);
        expect(native.hasUncertainShutdown()).toBe(true);
        expect((await native.execute('Must not replace an unconfirmed child')).success).toBe(false);
        expect(spawn).toHaveBeenCalledOnce();
        expect(first.child.kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']]);
        // Retry joins the same owned host; a signal or elapsed deadline did not release it.
        first.child.stdin.end.mockImplementation(() => queueMicrotask(() => first.child.emit('close', 0)));
        const retry = native.abort();
        await vi.advanceTimersByTimeAsync(0);
        expect(await retry).toBe(true);
      } else {
        await vi.advanceTimersByTimeAsync(4000);
        expect(spawn).toHaveBeenCalledOnce();
        expect(first.child.kill).not.toHaveBeenCalled();
        first.child.emit('close', 0);
        await vi.advanceTimersByTimeAsync(0);
      }
      expect(native.hasUncertainShutdown()).toBe(false);
      const second = nativePipe();
      const fresh = native.execute('Synthetic fresh context');
      await vi.advanceTimersByTimeAsync(1000);
      expect(spawn).toHaveBeenCalledTimes(2);
      expect(vi.mocked(spawn).mock.calls[1][1]).not.toContain('--resume');
      expect(second.frames.filter(frame => frame.type === 'user').map(frame => frame.message.content)).toEqual(['Synthetic fresh context']);
      // A duplicate old close cannot retire the replacement host or finish its turn.
      first.child.emit('close', 0);
      expect(native.isBusy()).toBe(true);
      second.child.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'result', is_error: false, result: 'Synthetic fresh result' }) + '\n'));
      expect((await fresh).success).toBe(true);
      expect(native.isBusy()).toBe(false);
    });

  it('review: rejects sandbox mutation during public catalog startup before changing settings or stopping', async () => {
    const native = executor(), raw = native as any;
    const entered = deferred(), release = deferred();
    vi.spyOn(raw.sandbox, 'isRestricted').mockReturnValue(true);
    vi.spyOn(raw.sandbox, 'assertAvailable').mockImplementation(() => {});
    vi.spyOn(raw.sandbox, 'spawnSettings').mockReturnValue({});
    vi.spyOn(raw, 'ensureApprovalServer').mockImplementation(async () => {
      entered.resolve(); await release.promise; return path.join(root, 'synthetic-endpoint');
    });
    const configure = vi.spyOn(raw.sandbox, 'configure');
    const stop = vi.spyOn(raw, 'stopProcess');
    const catalog = native.listModels().catch(error => error);
    await entered.promise;
    const result = await native.configureSandbox('off');
    const mutations = configure.mock.calls.length, stops = stop.mock.calls.length;
    const destroyed = native.destroy(); release.resolve(); await destroyed; await catalog;
    expect(result.success).toBe(false); expect(mutations).toBe(0); expect(stops).toBe(0);
  });

  it('review: sandbox rejects uncertain abort without mutation or another stop, then accepts a confirmed retry', async () => {
    vi.useFakeTimers();
    const native = executor(), raw = native as any;
    const { child } = nativePipe();
    const running = native.execute('Synthetic foreground').catch(error => error);
    await vi.advanceTimersByTimeAsync(1000);
    child.stdin.end.mockImplementation(() => {});
    const failure = expect(native.abort()).rejects.toThrow('exit could not be confirmed');
    await vi.advanceTimersByTimeAsync(9001); await failure; await running;
    const configure = vi.spyOn(raw.sandbox, 'configure');
    const stops = child.stdin.end.mock.calls.length;
    const changing = native.configureSandbox('off');
    const mutations = configure.mock.calls.length, extraStops = child.stdin.end.mock.calls.length - stops;
    await vi.advanceTimersByTimeAsync(9001);
    const rejected = await changing;
    child.stdin.end.mockImplementation(() => queueMicrotask(() => child.emit('close', 0)));
    expect(await native.abort()).toBe(true);
    expect((await native.configureSandbox('off')).success).toBe(true);
    expect(rejected.success).toBe(false); expect(mutations).toBe(0); expect(extraStops).toBe(0);
  });

  it('review: overlapping reset and destruction join one captured-child stop', async () => {
    vi.useFakeTimers();
    const native = executor(), raw = native as any;
    const { child } = nativePipe();
    const start = raw.startProcess(); await vi.advanceTimersByTimeAsync(1000); await start;
    child.stdin.end.mockImplementation(() => {});
    native.resetContext(); const destruction = native.destroy();
    await vi.advanceTimersByTimeAsync(0);
    const ends = child.stdin.end.mock.calls.length;
    child.emit('close', 0); await destruction;
    expect(ends).toBe(1); expect(raw.claudeProcess).toBeNull();
    expect(child.kill).not.toHaveBeenCalled();
  });

  it('review: a close callback cannot admit a replacement before its reset stop settles', async () => {
    vi.useFakeTimers();
    const native = executor(), raw = native as any;
    const first = nativePipe(); const start = raw.startProcess();
    await vi.advanceTimersByTimeAsync(1000); await start;
    const second = nativePipe();
    let successor!: Promise<any>;
    native.once('processExit', () => { successor = native.execute('Successor during close'); });
    native.resetContext(); await vi.advanceTimersByTimeAsync(1001);
    raw.handleOutputLine(JSON.stringify({ type: 'result', is_error: false, result: 'Synthetic result' }));
    const result = await successor;
    expect(result.success).toBe(false); expect(spawn).toHaveBeenCalledOnce();
    expect(second.frames).toHaveLength(0); expect(first.child.stdin.end).toHaveBeenCalledOnce();
    const accepted = native.execute('Successor after stop');
    await vi.advanceTimersByTimeAsync(1000);
    first.child.emit('close', 0);
    expect(raw.claudeProcess).toBe(second.child); expect(raw.isProcessing).toBe(true);
    raw.handleOutputLine(JSON.stringify({ type: 'result', is_error: false, result: 'Synthetic successor result' }));
    expect((await accepted).success).toBe(true);
  });

  it('review: destroy joins already-spawned startup and leaves no late startup listeners or timers', async () => {
    vi.useFakeTimers();
    const native = executor(), raw = native as any;
    const { child } = nativePipe();
    const start = raw.startProcess().catch((error: Error) => error);
    let finished = false;
    const destroying = native.destroy().then(() => { finished = true; });
    await vi.advanceTimersByTimeAsync(0);
    const earlyFinish = finished;
    await vi.advanceTimersByTimeAsync(1001); await start; await destroying;
    expect(earlyFinish).toBe(false); expect(raw.startup).toBeUndefined();
    expect(child.listenerCount('error')).toBe(0); expect(vi.getTimerCount()).toBe(0);
    expect(raw.claudeProcess).toBeNull();
  });

  it.each(['reset', 'destroy-timeout'] as const)('review: %s fences unpublished startup without forgetting its ownership', async mode => {
    vi.useFakeTimers();
    const native = executor(), raw = native as any;
    const entered = deferred(), release = deferred();
    vi.spyOn(raw.sandbox, 'isRestricted').mockReturnValue(true);
    vi.spyOn(raw.sandbox, 'assertAvailable').mockImplementation(() => {});
    vi.spyOn(raw.sandbox, 'spawnSettings').mockReturnValue({});
    vi.spyOn(raw, 'ensureApprovalServer').mockImplementation(async () => {
      entered.resolve(); await release.promise; return path.join(root, 'synthetic-endpoint');
    });
    const starting = native.listModels().catch(error => error);
    await entered.promise;
    if (mode === 'reset') {
      native.resetContext(); await vi.advanceTimersByTimeAsync(0);
    } else {
      const destruction = native.destroy();
      expect(native.destroy()).toBe(destruction);
      const failure = expect(destruction).rejects.toThrow('startup destruction could not be confirmed');
      await vi.advanceTimersByTimeAsync(10001); await failure;
      expect(native.hasUncertainShutdown()).toBe(true);
      expect(raw.startup).toBeDefined();
      expect((await native.execute('Must remain blocked')).success).toBe(false);
    }
    release.resolve();
    expect((await starting).message).toContain('cancelled before process creation');
    await native.destroy();
    expect(raw.startup).toBeUndefined(); expect(spawn).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a delayed old finalizer cannot retire a newer bridge activation', async () => {
    const enteredA = deferred(), enteredB = deferred(), returnedA = deferred(), finishB = deferred();
    const drainA = deferred(), drainingA = deferred();
    const main: any = { getCurrentWorkingDirectory: () => root,
      configureManagedTools: vi.fn(async () => {}),
      execute: vi.fn().mockImplementationOnce(async () => { enteredA.resolve(); await returnedA.promise; return { success: false }; })
        .mockImplementationOnce(async () => { enteredB.resolve(); await finishB.promise; return { success: true }; }),
      abort: vi.fn(async () => { returnedA.resolve(); return true; }) };
    const f = makeHandler(main);
    const bridge = new ManagedToolBridge();
    // Avoid sockets entirely; production activate/handler ownership is unchanged.
    vi.spyOn(bridge, 'start').mockResolvedValue({ url: 'http://127.0.0.1:1/', token: 'synthetic', groups: ['scheduling'] });
    f.raw.delegationBridges.set('thread', bridge);
    f.raw.messageOpenIds.set('a', 'synthetic-owner'); f.raw.messageOpenIds.set('b', 'synthetic-owner');
    const scopeA = { hasSideEffects: true, drain: async () => { drainingA.resolve(); await drainA.promise; },
      close: vi.fn(async () => {}), invoke: vi.fn(), unreportedFailures: () => [] };
    const scopeB = { hasSideEffects: false, drain: vi.fn(async () => {}), close: vi.fn(async () => {}),
      invoke: vi.fn(async () => ({ status: 'synthetic-b' })), unreportedFailures: () => [] };
    vi.spyOn(f.raw.scheduleToolOperations, 'scope').mockReturnValueOnce(scopeA).mockReturnValueOnce(scopeB);
    // Retain this fixture endpoint to exercise delayed finalizers against a newer lease.
    // Production abort still closes its endpoint, covered separately below.
    vi.spyOn(f.raw, 'detachDelegationBridge').mockImplementation(() => {});
    f.raw.beginThreadOperation('thread', 'a', true);
    const a = f.raw.executeCommand('a', 'thread', 'Synthetic A', main);
    await enteredA.promise;
    await f.raw.handleAbortCommand('abort', 'thread', main);
    await drainingA.promise;
    expect(f.raw.abortOperations.size).toBe(0);
    expect(f.pool.isThreadBusy('thread')).toBe(false);
    f.raw.beginThreadOperation('thread', 'b', true);
    const b = f.raw.executeCommand('b', 'thread', 'Synthetic B', main);
    await enteredB.promise;
    const activeB = (bridge as any).handler;
    expect(typeof activeB).toBe('function');
    expect(await activeB('remote_cli_schedule_list', {}, 'synthetic-call')).toEqual({ status: 'synthetic-b' });
    drainA.resolve(); await a;
    expect((bridge as any).handler).toBe(activeB);
    expect(await activeB('remote_cli_schedule_list', {}, 'second-call')).toEqual({ status: 'synthetic-b' });
    expect(f.pool.isThreadBusy('thread')).toBe(true);
    expect(scopeB.close).not.toHaveBeenCalled();
    expect(main.configureManagedTools).toHaveBeenCalledTimes(2);
    finishB.resolve(); await b;
    f.raw.finishThreadOperation('thread', f.raw.activeThreadOperations.get('thread').token);
  });

  it('explicit bridge replacement still stops Claude while equal registration does not', async () => {
    const native = executor(), raw = native as any;
    const stop = vi.spyOn(raw, 'stopProcess').mockResolvedValue(undefined);
    const first = { url: 'http://127.0.0.1:1/', token: 'synthetic-a', groups: ['scheduling'] as const };
    await native.configureManagedTools(first); stop.mockClear();
    await native.configureManagedTools({ ...first }); expect(stop).not.toHaveBeenCalled();
    const f = makeHandler(native), bridge = new ManagedToolBridge();
    const close = vi.spyOn(bridge, 'close');
    f.raw.delegationBridges.set('thread', bridge);
    f.raw.detachDelegationBridge('thread');
    expect(f.raw.delegationBridges.has('thread')).toBe(false); expect(close).toHaveBeenCalledOnce();
    await native.configureManagedTools({ ...first, token: 'synthetic-b' });
    expect(stop).toHaveBeenCalledOnce();
  });

  it('abort settles old input waiters without changing the next waiting turn', async () => {
    vi.useFakeTimers();
    const native = executor(), raw = native as any;
    raw.isProcessing = true;
    const oldWait = raw.requestInteractiveInput('Synthetic input A');
    expect(vi.getTimerCount()).toBe(1);
    // No child exists: production abort/reset executes, stopProcess returns without signals.
    expect(await native.abort()).toBe(true);
    expect(raw.inputWaiters.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(await oldWait).toBeNull();
    await vi.advanceTimersByTimeAsync(1000);
    raw.isProcessing = true;
    const newWait = raw.requestInteractiveInput('Synthetic input B');
    expect(native.isWaitingInput()).toBe(true);
    await vi.advanceTimersByTimeAsync(299000);
    expect(await oldWait).toBeNull();
    expect(vi.getTimerCount()).toBe(1);
    expect(native.isWaitingInput()).toBe(true);
    fakePipe(raw);
    expect(native.sendInput('Synthetic B reply')).toBe(true);
    expect(await newWait).toBe('Synthetic B reply');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('abort fences unpublished startup and clears only the captured queue before admitting fresh work', async () => {
    const native = executor(), raw = native as any;
    const entered = deferred(), release = deferred(), dispatched = deferred();
    let pipe: ReturnType<typeof fakePipe>;
    vi.spyOn(raw, 'startProcessImpl').mockImplementation(async () => {
      raw.isStarting = true; entered.resolve(); await release.promise;
      pipe = fakePipe(raw); raw.isStarting = false;
      await raw.processQueue(); dispatched.resolve();
    });
    const task = native.execute('Synthetic queued A').catch(error => error);
    await entered.promise;
    expect(native.isBusy()).toBe(true); expect(raw.commandQueue).toHaveLength(1);
    const abort = native.abort();
    expect(native.abort()).toBe(abort);
    await Promise.resolve();
    expect(raw.commandQueue).toHaveLength(0);
    expect((await task).message).toContain('aborted');
    expect((await native.execute('During abort')).success).toBe(false);
    release.resolve(); await dispatched.promise;
    expect(await abort).toBe(true);
    expect(pipe!.frames).toHaveLength(0);
    expect(pipe!.child.stdin.end).toHaveBeenCalledOnce();
    fakePipe(raw);
    const fresh = native.execute('Synthetic new B');
    raw.handleOutputLine(JSON.stringify({ type: 'result', is_error: false, result: 'Synthetic terminal' }));
    expect((await fresh).success).toBe(true);
  });

  it('cancels real startup before spawn after delayed approval-channel setup', async () => {
    const native = executor(), raw = native as any;
    const entered = deferred(), release = deferred();
    vi.spyOn(raw.sandbox, 'isRestricted').mockReturnValue(true);
    vi.spyOn(raw.sandbox, 'assertAvailable').mockImplementation(() => {});
    vi.spyOn(raw.sandbox, 'spawnSettings').mockReturnValue({});
    vi.spyOn(raw, 'ensureApprovalServer').mockImplementation(async () => {
      entered.resolve(); await release.promise;
      return path.join(root, 'synthetic-approval-endpoint');
    });
    const task = native.execute('Cancelled before spawn').catch(error => error);
    await entered.promise;
    const startup = raw.startup;
    const abort = native.abort();
    await Promise.resolve(); release.resolve();
    expect(await abort).toBe(true);
    await expect(startup).rejects.toThrow('cancelled before process creation');
    expect((await task).message).toContain('aborted');
    expect(raw.claudeProcess).toBeNull();
    expect(raw.commandQueue).toHaveLength(0);
    expect(native.isBusy()).toBe(false);
  });

  it('retains a startup timeout fence until late startup settles and explicit stop confirms exit', async () => {
    vi.useFakeTimers();
    const native = executor(), raw = native as any;
    const entered = deferred(), release = deferred(), settled = deferred();
    let pipe: ReturnType<typeof fakePipe>;
    vi.spyOn(raw, 'startProcessImpl').mockImplementation(async () => {
      raw.isStarting = true; entered.resolve(); await release.promise;
      pipe = fakePipe(raw); raw.isStarting = false;
      await raw.processQueue(); settled.resolve();
    });
    const task = native.execute('Old queued prompt').catch(error => error);
    await entered.promise;
    const failed = expect(native.abort()).rejects.toThrow('startup cancellation could not be confirmed');
    await vi.advanceTimersByTimeAsync(10001); await failed;
    expect((await task).message).toContain('aborted');
    expect(native.hasUncertainShutdown()).toBe(true);
    expect((await native.execute('Blocked before startup settles')).success).toBe(false);
    release.resolve(); await settled.promise;
    expect(pipe!.frames).toHaveLength(0);
    expect(native.isBusy()).toBe(true);
    expect(await native.abort()).toBe(true);
    expect(pipe!.child.stdin.end).toHaveBeenCalledOnce();
    expect(native.isBusy()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['reset', 'destroy'] as const)('%s settles input waits and prevents late continuations changing another turn', async action => {
    vi.useFakeTimers();
    const native = executor(), raw = native as any;
    raw.isProcessing = true;
    const old = raw.handleInputRequest('Synthetic confirmation');
    raw.inputDetectionTimer = setTimeout(() => { throw new Error('Retired input detector fired'); }, 1000);
    if (action === 'reset') native.resetContext(); else await native.destroy();
    raw.isWaitingForInput = true;
    await old;
    expect(raw.isWaitingForInput).toBe(true);
    expect(raw.inputWaiters.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('retains an uncertain child, rejects new work and settings, and retries explicit abort with close evidence', async () => {
    vi.useFakeTimers();
    const native = executor(), raw = native as any;
    const { child, frames } = fakePipe(raw);
    child.stdin.end.mockImplementation(() => {});
    raw.isProcessing = true;
    const abort = native.abort();
    const failed = expect(abort).rejects.toThrow('exit could not be confirmed');
    await vi.advanceTimersByTimeAsync(9001); await failed;
    expect(native.hasUncertainShutdown()).toBe(true);
    expect(native.isBusy()).toBe(true);
    expect(raw.claudeProcess).toBe(child);
    expect((await native.execute('Must not dispatch')).success).toBe(false);
    expect((await native.setModel('synthetic-model')).success).toBe(false);
    expect(frames).toHaveLength(0);
    child.stdin.end.mockImplementation(() => queueMicrotask(() => child.emit('close', 0)));
    expect(await native.abort()).toBe(true);
    expect(native.hasUncertainShutdown()).toBe(false);
    expect(raw.claudeProcess).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps idle abort and expired native management from starting a host', async () => {
    const native = executor(), raw = native as any;
    const stop = vi.spyOn(raw, 'stopProcess');
    expect(await native.abort()).toBe(false); expect(stop).not.toHaveBeenCalled();
    const start = vi.spyOn(raw, 'startProcess');
    expect((await native.execute('Expired cleanup', { nativeScheduleManagement: true, nativeScheduleCurrent: () => false })).success).toBe(false);
    expect(start).not.toHaveBeenCalled();
  });

});

/** Real executor, handler, service and adapter; only the native transport is scripted. */
async function retainedFixture() {
  const main = executor(), raw = main as any;
  const { child, frames } = fakePipe(raw); child.pid = 23;
  const frame = (value: object) => raw.handleOutputLine(JSON.stringify(value));
  const inventory = new Map<string, string>();
  let holdInterrupt = false, holdManagement = false;
  const terminal = (id: string, error = false) => {
    frame({ type: 'result', user_message_uuid: id, session_id: 'synthetic-native-session', is_error: error, result: 'Synthetic completion' });
    frame({ type: 'command_lifecycle', command_uuid: id, state: error ? 'cancelled' : 'completed', session_id: 'synthetic-native-session' });
  };
  const hook = (action: any, id: string) => frame({ type: 'control_request', request_id: `hook-${id}`, request: {
    subtype: 'hook_callback', callback_id: SCHEDULE_HOOK, tool_use_id: id,
    input: { hook_event_name: 'PreToolUse', tool_name: action.tool, tool_input: action.input } } });
  child.stdin.write.mockImplementation((line: string, callback?: () => void) => {
    const row = JSON.parse(line); frames.push(row); callback?.();
    if (row.type === 'control_request') queueMicrotask(() => {
      const response = (value: object) => frame({ type: 'control_response', response: { subtype: 'success', request_id: row.request_id, response: value } });
      if (row.request.subtype === 'initialize') response({ models: [], claude_code_version: '2.1.311', pid: child.pid });
      if (row.request.subtype === 'get_settings') response({ effective: { env: { TZ: 'UTC' } } });
      if (row.request.subtype === 'cancel_async_message') response({ cancelled: false });
      if (row.request.subtype === 'interrupt' && !holdInterrupt) { response({ turn: 'stopped', still_queued: [] }); for (const id of row.request.for_user_message_uuids) terminal(id, true); }
      if (row.request.subtype === 'stop_task') { response({}); frame({ type: 'system', subtype: 'background_tasks_changed', tasks: [] }); }
    });
    if (row.type === 'user') queueMicrotask(() => {
      frame({ type: 'command_lifecycle', command_uuid: row.uuid, state: 'started', session_id: 'synthetic-native-session' });
      if (!row.message.content.startsWith('Perform this authorized native schedule operation') || holdManagement) return;
      const action = JSON.parse(row.message.content.split('\n').at(-1));
      hook(action, row.uuid);
      let content = 'No scheduled jobs.';
      if (action.tool === 'CronList') content = [...inventory].map(([id, prompt]) => `${id} — Every minute (recurring) [session-only], next run later: ${prompt.replace(/\s+/g, ' ')}`).join('\n') || content;
      if (action.tool === 'CronDelete') { inventory.delete(action.input.id); content = `Cancelled job ${action.input.id}.`; }
      frame({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: row.uuid, content }] } });
      terminal(row.uuid);
    });
    return true;
  });
  await main.listModels();
  frame({ type: 'system', subtype: 'init', session_id: 'synthetic-native-session', tools: ['CronCreate', 'CronList', 'CronDelete'],
    capabilities: ['interrupt_receipt_v1', 'msg_lifecycle_v1', 'lifecycle_wakeup_source_v1'] });
  return { main, raw, child, frames, frame, terminal, hook, inventory,
    holdInterrupt: (value: boolean) => { holdInterrupt = value; }, holdManagement: (value: boolean) => { holdManagement = value; } };
}

describe('Claude foreground text additions', () => {
  const session_id = 'synthetic-native-session';
  async function begin() {
    const f = await retainedFixture();
    const display = vi.fn(), resolved = vi.fn();
    const done = f.main.execute('Original task', { onDisplayText: display, onApprovalRequest: () => true,
      onApprovalResolved: resolved });
    const users = () => f.frames.filter(row => row.type === 'user');
    expect(f.main.getSteerTarget()).toBeUndefined();
    await Promise.resolve();
    const original = users()[0].uuid;
    const token = f.main.getSteerTarget()!;
    expect(token).toBeTruthy();
    expect(token).not.toBe(original);
    const result = (id: string, extra = {}) => f.frame({ type: 'result', session_id, user_message_uuid: id, is_error: false, ...extra });
    const end = (id: string, state = 'completed') => f.frame({ type: 'command_lifecycle', session_id, command_uuid: id, state });
    return { ...f, users, original, token, done, result, end, display, resolved };
  }

  it.each(['merged', 'separate', 'reversed'])('waits for all lifecycle and result evidence: %s', async mode => {
    const f = await begin();
    const text = 'Use the same format.\nKeep this line.';
    const delivery = f.main.steerTurn(f.token, text);
    expect(f.users()).toHaveLength(2);
    const added = f.users()[1].uuid;
    expect(added).not.toBe(f.original);
    expect(f.users()[1]).toEqual({ type: 'user', uuid: added, message: { role: 'user', content: text } });
    expect(f.main.getSteerTarget()).toBeUndefined();
    expect(await f.main.steerTurn(f.token, 'Duplicate')).toBe('unavailable');
    expect(await delivery).toBe('submitted');
    const next = f.main.execute('Next task');
    const completed = vi.fn();
    void f.done.then(completed);
    const [first, second] = mode === 'reversed' ? [added, f.original] : [f.original, added];
    const say = (id: string, text: string) => f.frame({ type: 'assistant', session_id, user_message_uuid: id,
      message: { role: 'assistant', content: [{ type: 'text', text }] } });
    say(first, 'First ');
    f.result(first, mode === 'merged' ? { user_message_uuids: [first, second] } : {});
    f.end(first);
    await Promise.resolve();
    expect(completed).not.toHaveBeenCalled();
    expect(f.users()).toHaveLength(2);
    expect(f.main.isBusy()).toBe(true);
    expect(() => f.main.checkHostScheduleSession(session_id)).toThrow();
    say(second, 'second');
    if (mode !== 'merged') f.result(second);
    expect(f.users()).toHaveLength(2);
    f.end(second);
    const suffix = mode === 'merged' ? 'second' : '\n\nsecond';
    await expect(f.done).resolves.toMatchObject({ success: true, output: 'First ' + suffix });
    expect(f.display.mock.calls).toEqual([['First '], [suffix]]);
    expect(completed).toHaveBeenCalledOnce();
    expect(f.users()).toHaveLength(3);
    expect(await f.main.steerTurn(f.token, 'Stale')).toBe('unavailable');
    f.terminal(added);
    expect(f.main.isBusy()).toBe(true);
    f.terminal(f.users()[2].uuid);
    await expect(next).resolves.toMatchObject({ success: true });
  });

  it.each(['start later', 'abort queued'])('tracks a separate queued native continuation: %s', async mode => {
    vi.useFakeTimers();
    const f = await begin();
    f.child.stdin.write.mockImplementationOnce((line: string, callback: () => void) => {
      const frame = JSON.parse(line);
      f.frames.push(frame);
      f.end(frame.uuid, 'queued');
      callback();
      return true;
    });
    expect(await f.main.steerTurn(f.token, 'Follow the same task')).toBe('submitted');
    const added = f.users()[1].uuid;
    if (mode === 'abort queued') {
      const failed = expect(f.done).rejects.toThrow('aborted');
      expect(await f.main.abort()).toBe(true);
      await failed;
      expect(f.frames.find(row => row.request?.subtype === 'interrupt').request.for_user_message_uuids)
        .toEqual([f.original, added]);
      return;
    }
    f.terminal(f.original);
    f.end(added, 'started');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(f.main.isBusy()).toBe(true);
    expect(f.main.hasUncertainShutdown()).toBe(false);
    f.terminal(added);
    await expect(f.done).resolves.toMatchObject({ success: true });
  });

  it.each(['discarded', 'refused', 'cancelled', 'abort'])('retires a never-started addition without a result: %s', async mode => {
    vi.useFakeTimers();
    const f = await begin();
    f.child.stdin.write.mockImplementationOnce((line: string, callback: () => void) => {
      f.frames.push(JSON.parse(line));
      callback();
      return true;
    });
    await f.main.steerTurn(f.token, 'Update');
    const added = f.users()[1].uuid;
    const failed = expect(f.done).rejects.toThrow(mode === 'abort' ? 'aborted' : 'did not complete');
    if (mode === 'abort') {
      f.holdInterrupt(true);
      const abort = f.main.abort();
      await vi.advanceTimersByTimeAsync(0);
      const request = f.frames.find(row => row.request?.subtype === 'interrupt');
      const withdrawal = f.frames.find(row => row.request?.subtype === 'cancel_async_message');
      expect(withdrawal.request).toEqual({ subtype: 'cancel_async_message', message_uuid: added });
      expect(f.frames.indexOf(withdrawal)).toBeLessThan(f.frames.indexOf(request));
      expect(request.request.cancel_queued).toBeUndefined();
      f.end(added, 'cancelled');
      f.terminal(f.original, true);
      f.frame({ type: 'control_response', response: { subtype: 'success', request_id: request.request_id,
        response: { turn: 'stopped', still_queued: [] } } });
      await expect(abort).resolves.toBe(true);
    } else {
      f.end(added, mode);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(f.main.isBusy()).toBe(true);
      f.terminal(f.original);
    }
    await failed;
    expect(f.main.hasUncertainShutdown()).toBe(false);
    expect(f.main.hasPendingCancellation()).toBe(false);
    const next = f.main.execute('New work');
    await vi.advanceTimersByTimeAsync(0);
    f.terminal(f.users()[2].uuid);
    await expect(next).resolves.toMatchObject({ success: true });
  });

  it('separates result-only replies', async () => {
    vi.useFakeTimers();
    const f = await begin();
    await f.main.steerTurn(f.token, 'Continue');
    const added = f.users()[1].uuid;
    f.result(f.original, { result: 'First' });
    f.end(f.original);
    f.result(added, { result: 'Second' });
    f.end(added);
    await expect(f.done).resolves.toMatchObject({ success: true, output: 'First\n\nSecond' });
  });

  it('does not time out a running second request after the first failed', async () => {
    vi.useFakeTimers();
    const f = await begin();
    await f.main.steerTurn(f.token, 'Continue');
    const added = f.users()[1].uuid;
    const failed = expect(f.done).rejects.toThrow('First failed');
    f.result(f.original, { is_error: true, result: 'First failed' });
    f.end(f.original);
    f.end(added, 'started');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(f.main.hasUncertainShutdown()).toBe(false);
    expect(f.main.isBusy()).toBe(true);
    f.terminal(added);
    await failed;
  });

  it('does not use a child or mixed result and retains the first failure', async () => {
    const f = await begin();
    await f.main.steerTurn(f.token, 'More text');
    const added = f.users()[1].uuid;
    const failure = expect(f.done).rejects.toThrow('First failed');
    f.result(f.original, { is_error: true, result: 'First failed' });
    f.end(f.original);
    f.result(added, { parent_tool_use_id: 'child' });
    f.result(added, { user_message_uuids: [added, 'foreign'] });
    f.end(added);
    expect(f.main.isBusy()).toBe(true);
    f.result(added);
    await failure;
    expect(f.main.isBusy()).toBe(false);
  });

  it('keeps approval ownership across the first result and aborts both inputs', async () => {
    const f = await begin();
    const approval = (id: string) => {
      const socket = Object.assign(new EventEmitter(), { writable: true, end: vi.fn() });
      f.raw.handleApprovalSocketRequest({ id, tool_name: 'Bash', input: { command: 'synthetic' } }, socket, f.raw.approvalGeneration);
    };
    approval('before');
    expect(await f.main.steerTurn(f.token, 'Not approval')).toBe('unavailable');
    expect(f.main.respondToApproval('before', 'deny')).toBe(true);
    expect(await f.main.steerTurn(f.token, 'Additional instructions')).toBe('submitted');
    approval('during');
    f.terminal(f.original);
    expect(f.main.isWaitingInput()).toBe(true);
    const aborted = expect(f.done).rejects.toThrow('aborted');
    const stop = f.main.abort();
    expect(f.main.getSteerTarget()).toBeUndefined();
    expect(await stop).toBe(true);
    await aborted;
    expect(f.resolved).toHaveBeenCalledWith('during', 'expired');
    expect(f.frames.find(row => row.request?.subtype === 'interrupt').request.for_user_message_uuids)
      .toEqual(f.users().map(row => row.uuid));
    expect(f.main.hasPendingCancellation()).toBe(false);
  });

  it('checks lifecycle evidence, schedule and input exclusions at submission', async () => {
    const f = await begin();
    expect(await f.main.steerTurn(f.token, '  ')).toBe('unavailable');
    expect(await f.main.steerTurn(f.token, '/compact')).toBe('unavailable');
    f.raw.turnLedger.capabilities.delete('msg_lifecycle_v1');
    expect(await f.main.steerTurn(f.token, 'Unsupported')).toBe('unavailable');
    f.raw.turnLedger.capabilities.add('msg_lifecycle_v1');
    f.raw.isWaitingForInput = true;
    expect(await f.main.steerTurn(f.token, 'Not an answer')).toBe('unavailable');
    f.raw.isWaitingForInput = false;
    f.raw.sessionSchedules.jobs.set('fixture', { retired: false });
    expect(await f.main.steerTurn(f.token, 'Retained')).toBe('unavailable');
    f.raw.sessionSchedules.jobs.set('fixture', { retired: true });
    expect(await f.main.steerTurn(f.token, 'Retired job')).toBe('unavailable');
    f.raw.sessionSchedules.jobs.clear();
    f.raw.sessionSchedules.guardResumedPrompts();
    expect(await f.main.steerTurn(f.token, 'Resumed')).toBe('unavailable');
    f.raw.sessionSchedules.resumedPrompts = false;
    f.raw.reviewedCleanupActive = true;
    expect(await f.main.steerTurn(f.token, 'Cleanup')).toBe('unavailable');
    f.raw.reviewedCleanupActive = false;
    expect(f.users()).toHaveLength(1);
    f.result(f.original);
    expect(f.main.getSteerTarget()).toBeUndefined();
    f.end(f.original);
    await f.done;
    const compact = f.main.compact();
    await Promise.resolve();
    expect(f.main.getSteerTarget()).toBeUndefined();
    f.terminal(f.users()[1].uuid);
    await compact;
  });

  it.each(['management', 'scheduled', 'goal'])('never offers an addition on a %s request', async mode => {
    const f = await retainedFixture();
    f.raw.scheduleGuardRequired = true;
    const done = f.main.execute(mode === 'goal' ? '/goal synthetic' : 'Synthetic operation',
      mode === 'management' ? { nativeScheduleManagement: true }
        : mode === 'scheduled' ? { hostScheduleSessionId: session_id } : {});
    await Promise.resolve();
    const id = f.frames.find(row => row.type === 'user').uuid;
    expect(f.raw.turnLedger.active).toBe(id);
    expect(f.main.getSteerTarget()).toBeUndefined();
    f.terminal(id);
    await done;
  });

  it.each(['write error', 'lost callback', 'missing lifecycle'])('bounds uncertain addition and prevents queue release: %s', async scenario => {
    vi.useFakeTimers();
    const f = await begin();
    const queued = f.main.execute('Do not dispatch');
    const failed = expect(f.done).rejects.toThrow('unconfirmed');
    if (scenario === 'write error') f.child.stdin.write.mockImplementationOnce(() => { throw new Error('Synthetic failure'); });
    if (scenario === 'lost callback') f.child.stdin.write.mockReturnValueOnce(false);
    const delivery = f.main.steerTurn(f.token, 'One addition');
    if (scenario === 'missing lifecycle') {
      f.result(f.original, { user_message_uuids: f.users().map(row => row.uuid) });
      f.end(f.original);
    }
    await vi.advanceTimersByTimeAsync(15_001);
    expect(await delivery).toBe(scenario === 'missing lifecycle' ? 'submitted' : 'unknown');
    await failed;
    expect((await queued).success).toBe(false);
    expect(f.main.hasUncertainShutdown()).toBe(true);
    expect(f.users().some(row => row.message.content === 'Do not dispatch')).toBe(false);
  });
});

async function wakeFixture() {
  const f = await retainedFixture();
  f.holdInterrupt(true);
  const session_id = 'synthetic-native-session';
  const start = (id: string = randomUUID()) => {
    f.frame({ type: 'command_lifecycle', command_uuid: id, session_id, state: 'started', wakeup_source: 'schedule_wakeup' });
    return id;
  };
  const end = (id: string, state = 'cancelled') => f.frame({ type: 'command_lifecycle', command_uuid: id, session_id, state });
  const result = (is_error = true) => f.frame({ type: 'result', uuid: randomUUID(), session_id, is_error,
    terminal_reason: is_error ? 'interrupted' : 'completed' });
  const packets = () => f.frames.filter(row => row.request?.subtype === 'interrupt');
  const reply = (turn: string, request_id = packets().at(-1).request_id) => {
    f.frame({ type: 'control_response', response: { subtype: 'success', request_id, response: { turn, still_queued: [] } } });
  };
  return { ...f, start, end, result, packets, reply };
}

describe('Claude autonomous scheduled interruption', () => {
  it.each(['receipt first', 'receipt last'])('joins every batch member and runs the queued prompt once with %s', async order => {
    const f = await wakeFixture();
    const first = f.start(), second = f.start();
    const next = f.main.execute('Queued successor');
    const stopping = f.main.abortNativeScheduledOccurrence()!;
    expect(f.main.abort()).toBe(stopping);
    expect(f.packets().map(row => row.request)).toEqual([{ subtype: 'interrupt', for_user_message_uuids: [first, second] }]);
    if (order === 'receipt first') f.reply('stopped');
    f.result(); f.end(first); f.end(randomUUID());
    expect(f.main.hasPendingCancellation()).toBe(true);
    f.end(second);
    if (order === 'receipt last') {
      f.reply('stopped', 'unrelated-request'); await Promise.resolve();
      expect(f.main.hasPendingCancellation()).toBe(true);
      expect(f.frames.some(row => row.type === 'user')).toBe(false);
      f.reply('stopped');
    }
    expect(await stopping).toBe(true);
    const inputs = f.frames.filter(row => row.type === 'user');
    expect(inputs.map(input => input.message.content)).toEqual(['Queued successor']);
    expect(f.main.abortNativeScheduledOccurrence()).toBeUndefined();
    f.terminal(inputs[0].uuid); expect((await next).success).toBe(true);
    expect(f.child.stdin.end).not.toHaveBeenCalled(); expect(f.child.kill).not.toHaveBeenCalled();
  });

  it('joins a timed-out request after the next wake starts without writing another interrupt', async () => {
    vi.useFakeTimers(); const f = await wakeFixture();
    const id = f.start();
    const failure = expect(f.main.abort()).rejects.toThrow('unconfirmed');
    await vi.advanceTimersByTimeAsync(15001); await failure;
    f.result(); f.end(id);
    const later = f.start();
    const retry = f.main.abortNativeScheduledOccurrence();
    f.reply('stopped');
    expect(await retry).toBe(true);
    expect(f.packets()).toHaveLength(1);
    expect(f.main.isBusy()).toBe(true);
    f.result(false); f.end(later, 'completed');
    expect(f.main.isBusy()).toBe(false); expect(f.main.hasPendingCancellation()).toBe(false);
  });

  it.each(['idle', 'spared', 'stopped'])('never claims interruption of a naturally completed wake with a %s receipt', async turn => {
    const f = await wakeFixture(), id = f.start();
    const stopping = f.main.abort();
    f.end(id, 'completed'); f.result(false); f.reply(turn);
    expect(await stopping).toBe(false);
    expect(f.main.isBusy()).toBe(false); expect(f.packets()).toHaveLength(1);
  });

  it('refuses a pending setting and permits an explicit retry after a native rejection', async () => {
    const f = await wakeFixture();
    const change = f.main.setModel('synthetic-model');
    await vi.waitFor(() => expect(f.frames.some(row => row.request?.subtype === 'set_model')).toBe(true));
    const id = f.start();
    await expect(f.main.abortNativeScheduledOccurrence()).rejects.toThrow('model change is pending');
    expect(f.packets()).toHaveLength(0);
    const modelRequest = f.frames.find(row => row.request?.subtype === 'set_model');
    f.frame({ type: 'control_response', response: { subtype: 'success', request_id: modelRequest.request_id, response: { model: 'synthetic-model' } } });
    expect((await change).success).toBe(true);
    const rejected = expect(f.main.abort()).rejects.toThrow('rejected');
    f.frame({ type: 'control_response', response: { subtype: 'error', request_id: f.packets()[0].request_id } });
    await rejected;
    const retry = f.main.abortNativeScheduledOccurrence();
    expect(f.packets().map(row => row.request.for_user_message_uuids)).toEqual([[id], [id]]);
    f.reply('stopped'); f.end(id); f.result();
    expect(await retry).toBe(true);
  });

  it('keeps the recurring definition and admits its next prompt after the cancelled occurrence', async () => {
    const f = await wakeFixture(), event = vi.fn();
    const foreground = f.main.execute('Create recurring fixture');
    await Promise.resolve();
    const create = f.main.withNativeScheduleOperation('fixture-create', () => true, () => f.raw.schedules().create({
      id: 'fixture-job', prompt: 'Scheduled fixture', cwd: root,
      rule: { kind: 'cron', expression: '* * * * *', timezone: 'UTC' },
    }, event, undefined, 'UTC'), true);
    const action = f.main.nativeScheduleAction('fixture-create')!;
    f.hook(action, 'creation');
    f.frame({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'creation',
      content: 'Scheduled recurring job fixture-job (every minute). Next run: later. Session-only (not written to disk, dies when Claude exits).' }] } });
    await create;
    f.terminal(f.frames.find(row => row.type === 'user').uuid); await foreground;
    const submit = () => {
      const id = f.start();
      f.frame({ type: 'control_request', request_id: id, request: { subtype: 'hook_callback', callback_id: SCHEDULE_HOOK,
        input: { hook_event_name: 'UserPromptSubmit', source: 'schedule_wakeup', prompt: action.input.prompt } } });
      expect(f.frames.at(-1).response.response).toEqual({});
      return id;
    };
    const first = submit(), stopping = f.main.abort();
    f.reply('stopped'); f.end(first); f.result();
    expect(await stopping).toBe(true);
    const next = submit(); f.result(false); f.end(next, 'completed');
    expect(event.mock.calls.map(([value]) => value)).toEqual([
      { type: 'started', occurrenceId: first },
      expect.objectContaining({ type: 'completed', occurrenceId: first, success: false }),
      { type: 'started', occurrenceId: next },
      expect.objectContaining({ type: 'completed', occurrenceId: next, success: true }),
    ]);
    expect(f.frames.filter(row => row.type === 'user')).toHaveLength(1);
    expect(f.child.stdin.end).not.toHaveBeenCalled();
  });

  it.each(['malformed', 'oversized'])('rejects a %s target without writing an unscoped interrupt', async variant => {
    const f = await wakeFixture();
    if (variant === 'malformed') f.start('not-a-uuid');
    else for (let n = 0; n < 9; n++) f.start();
    await expect(f.main.abort()).rejects.toThrow('safely target');
    expect(f.packets()).toHaveLength(0);
    expect(f.child.kill).not.toHaveBeenCalled();
  });

  it.each(['still queued', 'foreground result'])('does not confirm a stop from contradictory %s evidence', async variant => {
    const f = await wakeFixture(), id = f.start();
    const failed = expect(f.main.abort()).rejects.toThrow('unconfirmed');
    if (variant === 'still queued') {
      f.frame({ type: 'control_response', response: { subtype: 'success', request_id: f.packets()[0].request_id,
        response: { turn: 'stopped', still_queued: [id] } } });
      f.result();
    } else {
      f.reply('stopped');
      f.frame({ type: 'result', session_id: 'synthetic-native-session', user_message_uuid: randomUUID(), is_error: true });
    }
    f.end(id); await failed;
    expect(f.main.hasPendingCancellation()).toBe(false);
    expect(f.child.kill).not.toHaveBeenCalled();
  });
});

describe('Claude retained cancellation integration', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const architecture = Object.getOwnPropertyDescriptor(process, 'arch')!;
  it.each(['error', 'timeout'] as const)('drains an explicitly requested cleanup review after foreground %s without a native result frame', async reason => {
    const f = await retainedFixture();
    const foreground = f.main.execute('Synthetic inventory request', reason === 'timeout' ? { timeout: 500 } : {})
      .catch(error => error as Error);
    await Promise.resolve();
    let operation: string | undefined;
    const scope = new ScheduleToolOperations().scope({
      owner: { threadId: 'thread', openId: 'synthetic-owner', generation: 'synthetic-generation' },
      messageId: 'synthetic-list-message', backend: 'claude', current: () => true, waitMs: 1,
      run: async () => [],
      reviewCleanup: id => f.main.withNativeScheduleOperation(id, () => true, async () => {
        await f.raw.schedules().reviewedInventory(() => true);
        throw new Error('Unexpected inventory receipt');
      }, true),
      present: async () => 'Synthetic card', nativeAction: id => { operation = id; return f.main.nativeScheduleAction(id); },
    });
    let drained = false;
    const done = foreground.then(async result => { await scope.drain(); drained = true; return result; });
    try {
      expect(await scope.invoke('remote_cli_schedule_cleanup_review', { requestId: 'pending-list' })).toMatchObject({
        status: 'pending', nativeAction: { tool: 'CronList', input: {} },
      });
      if (reason === 'error') f.frame({ type: 'error', content: 'Synthetic foreground failure' });
      await vi.waitFor(() => expect(drained).toBe(true));
      expect(await done).toBeInstanceOf(Error);
      expect(await scope.invoke('remote_cli_schedule_operation', { requestId: 'pending-list' })).toMatchObject({
        status: 'failed', error: expect.stringContaining('scheduling authorization ended'),
      });
      expect(f.main.nativeScheduleAction(operation!)).toBeUndefined();
      expect(f.child.stdin.end).not.toHaveBeenCalled(); expect(f.child.kill).not.toHaveBeenCalled();
      expect(f.frames.filter(row => row.type === 'user')).toHaveLength(1);
    } finally {
      f.raw.schedules().foregroundEnded();
      await done; await scope.close();
    }
  });

  it.each([['linux', 'arm64'], ['darwin', 'arm64'], ['win32', 'x64']] as const)(
    'accepts %s/%s capabilities and retains the actual filesystem host', async (hostPlatform, arch) => {
      const f = await retainedFixture();
      f.raw.turnLedger.version = '2.1.318';
      // Restore the host before asynchronous protocol handling or persistence.
      try {
        Object.defineProperty(process, 'platform', { ...platform, value: hostPlatform });
        Object.defineProperty(process, 'arch', { ...architecture, value: arch });
        expect(f.main.preservesProcessOnAbort()).toBe(true);
      } finally {
        Object.defineProperty(process, 'arch', architecture);
        Object.defineProperty(process, 'platform', platform);
      }
      const foreground = f.main.execute('Foreground to cancel').catch(error => error);
      await Promise.resolve();
      expect(await f.main.abort()).toBe(true); await foreground;
      expect(f.frames.some(row => row.request?.subtype === 'interrupt')).toBe(true);
      expect(f.child.stdin.end).not.toHaveBeenCalled(); expect(f.child.kill).not.toHaveBeenCalled();
      expect(f.main.isProcessRunning()).toBe(true);
    },
  );
  it('retains the host and bridge registration, expires its lease, and ignores stale results in a successor', async () => {
    const f = await retainedFixture(), h = makeHandler(f.main);
    const bridge = new ManagedToolBridge();
    const stale = bridge.activate(vi.fn());
    const close = vi.spyOn(bridge, 'close');
    h.raw.delegationBridges.set('thread', bridge);
    const before = f.main.execute('Old foreground').catch(error => error);
    await Promise.resolve();
    const old = f.frames.filter(row => row.type === 'user').at(-1).uuid;
    await h.raw.handleAbortCommand('abort-message', 'thread', f.main); await before;
    expect(f.child.stdin.end).not.toHaveBeenCalled(); expect(f.child.kill).not.toHaveBeenCalled();
    expect(h.raw.delegationBridges.get('thread')).toBe(bridge); expect(close).not.toHaveBeenCalled();
    expect((bridge as any).handler).toBeUndefined();
    const active = vi.fn(); bridge.activate(active); stale(); expect((bridge as any).handler).toBe(active);
    const sent = h.ws.send.mock.calls.map((call: any[]) => call[0]);
    expect(sent.filter((row: any) => row.messageId === 'abort-message')).toHaveLength(1);
    expect(JSON.stringify(sent)).toContain('future native schedules were retained');
    let done = false;
    const display = vi.fn(); const next = f.main.execute('Successor', { onStream: display }).then(value => { done = true; return value; });
    await Promise.resolve();
    f.frame({ type: 'assistant', user_message_uuid: old, message: { content: [{ type: 'text', text: 'Stale text' }] } });
    f.terminal(old); f.frame({ type: 'result', is_error: false, result: 'Unjoined autonomous result' });
    await Promise.resolve(); expect(done).toBe(false); expect(display).not.toHaveBeenCalled();
    f.terminal(f.frames.filter(row => row.type === 'user').at(-1).uuid); expect((await next).success).toBe(true);
  });

  it('requires ACK plus joined result and terminal, keeps timeout fenced, and retries on the same late receipt', async () => {
    vi.useFakeTimers(); const f = await retainedFixture(); f.holdInterrupt(true);
    const foreground = f.main.execute('Held foreground').catch(error => error); await Promise.resolve();
    const stopping = f.main.abort(); expect(f.main.abort()).toBe(stopping);
    const rejected = expect(stopping).rejects.toThrow('unconfirmed');
    await vi.advanceTimersByTimeAsync(15001); await rejected; await foreground;
    expect(f.main.hasPendingCancellation()).toBe(true); expect(f.main.isBusy()).toBe(true);
    const h = makeHandler(f.main);
    const service = new ScheduleService({ directory: path.join(root, 'readonly-catalog'), isOwnerCurrent: () => true,
      deliver: async () => {} });
    await service.initialize(); h.raw.schedules = service;
    vi.spyOn(h.raw, 'initializeSchedules').mockResolvedValue(service); h.raw.scheduleManagement.add('thread');
    const nativeManagement = vi.spyOn(f.main, 'withNativeScheduleOperation');
    await h.raw.handleScheduleCommand({ content: '/schedule list', messageId: 'catalog-message', openId: 'synthetic-owner' }, 'thread');
    expect(nativeManagement).not.toHaveBeenCalled();
    expect(JSON.stringify(h.ws.send.mock.calls)).toContain('stored catalog');
    h.raw.scheduleManagement.delete('thread'); await service.destroy();

    expect((await f.main.execute('Must not dispatch')).success).toBe(false);
    const packet = f.frames.find(row => row.request?.subtype === 'interrupt');
    f.frame({ type: 'control_response', response: { subtype: 'success', request_id: packet.request_id, response: { turn: 'stopped' } } });
    const retry = f.main.abort(); let finished = false; void retry.then(() => { finished = true; });
    await vi.advanceTimersByTimeAsync(0); expect(finished).toBe(false);
    f.terminal(packet.request.for_user_message_uuids[0], true);
    expect(await retry).toBe(true); expect(f.main.hasPendingCancellation()).toBe(false);
    expect(f.frames.filter(row => row.request?.subtype === 'interrupt')).toHaveLength(1);
    expect(f.child.stdin.end).not.toHaveBeenCalled();
  });

  it('stops only background tasks linked to the captured foreground tool and checks retirement separately', async () => {
    const f = await retainedFixture(); const foreground = f.main.execute('Spawn owned work').catch(error => error);
    await Promise.resolve();
    f.frame({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'owned-tool', name: 'Bash' }] } });
    f.frame({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'owned-task' }, { task_id: 'foreign-task' }] });
    f.frame({ type: 'system', subtype: 'task_started', task_id: 'owned-task', tool_use_id: 'owned-tool' });
    f.frame({ type: 'system', subtype: 'task_started', task_id: 'foreign-task', tool_use_id: 'unknown-tool' });
    expect(await f.main.abort()).toBe(true); await foreground;
    expect(f.frames.filter(row => row.request?.subtype === 'stop_task').map(row => row.request.task_id)).toEqual(['owned-task']);
  });
  it('does not interrupt a naturally completed turn or a wake without its original session identity', async () => {
    const f = await retainedFixture(); const active = f.main.execute('Natural completion'); await Promise.resolve();
    const id = f.frames.filter(row => row.type === 'user').at(-1).uuid;
    // Abort is published before its microtask runs; the native terminal wins the race.
    const stopping = f.main.abort(); f.terminal(id); await active; expect(await stopping).toBe(false);
    f.frame({ type: 'command_lifecycle', state: 'started', wakeup_source: 'schedule_wakeup', command_uuid: 'autonomous' });
    expect(await f.main.abort()).toBe(false);
    expect(f.frames.filter(row => row.request?.subtype === 'interrupt')).toHaveLength(0);
    expect(f.child.stdin.end).not.toHaveBeenCalled();
  });

  it('permits explicit destructive context recovery after unconfirmed retained cancellation', async () => {
    vi.useFakeTimers(); const f = await retainedFixture(); f.holdInterrupt(true);
    const active = f.main.execute('Held foreground').catch(error => error); await Promise.resolve();
    const failure = expect(f.main.abort()).rejects.toThrow('unconfirmed');
    await vi.advanceTimersByTimeAsync(15001); await failure; await active;
    await f.main.stopForContextReset(); expect(f.child.stdin.end).toHaveBeenCalledOnce();
    expect(f.raw.claudeProcess).toBeNull(); expect(f.main.hasPendingCancellation()).toBe(false);
  });

  it('captures interactive continuation identities and refuses retired input while cancellation is pending', async () => {
    const f = await retainedFixture(); const foreground = f.main.execute('Interactive request').catch(error => error); await Promise.resolve();
    const original = f.frames.filter(row => row.type === 'user').at(-1).uuid;
    const waiter = f.raw.requestInteractiveInput('Synthetic question');
    expect(f.main.sendInput('Synthetic response')).toBe(true); expect(await waiter).toBe('Synthetic response');
    await Promise.resolve(); const continuation = f.frames.filter(row => row.type === 'user').at(-1).uuid;
    const stopping = f.main.abort(); expect(f.main.sendInput('Retired response')).toBe(false);
    expect(await stopping).toBe(true); await foreground;
    expect(f.frames.find(row => row.request?.subtype === 'interrupt').request.for_user_message_uuids).toEqual([original, continuation]);
  });

  it('bounds native interrupt targeting while requiring settlement of every interactive input', async () => {
    vi.useFakeTimers(); const f = await retainedFixture(); f.holdInterrupt(true);
    const foreground = f.main.execute('Long interactive request').catch(error => error);
    await Promise.resolve();
    for (let n = 0; n < 9; n++) {
      const waiter = f.raw.requestInteractiveInput('Synthetic question');
      expect(f.main.sendInput('Synthetic answer')).toBe(true); await waiter; await Promise.resolve();
    }
    const ids = f.frames.filter(row => row.type === 'user').map(row => row.uuid);
    let settled = false;
    const stopping = f.main.abort().then(value => { settled = true; return value; });
    await vi.advanceTimersByTimeAsync(0);
    const packet = f.frames.find(row => row.request?.subtype === 'interrupt');
    expect(ids).toHaveLength(10);
    expect(packet.request.for_user_message_uuids).toEqual(ids.slice(-8));
    f.frame({ type: 'control_response', response: { subtype: 'success', request_id: packet.request_id, response: { turn: 'stopped' } } });
    for (const id of ids.slice(-8)) f.terminal(id, true);
    await vi.advanceTimersByTimeAsync(0); expect(settled).toBe(false);
    for (const id of ids.slice(0, -8)) f.terminal(id, true);
    expect(await stopping).toBe(true); await foreground;
    expect(f.child.stdin.end).not.toHaveBeenCalled();
  });

  it('requires task retirement evidence newer than the stop request', async () => {
    vi.useFakeTimers(); const f = await retainedFixture();
    const foreground = f.main.execute('Owned background work').catch(error => error); await Promise.resolve();
    f.frame({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'owned-tool', name: 'Bash' }] } });
    f.frame({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
    f.frame({ type: 'system', subtype: 'task_started', task_id: 'owned-task', tool_use_id: 'owned-tool' });
    const write = f.child.stdin.write.getMockImplementation()!;
    f.child.stdin.write.mockImplementation((line: string, callback?: () => void) => {
      const packet = JSON.parse(line);
      if (packet.request?.subtype !== 'stop_task') return write(line, callback);
      f.frames.push(packet); callback?.();
      queueMicrotask(() => f.frame({ type: 'control_response', response: { subtype: 'success', request_id: packet.request_id, response: {} } }));
      return true;
    });
    let settled = false;
    const stopping = f.main.abort().then(value => { settled = true; return value; });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.frames.some(row => row.request?.subtype === 'stop_task')).toBe(true);
    expect(settled).toBe(false);
    f.frame({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
    expect(await stopping).toBe(true); await foreground;
  });

  it('reports duplicate handler abort as unresolved while native acknowledgement is missing', async () => {
    vi.useFakeTimers(); const f = await retainedFixture(), h = makeHandler(f.main); f.holdInterrupt(true);
    const foreground = f.main.execute('Unconfirmed foreground').catch(error => error); await Promise.resolve();
    const first = h.raw.handleAbortCommand('abort-first', 'thread', f.main);
    const second = h.raw.handleAbortCommand('abort-second', 'thread', f.main);
    const bridge = new ManagedToolBridge(); h.raw.delegationBridges.set('thread', bridge);
    const close = vi.spyOn(bridge, 'close');
    await expect(h.raw.clearThreadConversation('clear-during-abort', 'thread')).rejects.toThrow('still pending');
    expect(close).not.toHaveBeenCalled(); expect(h.raw.delegationBridges.get('thread')).toBe(bridge);

    await vi.advanceTimersByTimeAsync(15001); await first; await second; await foreground;
    const messages = h.ws.send.mock.calls.map((call: any[]) => call[0]).filter((row: any) => row.messageId?.startsWith('abort-'));
    expect(messages).toHaveLength(2);
    expect(messages.every((row: any) => row.success === false)).toBe(true);
    expect(f.child.stdin.end).not.toHaveBeenCalled();
  });

  it.each(['interrupt', 'clear'] as const)('preserves one foreground aborted lifecycle notification for %s', async mode => {
    const f = await retainedFixture(); f.raw.lifecycleHooks = true;
    const notified = vi.spyOn(claudeCodeHooks, 'notifyTaskAborted').mockResolvedValue(undefined);
    const active = f.main.execute('Synthetic lifecycle turn').catch(error => error); await Promise.resolve();
    if (mode === 'interrupt') { const first = f.main.abort(); expect(f.main.abort()).toBe(first); await first; }
    else await f.main.stopForContextReset();
    await active; expect(notified).toHaveBeenCalledOnce(); expect(f.raw.currentTaskId).toBeNull();
  });

  it('destroy retires pending cancellation evidence waiters without leaving deadline timers', async () => {
    vi.useFakeTimers(); const f = await retainedFixture(); f.holdInterrupt(true);
    const active = f.main.execute('Held foreground').catch(error => error); await Promise.resolve();
    const stopped = f.main.abort().catch(error => error); await vi.advanceTimersByTimeAsync(0);
    await f.main.destroy(); expect(await stopped).toBeInstanceOf(Error); await active;
    expect(vi.getTimerCount()).toBe(0); expect(f.child.stdin.end).toHaveBeenCalledOnce();
  });

});
