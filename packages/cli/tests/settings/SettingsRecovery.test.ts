import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createExecutor } from '../../src/executor';
import { DirectoryGuard } from '../../src/security/DirectoryGuard';
import { applySettingsSelection } from '../../src/settings/SettingsSelection';
import { captureSettingsSelection, hasNoSettingsSelection } from '../../src/settings/SettingsBootstrap';
import { ThreadManager } from '../../src/thread/ThreadManager';
import type { IExecutor } from '../../src/executor/IExecutor';

const isolation = vi.hoisted(() => ({ home: '' }));
vi.mock('os', async load => {
  const actual = await load<typeof import('os')>();
  const homedir = () => isolation.home;
  return { ...actual, homedir, default: { ...actual, homedir } };
});

let root: string;
let env: NodeJS.ProcessEnv;
const owned: IExecutor[] = [];
beforeEach(async () => {
  root = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'settings-recovery-')));
  isolation.home = root;
  env = { ...process.env };
  process.env.HOME = root; process.env.USERPROFILE = root;
  vi.spyOn(os, 'homedir').mockReturnValue(root);
});
afterEach(async () => {
  for (const executor of owned.splice(0)) { await executor.destroy(); await executor.waitForExit?.(); }
  process.env = env; vi.restoreAllMocks();
  await fs.promises.rm(root, { recursive: true, force: true });
});

describe('explicit control bootstrap', () => {
  it.each(['agy', 'opencode', 'kimi', 'zcode', 'dsh', 'pi', 'claude-persistent', 'codex'])('%s separates startup from saved settings', async type => {
    const backend = type === 'claude-persistent' ? 'claude' : type;
    const config: any = { type, [backend]: { model: 'obsolete-global', provider: 'saved-provider', autoApprove: false } };
    const make = (model: string | undefined, controlBootstrap: 'inherit' | 'native-default') => {
      const executor = createExecutor(new DirectoryGuard([root]), config, root, `fixture-${owned.length}`, model, 'high',
        { controlBootstrap, lifecycleHooks: false, delegationWorker: true });
      owned.push(executor); return executor as any;
    };
    const preview = make('obsolete-thread', 'native-default');
    const ordinary = make('obsolete-thread', 'inherit');
    expect(ordinary.model).toBe('obsolete-thread');
    expect(ordinary.effort).toBe('high');
    expect(preview.model).toBe(type === 'codex' ? 'obsolete-thread' : undefined);
    expect(preview.effort).toBe(type === 'codex' ? 'high' : undefined);
    const defaultPreview = make(undefined, 'native-default');
    expect(defaultPreview.model).toBe(type === 'codex' ? 'obsolete-global' : undefined);
    if (type === 'pi') { expect(preview.provider).toBeUndefined(); expect(ordinary.provider).toBe('saved-provider'); }
    if (['agy', 'opencode', 'kimi', 'zcode', 'dsh', 'pi'].includes(type)) {
      const pointer = preview.sessionFilePath;
      expect(path.relative(root, pointer).startsWith('..')).toBe(false);
      expect(path.isAbsolute(path.relative(root, pointer))).toBe(false);
      expect(preview.canPreviewSettings()).toBe(true);
      await fs.promises.writeFile(pointer + '.unknown-owner', 'retain');
      expect(preview.canPreviewSettings()).toBe(false);
      expect(await fs.promises.readFile(pointer + '.unknown-owner', 'utf8')).toBe('retain');
    }
  });

  it('captures absence but refuses a new, non-regular or multiply linked selection', async () => {
    const pointer = path.join(root, 'owned-selection');
    const absent = captureSettingsSelection(pointer); absent();
    await fs.promises.mkdir(pointer);
    expect(absent).toThrow('identity is unconfirmed');
    expect(() => captureSettingsSelection(pointer)).toThrow('identity is unconfirmed');
    const original = path.join(root, 'original'); await fs.promises.writeFile(original, 'retain');
    const link = path.join(root, 'linked'); await fs.promises.link(original, link);
    expect(() => captureSettingsSelection(link)).toThrow('identity is unconfirmed');
    expect(await fs.promises.readFile(original, 'utf8')).toBe('retain');
    const realpath = vi.spyOn(fs, 'realpathSync').mockReturnValue(path.join(root, 'redirected'));
    expect(() => captureSettingsSelection(original)).toThrow('redirected');
    realpath.mockRestore();
  });

  it('refuses dangling or foreign selection entries without traversing or deleting their targets', async () => {
    const pointer = path.join(root, 'selection.json');
    expect(hasNoSettingsSelection(pointer)).toBe(true);
    await fs.promises.mkdir(pointer);
    expect(hasNoSettingsSelection(pointer)).toBe(false);
    expect((await fs.promises.stat(pointer)).isDirectory()).toBe(true);
    expect(hasNoSettingsSelection(path.join(pointer, 'missing'))).toBe(true);
    // A non-directory parent is observational failure, not proof of absence.
    const file = path.join(root, 'file'); await fs.promises.writeFile(file, 'external');
    expect(hasNoSettingsSelection(path.join(file, 'pointer'))).toBe(false);
    expect(await fs.promises.readFile(file, 'utf8')).toBe('external');
  });
});

function controls() {
  const executor = { setModel: vi.fn(async () => ({ success: true })),
    setEffort: vi.fn(async () => ({ success: true })),
    listModels: vi.fn(async () => [{ id: 'new', displayName: 'New', supportedReasoningEfforts: ['high'] }]),
    reconcileModelEffort: vi.fn(async (_model: string | undefined, effort: string) => ({ cleared: false, effort })),
    verifySettingsSelection: vi.fn(async () => {}), fenceSettings: vi.fn() };
  return { executor, typed: executor as unknown as IExecutor };
}

describe('sequential settings confirmation', () => {
  it('confirms the saved effort and does not mutate the immutable snapshot', async () => {
    const f = controls(); const saved = Object.freeze({ model: 'old', effort: 'high' });
    expect(await applySettingsSelection(f.typed, 'agy', 'model', 'new', saved, true, () => f.executor.setModel())).toMatchObject({ success: true });
    expect(f.executor.reconcileModelEffort).toHaveBeenCalledWith('new', 'high');
    expect(f.executor.setEffort).not.toHaveBeenCalled();
    expect(f.executor.verifySettingsSelection).toHaveBeenCalledWith('new', 'high', undefined, false);
    expect(saved).toEqual({ model: 'old', effort: 'high' });
  });
  it('reports the confirmed native effort and removes the old override without replaying it', async () => {
    const f = controls(); f.executor.reconcileModelEffort.mockResolvedValue({ cleared: true, effort: 'low' });
    const result = await applySettingsSelection(f.typed, 'opencode', 'model', 'new', { effort: 'high' }, false, () => f.executor.setModel());
    expect(result).toMatchObject({ success: true, clearedEffort: true });
    expect(result.output).toContain('Native effort low');
    expect(f.executor.setEffort).not.toHaveBeenCalled(); expect(f.executor.fenceSettings).not.toHaveBeenCalled();
  });
  it.each([true, false])('distinguishes preview=%s from live partial failure without inventing incompatibility', async preview => {
    const f = controls(); f.executor.reconcileModelEffort.mockRejectedValue(new Error('synthetic transport outage'));
    const result = await applySettingsSelection(f.typed, 'pi', 'model', 'new', { effort: 'high' }, preview, () => f.executor.setModel());
    expect(result.success).toBe(false); expect(result.error).not.toContain('incompatible');
    expect(f.executor.fenceSettings).toHaveBeenCalledTimes(preview ? 0 : 1);
    expect(f.executor.verifySettingsSelection).not.toHaveBeenCalled();
  });
  it('preserves a healthy live host on structured pre-admission refusal, but fences unknown failure', async () => {
    const f = controls();
    const refused = { success: false, settingsMutation: 'none' as const, error: 'Unsupported choice' };
    expect(await applySettingsSelection(f.typed, 'opencode', 'effort', 'invalid', {}, false, async () => refused)).toBe(refused);
    expect(f.executor.fenceSettings).not.toHaveBeenCalled();
    await applySettingsSelection(f.typed, 'opencode', 'effort', 'high', {}, false, async () => ({ success: false }));
    expect(f.executor.fenceSettings).toHaveBeenCalledOnce();
  });

  it('fences a live malformed confirmation rather than allowing divergent execution', async () => {
    const f = controls(); f.executor.verifySettingsSelection.mockRejectedValue(new Error('mismatch'));
    expect((await applySettingsSelection(f.typed, 'zcode', 'model', 'new', {}, false, () => f.executor.setModel())).success).toBe(false);
    expect(f.executor.fenceSettings).toHaveBeenCalledOnce();
  });
  it('does not bootstrap a candidate absent from an existing Kimi catalog', async () => {
    const f = controls(); f.typed.cachedSettingsModels = () => [{ id: 'known', displayName: 'Known' }];
    expect((await applySettingsSelection(f.typed, 'kimi', 'model', 'new', {}, false, () => f.executor.setModel())).success).toBe(false);
    expect(f.executor.listModels).not.toHaveBeenCalled(); expect(f.executor.setModel).not.toHaveBeenCalled();
    expect(f.executor.fenceSettings).not.toHaveBeenCalled();
  });
  it('validates an effort change against the saved model rather than preview default', async () => {
    const f = controls();
    expect((await applySettingsSelection(f.typed, 'dsh', 'effort', 'high', { model: 'saved' }, true, () => f.executor.setEffort())).success).toBe(true);
    expect(f.executor.setModel).toHaveBeenCalledWith('saved');
    expect(f.executor.verifySettingsSelection).toHaveBeenCalledWith('saved', 'high', undefined, false);
  });
  it.each(['claude', 'codex'] as const)('preserves %s cold/next-turn contract', async backend => {
    const f = controls();
    expect((await applySettingsSelection(f.typed, backend, 'model', 'new', { effort: 'high' }, true, () => f.executor.setModel())).success).toBe(true);
    expect(f.executor.verifySettingsSelection).not.toHaveBeenCalled(); expect(f.executor.setEffort).not.toHaveBeenCalled();
  });
});

describe('locked preference persistence', () => {
  it('checks expiry after a queued fresh read and preserves unrelated preferences', async () => {
    const manager = await ThreadManager.initialize(root); const id = manager.getDefaultThread().id;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const earlier = (manager as any).commit(async (catalog: any) => {
      await gate; catalog.threads[id].models = { codex: 'other-model' };
    });
    let valid = true;
    const pending = manager.updatePreference(id, 'agy', 'model', 'new', fresh => {
      expect(fresh.models?.codex).toBe('other-model');
      if (!valid) throw new Error('expired');
    });
    const rejected = expect(pending).rejects.toThrow('expired');
    valid = false; release(); await earlier; await rejected;
    expect(manager.getThread(id)?.models).toEqual({ codex: 'other-model' });
    await manager.updatePreference(id, 'agy', 'model', 'new', () => {});
    expect(manager.getThread(id)?.models).toEqual({ codex: 'other-model', agy: 'new' });
  });
  it('does not pretend a deadline cancels replacement after the locked guard admitted it', async () => {
    const manager = await ThreadManager.initialize(root); const id = manager.getDefaultThread().id;
    let valid = true;
    await manager.updatePreference(id, 'agy', 'model', 'admitted', () => {
      expect(valid).toBe(true);
      // Expiry after this callback cannot revoke the admitted atomic write.
      valid = false;
    });
    const loaded = await ThreadManager.initialize(root);
    expect(loaded.getThread(id)?.models?.agy).toBe('admitted');
  });

  it('effort reset changes only effort and rejects pending context reset inside the lock', async () => {
    const manager = await ThreadManager.initialize(root); const id = manager.getDefaultThread().id;
    await manager.updateThread(id, { models: { agy: 'old' }, efforts: { agy: 'high', codex: 'low' }, speeds: { codex: 'priority' } });
    await manager.updatePreference(id, 'agy', 'effort', 'auto', () => {});
    expect(manager.getThread(id)).toMatchObject({ models: { agy: 'old' }, efforts: { codex: 'low' }, speeds: { codex: 'priority' } });
    await manager.contextResets.begin(id);
    await expect(manager.updatePreference(id, 'agy', 'model', 'new', () => {})).rejects.toThrow('incomplete conversation reset');
    const fresh = await ThreadManager.initialize(root);
    expect(fresh.getThread(id)?.models?.agy).toBe('old');
  });
});
