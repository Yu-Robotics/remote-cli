import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SettingsCatalogReader, configuredBackendModel, metadataConfiguration } from '../../src/settings/SettingsCatalog';
import type { IExecutor } from '../../src/executor/IExecutor';
import type { DirectoryGuard } from '../../src/security/DirectoryGuard';
import type { Thread } from '../../src/thread/types';
import type { ExecutorConfig } from '../../src/types/config';

const policies = vi.hoisted(() => ({ codex: new Map<string, any>(), claude: new Map<string, any>(), reads: vi.fn() }));
vi.mock('../../src/executor/CodexSandbox', () => ({ CodexSandbox: class {
  constructor(_guard: unknown, private configured: any, private id: string) { policies.reads('codex', id); }
  getConfig() { return policies.codex.get(this.id) ?? this.configured; }
} }));
vi.mock('../../src/executor/claude/ClaudeSandbox', () => ({ ClaudeSandbox: class {
  constructor(_guard: unknown, private configured: any, private id: string) { policies.reads('claude', id); }
  getConfig() { return policies.claude.get(this.id) ?? this.configured; }
} }));

const guard = {} as DirectoryGuard;
const thread: Thread = { id: 'parent-thread', name: 'parent', workingDirectory: '/workspace/example-project', sessionId: null,
  createdAt: 0, lastActiveAt: 0, models: { codex: 'configured-codex', claude: 'configured-claude' },
  efforts: { codex: 'high', claude: 'medium' } };
const config: ExecutorConfig = { type: 'codex', codex: { model: 'global-codex' }, claude: { model: 'global-claude' } };

function fixture(overrides: Partial<IExecutor> = {}) {
  const executor = {
    destroy: vi.fn(async () => {}), waitForExit: vi.fn(async () => {}), deleteThreadData: vi.fn(async () => {}),
    execute: vi.fn(), setModel: vi.fn(async () => ({ success: true })), clearModel: vi.fn(), setEffort: vi.fn(),
    getExecutionMetadata: vi.fn(() => ({ model: 'model-b', modelSource: 'reported', reasoningEffort: 'high', effortSource: 'reported' })),
    listModels: vi.fn(async () => [
      { id: 'model-a', displayName: 'Model A', isDefault: true },
      { id: 'model-b', displayName: 'Model B', isCurrent: true, description: 'Native model' },
    ]),
    listEfforts: vi.fn(async () => ({ choices: [{ value: 'high', displayName: 'High' }], current: 'high', default: 'medium', supportsReset: true })),
    ...overrides,
  } as unknown as IExecutor;
  const factory = vi.fn(() => executor);
  const reader = new SettingsCatalogReader(guard, factory as any);
  return { executor, factory, reader };
}

beforeEach(() => { policies.codex.clear(); policies.claude.clear(); policies.reads.mockClear(); });
afterEach(() => { vi.useRealTimers(); });

describe('isolated native settings catalogs', () => {
  it.each(['success', 'unsupported', 'release-hangs'] as const)('releases settled native metadata and exact local files: %s', async mode => {
    vi.useFakeTimers();
    const events: string[] = [];
    const remove = vi.fn(async () => { events.push('remove'); });
    const f = fixture({ prepareMetadataCleanup: vi.fn(() => remove),
      releaseMetadataSession: vi.fn(async () => { events.push('release');
        if (mode === 'unsupported') throw new Error('Unsupported');
        if (mode === 'release-hangs') await new Promise(() => {});
      }), destroy: vi.fn(async () => { events.push('destroy'); }),
      waitForExit: vi.fn(async () => { events.push('exit'); }) });
    const request = f.reader.read(config, thread, 'codex', 'opencode', 'model');
    await vi.advanceTimersByTimeAsync(2_001); await request;
    expect(events).toEqual(['release', 'destroy', 'exit', 'remove']);
    expect(remove).toHaveBeenCalledOnce(); expect(f.executor.deleteThreadData).not.toHaveBeenCalled();
  });

  it.each([true, false])('allows exact late cleanup only with confirmed exit=%s', async exited => {
    vi.useFakeTimers(); let settle!: (value: any[]) => void;
    const remove = vi.fn(async () => {}), release = vi.fn(async () => {});
    const f = fixture({ prepareMetadataCleanup: () => remove, releaseMetadataSession: release,
      listModels: () => new Promise(resolve => { settle = resolve; }),
      waitForExit: async () => { if (!exited) throw new Error('Unconfirmed exit'); } });
    const request = f.reader.read(config, thread, 'codex', 'opencode', 'model');
    const failed = expect(request).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(10_001); await failed;
    expect(remove).not.toHaveBeenCalled(); expect(release).not.toHaveBeenCalled();
    settle([]); await vi.advanceTimersByTimeAsync(0);
    expect(remove).toHaveBeenCalledTimes(exited ? 1 : 0);
  });

  it('bounds local cleanup without reviving an expired operation', async () => {
    vi.useFakeTimers(); const f = fixture({ prepareMetadataCleanup: () => async () => new Promise<void>(() => {}) });
    const request = f.reader.read(config, thread, 'codex', 'codex', 'model');
    const failed = expect(request).rejects.toThrow('Metadata cleanup did not finish');
    await vi.advanceTimersByTimeAsync(10_001); await failed;
    expect(f.executor.destroy).toHaveBeenCalledOnce();
  });

  it('uses the original AGY catalog for main-thread previews and the account catalog for worker preferences', async () => {
    const f = fixture();
    await f.reader.read(config, thread, 'agy', 'agy', 'model');
    expect(f.executor.listModels).toHaveBeenLastCalledWith({ threadId: thread.id });
    await f.reader.read(config, thread, 'codex', 'agy', 'model');
    expect(f.executor.listModels).toHaveBeenLastCalledWith();
  });

  it('queries native speed capability only for negotiated model cards and preserves target preferences', async () => {
    const listSpeeds = vi.fn(async () => ({ choices: [{ value: 'priority', displayName: 'Native Fast', description: 'Native description' }], default: null }));
    const f = fixture({ listSpeeds, setSpeed: vi.fn() });
    expect((await f.reader.read(config, thread, 'codex', 'codex', 'model')).speed).toBeUndefined();
    expect(listSpeeds).not.toHaveBeenCalled();
    const result = await f.reader.read(config, { ...thread, speeds: { codex: 'priority' } }, 'codex', 'codex', 'model', true);
    expect(result.speed).toMatchObject({ configuredValue: 'priority', defaultValue: null,
      choices: [{ value: 'priority', label: 'Native Fast', description: 'Native description' }] });
    expect((f.factory.mock.calls.at(-1) as any[])[6]).toMatchObject({ speed: 'priority', delegationWorker: true });
    expect(f.executor.execute).not.toHaveBeenCalled();
  });
  it('resolves saved policy using the real parent ID before creating an isolated synthetic identity', async () => {
    policies.codex.set(thread.id, { mode: 'workspace-write', networkAccess: false });
    const f = fixture();
    const menu = await f.reader.read(config, thread, 'codex', 'codex', 'model');
    const call = f.factory.mock.calls[0] as any[];
    expect(call[1].codex.sandbox).toEqual({ mode: 'workspace-write', networkAccess: false });
    expect(call[3]).toMatch(/^settings-meta-/);
    expect(call[3]).not.toBe(thread.id);
    expect(call[4]).toBe('configured-codex');
    expect(call[5]).toBe('high');
    expect(call[6]).toEqual({ lifecycleHooks: false, delegationWorker: true, controlBootstrap: 'native-default' });
    expect(policies.reads.mock.calls.every(([, id]) => id === thread.id)).toBe(true);
    expect(menu).toMatchObject({ effectiveValue: 'configured-codex', effectiveSource: 'configured', defaultValue: 'model-a', supportsReset: true });
    expect(f.executor.deleteThreadData).not.toHaveBeenCalled();
    expect(f.executor.execute).not.toHaveBeenCalled();
  });

  it.each(['codex', 'claude'] as const)('fails closed before a cross-backend query from a restricted %s parent', async backend => {
    policies[backend].set(thread.id, { mode: 'read-only' });
    const f = fixture();
    await expect(f.reader.read(config, thread, backend, 'agy', 'model')).rejects.toThrow('coordinator sandbox is enabled');
    expect(f.factory).not.toHaveBeenCalled();
  });

  it('injects the target policy without widening it or changing the original config', async () => {
    policies.claude.set(thread.id, { mode: 'workspace-write', networkAccess: true });
    const effective = metadataConfiguration(config, guard, thread.id, 'codex', 'claude');
    expect(effective.type).toBe('claude-persistent');
    expect(effective.claude?.sandbox).toEqual({ mode: 'workspace-write', networkAccess: true });
    expect(config.claude?.sandbox).toBeUndefined();
    expect(configuredBackendModel(effective, 'claude')).toBe('global-claude');
    expect(configuredBackendModel(effective, 'agy')).toBeUndefined();
  });

  it('uses distinct synthetic identities for concurrent previews and joins shutdown while retaining resources without anchored deletion proof', async () => {
    const f = fixture();
    const events: string[] = [];
    vi.mocked(f.executor.destroy).mockImplementation(async () => { events.push('destroy'); });
    vi.mocked(f.executor.waitForExit!).mockImplementation(async () => { events.push('exit'); });
    vi.mocked(f.executor.deleteThreadData!).mockImplementation(async () => { events.push('delete'); });
    await f.reader.read(config, thread, 'codex', 'claude', 'model');
    await f.reader.read(config, thread, 'codex', 'codex', 'model');
    const ids = f.factory.mock.calls.map(call => (call as any[])[3]);
    expect(new Set(ids).size).toBe(2);
    expect(events).toEqual(['destroy', 'exit', 'destroy', 'exit']);
  });

  it('distinguishes configured preferences from native current/default metadata and never assumes first is current', async () => {
    const f = fixture({ listModels: vi.fn(async () => [{ id: 'first', displayName: 'First' }]) });
    expect(await f.reader.read(config, thread, 'codex', 'codex', 'model')).toMatchObject({
      effectiveValue: 'configured-codex', effectiveSource: 'configured', defaultValue: undefined,
    });
    const noPreference = { ...thread, models: undefined };
    expect(await f.reader.read({ type: 'agy' }, noPreference, 'agy', 'agy', 'model')).toMatchObject({
      effectiveValue: undefined, effectiveSource: 'unknown', defaultValue: undefined,
    });
    expect(await f.reader.read({ type: 'codex', codex: { model: 'global-codex' } }, noPreference, 'codex', 'codex', 'model')).toMatchObject({
      effectiveValue: 'global-codex', effectiveSource: 'configured',
    });
  });

  it('does not offer a model reset without native clear or a configured fallback setter', async () => {
    const f = fixture({ clearModel: undefined, setModel: undefined });
    expect((await f.reader.read(config, thread, 'codex', 'codex', 'model')).supportsReset).toBe(false);
    const fallback = fixture({ clearModel: undefined });
    expect((await fallback.reader.read(config, thread, 'codex', 'codex', 'model')).supportsReset).toBe(true);
  });

  it.each(['pi', 'opencode', 'kimi', 'zcode', 'dsh'] as const)('does not label the %s preview default as the original thread effort', async backend => {
    const f = fixture();
    expect(await f.reader.read(config, thread, 'codex', backend, 'effort')).toMatchObject({
      choices: [{ value: 'high', label: 'High' }], effectiveValue: undefined, defaultValue: 'medium',
      effectiveSource: 'unknown', supportsReset: true,
    });
  });

  it('does not label configured-only effort as a reported native current value', async () => {
    const f = fixture({ getExecutionMetadata: () => ({ modelSource: 'configured', effortSource: 'configured' }) });
    expect((await f.reader.read(config, thread, 'codex', 'codex', 'effort')).effectiveSource).toBe('configured');
    vi.mocked(f.executor.listEfforts!).mockResolvedValue({ choices: [], supportsReset: false, unavailableReason: 'Not exposed' });
    expect(await f.reader.read(config, thread, 'codex', 'claude', 'effort')).toMatchObject({
      effectiveValue: 'medium', effectiveSource: 'configured', supportsReset: false, unavailableReason: 'Not exposed',
    });
  });

  it('does not relabel a configured model match as a native observation', async () => {
    const f = fixture({ getExecutionMetadata: () => ({ modelSource: 'configured', effortSource: 'unknown' }) });
    expect((await f.reader.read(config, thread, 'codex', 'agy', 'model')).effectiveSource).toBe('unknown');
  });

  it.each(['listModels', 'listEfforts'] as const)('treats absent %s as unavailable rather than prompting the agent', async method => {
    const f = fixture({ [method]: undefined });
    await expect(f.reader.read(config, thread, 'codex', 'codex', method === 'listModels' ? 'model' : 'effort')).rejects.toThrow('does not expose');
    expect(f.executor.execute).not.toHaveBeenCalled();
    expect(f.executor.destroy).toHaveBeenCalledTimes(1);
    expect(f.executor.deleteThreadData).not.toHaveBeenCalled();
  });

  it('cleans up a settled catalog failure but retains data when native exit is uncertain', async () => {
    const f = fixture({ listModels: vi.fn(async () => { throw new Error('Catalog failed'); }) });
    await expect(f.reader.read(config, thread, 'codex', 'codex', 'model')).rejects.toThrow('Catalog failed');
    expect(f.executor.deleteThreadData).not.toHaveBeenCalled();
    vi.mocked(f.executor.waitForExit!).mockRejectedValueOnce(new Error('Exit not confirmed'));
    await expect(f.reader.read(config, thread, 'codex', 'codex', 'model')).rejects.toThrow('Exit not confirmed');
    expect(f.executor.deleteThreadData).not.toHaveBeenCalled();
  });

  it('bounds a hanging metadata RPC and retains unresolved preview data rather than deleting it', async () => {
    vi.useFakeTimers();
    let reject!: (error: Error) => void;
    const f = fixture({ listModels: vi.fn(() => new Promise((_resolve, fail) => { reject = fail; })) });
    const opening = f.reader.read(config, thread, 'codex', 'codex', 'model');
    const failure = expect(opening).rejects.toThrow('timed out');
    await vi.advanceTimersByTimeAsync(10_001);
    expect(f.executor.destroy).toHaveBeenCalledTimes(1);
    reject(new Error('Stopped'));
    await failure;
    expect(f.executor.destroy).toHaveBeenCalledTimes(1);
    expect(f.executor.waitForExit).toHaveBeenCalledTimes(1);
    expect(f.executor.deleteThreadData).not.toHaveBeenCalled();
  });

  it.each(['confirmed', 'destroy-hangs', 'exit-hangs'] as const)('bounds a never-settling request with %s shutdown', async shutdown => {
    vi.useFakeTimers();
    const pending = () => new Promise<never>(() => {});
    const f = fixture({ listModels: vi.fn(pending),
      ...(shutdown === 'destroy-hangs' ? { destroy: vi.fn(pending) } : {}),
      ...(shutdown === 'exit-hangs' ? { waitForExit: vi.fn(pending) } : {}) });
    const result = f.reader.read(config, thread, 'codex', 'codex', 'model');
    const failure = expect(result).rejects.toThrow(shutdown === 'confirmed' ? 'timed out' : 'Preview data was retained');
    await vi.advanceTimersByTimeAsync(20_001); await failure;
    expect(f.executor.destroy).toHaveBeenCalledOnce();
    expect(f.executor.deleteThreadData).not.toHaveBeenCalled();
  });

  it('does not turn a late successful preview into a result or reuse its identity', async () => {
    vi.useFakeTimers();
    let resolve!: (models: any[]) => void;
    const f = fixture({ listModels: vi.fn(() => new Promise(done => { resolve = done; })) });
    const delivered = vi.fn();
    const request = f.reader.read(config, thread, 'codex', 'codex', 'model').then(delivered);
    const failure = expect(request).rejects.toThrow('timed out');
    await vi.advanceTimersByTimeAsync(10_001); await failure;
    resolve([]); await vi.advanceTimersByTimeAsync(0);
    expect(delivered).not.toHaveBeenCalled();
    f.executor.listModels.mockResolvedValue([]);
    await f.reader.read(config, thread, 'codex', 'codex', 'model');
    expect(f.factory.mock.calls[0][3]).not.toBe(f.factory.mock.calls[1][3]);
    expect(f.executor.deleteThreadData).not.toHaveBeenCalled();
  });

  it('restores the configured model instead of a saved override when explicitly requested', async () => {
    const f = fixture();
    expect(await f.reader.withExecutor(config, thread, 'codex', 'claude', async () => 'checked', true)).toBe('checked');
    expect((f.factory.mock.calls[0] as any[])[4]).toBe('global-claude');
  });

  it.each(['destroy', 'waitForExit'] as const)('bounds a hanging %s and never deletes unconfirmed preview data', async method => {
    vi.useFakeTimers();
    const f = fixture({ [method]: vi.fn(() => new Promise(() => {})) });
    const opening = f.reader.read(config, thread, 'codex', 'codex', 'model');
    const failure = expect(opening).rejects.toThrow('Preview data was retained');
    await vi.advanceTimersByTimeAsync(10_001);
    await failure;
    expect(f.executor.deleteThreadData).not.toHaveBeenCalled();
  });

  it('retains native sessions and files without anchored creation/deletion proof', async () => {
    const order: string[] = [];
    const f = fixture({ releaseMetadataSession: vi.fn(async () => { order.push('release'); }),
      destroy: vi.fn(async () => { order.push('destroy'); }), waitForExit: vi.fn(async () => { order.push('exit'); }),
      deleteThreadData: vi.fn(async () => { order.push('remove'); }) });
    await f.reader.read(config, thread, 'codex', 'opencode', 'model');
    expect(order).toEqual(['destroy', 'exit']);
    expect(f.executor.deleteThreadData).not.toHaveBeenCalled();
  });

  it('bounds native deletion before shutdown even if the backend never answers it', async () => {
    vi.useFakeTimers();
    const f = fixture({ releaseMetadataSession: vi.fn(() => new Promise(() => {})) });
    const opening = f.reader.read(config, thread, 'codex', 'opencode', 'model');
    await vi.advanceTimersByTimeAsync(2_001);
    await opening;
    expect(f.executor.destroy).toHaveBeenCalledTimes(1);
    expect(f.executor.deleteThreadData).not.toHaveBeenCalled();
  });

  it('returns after confirmed retirement and observes late rejection without deleting preview data', async () => {
    vi.useFakeTimers();
    let reject!: (error: Error) => void;
    const f = fixture({ listModels: vi.fn(() => new Promise((_resolve, fail) => { reject = fail; })) });
    const opening = f.reader.read(config, thread, 'codex', 'codex', 'model');
    const failure = expect(opening).rejects.toThrow('timed out');
    await vi.advanceTimersByTimeAsync(10_001);
    let returned = false;
    void opening.catch(() => { returned = true; });
    await failure;
    await vi.advanceTimersByTimeAsync(0);
    expect(returned).toBe(true);
    expect(f.executor.deleteThreadData).not.toHaveBeenCalled();
    reject(new Error('Transport stopped'));
    await failure;
    await vi.advanceTimersByTimeAsync(0);
    expect(f.executor.deleteThreadData).not.toHaveBeenCalled();
  });
});
