import os from 'os';
import path from 'path';
import { nativeEfficiencyReminder } from '../../src/executor/agy/AgyRecoveredHistory';
import { NOTIFICATION_PREFIX, type TranscriptRecord } from '../../src/scheduling/agy/transcript';

export const tool = (name: string) => 'mcp_remote-cli-delegation_remote_cli_schedule_' + name;
const restart = NOTIFICATION_PREFIX + '[Message] timestamp=2026-01-01T00:00:00Z sender=system priority=MESSAGE_PRIORITY_LOW content=[Notice] All your subagents and background tasks have been stopped due to server restart. If you want a subagent to continue working, it needs to be revived by sending it a new message. If resuming work, please check on status and restart as needed.\n</SYSTEM_MESSAGE>';
const scheduleId = 'managed-' + 'a'.repeat(48);
export const when = { kind: 'cron', expression: '0 9 * * *', timezone: 'UTC' };
export const created = { status: 'succeeded', requestId: 'create-1', scheduleId,
  records: [{ id: scheduleId, state: 'active', backend: 'agy', rule: { kind: 'cron' }, prompt: 'Synthetic' }], card: 'Card sent.' };

/** A synthetic main conversation shaped like a recovered AGY history. */
export function syntheticHistory(): TranscriptRecord[] {
  const rows: Omit<TranscriptRecord, 'step_index'>[] = [
    { source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'Synthetic request' },
    { source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '', tool_calls: [
      { name: 'run_command', args: { CommandLine: 'echo fixture', Cwd: os.tmpdir() } },
      { name: 'read_file', args: { AbsolutePath: path.join(os.tmpdir(), 'fixture-readme') } },
      { name: tool('capabilities'), args: { toolSummary: 'Check scheduling' } },
    ] },
    { source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'Created At: synthetic\nCommand exited with code 0.\n\nCommand output:\nfixture\n' },
    { source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'Synthetic file content' },
    { source: 'MODEL', type: 'GENERIC', status: 'DONE', content: JSON.stringify({ backend: 'agy', capability: {}, now: '2026-01-01T00:00:00Z', hostTimezone: 'UTC' }) },
    { source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: nativeEfficiencyReminder },
    { source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '', tool_calls: [{ name: tool('list'), args: { requestId: 'list-1', toolSummary: 'List schedules' } }] },
    { source: 'MODEL', type: 'GENERIC', status: 'ERROR', content: 'Encountered error in step execution: ' + JSON.stringify({ error: 'No active delegation turn' }) },
    { source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '', tool_calls: [{ name: tool('create'), args: { requestId: 'create-1', when, prompt: 'Synthetic', toolSummary: 'Create a timer' } }] },
    { source: 'MODEL', type: 'GENERIC', status: 'DONE', content: JSON.stringify(created) },
    { source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '', tool_calls: [{ name: 'run_command', args: { CommandLine: 'true' } }] },
    { source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'Command exited with code 0.\n\nNo output from the command.' },
    { source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Synthetic answer' },
    { source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: restart },
  ];
  return rows.map((row, step_index) => ({ step_index, ...row }));
}

export function unknownToolHistory(): TranscriptRecord[] {
  const name = tool('list');
  const error = `unknown tool: "${name}" — check spelling`;
  return [
    { step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Check state', tool_calls: [
      { name: 'run_command', args: { CommandLine: 'echo fixture' } },
      { name, args: { requestId: 'list-fixture', toolSummary: 'List schedules' } },
    ] },
    { step_index: 1, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'Command exited with code 0.\n\nCommand output:\nfixture' },
    { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'INVALID', content: 'Error invalid tool call: ' + error, error } as TranscriptRecord,
    { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Unavailable' },
  ];
}

export function completedManagementHistory(session: string, action = 'status'): TranscriptRecord[] {
  const id = session + '/task-1';
  const log = 'file:///synthetic/task-1.log';
  return [
    { step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'echo fixture' } }] },
    { step_index: 1, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: `Tool is running as a background task with task id: ${id}\nTask Description: Fixture\nTask logs are available at: ${log}` },
    { step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'manage_task', args: { Action: action, TaskId: id, ...(action === 'send_input' ? { Input: 'fixture' } : {}) } }] },
    { step_index: 3, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: action === 'status' ? `Task: ${id}\nStatus: RUNNING\nLog: ${log}`
      : action === 'kill' ? `Task "${id}" cancelled.` : `Input sent to task "${id}".` },
    { step_index: 4, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: NOTIFICATION_PREFIX
      + `[Message] timestamp=2026-01-01T00:00:00Z sender=${id} priority=MESSAGE_PRIORITY_HIGH content=Task id "${id}" finished with result:\nCommand exited with code 0.\n\nNo output from the command.\nLog: ${log}\n</SYSTEM_MESSAGE>` },
    { step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Finished' },
  ];
}

// Background completion previews omit the synchronous Created At / Completed At lines.
export const backgroundPreview = "The tool's output was truncated due to being too long. You can find the full output in a file at file:///synthetic/preview.txt."
  + '\n\nHere is a preview with the middle of the output truncated:\n';

export function previewManagementHistory(session: string, action = 'send_input'): TranscriptRecord[] {
  const rows = completedManagementHistory(session, action);
  rows[4].content = rows[4].content!.replace('finished with result:\n', 'finished with result:\n' + backgroundPreview);
  return rows;
}

/** Legacy native hook denial, deliberately without any remote-cli nonce. */
export function deniedScheduleHistory(parallel = false, count = 1): TranscriptRecord[] {
  const calls = [
    ...(parallel ? [{ name: 'write_file', args: { Path: 'synthetic.txt', Content: 'fixture' } }] : []),
    ...Array.from({ length: count }, () => ({ name: 'schedule', args: { Prompt: 'Synthetic reminder', DurationSeconds: 60 } })),
  ];
  return [
    { step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: calls },
    ...calls.map((call, index) => ({ step_index: index + 1, source: 'MODEL', type: 'GENERIC',
      status: call.name === 'schedule' ? 'ERROR' : 'DONE', content: call.name === 'schedule'
        ? 'Created At: 2026-01-01T00:00:00Z\nCompleted At: 2026-01-01T00:00:01Z\n'
          + 'Encountered error in step execution: tool call denied by pre-tool hook: Use the exact authorized native schedule operation.'
        : 'Synthetic file written' })),
    { step_index: calls.length + 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Synthetic answer' },
  ];
}
