import { normalizeIncomingImage } from '../../utils/IncomingImage';
import { parseAcpSelectOptions } from '../AcpExecutor';
import fs from 'fs/promises';
import { isDeepStrictEqual } from 'node:util';
import type { AgyHookLease } from '../../scheduling/agy/AgyHookOwnership';
import { AgyChatHost, restoreAgyToolErrors } from './AgyChatHost';
import { AgyCompaction, AgyInputRejection, isAgyContextOverflow, supportsAgyCompaction } from './AgyCompaction';
import { agyHostScheduleHistory } from './AgySessionSelection';
import { creationReceipt, nativeRestartNotice, nativeWake, receiptText, type TranscriptRecord } from '../../scheduling/agy/transcript';
import { AgyCommandTasks, type AgyCommandCheckpoint } from './AgyCommandTasks';
import { agyHistoryDigest, restoreAgyVerifiedHistory, verifyAgyContextHistory, verifyAgyTerminalHistory, type AgyVerifiedHistory } from './AgyRecoveredHistory';
import { loadWorkerArchive, retiredWorkerHistory, workerAbortBoundary, workerBoundary, workerHistoryPrefix, workerNotice } from './AgyWorkerAbortHistory';
import { AgyPermissions } from './AgyPermissions';
import type { ApprovalAction } from '../../types';
import { ActivityTracker } from '../Activity';
import type { AcpContentBlock, AcpSessionResult } from '../acp/AcpTypes';
import { randomUUID } from 'crypto';
import { AcpClient, AcpResponseError, type AcpTransport, type AcpEventCallbacks, type AcpSessionSetup, type AcpToolCallUpdate } from '../acp/AcpClient';
import { AgyModelDefaultUnavailable, applyAgySessionSettings } from './AgySessionSettings';
import { AgyAcpStartupError, type AgyAcpStartupStage } from './AgyAcpDiagnostics';
import type { AcpMcpServer } from '../acp/AcpTypes';
import type { AgyHumanConfirmation, ExecuteOptions, ExecuteResult } from '../IExecutor';
import { AgyScheduleHost } from '../../scheduling/agy/AgyScheduleHost';
import { AgyHookRelay, installAgyScheduleHooks } from '../../scheduling/agy/AgyHookRelay';
import { nativeBindings } from '../../native/NativeBindings';

function foreignMessage(row: TranscriptRecord): boolean {
  return row.source === 'SYSTEM' && row.type === 'SYSTEM_MESSAGE'
    && /sender=/.test(row.content ?? '') && !nativeRestartNotice(row);
}

export interface AgyAcpRuntimeOptions {
  command: string; home: string; cwd: string; threadId: string; env: NodeJS.ProcessEnv;
  model?: string; nativeDefaultModel?: string; effort?: string; autoApprove: boolean;
  mcpServers?: AcpMcpServer[];
  sessionId?: string;
  worker?: boolean;
  managedCoordinator?: boolean;
  /** Main chat whose schedule tools create host timers only. */
  hostScheduleChat?: boolean;
  onMainRelayFault?(): void;
  commandCheckpoint?: AgyCommandCheckpoint;
  toolErrorDigest?: string;
  /** Checkpointed historical prefix verified after authenticated manual recovery. */
  verifiedHistory?: AgyVerifiedHistory;
  validatedChatLoad?: boolean;
  beforeSessionLoad?(): void;
  recoverPinnedContext?: boolean;
  workerHistory?: AgyVerifiedHistory;
  /** Coordinator-gated load of the identical worker session after the manager confirmed
   * exit of its previous native process group. The existing transcript becomes inert
   * historical context: none of its tool outcomes are settled, authorized or replayed. */
  recoverWorkerAssignment?: boolean;
  prepareWorkerLoad?(): void;
  claimWorkerLoad?(): void;
  verifyWorkerLoad?(afterRejection?: boolean): void;
  closeUnpromptedWorker?(sessionId: string, history: AgyVerifiedHistory): void;
  emptyWorkerSetup?: boolean;
  workerClosed?(prefix?: AgyVerifiedHistory, interrupted?: boolean): void;
  consumeManualConfirmation?(): void;
  beforeManualLoad?(): void;
  saveSession(id: string, initialModel?: string): void | Promise<void>;
  beforeAllocation?(): void;
  recoverStoredRecords?(): void;
  beforePrompt?(): void;
  settledPrompt?(reusable: boolean): void;
  /** Exact local group release only; this cannot certify empty native queues. */
  ownedSessionClosed(id: string, cleanHistory?: string, unpromptedHistory?: string, commands?: AgyCommandCheckpoint, toolErrorDigest?: string,
    verifiedHistory?: AgyVerifiedHistory): void;
  /** Persist before the native schedule tool can run, even if its receipt is lost. */
  retainScheduleOwner(sessionId: string, hostId: string, retired: boolean): void;
  mapTool(name: string, args: Record<string, unknown>): { name: string; input: Record<string, unknown> };
}

interface RecoveryQuestionAuthority {
  routeCurrent(): boolean;
  consume(answer: AgyHumanConfirmation): void;
  check(answer: AgyHumanConfirmation): void;
}

type PromptTerminal = { stopReason: string };
interface ForegroundPrompt {
  token?: string;
  addition?: Promise<PromiseSettledResult<PromptTerminal>>;
  deferred?: string;
  repairDisabled?: boolean;
}

// ACP separates replies with a blank line. A single Stop may join them with
// just one newline. Match only at verified reply boundaries, never inside Markdown.
function additionSuffix(replies: string[], displayed: string, deferred: string): string {
  const [first, second] = replies;
  const observed = displayed + deferred;
  const full = replies.join('\n\n');
  if (full.startsWith(observed)) return full.slice(displayed.length);
  if (second) {
    const compact = replies.join('\n');
    if (compact.startsWith(observed)) return compact.slice(displayed.length);
    if (first.startsWith(displayed)) {
      if (second.startsWith(deferred) || ('\n\n' + second).startsWith(deferred)) return full.slice(displayed.length);
      if (('\n' + second).startsWith(deferred)) return compact.slice(displayed.length);
    }
  }
  return deferred;
}

/** ACP host for fresh main chat and qualified worker continuity. Loading never grants schedule admission. */
export class AgyAcpRuntime {
  private client?: AcpTransport;

  private host?: AgyScheduleHost;
  private chat?: AgyChatHost;
  private settings?: AcpSessionResult;
  private confirmedModel?: string;
  get reportedModel(): string | undefined {
    return this.running && !this.exitedBetweenTurns && this.sessionId && !this.settingsBusy && !this.closing
      ? this.confirmedModel : undefined;
  }
  confirmedSettingsEffort(): string {
    const option = this.settings?.configOptions?.find(entry => entry.id === 'thought_level' || entry.category === 'thought_level');
    const effort = option?.currentValue;
    if (!this.reportedModel || this.controlUnsettled || !option || effort === undefined
      || !parseAcpSelectOptions(option.options ?? []).some(entry => entry.value === effort)) {
      throw new Error('AGY native effort is not confirmed as valid.');
    }
    return effort;
  }
  private defaults?: { model?: string; effort?: string };
  private settingsBusy = false;
  private scheduleOperations = 0;
  private readonly permissions = new AgyPermissions();
  private relay?: AgyHookRelay;
  private restore?: AgyHookLease;
  private starting?: Promise<void>;
  private closing = false;
  private closePromise?: Promise<void>;
  private activity?: () => void;
  private closed = false;
  private processExited = false;
  private mainProcessExited = false;
  /** Main transport exit observed. An interrupted turn must unwind before recovery. Group and lease still require close(). */
  get exitedBetweenTurns(): boolean { return this.mainProcessExited; }
  /** A failed relay can retire only for a new authenticated message, never for a timer. */
  get canRecoverForHuman(): boolean {
    return this.exitedBetweenTurns || this.idleAfterRelayFault && (this.processExited || this.closed || !this.commands?.pending);
  }
  private get idleAfterRelayFault(): boolean {
    return this.relayInterruptedMain && !this.busy && !this.retained && !this.pendingMutation
      && !this.permissions.waiting && !this.answerQuestion;
  }
  /** Never stop a potentially live command just because another message arrived. */
  get canAbortRelayCommands(): boolean {
    return this.idleAfterRelayFault && !this.processExited && !this.closed && !!this.commands?.pending;
  }
  private lastTurnSettled = false;
  get lastTurnSettledNormally(): boolean { return this.lastTurnSettled; }
  private allocationStarted = false;
  get allocationUnconfirmed(): boolean { return this.allocationStarted && !this.allocatedSessionId; }
  private relayFault = false;
  private relayInterruptedMain = false;
  private continuityUnsafe = false;
  private manualTurnPending: boolean;
  private humanQueryAdmission?: { open?: () => void };
  private ordinaryMain = false;
  private workerInFlight = false;
  // Local deadlines do not establish that native has processed the request.
  private readonly nativeRequests = new Set<number>();
  private controlUnsettled = false;
  /** Historical worker prefix excluded from live controls (verified abort or recovered assignment). */
  private workerHistory?: AgyVerifiedHistory;
  private workerAbort?: { prefix: AgyVerifiedHistory; confirmed: boolean };
  private workerFault = false;
  private workerLoadRejected = false;
  private unpromptedWorker?: { id: string; history?: AgyVerifiedHistory };
  private retiredWorkerCommands = new Set<number>();
  private lastArchivedToolStep = -1;
  private workerLoadRows?: TranscriptRecord[];
  private idleStop = false;
  private recoveredHistory?: AgyVerifiedHistory;
  private readonly acceptedMessages = new Map<number, TranscriptRecord>();
  private hostScheduleSettled = false;
  private hostScheduleUnsafe = false;
  private commandState = 'settled';
  private readonly commandCorrelation = randomUUID().slice(0, 8);
  private prompted = false;
  private allocatedSessionId?: string;
  private active?: ExecuteOptions;
  private foregroundPrompt?: ForegroundPrompt;
  private retained = false;
  private hostId = randomUUID();
  private tools = new Map<number, string>();
  private latestRecords: TranscriptRecord[] = [];
  private commands?: AgyCommandTasks;
  private controlRecords: TranscriptRecord[] = [];
  private readonly tracker = new ActivityTracker();
  private nativeVersion?: string;
  private compactSessionId?: string;
  private compaction?: AgyCompaction;
  private inputRejection?: AgyInputRejection;
  private streamed = '';
  private question?: { args?: Record<string, unknown>; pendingCall?: string };
  private unattendedInput?: () => void;
  private questionAuth?: RecoveryQuestionAuthority;
  private answerQuestion?: (answer: string | undefined, source?: AgyHumanConfirmation) => void;
  private loadingSession = false;
  private callbacks: AcpEventCallbacks;
  constructor(private readonly options: AgyAcpRuntimeOptions) {
    this.manualTurnPending = !!options.beforeManualLoad;
    this.callbacks = {
      onAvailableCommands: (session, names) => {
        if (this.allocatedSessionId && this.allocatedSessionId !== session) return;
        this.compactSessionId = names.includes('compact') ? session : undefined;
        if (!this.compactSessionId) this.compaction?.invalidate();
      },
      onRequestDisposition: (id, method, disposition) => {
        if (method === 'session/load') this.loadingSession = disposition === 'sent';
        if (!['session/prompt', 'session/set_config_option'].includes(method)) return;
        if (disposition === 'sent') this.nativeRequests.add(id);
        else {
          if (method === 'session/prompt' && this.foregroundPrompt) this.foregroundPrompt.token = undefined;
          if (this.nativeRequests.delete(id) && method === 'session/set_config_option') this.controlUnsettled = false;
        }
      },
      // ACP may flush old autonomous chunks into the next prompt. Only use it
      // before any managed timer exists; afterwards use current native records.
      onTextChunk: block => {
        if (this.compaction) { this.compaction.invalidate(); return; }
        if (this.inputRejection?.consumeWarning(block.type === 'text' && typeof block.text === 'string' ? block.text : undefined)) return;
        this.activity?.();
        if (!this.retained && this.active && block.type === 'text' && typeof block.text === 'string') {
          const prompt = this.foregroundPrompt;
          const prefix = this.chat?.additionPrefix;
          // Cards are append-only. Hold later chunks only if a completed
          // earlier reply is missing from the stream, until Stop confirms it.
          if (prompt?.addition && !prompt.repairDisabled && (prompt.deferred !== undefined
            || prefix && prefix.length > this.streamed.length && prefix.startsWith(this.streamed))) {
            prompt.deferred = (prompt.deferred ?? '') + block.text;
            if (prompt.deferred.length > 512 * 1024) this.disableAdditionRepair();
          } else this.emitText(block.text);
        }
      },
      onThoughtChunk: () => this.invalidateCompaction(),
      onPlan: () => this.invalidateCompaction(),
      onToolActivity: sessionId => {
        this.invalidateCompaction();
        if (this.active && this.sessionId === sessionId) this.activity?.();
      },
      onToolCall: (call: AcpToolCallUpdate & { name?: string }) => {
        this.invalidateCompaction();
        if (this.workerAbort) this.workerFault = true;
        this.chat?.observeDispatch(call);
        if (call.name === 'ask_question' && this.foregroundPrompt) {
          this.foregroundPrompt.token = undefined;
          this.disableAdditionRepair();
        }
        if (this.question?.args && call.name === 'ask_question' && call.status === 'pending'
          && isDeepStrictEqual(this.question.args, call.rawInput)) this.question.pendingCall = call.toolCallId;
      },
      onToolResult: (call: AcpToolCallUpdate & { name?: string }) => {
        this.invalidateCompaction();
        this.chat?.observeDispatch(call);
        const question = this.question;
        if (question && question.pendingCall === call.toolCallId) question.pendingCall = undefined;
      },
      onPermissionRequest: async (title, choices) => {
        this.invalidateCompaction();
        if (this.compaction) return -1;
        this.disableAdditionRepair();
        if (this.workerAbort) { this.workerFault = true; return -1; }
        const turn = this.active;
        const index = await this.permissions.request(title, choices, turn, this.options.autoApprove, this.unattendedInput);
        if (turn && this.active === turn && !choices[index]?.kind.startsWith('allow')) {
          this.permissionDeclined = true;
          if (!this.options.worker) {
            this.hostScheduleUnsafe = true;
            this.chat?.restrictAutomation('AGY foreground permission was declined.');
          }
          if (this.options.worker) this.workerFault = true;
        }
        return index;
      },
    };
  }
  private invalidateCompaction(): void {
    this.compaction?.invalidate();
    this.inputRejection?.invalidate();
  }
  get sessionId(): string | undefined { return this.host?.sessionId ?? this.chat?.sessionId; }
  get hasJobs(): boolean { return this.retained; }
  private get hasOutstandingRequest(): boolean {
    return !this.processExited && !this.mainProcessExited
      && (this.nativeRequests.size > 0 || this.controlUnsettled || !!this.chat?.requestPending);
  }
  get busy(): boolean {
    return this.settingsBusy || this.scheduleOperations > 0 || !this.closed
      && (this.hasOutstandingRequest || !!this.active || !!this.starting || !this.blocked && !!this.host?.schedules.busy);
  }
  /** True only when a timed-out native request remains unsettled after foreground
   * execution and settings waits have unwound, with no retained schedules. */
  get canRetireUnsettledRequest(): boolean {
    return !this.options.worker && !this.closed && !this.closing && !this.retained
      && !this.active && !this.starting && !this.settingsBusy && this.scheduleOperations === 0
      && !this.host?.schedules.busy && this.hasOutstandingRequest;
  }
  get blocked(): string | undefined { return this.chat?.blocked ?? this.host?.schedules.status.blocked; }
  get observationRestricted(): boolean {
    return this.hostScheduleUnsafe || this.continuityUnsafe || !!this.relayFault || !!this.blocked || this.chat?.restrictedToHuman === true;
  }
  private permissionDeclined = false;
  private get foregroundReusable(): boolean {
    return !this.continuityUnsafe && !this.blocked && !this.retained && (this.chat?.reusable
      ?? !this.controlRecords.some(row => nativeWake(row) || row.type === 'GENERIC' && row.status !== 'DONE'));
  }
  private get checkpointEligible(): boolean {
    return this.foregroundReusable && !this.commands?.pending;
  }
  // Managed-tool reconnection and control changes retain their own admission rules.
  get reusable(): boolean {
    return !this.workerAbort && this.checkpointEligible && !this.commands?.liveDenial && !this.options.commandCheckpoint?.idleDenialHistory
      && !this.options.toolErrorDigest && !this.chat?.hasForegroundToolErrors;
  }
  /** Reopening a recovered prefix requires its durable verification receipt. */
  get requiresVerifiedReconnect(): boolean { return !!this.recoveredHistory; }
  get canDeferToolsAfterVerifiedError(): boolean {
    return !this.options.worker && !this.busy && this.hostScheduleAvailable
      && !this.commands?.liveDenial && !this.permissionDeclined && !!this.chat?.hasForegroundToolErrors;
  }
  /** Native idle is a foreground-only property. Never use it for checkpoints,
   * timers, worker reuse, or retiring an unconfirmed process group. */
  private get ordinaryIdle(): boolean {
    return this.running && !this.busy && !this.closing && !this.mainProcessExited
      && !this.relayFault && !this.retained && !this.pendingMutation && !this.blocked
      && !this.permissions.waiting && !this.answerQuestion;
  }
  get canDeferForegroundTools(): boolean { return this.ordinaryIdle; }
  get needsHumanContinuation(): boolean {
    return !this.options.worker && this.ordinaryIdle && !!this.chat?.humanContinuation
      && (!this.reusable || this.permissionDeclined || this.hostScheduleUnsafe);
  }

  get pendingMutation(): boolean { return !!this.host?.schedules.pendingMutation; }
  get cleanupMutationPending(): boolean { return !!this.host?.schedules.cleanupMutationPending; }
  /** Admission to retire our host, never proof that the host has already exited. */
  get canRetireForContextReset(): boolean {
    return !this.busy && !this.pendingMutation && (!this.retained || this.host?.schedules.cancelledBeforeWake === true);
  }
  get running(): boolean { return !!this.client && !this.closed; }

  private get hostScheduleSafe(): boolean {
    return this.options.hostScheduleChat === true && !this.options.commandCheckpoint?.idleDenialHistory && !!this.chat && !this.closing && !this.closed
      && !this.chat.restrictedToHuman && !this.hostScheduleUnsafe && !this.continuityUnsafe && !this.relayFault && !this.blocked && !this.retained
      && !this.settingsBusy;
  }
  get hostScheduleAvailable(): boolean {
    return !this.compaction && !this.foregroundPrompt?.addition && !this.manualTurnPending && this.hostScheduleSafe && !this.commands?.pending
      && (this.active !== undefined || this.hostScheduleSettled && this.foregroundReusable);
  }
  get canScheduleAfterManualResume(): boolean {
    return !!this.options.beforeManualLoad && this.hostScheduleAvailable;
  }
  get waitingForCommand(): boolean {
    return this.waitingForCommandAdmission && !this.commands?.awaitingNotificationEvidence;
  }
  // Deferral does not assert that an unverified notification is safe to settle.
  get waitingForCommandAdmission(): boolean {
    return !this.manualTurnPending && this.hostScheduleSafe && this.foregroundReusable && !this.active
      && this.hostScheduleSettled && this.commands?.pending === true;
  }

  private reportCommandState(): void {
    if (!this.commands) return;
    const outstanding = this.commands.outstandingCount;
    const state = this.blocked ? 'unconfirmed' : outstanding ? 'waiting-exit' : this.commands.pending ? 'waiting-terminal' : 'settled';
    if (state === this.commandState) return;
    this.commandState = state;
    console.debug('[AGY command]', { state, outstanding, correlation: this.commandCorrelation });
  }

  async start(): Promise<void> {
    if (this.closing || this.closed) throw new Error('AGY ACP host is retired.');
    if (this.host || this.chat) return;
    if (this.starting) return this.starting;
    this.starting = this.open();
    try { await this.starting; }
    catch (error) {
      try { await this.close(); }
      catch (cleanup) { throw new AgyAcpStartupError('startup', error, cleanup); }
      throw error;
    } finally { this.starting = undefined; }
  }
  private async open(): Promise<void> {
    let stage: AgyAcpStartupStage = 'native-helper';
    try { await this.openSession(next => { stage = next; }); }
    catch (error) { throw new AgyAcpStartupError(stage, error); }
  }
  private async openSession(setStage: (stage: AgyAcpStartupStage) => void): Promise<void> {
    const native = nativeBindings();
    if (!native.readChunk || !native.openOutputChild) throw new Error('AGY ACP native helper support is unavailable. Reinstall remote-cli on a published Linux, macOS or Windows x64/ARM64 target.');
    setStage('hooks');
    await fs.mkdir(this.options.home, { recursive: true, mode: 0o700 });
    if (this.closing) throw new Error('AGY startup was retired.');
    this.relay = new AgyHookRelay(this.options.home, (event, payload, rows) => {
      if (!this.host && !this.chat) throw new Error('AGY hook arrived before session admission.');
      this.activity?.(); this.latestRecords = rows;
      // After a local cancellation deadline, late receipts still belong to the
      // original native request. They are not autonomous notification turns.
      const foregroundEvidence = !!this.active || !!this.chat?.ordinaryRequestPending;
      if (event === 'Stop' && this.foregroundPrompt) this.foregroundPrompt.token = undefined;
      if (this.manualTurnPending) this.idleStop = event === 'Stop' && payload.fullyIdle === true && payload.continuationActive === false;
      let controls = rows;
      const aborted = this.workerAbort;
      if (aborted) {
        // Cancellation can race with final hooks or immediate process destruction.
        // Do not dispatch any new work, even while ACP is still acknowledging cancel.
        if (payload.cwd !== this.options.cwd || payload.conversationId !== this.sessionId || payload.hookEventName !== event
          || !workerHistoryPrefix(rows, aborted.prefix) || event === 'PreToolUse' || payload.error
          || event === 'Stop' && (payload.continuationActive === true
            || !['NO_TOOL_CALL', 'CANCELLED', 'USER_CANCELLED'].includes(String(payload.terminationReason)))) this.workerFault = true;
        return event === 'PreToolUse' ? { decision: 'deny', reason: 'AGY worker was aborted.' }
          : event === 'PreInvocation' ? { terminationBehavior: 'terminate' } : {};
      }
      // A recovered assignment admits native work only for its own dispatched prompt.
      if (this.options.recoverWorkerAssignment && !this.workerInFlight && (event === 'PreInvocation' || event === 'PreToolUse')) {
        this.workerFault = true;
        this.chat?.fence('AGY worker started native work outside its assigned objective.');
        return event === 'PreToolUse' ? { decision: 'deny', reason: 'AGY worker has no active assignment.' } : { terminationBehavior: 'terminate' };
      }
      if (this.options.recoverPinnedContext && !this.prompted && !foregroundEvidence && (event === 'PreInvocation' || event === 'PreToolUse')) {
        this.chat?.fence('AGY received autonomous work before a pinned prompt.');
        return event === 'PreToolUse' ? { decision: 'deny', reason: 'No active AGY prompt.' } : { terminationBehavior: 'terminate' };
      }
      if (this.workerLoadRows && this.commands) {
        if (this.workerInFlight && (event === 'SessionStart' || event === 'PreInvocation')) {
          try {
            const session = this.options.sessionId;
            if (!session || payload.conversationId !== session || payload.cwd !== this.options.cwd || payload.hookEventName !== event) {
              throw new Error('AGY worker hook identity changed.');
            }
            const archive = loadWorkerArchive(this.workerLoadRows, rows, session, this.commands, 'first-prompt-hook');
            this.workerHistory = workerBoundary(archive.history);
            // Candidates already known at native load include receipts that AGY
            // finalized before the first hook. Each may consume just one exit.
            for (const step of archive.retired) this.retiredWorkerCommands.add(step);
          } catch {
            this.chat?.fence('The archived AGY worker history changed before its first prompt.');
          }
        }
        this.workerLoadRows = undefined;
      }
      const history = this.workerHistory ?? this.recoveredHistory;
      if (history) {
        const prefix = rows.slice(0, history.count);
        if (prefix.length !== history.count || agyHistoryDigest(prefix) !== history.digest
          || (event === 'PreInvocation' && Number(payload.initialNumSteps) <= history.lastStep)
          || (['PreToolUse', 'PostToolUse'].includes(event) && Number(payload.stepIdx) <= Math.max(history.lastStep, this.lastArchivedToolStep))) {
          this.hostScheduleUnsafe = true;
          this.chat?.fence('AGY recovered history changed before the current turn.');
        }
        // Prior command receipts can remain RUNNING after reboot. Only this host's
        // new rows can establish ownership of a command or authorize tool management.
        controls = rows.slice(history.count).filter(row => {
          if (this.workerHistory && this.commands) {
            if (this.acceptedMessages.has(row.step_index)) return false;
            if (!row.tool_calls?.length && nativeRestartNotice(row, 'user force cancellation')) {
              this.acceptedMessages.set(row.step_index, structuredClone(row));
              return false;
            }
            const target = this.commands.retiredCommandExit(row, this.retiredWorkerCommands);
            if (target !== undefined) {
              this.retiredWorkerCommands.delete(target);
              this.acceptedMessages.set(row.step_index, structuredClone(row));
              return false;
            }
          }
          const wake = nativeWake(row);
          if (!wake) return true;
          if (this.manualTurnPending && this.active && wake.sender.startsWith(this.sessionId + '/task-')
            && Number(wake.sender.slice(wake.sender.lastIndexOf('-') + 1)) <= history.lastStep) {
            this.hostScheduleUnsafe = true;
            if (!this.acceptedMessages.has(row.step_index)) this.acceptedMessages.set(row.step_index, structuredClone(row));
          }
          return !this.acceptedMessages.has(row.step_index);
        });
      }
      if (this.workerHistory && controls.some(row => row.type === 'SYSTEM_MESSAGE' && !workerNotice(row) && !nativeWake(row))) {
        this.chat?.fence('AGY worker received an unowned native message.');
      }
      const ordinaryHost = !this.options.worker && (!this.options.sessionId || this.options.validatedChatLoad === true
        || !!this.options.beforeManualLoad && !this.manualTurnPending && !this.hostScheduleUnsafe);
      const observeChat = !this.closing && !this.relayFault && !this.blocked;
      if (this.commands && observeChat && (!this.options.worker || this.active)) {
        try {
          if (payload.cwd !== this.options.cwd) throw new Error('AGY command working directory changed.');
          controls = this.commands.observe(event, payload, controls, foregroundEvidence, ordinaryHost || this.hostScheduleSafe && this.hostScheduleSettled,
            this.ordinaryMain || !!this.chat?.ordinaryRequestPending);
          if (this.options.worker && this.commands.observedBackgroundCommand && event === 'Stop' && payload.terminationReason === 'NO_TOOL_CALL'
            && (this.commands.pending || payload.fullyIdle !== true || payload.continuationActive !== false)) {
            throw new Error('AGY worker stopped before its background command settled.');
          }
          if (!foregroundEvidence && event === 'Stop' && !this.commands.idleDecision && (payload.terminationReason !== 'NO_TOOL_CALL' || payload.error !== ''
            || payload.continuationActive !== false || !(payload.fullyIdle === true || payload.fullyIdle === false && this.commands.outstandingCount > 0))) {
            throw new Error('AGY command notification Stop is unconfirmed.');
          }
        } catch (error) {
          this.invalidateCompaction();
          this.hostScheduleUnsafe = true;
          const reason = this.commands.liveDenial ? 'AGY idle command denial is unconfirmed.'
            : error instanceof Error ? error.message : 'AGY command evidence is unconfirmed.';
          this.chat?.restrictAutomation(reason);
        }
      } else if (this.options.hostScheduleChat && !this.active && event !== 'SessionStart') this.hostScheduleUnsafe = true;
      this.controlRecords = controls;
      if (this.acceptedMessages.size) {
        const matched = rows.reduce((count, row) =>
          count + Number(isDeepStrictEqual(this.acceptedMessages.get(row.step_index), row)), 0);
        if (matched !== this.acceptedMessages.size) this.chat?.fence('Previously accepted AGY messages changed after manual recovery.');
      }
      if (this.options.hostScheduleChat && controls.some(row => foreignMessage(row) && !this.acceptedMessages.has(row.step_index))) {
        this.hostScheduleUnsafe = true;
        if (!this.manualTurnPending || !this.active) this.chat?.restrictAutomation('AGY command notification ownership is unconfirmed.');
      }
      const idleDecision = !this.active && observeChat && !this.blocked ? this.commands?.idleDecision : undefined;
      const ordinaryCommands = this.ordinaryMain && this.active?.hostScheduleSessionId === undefined
        ? this.commands : undefined;
      const scheduledHost = ordinaryHost && this.active?.hostScheduleSessionId !== undefined
        && this.active.hostScheduleSessionId === this.sessionId && this.hostScheduleSafe;
      // The verified prefix was excluded above. Track tool outcomes from this live
      // human turn even when the recovered history permanently excludes timers.
      const recoveredForeground = !!history && !this.options.worker && !!this.active
        && this.active.hostScheduleSessionId === undefined;
      let decision = this.options.hostScheduleChat && !this.active && event === 'PreToolUse'
        ? idleDecision ?? { decision: 'deny' as const, reason: 'AGY command notifications cannot start another tool.' }
        : this.chat ? this.chat.accept(event, payload, controls, !!this.active && !!ordinaryCommands
          && !!this.options.hostScheduleChat && observeChat && !this.blocked
          && !this.settingsBusy && !this.scheduleOperations && !this.permissionDeclined, this.commands, rows,
          (ordinaryHost || scheduledHost || recoveredForeground) && observeChat && (this.ordinaryMain || !this.permissionDeclined))
          : this.host!.schedules.accept(event, payload, controls);
      if (this.unattendedInput && event === 'PreToolUse' && decision.decision === 'allow'
        && (payload.toolCall as { name?: string } | undefined)?.name === 'ask_question') {
        decision = { decision: 'deny', reason: 'The scheduled AGY turn requires user input.' };
        this.unattendedInput();
      }
      if (this.options.worker && (decision.decision === 'deny' || this.blocked || event === 'PostToolUse' && payload.error
        || event === 'Stop' && (payload.error || payload.terminationReason !== 'NO_TOOL_CALL'))) this.workerFault = true;
      if (!this.continuityUnsafe && (this.chat?.liveManagement || this.commands?.liveManagementFailure
        || this.options.worker && this.commands?.observedBackgroundCommand
        || event === 'PreToolUse' && decision.decision === 'deny' && !idleDecision
          && !(!this.options.worker && this.active && this.chat?.expectsDenial(payload.stepIdx))
        || controls.some(row => creationReceipt(row, payload.conversationId as string, row.step_index)))) {
        this.continuityUnsafe = true;
        this.options.settledPrompt?.(false);
      }
      if (this.active && decision.decision !== 'deny') {
        if (event === 'PreToolUse') {
          const call = payload.toolCall as { id: string; name: string; args: Record<string, unknown> };
          if (call && Number.isSafeInteger(payload.stepIdx)) {
            if (decision.decision === 'allow') {
              this.commands?.observeTool(payload.stepIdx as number, call.name, call.id, call.args, this.options.cwd,
                !!this.sessionId && this.active.hostScheduleSessionId === this.sessionId && this.hostScheduleSafe);
            }
            if (call.name === 'ask_question' && this.question) {
              this.disableAdditionRepair();
              this.question.args = call.args;
              this.question.pendingCall = undefined;
            }
            this.tools.set(payload.stepIdx as number, call.id);
            const mapped = this.options.mapTool(call.name, call.args);
            const description = typeof call.args.toolSummary === 'string' ? call.args.toolSummary : undefined;
            this.active.onToolUse?.({ id: call.id, ...mapped, ...(description ? { description } : {}) });
            this.tracker.emitTool(mapped.name, mapped.input, description);
          }
        }
        for (const [step, id] of this.tools) {
          if (this.commands?.hasPendingStatus(step) || this.blocked) continue;
          const row = rows.find(row => row.step_index === step && row.type === 'GENERIC' && row.status === 'DONE');
          if (row) { this.active.onToolResult?.({ tool_use_id: id, content: (row.content ?? '').slice(0, 32768), is_error: event === 'PostToolUse' && !!payload.error }); this.tools.delete(step); }
        }
      }
      if (event === 'Stop') this.humanQueryAdmission = undefined;
      if (event === 'PreInvocation' && !this.blocked && !decision.terminationBehavior) this.humanQueryAdmission?.open?.();
      this.reportCommandState();
      return idleDecision?.terminationBehavior && !this.blocked ? idleDecision : decision;
    }, limit => {
      if (!this.relayFault) {
        this.relayInterruptedMain = !!this.chat && !!this.options.hostScheduleChat && !this.options.worker && !this.blocked;
        if (this.options.hostScheduleChat && !this.options.worker) this.options.onMainRelayFault?.();
      }
      this.relayFault = true;
      this.chat?.fence(limit ?? 'AGY hook relay failed; chat state is unconfirmed.');
      this.host?.schedules.fence(limit ?? 'AGY hook relay failed; native schedule state is unconfirmed.');
      this.answerQuestion?.(undefined);
    });
    this.restore = await installAgyScheduleHooks(this.options.home, await this.relay.start());
    if (this.closing) throw new Error('AGY startup was retired.');
    if (this.options.recoverStoredRecords) this.restore.run(this.options.recoverStoredRecords);
    if (this.options.consumeManualConfirmation) this.restore.run(this.options.consumeManualConfirmation);
    // Consume a clean checkpoint under the per-HOME kernel gate, before spawning.
    let restoredErrors: ReturnType<typeof restoreAgyToolErrors> | undefined;
    const idleHistory = this.options.commandCheckpoint?.idleDenialHistory;
    const verifiedHistory = this.options.verifiedHistory;
    let checkpointBound = false;
    if (this.options.toolErrorDigest !== undefined || idleHistory !== undefined || verifiedHistory !== undefined && !this.options.recoverPinnedContext) {
      if (!this.options.validatedChatLoad || !this.options.sessionId || this.options.worker || !this.options.hostScheduleChat) {
        throw new Error('AGY tool checkpoint requires the original main conversation.');
      }
      this.relay.bindSession(this.options.sessionId);
      checkpointBound = true;
      let rows = await this.relay.readCheckpointTranscript();
      // Revalidate the recovered prefix in this process. Later evidence is
      // restored relative to the same live control boundary as its retired host.
      if (verifiedHistory !== undefined) {
        this.recoveredHistory = restoreAgyVerifiedHistory(rows, verifiedHistory, this.options.sessionId);
        rows = rows.slice(verifiedHistory.count);
      }
      if (idleHistory !== undefined) {
        this.commands = new AgyCommandTasks(this.options.sessionId, this.options.home, this.options.commandCheckpoint);
        rows = this.commands.restoreHistory(rows);
      }
      if (this.options.toolErrorDigest !== undefined) restoredErrors = restoreAgyToolErrors(rows, this.options.toolErrorDigest);
    }
    if (this.options.recoverPinnedContext) {
      if (!this.options.sessionId || this.options.worker || !this.options.hostScheduleChat || !this.options.beforeSessionLoad) {
        throw new Error('AGY timer recovery requires the original main session.');
      }
      const rows = await this.relay.readCheckpointTranscript(this.options.sessionId);
      if (!rows.length) throw new Error('AGY timer recovery has no saved conversation history.');
      if (verifiedHistory) restoreAgyVerifiedHistory(rows, verifiedHistory, this.options.sessionId);
      verifyAgyContextHistory(rows, undefined, this.options.sessionId);
      this.recoveredHistory = workerBoundary(rows);
    }
    let archived: TranscriptRecord[] | undefined;
    if (this.options.sessionId && this.options.workerHistory) {
      // Claiming replaces the saved abort prefix. Validate it under the HOME
      // lease before that write so a failed read cannot discard the boundary.
      setStage('session-load');
      const rows = await this.relay.readCheckpointTranscript(this.options.sessionId, this.options.emptyWorkerSetup);
      if (!this.options.worker || !workerHistoryPrefix(rows, this.options.workerHistory)) {
        throw new Error('The aborted AGY worker history changed before load.');
      }
      this.commands = new AgyCommandTasks(this.options.sessionId, this.options.home);
      const prefix = rows.slice(0, this.options.workerHistory.count);
      if (this.options.recoverWorkerAssignment && rows.length > prefix.length) {
        loadWorkerArchive(prefix, rows, this.options.sessionId, this.commands);
        archived = rows;
      } else archived = prefix;
      if (this.closing) throw new Error('AGY startup was retired.');
    }
    if (this.options.sessionId) {
      this.options.beforeSessionLoad?.();
      if (this.options.prepareWorkerLoad) this.restore.run(this.options.prepareWorkerLoad);
    }
    const args = ['acp', '--stdio', '--process-per-session', '--disable-telemetry'];
    if (this.options.autoApprove) args.push('--dangerously-skip-permissions');
    setStage('process');
    this.client = this.restore.run(() => new AcpClient(this.options.command, args, this.options.cwd, this.callbacks, true,
      // AGY can refresh its catalog inside a cold load or a new worker allocation.
      { env: this.options.env, delegationWorker: true, sessionLoadTimeoutMs: 60_000,
        sessionCreateTimeoutMs: this.options.worker ? 60_000 : undefined, onStderr: () => {} }));
    setStage('initialize');
    const agent = (await this.client.initialize() as { agentInfo?: { version?: unknown } } | undefined)?.agentInfo;
    this.nativeVersion = typeof agent?.version === 'string' ? agent.version : undefined;
    if (this.closing) throw new Error('AGY startup was retired.');
    const setup: AcpSessionSetup = async (session, configure) => {
      if (typeof session?.sessionId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(session.sessionId)) throw new Error('AGY ACP returned no valid session identity.');
      this.allocatedSessionId = session.sessionId;
      setStage('session-save');
      try {
        if (!this.options.sessionId && !this.options.worker) {
          const models = session.configOptions?.filter(o => o.category === 'model' || o.id === 'model');
          const initialModel = models?.length === 1 && models[0].type === 'select' ? models[0].currentValue : undefined;
          await this.options.saveSession(session.sessionId, initialModel);
        } else await this.options.saveSession(session.sessionId);
      }
      catch { throw new Error('AGY ACP session identity could not be persisted. No prompt was sent.'); }
      // Only a successful save of the expected identity can cross this boundary.
      // A malformed reply or failed creation receipt must keep its original fence.
      if (this.options.worker && this.options.closeUnpromptedWorker
        && (!this.options.sessionId || session.sessionId === this.options.sessionId)) {
        this.unpromptedWorker = { id: session.sessionId, history: archived && workerBoundary(archived) };
      }
      if (this.closing) throw new Error('AGY startup was retired.');
      setStage('session-settings');
      // A loaded session can report its last override as the current model.
      this.defaults = { model: this.options.sessionId ? this.options.nativeDefaultModel
        : session.configOptions?.find(o => o.id === 'model')?.currentValue,
        effort: session.configOptions?.find(o => o.id === 'thought_level')?.currentValue };
      this.settings = session;
      this.confirmedModel = await applyAgySessionSettings(session, async (id, value) => {
        if (this.closing) throw new Error('AGY startup was retired.');
        const result = await configure(id, value);
        this.settings = result;
        if (this.closing) throw new Error('AGY startup was retired.');
        return result;
      }, this.options);
      if (this.closing) throw new Error('AGY startup was retired.');
    };
    let session: { sessionId?: string };
    // A lost/malformed allocation reply is not proof that no ACP session exists.
    // Only session/new allocates a fresh identity; session/load must never set allocationStarted.
    if (!this.options.sessionId) {
      this.options.beforeAllocation?.();
      this.allocationStarted = true;
    }
    setStage(this.options.sessionId ? 'session-load' : 'session-create');
    if (this.options.sessionId) {
      if (!this.client.loadSessionWithSetup) throw new Error('AGY ACP session load setup is unavailable.');
      if (this.options.beforeManualLoad) {
        const rows = await this.relay.readCheckpointTranscript(this.options.sessionId);
        this.recoveredHistory = { count: rows.length, lastStep: rows.at(-1)?.step_index ?? -1, digest: agyHistoryDigest(rows) };
        this.restore.run(this.options.beforeManualLoad);
      }
      if (!archived && this.options.recoverWorkerAssignment) {
        archived = await this.relay.readCheckpointTranscript(this.options.sessionId);
        if (!this.options.worker) throw new Error('The aborted AGY worker history changed before load.');
        // A recovered assignment keeps the whole saved transcript as context. Unsettled
        // receipts, denials or a missing terminal stay historical and never become live work.
        this.commands = new AgyCommandTasks(this.options.sessionId, this.options.home);
      }
      if (this.closing) throw new Error('AGY startup was retired.');
      // A worker claim belongs to the load RPC. Failed spawn, initialize or
      // preflight must preserve the previous policy and interrupted history.
      const claimedWorker = this.options.claimWorkerLoad;
      if (claimedWorker) {
        if (!this.options.worker || !this.options.verifyWorkerLoad) throw new Error('AGY worker load verification is unavailable.');
        this.restore.run(claimedWorker);
        this.workerLoadRejected = true;
      }
      if (this.options.verifyWorkerLoad) this.restore.run(this.options.verifyWorkerLoad);
      session = await this.client.loadSessionWithSetup(this.options.sessionId, this.options.cwd, this.options.mcpServers,
        claimedWorker ? (loaded, configure) => {
          this.workerLoadRejected = false;
          return setup(loaded, configure);
        } : setup);
      this.workerLoadRejected = false;
      if (session.sessionId !== this.options.sessionId) {
        this.unpromptedWorker = undefined;
        throw new Error('AGY loaded a different session; no prompt was sent.');
      }
      if (archived && this.commands) {
        if (this.options.recoverWorkerAssignment) {
          const loaded = await this.relay.readCheckpointTranscript(this.options.sessionId, this.options.emptyWorkerSetup);
          // A temporary read error may retry against the old prefix. A proven
          // history mismatch must not be reclassified as a setup failure.
          const setupWorker = this.unpromptedWorker;
          this.unpromptedWorker = undefined;
          const archive = loadWorkerArchive(archived, loaded, this.options.sessionId, this.commands);
          this.retiredWorkerCommands = archive.retired;
          this.lastArchivedToolStep = archive.lastToolStep;
          this.workerHistory = workerBoundary(loaded);
          if (setupWorker) this.unpromptedWorker = { id: setupWorker.id, history: this.workerHistory };
          this.workerLoadRows = loaded;
        } else {
          this.workerHistory = this.options.workerHistory;
          for (const row of archived) {
            if (row.status === 'RUNNING' && receiptText(row)?.startsWith('Tool is running as a background task with task id: '
              + this.options.sessionId + '/task-' + row.step_index + '\n')) this.retiredWorkerCommands.add(row.step_index);
            const finished = this.commands.retiredCommandExit(row, this.retiredWorkerCommands);
            if (finished !== undefined) this.retiredWorkerCommands.delete(finished);
          }
        }
      }
    } else {
      if (!this.client.newSessionWithSetup) throw new Error('AGY ACP initial session setup is unavailable.');
      session = await this.client.newSessionWithSetup(this.options.cwd, this.options.mcpServers, setup);
    }
    if (this.closing) throw new Error('AGY startup was retired.');
    if (session.sessionId !== this.allocatedSessionId) this.unpromptedWorker = undefined;
    if (!session.sessionId) throw new Error('AGY ACP returned no session identity.');
    if (this.allocatedSessionId !== session.sessionId) throw new Error('AGY ACP initial session setup was not confirmed.');
    setStage('host-admission');
    if (this.relayFault) throw new Error('AGY hook relay failed before session admission.');
    if (this.options.worker || this.options.sessionId || this.options.hostScheduleChat) {
      this.chat = new AgyChatHost(this.client, session.sessionId, this.options.cwd, this.options.threadId, [], restoredErrors, this.nativeVersion, !this.options.worker);
      this.unpromptedWorker = undefined;
      if (this.options.hostScheduleChat || this.options.worker) {
        this.commands ??= new AgyCommandTasks(session.sessionId, this.options.home, this.options.commandCheckpoint);
      }
      if (!checkpointBound) this.relay.bindSession(session.sessionId);
    } else {
    this.host = new AgyScheduleHost(this.client, session.sessionId, {
      threadId: this.options.threadId, cwd: this.options.cwd,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      hostId: this.hostId, isCurrent: () => !this.closing,
      beforeMutation: async () => {
        this.options.retainScheduleOwner(session.sessionId!, this.hostId, false);
        this.retained = true;
      },
    });
    this.host.bind(this.relay);
    }
    void this.client.waitForExit!().then(() => {
      this.processExited = true;
      this.nativeRequests.clear();
      this.controlUnsettled = false;
      this.chat?.onProcessExit();
      this.answerQuestion?.(undefined);
      if (!this.closing) {
        this.mainProcessExited = !!this.chat && !this.options.worker
          && !this.relayFault && !this.retained && !this.pendingMutation;
        this.host?.schedules.processClosed(false);
        this.chat?.fence('AGY process closed unexpectedly.');
      }
    });
  }

  async compact(inactivityTimeout: number, assertCurrent: () => void): Promise<ExecuteResult> {
    if (!this.ordinaryIdle || !this.chat || !this.relay || this.options.worker || this.manualTurnPending
      || this.commands?.pending || this.cleanupMutationPending || !this.prompted || !this.latestRecords.length) {
      return { success: false, error: 'AGY needs an idle live conversation with confirmed history and no pending commands to compact.' };
    }
    if (!supportsAgyCompaction(this.nativeVersion) || this.compactSessionId !== this.chat.sessionId) {
      return { success: false, error: 'Native /compact requires AGY 1.5.31 or later and an ACP session advertising compact. The session was not reset.' };
    }
    try { assertCurrent(); }
    catch { return { success: false, error: 'The original AGY session could not be verified. No compaction was requested.' }; }
    const relay = this.relay;
    const receipt = this.compaction = new AgyCompaction(this.latestRecords.slice());
    this.active = {};
    let confirmed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (inactivityTimeout > 0) timer = setTimeout(() => this.cancelForeground(), inactivityTimeout);
      const completed = await this.chat.compact(receipt, assertCurrent, async () => {
        if (timer) clearTimeout(timer);
        const terminal = this.latestRecords;
        return await relay.confirmsTerminal(terminal) && terminal === this.latestRecords;
      });
      if (completed && receipt.confirmed
        && !this.blocked && !this.relayFault && !this.closing && !this.processExited && !this.commands?.pending) {
        assertCurrent();
        confirmed = true;
        return { success: true, output: 'AGY compacted the context in the current conversation.' };
      }
    } catch {
      // Native diagnostics can contain private history or provider details.
    } finally {
      if (timer) clearTimeout(timer);
      this.compaction = undefined;
      this.active = undefined;
      this.commands?.endForeground();
      if (!confirmed) {
        this.hostScheduleUnsafe = true;
        this.chat.restrictAutomation('AGY native compaction was not confirmed.');
      }
    }
    return { success: false, error: this.hasOutstandingRequest
      ? 'AGY compaction is still unconfirmed. Wait for the native reply or use /abort. The session was not reset.'
      : this.chat.cancellationRequested ? 'AGY compaction was cancelled. The session was not reset.'
        : 'AGY did not confirm native compaction. The session was not reset.' };
  }

  async execute(prompt: string, options: ExecuteOptions, confirmHuman?: () => void,
    questionAuth?: RecoveryQuestionAuthority): Promise<ExecuteResult> {
    const images = (options.attachments ?? []).filter(item => item.type === 'image').map(normalizeIncomingImage);
    await this.start();
    if (this.workerAbort) throw new Error('The aborted AGY worker requires confirmed retirement.');
    if (this.busy) throw new Error('AGY foreground turn or native request is already active.');
    if (confirmHuman && (options.hostScheduleSessionId !== undefined || !this.needsHumanContinuation)) {
      throw new Error('The AGY foreground is no longer eligible for human continuation.');
    }
    const ordinaryMain = !this.options.worker && options.hostScheduleSessionId === undefined
      && (!this.options.managedCoordinator || options.agyHumanMessage || this.manualTurnPending || !!confirmHuman);
    if (this.blocked) throw new Error(this.blocked);
    this.active = options; this.permissionDeclined = false; this.streamed = ''; this.tools.clear(); this.tracker.setCallback(options.onActivity); this.tracker.reset();
    this.hostScheduleSettled = false;
    this.lastTurnSettled = false;
    this.questionAuth = questionAuth;
    if (options.hostScheduleSessionId !== undefined && options.onUnattendedInputRequired) {
      let reported = false;
      this.unattendedInput = () => {
        if (reported) return;
        reported = true;
        options.onUnattendedInputRequired?.();
      };
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let inactive: ReturnType<typeof setTimeout> | undefined;
    this.activity = () => {
      if (inactive) clearTimeout(inactive);
      if (options.inactivityTimeout && options.inactivityTimeout > 0) inactive = setTimeout(() => this.cancelForeground(), options.inactivityTimeout);
    };
    this.activity();
    try {
      if (options.timeout && options.timeout > 0) timer = setTimeout(() => this.cancelForeground(), options.timeout);
      this.options.beforePrompt?.();
      const text = options.resolvePrompt?.(this.sessionId ?? null) ?? prompt;
      const blocks = [{ type: 'text', text }, ...images];
      if (ordinaryMain && options.agyHumanMessage && this.chat && this.latestRecords.length && !this.manualTurnPending && !confirmHuman && !questionAuth
        && !options.beforeHostScheduleDispatch && !options.onUnattendedInputRequired && !this.commands?.pending
        && !this.observationRestricted && !this.retained && !images.length) {
        this.inputRejection = new AgyInputRejection(this.latestRecords.slice(), text);
      }
      if (confirmHuman) this.restore!.run(confirmHuman);
      this.prompted = true;
      const dispatch = (input: AcpContentBlock[]) => {
        const onAdmitted = options.onAgyHumanPromptAdmitted;
        if (onAdmitted && (this.manualTurnPending || confirmHuman) && !this.options.worker && options.hostScheduleSessionId === undefined) {
          // Arm only at dispatch. The authenticated PreInvocation opens this turn's
          // read scope once, and Stop or cancellation invalidates its identity.
          const grant: NonNullable<typeof this.humanQueryAdmission> = {};
          grant.open = () => {
            grant.open = undefined;
            onAdmitted(() => this.humanQueryAdmission === grant && this.active === options && !this.blocked
              && !this.closing && !this.closed && !this.relayFault && !this.permissionDeclined);
          };
          this.humanQueryAdmission = grant;
        }
        const version = /^v?(\d+)\.(\d+)\.\d+(?:\+[\w.-]+)?$/.exec(this.nativeVersion ?? '');
        const steerable = ordinaryMain && !!options.agyHumanMessage && !!this.chat && !this.manualTurnPending
          && !confirmHuman && !questionAuth && !options.beforeHostScheduleDispatch && !options.onUnattendedInputRequired
          && !/^\s*\/(?:goal|compact)(?:\s|$)/i.test(prompt)
          && !!version && (+version[1] > 1 || +version[1] === 1 && +version[2] >= 5);
        return this.promptWithQuestions(input, steerable);
      };
      this.ordinaryMain = ordinaryMain;
      const work = this.chat ? this.chat.prompt(blocks, dispatch, this.inputRejection) : this.host!.prompt(blocks, dispatch);
      const result = await work;
      if (this.options.worker && this.commands?.observedBackgroundCommand) {
        // The current turn can consume its own command exit. Its history still
        // contains the native RUNNING row and cannot authorize another worker.
        this.chat!.restrictAutomation('AGY worker observed a background command.');
        if (result.success && result.stopReason !== 'end_turn') throw new Error('AGY worker command turn did not complete.');
      }
      if (result.stopReason === 'cancelled' && !this.retained && !this.relayFault && !this.continuityUnsafe && !this.chat
        && this.host?.schedules.status.blocked?.startsWith('AGY foreground cancelled:')) {
        this.chat = new AgyChatHost(this.client!, this.sessionId!, this.options.cwd, this.options.threadId, this.latestRecords, [], this.nativeVersion, !this.options.worker);
        this.host = undefined;
      }
      const settled = ('settled' in result && typeof result.settled === 'boolean' ? result.settled : result.success) && result.stopReason === 'end_turn';
      this.lastTurnSettled = settled;
      this.options.settledPrompt?.(this.reusable && result.stopReason !== 'cancelled'
        && (!this.options.worker || settled));
      const nativeError = !this.options.worker && 'nativeFailureError' in result && typeof result.nativeFailureError === 'string' ? result.nativeFailureError : undefined;
      const nativeFailureError = result.stopReason === 'end_turn' && options.hostScheduleSessionId !== undefined && options.hostScheduleSessionId === this.sessionId
        && !this.options.worker && this.hostScheduleSafe && !this.permissionDeclined && !this.commands?.pending
        && 'nativeFailureError' in result && typeof result.nativeFailureError === 'string' ? result.nativeFailureError : undefined;
      const completed = settled;
      if (this.manualTurnPending) {
        if (!completed && !this.chat?.humanContinuation) return { success: false, error: nativeError || result.output || 'AGY recovery turn did not complete.', output: result.output };
        this.manualTurnPending = false;
        // An already delivered foreign message belongs to the confirmed turn. Keep
        // timers fenced and distinguish that exact history from a new arrival.
        if (this.idleStop) {
          for (const row of this.latestRecords) {
            if (foreignMessage(row) && !nativeWake(row)) this.acceptedMessages.set(row.step_index, structuredClone(row));
          }
        }
        // Only settled terminal history can re-enable bound host timers after manual admission.
        if (!this.idleStop || !this.verifiedRecovery()) this.hostScheduleUnsafe = true;
      }
      // A paired idle Stop(ERROR) and ACP end_turn settle this slot even though its task failed.
      const pairedFailure = result.stopReason === 'end_turn' && 'nativeFailureError' in result && !!result.nativeFailureError && !this.options.worker && !this.permissionDeclined && !this.commands?.pending;
      this.hostScheduleSettled = (completed || pairedFailure) && this.foregroundReusable;
      // Confirmed foreground command management keeps ordinary chat live. continuityUnsafe already
      // disqualifies this host from scheduling, reconnect and durable checkpoints.
      if (!this.hostScheduleSettled && !(completed && this.chat?.liveManagement && this.chat.reusable)) this.hostScheduleUnsafe = true;
      const promptState = this.foregroundPrompt;
      if (promptState?.addition) {
        const deferred = promptState.deferred ?? '';
        promptState.deferred = undefined;
        const replies = result.success && 'additionReplies' in result && !promptState.repairDisabled
          && !this.controlRecords.some(row => foreignMessage(row) || creationReceipt(row, this.chat!.sessionId, row.step_index))
          ? result.additionReplies : undefined;
        const suffix = Array.isArray(replies) ? additionSuffix(replies, this.streamed, deferred) : deferred;
        if (suffix) this.emitText(suffix);
      }
      // Current native Stop gives the final text without replaying buffered ACP
      // output. With timers, this is a batch projection, not token streaming.
      if (result.output && (this.retained || !this.streamed)) {
        options.onStream?.(result.output); options.onDisplayText?.(result.output);
      }
      const fallbackOutput = this.retained ? undefined : this.streamed || undefined;
      const output = this.foregroundPrompt?.addition && this.streamed ? this.streamed : result.output || fallbackOutput;
      const overflow = nativeError && isAgyContextOverflow(nativeError);
      const retryable = overflow && result.stopReason === 'end_turn' && this.inputRejection?.confirmed(nativeError)
        && !this.foregroundPrompt?.addition && !this.permissionDeclined && !this.chat?.liveManagement && !this.commands?.pending
        && !this.observationRestricted && !this.hasOutstandingRequest;
      return { success: result.success, output, sessionAbbr: this.sessionId?.slice(0, 8),
        ...(overflow && { agyContextOverflow: retryable ? 'retryable' as const : 'manual' as const }),
        ...(nativeFailureError && { confirmedHostScheduleFailure: true as const }),
        ...(!result.success && { error: nativeError || result.output || 'AGY native turn failed.' }) };
    } catch (error) {
      this.hostScheduleUnsafe = true;
      this.disableAdditionRepair();
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
      if (inactive) clearTimeout(inactive);
      this.permissions.cancel(); this.answerQuestion?.(undefined); this.question = undefined; this.questionAuth = undefined; this.unattendedInput = undefined;
      this.tracker.reset(); this.tracker.setCallback(undefined); this.activity = undefined; this.active = undefined; this.tools.clear();
      this.humanQueryAdmission = undefined;
      this.foregroundPrompt = undefined;
      this.inputRejection = undefined;
      this.ordinaryMain = false;
      this.commands?.endForeground();
    }
  }
  /** The retired prefix supplies context. The hook-observed suffix must settle
   * before a later timer can use this live host. */
  private verifiedRecovery(): boolean {
    const history = this.recoveredHistory, rows = this.latestRecords;
    if (!history || rows.length <= history.count) return false;
    const prefix = rows.slice(0, history.count), suffix = rows.slice(history.count);
    if (agyHistoryDigest(prefix) !== history.digest) return false;
    try {
      verifyAgyContextHistory(prefix, undefined, this.sessionId);
      verifyAgyTerminalHistory(suffix, history.lastStep + 1, true, this.commands);
    } catch { return false; }
    return true;
  }
  private emitText(text: string): void {
    this.streamed += text;
    this.active?.onStream?.(text);
    this.active?.onDisplayText?.(text);
    this.tracker.emitPublicText(text);
  }

  private disableAdditionRepair(): void {
    const prompt = this.foregroundPrompt;
    if (!prompt?.addition) return;
    prompt.repairDisabled = true;
    const pending = prompt.deferred;
    prompt.deferred = undefined;
    if (pending) this.emitText(pending);
  }

  getSteerTarget(): string | undefined {
    if (!this.ordinaryMain || !this.active || !this.chat?.canAddForegroundInput || !this.client?.promptWithWriteReceipt
      || this.nativeRequests.size !== 1 || this.closing || this.closed || this.processExited || this.blocked || this.relayFault
      || this.retained || this.host || this.scheduleOperations || this.settingsBusy || this.permissionDeclined
      || this.isWaitingInput() || this.question?.args || this.question?.pendingCall
      || this.controlRecords.some(row => nativeWake(row) || creationReceipt(row, this.chat!.sessionId, row.step_index))) return;
    return this.foregroundPrompt?.token;
  }

  async steerTurn(target: string, text: string): Promise<'submitted' | 'unavailable' | 'unknown'> {
    const prompt = this.foregroundPrompt;
    if (!prompt || !target || typeof text !== 'string' || !text.trim() || this.getSteerTarget() !== target) return 'unavailable';
    if (!this.chat?.beginForegroundAddition()) return 'unavailable';
    // Consume this operation's handle before dispatch. Never replay a lost reply.
    prompt.token = undefined;
    const client = this.client!;
    let written!: () => void;
    const receipt = new Promise<'submitted'>(resolve => { written = () => resolve('submitted'); });
    try {
      const addition = client.promptWithWriteReceipt!(this.chat!.sessionId, [{ type: 'text', text }], written);
      // Attach rejection handling immediately, even when the original request is still running.
      prompt.addition = Promise.allSettled([addition]).then(([result]) => {
        if (result.status === 'rejected' && !(result.reason instanceof AcpResponseError)) this.chat?.boundTransportFailure();
        return result;
      });
    } catch (reason) {
      prompt.addition = Promise.resolve({ status: 'rejected', reason });
      this.chat!.boundTransportFailure();
      return 'unknown';
    }
    this.activity?.();
    return Promise.race([receipt, prompt.addition.then(() => 'unknown' as const)]);
  }

  private async promptWithQuestions(blocks: AcpContentBlock[], steerable: boolean): Promise<PromptTerminal> {
    for (;;) {
      const question: NonNullable<AgyAcpRuntime['question']> = this.question = {};
      this.workerInFlight = !!this.options.worker;
      let terminal;
      try {
        const sessionId = this.sessionId!;
        if (this.active?.hostScheduleSessionId !== undefined) this.active.beforeHostScheduleDispatch?.();
        if (steerable) {
          steerable = false;
          const prompt: ForegroundPrompt = { token: randomUUID() };
          this.foregroundPrompt = prompt;
          // AGY may answer the first request immediately on receipt of the addition.
          // Keep the original question handler, hook observer and callbacks alive for both.
          const [first] = await Promise.allSettled([this.client!.prompt(sessionId, blocks)]);
          prompt.token = undefined;
          if (prompt.addition && first.status === 'rejected' && !(first.reason instanceof AcpResponseError)) {
            this.chat!.boundTransportFailure();
          }
          const second = await prompt.addition;
          if (second?.status === 'rejected' && !(second.reason instanceof AcpResponseError)) {
            throw new Error('AGY additional prompt delivery is unconfirmed.');
          }
          if (first.status === 'rejected') throw first.reason;
          if (second?.status === 'rejected') throw new AcpResponseError(second.reason.code, 'AGY rejected the additional prompt.');
          terminal = first.value.stopReason === 'end_turn' && second ? second.value : first.value;
        } else terminal = await this.client!.prompt(sessionId, blocks);
        if (this.workerAbort) this.workerAbort.confirmed = terminal.stopReason === 'cancelled';
      } finally { this.workerInFlight = false; }
      if (terminal.stopReason !== 'end_turn' || !question.pendingCall || !question.args || this.blocked || this.closing
        || !this.active || this.chat?.cancellationRequested
        || !(this.chat ?? this.host!.schedules).suspendForeground()) return terminal;
      if (this.questionAuth && !this.questionAuth.routeCurrent()) {
        this.continuityUnsafe = true;
        this.chat?.fence('AGY recovery question route changed before input.');
        return { stopReason: 'cancelled' };
      }
      // ACP settles its request while the hook invocation remains open.
      // The next native prompt on this session resumes that invocation.
      this.activity?.();
      let source: AgyHumanConfirmation | undefined;
      const answer = await new Promise<string | undefined>(resolve => {
        this.answerQuestion = (value, confirmation) => {
          this.answerQuestion = undefined;
          source = confirmation;
          resolve(value);
        };
        const questions = this.retained && Array.isArray(question.args?.questions) ? question.args.questions : [];
        const text = questions.flatMap(item => typeof item?.question === 'string' && Array.isArray(item.options)
          ? [item.question, ...item.options.filter((option: unknown) => typeof option === 'string')
            .map((option: string, index: number) => `- [${index + 1}] ${option}`)] : []).join('\n');
        const message = `\n${text ? text + '\n' : ''}Reply in this thread to continue.\n`;
        this.active?.onStream?.(message);
        if (text) this.active?.onDisplayText?.(text);
      });
      if (this.questionAuth && !this.questionAuth.routeCurrent()) {
        this.continuityUnsafe = true;
        this.chat?.fence('AGY recovery question route changed while waiting for input.');
        return { stopReason: 'cancelled' };
      }
      if (answer === undefined || this.closing || this.blocked) return { stopReason: 'cancelled' };
      if (this.questionAuth) {
        const auth = this.questionAuth;
        const confirmation = source;
        if (!confirmation) throw new Error('Missing AGY recovery answer confirmation.');
        this.restore!.run(() => auth.check(confirmation));
      }
      this.activity?.();
      blocks = [{ type: 'text', text: answer }];
    }
  }
  async abort(reason?: 'cancelled' | 'timed_out'): Promise<boolean> {
    if (this.loadingSession && this.starting && !this.closing) {
      await this.close();
      return true;
    }
    // Only an explicit executor abort can arm worker continuity. Local deadlines
    // use cancelForeground directly. A prompt must already have reached native hooks.
    const prefix = reason !== 'timed_out' && !this.workerAbort && this.options.worker && this.workerInFlight && this.chat?.hasForegroundToolCoverage(this.latestRecords)
      && !this.closing && !this.blocked && !this.workerFault && !this.relayFault && !this.permissionDeclined
      && !this.isWaitingInput() && this.commands
      ? workerAbortBoundary(this.latestRecords, this.commands, this.workerHistory, this.acceptedMessages) : undefined;
    if (prefix) this.workerAbort = { prefix, confirmed: false };
    this.permissions.cancel();
    try {
      const sent = this.cancelForeground();
      if (!sent && prefix) this.workerAbort = undefined;
      return sent;
    } catch (error) {
      if (prefix) this.workerAbort = undefined;
      throw error;
    }
  }
  private cancelForeground(): boolean {
    this.compaction?.invalidate();
    this.humanQueryAdmission = undefined;
    if (this.foregroundPrompt) this.foregroundPrompt.token = undefined;
    if (this.answerQuestion) {
      this.continuityUnsafe = true;
      if (this.ordinaryMain) this.chat?.restrictAutomation('AGY question was cancelled.');
      else this.chat?.fence('AGY question cancellation could not be confirmed.');
      this.answerQuestion(undefined);
    }
    return (this.chat ?? this.host)?.cancelForeground() ?? false;
  }
  async withOperation<T>(id: string, current: () => boolean, run: () => Promise<T>, inTurn: boolean): Promise<T> {
    if (this.foregroundPrompt?.addition) throw new Error('AGY is completing a foreground addition.');
    if (this.answerQuestion) throw new Error('AGY is waiting for the answer to a question.');
    if (this.settingsBusy) throw new Error('AGY settings are changing; native scheduling is unavailable.');
    this.scheduleOperations++;
    try {
      await this.start();
      if (!this.host) throw new Error('Native scheduling is unavailable for loaded sessions and managed workers.');
      return await this.host.schedules.withOperation(id, current, run, inTurn);
    } finally { this.scheduleOperations--; }
  }
  action(id: string) { return this.host?.schedules.action(id); }
  isWaitingInput(): boolean { return this.permissions.waiting || !!this.answerQuestion; }
  get requiresAuthenticatedInput(): boolean { return this.isWaitingInput() && (!!this.questionAuth || this.manualTurnPending); }
  cancelRecoveredInput(): void {
    if (this.requiresAuthenticatedInput) { this.permissions.cancel(); this.cancelForeground(); }
  }
  sendInput(input: string, confirmation?: AgyHumanConfirmation): boolean {
    if (!this.isWaitingInput() || !input.trim()) return false;
    if (this.questionAuth || this.manualTurnPending) {
      if (!this.questionAuth || !confirmation) return false;
      if (!this.questionAuth.routeCurrent()) {
        this.cancelForeground();
        return false;
      }
      try {
        this.restore!.run(() => this.questionAuth!.consume(confirmation));
      } catch {
        return false;
      }
    }
    if (!this.answerQuestion) return this.permissions.input(input);
    this.answerQuestion(input, confirmation);
    return true;
  }
  respondToApproval(id: string, action: ApprovalAction): boolean { return this.permissions.respond(id, action); }
  async waitForManagedProcessGroupExit(): Promise<void> {
    if (this.client && !this.client.waitForManagedProcessGroupExit) throw new Error('AGY process group cannot be confirmed.');
    await this.client?.waitForManagedProcessGroupExit?.();
  }
  /** Preserve history/jobs while denying new native automation after partial settings. */
  fenceSettings(): void {
    this.hostScheduleUnsafe = true;
    this.chat?.fence('Native settings are unconfirmed.');
  }

  async changeSettings(requested: { model?: string; effort?: string; mode?: string; resetModel?: boolean; resetEffort?: boolean }): Promise<void> {
    if (this.busy || !(this.ordinaryIdle || this.reusable)) throw new Error('AGY settings require idle chat without retained native schedules or uncertain work.');
    this.settingsBusy = true;
    try {
      await this.start();
      const selection = { mode: requested.mode, model: requested.resetModel ? this.defaults?.model : requested.model,
        effort: requested.resetEffort ? this.defaults?.effort : requested.effort };
      if (requested.resetModel && !selection.model) throw new AgyModelDefaultUnavailable();
      if (requested.resetEffort && !selection.effort) throw new Error('AGY native setting default is unavailable.');
      // A confirmed control preserves existing CLI timer eligibility on this
      // session. It never grants native scheduling or clears an earlier restriction.
      if (!this.chat) this.chat = new AgyChatHost(this.client!, this.sessionId!, this.options.cwd, this.options.threadId, this.latestRecords, [], this.nativeVersion, !this.options.worker);
      this.host = undefined;
      this.confirmedModel = await applyAgySessionSettings(this.settings!, async (id, value) => {
        this.controlUnsettled = true;
        try {
          const result = await this.client!.setConfigOption(this.sessionId!, id, value);
          this.controlUnsettled = false;
          this.settings = result; return result;
        } catch (error) {
          if (error instanceof AcpResponseError) this.controlUnsettled = false;
          throw error;
        }
      }, selection);
    } catch (error) {
      this.confirmedModel = undefined;
      this.chat?.restrictAutomation('AGY setting outcome is unconfirmed.');
      throw error;
    }
    finally { this.settingsBusy = false; }
  }
  /** Join the exact tracked group before restoring hooks. Retirement does not
   * authorize loading this conversation: old SYSTEM reminders may survive. */
  close(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.active || this.settingsBusy || this.scheduleOperations) this.hostScheduleUnsafe = true;
    if (!this.closing && this.workerAbort && this.workerInFlight) this.workerAbort.confirmed = true;
    this.closing = true; this.permissions.cancel(); this.answerQuestion?.(undefined);
    return this.closePromise ??= (async () => {
      // Interrupt only an unanswered load. A new allocation or live settings RPC
      // still needs its original settlement and process-group retirement checks.
      if (this.loadingSession && this.starting) this.client?.destroy();
      await this.starting?.catch(() => {});
      await this.finishClose();
    })().catch(error => { this.closePromise = undefined; throw error; });
  }
  private async finishClose(): Promise<void> {
    this.closing = true;
    if (this.host) await this.host.close();
    else if (!this.mainProcessExited) { this.client?.destroy(); await this.client?.waitForExit?.(); }
    if (this.client && !this.client.waitForManagedProcessGroupExit) throw new Error('AGY exact process-group retirement cannot be confirmed.');
    await this.client?.waitForManagedProcessGroupExit?.();
    if (this.host) {
      if (this.retained) this.options.retainScheduleOwner(this.host.sessionId, this.hostId, true);
      this.host.schedules.processClosed(true);
    }
    let cleanHistory: string | undefined;
    let unpromptedHistory: string | undefined;
    if (!this.manualTurnPending && this.options.hostScheduleChat && !this.hostScheduleUnsafe && !this.relayFault && this.checkpointEligible && this.sessionId && this.relay) {
      try {
        if (this.hostScheduleSettled) {
          const history = agyHostScheduleHistory(this.options.home, this.sessionId);
          if (await this.relay.confirmsTerminal(this.latestRecords)) cleanHistory = history;
        } else if (!this.prompted && !this.latestRecords.length) {
          unpromptedHistory = agyHostScheduleHistory(this.options.home, this.sessionId, true);
        }
      } catch { /* Missing history withholds checkpoint admission after an otherwise confirmed exit. */ }
    }
    let workerPrefix: AgyVerifiedHistory | undefined;
    if (this.workerAbort?.confirmed && !this.workerFault && !this.permissionDeclined && !this.relayFault && this.relay && this.commands) {
      try {
        const rows = await this.relay.readCheckpointTranscript();
        workerPrefix = retiredWorkerHistory(rows, this.workerAbort.prefix, this.commands);
      } catch { /* Absent or ambiguous history cannot establish worker continuity. */ }
    }
    if (!this.workerAbort && this.workerHistory && this.reusable && await this.relay?.confirmsTerminal(this.latestRecords)) {
      workerPrefix = workerBoundary(this.latestRecords);
    }
    if (this.unpromptedWorker && !this.options.sessionId && this.relay) {
      // A fresh worker may fail settings before its first transcript exists.
      // Only passive startup rows can precede the very first prompt.
      const startup = this.unpromptedWorker;
      try {
        const rows = await this.relay.readCheckpointTranscript(startup.id, true);
        startup.history = rows.every(row => row.source === 'SYSTEM' && row.type === 'SYSTEM_MESSAGE'
          && row.status === 'DONE' && !row.tool_calls?.length && !nativeWake(row) && !foreignMessage(row))
          ? workerBoundary(rows) : undefined;
      } catch { startup.history = undefined; }
    }
    await this.relay?.close();
    try {
      if (this.options.worker && this.chat && this.restore) {
        if (!this.reusable || this.workerFault) this.options.settledPrompt?.(false);
        this.restore.run(() => this.options.workerClosed?.(this.relayFault || this.workerFault ? undefined : workerPrefix,
          !!this.workerAbort && !!workerPrefix));
      } else if (this.unpromptedWorker?.history && !this.prompted && this.restore && this.client) {
        const { id, history } = this.unpromptedWorker;
        this.restore.run(() => this.options.closeUnpromptedWorker?.(id, history));
      } else if (this.workerLoadRejected && this.restore && this.client) {
        // The group has exited, but no chat or prompt was admitted. Close only
        // the original load claim under its lease, without settling the task.
        this.restore.run(() => {
          this.options.verifyWorkerLoad!(true);
          this.options.workerClosed?.();
        });
      }
    } finally { await this.restore?.(); this.restore = undefined; }
    if (!this.options.worker && !this.reusable) this.options.settledPrompt?.(false);
    if (this.host || this.chat) {
      const safe = !this.hostScheduleUnsafe && !this.relayFault && this.checkpointEligible;
      const errors = safe && cleanHistory ? this.chat?.checkpointToolErrors() : undefined;
      // Command and tool evidence after a verified prefix is bound to the live control rows only.
      const verified = safe && cleanHistory ? this.recoveredHistory : undefined;
      this.options.ownedSessionClosed(this.sessionId!, safe ? cleanHistory : undefined, safe ? unpromptedHistory : undefined,
        safe && cleanHistory ? this.commands?.snapshot(this.latestRecords.slice(verified?.count ?? 0)) : undefined,
        ...(errors || verified ? [errors] : []), ...(verified ? [{ ...verified }] : []));
    }
    this.closed = true;

  }
}
