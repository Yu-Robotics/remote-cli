import { invalidCommandCompletions } from './agyCommandCompletionFixture';
import os from 'os';
import path from 'path';
import { pathToFileURL } from 'url';
import { describe, expect, it } from 'vitest';
import { backgroundPreview } from './agyRecoveredHistoryFixture';
import { AgyCommandTasks } from '../../src/executor/agy/AgyCommandTasks';
import { NOTIFICATION_PREFIX, type TranscriptRecord } from '../../src/scheduling/agy/transcript';

describe('owned AGY command evidence', () => {
  const home = path.join(os.tmpdir(), 'synthetic-agy-home');
  const session = 'synthetic-session';
  const log = pathToFileURL(path.join(home, '.gemini', 'antigravity-cli', 'brain', session, '.system_generated', 'tasks', 'task-4.log')).href;
  const id = session + '/task-4';
  const call = { name: 'run_command', id: 'command', args: { CommandLine: 'synthetic', WaitMsBeforeAsync: 500 } };
  const post = { stepIdx: 4, conversationId: session, cwd: home, hookEventName: 'PostToolUse', toolCall: call };
  const receipt: TranscriptRecord = { step_index: 4, source: 'MODEL', type: 'GENERIC', status: 'RUNNING',
    content: `Tool is running as a background task with task id: ${id}\nTask Description: work\nTask logs are available at: ${log}` };
  const terminal: TranscriptRecord = { step_index: 7, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE',
    content: NOTIFICATION_PREFIX + `[Message] timestamp=2026-01-01T00:00:00Z sender=${id} priority=MESSAGE_PRIORITY_HIGH content=Task id "${id}" finished with result:\nCommand exited with code 0.\n\nCommand output:\nOK\n\nLog: ${log}\n</SYSTEM_MESSAGE>` };
  const hook = (hookEventName: string) => ({ hookEventName, conversationId: session, cwd: home });
  it('rejects an unidentified hook', () => {
    expect(() => new AgyCommandTasks(session, home).observe('PreInvocation', {}, [], true)).toThrow('identity changed');
  });
  function fixture(start = 4) {
    const tasks = new AgyCommandTasks(session, home);
    tasks.observe('PreInvocation', { ...hook('PreInvocation'), initialNumSteps: start }, [], true);
    tasks.observeTool(4, call.name, call.id, call.args, home);
    return tasks;
  }
  it.each(['foreground', 'idle'] as const)('keeps a scheduled command pending after a verified %s timeout notice', phase => {
    const tasks = new AgyCommandTasks(session, home);
    const args = { CommandLine: 'synthetic', NotificationTimeoutSeconds: 60 };
    const scheduledCall = { ...call, args };
    tasks.observe('PreInvocation', { ...hook('PreInvocation'), initialNumSteps: 4 }, [], true);
    tasks.observeTool(4, call.name, call.id, args, home, true);
    tasks.observe('PostToolUse', { ...post, toolCall: scheduledCall }, [receipt], true);
    if (phase === 'idle') {
      tasks.observe('Stop', hook('Stop'), [receipt], true);
      tasks.endForeground();
      tasks.observe('PreInvocation', { ...hook('PreInvocation'), initialNumSteps: 5 }, [receipt], false, true);
    }
    const wake: TranscriptRecord = { step_index: 5, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE',
      content: NOTIFICATION_PREFIX + `[Message] timestamp=2026-01-01T00:00:00Z sender=${id} priority=MESSAGE_PRIORITY_HIGH content=Background command is still running after 60s: synthetic\n</SYSTEM_MESSAGE>` };
    tasks.observe('PostInvocation', hook('PostInvocation'), [receipt, wake], phase === 'foreground', true);
    expect(tasks.pending).toBe(true);
    expect(tasks.outstandingCount).toBe(1);
    if (phase === 'idle') tasks.observe('Stop', hook('Stop'), [receipt, wake], false, true);
    expect(tasks.outstandingCount).toBe(1);
  });
  it.each(['sender', 'task', 'timeout', 'command', 'duplicate', 'late'] as const)(
    'rejects an invalid scheduled timeout notice: %s', scenario => {
      const tasks = new AgyCommandTasks(session, home);
      const args = { CommandLine: 'synthetic', NotificationTimeoutSeconds: 60 };
      tasks.observe('PreInvocation', { ...hook('PreInvocation'), initialNumSteps: 4 }, [], true);
      tasks.observeTool(4, call.name, call.id, args, home, true);
      const rows: TranscriptRecord[] = [receipt];
      tasks.observe('PostToolUse', { ...post, toolCall: { ...call, args } }, rows, true);
      const wake: TranscriptRecord = { step_index: 5, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE',
        content: NOTIFICATION_PREFIX + `[Message] timestamp=2026-01-01T00:00:00Z sender=${scenario === 'sender' ? 'foreign/task-4' : scenario === 'task' ? session + '/task-8' : id} priority=MESSAGE_PRIORITY_HIGH content=Background command is still running after ${scenario === 'timeout' ? 61 : 60}s: ${scenario === 'command' ? 'other' : 'synthetic'}\n</SYSTEM_MESSAGE>` };
      if (scenario === 'late') rows.push({ ...terminal, step_index: 5 });
      if (scenario === 'duplicate') { rows.push(wake); tasks.observe('PostInvocation', hook('PostInvocation'), rows, true, true); }
      rows.push({ ...wake, step_index: rows.at(-1)!.step_index + 1 });
      expect(() => tasks.observe('PostInvocation', hook('PostInvocation'), rows, true, true)).toThrow('Unverified AGY command completion.');
    });
  it('admits an idle invocation for an owned scheduled command before its delayed post', () => {
    const tasks = new AgyCommandTasks(session, home);
    tasks.observe('PreInvocation', { ...hook('PreInvocation'), initialNumSteps: 4 }, [], true);
    tasks.observeTool(4, call.name, call.id, call.args, home, true);
    tasks.observe('Stop', hook('Stop'), [receipt], true);
    tasks.endForeground();
    tasks.observe('PreInvocation', { ...hook('PreInvocation'), initialNumSteps: 5, invocationNum: 0 }, [receipt], false, true);
    expect(tasks.pending).toBe(true);
    expect(tasks.awaitingNotificationEvidence).toBe(true);
    expect(() => tasks.observe('Stop', hook('Stop'), [receipt], false, true)).toThrow('lacks the posted command completion');
  });
  it('does not settle a background command when a parallel native status call fails', () => {
    const tasks = fixture();
    const planner: TranscriptRecord = { step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
      tool_calls: [{ name: 'manage_task', args: { Action: 'status', TaskId: id } }, { name: 'run_command', args: {} }] };
    const rows = [receipt, planner];
    tasks.observe('PreToolUse', { ...hook('PreToolUse'), stepIdx: 6 }, rows, true);
    expect(tasks.admitStatus(6, 'status-call', { Action: 'status', TaskId: id }, rows)).toBe(true);
    tasks.observe('PostToolUse', { ...hook('PostToolUse'), stepIdx: 6, error: 'Native lookup failed',
      toolCall: { id: 'status-call', name: 'manage_task', args: { Action: 'status', TaskId: id } } }, rows, true);
    rows.push({ step_index: 6, source: 'MODEL', type: 'GENERIC', status: 'ERROR', content: 'Encountered error in step execution: Native lookup failed' });
    rows.push({ step_index: 7, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'Sibling output' });
    tasks.observe('PostInvocation', hook('PostInvocation'), rows, true);
    expect(tasks.hasPendingStatus(6)).toBe(false);
    expect(tasks.pending).toBe(true);
    expect(tasks.outstandingCount).toBe(1);
    expect(tasks.liveManagementFailure).toBe(true);
  });
  it.each(['natural completion', 'two kills', 'status and kill'])('settles parallel management after %s', scenario => {
    const tasks = fixture();
    tasks.observe('PreToolUse', { ...hook('PreToolUse'), stepIdx: 6 }, [receipt], true);
    const actions = scenario === 'two kills' ? ['kill', 'kill'] : scenario === 'status and kill' ? ['status', 'kill'] : ['kill'];
    const planner: TranscriptRecord = { step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
      tool_calls: actions.map(Action => ({ name: 'manage_task', args: { Action, TaskId: id } })) };
    const rows = [receipt, planner];
    for (const [index, action] of actions.entries()) {
      const args = { Action: action, TaskId: id };
      expect(action === 'kill' ? tasks.admitKill(6 + index, 'call-' + index, args, planner)
        : tasks.admitStatus(6 + index, 'call-' + index, args, rows)).toBe(true);
    }
    for (const [index, action] of actions.entries()) {
      tasks.observe('PostToolUse', { ...hook('PostToolUse'), stepIdx: 6 + index,
        toolCall: { id: 'call-' + index, name: 'manage_task', args: { Action: action, TaskId: id } } }, rows, true);
      rows.push({ step_index: 6 + index, source: 'MODEL', type: 'GENERIC', status: 'DONE',
        content: action === 'kill' ? `Task "${id}" cancelled.` : `Task: ${id}\nStatus: RUNNING\nLog: ${log}` });
    }
    rows.push(scenario === 'natural completion' ? { ...terminal, step_index: 9 } : {
      step_index: 9, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE',
      content: NOTIFICATION_PREFIX + `[Message] timestamp=2026-01-01T00:00:00Z sender=${id} priority=MESSAGE_PRIORITY_LOW content=Task id "${id}" was canceled with result:\nTool execution was canceled\nLog: ${log}\n</SYSTEM_MESSAGE>` });
    tasks.observe('PostInvocation', hook('PostInvocation'), rows, true);
    tasks.observe('Stop', hook('Stop'), rows, true);
    expect(tasks.pending).toBe(false);
    expect(tasks.outstandingCount).toBe(0);
  });
  it('accepts status snapshots with missing sibling slots while rejecting rewritten observed rows', () => {
    const tasks = fixture();
    const planner: TranscriptRecord = { step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
      tool_calls: [{ name: 'manage_task', args: { Action: 'status', TaskId: id } }, { name: 'run_command', args: {} }, { name: 'run_command', args: {} }] };
    const later: TranscriptRecord = { step_index: 8, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'Later sibling' };
    const rows = [receipt, planner, later];
    tasks.observe('PreToolUse', { ...hook('PreToolUse'), stepIdx: 6 }, rows, true);
    expect(tasks.admitStatus(6, 'status', { Action: 'status', TaskId: id }, rows)).toBe(true);
    tasks.observe('PostToolUse', { ...hook('PostToolUse'), stepIdx: 6,
      toolCall: { id: 'status', name: 'manage_task', args: { Action: 'status', TaskId: id } } }, rows, true);
    rows.splice(2, 0, { step_index: 6, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: `Task: ${id}\nStatus: RUNNING\nLog: ${log}` },
      { step_index: 7, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'Earlier sibling' });
    tasks.observe('PostInvocation', hook('PostInvocation'), rows, true);
    expect(tasks.outstandingCount).toBe(1);
    later.content = 'Rewritten';
    expect(() => tasks.observe('Stop', hook('Stop'), rows, true)).toThrow('history changed');
  });
  it('rejects an older tool index and a conflicting hook identity', () => {
    expect(() => fixture(5).observe('PostToolUse', hook('PostToolUse'), [receipt], true)).toThrow();
    expect(() => fixture().observeTool(4, 'other-tool', 'different', {}, home)).toThrow();
  });
  function yielded() {
    const tasks = fixture();
    tasks.observe('Stop', hook('Stop'), [receipt], true);
    tasks.endForeground();
    return tasks;
  }
  it.each([
    { ...post, stepIdx: 3 }, { ...post, conversationId: 'foreign' }, { ...post, cwd: path.dirname(home) },
    { ...post, hookEventName: 'PreToolUse' }, { ...post, toolCall: { ...call, id: 'other' } },
    { ...post, toolCall: { ...call, name: 'schedule' } }, { ...post, toolCall: { ...call, args: {} } },
  ])('rejects a delayed post with mismatched call provenance', payload => {
    expect(() => yielded().observe('PostToolUse', payload, [receipt], false)).toThrow();
  });
  it('consumes a delayed post once and requires its completion before Stop', () => {
    const tasks = yielded();
    tasks.observe('PostToolUse', post, [receipt], false);
    expect(() => tasks.observe('PostToolUse', post, [receipt], false)).toThrow();
    tasks.observe('PreInvocation', hook('PreInvocation'), [receipt], false);
    expect(() => tasks.observe('Stop', hook('Stop'), [receipt], false)).toThrow();
    expect(tasks.pending).toBe(true);
  });
  it('rejects replay of a foreground post that preceded the yield receipt', () => {
    const tasks = fixture();
    tasks.observe('PostToolUse', post, [], true);
    tasks.observe('Stop', hook('Stop'), [receipt], true);
    tasks.endForeground();
    expect(() => tasks.observe('PostToolUse', post, [receipt], false)).toThrow();
  });
  it('waits for notification Stop after native nonzero completion with no output', () => {
    const tasks = yielded();
    tasks.observe('PostToolUse', post, [receipt], false);
    tasks.observe('PreInvocation', hook('PreInvocation'), [receipt], false);
    const rows = [receipt, { ...terminal, content: terminal.content!.replace('code 0.\n\nCommand output:\nOK\n', 'code 7.\n\nNo output from the command.') }];
    tasks.observe('PostInvocation', hook('PostInvocation'), rows, false);
    expect(tasks.pending).toBe(true);
    tasks.observe('Stop', hook('Stop'), rows, false);
    expect(tasks.pending).toBe(false);
  });
  it('recognizes a native completion whose shell output has no trailing newline', () => {
    const tasks = yielded();
    tasks.observe('PostToolUse', post, [receipt], false);
    tasks.observe('PreInvocation', hook('PreInvocation'), [receipt], false);
    const rows = [receipt, { ...terminal, content: terminal.content!.replace('OK\n\nLog:', 'OK\nLog:') }];
    tasks.observe('PostInvocation', hook('PostInvocation'), rows, false);
    expect(tasks.pending).toBe(true);
    tasks.observe('Stop', hook('Stop'), rows, false);
    expect(tasks.pending).toBe(false);
  });
  it.each(['old', 'duration'].flatMap(format => ['output', 'empty', 'preview'].flatMap(body =>
    [0, 7, -1].map(exitCode => ({ format, body, exitCode })))))('settles owned $format $body exit $exitCode only after notification Stop', ({ format, body, exitCode }) => {
    const tasks = yielded();
    tasks.observe('PostToolUse', post, [receipt], false);
    tasks.observe('PreInvocation', hook('PreInvocation'), [receipt], false);
    const prefix = (body === 'preview' ? backgroundPreview : '') + (format === 'duration' ? 'Duration: 51s\n' : '');
    const notice = { ...terminal, content: terminal.content!.replace('Command exited with code 0.', prefix + `Command exited with code ${exitCode}.`) };
    if (body === 'empty') notice.content = notice.content.replace('Command output:\nOK\n', 'No output from the command.');
    expect(tasks.retiredCommandExit(notice)).toBe(4);
    const rows = [receipt, notice];
    tasks.observe('PostInvocation', hook('PostInvocation'), rows, false);
    expect(tasks.outstandingCount).toBe(0);
    expect((tasks as any).owned.get(4).exitCode).toBe(exitCode);
    expect(tasks.pending).toBe(true);
    tasks.observe('Stop', hook('Stop'), rows, false);
    expect(tasks.pending).toBe(false);
    expect(new AgyCommandTasks(session, home).retiredCommandExit(notice)).toBeUndefined();
  });
  it.each(invalidCommandCompletions)('keeps owned duration completion pending for %s', (_label, change) => {
    const tasks = yielded();
    tasks.observe('PostToolUse', post, [receipt], false);
    tasks.observe('PreInvocation', hook('PreInvocation'), [receipt], false);
    const notice = { ...terminal, content: change(terminal.content!.replace('Command exited', 'Duration: 51s\nCommand exited')
      .replace('Command output:\nOK\n', 'No output from the command.')) };
    expect(tasks.retiredCommandExit(notice)).toBeUndefined();
    expect(() => tasks.observe('PostInvocation', hook('PostInvocation'), [receipt, notice], false)).toThrow();
    expect(tasks.outstandingCount).toBe(1);
    expect(tasks.pending).toBe(true);
  });
  it.each(['sender', 'task', 'timestamp', 'source', 'type', 'status', 'tool calls', 'step'])(
    'does not accept duration metadata with invalid %s proof', field => {
      const tasks = yielded();
      const notice = { ...terminal, content: terminal.content!.replace('Command exited', 'Duration: 51s\nCommand exited') };
      if (field === 'sender') notice.content = notice.content.replace('sender=' + id, 'sender=foreign/task-4');
      if (field === 'task') notice.content = notice.content.replace(/task-4/g, 'task-5');
      if (field === 'timestamp') notice.content = notice.content.replace('2026-01-01T00:00:00Z', 'invalid');
      if (field === 'source') notice.source = 'MODEL';
      if (field === 'type') notice.type = 'USER_INPUT';
      if (field === 'status') notice.status = 'RUNNING';
      if (field === 'tool calls') Object.assign(notice, { tool_calls: [{ name: 'schedule', args: {} }] });
      if (field === 'step') notice.step_index = 4;
      expect(tasks.retiredCommandExit(notice)).toBeUndefined();
      expect(tasks.outstandingCount).toBe(1);
    });
  it('rejects missing evidence, wrong-session notifications and an echoed completion', () => {
    const tasks = fixture();
    tasks.observe('PostToolUse', hook('PostToolUse'), [receipt], true);
    expect(() => tasks.observe('PostInvocation', hook('PostInvocation'), [], true)).toThrow();
    expect(() => tasks.observe('PostInvocation', hook('PostInvocation'), [receipt, { ...terminal,
      content: terminal.content!.replace('sender=' + id, 'sender=other/task-4') }], true)).toThrow();
    tasks.observe('PostInvocation', hook('PostInvocation'), [receipt, { ...terminal, source: 'MODEL' }], true);
    expect(tasks.pending).toBe(true);
  });
  it('rejects unrelated work in the same batch as an idle completion', () => {
    const tasks = fixture();
    tasks.observe('PostToolUse', hook('PostToolUse'), [receipt], true);
    tasks.endForeground();
    const unrelated = { step_index: 6, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'other work' };
    expect(() => tasks.observe('PreInvocation', hook('PreInvocation'), [receipt, unrelated, terminal], false)).toThrow();
  });
});
