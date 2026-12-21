import { agyCommandLog, parseAgyCommandCompletion } from './AgyCommandCompletion';
import type { AgyCommandTasks } from './AgyCommandTasks';
import { validateScheduleId, validateSchedulePrompt, validateScheduleRule } from '../../scheduling/ScheduleCommand';
import { isHostScheduleBackend } from '../../scheduling/ScheduleCapabilities';
import type { ScheduleRule } from '../../scheduling/types';
import { createHash } from 'crypto';
import { agyControlRejection, agyUnknownToolRejection } from './AgyValidationRejection';
import { MAX_RECORDS, NOTIFICATION_PREFIX, nativeWake, nativeRestartNotice, receiptText, type TranscriptRecord } from '../../scheduling/agy/transcript';

/** Exact transcript prefix whose terminal history was verified before host timing resumed. */
export interface AgyVerifiedHistory { count: number; lastStep: number; digest: string }

const unverified = 'AGY recovered history contains unverified work; host timing remains unavailable.';
const errorPrefix = 'Encountered error in step execution: ';
const scheduleTool = 'mcp_remote-cli-delegation_remote_cli_schedule_';
const requestPattern = /^[A-Za-z0-9_-]{1,80}$/;
// Bound per-planner batches, matching the live parallel-tool proof.
const maxBatch = 64;
const settledStates = ['active', 'running', 'completed', 'cancelled'];
// AGY keeps the native exit header in this preview even when stdout was truncated.
// Never open the referenced file or look for an exit marker inside command output.
const commandPreview = /^The tool's output was truncated due to being too long\. You can find the full output in a file at file:\/\/[^\r\n]+\.\n\nHere is a preview with the middle of the output truncated:\nCreated At: [^\r\n]+\nCompleted At: [^\r\n]+\n/;

/** Static native guidance. It carries no sender, task identity or queued input. */
export const nativeEfficiencyReminder = NOTIFICATION_PREFIX + 'Reminder: work efficiently. In this turn, issue in parallel every '
  + 'independent search, read and edit or write you need next. Never one call per turn; never repeat a search or re-read '
  + 'content you already know that hasn\'t changed. Working efficiently never means skipping checks to save turns; verify in '
  + 'one command after your last edit and don\'t re-run passing tests or diffs without new edits.\n</SYSTEM_MESSAGE>';

export function agyHistoryDigest(rows: TranscriptRecord[]): string {
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex');
}

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
function exactKeys(value: Record<string, unknown>, required: string[], optional: string[] = []): boolean {
  const keys = Object.keys(value);
  return required.every(key => Object.hasOwn(value, key)) && keys.every(key => required.includes(key) || optional.includes(key));
}
function parse(text: string): Record<string, unknown> | undefined {
  try { const value = JSON.parse(text); return record(value) ? value : undefined; }
  catch { return undefined; }
}
/** A settled tool result never asks the model to perform a native follow-up. */
function settled(result: Record<string, unknown>): boolean {
  return !Object.hasOwn(result, 'nativeAction') && !Object.hasOwn(result, 'instruction') && result.status !== 'pending';
}

function plainRow(row: TranscriptRecord): boolean {
  if (row.status !== 'DONE' || row.tool_calls?.length) return false;
  return row.source === 'USER_EXPLICIT' && row.type === 'USER_INPUT'
    || row.source === 'MODEL' && row.type === 'PLANNER_RESPONSE'
    || nativeRestartNotice(row)
    || row.source === 'SYSTEM' && row.type === 'SYSTEM_MESSAGE' && row.content === nativeEfficiencyReminder;
}

/** Old replies without tools and senderless guidance carry no task or execution authority. */
function archivedText(row: TranscriptRecord): boolean {
  if (row.tool_calls?.length) return false;
  if (row.source === 'MODEL' && row.type === 'PLANNER_RESPONSE') {
    return ['ERROR', 'INVALID', 'CANCELLED', 'CANCELED'].includes(row.status);
  }
  if (row.source !== 'SYSTEM' || row.type !== 'SYSTEM_MESSAGE' || row.status !== 'DONE'
    || !row.content?.startsWith(NOTIFICATION_PREFIX)) return false;
  const body = row.content.slice(NOTIFICATION_PREFIX.length);
  return /^Reminder: [^<>\r\n]+\n<\/SYSTEM_MESSAGE>$/.test(body) && !/\[Message\]|sender=|priority=/.test(body);
}

function listArgs(args: Record<string, unknown>, required: boolean): boolean {
  return exactKeys(args, required ? ['requestId'] : [], required ? [] : ['requestId'])
    && (args.requestId === undefined || typeof args.requestId === 'string' && requestPattern.test(args.requestId));
}

/** Only receipts whose terminal text proves a completed synchronous call qualify. */
function terminalReceipt(name: string, args: Record<string, unknown>, receipt: TranscriptRecord, liveRecovery: boolean): boolean {
  if (receipt.source !== 'MODEL' || receipt.type !== 'GENERIC' || receipt.tool_calls?.length) return false;
  const text = receiptText(receipt);
  if (text === undefined) return false;
  if (receipt.status === 'ERROR') {
    // Read failures are terminal, including rejected get arguments.
    if (!(name === scheduleTool + 'get' || name === scheduleTool + 'list' && listArgs(args, false))
      || !text.startsWith(errorPrefix)) return false;
    const error = parse(text.slice(errorPrefix.length));
    return !!error && exactKeys(error, ['error']) && typeof error.error === 'string' && error.error.length > 0 && error.error.length <= 4096;
  }
  if (receipt.status !== 'DONE' || text.startsWith(errorPrefix)) return false;
  if (name === 'run_command') {
    return typeof args.CommandLine === 'string'
      && /^Command exited with code -?\d+\.\n\n(?:Command output:[\s\S]*|No output from the command\.)$/.test(text.replace(commandPreview, ''));
  }
  if (name === 'read_file') return !text.startsWith('Tool is running as a background task');
  if (name === 'ask_question') return liveRecovery && Array.isArray(args.questions);
  if (liveRecovery && !name.startsWith(scheduleTool) && !['schedule', 'manage_task'].includes(name)) {
    return !text.startsWith('Tool is running as a background task');
  }
  const result = parse(text);
  if (!result || !settled(result)) return false;
  if (name === scheduleTool + 'capabilities') {
    return exactKeys(args, []) && exactKeys(result, ['backend', 'capability', 'now', 'hostTimezone']) && result.backend === 'agy';
  }
  if (name === scheduleTool + 'list') {
    return listArgs(args, true) && result.requestId === args.requestId
      && (result.status === 'succeeded' && Array.isArray(result.records) || result.status === 'failed');
  }
  if (name === scheduleTool + 'get') {
    try {
      if (!exactKeys(args, ['scheduleId'])) return false;
      validateScheduleId(args.scheduleId);
      if (result.status === 'not_found') return exactKeys(result, ['status']);
      const item = result.schedule;
      if (result.status !== 'succeeded' || !exactKeys(result, ['status', 'schedule']) || !record(item)
        || !exactKeys(item, ['id', 'state', 'backend', 'rule', 'prompt', 'promptBytes'], ['error'])
        || item.id !== args.scheduleId || !isHostScheduleBackend(item.backend)
        || !['creating', 'active', 'running', 'completed', 'cancelled', 'interrupted', 'failed'].includes(item.state as string)) return false;
      validateSchedulePrompt(item.prompt);
      if (item.promptBytes !== Buffer.byteLength(item.prompt, 'utf8') || !record(item.rule)
        || !exactKeys(item.rule, item.rule.kind === 'once' ? ['kind', 'at'] : ['kind', 'expression', 'timezone'])) return false;
      validateScheduleRule(item.rule as unknown as ScheduleRule);
      return !Object.hasOwn(item, 'error') || typeof item.error === 'string' && item.error.length <= 4096;
    } catch { return false; }
  }
  if (name === scheduleTool + 'create') {
    const records = result.records;
    return !liveRecovery && exactKeys(args, ['requestId', 'when', 'prompt']) && typeof args.requestId === 'string' && requestPattern.test(args.requestId)
      && exactKeys(result, ['status', 'requestId', 'scheduleId', 'records'], ['card']) && result.status === 'succeeded'
      && result.requestId === args.requestId && typeof result.scheduleId === 'string' && /^managed-[a-f0-9]{48}$/.test(result.scheduleId)
      && Array.isArray(records) && records.length === 1 && record(records[0]) && records[0].id === result.scheduleId
      && records[0].backend === 'agy' && settledStates.includes(records[0].state as string);
  }
  return false;
}

/** Verify contiguous native history containing settled calls or exact native unknown-tool rejections.
 * Background receipts and wakes require a live tracker with no pending commands.
 * Questions are only accepted from a live foreground suffix that answered them. */
export function verifyAgyTerminalHistory(rows: TranscriptRecord[], start = 0, liveRecovery = false, commands?: AgyCommandTasks): void {
  if (rows.length > MAX_RECORDS) throw new Error(unverified);
  const settledCommands = liveRecovery && !commands?.pending ? commands : undefined;
  for (let index = 0; index < rows.length;) {
    const row = rows[index];
    if (row.step_index !== start + index) throw new Error(unverified);
    if (plainRow(row) || nativeWake(row) && settledCommands?.witnessedReceipt(row)) { index++; continue; }
    const calls = row.tool_calls;
    if (row.source !== 'MODEL' || row.type !== 'PLANNER_RESPONSE' || row.status !== 'DONE'
      || !calls?.length || calls.length > maxBatch) throw new Error(unverified);
    for (const [offset, call] of calls.entries()) {
      const receipt = rows[index + 1 + offset];
      if (receipt?.step_index !== row.step_index + 1 + offset) throw new Error(unverified);
      if (agyUnknownToolRejection(row, receipt) || agyControlRejection(row, receipt)) continue;
      if (!record(call) || !exactKeys(call, ['name', 'args']) || typeof call.name !== 'string' || !record(call.args)) throw new Error(unverified);
      // toolSummary is native display metadata. Keep it in the history digest.
      const { toolSummary, ...args } = call.args;
      if (toolSummary !== undefined && typeof toolSummary !== 'string') throw new Error(unverified);
      if (call.name === 'run_command' && receipt.status === 'RUNNING' && settledCommands?.witnessedExit(receipt, call.args)) continue;
      if (!terminalReceipt(call.name, args, receipt, liveRecovery)) throw new Error(unverified);
    }
    index += 1 + calls.length;
  }
}

interface ArchivedCommand { log?: string; args: Record<string, unknown>; exited: boolean; mutation: boolean }

/** Archived controls never reconstitute live ownership. Mutations additionally
 * require the original command's independently matched terminal in this prefix. */
function archivedManagement(args: Record<string, unknown>, receipt: TranscriptRecord | undefined,
  session: string | undefined, commands: Map<string, ArchivedCommand>): boolean {
  const { toolSummary, ...input } = args;
  if (toolSummary !== undefined && typeof toolSummary !== 'string') return false;
  if (input.Action === 'list') return exactKeys(input, ['Action']);
  const id = input.TaskId;
  if (!session || typeof id !== 'string' || !id.startsWith(session + '/task-')
    || !/^\d+$/.test(id.slice((session + '/task-').length)) || !receipt
    || receipt.source !== 'MODEL' || receipt.type !== 'GENERIC' || receipt.tool_calls?.length) return false;
  const action = input.Action;
  if (!['status', 'kill', 'send_input'].includes(action as string)
    || !exactKeys(input, action === 'send_input' ? ['Action', 'TaskId', 'Input'] : ['Action', 'TaskId'])
    || action === 'send_input' && typeof input.Input !== 'string') return false;
  const command = commands.get(id);
  if (action !== 'status') {
    if (!command?.log) return false;
    command.mutation = true;
  }
  const text = receiptText(receipt);
  if (!text) return false;
  if (receipt.status === 'ERROR') return text.startsWith(errorPrefix) && text.length > errorPrefix.length && text.length <= 8192;
  if (receipt.status !== 'DONE') return false;
  if (action === 'kill') return text === `Task "${id}" cancelled.`;
  if (action === 'send_input') return text === `Input sent to task "${id}".`;
  const header = `Task: ${id}\nStatus: `;
  if (!text.startsWith(header)) return false;
  const status = /^(RUNNING|DONE)\nLog: (file:\/\/[^\r\n]+)(?:\n(?:Log output:\n[\s\S]*)?)?$/.exec(text.slice(header.length));
  return !!status && (!command?.log || status[2] === command.log);
}

function archivedNotice(row: TranscriptRecord, commands: Map<string, ArchivedCommand>): boolean {
  if (row.source !== 'SYSTEM' || row.type !== 'SYSTEM_MESSAGE' || row.status !== 'DONE' || row.tool_calls?.length) return false;
  const wake = nativeWake(row);
  if (wake) {
    const command = commands.get(wake.sender);
    if (!command?.log || !Number.isFinite(Date.parse(wake.timestamp))) return false;
    if (parseAgyCommandCompletion(wake.prompt, wake.sender, command.log)) { command.exited = true; return true; }
    return typeof command.args.NotificationTimeoutSeconds === 'number' && command.args.NotificationTimeoutSeconds > 0
      && typeof command.args.CommandLine === 'string'
      && wake.prompt === `Background command is still running after ${command.args.NotificationTimeoutSeconds}s: ${command.args.CommandLine}`;
  }
  if (!row.content?.startsWith(NOTIFICATION_PREFIX)) return false;
  const message = row.content.slice(NOTIFICATION_PREFIX.length);
  const match = /^\[Message\] timestamp=(\S+) sender=(\S+) priority=MESSAGE_PRIORITY_LOW content=/.exec(message);
  if (!match || !Number.isFinite(Date.parse(match[1]))) return false;
  const command = commands.get(match[2]);
  if (!command?.log || message.slice(match[0].length) !== `Task id "${match[2]}" was canceled with result:\nTool execution was canceled\nLog: ${command.log}\n</SYSTEM_MESSAGE>`) return false;
  command.exited = true; return true;
}

/** Validate a retired process's transcript as context. Ordinary tool results can be
 * incomplete. Rejected native scheduling is inert; other scheduling, management,
 * and system messages still need their original evidence because they can
 * represent autonomous work on session load. */
export function verifyAgyContextHistory(rows: TranscriptRecord[], scheduleId?: string, sessionId?: string): void {
  const archivedCommands = new Map<string, ArchivedCommand>();
  let foundSchedule = false;
  // Retired transcripts can omit steps. Keep the native IDs for task identity
  // and reject duplicate or reordered rows, including receipts within a batch.
  if (rows.length > MAX_RECORDS || rows.some((row, index) => !Number.isSafeInteger(row.step_index)
    || row.step_index <= (rows[index - 1]?.step_index ?? -1))) throw new Error(unverified);
  for (let i = 0; i < rows.length;) {
    const row = rows[i];
    if (plainRow(row) || archivedText(row) || !row.tool_calls?.length && (nativeRestartNotice(row, 'user force cancellation')
      || row.source === 'SYSTEM' && row.type === 'CHECKPOINT' && row.status === 'DONE'
      || archivedNotice(row, archivedCommands))) { i++; continue; }
    const calls = row.tool_calls;
    if (row.type !== 'PLANNER_RESPONSE' || row.source !== 'MODEL' || !calls?.length || calls.length > maxBatch) throw new Error(unverified);
    i++;
    for (const [offset, call] of calls.entries()) {
      // A missing ordinary result must never shift a sibling into its slot.
      const slot = row.step_index + 1 + offset;
      const receipt = rows[i]?.step_index === slot ? rows[i] : undefined;
      if (agyUnknownToolRejection(row, receipt) || agyControlRejection(row, receipt)) { i++; continue; }
      if (!record(call) || !exactKeys(call, ['name', 'args']) || typeof call.name !== 'string' || !record(call.args)) throw new Error(unverified);
      if (call.name === 'schedule') throw new Error(unverified);
      if (call.name === 'manage_task' && (row.status !== 'DONE' || !archivedManagement(call.args, receipt, sessionId, archivedCommands))) throw new Error(unverified);
      if (sessionId && call.name === 'run_command') {
        const id = sessionId + '/task-' + slot;
        const text = receiptText(receipt);
        const log = row.status === 'DONE' && receipt && ['RUNNING', 'DONE'].includes(receipt.status) && text?.startsWith(`Tool is running as a background task with task id: ${id}\nTask Description: `)
          ? agyCommandLog(text) : undefined;
        archivedCommands.set(id, { log, args: call.args, exited: false, mutation: false });
      }
      if (call.name.startsWith(scheduleTool)) {
        // Archived management output never grants new authority. Only an exact
        // successful creation receipt can establish a legacy timer binding.
        if (!receipt || !['DONE', 'ERROR'].includes(receipt.status)) throw new Error(unverified);
        const result = parse(receiptText(receipt) ?? '');
        if (result && !settled(result)) throw new Error(unverified);
        if (call.name === scheduleTool + 'get') {
          const { toolSummary, ...args } = call.args;
          if (row.status !== 'DONE' || toolSummary !== undefined && typeof toolSummary !== 'string'
            || !terminalReceipt(call.name, args, receipt, false)) throw new Error(unverified);
        }
        if (scheduleId && call.name === scheduleTool + 'create' && result?.scheduleId === scheduleId) {
          const { toolSummary, ...args } = call.args;
          if ((toolSummary === undefined || typeof toolSummary === 'string') && terminalReceipt(call.name, args, receipt, false)) foundSchedule = true;
        }
      } else if (receipt?.type !== 'GENERIC') {
        // The retired process never wrote this ordinary result. Do not
        // reconstruct it, execute the call, or register it as pending.
        continue;
      }
      if (call.name !== 'run_command' && receiptText(receipt)?.startsWith('Tool is running as a background task')) throw new Error(unverified);
      if (!receipt || receipt.type !== 'GENERIC' || receipt.source !== 'MODEL'
        || receipt.tool_calls?.length) throw new Error(unverified);
      i++;
    }
  }
  if ([...archivedCommands.values()].some(command => command.mutation && !command.exited)) throw new Error(unverified);
  if (scheduleId && !foundSchedule) throw new Error(unverified);
}

export function isAgyVerifiedHistory(value: unknown, allowGaps = false): value is AgyVerifiedHistory {
  return record(value) && exactKeys(value, ['count', 'lastStep', 'digest']) && Number.isSafeInteger(value.count)
    && (value.count as number) >= 0 && (value.count as number) <= MAX_RECORDS
    && (allowGaps && (value.count as number) > 0 ? Number.isSafeInteger(value.lastStep) && (value.lastStep as number) >= (value.count as number) - 1
      : value.lastStep === (value.count as number) - 1)
    && typeof value.digest === 'string' && /^[a-f0-9]{64}$/.test(value.digest);
}

/** Revalidate a checkpointed prefix in a fresh process before excluding it from live controls. */
export function restoreAgyVerifiedHistory(rows: TranscriptRecord[], saved: AgyVerifiedHistory, sessionId?: string): AgyVerifiedHistory {
  const prefix = rows.slice(0, saved.count);
  if (!isAgyVerifiedHistory(saved, true) || prefix.length !== saved.count || (prefix.at(-1)?.step_index ?? -1) !== saved.lastStep
    || agyHistoryDigest(prefix) !== saved.digest) {
    throw new Error('AGY verified history changed.');
  }
  verifyAgyContextHistory(prefix, undefined, sessionId);
  return { count: saved.count, lastStep: saved.lastStep, digest: saved.digest };
}
