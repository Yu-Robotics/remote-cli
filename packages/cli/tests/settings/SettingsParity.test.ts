import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { DirectoryGuard } from '../../src/security/DirectoryGuard';
import { OpenCodeExecutor } from '../../src/executor/OpenCodeExecutor';
import { KimiExecutor } from '../../src/executor/KimiExecutor';
import { ZCodeExecutor } from '../../src/executor/ZCodeExecutor';
import { DshExecutor } from '../../src/executor/DshExecutor';
import { CodexAppServerExecutor } from '../../src/executor/CodexAppServerExecutor';
import { PiExecutor } from '../../src/executor/PiExecutor';
import { applySettingsSelection } from '../../src/settings/SettingsSelection';
import { SettingsPreviewFile } from '../../src/settings/SettingsPreviewFile';
import { historyIdentity } from '../../src/delegation/NativeHistoryFiles';
import { ThreadManager } from '../../src/thread/ThreadManager';
import { MessageHandler } from '../../src/client/MessageHandler';

const isolation = vi.hoisted(() => ({ home: '' }));
vi.mock('os', async load => {
  const actual = await load<typeof import('os')>();
  const homedir = () => isolation.home;
  return { ...actual, homedir, default: { ...actual, homedir } };
});
let root: string;
const owned: Array<{ destroy(): Promise<void> }> = [];
beforeEach(async () => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'settings-parity-')));
  // Match the native realpath used by history identity checks on Windows.
  expect(root).toBe(await fs.promises.realpath(root));
  isolation.home = root; vi.stubEnv('HOME', root); vi.stubEnv('USERPROFILE', root);
});
afterEach(async () => {
  for (const executor of owned.splice(0)) await executor.destroy();
  vi.restoreAllMocks(); vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true });
});

async function applySavedPreference(executor: any, backend: string, kind: 'model' | 'effort' = 'model') {
  const manager = await ThreadManager.initialize(root), id = manager.getDefaultThread().id;
  const candidate = backend === 'pi' ? 'native/candidate' : 'candidate';
  if (kind === 'effort') executor.model = candidate;
  await manager.updateThread(id, { backend: backend as any, workingDirectory: root,
    models: { [backend]: kind === 'effort' ? candidate : 'obsolete', claude: 'unrelated' }, efforts: { [backend]: 'high', claude: 'low' } });
  const handler: any = Object.create(MessageHandler.prototype);
  const preview = vi.fn(() => { throw new Error('Saved controls must not use a preview'); });
  Object.assign(handler, { threadManager: manager, threadPool: { getBackendKey: () => backend,
    getExecutor: () => executor, getExistingExecutor: () => executor, retireColdSettingsExecutor: vi.fn() },
    settingsService: { invalidate: vi.fn() }, settingsCatalogReader: { withExecutor: preview },
    executorConfiguration: () => ({ type: backend, [backend]: { model: 'obsolete-global' } }), isDestroyed: false });
  const persist = vi.spyOn(manager, 'updatePreference');
  const result = await handler.applyPreference(id, backend, kind, kind === 'effort' ? 'low' : candidate);
  expect(preview).not.toHaveBeenCalled(); expect(handler.threadPool.retireColdSettingsExecutor).not.toHaveBeenCalled();
  return { result, thread: manager.getThread(id), persist };
}

function acpFixture(Backend: any) {
  const state: Record<string, string> = { model: 'native-default', mode: 'default', effort: 'low', thinking: 'low', thought: 'low', reasoning_effort: 'low' };
  let token: object | undefined = {};
  const options = () => Object.entries(state).map(([id, currentValue]) => ({ id, type: 'select', name: id, currentValue,
    options: (id === 'model' ? ['candidate', 'obsolete'] : id === 'mode' ? ['default'] : ['low', 'high']).map(value => ({ value, name: value })) }));
  const client = {
    initialize: vi.fn(async () => ({})), sessionLifecycle: () => token,
    newSession: vi.fn(async () => { throw new Error('No new session is allowed'); }),
    loadSession: vi.fn(async () => ({ sessionId: 'saved', configOptions: options() })),
    setConfigOption: vi.fn(async (_id: string, key: string, value: string) => {
      token = {}; if (value === 'obsolete') throw new Error('Obsolete startup model');
      state[key] = value; return { configOptions: options() };
    }),
    prompt: vi.fn(), sendCancel: vi.fn(), deleteSession: vi.fn(async () => {}),
    destroy: vi.fn(() => { token = undefined; }), waitForExit: vi.fn(async () => {}),
  };
  const pointer = path.join(root, 'saved.json');
  fs.writeFileSync(pointer, JSON.stringify({ id: 'saved', cwd: root }));
  const executor = new Backend(new DirectoryGuard([root]), { initialWorkingDirectory: root, threadId: 'saved',
    sessionBaseDir: root, model: 'obsolete', effort: 'high', autoApprove: false, clientFactory: () => client,
    modelCatalogQuery: async () => [{ id: 'candidate', displayName: 'Candidate' }] });
  owned.push(executor);
  return { executor, client, pointer, state, options, exit: () => { token = undefined; } };
}

describe.each([['opencode', OpenCodeExecutor], ['kimi', KimiExecutor], ['zcode', ZCodeExecutor], ['dsh', DshExecutor]] as const)(
  '%s saved controls', (backend, Backend) => {
    it('sets offline effort on the saved model instead of the native bootstrap default', async () => {
      const f = acpFixture(Backend), pointer = fs.readFileSync(f.pointer);
      const { result, thread, persist } = await applySavedPreference(f.executor, backend, 'effort');
      expect(result.success).toBe(true); expect(thread?.models?.[backend]).toBe('candidate');
      expect(thread?.efforts?.[backend]).toBe('low'); expect(persist).toHaveBeenCalledOnce();
      const settings = f.client.setConfigOption.mock.calls.filter(([, key]) => key !== 'mode');
      expect(settings).toHaveLength(2); expect(settings[0]).toEqual(['saved', 'model', 'candidate']);
      expect(settings[1][2]).toBe('low'); expect(f.client.loadSession).toHaveBeenCalledOnce();
      expect(f.client.newSession).not.toHaveBeenCalled(); expect(fs.readFileSync(f.pointer)).toEqual(pointer);
    });
    it('loads exact history without old startup settings and accepts native effort selection', async () => {
      const f = acpFixture(Backend), before = fs.readFileSync(f.pointer);
      const { result, thread, persist } = await applySavedPreference(f.executor, backend);
      expect(result).toMatchObject({ success: true, clearedEffort: true });
      expect(thread?.models?.[backend]).toBe('candidate'); expect(thread?.efforts?.[backend]).toBeUndefined();
      expect(thread?.models?.claude).toBe('unrelated'); expect(thread?.efforts?.claude).toBe('low');
      expect(persist).toHaveBeenCalledOnce(); expect(persist.mock.calls[0][5]).toBe(true);
      expect(result.output).toContain('Native effort low');
      expect(f.client.loadSession).toHaveBeenCalledWith('saved', root, undefined, expect.any(Function));
      expect(f.client.newSession).not.toHaveBeenCalled(); expect(f.client.prompt).not.toHaveBeenCalled();
      expect(f.client.setConfigOption.mock.calls.every(([, key, value]) => key === 'mode' || key === 'model' && value === 'candidate')).toBe(true);
      expect(fs.readFileSync(f.pointer)).toEqual(before); expect(f.executor.getSessionId()).toBe('saved');
      expect(f.executor.effort).toBeUndefined();
    });

    it('retires a rejected cold control so ordinary execution cannot silently use its native default', async () => {
      const f = acpFixture(Backend), before = fs.readFileSync(f.pointer);
      const result = await f.executor.withSavedSettingsControl(() => applySettingsSelection(f.executor, backend,
        'model', 'absent', { model: 'obsolete' }, false, () => f.executor.setModel('absent')));
      expect(result.success).toBe(false); expect(f.client.destroy).toHaveBeenCalled();
      expect(f.executor.isProcessRunning()).toBe(false); expect(f.executor.settingsBlocked).toBe(false);
      expect(f.executor.model).toBe('obsolete'); expect(fs.readFileSync(f.pointer)).toEqual(before);
    });

    it.each(['missing-file', 'load-failure', 'wrong-id', 'exit-before-save'] as const)('preserves selection on %s', async fault => {
      const f = acpFixture(Backend), before = fs.readFileSync(f.pointer);
      if (fault === 'missing-file') fs.unlinkSync(f.pointer);
      if (fault === 'load-failure') f.client.loadSession.mockRejectedValue(new Error('Session not found'));
      if (fault === 'wrong-id') f.client.loadSession.mockResolvedValue({ sessionId: 'foreign', configOptions: f.options() });
      await expect(f.executor.withSavedSettingsControl(async () => {
        f.exit(); f.executor.assertSettingsControlCurrent();
      })).rejects.toThrow();
      expect(f.client.newSession).not.toHaveBeenCalled();
      expect(fs.existsSync(f.pointer)).toBe(fault !== 'missing-file');
      if (fault !== 'missing-file') expect(fs.readFileSync(f.pointer)).toEqual(before);
    });

    it.each(['high', 'invalid'] as const)('retains compatible effort and rejects unadvertised %s', async effort => {
      const f = acpFixture(Backend);
      for (const key of ['effort', 'thinking', 'thought', 'reasoning_effort']) f.state[key] = effort;
      const result = await f.executor.withSavedSettingsControl(() => applySettingsSelection(f.executor, backend,
        'model', 'candidate', { effort: 'high' }, false, () => f.executor.setModel('candidate')));
      expect(result.success).toBe(effort === 'high'); expect(result.clearedEffort).not.toBe(true);
      expect(f.executor.settingsBlocked).toBe(effort === 'invalid');
    });
  });

function piFixture() {
  const file = path.join(root, 'history.jsonl');
  fs.writeFileSync(file, JSON.stringify({ type: 'session', id: 'saved', cwd: root }) + '\n');
  const pointer = path.join(root, 'saved.json');
  fs.writeFileSync(pointer, JSON.stringify({ id: 'saved', sessionFile: file, cwd: root }));
  let running = false, launch: any, processIdentity = {};
  let nativeId = 'saved';
  let model = { provider: 'native', id: 'default' }, effort = 'low';
  const client: any = {
    start: vi.fn(async () => { expect(launch.model).toBeUndefined(); expect(launch.thinking).toBeUndefined(); expect(launch.provider).toBeUndefined(); running = true; }), stop: vi.fn(async () => { running = false; }), waitForExit: vi.fn(async () => {}),
    runningProcessIdentity: () => running ? processIdentity : undefined,
    isRunning: () => running, isOfflineSettingsIdle: () => !running, onEvent: () => () => {}, send: vi.fn(),
    updateLaunch: (value: any) => { launch = { ...launch, ...value }; },
    request: vi.fn(async (command: any) => {
      if (command.type === 'get_state') return { success: true, data: { sessionId: nativeId, sessionFile: file, model, thinkingLevel: effort } };
      if (command.type === 'get_available_models') return { success: true, data: { models: [{ id: 'candidate', provider: 'native', reasoning: true }] } };
      if (command.type === 'get_available_thinking_levels') return { success: true, data: { levels: ['low', 'high'] } };
      if (command.type === 'set_model') { model = { provider: command.provider, id: command.modelId }; return { success: true }; }
      if (command.type === 'set_thinking_level') { effort = command.level; return { success: true }; }
      throw new Error('Unexpected native request');
    }),
  };
  client.bindRunningProcess = () => (command: any) => { if (!running) throw new Error('Retired'); return client.request(command); };
  const executor = new PiExecutor(new DirectoryGuard([root]), { threadId: 'saved', sessionBaseDir: root,
    initialWorkingDirectory: root, model: 'obsolete', effort: 'high', provider: 'stale',
    clientFactory: value => { launch = value; return client; } });
  owned.push(executor);
  return { executor, client, pointer, file, launch: () => launch, effort: (value: string) => { effort = value; },
    replaceProcess: () => { processIdentity = {}; }, replaceSession: () => { nativeId = 'foreign'; } };
}

describe('Pi saved controls', () => {
  it('sets offline effort against the exact saved model and keeps its history', async () => {
    const f = piFixture(), pointer = fs.readFileSync(f.pointer), history = fs.readFileSync(f.file);
    const { result, thread, persist } = await applySavedPreference(f.executor, 'pi', 'effort');
    expect(result.success).toBe(true); expect(thread?.models?.pi).toBe('native/candidate');
    expect(thread?.efforts?.pi).toBe('low'); expect(persist).toHaveBeenCalledOnce();
    const changes = f.client.request.mock.calls.map(([c]: any[]) => c).filter((c: any) => c.type.startsWith('set_'));
    expect(changes).toEqual([{ type: 'set_model', provider: 'native', modelId: 'candidate' }, { type: 'set_thinking_level', level: 'low' }]);
    expect(f.client.start).toHaveBeenCalledOnce(); expect(fs.readFileSync(f.pointer)).toEqual(pointer);
    expect(fs.readFileSync(f.file)).toEqual(history);
  });
  it.each([undefined, 'high'])('clears a saved model override on the already default-bootstrapped exact history (effort=%s)', async effort => {
    const f = piFixture(), pointer = fs.readFileSync(f.pointer), history = fs.readFileSync(f.file);
    const result = await f.executor.withSavedSettingsControl(() => applySettingsSelection(f.executor, 'pi', 'model',
      undefined, { model: 'obsolete', effort }, false, async () => { await f.executor.clearModel(); return { success: true }; }));
    expect(result.success).toBe(true); expect(result.clearedEffort).toBe(effort ? true : undefined);
    expect(f.client.start).toHaveBeenCalledOnce(); expect(f.client.stop).not.toHaveBeenCalled();
    expect(fs.readFileSync(f.pointer)).toEqual(pointer); expect(fs.readFileSync(f.file)).toEqual(history);
    expect(f.launch().model).toBeUndefined(); expect((f.executor as any).settingsBlocked).toBe(false);
  });

  it.each(['process', 'session', 'effort'] as const)('rejects changed native %s before confirming a saved control', async fault => {
    const f = piFixture(), pointer = fs.readFileSync(f.pointer), original = f.client.request.getMockImplementation();
    f.client.request.mockImplementation(async (command: any) => {
      const result = await original(command);
      if (command.type === 'set_model') {
        if (fault === 'process') f.replaceProcess();
        if (fault === 'session') f.replaceSession();
        if (fault === 'effort') f.effort('invalid');
      }
      return result;
    });
    const result = await f.executor.withSavedSettingsControl(() => applySettingsSelection(f.executor, 'pi', 'model',
      'native/candidate', { effort: 'high' }, false, () => f.executor.setModel('native/candidate')));
    expect(result.success).toBe(false); expect((f.executor as any).settingsBlocked).toBe(true);
    expect(fs.readFileSync(f.pointer)).toEqual(pointer); expect(f.client.stop).toHaveBeenCalled();
    expect(f.client.start).toHaveBeenCalledOnce();
  });

  it('refuses queued persistence after the exact control process is replaced', async () => {
    const f = piFixture(), pointer = fs.readFileSync(f.pointer);
    await expect(f.executor.withSavedSettingsControl(async () => {
      const result = await applySettingsSelection(f.executor, 'pi', 'model', 'native/candidate', {}, false,
        () => f.executor.setModel('native/candidate'));
      expect(result.success).toBe(true);
      f.replaceProcess(); f.executor.assertSettingsControlCurrent();
    })).rejects.toThrow('transport changed');
    expect(fs.readFileSync(f.pointer)).toEqual(pointer); expect(f.client.stop).toHaveBeenCalled();
  });

  it.each([false, true])('preserves exact native history with adopted=%s and omits only startup preferences', async adopted => {
    const f = piFixture();
    (f.executor as any).adopted = adopted;
    fs.writeFileSync(f.pointer, JSON.stringify({ id: 'saved', sessionFile: f.file, cwd: root, adopted }));
    const before = fs.readFileSync(f.pointer), history = fs.readFileSync(f.file);
    const { result, thread, persist } = await applySavedPreference(f.executor, 'pi');
    expect(result).toMatchObject({ success: true, clearedEffort: true });
    expect(thread?.models?.pi).toBe('native/candidate'); expect(thread?.efforts?.pi).toBeUndefined();
    expect(thread?.models?.claude).toBe('unrelated'); expect(persist).toHaveBeenCalledOnce();
    expect(f.launch()).toMatchObject({ sessionFile: f.file, sessionId: 'saved', provider: 'native', thinking: undefined });
    expect(fs.readFileSync(f.pointer)).toEqual(before); expect(fs.readFileSync(f.file)).toEqual(history);
    expect(f.client.request.mock.calls.some(([c]: any[]) => c.type === 'new_session')).toBe(false);
  });

  it.each(['missing', 'wrong-id', 'startup-error', 'lost-process'] as const)('does not replace history on %s', async fault => {
    const f = piFixture(), before = fs.readFileSync(f.pointer);
    if (fault === 'missing') fs.unlinkSync(f.file);
    if (fault === 'wrong-id') f.client.request.mockResolvedValue({ success: true, data: { sessionId: 'foreign', sessionFile: f.file } });
    if (fault === 'startup-error') f.client.start.mockRejectedValue(new Error('Unavailable'));
    await expect(f.executor.withSavedSettingsControl(async () => { await f.client.stop(); await f.executor.setModel('native/candidate'); f.executor.assertSettingsControlCurrent(); })).rejects.toThrow();
    expect(fs.readFileSync(f.pointer)).toEqual(before);
    expect(f.client.request.mock.calls.some(([c]: any[]) => c.type === 'new_session')).toBe(false);
  });
});

it('commits model and confirmed effort removal together under the same fresh guard', async () => {
  const manager = await ThreadManager.initialize(root), id = manager.getDefaultThread().id;
  await manager.updateThread(id, { models: { agy: 'obsolete', codex: 'keep' }, efforts: { agy: 'high', codex: 'low' } });
  const guard = vi.fn(fresh => { expect(fresh.efforts.agy).toBe('high'); });
  await manager.updatePreference(id, 'agy', 'model', 'candidate', guard, true);
  expect(guard).toHaveBeenCalledOnce();
  expect(manager.getThread(id)).toMatchObject({ models: { agy: 'candidate', codex: 'keep' }, efforts: { codex: 'low' } });
  expect(manager.getThread(id)?.efforts?.agy).toBeUndefined();
});

it.each(['own', 'changed', 'preexisting', 'hardlink'] as const)('cleans only captured metadata: %s', async scenario => {
  const file = path.join(root, 'metadata.json'), external = path.join(root, 'external.json');
  if (scenario === 'preexisting') fs.writeFileSync(file, 'original');
  const receipt = new SettingsPreviewFile(file);
  fs.writeFileSync(file, 'owned'); receipt.recordWrite();
  if (scenario === 'changed') fs.writeFileSync(file, 'replacement');
  if (scenario === 'hardlink') fs.linkSync(file, external);
  await receipt.remove();
  expect(fs.existsSync(file)).toBe(scenario !== 'own');
  if (scenario === 'hardlink') expect(fs.readFileSync(external, 'utf8')).toBe('owned');
});

it.runIf(process.platform === 'win32')('retains metadata with a noncanonical Windows drive spelling', async () => {
  const alias = root[0] === root[0].toUpperCase()
    ? root[0].toLowerCase() + root.slice(1) : root[0].toUpperCase() + root.slice(1);
  expect(fs.realpathSync(alias)).toBe(alias);
  expect(await fs.promises.realpath(alias)).toBe(root);
  const file = path.join(alias, 'metadata.json');
  const receipt = new SettingsPreviewFile(file);
  fs.writeFileSync(file, 'retain'); receipt.recordWrite();
  await expect(historyIdentity(file, 'file')).rejects.toThrow('Native path is redirected');
  await receipt.remove();
  expect(fs.readFileSync(path.join(root, 'metadata.json'), 'utf8')).toBe('retain');
});

it('restores exact Codex preview pointer and sandbox cleanup without touching a sibling', async () => {
  const executor = new CodexAppServerExecutor(new DirectoryGuard([root]), { threadId: 'metadata-fixture', initialWorkingDirectory: root });
  owned.push(executor);
  const cleanup = executor.prepareMetadataCleanup('metadata-fixture'), raw = executor as any;
  raw.setThreadId('native-preview'); raw.sandbox.configure({ mode: 'danger-full-access' });
  const sibling = path.join(path.dirname(raw.sessionFilePath), 'sibling.json'); fs.writeFileSync(sibling, 'retain');
  await executor.destroy(); await executor.waitForExit(); await cleanup();
  expect(fs.existsSync(raw.sessionFilePath)).toBe(false);
  expect(fs.existsSync(path.join(root, '.remote-cli', 'codex-sandbox', 'metadata-fixture.json'))).toBe(false);
  expect(fs.readFileSync(sibling, 'utf8')).toBe('retain');
});
