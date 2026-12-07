import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createExecutor } from '../../src/executor';
import { DirectoryGuard } from '../../src/security/DirectoryGuard';
import { ThreadManager } from '../../src/thread/ThreadManager';
import { MessageHandler } from '../../src/client/MessageHandler';

const isolation = vi.hoisted(() => ({ home: '' }));
vi.mock('os', async load => {
  const actual = await load<typeof import('os')>();
  const homedir = () => isolation.home;
  return { ...actual, homedir, default: { ...actual, homedir } };
});
vi.mock('child_process', () => {
  const denied = () => { throw new Error('Native processes are forbidden in this fixture'); };
  return { spawn: denied, exec: denied, execFile: denied, execSync: denied, execFileSync: denied, spawnSync: denied, fork: denied };
});
let root: string;
const owned: any[] = [];
beforeEach(async () => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'offline-effort-')));
  isolation.home = root; vi.stubEnv('HOME', root); vi.stubEnv('USERPROFILE', root);
});
afterEach(async () => {
  for (const executor of owned.splice(0)) await executor.destroy();
  vi.unstubAllEnvs(); vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

async function fixture(backend: string) {
  const manager = await ThreadManager.initialize(root);
  const id = manager.getDefaultThread().id;
  const config: any = { type: backend, [backend]: { model: 'obsolete-global' } };
  const create = () => {
    const executor = createExecutor(new DirectoryGuard([root]), config, root, id, 'obsolete', 'high') as any;
    owned.push(executor); return executor;
  };
  const first = create();
  const pointer = first.sessionFilePath;
  expect(path.relative(root, pointer).startsWith('..')).toBe(false);
  expect(path.isAbsolute(path.relative(root, pointer))).toBe(false);
  const history = path.join(root, 'synthetic-history.jsonl');
  fs.writeFileSync(history, JSON.stringify({ type: 'session', id: 'saved', cwd: root }) + '\n');
  fs.mkdirSync(path.join(root, '.remote-cli', 'agy-homes', id), { recursive: true });
  fs.writeFileSync(pointer, JSON.stringify({ id: 'saved', cwd: root, sessionFile: history,
    transport: 'acp', retired: false, hostGeneration: '11111111-1111-4111-8111-111111111111' }));
  const executor = create();
  expect(executor.getSessionId()).toBe('saved');
  await manager.updateThread(id, { backend: backend as any, workingDirectory: root,
    models: { [backend]: 'obsolete' }, efforts: { [backend]: 'high' }, speeds: { codex: 'priority' } });
  const handler: any = Object.create(MessageHandler.prototype);
  Object.assign(handler, { threadManager: manager, threadPool: { getBackendKey: () => backend,
    getExecutor: () => executor, getExistingExecutor: () => executor, retireColdSettingsExecutor: vi.fn() },
    settingsService: { invalidate: vi.fn() }, executorConfiguration: () => config, isDestroyed: false });
  return { manager, executor, handler, pointer, history, id };
}

describe.each(['agy', 'opencode', 'kimi', 'zcode', 'dsh', 'pi'])('%s saved offline effort reset', backend => {
  it('updates the same real cached executor only after guarded persistence and preserves saved bytes', async () => {
    const f = await fixture(backend);
    const before = fs.readFileSync(f.pointer), history = fs.readFileSync(f.history);
    const result = await f.handler.applyPreference(f.id, backend, 'effort', undefined);
    expect(result.success).toBe(true);
    expect(f.executor.effort).toBeUndefined();
    expect(f.executor.model).toBe('obsolete');
    expect(f.executor.getSessionId()).toBe('saved');
    expect(f.executor.isProcessRunning()).toBe(false);
    expect(f.manager.getThread(f.id)?.efforts?.[backend as 'agy']).toBeUndefined();
    expect(f.manager.getThread(f.id)?.speeds).toEqual({ codex: 'priority' });
    expect(fs.readFileSync(f.pointer)).toEqual(before); expect(fs.readFileSync(f.history)).toEqual(history);
    expect(f.handler.threadPool.retireColdSettingsExecutor).not.toHaveBeenCalled();
    if (backend === 'agy') {
      vi.spyOn(f.executor, 'listModels').mockResolvedValue([{ id: 'next', displayName: 'Next' }]);
      expect(await f.executor.configureAgyRecoveryModel('next', async () => {})).toMatchObject({ modelPendingConfirmation: true });
      expect(f.executor.effort).toBeUndefined();
      expect(fs.readFileSync(f.pointer)).toEqual(before);
    }
  });

  it('rechecks the reset lease inside queued preference admission', async () => {
    const f = await fixture(backend);
    const update = f.manager.updatePreference.bind(f.manager);
    vi.spyOn(f.manager, 'updatePreference').mockImplementation(async (...args) => {
      fs.writeFileSync(f.pointer, '{}');
      return update(...args);
    });
    expect((await f.handler.applyPreference(f.id, backend, 'effort', undefined)).success).toBe(false);
    expect(f.executor.effort).toBe('high');
    expect(f.manager.getThread(f.id)?.efforts?.[backend as 'agy']).toBe('high');
  });

  it('refuses changed pointer identity and leaves the cached effort untouched', async () => {
    const f = await fixture(backend);
    const lease = f.executor.prepareOfflineEffortReset();
    fs.writeFileSync(f.pointer, '{}');
    expect(() => lease.apply()).toThrow();
    expect(f.executor.effort).toBe('high');
  });

  if (backend === 'pi') it.each(['running', 'retired', 'permission', 'blocked', 'destroyed', 'replacement', 'session', 'effort'] as const)(
    'refuses a Pi reset after %s state changes', async state => {
      const f = await fixture(backend), e = f.executor;
      const lease = e.prepareOfflineEffortReset();
      const client = e.client, session = e.sessionId;
      let running: ReturnType<typeof vi.spyOn> | undefined;
      try {
        if (state === 'running') running = vi.spyOn(e.client, 'isRunning').mockReturnValue(true);
        if (state === 'retired') e.retiredClients.add(client);
        if (state === 'permission') e.pendingUi = { id: 'synthetic', method: 'confirm' };
        if (state === 'blocked') e.settingsBlocked = true;
        if (state === 'destroyed') e.destroyed = true;
        if (state === 'replacement') e.client = { isRunning: () => false };
        if (state === 'session') e.sessionId = 'replacement';
        if (state === 'effort') e.effort = 'low';
        expect(() => lease.apply()).toThrow();
      } finally {
        running?.mockRestore(); e.retiredClients.clear(); e.pendingUi = null; e.settingsBlocked = false;
        e.destroyed = false; e.client = client; e.sessionId = session; e.effort = 'high';
      }
    });

  if (backend === 'pi') it.each(['startPromise', 'stopPromise', 'unconfirmedStopProc', 'pending'] as const)(
    'refuses a stopped Pi transport with %s still owned', async field => {
      const f = await fixture(backend), client = f.executor.client;
      const original = client[field];
      try {
        client[field] = field === 'pending' ? new Map([['request', {}]]) : {};
        expect(f.executor.isProcessRunning()).toBe(false);
        expect(() => f.executor.prepareOfflineEffortReset()).toThrow('confirmed settings owner');
      } finally { client[field] = original; }
    });

  it('reports uncertainty and fences the same host if selection changes after persistence', async () => {
    const f = await fixture(backend);
    const update = f.manager.updatePreference.bind(f.manager);
    vi.spyOn(f.manager, 'updatePreference').mockImplementation(async (...args) => {
      const result = await update(...args);
      fs.writeFileSync(f.pointer, '{}');
      return result;
    });
    const result = await f.handler.applyPreference(f.id, backend, 'effort', undefined);
    expect(result).toMatchObject({ success: false });
    expect(result.error).toContain('durable outcome');
    expect(f.manager.getThread(f.id)?.efforts?.[backend as 'agy']).toBeUndefined();
    expect(f.executor.effort).toBe('high');
    expect(f.executor.settingsBlocked).toBe(true);
  });

  it('refuses pending native work even though there is no running process', async () => {
    const f = await fixture(backend);
    const field = backend === 'agy' ? 'shutdownUncertain' : backend === 'pi' ? 'nativeSessionMutation' : 'nativeCaptureUnconfirmed';
    f.executor[field] = true;
    expect(() => f.executor.prepareOfflineEffortReset()).toThrow();
    expect(f.executor.effort).toBe('high');
    f.executor[field] = false;
  });
});
