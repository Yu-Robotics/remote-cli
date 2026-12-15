import { createHash, randomUUID } from 'crypto';
import { isDeepStrictEqual } from 'util';
import { AcpResponseError, type AcpTransport } from '../acp/AcpClient';
import type { AcpContentBlock } from '../acp/AcpTypes';
import type { AgyCommandTasks } from './AgyCommandTasks';
import type { AgyCompaction, AgyInputRejection } from './AgyCompaction';
import { AgySessionSchedules, type HookPayload } from '../../scheduling/agy/AgySessionSchedules';
import { creationReceipt, nativeWake, receiptText, type TranscriptRecord } from '../../scheduling/agy/transcript';
import { agyControlRejection, managementDenialMessage, nativeScheduleDenial, supportedManagementRequest,
  agyDispatchConflicts, agyUnknownToolRejection, agyValidationRejection, type AgyDispatchUpdate, type AgyValidationRejection } from './AgyValidationRejection';

const listCall = { name: 'manage_task', args: { Action: 'list' } };
const denialFailure = 'AGY tool denial enforcement is unconfirmed; explicit clear is required before reuse.';
const foregroundFailure = 'AGY foreground tool outcome is unconfirmed; explicit clear is required before reuse.';

// Bound per-call planner and sibling snapshots for a single parallel batch.
const maxToolBatch = 64;
type ToolError = { planner: TranscriptRecord; receipt: TranscriptRecord; siblings?: TranscriptRecord[] };

/** Native reserves one consecutive receipt step per planner call, in planner order.
 * During tool hooks any subset of the assigned receipts may have been flushed. */
function toolPlanner(rows: TranscriptRecord[], end: number, step: number): TranscriptRecord | undefined {
  if (!Number.isSafeInteger(step) || end < 0) return;
  while (end >= 0 && rows[end].step_index >= step) end--;
  for (let i = end; i >= 0; i--) {
    const row = rows[i];
    if (step - row.step_index > maxToolBatch) return;
    if (row.source !== 'MODEL') return;
    if (row.type === 'PLANNER_RESPONSE' && row.status === 'DONE') {
      const count = row.tool_calls?.length ?? 0;
      if (count <= maxToolBatch && step - row.step_index <= count) return row;
      return;
    }
    if (row.type !== 'GENERIC' || row.tool_calls?.length) return;
  }
}

function toolErrorAt(rows: TranscriptRecord[], index: number): ToolError | undefined {
  const receipt = rows[index];
  if (!receipt) return;
  const planner = toolPlanner(rows, index - 1, receipt.step_index);
  if (!planner) return;
  const count = planner.tool_calls!.length;
  if (count === 1) return { planner, receipt };
  const batch = rows.filter(row => row.step_index > planner.step_index && row.step_index <= planner.step_index + count)
    .sort((a, b) => a.step_index - b.step_index);
  if (batch.length !== count || batch.some((row, offset) => row.step_index !== planner.step_index + 1 + offset
    || row.source !== 'MODEL' || row.type !== 'GENERIC' || row.tool_calls?.length
    || !['DONE', 'ERROR', 'INVALID', 'RUNNING'].includes(row.status))) return;
  return { planner, receipt, siblings: batch.filter(row => row !== receipt) };
}

function toolErrorDigest(errors: ToolError[]): string {
  return createHash('sha256').update(JSON.stringify(errors.sort((a, b) => a.receipt.step_index - b.receipt.step_index))).digest('hex');
}

/** The transcript supplies the rows; only the retired foreground host supplies their authority. */
export function restoreAgyToolErrors(records: TranscriptRecord[], digest: string): ToolError[] {
  const errors: ToolError[] = [];
  for (const [index, receipt] of records.entries()) {
    if (receipt.type !== 'GENERIC' || !['ERROR', 'INVALID'].includes(receipt.status)) continue;
    const proof = toolErrorAt(records, index);
    if (!proof) throw new Error(foregroundFailure);
    // Expected native schedule rejections need no foreground tool-error grant.
    if (agyControlRejection(proof.planner, receipt)) continue;
    errors.push(proof);
  }
  if (!errors.length || toolErrorDigest(errors) !== digest) throw new Error('AGY checkpoint tool evidence changed.');
  return errors;
}

export class AgyCancelTimeoutError extends Error {
  constructor(message = 'AGY cancellation terminal remains unconfirmed.') {
    super(message);
    this.name = 'AgyCancelTimeoutError';
  }
}

/** ACP chat with separate native foreground settlement and strict history auditing.
 * This host never supplies original native schedule admission. */
export class AgyChatHost {
  private records: TranscriptRecord[] = [];
  private turnStart?: number;
  private readonly observedTools = new Set<number>();
  private readonly postedTools = new Set<number>();
  private monitor: AgySessionSchedules;
  private failure?: string;
  // Live evidence only. A newly loaded session cannot inherit these exceptions.
  private readonly managementDenials = new Map<number, { reason: string; planner: TranscriptRecord }>();
  private readonly pendingDenials = new Set<number>();
  private requiredTerminal?: string;
  private readonly ordinaryCalls = new Map<number, { call: unknown; planner: TranscriptRecord; error?: string; expectedReceipt?: string; posted?: boolean }>();
  private readonly toolErrors = new Map<number, ToolError>();
  private checkingLoadedHistory: boolean;
  // Native argument rejections before dispatch. They have no tool hooks by design.
  private readonly turnRejections: AgyValidationRejection[] = [];
  private readonly dispatches: AgyDispatchUpdate[] = [];
  private invocationStart?: number;
  private admittedMutation = false;
  // Same-process human admission never grants management, worker or checkpoint
  // authority. Native replies settle a request; hook evidence only qualifies reuse.
  private nativeForeground = false;
  private policyFailure?: string;
  private idleStop = false;
  // Undefined until the first Stop. Any later hook makes attribution ambiguous.
  private nativeErrorStop?: string | null;
  // A human-only terminal is local to this host and its unchanged native history.
  private humanHistory?: { count: number; digest: string };
  private settledHumanTurn = false;
  private nativePending = false;
  private compaction?: AgyCompaction;
  private inputRejection?: AgyInputRejection;
  get humanContinuation(): boolean { return this.settledHumanTurn && !this.blocked && !this.active && !this.nativePending; }
  get requestPending(): boolean { return this.nativePending; }
  get ordinaryRequestPending(): boolean { return this.nativePending && this.nativeForeground; }
  get canAddForegroundInput(): boolean {
    return this.mainHost && this.active && !this.compaction && !this.cancelled && this.ordinaryRequestPending && this.monitor.canAddForegroundInput;
  }
  beginForegroundAddition(): boolean {
    return this.canAddForegroundInput && this.monitor.beginForegroundAddition(this.records);
  }
  get additionPrefix(): string | undefined { return this.monitor.additionPrefix; }
  get cancellationRequested(): boolean { return this.cancelled; }
  onProcessExit(): void { this.nativePending = false; }
  /** Observational evidence limits automation, never authenticates a human message. */
  restrictAutomation(reason: string): void { this.policyFailure ??= reason; }

  private restrictReuse(reason: string): void { this.restrictAutomation(reason); }

  private rejectedControl(row: TranscriptRecord): boolean {
    return agyControlRejection(toolPlanner(this.records, this.records.length - 1, row.step_index), row);
  }
  get reusable(): boolean { return !this.policyFailure && !this.monitor.status.blocked && !this.blocked && !this.pendingDenials.size && !this.records.some(row =>
    creationReceipt(row, this.sessionId, row.step_index) || nativeWake(row)
    || row.tool_calls?.some((call, offset) => (call as { name?: unknown } | null)?.name === 'schedule'
      && !agyControlRejection(row, this.records.find(receipt => receipt.step_index === row.step_index + offset + 1)))
    || row.type === 'GENERIC' && row.status !== 'DONE' && !this.managementDenials.has(row.step_index)
      && !this.toolErrors.has(row.step_index) && !this.rejectedControl(row)); }
  get restrictedToHuman(): boolean { return !!this.policyFailure; }
  get hasForegroundToolErrors(): boolean { return this.toolErrors.size > 0; }
  checkpointToolErrors(): string | undefined {
    return this.hasForegroundToolErrors ? toolErrorDigest([...this.toolErrors.values()]) : undefined;
  }
  get liveManagement(): boolean { return this.admittedMutation; }
  expectsDenial(step: unknown): boolean {
    return this.mainHost && this.active && !this.policyFailure && this.pendingDenials.has(step as number);
  }
  private active = false;
  private cancelled = false;
  private rejectWait?: (error: Error) => void;
  private timer?: ReturnType<typeof setTimeout>;
  constructor(private readonly client: AcpTransport, readonly sessionId: string,
    private readonly cwd: string, private readonly threadId: string, initialRecords: TranscriptRecord[] = [],
    restoredErrors: ToolError[] = [], private readonly nativeVersion?: string, private readonly mainHost = false) {
    this.records = initialRecords;
    for (const proof of restoredErrors) this.toolErrors.set(proof.receipt.step_index, proof);
    this.checkingLoadedHistory = restoredErrors.length > 0;
    this.monitor = this.newMonitor();
  }
  private newMonitor(): AgySessionSchedules {
    return new AgySessionSchedules({ sessionId: this.sessionId, cwd: this.cwd, threadId: this.threadId,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, isCurrent: () => !this.failure,
      manage: async () => { throw new Error('Native scheduling is unavailable on this ACP chat host.'); } });
  }
  get blocked(): string | undefined { return this.failure; }
  fence(reason: string): void { this.failure ??= reason; }
  accept(event: string, payload: HookPayload, records: TranscriptRecord[], allowForegroundManagement = false,
    commands?: AgyCommandTasks, fullHistory = records, ordinaryForeground = allowForegroundManagement) {
    if (payload.conversationId !== this.sessionId || payload.cwd !== this.cwd || payload.hookEventName !== event) {
      this.fence('AGY hook session or working directory changed.');
    }
    this.records = records;
    if (this.humanHistory) {
      const prefix = fullHistory.slice(0, this.humanHistory.count);
      if (createHash('sha256').update(JSON.stringify(prefix)).digest('hex') !== this.humanHistory.digest) {
        this.fence('AGY foreground history changed after its confirmed terminal.');
      }
    }
    if (this.compaction) {
      if (this.failure || this.cancelled) this.compaction.invalidate();
      return this.compaction.accept(event, payload, fullHistory);
    }
    this.inputRejection?.observe(event, payload, fullHistory);
    this.idleStop = this.active && event === 'Stop' && payload.fullyIdle === true && payload.continuationActive === false;
    if (this.nativeForeground) {
      const nativeError = typeof payload.error === 'string' && payload.error.trim() ? payload.error : undefined;
      if (this.active && event === 'Stop' && (payload.terminationReason === 'ERROR' || nativeError)) {
        this.nativeErrorStop ??= nativeError ?? 'AGY native turn failed without an error description.';
      }
    } else if (this.nativeErrorStop !== undefined) this.nativeErrorStop = null;
    else if (event === 'Stop') this.nativeErrorStop = this.idleStop && this.invocationStart !== undefined
      && payload.terminationReason === 'ERROR' && typeof payload.error === 'string' && payload.error.trim() ? payload.error : null;
    if (this.checkingLoadedHistory) {
      if (!['SessionStart', 'PreInvocation'].includes(event) || !this.reusable) this.restrictAutomation(foregroundFailure);
      if (event === 'PreInvocation') this.checkingLoadedHistory = false;
    }
    if (this.requiredTerminal && this.active && !allowForegroundManagement && !ordinaryForeground) this.restrictAutomation(this.requiredTerminal);
    if (this.managementDenials.size) this.verifyManagementDenials(event, payload, fullHistory);
    if (event === 'PreInvocation' && this.turnStart === undefined && Number.isSafeInteger(payload.initialNumSteps)) this.turnStart = payload.initialNumSteps as number;
    if (event === 'PreInvocation') this.invocationStart = this.active && Number.isSafeInteger(payload.initialNumSteps) ? payload.initialNumSteps as number : undefined;
    const duplicateTool = this.observedTools.has(payload.stepIdx as number);
    if (event === 'PreToolUse' && Number.isSafeInteger(payload.stepIdx)) this.observedTools.add(payload.stepIdx as number);
    if (event === 'PostToolUse' && Number.isSafeInteger(payload.stepIdx)) this.postedTools.add(payload.stepIdx as number);
    if (event === 'Stop' && records.some(row => row.type === 'GENERIC' && row.step_index >= (this.turnStart ?? Infinity)
      && !this.observedTools.has(row.step_index) && !(row.status === 'INVALID' && this.toolErrors.has(row.step_index)))) {
      this.restrictReuse('AGY tool hook coverage is incomplete; this conversation is not reusable.');
    }
    if (event === 'Stop' && this.active && this.nativeForeground && (payload.continuationActive === true
      || payload.fullyIdle === false && !commands?.outstandingCount)) this.restrictReuse('AGY native foreground still has active work.');
    const start = this.turnStart ?? Infinity;
    if (event === 'Stop' && this.active && records.some(row => row.step_index >= start
      && (this.toolErrors.has(row.step_index) || this.rejectedControl(row)))) {
      const last = records.at(-1);
      const settled = payload.fullyIdle === true || payload.fullyIdle === false && !!commands?.outstandingCount;
      if (payload.continuationActive !== false || !settled) this.restrictReuse(foregroundFailure);
      else if (last?.type !== 'PLANNER_RESPONSE' || last.source !== 'MODEL' || last.status !== 'DONE'
        || last.tool_calls?.length) this.restrictReuse(foregroundFailure);
    }
    if (records.some(nativeWake)) this.restrictReuse('Unexpected native reminders were observed; this conversation is not reusable.');
    if (records.some(row => creationReceipt(row, this.sessionId, row.step_index))) this.restrictReuse('AGY background-task creation was observed; explicit clear is required before reuse.');
    const rejected = this.mainHost && this.active && !this.cancelled && !this.blocked && event === 'Stop'
      && typeof payload.error === 'string' && this.inputRejection?.confirmed(payload.error)
      && this.invocationStart !== undefined && this.monitor.rejectForegroundInput(this.invocationStart);
    let decision = rejected ? {} : this.monitor.accept(event, payload, records);
    if (this.nativeForeground && this.active && !this.failure) {
      if (this.monitor.status.blocked) this.restrictAutomation(this.monitor.status.blocked);
      // Scheduling's transcript reconstruction is observational on a human turn.
      // Native management still passes the ownership gates below.
      if (event === 'PreInvocation') decision = {};
      if (event === 'PreToolUse') {
        const call = payload.toolCall as { name?: unknown; id?: unknown } | undefined;
        if (typeof call?.name === 'string' && typeof call.id === 'string' && call.id.length > 0 && call.id.length <= 256
          && Number.isSafeInteger(payload.stepIdx) && (payload.stepIdx as number) >= 0) {
          decision = ['schedule', 'manage_task'].includes(call.name)
            ? { decision: 'deny', reason: nativeScheduleDenial } : { decision: 'allow' };
        }
      }
    }
    this.observeOrdinaryTool(event, payload, fullHistory, ordinaryForeground && this.active && !this.cancelled
      && !this.blocked, decision.decision === 'allow' && !duplicateTool, commands);
    // A relay decision is only a request: native hook execution can fail open.
    // Native schedule rejections settle only with their ERROR receipt; a later
    // DONE/Stop success cannot substitute for it. Management retains its proof.
    if (event === 'PreToolUse' && decision.decision === 'deny') {
      const step = payload.stepIdx as number;
      const call = payload.toolCall as { name?: unknown; args?: unknown; id?: unknown } | undefined;
      const start = this.nativeForeground ? this.invocationStart : this.monitor.foregroundInvocationStart;
      const planner = toolPlanner(fullHistory, fullHistory.length - 1, step);
      if (allowForegroundManagement && this.active && !this.cancelled && !duplicateTool && !this.blocked && start !== undefined
        && Number.isSafeInteger(step) && step > start && typeof call?.id === 'string' && call.id.length > 0 && call.id.length <= 256
        && call.name === listCall.name && call.args && typeof call.args === 'object' && !Array.isArray(call.args)
        && planner && this.managementPlanner(planner, step, call.args)) {
        if (isDeepStrictEqual(call.args, listCall.args)) {
          this.ordinaryCalls.set(step, { call: structuredClone(call), planner: structuredClone(planner) });
          return { decision: 'allow' as const };
        }
        // Snapshot live controls only: runtime prefix checks and command receipts
        // separately protect rows excluded before command observation.
        if (commands?.admitStatus(step, call.id, call.args, records)) {
          this.requiredTerminal ??= foregroundFailure;
          return { decision: 'allow' as const };
        }
        const args = call.args as Record<string, unknown>;
        // Read-only same-session status delegates lookup and native errors to AGY.
        // It does not reconstruct command ownership from historical task IDs.
        if (args.Action === 'status' && typeof args.TaskId === 'string'
          && args.TaskId.startsWith(this.sessionId + '/task-')
          && /^\d+$/.test(args.TaskId.slice((this.sessionId + '/task-').length))
          && isDeepStrictEqual(args, { Action: 'status', TaskId: args.TaskId })) {
          this.ordinaryCalls.set(step, { call: structuredClone(call), planner: structuredClone(planner) });
          return { decision: 'allow' as const };
        }
        if (commands?.admitInput(step, call.args)) {
          this.requiredTerminal ??= foregroundFailure;
          this.admittedMutation = true;
          this.ordinaryCalls.set(step, { call: structuredClone(call), planner: structuredClone(planner),
            expectedReceipt: `Input sent to task "${args.TaskId}".` });
          return { decision: 'allow' as const };
        }
        if (commands?.admitKill(step, call.id, call.args, planner)) {
          this.requiredTerminal ??= foregroundFailure;
          this.admittedMutation = true;
          return { decision: 'allow' as const };
        }
        decision = { decision: 'deny', reason: managementDenialMessage + ' (' + randomUUID() + ').' };
      }
      // Each refusal must settle in its own planner slot, including parallel calls.
      if (this.mainHost && this.active && !this.cancelled && !duplicateTool && !this.blocked && start !== undefined
        && Number.isSafeInteger(step) && step > start && (call?.name === 'schedule' && decision.reason === nativeScheduleDenial
          || call?.name === 'manage_task' && supportedManagementRequest(call.args)
            && (decision.reason === nativeScheduleDenial || decision.reason?.startsWith(managementDenialMessage)))
        && typeof call.id === 'string' && call.id.length > 0 && call.id.length <= 256
        && planner?.status === 'DONE'
        && planner.step_index >= start
        && isDeepStrictEqual(planner.tool_calls?.[step - planner.step_index - 1], { name: call.name, args: call.args })) {
        this.managementDenials.set(step, { planner: structuredClone(planner), reason: decision.reason });
        this.pendingDenials.add(step);
      } else {
        this.restrictAutomation(denialFailure);
      }
    }
    if (this.idleStop && this.nativeForeground && !this.reusable && !this.blocked) {
      this.humanHistory = { count: fullHistory.length, digest: createHash('sha256').update(JSON.stringify(fullHistory)).digest('hex') };
    }
    if (this.failure) return event === 'PreInvocation' ? { terminationBehavior: 'terminate' as const }
      : event === 'PreToolUse' ? { decision: 'deny' as const, reason: this.failure } : {};
    return decision;
  }
  private observeOrdinaryTool(event: string, payload: HookPayload, records: TranscriptRecord[], foreground: boolean,
    admitted: boolean, commands?: AgyCommandTasks): void {
    // Keep these exceptions tied to the original planner and immutable receipt on this live host.
    if (this.toolErrors.size) {
      let verified = 0;
      for (const [index, row] of records.entries()) {
        const proof = this.toolErrors.get(row.step_index);
        if (proof && isDeepStrictEqual(toolErrorAt(records, index), proof)) verified++;
      }
      if (verified !== this.toolErrors.size || (event === 'PreToolUse' || event === 'PostToolUse')
        && this.toolErrors.has(payload.stepIdx as number)) this.restrictAutomation(foregroundFailure);
    }
    // The error hook precedes its transcript receipt. Join it at the end of the same invocation.
    if (event === 'PostInvocation') {
      if (foreground) this.observeRejections(payload, records);
      for (const [step, pending] of this.ordinaryCalls) {
        const index = records.findIndex(row => row.step_index === step);
        const row = records[index];
        if (!pending.error) {
          if (row?.status !== 'DONE') this.restrictReuse(foregroundFailure);
          else if (pending.expectedReceipt && (!pending.posted || row.source !== 'MODEL' || row.type !== 'GENERIC' || row.tool_calls?.length
            || receiptText(row) !== pending.expectedReceipt)) this.restrictReuse(foregroundFailure);
          continue;
        }
        const proof = toolErrorAt(records, index);
        if (foreground && proof && row?.status === 'ERROR' && !row.tool_calls?.length
          && isDeepStrictEqual(proof.planner, pending.planner)
          && receiptText(row) === 'Encountered error in step execution: ' + pending.error) {
          if (proof.siblings?.some(sibling => !this.toolErrors.has(sibling.step_index) && !this.managementDenials.has(sibling.step_index)
            && !agyControlRejection(proof.planner, sibling)
            && (!this.observedTools.has(sibling.step_index) || !this.postedTools.has(sibling.step_index)
              && !(this.nativeForeground && sibling.status === 'RUNNING' && commands?.witnessedReceipt(sibling))))) {
            this.restrictReuse(foregroundFailure);
          } else this.toolErrors.set(step, structuredClone(proof));
        } else if (foreground && isDeepStrictEqual(records.find(r => r.step_index === pending.planner.step_index), pending.planner)) {
          // A new receipt shape has no durable tool proof. A contradictory
          // authenticated hook or rewritten planner still fences the live host.
          this.restrictReuse(foregroundFailure);
        } else this.restrictAutomation(foregroundFailure);
      }
      this.ordinaryCalls.clear();
      return;
    }
    const step = payload.stepIdx as number;
    const pending = this.ordinaryCalls.get(step);
    if (pending && event === 'PostToolUse') {
      if (!foreground || pending.posted || !isDeepStrictEqual(payload.toolCall, pending.call)
        || !isDeepStrictEqual(records.find(row => row.step_index === pending.planner.step_index), pending.planner)) {
        this.restrictAutomation(foregroundFailure); return;
      }
      if (!payload.error && !pending.error) {
        if (!pending.expectedReceipt) this.ordinaryCalls.delete(step);
        else pending.posted = true;
        return;
      }
      this.requiredTerminal ??= foregroundFailure;
      if (this.nativeForeground && typeof payload.error === 'string'
        && payload.error.startsWith('tool call denied by pre-tool hook:') && (pending.call as { name?: string }).name !== 'manage_task') {
        this.restrictAutomation('AGY native tool permission was declined.');
      }
      if (!foreground || pending.error || !isDeepStrictEqual(payload.toolCall, pending.call)
        || !isDeepStrictEqual(records.find(row => row.step_index === pending.planner.step_index), pending.planner)
        || typeof payload.error !== 'string' || !payload.error.trim()
        || !this.nativeForeground && payload.error.startsWith('tool call denied by pre-tool hook:') && (pending.call as { name?: string }).name !== 'manage_task') this.restrictAutomation(foregroundFailure);
      else pending.error = payload.error;
      return;
    }
    if (!foreground) return;
    if (pending && event === 'PreToolUse') { this.restrictAutomation(foregroundFailure); return; }
    const call = payload.toolCall as { id?: unknown; name?: unknown; args?: unknown } | undefined;
    const start = this.nativeForeground ? this.invocationStart : this.monitor.foregroundInvocationStart;
    if (event === 'PreToolUse' && admitted && !this.postedTools.has(step) && start !== undefined && step > start
      && typeof call?.name === 'string' && !['run_command', 'manage_task', 'schedule', 'ask_question'].includes(call.name)
      && typeof call.id === 'string' && call.id.length > 0 && call.id.length <= 256
      && call.args && typeof call.args === 'object' && !Array.isArray(call.args)) {
      const planner = toolPlanner(records, records.length - 1, step);
      if (planner && planner.step_index >= start && isDeepStrictEqual(planner.tool_calls?.[step - planner.step_index - 1],
        { name: call.name, args: call.args })) {
        this.ordinaryCalls.set(step, { call: structuredClone(call), planner: structuredClone(planner) });
      }
    }
  }
  /** Native AGY flushes an argument rejection by the PostInvocation of its own invocation. */
  private observeRejections(payload: HookPayload, records: TranscriptRecord[]): void {
    const start = payload.initialNumSteps;
    if (!Number.isSafeInteger(start) || start !== this.invocationStart || (start as number) < (this.turnStart ?? Infinity)) return;
    for (const [index, row] of records.entries()) {
      const step = row.step_index;
      if (step <= (start as number) || row.type !== 'GENERIC' || row.status !== 'INVALID' || this.toolErrors.has(step)) continue;
      const proof = toolErrorAt(records, index);
      const unknown = (this.mainHost || this.nativeForeground) ? agyUnknownToolRejection(proof?.planner, row) : undefined;
      if (this.observedTools.has(step) || this.postedTools.has(step)) {
        if (unknown) this.restrictReuse(foregroundFailure);
        continue;
      }
      const rejection = unknown ?? agyValidationRejection(this.nativeVersion, proof?.planner, row, this.nativeForeground);
      if (!rejection || !proof || proof.planner.step_index < (start as number)) continue;
      this.requiredTerminal ??= foregroundFailure;
      this.toolErrors.set(step, structuredClone(proof));
      this.turnRejections.push(rejection);
    }
  }
  /** ACP tool updates of the active turn. A rejected call must never appear as dispatched. */
  observeDispatch(update: AgyDispatchUpdate): void {
    if (!this.active) return;
    this.dispatches.push(structuredClone({ name: update.name, rawInput: update.rawInput, status: update.status,
      sessionUpdate: update.sessionUpdate, rawOutput: update.rawOutput, content: update.content }));
    if (this.dispatches.length > 4096) { this.restrictReuse(foregroundFailure); this.dispatches.length = 4096; }
  }
  private managementPlanner(row: TranscriptRecord | undefined, step: number, args: unknown): boolean {
    return !!row && step > row.step_index && step - row.step_index <= maxToolBatch && row.source === 'MODEL' && row.type === 'PLANNER_RESPONSE'
      && row.status === 'DONE' && isDeepStrictEqual(row.tool_calls?.[step - row.step_index - 1], { name: listCall.name, args });
  }
  private verifyManagementDenials(event: string, payload: HookPayload, records: TranscriptRecord[]): void {
    // The relay supplies unique, ordered steps from this session's anchored native transcript.
    const byStep = new Map(records.map(row => [row.step_index, row]));
    for (const [step, denial] of this.managementDenials) {
      const row = byStep.get(step);
      if (!isDeepStrictEqual(byStep.get(denial.planner.step_index), denial.planner)
        || (event === 'PreToolUse' || event === 'PostToolUse') && payload.stepIdx === step) {
        this.restrictAutomation(denialFailure); return;
      }
      if (row && agyControlRejection(denial.planner, row)
        && receiptText(row) === 'Encountered error in step execution: tool call denied by pre-tool hook: ' + denial.reason) {
        this.pendingDenials.delete(step);
      } else if (!this.pendingDenials.has(step) || ['PostInvocation', 'Stop', 'PreInvocation'].includes(event)) {
        this.restrictAutomation(denialFailure); return;
      }
    }
  }
  /** At an explicit worker abort there may be no Stop to perform the usual hook coverage check. */
  hasForegroundToolCoverage(rows: TranscriptRecord[]): boolean {
    const start = this.turnStart;
    return this.active && start !== undefined && rows.every(row =>
      row.type !== 'GENERIC' || row.step_index < start || this.observedTools.has(row.step_index));
  }
  suspendForeground(): boolean {
    const suspended = this.monitor.suspendForeground();
    return suspended || this.nativeForeground && this.active && !this.blocked;
  }
  /** Share cancellation and late-reply ownership with ordinary prompts. A local timeout never settles the RPC. */
  private waitForNative(send: () => Promise<{ stopReason: string }>): Promise<{ stopReason: string }> {
    const ordinary = !this.compaction;
    this.nativePending = true;
    const native = send().then(terminal => {
      this.nativePending = false;
      if (ordinary) this.settledHumanTurn = true;
      return terminal;
    }, error => {
      if (error instanceof AcpResponseError) {
        this.nativePending = false;
        if (ordinary) this.settledHumanTurn = true;
      }
      throw error;
    });
    // The race keeps both handlers attached even if local cancellation wins.
    return Promise.race([native, new Promise<never>((_, reject) => { this.rejectWait = reject; })]);
  }
  private endWait(): void {
    this.active = false; this.rejectWait = undefined;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }
  /** Compaction has its own terminal. It cannot complete a monitored chat or scheduling invocation. */
  async compact(receipt: AgyCompaction, assertCurrent: () => void, confirmTranscript: () => Promise<boolean>): Promise<boolean> {
    if (!this.mainHost || this.active || this.nativePending || this.blocked) throw new Error('AGY chat is unavailable for compaction.');
    this.active = true; this.cancelled = false; this.compaction = receipt;
    try {
      const terminal = await this.waitForNative(() => this.client.prompt(this.sessionId, [{ type: 'text', text: '/compact' }], assertCurrent));
      // Keep the hook gate closed to tools during the asynchronous transcript read.
      return terminal.stopReason === 'end_turn' && !this.cancelled && !this.blocked && receipt.confirmed && await confirmTranscript();
    } finally {
      this.compaction = undefined;
      this.endWait();
    }
  }
  async prompt(blocks: AcpContentBlock[], promptNative = (input: AcpContentBlock[]) => this.client.prompt(this.sessionId, input),
    inputRejection?: AgyInputRejection): Promise<{ success: boolean; settled: boolean; output: string; stopReason: string; nativeFailureError?: string; additionReplies?: string[] }> {
    if (this.active || this.nativePending || this.blocked) throw new Error(this.blocked ?? 'AGY chat is busy or has unsettled native work.');
    // ACP owns turn completion for both main chats and workers. Observational
    // tool receipts may limit durable checkpoints, but never gate a new prompt.
    this.nativeForeground = true;
    // A new native turn gets a fresh observer. Its old audit cannot regain
    // checkpoint or timer authority merely because the next turn succeeds.
    if (!this.reusable) {
      this.restrictAutomation(foregroundFailure);
      this.monitor = this.newMonitor();
    }
    this.settledHumanTurn = false;
    this.idleStop = false;
    this.nativeErrorStop = undefined;
    this.turnStart = undefined; this.observedTools.clear(); this.postedTools.clear(); this.requiredTerminal = undefined;
    this.turnRejections.length = 0; this.dispatches.length = 0; this.invocationStart = undefined;
    this.monitor.beginForeground(); this.active = true; this.cancelled = false;
    this.inputRejection = inputRejection;
    try {
      const terminal = await this.waitForNative(() => promptNative(blocks));
      const additionReplies = this.idleStop && !this.liveManagement ? this.monitor.confirmedAddition : undefined;
      const result = this.monitor.endForeground();
      if (!result || !this.reusable || this.ordinaryCalls.size || this.inputRejection?.contradicted
        || this.turnRejections.some(rejection => this.dispatches.some(update => agyDispatchConflicts(rejection, update)))) this.restrictAutomation(foregroundFailure);
      if (this.blocked) throw new Error(this.blocked);
      if (terminal.stopReason === 'cancelled' || this.cancelled) {
        this.restrictAutomation('AGY foreground was cancelled.');
        return { success: false, settled: false, output: 'AGY foreground cancelled; completed side effects remain.', stopReason: 'cancelled' };
      }
      const failure = this.nativeErrorStop || undefined;
      const settled = !failure && terminal.stopReason === 'end_turn';
      return { success: settled && result?.success !== false, settled,
        ...(settled && additionReplies?.length && { additionReplies }),
        output: result?.output ?? '', stopReason: terminal.stopReason, ...(failure ? { nativeFailureError: failure } : {}) };
    } catch (error) {
      this.restrictAutomation('AGY native request failed; no durable checkpoint was recorded.'); throw error;
    } finally {
      this.inputRejection = undefined;
      this.monitor.endForeground(); this.endWait(); this.ordinaryCalls.clear();
    }
  }
  /** A failed transport cannot establish settlement of either prompt. Bound
   * the local wait without releasing nativePending or cancelling the other RPC. */
  boundTransportFailure(): void {
    if (!this.active || this.timer) return;
    this.timer = setTimeout(() => this.rejectWait?.(new Error('AGY prompt transport failed; native work remains unconfirmed.')), 5000);
  }
  cancelForeground(): boolean {
    if (!this.active || this.cancelled) return false;
    this.cancelled = true;
    if (this.compaction && !this.nativePending) return true;
    this.timer ??= setTimeout(() => this.rejectWait?.(new AgyCancelTimeoutError()), 5000);
    this.client.sendCancel(this.sessionId);
    return true;
  }
}
