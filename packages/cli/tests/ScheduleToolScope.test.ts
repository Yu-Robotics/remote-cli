import { describe, expect, it, vi } from 'vitest';
import { fullPrompt, fullPromptRecord } from './scheduling/fullPromptFixture';
import { ScheduleToolOperations } from '../src/scheduling/ScheduleToolScope';
const owner = { openId: 'user', threadId: 'thread', generation: 'generation' };
const args = { requestId: 'request', when: { kind: 'after', amount: 5, unit: 'm' }, prompt: 'Synthetic task' };
function fixture() {
  const operations = new ScheduleToolOperations();
  const options = { owner, messageId: 'foreground', backend: 'claude' as const, current: vi.fn(() => true), waitMs: 1,
    run: vi.fn(async () => []), present: vi.fn(async () => 'card delivered') };
  return { operations, options, scope: operations.scope(options) };
}
describe('ScheduleToolScope', () => {
  it('reads full stored prompts without receipts, effects, native actions or presentation even at quota', async () => {
    const f = fixture(); const record = fullPromptRecord();
    const get = vi.fn(async () => record); const nativeAction = vi.fn();
    const scope = f.operations.scope({ ...f.options, get, nativeAction, readOnly: true });
    (scope as any).receipts = new Map(Array.from({ length: 200 }, (_, i) => [String(i), {}]));
    (scope as any).tasks = new Set(Array.from({ length: 5 }, () => Promise.resolve()));
    const result: any = await scope.invoke('remote_cli_schedule_get', { scheduleId: record.id });
    expect(result).toEqual({ status: 'succeeded', schedule: { id: record.id, state: record.state, backend: record.backend,
      rule: record.rule, prompt: fullPrompt, promptBytes: 16384, error: record.error } });
    result.schedule.rule.timezone = 'changed';
    expect(record.rule).toMatchObject({ timezone: 'UTC' });
    expect(scope.hasSideEffects).toBe(false); expect((scope as any).receipts.size).toBe(200);
    expect((scope as any).tasks.size).toBe(5);
    expect(f.options.run).not.toHaveBeenCalled(); expect(f.options.present).not.toHaveBeenCalled(); expect(nativeAction).not.toHaveBeenCalled();
    await scope.close();
  });

  it('distinguishes absence from invalid arguments, missing callback, storage failure and stale scope', async () => {
    const f = fixture(); const get = vi.fn(async () => undefined);
    const scope = f.operations.scope({ ...f.options, get });
    expect(await scope.invoke('remote_cli_schedule_get', { scheduleId: 'absent' })).toEqual({ status: 'not_found' });
    for (const args of [{}, { scheduleId: '' }, { scheduleId: '__proto__' }, { scheduleId: 'constructor' },
      { scheduleId: 'prototype' }, { scheduleId: '../bad' }, { scheduleId: 'x', requestId: 'extra' }, { scheduleId: 'x', owner: 'other' }]) {
      await expect(scope.invoke('remote_cli_schedule_get', args)).rejects.toThrow();
    }
    expect(get).toHaveBeenCalledOnce();
    await expect(f.scope.invoke('remote_cli_schedule_get', { scheduleId: 'x' })).rejects.toThrow('unavailable');
    get.mockRejectedValueOnce(new Error('Synthetic storage failure'));
    await expect(scope.invoke('remote_cli_schedule_get', { scheduleId: 'x' })).rejects.toThrow('storage failure');
    f.options.current.mockReturnValue(false);
    await expect(scope.invoke('remote_cli_schedule_get', { scheduleId: 'x' })).rejects.toThrow('no longer active');
    expect(get).toHaveBeenCalledTimes(2);
    f.options.current.mockReturnValue(true); await scope.close();
    await expect(scope.invoke('remote_cli_schedule_get', { scheduleId: 'x' })).rejects.toThrow('no longer active');
  });

  it.each(['changed', 'closed'])('rejects a completed read after the scope is %s', async reason => {
    const f = fixture(); let finish!: (value: ReturnType<typeof fullPromptRecord>) => void;
    const scope = f.operations.scope({ ...f.options, get: () => new Promise(resolve => { finish = resolve; }) });
    const pending = scope.invoke('remote_cli_schedule_get', { scheduleId: 'synthetic-task' });
    if (reason === 'closed') await scope.close(); else f.options.current.mockReturnValue(false);
    finish(fullPromptRecord()); await expect(pending).rejects.toThrow('context changed');
  });

  it('keeps list prompts at 240 characters after adding full lookup', async () => {
    const f = fixture(); const record = fullPromptRecord();
    const scope = f.operations.scope({ ...f.options, run: async () => [record] });
    expect(await scope.invoke('remote_cli_schedule_list', { requestId: 'preview' })).toMatchObject({ records: [{ prompt: fullPrompt.slice(0, 240) }] });
    await scope.close();
  });

  it.each(['claude', 'agy', 'dsh'] as const)('keeps %s list and its receipt read-only even if the runner requests a native action', async backend => {
    const f = fixture(); let finish!: (value: []) => void;
    const run = vi.fn((_command, _id, allowNativeAction: () => void) => {
      allowNativeAction();
      return new Promise<[]>(resolve => { finish = resolve; });
    });
    const nativeAction = vi.fn(() => ({ tool: 'CronDelete', input: { id: 'native-other' } }));
    const scope = f.operations.scope({ ...f.options, backend, run, nativeAction });
    try {
      const first = await scope.invoke('remote_cli_schedule_list', { requestId: 'inventory' });
      const repeated = await scope.invoke('remote_cli_schedule_operation', { requestId: 'inventory' });
      expect(first).toEqual({ status: 'pending', requestId: 'inventory' });
      expect(repeated).toEqual(first);
      expect(nativeAction).not.toHaveBeenCalled();
      expect(scope.hasSideEffects).toBe(false);
      expect(run).toHaveBeenCalledOnce();
    } finally { finish([]); await scope.close(); }
  });

  it('limits recovery polling to read receipts scoped to the current request and binding', async () => {
    const f = fixture();
    await f.scope.invoke('remote_cli_schedule_create', args);
    let finish!: () => void;
    const run = vi.fn(() => new Promise<[]>(resolve => { finish = () => resolve([]); }));
    const read = f.operations.scope({ ...f.options, readOnly: true, run });
    try {
      await expect(read.invoke('remote_cli_schedule_operation', { requestId: args.requestId })).rejects.toThrow('Unknown operation');
      await expect(read.invoke('remote_cli_launch', {})).rejects.toThrow('Only schedule list, get, capabilities and their receipts are available during this read-only turn.');
      const query = { requestId: 'inventory' };
      expect(await read.invoke('remote_cli_schedule_list', query)).toMatchObject({ status: 'pending' });
      expect(await read.invoke('remote_cli_schedule_operation', query)).toMatchObject({ status: 'pending' });
      expect(run).toHaveBeenCalledOnce();
      const polling = read.invoke('remote_cli_schedule_operation', query);
      f.options.current.mockReturnValue(false);
      finish();
      await expect(polling).rejects.toThrow('context changed');
    } finally { finish?.(); await read.close(); }
  });

  it('passes explicit forgetting through scoped receipts and preserves unverified-native warnings', async () => {
    const f = fixture();
    const purge = vi.fn(async () => ({ status: 'complete' as const, selectedIds: ['legacy'], removedIds: [], historyRemovedIds: [],
      alreadyRemovedIds: ['legacy'], nativeCleanupUnresolved: [], forgottenCleanupIds: ['legacy'], pending: [], errors: [], warning: 'Native absence is unverified.' }));
    const scope = f.operations.scope({ ...f.options, purge });
    const args = { requestId: 'forget', scheduleIds: ['legacy'], forgetUnresolved: true };
    expect(await scope.invoke('remote_cli_schedule_purge', args)).toMatchObject({ status: 'succeeded',
      purge: { forgottenCleanupIds: ['legacy'], warning: 'Native absence is unverified.' } });
    expect(purge).toHaveBeenCalledWith({ ids: ['legacy'], forgetUnresolved: true }, expect.any(String));
    await scope.invoke('remote_cli_schedule_purge', args);
    expect(purge).toHaveBeenCalledOnce();
    await expect(scope.invoke('remote_cli_schedule_purge', { requestId: 'forget', scheduleIds: ['legacy'] })).rejects.toThrow('different');
    for (const change of [{ all: true, scheduleIds: undefined }, { forgetUnresolved: false }, { forgetUnresolved: 'true' }]) {
      await expect(scope.invoke('remote_cli_schedule_purge', { ...args, ...change, requestId: 'invalid' })).rejects.toThrow();
    }
    expect(purge).toHaveBeenCalledOnce();
  });

  it('exposes review receipts and correlated native actions and rejects unregistered tool names', async () => {
    const f = fixture(); let finish!: (value: any) => void;
    const reviewCleanup = vi.fn(() => new Promise<any>(resolve => { finish = resolve; }));
    const scope = f.operations.scope({ ...f.options, reviewCleanup,
      nativeAction: () => ({ tool: 'CronList', input: {} }) });
    const pending: any = await scope.invoke('remote_cli_schedule_cleanup_review', { requestId: 'review' });
    expect(pending).toMatchObject({ status: 'pending', nativeAction: { tool: 'CronList', input: {} } });
    const review = { token: 'opaque-owner-token', candidates: [], warning: 'Predecessor unknown' };
    finish(review); await scope.drain();
    expect(await scope.invoke('remote_cli_schedule_operation', { requestId: 'review' })).toMatchObject({ status: 'succeeded', cleanupReview: review });
    expect(await scope.invoke('remote_cli_schedule_cleanup_review', { requestId: 'review' })).toMatchObject({ cleanupReview: review });
    expect(reviewCleanup).toHaveBeenCalledOnce(); expect(f.options.run).not.toHaveBeenCalled();
    await expect(scope.invoke('remote_cli_schedule_cleanup_confirm', { requestId: 'model-confirm' })).rejects.toThrow('Unknown');
    await expect(scope.invoke('remote_cli_schedule_cleanup_review', { requestId: 'other', sessionId: 'foreign' })).rejects.toThrow('cannot be supplied');
    expect(await f.scope.invoke('remote_cli_schedule_cleanup_review', { requestId: 'unsupported' })).toMatchObject({ status: 'failed' });
  });
  it.each(['claude', 'codex', 'agy', 'dsh', 'kimi', 'opencode', 'pi', 'zcode'] as const)('permits scoped deletion and purge tools for %s without a human confirmation gate', async backend => {
    const f = fixture();
    const cleanup = { absentIds: ['native-a'], warning: 'Current host only' };
    const deleteCleanup = vi.fn(async () => cleanup);
    const purge = vi.fn(async () => ({ status: 'complete' as const, historyRemovedIds: ['managed-a'], nativeCleanupUnresolved: [], selectedIds: ['managed-a'], removedIds: ['managed-a'], alreadyRemovedIds: [], pending: [], errors: [] }));
    const scope = f.operations.scope({ ...f.options, backend, deleteCleanup, purge });
    const args = { requestId: 'delete-native', token: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', nativeIds: ['native-a'] };
    expect(await scope.invoke('remote_cli_schedule_cleanup_delete', args)).toMatchObject({ status: 'succeeded', cleanup });
    expect(await scope.invoke('remote_cli_schedule_cleanup_delete', args)).toMatchObject({ status: 'succeeded' });
    expect(deleteCleanup).toHaveBeenCalledOnce();
    await expect(scope.invoke('remote_cli_schedule_cleanup_delete', { ...args, nativeIds: ['different'] })).rejects.toThrow('different');
    expect(await scope.invoke('remote_cli_schedule_purge', { requestId: 'purge', all: true })).toMatchObject({ purge: { removedIds: ['managed-a'] } });
    expect(await scope.invoke('remote_cli_schedule_purge', { requestId: 'purge', all: true })).toMatchObject({ status: 'succeeded' });
    expect(purge).toHaveBeenCalledOnce();
    await expect(scope.invoke('remote_cli_schedule_purge', { requestId: 'bad', all: true, scheduleIds: [] })).rejects.toThrow('Select exact');
    await expect(scope.invoke('remote_cli_schedule_purge', { requestId: 'bad-scope', scheduleIds: ['managed-a'], owner: 'foreign' })).rejects.toThrow('cannot be supplied');
  });

  it('keeps partial purge outcomes explicit and exposes each pending native deletion action', async () => {
    const f = fixture(); let finish!: (value: any) => void;
    const deleteCleanup = vi.fn(() => new Promise<any>(resolve => { finish = resolve; }));
    const purge = vi.fn(async () => ({ status: 'partial' as const, historyRemovedIds: [], nativeCleanupUnresolved: [], selectedIds: ['blocked'], removedIds: [], alreadyRemovedIds: [],
      pending: [{ id: 'blocked', reason: 'predecessor_unknown' as const, detail: 'Prior execution remains unknown' }], errors: [] }));
    const scope = f.operations.scope({ ...f.options, deleteCleanup, purge, nativeAction: () => ({ tool: 'CronDelete', input: { id: 'native-a' } }) });
    expect(await scope.invoke('remote_cli_schedule_cleanup_delete', { requestId: 'delete', token: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', nativeIds: ['native-a'] })).toMatchObject({ status: 'pending', nativeAction: { tool: 'CronDelete' } });
    finish({ absentIds: ['native-a'], warning: 'Prior execution unknown' }); await scope.drain();
    expect(await scope.invoke('remote_cli_schedule_operation', { requestId: 'delete' })).toMatchObject({ status: 'succeeded', cleanup: { absentIds: ['native-a'] } });
    expect(await scope.invoke('remote_cli_schedule_purge', { requestId: 'purge', scheduleIds: ['blocked'] })).toMatchObject({ status: 'succeeded', purge: { removedIds: [], pending: [{ id: 'blocked' }] } });
    expect(await f.scope.invoke('remote_cli_schedule_cleanup_delete', { requestId: 'unsupported', token: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', nativeIds: ['native-a'] })).toMatchObject({ status: 'failed' });
  });

  it('reports host scheduling capabilities without initializing a provider', async () => {
    const f = fixture();
    expect(await f.scope.invoke('remote_cli_schedule_capabilities', {})).toMatchObject({ backend: 'claude', capability: { supported: true }, now: expect.any(String) });
    expect(f.options.run).not.toHaveBeenCalled();
    await expect(f.scope.invoke('remote_cli_schedule_capabilities', { backend: 'claude' })).rejects.toThrow('cannot be supplied');
    const other = f.operations.scope({ ...f.options, backend: 'codex' });
    expect(await other.invoke('remote_cli_schedule_capabilities', {})).toMatchObject({ backend: 'codex', capability: { supported: true } });
    expect(f.options.run).not.toHaveBeenCalled();
  });
  it.each(['create', 'cancel'])('never exposes a native action for pending host %s, including later inspection', async kind => {
    const f = fixture();
    let finish!: () => void;
    f.options.run.mockImplementation(() => new Promise(resolve => { finish = () => resolve([]); }));
    const nativeAction = vi.fn(() => ({ tool: 'CronDelete', input: { id: 'native-sibling' } }));
    const scope = f.operations.scope({ ...f.options, nativeAction });
    try {
      const input = kind === 'create' ? args : { requestId: args.requestId, scheduleId: 'host-task' };
      const pending = await scope.invoke('remote_cli_schedule_' + kind, input);
      expect(pending).toMatchObject({ status: 'pending' });
      expect(pending).not.toHaveProperty('nativeAction');
      expect(await scope.invoke('remote_cli_schedule_operation', { requestId: args.requestId })).toEqual(pending);
      expect(nativeAction).not.toHaveBeenCalled();
    } finally { finish(); await scope.close(); }
  });

  it('returns pending quickly and joins lost replies across a new scope without duplicating host creation', async () => {
    const f = fixture(); let finish!: () => void;
    f.options.run.mockImplementation(() => new Promise(resolve => { finish = () => resolve([]); }));
    const first: any = await f.scope.invoke('remote_cli_schedule_create', args);
    expect(first.status).toBe('pending'); expect(first.scheduleId).toMatch(/^managed-/);
    const repeated = f.operations.scope(f.options);
    expect(await repeated.invoke('remote_cli_schedule_create', { ...args, when: { unit: 'm', amount: 5, kind: 'after' } })).toEqual(first);
    expect(f.options.run).toHaveBeenCalledOnce();
    await expect(repeated.invoke('remote_cli_schedule_create', { ...args, prompt: 'Different task' })).rejects.toThrow('different');
    finish(); await f.scope.drain();
    const inspection = f.operations.scope(f.options);
    expect(await inspection.invoke('remote_cli_schedule_operation', { requestId: 'request' })).toMatchObject({ status: 'succeeded', card: 'card delivered' });
    expect(inspection.hasSideEffects).toBe(true);
    expect(f.options.present).toHaveBeenCalledOnce();
    await f.scope.close(); await expect(f.scope.invoke('remote_cli_schedule_list', { requestId: 'later' })).rejects.toThrow('no longer active');
  });
  it.each([
    { backend: 'dsh' }, { owner: 'foreign' }, { cwd: '.' }, { generation: 'other' }, { requestId: '' },
    { when: { kind: 'after', amount: 0, unit: 'm' } }, { when: { kind: 'after', amount: 1, unit: 'x' } },
    { when: { kind: 'at', at: 'tomorrow morning' } }, { when: { kind: 'at', at: '2030-99-99T00:00:00Z' } },
    { when: { kind: 'cron', expression: 'bad', timezone: 'UTC' } },
    { when: { kind: 'cron', expression: '* * * * *', timezone: 'not a zone' } },
    { when: { kind: 'cron', expression: '"', timezone: 'UTC' } }, { when: { kind: 'unknown' } },
    { when: [] }, { prompt: '' }, { prompt: 42 },
  ])('rejects malformed or caller-authority input %j', async change => {
    const f = fixture(); await expect(f.scope.invoke('remote_cli_schedule_create', { ...args, ...change })).rejects.toThrow();
    expect(f.options.run).not.toHaveBeenCalled();
  });
  it('uses the same normalized parser for explicit dates, cron, list and cancel', async () => {
    const f = fixture();
    for (const when of [{ kind: 'at', at: new Date(Date.now() + 3600_000).toISOString() }, { kind: 'cron', expression: '0 9 * * 1-5', timezone: 'UTC' }]) {
      expect(await f.scope.invoke('remote_cli_schedule_create', { ...args, when, requestId: when.kind })).toMatchObject({ status: 'succeeded' });
    }
    expect(await f.scope.invoke('remote_cli_schedule_list', { requestId: 'list' })).toMatchObject({ status: 'succeeded' });
    expect(await f.scope.invoke('remote_cli_schedule_cancel', { requestId: 'cancel', scheduleId: 'schedule' })).toMatchObject({ status: 'succeeded' });
    await expect(f.scope.invoke('remote_cli_schedule_cancel', { requestId: 'bad', scheduleId: '../x' })).rejects.toThrow();
    await expect(f.scope.invoke('unknown', { requestId: 'unknown' })).rejects.toThrow('Unknown');
    await expect(f.scope.invoke('remote_cli_schedule_operation', { requestId: 'unknown' })).rejects.toThrow('Unknown');
  });
  it('keeps native success distinct from card failure and reports cleanup failure without success', async () => {
    const f = fixture(); f.options.present.mockRejectedValue(new Error('offline'));
    expect(await f.scope.invoke('remote_cli_schedule_create', args)).toMatchObject({ status: 'succeeded', card: expect.stringContaining('do not recreate') });
    f.options.run.mockRejectedValue(new Error('Native exit unconfirmed'));
    expect(await f.scope.invoke('remote_cli_schedule_cancel', { requestId: 'cancel', scheduleId: 'schedule' })).toMatchObject({ status: 'failed', error: 'Native exit unconfirmed' });
  });
  it('rechecks context before dispatch and before returning any receipt, and drains accepted work', async () => {
    const f = fixture();
    const task = f.scope.invoke('remote_cli_schedule_create', args); f.options.current.mockReturnValue(false);
    await expect(task).rejects.toThrow('context changed'); expect(f.options.run).not.toHaveBeenCalled();
    await f.scope.close();
  });
  it('exposes a late failure until the model observes its terminal receipt, without exposing retired context', async () => {
    const f = fixture(); let fail!: (error: Error) => void;
    f.options.run.mockImplementation(() => new Promise((_, reject) => { fail = reject; }));
    expect(await f.scope.invoke('remote_cli_schedule_create', args)).toMatchObject({ status: 'pending' });
    fail(new Error('Synthetic late native failure')); await f.scope.drain();
    expect(f.scope.unreportedFailures()).toMatchObject([{ status: 'failed', error: 'Synthetic late native failure' }]);
    f.options.current.mockReturnValue(false);
    expect(f.scope.unreportedFailures()).toEqual([]);
    f.options.current.mockReturnValue(true);
    await f.scope.invoke('remote_cli_schedule_operation', { requestId: args.requestId });
    expect(f.scope.unreportedFailures()).toEqual([]);
  });
  it('bounds simultaneous operations and keeps stable IDs across handler receipt loss', async () => {
    const f = fixture(); const finishes: (() => void)[] = [];
    f.options.run.mockImplementation(() => new Promise(resolve => { finishes.push(() => resolve([])); }));
    const pending = [];
    for (let i = 0; i < 5; i++) pending.push(await f.scope.invoke('remote_cli_schedule_create', { ...args, requestId: `op-${i}` }));
    await expect(f.scope.invoke('remote_cli_schedule_create', { ...args, requestId: 'overflow' })).rejects.toThrow('limit');
    finishes.forEach(finish => finish()); await f.scope.close();
    const recovered = new ScheduleToolOperations().scope({ ...f.options, run: vi.fn(async () => []) });
    expect((await recovered.invoke('remote_cli_schedule_create', { ...args, requestId: 'op-0' }) as any).scheduleId).toBe((pending[0] as any).scheduleId);
  });

  it('redacts records, bounds retained receipts and does not mix users, generations or foreground requests', async () => {
    const f = fixture();
    f.options.run.mockResolvedValue([{ ...owner, id: 'task', state: 'active', backend: 'claude', cwd: 'private',
      prompt: 'x'.repeat(500), rule: { kind: 'once', at: '2030-01-01T00:00:00Z' }, error: 'y'.repeat(500), createdAt: 0 }] as any);
    const receipt: any = await f.scope.invoke('remote_cli_schedule_create', args);
    expect(receipt.records[0].prompt).toHaveLength(240); expect(receipt.records[0].error).toHaveLength(240);
    for (const field of ['openId', 'threadId', 'generation', 'cwd', 'createdAt']) expect(receipt.records[0]).not.toHaveProperty(field);
    for (const options of [{ ...f.options, owner: { ...owner, openId: 'other' } },
      { ...f.options, owner: { ...owner, generation: 'other' } }, { ...f.options, bindingEpoch: 'other-binding' },
      { ...f.options, messageId: 'other' }]) {
      await expect(f.operations.scope(options).invoke('remote_cli_schedule_operation', { requestId: args.requestId })).rejects.toThrow('Unknown');
    }
    receipt.records[0].prompt = 'mutated';
    expect((await f.scope.invoke('remote_cli_schedule_operation', { requestId: args.requestId }) as any).records[0].prompt).toHaveLength(240);
    for (let i = 1; i < 200; i++) await f.scope.invoke('remote_cli_schedule_list', { requestId: `list-${i}` });
    await expect(f.scope.invoke('remote_cli_schedule_list', { requestId: 'full' })).rejects.toThrow('limit');
    const next = f.operations.scope({ ...f.options, messageId: 'next-foreground' });
    expect(await next.invoke('remote_cli_schedule_list', { requestId: 'next-list' })).toMatchObject({ status: 'succeeded' });
    await expect(f.scope.invoke('remote_cli_schedule_operation', { requestId: args.requestId })).rejects.toThrow('Unknown');
    expect(await next.invoke('remote_cli_schedule_list', { requestId: 'next-list' })).toMatchObject({ status: 'succeeded' });
    await expect(f.scope.invoke('remote_cli_schedule_list', null as any)).rejects.toThrow('arguments');
  });

  it('returns bounded receipts while a sixty-second native operation outlives the MCP timeout', async () => {
    vi.useFakeTimers();
    try {
      const f = fixture();
      f.options.run.mockImplementation(() => new Promise(resolve => setTimeout(() => resolve([]), 60_000)));
      const scope = f.operations.scope({ ...f.options, waitMs: undefined });
      const create = scope.invoke('remote_cli_schedule_create', args);
      await vi.advanceTimersByTimeAsync(1000);
      expect(await create).toMatchObject({ status: 'pending' });
      const inspection = scope.invoke('remote_cli_schedule_operation', { requestId: args.requestId });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await inspection).toMatchObject({ status: 'pending' });
      let closed = false;
      const close = scope.close().then(() => { closed = true; });
      await vi.advanceTimersByTimeAsync(25_000);
      expect(closed).toBe(false);
      await expect(scope.invoke('remote_cli_schedule_create', args)).rejects.toThrow('no longer active');
      await vi.advanceTimersByTimeAsync(24_000);
      await close;
      expect(f.options.run).toHaveBeenCalledOnce(); expect(f.options.present).toHaveBeenCalledOnce();
      expect(await f.operations.scope(f.options).invoke('remote_cli_schedule_operation', { requestId: args.requestId })).toMatchObject({ status: 'succeeded' });
    } finally { vi.useRealTimers(); }
  });
});
