import { deniedScheduleHistory } from './agyRecoveredHistoryFixture';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgyCancelTimeoutError, AgyChatHost } from '../../src/executor/agy/AgyChatHost';
import type { AcpTransport } from '../../src/executor/acp/AcpClient';
import type { TranscriptRecord } from '../../src/scheduling/agy/transcript';
function fixture(mainHost = false) {
  let finish!: (value: { stopReason: string }) => void;
  const client = { prompt: vi.fn(() => new Promise<{ stopReason: string }>(resolve => { finish = resolve; })), sendCancel: vi.fn() };
  const host = new AgyChatHost(client as unknown as AcpTransport, 'synthetic-session', 'synthetic-cwd', 'synthetic-thread', [], [], undefined, mainHost);
  const rows: TranscriptRecord[] = [];
  const hook = (event: string, extra: Record<string, unknown> = {}, ordinary = false) => host.accept(event, {
    conversationId: 'synthetic-session', cwd: 'synthetic-cwd', hookEventName: event,
    invocationNum: 0, initialNumSteps: 0, ...extra,
  }, rows, ordinary);
  const terminal = (reason = 'NO_TOOL_CALL') => {
    rows.push({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Synthetic result' });
    hook('PostInvocation'); hook('Stop', { terminationReason: reason, error: reason === 'ERROR' ? 'synthetic failure' : '' });
    finish({ stopReason: 'end_turn' });
  };
  return { client, host, rows, hook, terminal, finish: (reason: string) => finish({ stopReason: reason }) };
}
afterEach(() => vi.useRealTimers());
describe('AGY ordinary ACP terminal and reuse policy', () => {
  it('uses native completion for both human and managed follow-ups', async () => {
    const f = fixture();
    const first = f.host.prompt([]);
    f.finish('end_turn');
    await expect(first).resolves.toMatchObject({ success: true });
    expect(f.host.humanContinuation).toBe(true);
    expect(f.host.reusable).toBe(false);
    const managed = f.host.prompt([]); f.finish('end_turn');
    await expect(managed).resolves.toMatchObject({ success: true });
    const next = f.host.prompt([]);
    // Missing invocation observations cannot deny ordinary native tools.
    expect(f.hook('PreToolUse', { stepIdx: 3, toolCall: { id: 'synthetic-call', name: 'read_file', args: {} } }, true))
      .toEqual({ decision: 'allow' });
    f.finish('end_turn');
    await expect(next).resolves.toMatchObject({ success: true });
    expect(f.host.reusable).toBe(false);
    expect(f.client.prompt).toHaveBeenCalledTimes(3);
  });

  it('preserves an actual native error across later observational callbacks', async () => {
    const f = fixture();
    const pending = f.host.prompt([]);
    f.hook('PreInvocation');
    f.hook('Stop', { terminationReason: 'ERROR', error: 'Synthetic native failure', fullyIdle: false });
    f.hook('PostInvocation');
    f.finish('end_turn');
    await expect(pending).resolves.toMatchObject({ success: false, nativeFailureError: 'Synthetic native failure' });
    expect(f.host.humanContinuation).toBe(true);
    expect(f.host.reusable).toBe(false);
  });
  it.each([
    { terminationReason: 'ERROR', error: '', expected: 'AGY native turn failed without an error description.' },
    { terminationReason: 'NO_TOOL_CALL', error: 'Synthetic native failure', expected: 'Synthetic native failure' },
  ])('preserves native failure without invocation observations: $terminationReason', async failure => {
    const f = fixture();
    const pending = f.host.prompt([]);
    f.hook('Stop', { terminationReason: failure.terminationReason, error: failure.error, fullyIdle: true });
    f.finish('end_turn');
    await expect(pending).resolves.toMatchObject({ success: false, nativeFailureError: failure.expected });
    expect(f.host.humanContinuation).toBe(true);
    expect(f.host.reusable).toBe(false);
  });

  it('allows a native list in a parallel ordinary foreground planner without granting management ownership', async () => {
    const f = fixture();
    const pending = f.host.prompt([]);
    f.hook('PreInvocation');
    const calls = [{ name: 'read_file', args: { Path: 'synthetic.txt' } }, { name: 'manage_task', args: { Action: 'list' } }];
    f.rows.push({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: calls });
    for (const [index, call] of calls.entries()) {
      const payload = { stepIdx: index + 2, toolCall: { ...call, id: 'parallel-' + index } };
      expect(f.hook('PreToolUse', payload, true).decision).toBe('allow');
      f.hook('PostToolUse', payload, true);
      f.rows.push({ step_index: index + 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'Synthetic result' });
    }
    f.hook('PostInvocation', {}, true);
    f.rows.push({ step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Finished' });
    f.hook('PostInvocation', {}, true);
    f.hook('Stop', { terminationReason: 'NO_TOOL_CALL', error: '', fullyIdle: true, continuationActive: false }, true);
    f.finish('end_turn');
    await expect(pending).resolves.toMatchObject({ success: true });
    expect(f.host.humanContinuation).toBe(true);
    expect(f.host.liveManagement).toBe(false);
  });
  it.each(['NO_TOOL_CALL', 'ERROR'])('keeps native %s authoritative over ACP end_turn', async reason => {
    const f = fixture(); const pending = f.host.prompt([{ type: 'text', text: 'Synthetic task' }]);
    f.hook('PreInvocation'); f.terminal(reason);
    expect(await pending).toMatchObject({ success: reason === 'NO_TOOL_CALL', output: 'Synthetic result' });
  });
  it.each(['schedule', 'manage_task'])('denies native %s without a management operation', name => {
    const f = fixture();
    expect(f.hook('PreToolUse', { stepIdx: 0, toolCall: { id: 'synthetic-call', name, args: {} } }).decision).toBe('deny');
  });
  it.each(['schedule', 'manage_task'])('does not turn a requested %s denial into a permanent conversation lock', async name => {
    const f = fixture(); const pending = f.host.prompt([]); f.hook('PreInvocation');
    expect(f.hook('PreToolUse', { stepIdx: 0, toolCall: { id: 'synthetic-call', name, args: {} } }).decision).toBe('deny');
    f.rows.push({ step_index: 0, source: 'MODEL', type: 'GENERIC', status: 'DONE',
      content: 'Tool is running as a background task with task id: synthetic-session/task-0\nTask Description: synthetic work\nTask logs are available at: file://synthetic/log' });
    f.terminal(); await expect(pending).resolves.toMatchObject({ success: true }); expect(f.host.reusable).toBe(false);
    const next = f.host.prompt([]); f.finish('end_turn');
    await expect(next).resolves.toMatchObject({ success: true }); expect(f.client.prompt).toHaveBeenCalledTimes(2);
  });
  it('retains creation evidence without overriding native completion', async () => {
    const f = fixture(); const pending = f.host.prompt([]); f.hook('PreInvocation');
    f.hook('PreToolUse', { stepIdx: 0, toolCall: { id: 'synthetic-call', name: 'run_command', args: {} } });
    f.rows.push({ step_index: 0, source: 'MODEL', type: 'GENERIC', status: 'DONE',
      content: 'Tool is running as a background task with task id: synthetic-session/task-0\nTask Description: synthetic work\nTask logs are available at: file://synthetic/log' });
    f.terminal(); await expect(pending).resolves.toMatchObject({ success: true }); expect(f.host.reusable).toBe(false);
  });
  it('keeps ordinary observed settled tools reusable', async () => {
    const f = fixture(); const pending = f.host.prompt([]); f.hook('PreInvocation');
    f.hook('PreToolUse', { stepIdx: 0, toolCall: { id: 'synthetic-call', name: 'run_command', args: {} } });
    f.rows.push({ step_index: 0, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'Synthetic settled result' });
    f.terminal(); expect((await pending).success).toBe(true); expect(f.host.reusable).toBe(true);
  });
  it('accepts a completed native turn despite a missing tool hook', async () => {
    const f = fixture(); const pending = f.host.prompt([]); f.hook('PreInvocation');
    f.rows.push({ step_index: 0, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'Unobserved effect' });
    f.terminal(); await expect(pending).resolves.toMatchObject({ success: true }); expect(f.host.reusable).toBe(false);
    const next = f.host.prompt([]); f.finish('end_turn');
    await expect(next).resolves.toMatchObject({ success: true }); expect(f.client.prompt).toHaveBeenCalledTimes(2);
  });
  it('does not require an observational Stop after native end_turn', async () => {
    const f = fixture(); const pending = f.host.prompt([]); f.finish('end_turn');
    await expect(pending).resolves.toMatchObject({ success: true }); expect(f.host.reusable).toBe(false);
  });
  it('accepts confirmed cancellation without treating side effects as reverted', async () => {
    const f = fixture(); const pending = f.host.prompt([]); expect(f.host.cancelForeground()).toBe(true);
    expect(f.host.cancelForeground()).toBe(false); f.finish('cancelled');
    expect(await pending).toMatchObject({ success: false, stopReason: 'cancelled' });
    const next = f.host.prompt([]); f.hook('PreInvocation'); f.terminal(); expect((await next).success).toBe(true);
  });
  it('does not remove hook uncertainty on cancellation', async () => {
    const f = fixture(); const pending = f.host.prompt([]); f.host.fence('Synthetic uncertain effect');
    f.host.cancelForeground(); f.finish('cancelled'); await expect(pending).rejects.toThrow('uncertain effect');
    expect(f.host.reusable).toBe(false);
  });
  it('bounds a missing cancellation terminal with AgyCancelTimeoutError and clears nativePending on process exit', async () => {
    vi.useFakeTimers(); const f = fixture(); const pending = f.host.prompt([]);
    const rejected = expect(pending).rejects.toBeInstanceOf(AgyCancelTimeoutError); f.host.cancelForeground();
    await vi.advanceTimersByTimeAsync(5000); await rejected; expect(f.host.reusable).toBe(false);
    expect(f.client.sendCancel).toHaveBeenCalledWith('synthetic-session');
    expect(f.host.requestPending).toBe(true);
    f.host.onProcessExit();
    expect(f.host.requestPending).toBe(false);
  });

  it('fails turn when Stop reports MAX_ITERATIONS even if ACP returns end_turn while keeping settled=true for runtime parity (C4)', async () => {
    const f = fixture();
    const pending = f.host.prompt([{ type: 'text', text: 'Run bounded loop' }]);
    f.hook('PreInvocation');
    f.rows.push({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Partial output before limit' });
    f.hook('PostInvocation');
    f.hook('Stop', { terminationReason: 'MAX_ITERATIONS', error: '', fullyIdle: true });
    f.finish('end_turn');
    await expect(pending).resolves.toMatchObject({ success: false, settled: true, output: 'Partial output before limit', stopReason: 'end_turn' });
  });

  it('sets settled=false on actual Stop(ERROR) and on cancelled turns (C4)', async () => {
    const f = fixture();
    const errTurn = f.host.prompt([{ type: 'text', text: 'Error turn' }]);
    f.hook('PreInvocation');
    f.rows.push({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Error output' });
    f.hook('PostInvocation');
    f.hook('Stop', { terminationReason: 'ERROR', error: 'Synthetic provider failure', fullyIdle: true });
    f.finish('end_turn');
    await expect(errTurn).resolves.toMatchObject({
      success: false,
      settled: false,
      nativeFailureError: 'Synthetic provider failure',
      stopReason: 'end_turn',
    });

    const cancelTurn = f.host.prompt([{ type: 'text', text: 'Cancel turn' }]);
    expect(f.host.cancelForeground()).toBe(true);
    f.finish('cancelled');
    await expect(cancelTurn).resolves.toMatchObject({ success: false, settled: false, stopReason: 'cancelled' });
  });
  it('does not use historical RUNNING rows to block the next native request', async () => {
    const f = fixture(); const pending = f.host.prompt([]); f.hook('PreInvocation');
    f.hook('PreToolUse', { stepIdx: 0, toolCall: { id: 'tool', name: 'run_command', args: {} } });
    f.rows.push({ step_index: 0, source: 'MODEL', type: 'GENERIC', status: 'RUNNING' });
    f.terminal(); await pending; expect(f.host.reusable).toBe(false);
    const next = f.host.prompt([]); f.finish('end_turn');
    await expect(next).resolves.toMatchObject({ success: true });
  });
});

it('keeps native completion authoritative when a denied call has no receipt', async () => {
  const f = fixture(); const pending = f.host.prompt([]); f.hook('PreInvocation');
  expect(f.hook('PreToolUse', { stepIdx: 0, toolCall: { id: 'synthetic-call', name: 'manage_task', args: {} } }).decision).toBe('deny');
  f.terminal(); await expect(pending).resolves.toMatchObject({ success: true }); expect(f.host.reusable).toBe(false);
});

it.each(['ordinary', 'invalid', 'denied', 'background'])(
  'joins an ordinary error with an out-of-order %s sibling in full history', async kind => {
    const f = fixture(true);
    const pending = f.host.prompt([]);
    f.hook('PreInvocation');
    const sibling = kind === 'denied' ? { name: 'manage_task', args: { Action: 'send_input', TaskId: 'unknown', Input: 'test' } }
      : kind === 'background' ? { name: 'run_command', args: {} } : { name: 'read_file', args: {} };
    const failed = { name: 'search_web', args: { query: 'synthetic' } };
    f.rows.push({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Checking both.', tool_calls: [sibling, failed] });
    const first = { stepIdx: 2, toolCall: { ...sibling, id: 'first' } };
    const second = { stepIdx: 3, toolCall: { ...failed, id: 'second' } };
    const decision = kind === 'invalid' ? undefined : f.hook('PreToolUse', first, true);
    expect(f.hook('PreToolUse', second, true).decision).toBe('allow');
    f.hook('PostToolUse', { ...second, error: 'Synthetic tool failure' }, true);
    f.rows.push({ step_index: 3, source: 'MODEL', type: 'GENERIC', status: 'ERROR', content: 'Encountered error in step execution: Synthetic tool failure' });
    if (kind !== 'invalid' && kind !== 'denied') f.hook('PostToolUse', first, true);
    const error = kind === 'invalid' ? "invalid arguments:\n- missing property 'Path'"
      : 'tool call denied by pre-tool hook: ' + (decision as { reason?: string })?.reason;
    const siblingRow = { step_index: 2, source: 'MODEL', type: 'GENERIC', status: kind === 'invalid' ? 'INVALID' : kind === 'denied' ? 'ERROR' : kind === 'background' ? 'RUNNING' : 'DONE',
      content: kind === 'invalid' ? 'Error invalid tool call: ' + error : kind === 'denied' ? 'Encountered error in step execution: ' + error : 'Synthetic result',
      ...(kind === 'invalid' ? { error } : {}) } as TranscriptRecord;
    f.rows.push(siblingRow);
    f.rows.sort((a, b) => a.step_index - b.step_index);
    // Background controls have already been consumed by the command ownership monitor.
    const accept = (event: string, extra = {}) => f.host.accept(event, { conversationId: 'synthetic-session', cwd: 'synthetic-cwd', hookEventName: event,
      invocationNum: 0, initialNumSteps: 0, ...extra }, kind === 'background' ? f.rows.filter(row => row !== siblingRow) : f.rows, true, undefined, f.rows);
    accept('PostInvocation');
    expect(f.host.blocked).toBeUndefined();
    expect(f.host.restrictedToHuman).toBe(false);
    f.rows.push({ step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Finished' });
    accept('PostInvocation');
    accept('Stop', { terminationReason: 'NO_TOOL_CALL', error: '', fullyIdle: true, continuationActive: false });
    f.finish('end_turn');
    await expect(pending).resolves.toMatchObject({ success: true });
    expect(f.host.restrictedToHuman).toBe(false);
    expect(f.host.blocked).toBeUndefined();
  });


describe('native schedule rejection without an automation latch', () => {
  it.each([1, 2])('keeps settled parallel native schedule rejections reusable (count=%s)', async count => {
    const f = fixture(true), rows = deniedScheduleHistory(true, count);
    const pending = f.host.prompt([]);
    f.hook('PreInvocation');
    f.rows.push(rows[0]);
    for (const [index, call] of rows[0].tool_calls!.entries()) {
      const payload = { stepIdx: index + 1, toolCall: { id: 'call-' + index, ...(call as object) } };
      const decision = f.hook('PreToolUse', payload, true);
      expect(decision.decision).toBe((call as any).name === 'schedule' ? 'deny' : 'allow');
      if ((call as any).name !== 'schedule') f.hook('PostToolUse', payload, true);
    }
    expect(f.host.reusable).toBe(false); // A denial request alone is not a terminal result.
    f.rows.push(...rows.slice(1));
    f.hook('PostInvocation', {}, true);
    f.hook('Stop', { terminationReason: 'NO_TOOL_CALL', error: '', fullyIdle: true, continuationActive: false }, true);
    f.finish('end_turn');
    await expect(pending).resolves.toMatchObject({ success: true });
    expect(f.host.restrictedToHuman).toBe(false);
    expect(f.host.reusable).toBe(true);
    const next = f.host.prompt([]);
    f.hook('PreInvocation', { initialNumSteps: rows.length });
    f.rows.push({ step_index: rows.length, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Next occurrence' });
    f.hook('PostInvocation', { initialNumSteps: rows.length });
    f.hook('Stop', { terminationReason: 'NO_TOOL_CALL', error: '', fullyIdle: true, continuationActive: false });
    f.finish('end_turn');
    await expect(next).resolves.toMatchObject({ success: true });
    expect(f.host.reusable).toBe(true);
    expect(f.client.prompt).toHaveBeenCalledTimes(2);
  });

  it.each(['missing receipt', 'running', 'success', 'wrong reason', 'not idle', 'continuation', 'cancelled'])(
    'keeps unrelated uncertainty fenced after denying schedule: %s', async scenario => {
      const f = fixture(true), rows = deniedScheduleHistory();
      const pending = f.host.prompt([]); f.hook('PreInvocation'); f.rows.push(rows[0]);
      expect(f.hook('PreToolUse', { stepIdx: 1, toolCall: { id: 'denied', ...(rows[0].tool_calls![0] as object) } }, true).decision).toBe('deny');
      if (scenario !== 'missing receipt') f.rows.push(rows[1]);
      if (scenario === 'running') rows[1].status = 'RUNNING';
      if (scenario === 'success') Object.assign(rows[1], { status: 'DONE', content: 'Scheduled successfully' });
      if (scenario === 'wrong reason') rows[1].content += ' changed';
      f.rows.push(rows[2]); f.hook('PostInvocation', {}, true);
      f.hook('Stop', { terminationReason: 'NO_TOOL_CALL', error: '', fullyIdle: scenario !== 'not idle', continuationActive: scenario === 'continuation' }, true);
      if (scenario === 'cancelled') f.host.cancelForeground();
      f.finish(scenario === 'cancelled' ? 'cancelled' : 'end_turn'); await pending;
      expect(f.host.reusable).toBe(false);
    });

  it.each(['worker', 'missing id', 'empty id', 'long id', 'duplicate', 'args mismatch', 'previous planner', 'inactive'])(
    'does not exempt a denied schedule outside the current main-host call: %s', async scenario => {
      const f = fixture(scenario !== 'worker'), rows = deniedScheduleHistory(scenario === 'previous planner');
      const pending = scenario === 'inactive' ? undefined : f.host.prompt([]);
      f.hook('PreInvocation', { initialNumSteps: scenario === 'previous planner' ? 1 : 0 });
      f.rows.push(rows[0]);
      const step = scenario === 'previous planner' ? 2 : 1;
      const call = { id: 'denied', ...(rows[0].tool_calls![step - 1] as object) };
      if (scenario === 'missing id') delete (call as { id?: string }).id;
      if (scenario === 'empty id') call.id = '';
      if (scenario === 'long id') call.id = 'x'.repeat(257);
      if (scenario === 'args mismatch') Object.assign(call, { args: { Prompt: 'Different call' } });
      if (scenario === 'duplicate') f.hook('PreToolUse', { stepIdx: step, toolCall: call }, true);
      expect(f.hook('PreToolUse', { stepIdx: step, toolCall: call }, true).decision).toBe('deny');
      expect(f.host.restrictedToHuman).toBe(true);
      f.rows.push(...rows.slice(1));
      f.hook('PostInvocation', {}, true);
      f.hook('Stop', { terminationReason: 'NO_TOOL_CALL', error: '', fullyIdle: true, continuationActive: false }, true);
      if (pending) { f.finish('end_turn'); await pending; }
      expect(f.host.reusable).toBe(false);
    });
});
