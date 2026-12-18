import type { NativeCleanupSession } from '../scheduling/ReviewedNativeCleanup';
import { ClaudeScheduleOwnership } from '../scheduling/claude/ClaudeScheduleOwnership';
import { ClaudeSessionSchedules, SCHEDULE_HOOKS, type ScheduledInterruptTarget } from '../scheduling/claude/ClaudeSessionSchedules';
import { TurnLedger } from './claude/TurnLedger';
import { NativeScheduleNotAdmittedError } from '../scheduling/types';
import type { NativeScheduleCleanup } from '../scheduling/types';
import { managedTools } from '../managed/tools';
import { spawnManaged } from './ManagedSpawn';
import { ownedSpawn as spawn } from '../delegation/OwnershipRuntime';
import { captureHistoryTarget, claudeProjectName, validClaudeProjectOverride, type OwnedHistoryTarget } from '../delegation/NativeHistoryFiles';
import type { NativeSessionDeletionTarget } from '../delegation/NativeSessionDeletion';
import { ChildProcess } from 'child_process';
import { ManagedProcessGroups } from './ManagedProcessGroups';
import { DirectoryGuard } from '../security/DirectoryGuard';
import { claudeCodeHooks } from '../hooks/ClaudeCodeHooks';
import { StructuredContent, ContentBlockUnion, ToolUseInfo, ToolResultInfo, Attachment, ApprovalRequestInfo, ApprovalAction, ApprovalStatus, ActivityProgressInfo } from '../types';
import { ActivityTracker } from './Activity';
import { ClaudeSandbox } from './claude/ClaudeSandbox';
import { evaluateFileWrite } from './claude/ClaudeFilePolicy';
import { createApprovalEndpoint } from './claude/ApprovalEndpoint';
import type { ClaudeSandboxConfig } from '../types/config';
import { configuredExecutionMetadata } from './ExecutionMetadata';
import type { IExecutor, ExecutorModelInfo, ExecutorEffortInfo } from './IExecutor';
import {
  ClaudeControlModelEntry,
  parseClaudeModelsCatalog,
  resolveClaudeEfforts,
} from './claude/ClaudeSettings';
import fs from 'fs';
import path from 'path';
import os from 'os';
import net from 'net';
import { createHash, randomUUID } from 'crypto';
import { EventEmitter } from 'events';
import { delegationMcpConfig, sameConnection, type DelegationConnection } from '../delegation/contract';
import { assertWorkingDirectoryExists } from '../utils/WorkingDirectory';
import { ClaudeStderrFilter } from './claude/ClaudeStderrFilter';

/**
 * Claude stream JSON input message
 * Note: stream-json format expects 'type' at top level with nested 'message' object
 * Format: { "type": "user", "message": { "role": "user", "content": "..." } }
 */
interface ClaudeInputMessage {
  uuid?: string;
  /** Message type */
  type: 'user';
  /** Message object with role and content */
  message: {
    /** Role of the message sender */
    role: 'user';
    /** Message content */
    content: string | Array<{
      type: string;
      text?: string;
      source?: {
        type: string;
        media_type: string;
        data: string;
      };
    }>;
  };
  /** Whether this is a slash command (e.g. /compact) to be interpreted by Claude CLI */
  isSlashCommand?: boolean;
}

/**
 * Claude stream JSON output message
 */
/**
 * Content block in assistant message
 */
interface ContentBlock {
  type: 'text' | 'tool_use' | 'tool_result' | 'redacted_thinking';
  text?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  content?: unknown;
  is_error?: boolean;
  redacted_thinking?: string;  // Encrypted thinking content
}

/** Extract only display text from native tool results, never embedded media or metadata. */
function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((block): block is { type: 'text'; text: string } => (
    block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string'
  )).map(block => block.text).join('\n');
}

interface ClaudeControlResponsePayload {
  subtype?: 'success' | 'error';
  request_id?: string;
  response?: Record<string, unknown>;
  error?: string;
  error_code?: string;
  model?: string;
}

interface ScheduledInterrupt {
  child: ChildProcess;
  session: string;
  target: ScheduledInterruptTarget;
  requestId: string;
  receipt?: 'stopped' | 'idle' | 'spared' | 'rejected' | 'invalid';
}

interface ClaudeOutputMessage {
  /** Message type */
  type: 'message' | 'thinking' | 'redacted_thinking' | 'error' | 'usage' | 'system' | 'stream_event' | 'result' | 'assistant' | 'user' | 'control_response' | 'control_request';
  /** Control response payload */
  response?: ClaudeControlResponsePayload;
  /** Message content (string or array of content blocks) */
  content?: string | ContentBlock[];
  /** Nested message object (for assistant type with full message structure) */
  message?: {
    id?: string;
    model?: string;
    role: string;
    content?: ContentBlock[];
    stop_reason?: string | null;
  };
  /** Whether this is a partial chunk */
  partial?: boolean;
  /** Usage information */
  usage?: {
    input_tokens: number;
    output_tokens: number;
  };
  /** Message subtype - varies by type: 'init'/'task_notification' for system, 'success'/'error' for result */
  subtype?: 'init' | 'success' | 'error' | 'task_notification';
  /** Current working directory (for system/init) */
  cwd?: string;
  /** Model identifier reported by the native system/init event. */
  model?: string;
  /** Session ID (for system/init and system/task_notification) */
  session_id?: string;
  claude_code_version?: string;
  /** Background task ID (for system/task_notification, Claude Code 2.x) */
  task_id?: string;
  /** Background task terminal status (for system/task_notification) */
  status?: 'completed' | 'failed' | 'stopped';
  /** Background task result summary (for system/task_notification) */
  summary?: string;
  /** Background task output file path (for system/task_notification) */
  output_file?: string;
  /** Stream event details (for stream_event) */
  event?: {
    type: string;
    message?: { id: string };
    index?: number;
    content_block?: {
      type: string;
      text?: string;
    };
    delta?: {
      type: string;
      text?: string;
    };
  };
  /** Parent tool use ID */
  parent_tool_use_id?: string | null;
  /** Message UUID */
  uuid?: string;
  /** Result content (for result messages) */
  result?: string;
  /** Error flag (for result messages) */
  is_error?: boolean;
  /** Errors array (for result messages with error_during_execution subtype) */
  errors?: string[];
  /** Duration in milliseconds (for result messages) */
  duration_ms?: number;
}

/**
 * Persistent Claude Executor options
 */
export interface PersistentClaudeOptions {
  hostScheduleSessionId?: string;
  onUnattendedInputRequired?: () => void;
  /** Executor-internal queued management turn; never accepted from model tool input. */
  nativeScheduleManagement?: boolean;
  nativeScheduleCurrent?: () => boolean;
  /** Resolve delegated task text against the conversation selected for dispatch. */
  resolvePrompt?: (sessionId: string | null) => string;
  /** Stream output callback (for backward compatibility) */
  onStream?: (chunk: string) => void;
  /** Assistant response text only; excludes thinking and process notices. */
  onDisplayText?: (chunk: string) => void;
  /** Bounded public activity snapshot; excludes raw thinking and tool output. */
  onActivity?: (activity: ActivityProgressInfo) => void;
  /** Structured content callback (for rich formatting) */
  onStructuredContent?: (content: StructuredContent) => void;
  /** Tool use callback (for rich formatting) */
  onToolUse?: (toolUse: ToolUseInfo) => void;
  /** Tool result callback (for rich formatting) */
  onToolResult?: (toolResult: ToolResultInfo) => void;
  /** Redacted thinking callback (for safety-filtered reasoning) */
  onRedactedThinking?: () => void;
  /** Plan mode callback (fires when Claude completes plan between EnterPlanMode and ExitPlanMode) */
  onPlanMode?: (planContent: string) => void;
  /** Approval request callback — return true when an interactive card replaces the text prompt. */
  onApprovalRequest?: (request: ApprovalRequestInfo) => boolean;
  /** Approval resolved callback (card cleanup). */
  onApprovalResolved?: (requestId: string, status: ApprovalStatus) => void;
  /** Image and other attachments to include with the prompt */
  attachments?: Attachment[];
  /** Execution timeout (milliseconds), default 300000 (5 minutes) */
  timeout?: number;
}

/**
 * Persistent Claude execution result
 */
export interface PersistentClaudeResult {
  /** Whether execution was successful */
  success: boolean;
  /** Complete output content */
  output?: string;
  /** Error message */
  error?: string;
  /** Session ID abbreviation (last 8 chars) */
  sessionAbbr?: string;
}

/**
 * Claude Persistent Executor
 *
 * Maintains a long-running Claude process and communicates via stdin/stdout
 * using stream-json format for real-time bidirectional communication.
 */
export class ClaudePersistentExecutor extends EventEmitter implements IExecutor {
  private directoryGuard: DirectoryGuard;
  private currentWorkingDirectory: string;
  private isDestroyed = false;
  private defaultTimeout = 600000; // 10 minutes default, but will extend on activity
  private sessionId: string | null = null;
  private nativeObserver?: (target: NativeSessionDeletionTarget) => Promise<void>;
  private nativeCaptureFailure?: () => Promise<void>;
  private nativeCaptureUnconfirmed = false;
  private nativeCreation?: OwnedHistoryTarget;
  private nativeObservation: Promise<void> = Promise.resolve();
  private nativeCreationEpoch = 0;
  private sessionFilePath: string;
  /** Thread this executor belongs to (undefined for the legacy default thread) */
  private threadId?: string;
  /** Model to pass via --model on process start. Updated by setModel() for future restarts. */
  private model?: string;
  private effort?: string;
  private reportedModel?: string;
  /** Native session selection, not a claim about the model serving an in-flight response. */
  private acknowledgedModel?: string;
  private modelSelectionForeground?: string;
  private modelChange?: { child: ChildProcess; epoch: number; session: string | null; retryable: boolean };
  hasPendingSettingsChange(): boolean { return !!this.modelChange; }
  canRetrySettingsChange(setting: 'model'): boolean {
    return setting === 'model' && this.modelChange?.retryable === true && !this.isWorkBusy() && !this.sessionSchedules?.hasPendingMutation;
  }

  // Native control catalog cache & control request state
  private cachedModelCatalog: ExecutorModelInfo[] | null = null;
  private cachedRawEntries: ClaudeControlModelEntry[] | null = null;
  private catalogInitPromise?: Promise<ExecutorModelInfo[]>;
  private pendingControlRequests = new Map<string, {
    resolve: (response: unknown) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
    awaitModelVerdict?: boolean;
  }>();

  // Persistent process
  private claudeProcess: ChildProcess | null = null;
  private readonly workerGroups = new ManagedProcessGroups();
  private isStarting = false;
  private startup?: Promise<void>;
  private stopOperation?: Promise<void>;
  private stopEpoch = 0;
  private destruction?: Promise<void>;
  private abortOperation?: Promise<boolean>;
  private shutdownUncertain = false;
  private commandEpoch = 0;
  private scheduleCleanupHost?: ChildProcess;
  private turnLedger = new TurnLedger();
  private steerTarget?: { token: string; child: ChildProcess };
  private addition?: { failure?: string; deadline?: NodeJS.Timeout; separateReply?: boolean };
  private nativeScheduleOperations = 0;
  private scheduledInterrupt?: ScheduledInterrupt;
  private retainedAbort?: {
    child: ChildProcess; id: string; inputs: Set<string>; session: string; requestId?: string; ack: boolean;
    cleanup: (current: () => boolean) => Promise<void>; lease: boolean; work?: Promise<void>;
  };
  private lastAbortMessage?: string;
  private cleanupAdmission(): boolean {
    return !!this.retainedAbort?.lease && this.scheduleCleanupHost === this.retainedAbort.child
      && this.claudeProcess === this.retainedAbort.child && !this.isStopping && !this.isDestroyed;
  }
  preservesProcessOnAbort(): boolean {
    return this.hasPendingCancellation() || (this.turnLedger.invalid && !!this.sessionSchedules?.hasJobs) || (!this.delegationWorker && !this.isStarting && !this.hasUncertainShutdown()
      && this.turnLedger.supported(this.claudeProcess?.pid));
  }
  abortStatusMessage(): string | undefined { return this.lastAbortMessage; }
  hasPendingScheduleMutation(): boolean { return this.sessionSchedules?.cleanupMutationPending ?? false; }
  checkHostScheduleSession(id: string): void {
    if (this.addition || this.settingsBlocked || !id || this.sessionId !== id || this.delegationWorker || this.isDestroyed || this.isStopping
      || this.abortOperation || this.hasPendingCancellation() || this.modelChange || this.hasUncertainShutdown()
      || this.scheduleCleanupHost || this.reviewedCleanupActive || this.currentScheduleManagement
      || this.sessionSchedules?.hasJobs || this.sessionSchedules?.hasPendingMutation || this.sessionSchedules?.busy
      || this.claudeProcess && (this.turnLedger.invalid || this.turnLedger.session && this.turnLedger.session !== id)
      || this.scheduleHostOwnership().exists()) {
      throw new Error('The original Claude conversation is unavailable or has unresolved native work.');
    }
    if (JSON.parse(fs.readFileSync(this.sessionFilePath, 'utf8')).id !== id) {
      throw new Error('The saved Claude conversation changed.');
    }
  }
  hasPendingCancellation(): boolean { return !!this.retainedAbort || !!this.scheduledInterrupt; }
  private isStopping = false; // Flag to indicate intentional process stop
  private isSessionError = false; // Flag to suppress auto-restart on session-not-found errors
  private sessionResumeFailure = false;
  private currentObjectiveDispatched = false;
  private currentHostScheduleSession?: string;
  private lastStderrOutput = ''; // Last process stderr, available in 'close' handler
  private commandQueue: Array<{
    prompt: string;
    options: PersistentClaudeOptions;
    resolve: (result: PersistentClaudeResult) => void;
    reject: (error: Error) => void;
    isSlashCommand?: boolean;
  }> = [];
  private isProcessing = false;

  // Output handling
  private currentOutputBuffer: string[] = [];
  // Main-agent and subagent streams have independent message IDs and block indices.
  private textStreams = new Map<string, { messageId: string; blocks: Map<number, string> }>();
  private currentStreamCallback?: (chunk: string) => void;
  private currentAssistantTextSeen = false;
  private currentDisplayTextCallback?: (chunk: string) => void;
  private currentToolUseCallback?: (toolUse: ToolUseInfo) => void;
  private currentToolResultCallback?: (toolResult: ToolResultInfo) => void;
  private currentRedactedThinkingCallback?: () => void;
  private currentPlanModeCallback?: (planContent: string) => void;
  private currentCommandResolve?: (result: PersistentClaudeResult) => void;
  private currentCommandReject?: (error: Error) => void;
  private currentTimeoutTimer?: NodeJS.Timeout;
  private readonly activityTracker = new ActivityTracker();

  // Plan mode state
  private isInPlanMode = false;
  private planModeBuffer: string[] = [];

  // Structured content collection for rich formatting
  private structuredContentBlocks: ContentBlockUnion[] = [];
  private currentStructuredCallback?: (content: StructuredContent) => void;

  // Current task context for hooks
  private currentTaskId: string | null = null;
  private currentTaskStartTime: number = 0;

  // Interactive input handling
  private isWaitingForInput = false;
  private inputGeneration = 0;
  private inputWaiters = new Set<{ finish(input: string | null): void }>();

  private cancelInputWaiters(): void {
    this.inputGeneration++;
    clearTimeout(this.inputDetectionTimer);
    this.inputDetectionTimer = undefined;
    for (const waiter of [...this.inputWaiters]) waiter.finish(null);
    this.isWaitingForInput = false;
  }
  private inputDetectionTimer?: NodeJS.Timeout;
  private lastOutputTime = 0;

  // Sandbox and approval state
  private readonly sandbox: ClaudeSandbox;
  private readonly claudeCommand: string;
  private approvalServer: net.Server | null = null;
  private approvalSocketPath?: string;
  private approvalSocketDirectory?: string;
  private approvalStartup?: Promise<string>;
  private approvalGeneration = 0;
  private approvalTurnActive = false;
  private pendingApprovals = new Map<string, {
    socket: net.Socket;
    timer: NodeJS.Timeout;
    input: Record<string, unknown>;
    description: string;
    generation: number;
    grantRoots?: string[];
    fileTool?: string;
    resolved?: (requestId: string, status: ApprovalStatus) => void;
  }>();
  private currentUnattendedInputRequired?: () => void;
  private currentApprovalRequestCallback?: (request: ApprovalRequestInfo) => boolean;
  private currentApprovalResolvedCallback?: (requestId: string, status: ApprovalStatus) => void;
  private filePolicyToken?: string;
  private filePolicyRoots: string[] = [];
  private filePolicyStarted = false;
  private onFilePolicyStarted?: () => void;
  private static readonly APPROVAL_TIMEOUT_MS = 5 * 60 * 1000;
  private static readonly APPROVAL_SERVER_SCRIPT = path.join(__dirname, 'claude', 'approvalMcpServer.js');
  private static readonly APPROVAL_TOOL_NAME = 'mcp__remote-cli-approval__approval_prompt';
  private static readonly FILE_POLICY_SCRIPT = path.join(__dirname, 'claude', 'filePolicyHook.js');

  // Activity tracking for timeout extension (optional, can be disabled)
  private activityTrackingEnabled = false;

  constructor(
    directoryGuard: DirectoryGuard,
    initialWorkingDirectory?: string,
    threadId?: string,
    model?: string,
    sandbox?: ClaudeSandboxConfig,
    claudeCommand?: string,
    private readonly lifecycleHooks = true,
    private readonly delegationWorker = false,
    effort?: string,
  ) {
    super();
    this.directoryGuard = directoryGuard;
    this.model = model;
    this.effort = effort === 'auto' ? undefined : effort;
    this.sandbox = new ClaudeSandbox(directoryGuard, sandbox, threadId);
    this.claudeCommand = claudeCommand ?? 'claude';
    // Use provided working directory or fall back to process.cwd()
    // If a working directory is provided, validate it first
    if (initialWorkingDirectory) {
      try {
        this.currentWorkingDirectory = this.directoryGuard.resolveWorkingDirectory(
          initialWorkingDirectory,
          process.cwd()
        );
      } catch (error) {
        // If validation fails, fall back to process.cwd()
        console.warn(`[ClaudePersistent] Failed to use initial working directory: ${initialWorkingDirectory}`, error);
        this.currentWorkingDirectory = process.cwd();
      }
    } else {
      this.currentWorkingDirectory = process.cwd();
    }
    if (threadId) {
      // Per-thread session file: each thread gets its own isolated session
      this.threadId = threadId;
      const sessionsDir = path.join(os.homedir(), '.remote-cli', 'claude-sessions');
      fs.mkdirSync(sessionsDir, { recursive: true });
      this.sessionFilePath = path.join(sessionsDir, `${threadId}.json`);
    } else {
      // Legacy: session file in working directory (for backward compatibility)
      this.sessionFilePath = path.join(this.currentWorkingDirectory, '.claude-session');
    }
    this.loadSessionId();
  }

  /**
   * Load session ID from file if exists
   */
  private loadSessionId(): void {
    try {
      if (fs.existsSync(this.sessionFilePath)) {
        const data = fs.readFileSync(this.sessionFilePath, 'utf-8');
        const session = JSON.parse(data);
        if (session.id) {
          this.sessionId = session.id;
          console.log(`[ClaudePersistent] Loaded session ID: ${this.sessionId}`);
        }
      }
    } catch (error) {
      console.error('[ClaudePersistent] Failed to load session ID:', error);
      this.sessionId = null;
    }
  }

  /**
   * Save session ID to file
   */
  private saveSessionId(sessionId: string): void {
    try {
      if (this.delegationWorker) {
        try { if (JSON.parse(fs.readFileSync(this.sessionFilePath, 'utf8')).id === sessionId) return; }
        catch { /* A fresh identity creates its pointer below. */ }
      }
      const data = JSON.stringify({
        id: sessionId,
        savedAt: new Date().toISOString(),
      });
      fs.writeFileSync(this.sessionFilePath, data, 'utf-8');
      console.log(`[ClaudePersistent] Saved session ID: ${sessionId}`);
    } catch (error) {
      console.error('[ClaudePersistent] Failed to save session ID:', error);
    }
  }

  /**
   * Parse error message from stderr to provide user-friendly error messages
   * @param code Exit code
   * @param stderrOutput Stderr output from the process
   * @returns User-friendly error message
   */
  private parseErrorMessage(code: number | null, stderrOutput: string): string {
    // Check for session not found error
    if (stderrOutput.includes('Session not found')) {
      return '❌ Session not found. The previous session may have expired or been deleted.\n\n' +
        'To start a fresh session, use the /clear command.';
    }

    // Check for session ID errors
    if (stderrOutput.includes('session') && stderrOutput.includes('error')) {
      return `❌ Session error occurred:\n${stderrOutput.trim()}\n\n` +
        'Try using /clear to start a new session.';
    }

    // Check for authentication errors
    if (stderrOutput.includes('authentication') || stderrOutput.includes('unauthorized')) {
      return '❌ Authentication error. Please check your Claude CLI credentials.\n\n' +
        'You may need to run: claude auth login';
    }

    // Check for network errors
    if (stderrOutput.includes('network') || stderrOutput.includes('connection')) {
      return '❌ Network connection error. Please check your internet connection.';
    }

    // Generic error with stderr
    if (stderrOutput) {
      // Truncate very long error messages
      const truncatedError = stderrOutput.length > 500
        ? stderrOutput.substring(0, 500) + '...(truncated)'
        : stderrOutput;

      return `❌ Claude process exited with error (code: ${code})\n\n${truncatedError.trim()}`;
    }

    // Generic error without stderr
    return `❌ Claude process exited unexpectedly (code: ${code})\n\n` +
      'This may be a temporary issue. Please try again or use /clear to start fresh.';
  }

  /**
   * Get current working directory
   */
  getCurrentWorkingDirectory(): string {
    return this.currentWorkingDirectory;
  }

  getExecutionMetadata() {
    let effectiveEffort = this.effort;
    if (this.effort && this.cachedRawEntries) {
      const activeModel = this.reportedModel || this.acknowledgedModel || this.model;
      const entry = activeModel
        ? this.cachedRawEntries.find(
            e => e.value === activeModel || (e.resolvedModel !== undefined && e.resolvedModel === activeModel),
          )
        : this.cachedRawEntries.find(e => e.value === 'default');

      if (entry && (!entry.supportsEffort || !entry.supportedEffortLevels?.includes(this.effort))) {
        effectiveEffort = undefined;
      }
    }

    const data = configuredExecutionMetadata(this.model, effectiveEffort);
    if (!effectiveEffort) {
      data.effortSource = 'unknown';
    }
    if (this.isProcessRunning() && (this.acknowledgedModel || this.reportedModel)) {
      data.model = this.reportedModel || this.acknowledgedModel;
      data.modelSource = 'reported';
    }
    if (this.modelChange) { data.model = undefined; data.modelSource = 'unknown'; }
    return data;
  }

  private scheduleOwnership?: ClaudeScheduleOwnership;
  private scheduleOwnershipSession?: string;
  private scheduleHostOwnership(): ClaudeScheduleOwnership {
    if (!this.sessionId) throw new Error('Native schedule session identity is unavailable.');
    if (this.scheduleOwnershipSession !== this.sessionId) {
      this.scheduleOwnership?.close();
      this.scheduleOwnership = new ClaudeScheduleOwnership(this.sessionFilePath, this.sessionId);
      this.scheduleOwnershipSession = this.sessionId;
    }
    return this.scheduleOwnership!;
  }

  get nativeScheduleCleanup(): NativeScheduleCleanup | undefined {
    // Advertise the adapter before cold startup; native operations still require
    // the current host's tools, hooks, lifecycle evidence and confirmed receipts.
    if (this.delegationWorker || this.sandbox.isRestricted()) return undefined;
    return {
      provider: 'claude-session-skip-unadmitted-v1', strategy: 'reconstruct',
      cancelRetained: async (record, context) => {
        const identity = JSON.parse(record.recovery!.identity);
        const child = this.claudeProcess, epoch = this.stopEpoch;
        const current = () => context.isCurrent() && !this.addition && !this.isDestroyed && !this.isStopping
          && !!child && this.claudeProcess === child && this.stopEpoch === epoch && this.sessionId === identity.sessionId
          && record.cwd === this.currentWorkingDirectory && record.threadId === this.threadId
          && identity.cwd === this.currentWorkingDirectory && identity.threadId === this.threadId
          && identity.model === this.model && identity.effort === this.effort
          && !!identity.effectiveModel && identity.effectiveModel === (this.acknowledgedModel || this.reportedModel || this.model)
          && this.scheduleHooksReady && this.turnLedger.supported(child.pid) && !this.modelChange
          && !this.hasPendingCancellation() && !this.abortOperation && !this.hasUncertainShutdown();
        if (!record.nativeId || !identity.sessionId || !current()) {
          throw new Error('Native cancellation requires the matching original session, model and supported current host. Open that thread and retry the full managed schedule ID; no replacement was created.');
        }
        const ownership = this.scheduleHostOwnership();
        const predecessorConfirmed = ownership.cancellationProof(identity.ownerToken);
        const timezone = await this.readNativeScheduleTimezone();
        if (!current()) throw new Error('Native cancellation host changed.');
        const inventoryEmpty = await this.schedules().cancelRetained({ id: record.id, threadId: record.threadId, backend: 'claude',
          cwd: record.cwd, prompt: record.prompt, rule: record.rule, recovery: record.recovery }, record.nativeId, current, timezone);
        if (!current()) throw new Error('Native cancellation host changed after deletion.');
        if (!predecessorConfirmed || !ownership.cancellationProof(identity.ownerToken)) {
          throw new Error('Owned future definition is absent on the current host, but predecessor work remains unconfirmed in this boot. Cancellation intent is retained; do not recreate the job. Review predecessor ownership before claiming complete cleanup.');
        }
        if (inventoryEmpty) ownership.retireAfterReboot();
      },
      describe: input => JSON.stringify({ marker: randomUUID(), sessionId: this.sessionId,
        cwd: input.cwd, threadId: this.threadId, model: this.model, effort: this.effort,
        effectiveModel: this.acknowledgedModel || this.reportedModel || this.model }),
    };
  }

  private sessionSchedules?: ClaudeSessionSchedules;
  private scheduleHooksReady = false;
  private scheduleGuardRequired = false;
  private currentScheduleManagement = false;
  private nativeScheduleTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  private schedules(): ClaudeSessionSchedules {
    return this.sessionSchedules ??= new ClaudeSessionSchedules({
      send: frame => {
        if (!this.claudeProcess?.stdin?.writable) throw new Error('Native conversation is unavailable.');
        this.claudeProcess.stdin.write(JSON.stringify(frame) + '\n');
      },
      manage: async (prompt, current) => {
        if (this.scheduleCleanupHost) {
          if (!current() || this.claudeProcess !== this.scheduleCleanupHost || this.isStopping || (this.abortOperation && !this.cleanupAdmission())) {
            throw new Error('Native cleanup admission expired; retry explicit schedule cancellation.');
          }
        } else await this.listModels();
        return this.execute(prompt, { nativeScheduleManagement: true, nativeScheduleCurrent: current });
      },
      wake: () => { this.turnLedger.changed(); void this.processQueue(); },
    });
  }

  private reviewedCleanupActive = false;
  private readonly cleanupHosts = new WeakMap<ChildProcess, string>();
  async withReviewedNativeCleanup<T>(id: string, current: () => boolean,
    run: (session: NativeCleanupSession) => Promise<T>, inTurn = false): Promise<T> {
    if (!this.sessionId) throw new Error('No bound Claude session. Select the original thread/session; cleanup never searches or creates another session.');
    if (this.addition || !current() || this.reviewedCleanupActive || this.modelChange || this.hasPendingCancellation() || this.abortOperation
      || this.hasUncertainShutdown() || this.delegationWorker || this.isDestroyed || this.isStopping
      || this.sandbox.isRestricted() || (!inTurn && this.isBusy())
      || !this.delegation?.groups?.includes('scheduling')) throw new Error('Bound native cleanup is unavailable or busy. Retry when this thread is idle.');
    this.reviewedCleanupActive = true;
    const sessionId = this.sessionId, cwd = this.currentWorkingDirectory;
    let lease: ReturnType<ClaudeScheduleOwnership['reviewedRemovalLease']> | undefined;
    try {
      lease = this.scheduleHostOwnership().reviewedRemovalLease();
      if (!inTurn) await this.listModels();
      const child = this.claudeProcess, epoch = this.stopEpoch;
      if (!child || !this.scheduleHooksReady || this.sessionId !== sessionId) throw new Error('Bound native session changed during cleanup startup.');
      if (!this.cleanupHosts.has(child)) this.cleanupHosts.set(child, randomUUID());
      const settings = JSON.stringify([this.model, this.effort, this.delegation]);
      const valid = () => {
        try { lease!.verify(); return current() && !this.isDestroyed && !this.isStopping && !this.abortOperation
          && !this.modelChange && this.claudeProcess === child && this.stopEpoch === epoch && this.sessionId === sessionId
          && this.currentWorkingDirectory === cwd && settings === JSON.stringify([this.model, this.effort, this.delegation]); }
        catch { return false; }
      };
      this.scheduleCleanupHost = child;
      const adapter = this.schedules();
      return await adapter.inToolOperation(id, valid, () => run({
        binding: createHash('sha256').update(JSON.stringify([this.cleanupHosts.get(child), sessionId, cwd, epoch, settings])).digest('hex'),
        sessionId, cwd, current: valid,
        mutationPending: () => adapter.cleanupMutationPending,
        retirementConfirmed: ownerToken => valid() && adapter.cleanupRetirementReady && lease!.retirementConfirmed(ownerToken),
        inventory: () => adapter.reviewedInventory(valid), remove: target => adapter.reviewedDelete(target, valid),
      }), inTurn);
    } finally {
      lease?.close(); this.scheduleCleanupHost = undefined; this.reviewedCleanupActive = false;
    }
  }

  async withNativeScheduleOperation<T>(id: string, current: () => boolean, run: () => Promise<T>, inTurn: boolean): Promise<T> {
    if (this.addition || this.settingsBlocked || this.modelChange || this.hasPendingCancellation() || this.delegationWorker
      || this.isDestroyed || this.hasUncertainShutdown() || this.sandbox.isRestricted()) throw new Error('Native schedule owner or sandbox is unavailable.');
    this.nativeScheduleOperations++;
    try {
      if (!inTurn) await this.listModels();
      if (this.modelChange) throw new Error('Native model change is pending or unconfirmed.');
      if (!this.scheduleHooksReady) throw new Error('Native scheduling hooks are not initialized.');
      const adapter = this.schedules(), child = this.claudeProcess;
      const invocation = inTurn ? adapter.invocationLease() : () => true;
      return await adapter.inToolOperation(id, () => current() && invocation() && this.claudeProcess === child
        && !this.settingsBlocked && !this.isDestroyed && !this.isStopping && !this.abortOperation, run, inTurn);
    } finally { this.nativeScheduleOperations--; }
  }
  nativeScheduleAction(id: string) { return this.sessionSchedules?.action(id); }
  private async readNativeScheduleTimezone(): Promise<string> {
    const timezone = await this.readScheduleHookPolicy() ?? this.nativeScheduleTimezone;
    if (typeof timezone === 'string' && timezone.length <= 128 && timezone) {
      try { return new Intl.DateTimeFormat('en', { timeZone: timezone }).resolvedOptions().timeZone; }
      catch { /* Native Cron needs a valid timezone. */ }
    }
    throw new NativeScheduleNotAdmittedError('Native session timezone could not be verified. No schedule was created.');
  }

  /** Only native Cron callers need the optional timezone from this control reply. */
  private readScheduleHookPolicy(): Promise<unknown> {
    const child = this.claudeProcess;
    if (!child?.stdin?.writable) return Promise.reject(new NativeScheduleNotAdmittedError('Native conversation is unavailable.'));
    const stdin = child.stdin;
    const requestId = `schedule-timezone-${randomUUID()}`;
    return new Promise((resolve, reject) => {
      const failure = () => { this.pendingControlRequests.delete(requestId); clearTimeout(timer);
        reject(new NativeScheduleNotAdmittedError('Native session timezone could not be verified. No schedule was created.')); };
      const timer = setTimeout(failure, 10_000);
      this.pendingControlRequests.set(requestId, {
        timer, reject: failure,
        resolve: value => {
          clearTimeout(timer); this.pendingControlRequests.delete(requestId);
          if (this.claudeProcess !== child || this.isDestroyed || this.isStopping) { failure(); return; }
          try {
            const response = value as { effective?: { env?: { TZ?: unknown }; disableAllHooks?: boolean; allowManagedHooksOnly?: boolean } };
            if (!response?.effective || typeof response.effective !== 'object' || Array.isArray(response.effective)) { failure(); return; }
            if (response.effective.disableAllHooks || response.effective.allowManagedHooksOnly) {
              reject(new NativeScheduleNotAdmittedError('Native scheduling requires active SDK callback hooks. Native hook policy was not changed.')); return;
            }
            resolve(response.effective.env?.TZ);
          } catch { failure(); }
        },
      });
      try { stdin.write(JSON.stringify({ type: 'control_request', request_id: requestId,
        request: { subtype: 'get_settings' } }) + '\n', error => { if (error) failure(); }); }
      catch { failure(); }
    });
  }

  private delegation?: DelegationConnection;

  async configureManagedTools(connection?: DelegationConnection): Promise<void> {
    if (this.delegationWorker && connection) throw new Error('Managed child workers cannot register control tools.');
    await this.configureDelegation(connection);
  }

  async configureDelegation(connection?: DelegationConnection): Promise<void> {
    if (sameConnection(this.delegation, connection)) return;
    if (this.isBusy()) throw new Error('Cannot change delegation while Claude is busy');
    await this.stopProcess();
    this.delegation = connection;
  }

  /**
   * Set working directory
   *
   * When working directory changes, we start a fresh session without inheriting
   * the previous session. This prevents session conflicts when switching between
   * directories that may have their own .claude-session files.
   */
  hasUncertainShutdown(): boolean { return this.shutdownUncertain || this.isStopping || !!this.stopOperation; }

  isBusy(): boolean { return !!this.modelChange || this.isWorkBusy(); }

  private isWorkBusy(): boolean {
    if (this.reviewedCleanupActive || this.hasPendingCancellation() || this.abortOperation || this.hasUncertainShutdown() || this.scheduleCleanupHost
) return true;
    if (this.sessionSchedules?.busy) return true;
    return this.isProcessing || this.isStarting || this.commandQueue.length > 0;
  }

  async setWorkingDirectory(targetPath: string): Promise<void> {
    const resolvedPath = this.directoryGuard.resolveWorkingDirectory(
      targetPath,
      this.currentWorkingDirectory
    );

    if (resolvedPath === this.currentWorkingDirectory) return;
    if (this.isBusy()) {
      throw new Error('Cannot change working directory while Claude is busy');
    }
    await this.stopProcess();
    // Clear both copies before acknowledging the change, including idle executors.
    if (fs.existsSync(this.sessionFilePath)) fs.unlinkSync(this.sessionFilePath);
    this.sessionId = null;
    this.currentWorkingDirectory = resolvedPath;
    console.log('[ClaudePersistent] Working directory changed; the next command starts a fresh session');
  }

  /**
   * Start the persistent Claude process
   */
  /** Keep exit proof blocked if even the durable coverage-failure receipt could not be written. */
  private async reportNativeCaptureFailure(): Promise<void> {
    this.nativeCaptureUnconfirmed = true;
    if (this.nativeCaptureFailure) {
      await this.nativeCaptureFailure();
      this.nativeCaptureUnconfirmed = false;
    }
  }

  observeNativeSessionCreation(observer: (target: NativeSessionDeletionTarget) => Promise<void>, onFailure?: () => Promise<void>): void {
    if (!this.delegationWorker || !this.threadId?.startsWith('delegate-lane-')) throw new Error('Native observation requires a managed worker');
    this.nativeObserver = observer;
    this.nativeCaptureFailure = onFailure;
  }

  private startProcess(): Promise<void> {
    if (this.startup) return this.startup;
    const startup = this.startProcessImpl();
    this.startup = startup;
    void startup.finally(() => { if (this.startup === startup) this.startup = undefined; }).catch(() => {});
    return startup;
  }

  private async startProcessImpl(): Promise<void> {
    if (this.isDestroyed || this.abortOperation || this.hasPendingCancellation() || this.hasUncertainShutdown()) throw new Error('Claude process is unavailable or its exit is unconfirmed');
    if (this.claudeProcess || this.isStarting) {
      return;
    }

    this.isStarting = true;
    const creationEpoch = this.nativeCreationEpoch;
    const stopEpoch = this.stopEpoch;
    this.reportedModel = undefined;

    try {
      assertWorkingDirectoryExists(this.currentWorkingDirectory);

      // Build arguments
      // Note: --output-format=stream-json requires --verbose
      const restricted = this.sandbox.isRestricted();
      // Claude restores session-only cron jobs from the resumed transcript, even
      // when the original CronCreate used durable:false. Scheduling hosts need
      // bootstrap admission hooks; every other launch disables the native Cron
      // feature itself rather than relying on a scheduler preference setting.
      const scheduleTools = this.delegation?.groups?.includes('scheduling') === true;
      const managedScheduling = !this.delegationWorker && !restricted && scheduleTools;
      this.scheduleGuardRequired = !this.delegationWorker && (!!this.sessionId || scheduleTools);
      // Managed resumes install admission hooks in the initial handshake. Keep
      // Cron available for reviewed deletion without adopting predecessor jobs.
      const disableNativeSchedules = !managedScheduling;
      const resumedScheduleOwner = managedScheduling && !!this.sessionId
        && this.scheduleHostOwnership().exists() && !this.scheduleHostOwnership().ownerToken;
      const mcpServers: Record<string, unknown> = {};
      const args: string[] = [
        '--input-format=stream-json',
        '--output-format=stream-json',
        '--include-partial-messages',
        '--verbose',
      ];
      // Native startup holds before loading the resumed session until our first
      // initialize frame (including admission hooks) is available. Unsupported
      // binaries must fail startup; never retry without this barrier. Restricted
      // hosts use the Cron kill switch instead, preserving SessionStart ordering.
      if (managedScheduling) args.push('--await-initialize');
      if (restricted) {
        // Sandboxed mode: OS-enforced Bash isolation; widening requests surface
        // through the permission-prompt MCP tool as approval cards. Skipping
        // permissions would silence that channel, so it is omitted on purpose.
        this.sandbox.assertAvailable(this.currentWorkingDirectory);
        // Override native acceptEdits/auto/bypass defaults for this process.
        args.push('--permission-mode', 'default');
        const socketPath = await this.ensureApprovalServer();
        let fileHookCommand: string | undefined;
        if (this.sandbox.getConfig()?.mode === 'workspace-write') {
          this.filePolicyToken = randomUUID();
          this.filePolicyStarted = false;
          this.filePolicyRoots = [this.sandbox.normalize(this.currentWorkingDirectory), ...this.sandbox.extraWritableRoots()];
          const quote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
          // A failed hook launch must block the tool, not fall through to native allow rules.
          fileHookCommand = [process.execPath, ClaudePersistentExecutor.FILE_POLICY_SCRIPT, socketPath, this.filePolicyToken]
            .map(quote).join(' ') + ' || exit 2';
        }
        let settings = this.sandbox.spawnSettings(this.currentWorkingDirectory, fileHookCommand);
        if (settings && this.delegation) {
          const permissions = settings.permissions as { allow?: string[] };
          permissions.allow = [...(permissions.allow ?? []),
            ...managedTools(this.delegation).map(tool => `mcp__remote-cli-delegation__${tool.name}`)];
        }
        if (settings) args.push('--settings', JSON.stringify(settings));
        mcpServers['remote-cli-approval'] = {
          command: process.execPath,
          args: [ClaudePersistentExecutor.APPROVAL_SERVER_SCRIPT, socketPath],
        };
        if (!this.delegation) args.push('--mcp-config', JSON.stringify({ mcpServers }));
        args.push('--permission-prompt-tool', ClaudePersistentExecutor.APPROVAL_TOOL_NAME);
      } else {
        args.push('--dangerously-skip-permissions');
      }
      if (this.delegation) {
        mcpServers['remote-cli-delegation'] = delegationMcpConfig(this.delegation);
        args.push('--mcp-config', JSON.stringify({ mcpServers }));
      }
      args.push('--disallowedTools=AskUserQuestion');

      if (this.model) {
        args.push('--model', this.model);
      }

      if (this.effort) {
        args.push('--effort', this.effort);
      }

      if (this.sessionId) {
        args.push('--resume', this.sessionId);
        console.log(`[ClaudePersistent] Resuming session: ${this.sessionId}`);
      } else {
        console.log('[ClaudePersistent] Starting new session');
        if (this.nativeObserver && this.threadId) {
          const sessionId = randomUUID();
          args.push('--session-id', sessionId);
          this.nativeCreation = undefined;
          let target: OwnedHistoryTarget | undefined;
          try {
            const cwd = fs.realpathSync(this.currentWorkingDirectory).normalize('NFC');
            const configRoot = process.env.CLAUDE_CONFIG_DIR;
            const nativeHome = path.resolve(this.currentWorkingDirectory, configRoot ?? path.join(os.homedir(), '.claude')).normalize('NFC');
            const override = configRoot ? process.env.CLAUDE_CODE_PROJECT_DIR_NAME : undefined;
            if (override && !validClaudeProjectOverride(override)) throw new Error('Invalid Claude project override');
            const scope = path.join(nativeHome, 'projects', override || claudeProjectName(cwd));
            fs.mkdirSync(scope, { recursive: true });
            const transcript = path.join(scope, `${sessionId}.jsonl`);
            // lstat detects dangling symlinks as well as existing native identities.
            for (const candidate of [transcript, path.join(scope, sessionId)]) {
              try { fs.lstatSync(candidate); throw new Error('Claude identity already exists'); }
              catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
            }
            this.saveSessionId(sessionId);
            target = await captureHistoryTarget({ backend: 'claude', sessionId, executorThreadId: this.threadId,
              home: fs.realpathSync(os.homedir()), nativeHome, scope, pointer: this.sessionFilePath,
              cwd, command: this.claudeCommand, transcript, ...(override ? { projectOverride: override } : {}) });
          } catch { await this.reportNativeCaptureFailure(); }
          if (target) {
            try { await this.nativeObserver(target); this.nativeCreation = target; }
            catch (error) { await this.reportNativeCaptureFailure(); throw error; }
          }
          if (this.isDestroyed || creationEpoch !== this.nativeCreationEpoch) throw new Error('Claude creation was cancelled');
        }
      }

      const loggedArgs = args.map((arg, index) => ['--mcp-config', '--settings'].includes(args[index - 1])
        ? '[redacted configuration]' : arg);
      console.log(`[ClaudePersistent] Starting: ${this.claudeCommand} ${loggedArgs.join(' ')}`);
      console.log(`[ClaudePersistent] Working directory: ${this.currentWorkingDirectory}`);

      // Startup may have awaited approval-channel setup while abort retired its queue.
      if (this.isDestroyed || this.abortOperation || this.hasUncertainShutdown() || stopEpoch !== this.stopEpoch) {
        throw new Error('Claude startup was cancelled before process creation');
      }
      // Spawn the process
      const child = spawnManaged(this.delegationWorker, this.claudeCommand, args, {
        ...(this.delegationWorker && process.platform !== 'win32' ? { detached: true } : {}),
        cwd: this.currentWorkingDirectory,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          ...process.env,
          FORCE_COLOR: '0',
          ...(disableNativeSchedules ? { CLAUDE_CODE_DISABLE_CRON: '1' } : {}),
          // Prevent nested session error
          CLAUDECODE: '',
          CLAUDE_CODE: '',
        },
      });

      this.claudeProcess = child;
      this.turnLedger = new TurnLedger();
      child.stdin?.on?.('error', () => {
        if (this.claudeProcess !== child) return;
        this.turnLedger.invalid = true;
        this.failUnsettledAddition();
        this.rejectPendingControlRequests('Native input transport failed; cancellation remains unconfirmed.');
        this.turnLedger.changed();
      });
      this.nativeScheduleTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      // Observe restored lifecycle frames even before managed tools/catalogs exist.
      // Installing the adapter does not adopt or authorize any native definition.
      if (!this.delegationWorker) {
        const adapter = this.schedules();
        if (disableNativeSchedules || process.env.CLAUDE_CODE_DISABLE_CRON === '1') adapter.cronDisabledAtStartup();
        else if (resumedScheduleOwner) adapter.guardResumedPrompts();
      }
      if (this.delegationWorker) this.workerGroups.track(child);

      // Buffer for collecting stderr on startup (for error reporting)
      let stderrBuffer: string[] = [];
      let isStartupPhase = true;
      const stderrFilter = new ClaudeStderrFilter();

      // Handle stdout (JSON stream)
      let buffer = '';
      child.stdout?.on('data', (data: Buffer) => {
        if (this.claudeProcess !== child) return;
        buffer += data.toString();

        // Process complete JSON lines
        const lines = buffer.split('\n');
        buffer = lines.pop() || ''; // Keep incomplete line in buffer

        for (const line of lines) {
          if (line.trim()) {
            this.handleOutputLine(line.trim());
          }
        }
      });

      const forwardStderr = (text: string) => {
        if (!text) return;
        // Stderr has no native turn ID; it cannot be attributed to a foreground
        // request queued behind an autonomous scheduled turn.
        if (this.sessionSchedules?.busy) return;
        // Collect stderr during startup for error reporting
        if (isStartupPhase) {
          stderrBuffer.push(text);
          // Keep only last 20 lines to avoid memory issues
          if (stderrBuffer.length > 20) {
            stderrBuffer.shift();
          }
        }

        // Forward to current stream callback if available
        if (this.currentStreamCallback) {
          this.currentStreamCallback(text);
        }
        this.currentOutputBuffer.push(text);
      };
      const flushStderr = () => {
        const remainder = stderrFilter.flush();
        if (!isStartupPhase) this.lastStderrOutput += remainder;
        forwardStderr(remainder);
      };
      child.stderr?.on('data', (data: Buffer) => {
        // Keep the native diagnostic in local logs, not user-facing output.
        console.error('[ClaudePersistent stderr]', data.toString());
        forwardStderr(stderrFilter.write(data));
      });
      child.stderr?.on('end', flushStderr);

      // Handle process exit
      child.on('exit', (code, signal) => {
        isStartupPhase = false;
        const stderrOutput = stderrBuffer.join('');
        stderrBuffer = []; // Clear buffer
        this.lastStderrOutput = stderrOutput; // Save for 'close' handler

        if (code !== 0 && code !== null) {
          console.error(`[ClaudePersistent] Process exited with code ${code}, signal ${signal}`);
          if (stderrOutput) {
            console.error('[ClaudePersistent] stderr output:\n', stderrOutput);
          }
        } else {
          console.log(`[ClaudePersistent] Process exited with code ${code}, signal ${signal}`);
        }
      });

      // Use 'close' event (fires after all I/O streams are closed, i.e. after all stdout
      // data events have been processed) instead of 'exit' for command completion logic.
      child.on('close', (code, signal) => {
        if (this.claudeProcess === child) {
          this.scheduledInterrupt = undefined;
          this.scheduleOwnership?.hostClosed();
          this.sessionSchedules?.processClosed();
          this.sessionSchedules = undefined;
          this.scheduleHooksReady = false;
        }
        if (this.claudeProcess !== child) return;
        flushStderr();
        this.clearApprovals('Claude process exited');
        this.rejectPendingControlRequests('Claude process exited before control response');
        this.modelChange = undefined;
        this.acknowledgedModel = undefined;
        this.clearCatalogCache();
        this.claudeProcess = null;
        this.turnLedger.retire();

        // Check if this was an intentional stop (abort/reset)
        const wasIntentionalStop = this.isStopping;
        this.isStopping = false; // Reset the flag

        // Reject current command if any (only for unexpected exits)
        if (this.currentCommandReject && !wasIntentionalStop) {
          if (this.delegationWorker && !this.currentObjectiveDispatched
            && this.hasMissingSessionError(this.lastStderrOutput)) {
            this.sessionResumeFailure = true;
          }
          this.currentCommandReject(new Error(this.parseErrorMessage(code, this.lastStderrOutput)));
          this.resetCurrentCommand();
          this.isProcessing = false;
        }

        // Emit event for external handling
        this.emit('processExit', { code, signal, intentional: wasIntentionalStop });

        // Auto-restart if not destroyed and there are pending commands
        // Don't auto-restart if this was an intentional stop (let processQueue handle it)
        // Don't auto-restart if this was a session error (session is invalid, restarting would loop)
        const hasSessionError = this.isSessionError ||
          this.lastStderrOutput.includes('No conversation found') ||
          this.lastStderrOutput.includes('Session not found');
        this.isSessionError = false; // Reset session error flag

        if (!this.isDestroyed && !wasIntentionalStop && !hasSessionError && this.commandQueue.length > 0) {
          console.log('[ClaudePersistent] Auto-restarting process...');
          const epoch = this.commandEpoch;
          setTimeout(() => {
            if (epoch === this.commandEpoch && !this.abortOperation && !this.hasUncertainShutdown()) void this.startProcess().catch(() => {});
          }, 1000);
        } else if (hasSessionError && this.commandQueue.length > 0) {
          // Session is invalid - drain the queue with a friendly error rather than restarting
          const sessionErrorMsg = '❌ Session not found. The previous session may have expired or been deleted.\n\n' +
            'To start a fresh session, use the /clear command.';
          console.log(`[ClaudePersistent] Session error - draining ${this.commandQueue.length} queued command(s)`);
          for (const cmd of this.commandQueue) {
            cmd.reject(new Error(sessionErrorMsg));
          }
          this.commandQueue = [];
        }
      });

      // Wait for the process to confirm it is alive, or fail fast on spawn errors
      // (e.g. ENOENT when claude binary is missing). We race a short timer against
      // the 'error' event so that spawn failures reject startProcess() immediately,
      // which lets processQueue() surface the error to the caller via command.resolve().
      let earlyError: Error | null = null;
      await new Promise<void>((resolve) => {
        // Arm a one-shot error listener that captures the error and resolves the
        // startup promise (we intentionally resolve, not reject, so the outer
        // try/catch in startProcess can inspect earlyError and re-throw cleanly).
        const onEarlyError = (error: NodeJS.ErrnoException) => {
          earlyError = error;
          child.removeListener('error', onEarlyError);
          clearTimeout(timer);
          resolve();
        };
        child.once('error', onEarlyError);
        const timer = setTimeout(() => {
          child.removeListener('error', onEarlyError);
          resolve();
        }, 1000);
      });

      if (earlyError) {
        if (this.claudeProcess === child) this.claudeProcess = null;
        this.isStarting = false;
        const err = earlyError as NodeJS.ErrnoException;
        if (err.message.includes('ENOENT') || err.code === 'ENOENT') {
          throw new Error('Claude Code CLI not found. Use /backend to switch to another AI backend.');
        }
        throw err;
      }

      // A stop may finish while the startup readiness wait is still settling.
      // Do not attach fresh callbacks or dispatch work on that retired child.
      if (this.isDestroyed || this.abortOperation || this.hasUncertainShutdown()
        || stopEpoch !== this.stopEpoch || this.claudeProcess !== child) {
        throw new Error('Claude startup was cancelled after process creation');
      }

      if (this.filePolicyToken) {
        try {
          // SessionStart runs before stdin is consumed. Do not send a user task
          // unless the native hook is active; disabled/managed-only hooks fail closed.
          await this.waitForFilePolicy(child);
        } catch (error) {
          await this.stopProcess();
          throw error;
        }
      }

      // Long-running error handler for errors that occur after startup
      child.on('error', (error) => {
        console.error('[ClaudePersistent] Process error:', error);
        if (this.claudeProcess === child && this.addition) { this.failUnsettledAddition(); return; }
        this.clearApprovals('Claude process failed');
        // An error is not exit evidence for a session that owns native jobs.
        // Retain the process until close (or an explicit bounded stop) confirms it.
        if (this.sessionSchedules?.hasJobs || this.hasPendingCancellation()) this.isStopping = true;
        else this.claudeProcess = null;
        this.isStarting = false;

        if (this.currentCommandReject) {
          if (error.message.includes('ENOENT')) {
            this.currentCommandReject(new Error(
              'Claude Code CLI not found. Use /backend to switch to another AI backend.'
            ));
          } else {
            this.currentCommandReject(error);
          }
          this.resetCurrentCommand();
        }
      });

      // Clear startup phase after a few seconds (stderr won't be buffered anymore)
      setTimeout(() => {
        isStartupPhase = false;
        stderrBuffer = [];
      }, 5000);

      console.log(`[ClaudePersistent] Process started with PID: ${child.pid}`);
      this.isStarting = false;

      // Process any pending commands
      this.processQueue();

    } catch (error) {
      this.isStarting = false;
      throw error;
    }
  }

  /**
   * Stop the persistent Claude process
   */
  private stopProcess(): Promise<void> {
    if (this.stopOperation) return this.stopOperation;
    const child = this.claudeProcess;
    this.stopEpoch++;
    this.isStopping = true;
    // Publish the barrier before stdin.end can synchronously emit close or invoke
    // a processExit listener. All callers join this captured child's stop.
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    const operation = new Promise<void>((done, fail) => { resolve = done; reject = fail; });
    this.stopOperation = operation;
    void operation.finally(() => {
      if (this.stopOperation === operation) this.stopOperation = undefined;
    }).catch(() => {});
    void this.stopCapturedProcess(child).then(resolve, reject);
    return operation;
  }

  private async stopCapturedProcess(child: ChildProcess | null): Promise<void> {
    this.filePolicyToken = undefined;
    this.filePolicyRoots = [];
    this.filePolicyStarted = false;
    this.clearApprovals('Claude process stopped');
    this.rejectPendingControlRequests('Claude process stopped before control response');
    this.clearCatalogCache();
    if (!child) {
      this.isStopping = false;
      return;
    }

    console.log('[ClaudePersistent] Stopping process...');
    this.isStopping = true;

    // A signal is not evidence of exit. Bound the wait and retain the child on
    // failure so the caller cannot silently launch a replacement over it.
    await new Promise<void>((resolve, reject) => {
      const term = setTimeout(() => child.kill('SIGTERM'), 5_000);
      const kill = setTimeout(() => child.kill('SIGKILL'), 8_000);
      const deadline = setTimeout(() => { cleanup(); reject(new Error('Claude process exit could not be confirmed')); }, 9_000);
      const cleanup = () => { clearTimeout(term); clearTimeout(kill); clearTimeout(deadline); child.removeListener('close', closed); };
      const closed = () => { cleanup(); resolve(); };
      child.once('close', closed);
      try { child.stdin?.end(); } catch { child.kill('SIGTERM'); }
    });

    if (this.claudeProcess === child) { this.claudeProcess = null; this.turnLedger.retire(); this.modelChange = undefined; this.acknowledgedModel = undefined; }
    this.isStopping = false;
    console.log('[ClaudePersistent] Process stopped');
  }

  // ── Sandbox approval channel ─────────────────────────────────────────────

  private waitForFilePolicy(child: ChildProcess): Promise<void> {
    if (this.filePolicyStarted && this.claudeProcess === child) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const finish = (error?: Error) => {
        clearTimeout(timer);
        this.onFilePolicyStarted = undefined;
        child.removeListener('close', onClose);
        child.removeListener('error', onError);
        error ? reject(error) : resolve();
      };
      const onClose = () => finish(new Error('Claude exited before sandbox file checks started.'));
      const onError = (error: Error) => finish(error);
      const timer = setTimeout(() => finish(new Error(
        'Claude sandbox file checks did not start. Check native hook restrictions (disableAllHooks or allowManagedHooksOnly).'
      )), 10000);
      this.onFilePolicyStarted = () => finish();
      child.once('close', onClose);
      child.once('error', onError);
      if (this.claudeProcess !== child) onClose();
    });
  }

  private async ensureApprovalServer(): Promise<string> {
    if (this.isDestroyed) throw new Error('Executor has been destroyed');
    if (this.approvalServer && this.approvalSocketPath) return this.approvalSocketPath;
    if (this.approvalStartup) return this.approvalStartup;
    const startup = this.openApprovalServer().finally(() => {
      if (this.approvalStartup === startup) this.approvalStartup = undefined;
    });
    this.approvalStartup = startup;
    return startup;
  }

  private async openApprovalServer(): Promise<string> {
    const { socketPath, directory } = createApprovalEndpoint();
    const server = net.createServer((socket) => {
      const generation = this.approvalGeneration;
      let buffer = '';
      socket.on('error', () => { /* The close listener expires any pending request. */ });
      socket.on('data', (chunk) => {
        buffer += chunk;
        let index;
        while ((index = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, index);
          buffer = buffer.slice(index + 1);
          if (!line.trim()) continue;
          try {
            this.handleApprovalSocketRequest(JSON.parse(line), socket, generation);
          } catch (error) {
            console.error('[ClaudePersistent] Failed to handle approval request:', error);
            socket.end();
          }
        }
      });
    });
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(socketPath, () => resolve());
      });
      if (this.isDestroyed || this.isStopping) throw new Error('Executor was destroyed or stopped during approval startup');
      if (directory) fs.chmodSync(socketPath, 0o600);
      this.approvalServer = server;
      this.approvalSocketDirectory = directory;
      this.approvalSocketPath = socketPath;
      return socketPath;
    } catch (error) {
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
      if (directory) fs.rmSync(directory, { recursive: true, force: true });
      throw error;
    }
  }

  private handleApprovalSocketRequest(payload: any, socket: net.Socket, generation: number): void {
    if (payload?.type === 'file_policy') {
      let answer = { decision: 'deny', reason: 'File policy request is no longer active.' };
      if (this.filePolicyToken && payload.token === this.filePolicyToken && this.claudeProcess
        && !this.isDestroyed && !this.isStopping) {
        if (payload.startup === true) {
          this.filePolicyStarted = true;
          this.onFilePolicyStarted?.();
          answer = { decision: 'allow', reason: 'File policy ready.' };
        } else if (this.isProcessing && this.approvalTurnActive && generation === this.approvalGeneration) {
          answer = evaluateFileWrite(payload.tool_name, payload.input ?? {}, this.filePolicyRoots);
        }
      }
      socket.end(JSON.stringify(answer) + '\n');
      return;
    }
    const requestId = typeof payload?.id === 'string' ? payload.id : randomUUID();
    if (this.isDestroyed || this.isStopping || !this.isProcessing || !this.approvalTurnActive
      || (!this.currentCommandResolve && !this.currentCommandReject)
      || generation !== this.approvalGeneration || this.pendingApprovals.has(requestId)) {
      socket.end(JSON.stringify({ id: requestId, behavior: 'deny', message: 'Approval request is no longer active.' }) + '\n');
      return;
    }
    const toolName = typeof payload?.tool_name === 'string' ? payload.tool_name : 'unknown';
    const input = (payload?.input && typeof payload.input === 'object') ? payload.input as Record<string, unknown> : {};
    const kind = toolName === 'Bash' ? 'command'
      : (toolName === 'Write' || toolName === 'Edit' || toolName === 'NotebookEdit') ? 'file'
      : 'permissions';
    const description = toolName === 'Bash'
      ? String(input.command ?? '').slice(0, 500)
      : `${toolName}: ${String(input.file_path ?? input.notebook_path ?? input.path ?? JSON.stringify(input)).slice(0, 500)}`;

    // Remember support: file writes can map to a persistent directory grant;
    // arbitrary commands and permission bundles cannot.
    let canRemember = false;
    let grantRoots: string[] | undefined;
    if (kind === 'file') {
      const target = input.file_path ?? input.notebook_path ?? input.path;
      if (typeof target === 'string' && target) {
        try {
          grantRoots = [this.sandbox.normalize(path.dirname(target), this.currentWorkingDirectory)];
          canRemember = true;
        } catch { /* A path that cannot be resolved cannot be remembered. */ }
      }
    }

    const timer = setTimeout(() => {
      this.answerApproval(requestId, { behavior: 'deny', message: 'Approval request expired' }, 'expired');
    }, ClaudePersistentExecutor.APPROVAL_TIMEOUT_MS);
    timer.unref?.();
    socket.on('close', () => {
      const pending = this.pendingApprovals.get(requestId);
      if (pending?.socket === socket) this.answerApproval(requestId, { behavior: 'deny', message: 'Approval connection closed' }, 'expired');
    });
    this.pendingApprovals.set(requestId, { socket, timer, input, description, generation,
      grantRoots, fileTool: kind === 'file' ? toolName : undefined,
      resolved: this.currentApprovalResolvedCallback });

    let cardShown = false;
    try { cardShown = this.currentApprovalRequestCallback?.({ requestId, kind, description, canRemember, writableRoots: grantRoots }) === true; }
    catch { /* A rendering failure can fall back to the text prompt. */ }
    if (!cardShown && this.pendingApprovals.has(requestId)) {
      const unattended = this.currentUnattendedInputRequired;
      if (unattended) {
        this.answerApproval(requestId, { behavior: 'deny', message: 'Scheduled execution requires interactive approval.' }, 'denied');
        unattended();
      } else if (this.currentStreamCallback) {
        this.currentStreamCallback(`\nApproval required (${requestId}): ${description}\nReply yes or no. For multiple requests, reply yes <request ID> or no <request ID>.\n`);
      } else {
        this.answerApproval(requestId, { behavior: 'deny', message: 'No interactive approval channel is available.' }, 'denied');
      }
    }
  }

  private answerApproval(
    requestId: string,
    answer: { behavior: 'allow' | 'deny'; updatedInput?: Record<string, unknown>; message?: string; updatedPermissions?: Array<Record<string, unknown>> },
    status: ApprovalStatus
  ): boolean {
    const pending = this.pendingApprovals.get(requestId);
    if (!pending) return false;
    this.pendingApprovals.delete(requestId);
    clearTimeout(pending.timer);
    let delivered = !pending.socket.destroyed && pending.socket.writable;
    if (delivered) {
      try { pending.socket.end(JSON.stringify({ id: requestId, ...answer }) + '\n'); }
      catch { delivered = false; }
    }
    try { pending.resolved?.(requestId, delivered ? status : 'expired'); }
    catch { /* Card cleanup failures must not reactivate an answered request. */ }
    return delivered;
  }

  /** MessageHandler entry point for approval card actions. */
  respondToApproval(requestId: string, action: ApprovalAction): boolean {
    const pending = this.pendingApprovals.get(requestId);
    if (!pending || !['approve', 'deny', 'remember'].includes(action)) return false;
    if (action === 'remember' && !pending.grantRoots?.length) return false;
    if (pending.generation !== this.approvalGeneration || !this.approvalTurnActive
      || !this.isProcessing || this.isStopping || this.isDestroyed) {
      this.answerApproval(requestId, { behavior: 'deny', message: 'Approval request expired' }, 'expired');
      return false;
    }
    if (action === 'deny') {
      return this.answerApproval(requestId, { behavior: 'deny', message: 'Denied by user' }, 'denied');
    }
    if (action === 'remember') {
      const delivered = this.answerApproval(requestId, {
        behavior: 'allow', updatedInput: pending.input,
        updatedPermissions: this.buildRememberRules(pending),
      }, 'remembered');
      if (delivered) {
        // Also persist the directory for future Bash sandbox scope; it applies
        // at the next process spawn because settings are spawn-time arguments.
        const config = this.sandbox.getConfig() ?? { mode: 'workspace-write' as const };
        const roots = pending.grantRoots!;
        this.sandbox.configure({ ...config, writableRoots: [...new Set([...(config.writableRoots ?? []), ...roots])] });
        // Let the file policy hook honor the grant immediately in this session.
        this.filePolicyRoots = [...new Set([...this.filePolicyRoots, ...roots])];
      }
      return delivered;
    }
    return this.answerApproval(requestId, { behavior: 'allow', updatedInput: pending.input }, 'approved');
  }

  /**
   * Build Claude Code permission rules that let future file edits under the
   * granted directories skip the prompt, written to the project's local
   * settings via the permission-prompt tool's updatedPermissions channel.
   */
  private buildRememberRules(pending: { grantRoots?: string[]; fileTool?: string }): Array<Record<string, unknown>> {
    const toolNames = new Set<string>(['Write', 'Edit']);
    if (pending.fileTool === 'NotebookEdit') toolNames.add('NotebookEdit');
    const rules = [...toolNames].flatMap(toolName =>
      (pending.grantRoots ?? []).map(root => ({ toolName, ruleContent: `${root}/**` })));
    return [{ type: 'addRules', rules, behavior: 'allow', destination: 'localSettings' }];
  }

  private denyAllPendingApprovals(message: string): void {
    for (const requestId of Array.from(this.pendingApprovals.keys())) {
      this.answerApproval(requestId, { behavior: 'deny', message }, 'expired');
    }
  }

  private clearApprovals(message: string): void {
    this.approvalGeneration++;
    this.approvalTurnActive = false;
    this.currentUnattendedInputRequired = undefined;
    this.currentApprovalRequestCallback = undefined;
    this.currentApprovalResolvedCallback = undefined;
    this.denyAllPendingApprovals(message);
  }

  getSandboxStatus(): string {
    return this.sandbox.describe(this.currentWorkingDirectory);
  }

  async configureSandbox(command: string): Promise<PersistentClaudeResult> {
    if (this.isDestroyed || this.isBusy()) {
      return { success: false, error: 'Wait for the running task before changing sandbox settings.' };
    }
    try {
      const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(command.trim());
      const action = match?.[1] ?? '';
      const value = match?.[2] ?? '';
      const config = this.sandbox.getConfig() ?? { mode: 'workspace-write' as const };
      let next: ClaudeSandboxConfig | undefined = { ...config };
      if (action === 'default' && !value) next = undefined;
      else if (['on', 'off', 'read-only'].includes(action) && !value) {
        next.mode = action === 'on' ? 'workspace-write' : action === 'off' ? 'danger-full-access' : 'read-only';
      } else if (action === 'network' && ['on', 'off'].includes(value)) next.networkAccess = value === 'on';
      else if (['allow', 'remove'].includes(action) && value) {
        const directory = this.sandbox.normalize(value, this.currentWorkingDirectory);
        next.writableRoots = action === 'allow'
          ? [...new Set([...(config.writableRoots ?? []), directory])]
          : (config.writableRoots ?? []).filter(root => root !== directory);
        if (action === 'remove' && next.writableRoots.length === (config.writableRoots ?? []).length) {
          return { success: false, error: 'That directory is not an extra grant.' };
        }
      } else return { success: false, error: 'Usage: /sandbox on|off|read-only|default; /sandbox network on|off; /sandbox allow|remove <directory>' };
      this.sandbox.configure(next);
      // Sandbox settings are spawn-time arguments; restart to apply. The saved
      // session id keeps the conversation intact across the respawn.
      await this.stopProcess();
      return { success: true, output: this.getSandboxStatus() };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  /**
   * Reset the command timeout timer when activity is detected
   * This prevents timeout during long-running tasks with continuous output
   *
   * NOTE: This method is currently disabled because inactivity timeout can cause
   * state inconsistency - the executor may timeout while Claude process is still
   * running, leading to confusing behavior where user sees timeout error but
   * Claude is still working. Users can use /abort to cancel long-running tasks.
   */
  private resetActivityTimeout(): void {
    // Activity-based timeout is disabled to prevent state inconsistency.
    // If a command hangs, users can manually abort with /abort.
    if (!this.activityTrackingEnabled) {
      return;
    }

    if (!this.isProcessing || !this.currentTimeoutTimer) {
      return;
    }

    // Clear existing timer and set a new one
    clearTimeout(this.currentTimeoutTimer);
    this.currentTimeoutTimer = setTimeout(() => {
      console.error('[ClaudePersistent] Command timeout due to inactivity');
      this.completeCurrentCommand(false, 'Execution timeout: No response from Claude for 10 minutes');
    }, this.defaultTimeout);
  }

  private emitText(text: string, mainAssistant = true): void {
    if (!text) return;
    if (mainAssistant && this.addition?.separateReply) {
      this.addition.separateReply = false;
      text = '\n\n' + text;
    }
    this.currentOutputBuffer.push(text);
    if (this.isInPlanMode) this.planModeBuffer.push(text);
    this.currentStreamCallback?.(text);
    if (mainAssistant) this.currentDisplayTextCallback?.(text);
    this.activityTracker.emitPublicText(text);
  }

  private handleStreamEvent(message: ClaudeOutputMessage): void {
    const event = message.event;
    if (!event || !this.isProcessing) return;
    const source = message.parent_tool_use_id ?? '';
    if (event.type === 'message_start') {
      this.textStreams.delete(source);
      if (event.message?.id) {
        this.textStreams.set(source, { messageId: event.message.id, blocks: new Map() });
      }
      return;
    }

    const stream = this.textStreams.get(source);
    if (!stream || event.index === undefined) return;
    if (event.type === 'content_block_start' && event.content_block?.type === 'text') {
      const text = event.content_block.text ?? '';
      stream.blocks.set(event.index, text);
      this.emitText(text, !source);
    } else if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta'
      && stream.blocks.has(event.index)) {
      const text = event.delta.text ?? '';
      stream.blocks.set(event.index, stream.blocks.get(event.index)! + text);
      this.emitText(text, !source);
    }
  }

  private unstreamedText(message: ClaudeOutputMessage, text: string): string {
    const stream = this.textStreams.get(message.parent_tool_use_id ?? '');
    if (!stream || stream.messageId !== message.message?.id) return text;
    // Claude emits complete assistant blocks without their original stream index.
    // Consume each matching block once, preserving repeated text in later blocks.
    for (const [index, streamedText] of stream.blocks) {
      if (text.startsWith(streamedText)) {
        stream.blocks.delete(index);
        return text.slice(streamedText.length);
      }
    }
    return text;
  }

  private handleControlMessage(message: ClaudeOutputMessage): void {
    if (message.type !== 'control_response' || !message.response) {
      return;
    }

    const { subtype, request_id, response, error } = message.response;
    if (!request_id) return;

    const pending = this.pendingControlRequests.get(request_id);
    if (!pending) return;

    // A pending verdict can fail the caller before the model selection settles.
    // Keep only that model receiver eligible for a definitive same-request reply.
    if (!(pending.awaitModelVerdict && subtype === 'error' && message.response.error_code === 'verdict_pending')) {
      this.pendingControlRequests.delete(request_id);
    }
    clearTimeout(pending.timer);

    if (subtype === 'success') {
      if (Buffer.byteLength(JSON.stringify(response ?? {}), 'utf8') > 1024 * 1024) { pending.reject(new Error('Claude control response exceeds the supported size')); return; }
      pending.resolve(response ?? {});
    } else {
      pending.reject(Object.assign(new Error(error || `Claude control request failed with status: ${subtype}`), {
        nativeCode: message.response.error_code, nativeModel: message.response.model,
      }));
    }
  }

  private rejectPendingControlRequests(reason: string): void {
    for (const [id, pending] of this.pendingControlRequests.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(reason));
    }
    this.pendingControlRequests.clear();
  }

  private clearCatalogCache(): void {
    this.cachedModelCatalog = null;
    this.cachedRawEntries = null;
    this.catalogInitPromise = undefined;
  }

  /**
   * Handle a line of JSON output from Claude
   */
  private handleOutputLine(line: string): void {
    try {
      // Parse message first to check type
      const parsedMessage: ClaudeOutputMessage = JSON.parse(line);
      const pinned = this.currentHostScheduleSession ?? (!this.isProcessing ? this.commandQueue[0]?.options.hostScheduleSessionId : undefined);
      if (parsedMessage.type === 'system' && parsedMessage.subtype === 'init' && parsedMessage.session_id
        && (this.isStopping || pinned !== undefined && parsedMessage.session_id !== pinned)) {
        if (!this.isStopping) {
          // The native host diverged before or during dispatch. Preserve the original pointer.
          const error = 'Claude initialized a different conversation; scheduled dispatch was refused.';
          void this.stopProcess().then(() => this.processQueue(), () => { this.shutdownUncertain = true; });
          if (this.currentHostScheduleSession) this.completeCurrentCommand(false, error);
          else this.commandQueue.shift()?.resolve({ success: false, error });
        }
        return;
      }
      this.turnLedger.observe(parsedMessage);
      const stop = this.scheduledInterrupt;
      if (stop && !stop.receipt && parsedMessage.type === 'control_response' && !parsedMessage.parent_tool_use_id
        && parsedMessage.response?.request_id === stop.requestId && this.claudeProcess === stop.child) {
        const { subtype, response } = parsedMessage.response;
        const turn = response?.turn;
        const queued = response?.still_queued;
        if (subtype === 'error') stop.receipt = 'rejected';
        else if (subtype === 'success' && (turn === 'idle' || turn === 'spared' || turn === 'stopped')
          && Array.isArray(queued) && queued.every(id => typeof id === 'string' && !stop.target.ids.includes(id))) {
          stop.receipt = turn;
        } else stop.receipt = 'invalid';
        this.turnLedger.changed();
        return;
      }
      const cancellation = this.retainedAbort;
      if (cancellation?.requestId && parsedMessage.type === 'control_response'
        && parsedMessage.response?.request_id === cancellation.requestId) {
        const receipt = parsedMessage.response.response as { turn?: string } | undefined;
        cancellation.ack = parsedMessage.response.subtype === 'success' && ['stopped', 'idle', 'spared'].includes(receipt?.turn ?? '');
        this.turnLedger.changed();
      }

      // Handle native Claude Control response packets (models catalog, etc.).
      // These bypass raw stdout logging to prevent any potential account/credential leakage.
      // Keep native receipts and jobs intact, but deny new input on a divergent host.
      if (this.settingsBlocked && parsedMessage.type === 'control_request'
        && (parsedMessage as any).request?.subtype === 'hook_callback'
        && (parsedMessage as any).request.input?.hook_event_name === 'UserPromptSubmit') {
        this.claudeProcess?.stdin?.write(JSON.stringify({ type: 'control_response', response: {
          subtype: 'success', request_id: (parsedMessage as any).request_id,
          response: { decision: 'block', reason: 'Native settings are unconfirmed. Recover the context before execution.' },
        } }) + '\n');
        return;
      }
      const scheduled = this.sessionSchedules?.accept(parsedMessage);
      if (this.addition && !this.turnLedger.supported(this.claudeProcess?.pid)) {
        this.failUnsettledAddition();
        return;
      }
      if (scheduled) return;
      if (this.addition && this.observeAddition(parsedMessage)) return;
      if (this.turnLedger.supported(this.claudeProcess?.pid) && parsedMessage.type === 'result'
        && !parsedMessage.parent_tool_use_id && !this.turnLedger.joined(parsedMessage, this.turnLedger.foreground)) return;
      if (parsedMessage.type === 'result' && !parsedMessage.parent_tool_use_id) this.sessionSchedules?.foregroundEnded();
      if (parsedMessage.type === 'control_response' || parsedMessage.type === 'control_request') {
        this.handleControlMessage(parsedMessage);
        return;
      }
      if ((parsedMessage as any).type === 'command_lifecycle') { void this.processQueue(); return; }
      // Keep native controls and schedule receipts alive, but retire old foreground display authority.
      if (cancellation && !this.cleanupAdmission()) {
        // A timed-out cleanup lease does not erase its in-flight native management turn.
        // Consume its matched terminal internally so an explicit retry can acquire the same host.
        if (parsedMessage.type === 'result' && this.currentScheduleManagement
          && this.turnLedger.joined(parsedMessage, this.turnLedger.foreground)) {
          this.completeCurrentCommand(!parsedMessage.is_error, 'Native cancellation management turn failed.');
        }
        return;
      }
      const lineage = parsedMessage as ClaudeOutputMessage & { user_message_uuid?: string; user_message_uuids?: string[] };
      if (this.turnLedger.supported(this.claudeProcess?.pid) && (lineage.user_message_uuid || lineage.user_message_uuids?.length)
        && !(this.addition ? this.turnLedger.ownsLineage(lineage) : this.turnLedger.joined(lineage, this.turnLedger.foreground))) return;

      const nativeContent = parsedMessage.message?.content ?? parsedMessage.content;
      const containsToolResult = Array.isArray(nativeContent) && nativeContent.some(block => (
        block !== null && typeof block === 'object' && block.type === 'tool_result'
      ));
      // Token deltas are noisy; tool results may contain private media or metadata.
      // Neither should enter raw stdout logs before normalization.
      if (parsedMessage.type !== 'stream_event' && !containsToolResult && !(this.addition && parsedMessage.type === 'user')) {
        const timestamp = new Date().toISOString();
        console.log(`[ClaudePersistent RAW ${timestamp}] ${line}`);
      }

      const message: ClaudeOutputMessage = parsedMessage;

      // Reset timeout on any activity to prevent timeout during long tasks
      this.resetActivityTimeout();

      switch (message.type) {
        case 'message':
        case 'thinking':
        case 'redacted_thinking':
          const contentLength = typeof message.content === 'string' ? message.content.length : JSON.stringify(message.content).length;
          console.log(`[ClaudePersistent] Received ${message.type} message, partial=${message.partial}, content length=${contentLength}`);
          if (message.content) {
            const contentStr = typeof message.content === 'string' ? message.content : JSON.stringify(message.content);

            // Store in output buffer for session continuity
            this.currentOutputBuffer.push(contentStr);

            // For redacted_thinking, trigger callback and log (don't stream encrypted content)
            if (message.type === 'redacted_thinking') {
              console.log('[ClaudePersistent] Redacted thinking received (encrypted, stored for API continuity)');
              // Trigger redacted thinking callback for structured notification
              if (this.currentRedactedThinkingCallback) {
                this.currentRedactedThinkingCallback();
              }
              // Don't send encrypted content or notification through onStream
              // The router will handle the user-facing notification via structured elements
            } else if (this.currentStreamCallback) {
              // For normal message and thinking, stream to user
              this.currentStreamCallback(contentStr);
            }

            // Note: Don't complete on partial=false here
            // The command completion should be handled by the 'result' message
            // which is the definitive end-of-response signal
          }
          break;

        case 'error':
          console.error('[ClaudePersistent] Error from Claude:', message.content);
          this.completeCurrentCommand(false, typeof message.content === 'string' ? message.content : 'Unknown error from Claude');
          break;

        case 'usage':
          // Usage info, can be logged or ignored
          if (message.usage) {
            console.log(`[ClaudePersistent] Usage: ${message.usage.input_tokens} in / ${message.usage.output_tokens} out`);
          }
          break;

        case 'system':
          // System messages (e.g., init)
          if (message.subtype === 'init' && !this.acknowledgedModel && typeof message.model === 'string' && message.model.trim()) {
            this.reportedModel = message.model;
          }
          if (message.subtype === 'init' && message.session_id) {
            const creation = this.nativeCreation;
            if (creation) {
              this.nativeCreation = undefined;
              this.nativeObservation = this.nativeObservation.then(async () => {
                if (message.session_id !== creation.sessionId || message.cwd !== creation.cwd) await this.reportNativeCaptureFailure();
                else await this.nativeObserver?.({ ...creation, confirmed: true });
              });
              // Retain the rejected promise for lifecycle fencing without an unhandled rejection.
              void this.nativeObservation.catch(() => {});
            }
            console.log(`[ClaudePersistent] Session initialized: ${message.session_id}`);
            this.sessionId = message.session_id;
            this.saveSessionId(message.session_id);
          } else if (message.subtype === 'task_notification') {
            // Claude Code 2.x: a background task reached a terminal state.
            // This event is independent of any in-flight command, so it is
            // surfaced via the hooks event bus rather than per-command callbacks.
            if (this.lifecycleHooks && message.task_id && message.status && message.summary !== undefined) {
              console.log(`[ClaudePersistent] Background task ${message.task_id} ${message.status}`);
              claudeCodeHooks.notifyTaskNotification({
                taskId: message.task_id,
                status: message.status,
                summary: message.summary,
                outputFile: message.output_file || '',
                threadId: this.threadId,
                sessionId: this.sessionId || undefined,
              }).catch((err) => {
                console.error('[ClaudePersistent] Failed to emit task notification:', err);
              });
            }
          }
          break;

        case 'stream_event':
          this.handleStreamEvent(message);
          break;

        case 'result':
          // Result messages contain the final response and completion status
          console.log(`[ClaudePersistent] Result received, subtype=${message.subtype}, has result=${!!message.result}, has error=${message.is_error}`);
          console.log(`[ClaudePersistent] Result message FULL: ${JSON.stringify(message)}`);

          // NOTE: Do NOT send message.result to stream callback here!
          // The result content has already been sent via 'assistant' messages (type: 'text' blocks)
          // Sending it again would cause duplicate display in the UI

          // Only complete if we're not waiting for user input
          // The command completion should happen after all content is processed
          if (!this.isWaitingForInput) {
            // Complete the command with success or error based on is_error flag
            if (message.is_error) {
              // Check for session-not-found error in the errors array first
              const sessionError = message.errors?.find(e =>
                e.includes('No conversation found') || e.includes('session')
              );
              if (sessionError) {
                const errorMsg = '❌ Session not found. The previous session may have expired or been deleted.\n\n' +
                  'To start a fresh session, use the /clear command.';
                this.isSessionError = true; // Prevent auto-restart on session errors
                this.isStopping = true; // Treat as intentional stop to suppress close-handler reject
                if (this.delegationWorker && !this.currentObjectiveDispatched) {
                  this.sessionResumeFailure = true;
                }

                if (this.currentCommandReject) {
                  // Normal path: command was already shifted and is being processed
                  this.completeCurrentCommand(false, errorMsg);
                } else if (this.commandQueue.length > 0) {
                  // Race condition path: process exited before processQueue could shift the command
                  console.log('[ClaudePersistent] Session error before command was dequeued - rejecting from queue');
                  const pendingCmd = this.commandQueue.shift();
                  if (pendingCmd) {
                    pendingCmd.reject(new Error(errorMsg));
                  }
                }
              } else {
                this.completeCurrentCommand(false, message.result || 'Command failed');
              }
            } else {
              if (!message.parent_tool_use_id && !this.currentAssistantTextSeen && typeof message.result === 'string') {
                this.currentDisplayTextCallback?.(message.result);
              }
              this.completeCurrentCommand(true);
            }
          } else {
            console.log('[ClaudePersistent] Result received but waiting for input, not completing yet');
          }
          break;

        case 'assistant':
          if (!message.parent_tool_use_id && typeof message.message?.model === 'string' && message.message.model.trim()
            && (!this.acknowledgedModel || (this.isProcessing && this.turnLedger.foreground !== this.modelSelectionForeground))) {
            this.reportedModel = message.message.model;
          }
          // Assistant messages contain the actual response content
          // They can be partial (streaming) or complete
          // partial=true: streaming chunk, partial=false or undefined: complete message
          const isPartial = message.partial === true;
          console.log(`[ClaudePersistent] Assistant message, partial=${isPartial}`);

          // Check for tool_use in the nested message.content array
          const contentBlocks = message.message?.content || (Array.isArray(message.content) ? message.content : null);
          if (contentBlocks && contentBlocks.length > 0) {
            for (const block of contentBlocks) {
              if (block.type === 'tool_use') {
                console.log(`[ClaudePersistent] Tool use detected: ${block.name}, id=${block.id}`);

                // Handle plan mode transitions
                if (block.name === 'EnterPlanMode') {
                  console.log('[ClaudePersistent] Entering plan mode - buffering plan content');
                  this.isInPlanMode = true;
                  this.planModeBuffer = [];
                  // Do not forward EnterPlanMode as a tool_use card to the user
                  break;
                }

                if (block.name === 'ExitPlanMode') {
                  console.log('[ClaudePersistent] Exiting plan mode - flushing plan content');
                  this.isInPlanMode = false;
                  const planContent = this.planModeBuffer.join('');
                  this.planModeBuffer = [];
                  if (planContent.trim() && this.currentPlanModeCallback) {
                    this.currentPlanModeCallback(planContent);
                  }
                  // Do not forward ExitPlanMode as a tool_use card to the user
                  break;
                }

                // Send structured tool use event if callback is available
                this.activityTracker.emitTool(block.name || 'unknown', block.input || {});
                if (this.currentToolUseCallback) {
                  this.currentToolUseCallback({
                    name: block.name || 'unknown',
                    id: block.id || 'unknown',
                    input: block.input || {}
                  });
                }

                // Note: We no longer send text-based tool use separators.
                // Tool use is now communicated via structured events (onToolUse callback)
                // which are converted to Feishu Card 2.0 elements by the router.

                // NOTE: Do NOT emit tool:afterExecution hook here!
                // tool_use is just a REQUEST to execute the tool, not the actual execution result.
                // The tool will be executed by Claude CLI, and we'll receive the result in a 'user' message
                // with tool_result content. We should emit the hook when we receive tool_result.
              } else if (block.type === 'text' && block.text) {
                this.emitText(this.unstreamedText(message, block.text), !message.parent_tool_use_id);
              } else if (block.type === 'redacted_thinking') {
                // Handle redacted thinking blocks (Claude 3.7 Sonnet, Gemini models)
                console.log('[ClaudePersistent] Redacted thinking block detected in assistant message');

                // Store the encrypted content for API continuity
                // This is critical - the encrypted block must be preserved for multi-turn conversations
                if (block.redacted_thinking) {
                  // Store marker in output buffer for debugging (truncated)
                  const preview = block.redacted_thinking.substring(0, 20);
                  this.currentOutputBuffer.push(`[REDACTED_THINKING:${preview}...]`);
                  console.log(`[ClaudePersistent] Stored redacted thinking (${block.redacted_thinking.length} chars)`);
                }

                // Trigger structured notification callback instead of text stream
                if (this.currentRedactedThinkingCallback) {
                  this.currentRedactedThinkingCallback();
                }
              }
            }
          }

          // Also handle simple string content (fallback)
          if (typeof message.content === 'string' && message.content) {
            // The legacy interactive detector also matches ordinary prose such as
            // headings. Only an explicit foreground prompt requires unattended input.
            const unattended = this.currentUnattendedInputRequired;
            const explicitPrompt = unattended && !message.parent_tool_use_id && !message.partial && !message.message?.stop_reason
              && this.isExplicitInputPrompt(message.content);
            this.currentOutputBuffer.push(message.content);
            if (!explicitPrompt) {
              this.currentStreamCallback?.(message.content);
              if (!message.parent_tool_use_id) this.currentDisplayTextCallback?.(message.content);
            }
            if (!unattended || explicitPrompt) this.startInputDetectionTimer(message.content);
            else clearTimeout(this.inputDetectionTimer);
          }

          // Check if this is the final message (stop_reason indicates completion)
          const isComplete = message.message?.stop_reason !== null && message.message?.stop_reason !== undefined;
          if (isComplete) {
            console.log(`[ClaudePersistent] Assistant message complete, stop_reason=${message.message?.stop_reason}`);
          }
          break;

        case 'user':
          // User messages can contain tool_result blocks - need to process these
          const userTimestamp = new Date().toISOString();
          console.log(`[ClaudePersistent] User message at ${userTimestamp}, checking for tool_result...`);

          // Check if this message contains tool results
          const userContentBlocks = message.message?.content || (Array.isArray(message.content) ? message.content : null);
          if (userContentBlocks && Array.isArray(userContentBlocks)) {
            for (const block of userContentBlocks) {
              if (block.type === 'tool_result') {
                const isError = block.is_error === true;
                const resultText = toolResultText(block.content);
                // tool_use_id lives on block.tool_use_id in tool_result blocks (not block.id)
                const toolUseId = (block as any).tool_use_id || (block as any).id || '';
                console.log(`[ClaudePersistent] Tool result received: tool_use_id=${toolUseId}, is_error=${isError}`);

                // ExitPlanMode returns is_error=true with content "Exit plan mode?" when Claude Code
                // requires user confirmation before exiting plan mode. This is a normal internal state
                // transition, not a user-facing error — skip emitting it as a tool result card.
                if (isError && /exit plan mode\??/i.test(resultText)) {
                  console.log('[ClaudePersistent] Suppressing ExitPlanMode pseudo-error tool result');
                  continue;
                }

                // Send structured tool result event if callback is available
                if (this.currentToolResultCallback) {
                  this.currentToolResultCallback({
                    tool_use_id: toolUseId,
                    content: resultText || '(no content)',
                    is_error: isError
                  });
                }

                // Note: We no longer send text-based tool result messages.
                // Tool results are now communicated via structured events (onToolResult callback)
                // which are converted to Feishu Card 2.0 elements by the router.

                // Emit hook for tool execution completion (this is the ACTUAL execution result)
                // Note: We don't have the original tool name here, but we have the tool_use_id
                if (this.lifecycleHooks && !this.currentScheduleManagement) claudeCodeHooks.notifyToolExecuted(
                  {
                    toolName: toolUseId || 'unknown', // Use tool_use_id as identifier
                    params: {}, // Original params not available in tool_result
                    timestamp: Date.now(),
                    taskId: this.currentTaskId || undefined,
                  },
                  {
                    success: !isError,
                    result: resultText,
                    error: isError ? (resultText || 'Tool execution failed') : undefined,
                    duration: 0, // Duration not available
                  }
                );
              }
            }
          }
          break;

        default:
          // Log unknown message types for debugging
          console.log('[ClaudePersistent] Unknown message type:', (message as { type: string }).type, 'Full message:', JSON.stringify(message).substring(0, 200));
      }
    } catch (error) {
      // Not valid JSON, treat as plain text output
      this.currentOutputBuffer.push(line);
      if (this.currentStreamCallback) {
        this.currentStreamCallback(line + '\n');
      }
    }
  }

  /**
   * Start a timer to detect if user input is requested
   * If no new output arrives within the timeout, check if the last output contains input request patterns
   */
  private startInputDetectionTimer(content: string): void {
    // Clear any existing timer
    if (this.inputDetectionTimer) {
      clearTimeout(this.inputDetectionTimer);
    }

    this.lastOutputTime = Date.now();

    // Set a timer to check for input request after a short delay
    this.inputDetectionTimer = setTimeout(() => {
      if (this.isWaitingForInput || !this.isProcessing) {
        return;
      }

      const output = this.currentUnattendedInputRequired ? content : this.currentOutputBuffer.join('');
      if (this.isInputRequest(output)) {
        console.log('[ClaudePersistent] Detected input request in output');
        this.handleInputRequest(output);
      }
    }, 2000); // 2 second delay to wait for more output
  }

  /**
   * Handle input request by notifying user and waiting for response
   */
  private async handleInputRequest(output: string): Promise<void> {
    // Extract the last line or prompt from output
    const lines = output.trim().split('\n');
    const lastLine = lines[lines.length - 1] || 'Please provide your response';

    // Pause processing state
    this.isWaitingForInput = true;

    // Notify through hooks
    const generation = this.inputGeneration;
    const userInput = await this.requestInteractiveInput(lastLine);
    if (generation !== this.inputGeneration) return;

    if (userInput !== null) {
      this.sendInput(userInput);
    } else {
      // User cancelled or timed out
      console.log('[ClaudePersistent] Input request cancelled or timed out');
      this.isWaitingForInput = false;
    }
  }

  private isExplicitInputPrompt(content: string): boolean {
    const lastLine = content.trim().split('\n').at(-1)?.trim() ?? '';
    return /(?:\(y\/n\??\)|\[y\/n\])[?:]?$/i.test(lastLine)
      || /^(?:press enter to continue|type 'yes' to continue|waiting for your (?:response|input))[.:?]*$/i.test(lastLine);
  }

  /**
   * Check if the output indicates a request for user input
   * This detects patterns like "Press Enter to continue", "(y/n)", etc.
   */
  private isInputRequest(output: string): boolean {
    const inputPatterns = [
      /\(y\/n\?*\)/i,                    // (y/n) or (y/n?)
      /\[y\/n\]/i,                       // [y/n]
      /press enter to continue/i,       // Press Enter to continue
      /type 'yes' to continue/i,        // Type 'yes' to continue
      /waiting for your (response|input)/i, // Waiting for response/input
      /please confirm/i,                // Please confirm
      /do you want to/i,                // Do you want to...
      /would you like to/i,             // Would you like to...
      />\s*$/,                          // Prompt ending with >
      /:\s*$/,                          // Prompt ending with :
    ];

    return inputPatterns.some(pattern => pattern.test(output));
  }

  /**
   * Request user input through hooks
   * Returns a promise that resolves when user provides input via sendInput()
   */
  private async requestInteractiveInput(prompt: string): Promise<string | null> {
    if (this.currentUnattendedInputRequired) {
      this.isWaitingForInput = false;
      this.currentUnattendedInputRequired();
      return null;
    }
    console.log('[ClaudePersistent] Requesting interactive input:', prompt);
    this.isWaitingForInput = true;

    // Emit hook to notify user (fire and forget)
    if (this.lifecycleHooks && !this.currentScheduleManagement) claudeCodeHooks.requestUserInput({
      prompt,
      type: 'text',
      timeout: 300000, // 5 minutes timeout for input
    }).catch(() => {
      // Ignore errors from notification
    });
    else this.currentStreamCallback?.(`\n${prompt}\n`);

    // Wait for input via sendInput() or timeout
    const generation = this.inputGeneration;
    return new Promise((resolve) => {
      const waiter = { finish: (input: string | null) => {
        if (!this.inputWaiters.delete(waiter)) return;
        clearTimeout(timer);
        if (generation === this.inputGeneration) this.isWaitingForInput = false;
        resolve(input);
      } };
      const timer = setTimeout(() => waiter.finish(null), 300000);
      this.inputWaiters.add(waiter);
    });
  }

  getSteerTarget(): string | undefined {
    const target = this.steerTarget, child = this.claudeProcess, ledger = this.turnLedger;
    if (!target || !child || child !== target.child || child.killed || child.exitCode != null
      || !child.stdin?.writable || child.stdin.destroyed || child.stdin.writableEnded
      || this.addition || this.isDestroyed || this.isStarting || this.hasUncertainShutdown()
      || !this.isProcessing || !this.currentObjectiveDispatched || !this.approvalTurnActive
      || this.abortOperation || this.hasPendingCancellation() || this.isWaitingInput()
      || this.settingsBlocked || this.modelChange || this.scheduleCleanupHost || this.reviewedCleanupActive
      || this.nativeScheduleOperations || this.sessionSchedules?.busy || this.sessionSchedules?.requiresSingleForegroundInput
      || this.sessionSchedules?.hasPendingMutation || this.hasPendingScheduleMutation()
      || !ledger.supported(child.pid) || this.sessionId !== ledger.session || !ledger.foreground
      || ledger.inputs.size !== 1 || ledger.active !== ledger.foreground) return;
    const turn = ledger.turns.get(ledger.foreground);
    if (!turn?.started || turn.result || turn.terminal || this.scheduleHostOwnership().exists()) return;
    return target.token;
  }

  async steerTurn(target: string, text: string): Promise<'submitted' | 'unavailable' | 'unknown'> {
    if (!target || typeof text !== 'string' || !text.trim() || text.trimStart().startsWith('/')
      || this.getSteerTarget() !== target) return 'unavailable';
    const stream = this.steerTarget!.child.stdin!;
    const uuid = randomUUID();
    const frame: ClaudeInputMessage = { type: 'user', uuid, message: { role: 'user', content: text } };
    // Install both identities before writing. A write callback confirms transport only.
    const addition = {};
    this.addition = addition;
    this.turnLedger.dispatched(uuid, true, true);
    return new Promise(resolve => {
      const finish = (error?: Error | null) => {
        clearTimeout(timer);
        if (error && this.addition === addition) this.failUnsettledAddition();
        resolve(error ? 'unknown' : 'submitted');
      };
      const timer = setTimeout(() => finish(new Error('Claude input write timed out.')), 5_000);
      try { stream.write(JSON.stringify(frame) + '\n', finish); }
      catch { finish(new Error('Claude input write failed.')); }
    });
  }

  /** One result may cover both inputs, or each may have a separate native turn.
   * Never release the foreground on a result without every matching terminal. */
  private observeAddition(frame: Record<string, any>): boolean {
    const state = this.addition!, ledger = this.turnLedger;
    if (frame.type !== 'result' && frame.type !== 'command_lifecycle') return false;
    if (frame.parent_tool_use_id) return true;
    if (frame.type === 'result') {
      if (!ledger.ownsLineage(frame)) return true;
      if (frame.is_error || typeof frame.subtype === 'string' && frame.subtype.startsWith('error')) {
        state.failure ??= typeof frame.result === 'string' && frame.result || 'Claude command failed.';
      } else if (!this.currentAssistantTextSeen && typeof frame.result === 'string') {
        this.emitText(frame.result);
      }
      if ([...ledger.inputs].some(id => !ledger.turns.get(id)?.result)) {
        state.separateReply = this.currentAssistantTextSeen;
        this.currentAssistantTextSeen = false;
      }
    } else {
      if (!ledger.inputs.has(frame.command_uuid)) return true;
      if (['cancelled', 'discarded', 'refused'].includes(frame.state)) state.failure ??= 'Claude did not complete all foreground inputs.';
    }
    const pending = [...ledger.inputs].filter(id => !ledger.settled(id)).map(id => ledger.turns.get(id)!);
    if (!pending.length && !this.isWaitingForInput) {
      this.completeCurrentCommand(!state.failure, state.failure);
    } else if (pending.some(turn => turn.result || turn.terminal)
      || (pending.length < ledger.inputs.size && pending.some(turn => !turn.started))) {
      // Bound missing evidence, not the duration of a running second turn.
      state.deadline ??= setTimeout(() => {
        if (this.addition === state) this.failUnsettledAddition();
      }, 15_000);
    } else {
      clearTimeout(state.deadline);
      state.deadline = undefined;
    }
    return true;
  }

  private failUnsettledAddition(): void {
    if (!this.addition) return;
    // A partial write or missing receipt cannot be retried on this host. Keep it
    // fenced until explicit abort or reset confirms process retirement.
    this.shutdownUncertain = true;
    this.turnLedger.invalid = true;
    const error = 'Claude foreground input settlement is unconfirmed. Use /abort or /clear before continuing.';
    for (const command of this.commandQueue.splice(0)) command.resolve({ success: false, error });
    this.completeCurrentCommand(false, error);
  }

  /**
   * Send user input to the Claude process
   * This is called by MessageHandler when user sends a message while waiting for input
   */
  sendInput(input: string): boolean {
    if (this.hasPendingCancellation() || this.abortOperation || this.currentUnattendedInputRequired) return false;
    if (this.pendingApprovals.size > 0) {
      const match = /^(yes|y|approve|accept|no|n|deny|decline|cancel)(?:\s+(\S+))?$/i.exec(input.trim());
      const requestId = match?.[2] ?? (this.pendingApprovals.size === 1 ? this.pendingApprovals.keys().next().value : undefined);
      if (!match || !requestId || !this.pendingApprovals.has(requestId)) {
        this.currentStreamCallback?.(`\nReply yes or no for a single approval, or specify yes <request ID> / no <request ID>:\n${Array.from(this.pendingApprovals, ([id, pending]) => `${id}: ${pending.description}`).join('\n')}\n`);
        return false;
      }
      const action = ['yes', 'y', 'approve', 'accept'].includes(match[1].toLowerCase()) ? 'approve' : 'deny';
      return this.respondToApproval(requestId, action);
    }
    if (!this.claudeProcess || !this.isWaitingForInput) {
      console.log('[ClaudePersistent] Cannot send input - process not running or not waiting for input');
      return false;
    }

    const inputMessage: ClaudeInputMessage = {
      type: 'user',
      message: {
        role: 'user',
        content: input,
      },
    };

    inputMessage.uuid = randomUUID();
    this.turnLedger.dispatched(inputMessage.uuid, true);
    this.sessionSchedules?.foregroundDispatched(inputMessage.uuid, false, input);
    const inputLine = JSON.stringify(inputMessage);
    console.log(`[ClaudePersistent] Sending user input: ${input}`);

    this.claudeProcess.stdin?.write(inputLine + '\n');
    this.isWaitingForInput = false;

    // Notify any waiting callbacks (for requestInteractiveInput)
    for (const waiter of [...this.inputWaiters]) waiter.finish(input);

    return true;
  }

  /**
   * Check if currently waiting for user input
   */
  isWaitingInput(): boolean {
    return this.pendingApprovals.size > 0 || this.isWaitingForInput;
  }

  hasStructuredInput(): boolean {
    return this.pendingApprovals.size > 0;
  }

  /**
   * Complete the current command
   */
  private completeCurrentCommand(success: boolean, errorMessage?: string): void {
    if (this.addition && !this.shutdownUncertain && ![...this.turnLedger.inputs].every(id => this.turnLedger.settled(id))) {
      this.failUnsettledAddition();
      return;
    }
    // Guard against double completion
    if (!this.currentCommandResolve && !this.currentCommandReject) {
      console.log('[ClaudePersistent] Command already completed, ignoring duplicate completion');
      return;
    }

    if (this.currentTimeoutTimer) {
      clearTimeout(this.currentTimeoutTimer);
      this.currentTimeoutTimer = undefined;
    }

    const output = this.currentOutputBuffer.join('');
    console.log(`[ClaudePersistent] Completing command, success=${success}, output length=${output.length}, output preview: ${output.substring(0, 100)}...`);

    // Emit task completion hooks
    if (this.lifecycleHooks && !this.currentScheduleManagement && this.currentTaskId) {
      const endTime = Date.now();
      const duration = endTime - this.currentTaskStartTime;

      if (success) {
        claudeCodeHooks.notifyTaskCompleted(
          {
            taskId: this.currentTaskId,
            description: '', // Will be populated from queue if needed
            workingDirectory: this.currentWorkingDirectory,
            sessionId: this.sessionId || undefined,
            startTime: this.currentTaskStartTime,
          },
          {
            success: true,
            output: output.trim(),
            endTime,
            duration,
          }
        );
      } else {
        claudeCodeHooks.notifyTaskFailed(
          {
            taskId: this.currentTaskId,
            description: '',
            workingDirectory: this.currentWorkingDirectory,
            sessionId: this.sessionId || undefined,
            startTime: this.currentTaskStartTime,
          },
          new Error(errorMessage || 'Command failed')
        );
      }
    }

    if (success && this.currentCommandResolve) {
      // Get session abbreviation (last 8 characters of session ID)
      const sessionAbbr = this.sessionId ? this.sessionId.slice(-8) : undefined;
      this.currentCommandResolve({
        success: true,
        output: output.trim(),
        sessionAbbr,
      });
    } else if (this.currentCommandReject) {
      this.currentCommandReject(new Error(errorMessage || 'Command failed'));
    }

    this.resetCurrentCommand();

    // Process next command in queue
    this.isProcessing = false;
    this.turnLedger.changed();
    this.processQueue();
  }

  /**
   * Reset current command state
   */
  private resetCurrentCommand(): void {
    this.steerTarget = undefined;
    clearTimeout(this.addition?.deadline);
    this.addition = undefined;
    // Local errors and timeouts may have no native result frame. Release this
    // turn's scheduling reservations before the handler waits for their drain.
    this.sessionSchedules?.foregroundEnded();
    this.cancelInputWaiters();
    this.currentScheduleManagement = false;
    this.clearApprovals('Task is no longer active');
    this.currentOutputBuffer = [];
    this.currentObjectiveDispatched = false;
    this.currentHostScheduleSession = undefined;
    this.textStreams.clear();
    this.currentStreamCallback = undefined;
    this.currentDisplayTextCallback = undefined;
    this.currentToolUseCallback = undefined;
    this.currentToolResultCallback = undefined;
    this.currentRedactedThinkingCallback = undefined;
    this.currentPlanModeCallback = undefined;
    this.currentCommandResolve = undefined;
    this.currentCommandReject = undefined;
    this.activityTracker.reset();
    this.activityTracker.setCallback(undefined);
    if (this.currentTimeoutTimer) {
      clearTimeout(this.currentTimeoutTimer);
      this.currentTimeoutTimer = undefined;
    }
    if (this.inputDetectionTimer) {
      clearTimeout(this.inputDetectionTimer);
      this.inputDetectionTimer = undefined;
    }
    this.isWaitingForInput = false;
    this.isInPlanMode = false;
    this.planModeBuffer = [];
    // Note: currentTaskId and currentTaskStartTime are cleared separately after hooks
  }

  /**
   * Process the command queue
   */
  private async processQueue(): Promise<void> {
    if (this.settingsBlocked) {
      for (const command of this.commandQueue.splice(0)) command.resolve({ success: false,
        error: 'Native settings are unconfirmed. Execution is blocked; use explicit context recovery.' });
      return;
    }
    const cleanup = this.cleanupAdmission() && this.commandQueue[0]?.options.nativeScheduleManagement;
    if (this.isDestroyed || this.modelChange || ((this.abortOperation || this.hasPendingCancellation()) && !cleanup) || this.hasUncertainShutdown() || this.isProcessing || this.isStarting || this.sessionSchedules?.busy || this.commandQueue.length === 0) {
      return;
    }
    if (this.turnLedger.supported(this.claudeProcess?.pid) && this.turnLedger.foreground
      && !this.turnLedger.settled(this.turnLedger.foreground)) return;

    const epoch = this.commandEpoch;
    // Expired management work must not start a replacement host.
    while (this.commandQueue[0]?.options.nativeScheduleCurrent && !this.commandQueue[0].options.nativeScheduleCurrent!()) {
      this.commandQueue.shift()!.resolve({ success: false, error: 'Native schedule management authorization expired before dispatch.' });
    }
    if (!this.commandQueue.length) return;
    const pinned = this.commandQueue[0].options.hostScheduleSessionId;
    if (pinned !== undefined) {
      try { this.checkHostScheduleSession(pinned); }
      catch (error) {
        this.commandQueue.shift()!.resolve({ success: false, error: (error as Error).message });
        void this.processQueue(); return;
      }
    }
    // Ensure process is running
    if (!this.claudeProcess) {
      try {
        await this.startProcess();
      } catch (error) {
        if (epoch !== this.commandEpoch) return;
        // Failed to start process (e.g., working directory doesn't exist)
        // Return error result to caller without crashing the process
        const errorMessage = error instanceof Error ? error.message : String(error);
        console.error('[ClaudePersistent] Failed to start process:', errorMessage);

        // Get the current command from queue and return error
        const command = this.commandQueue.shift();
        if (command) {
          command.resolve({
            success: false,
            error: errorMessage,
          });
        }

        // Reset state and continue processing queue
        this.isStarting = false;
        this.processQueue();
      }
      return;
    }

    const verifyOrdinaryHost = pinned !== undefined && !this.scheduleGuardRequired;
    if (!this.delegationWorker && (verifyOrdinaryHost || this.scheduleGuardRequired && !this.scheduleHooksReady)) {
      // Initialize callback hooks once per native process before its first model turn.
      this.isStarting = true;
      try {
        await this.listModels();
        if (!this.scheduleHooksReady) throw new Error('Native scheduling hooks are not initialized.');
        if (verifyOrdinaryHost) {
          await this.readScheduleHookPolicy();
          this.scheduleGuardRequired = true;
        }
      } catch {
        if (epoch !== this.commandEpoch) return;
        const failed = this.commandQueue.shift();
        // A resumed native scheduler can fire before a later command. If hook
        // registration or policy validation failed, retire that process before
        // returning an error so no restored job can run without ownership.
        await this.stopProcess().catch(() => {});
        failed?.resolve({ success: false, error: 'Native managed-tool initialization failed.' });
        return;
      } finally { this.isStarting = false; }
    }
    if (epoch !== this.commandEpoch || this.modelChange || ((this.abortOperation || this.hasPendingCancellation()) && !cleanup) || this.hasUncertainShutdown() || this.sessionSchedules?.busy) return;
    const command = this.commandQueue.shift();
    if (!command) {
      return;
    }
    if (command.options.nativeScheduleCurrent && !command.options.nativeScheduleCurrent()) {
      command.resolve({ success: false, error: 'Native schedule management authorization expired before dispatch.' });
      void this.processQueue();
      return;
    }

    try {
      if (command.options.hostScheduleSessionId !== undefined) this.checkHostScheduleSession(command.options.hostScheduleSessionId);
      command.prompt = command.options.resolvePrompt?.(this.sessionId) ?? command.prompt;
    } catch (error) {
      command.resolve({ success: false, error: (error as Error).message });
      void this.processQueue(); return;
    }
    this.isProcessing = true;
    this.currentHostScheduleSession = command.options.hostScheduleSessionId;
    this.currentScheduleManagement = command.options.nativeScheduleManagement === true;
    this.currentStreamCallback = command.options.onStream;
    this.currentAssistantTextSeen = false;
    this.currentDisplayTextCallback = text => {
      this.currentAssistantTextSeen ||= !!text;
      command.options.onDisplayText?.(text);
    };
    this.currentStructuredCallback = command.options.onStructuredContent;
    this.currentToolUseCallback = command.options.onToolUse;
    this.currentToolResultCallback = command.options.onToolResult;
    this.currentRedactedThinkingCallback = command.options.onRedactedThinking;
    this.currentPlanModeCallback = command.options.onPlanMode;
    const unattended = command.options.onUnattendedInputRequired;
    let reported = false;
    this.currentUnattendedInputRequired = unattended && (() => {
      if (reported) return;
      reported = true;
      try { unattended(); }
      catch { console.error('[ClaudePersistent] Scheduled input failure callback threw.'); }
    });
    this.currentApprovalRequestCallback = command.options.onApprovalRequest;
    this.currentApprovalResolvedCallback = command.options.onApprovalResolved;
    this.activityTracker.setCallback(command.options.onActivity);
    this.activityTracker.reset();
    this.approvalTurnActive = true;
    this.currentCommandResolve = command.resolve;
    this.currentCommandReject = command.reject;

    // Reset output buffer: Claude Code 2.x can emit autonomous turns while
    // idle (e.g. reacting to a background task completion). That text lands
    // in the buffer but its trailing result hits the duplicate-completion
    // guard, which returns early without clearing it — so without this reset
    // the stale text would leak into this command's final output.
    this.currentOutputBuffer = [];
    this.textStreams.clear();

    // Reset structured content collection
    this.structuredContentBlocks = [];

    // Reset plan mode state
    this.isInPlanMode = false;
    this.planModeBuffer = [];

    // Generate task ID and track start time for hooks
    this.currentTaskId = `task_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
    this.currentTaskStartTime = Date.now();

    // Emit task started hook
    if (this.lifecycleHooks && !this.currentScheduleManagement) claudeCodeHooks.notifyTaskStarted({
      taskId: this.currentTaskId,
      description: command.prompt,
      workingDirectory: this.currentWorkingDirectory,
      sessionId: this.sessionId || undefined,
      startTime: this.currentTaskStartTime,
    });

    // Set timeout (only if explicitly requested via options.timeout)
    // Note: We don't set a default timeout because it can cause state inconsistency
    // - the executor times out but Claude process keeps running
    // Users can cancel long-running tasks with /abort
    if (command.options.timeout) {
      this.currentTimeoutTimer = setTimeout(() => {
        console.error('[ClaudePersistent] Command timeout');
        this.completeCurrentCommand(false, 'Execution timeout exceeded');
      }, command.options.timeout);
    }

    let content: any = command.prompt;
    if (command.options.attachments && command.options.attachments.length > 0) {
      const blocks: any[] = [];
      if (command.prompt) {
        blocks.push({ type: 'text', text: command.prompt });
      }
      for (const attachment of command.options.attachments) {
        if (attachment.type === 'image') {
          blocks.push({
            type: 'image',
            source: {
              type: 'base64',
              media_type: attachment.mimeType,
              data: attachment.data,
            }
          });
        }
      }
      if (blocks.length > 0) {
        content = blocks;
      } else if (!command.prompt) {
         content = ''; // Fallback for safety
      }
    }

    // Send the command
    const inputMessage: ClaudeInputMessage = {
      type: 'user',
      message: {
        role: 'user',
        content,
      },
      ...(command.isSlashCommand ? { isSlashCommand: true } : {}),
    };

    inputMessage.uuid = randomUUID();
    this.turnLedger.dispatched(inputMessage.uuid);
    if (!this.delegationWorker && !command.isSlashCommand && !command.prompt.trimStart().startsWith('/')
      && !this.currentScheduleManagement && !command.options.nativeScheduleCurrent
      && this.currentHostScheduleSession === undefined && !this.currentUnattendedInputRequired) {
      this.steerTarget = { token: randomUUID(), child: this.claudeProcess };
    }
    this.sessionSchedules?.foregroundDispatched(inputMessage.uuid, command.options.nativeScheduleManagement,
      typeof content === 'string' && !command.isSlashCommand ? content : undefined, command.options.hostScheduleSessionId);
    const inputLine = JSON.stringify(inputMessage);
    console.log(`[ClaudePersistent] Sending command${command.isSlashCommand ? ' (slash)' : ''}: ${command.prompt.substring(0, 100)}...`);

    this.currentObjectiveDispatched = true;
    this.claudeProcess.stdin?.write(inputLine + '\n');
  }

  /**
   * Execute a command through the persistent Claude process
   */
  async execute(
    prompt: string,
    options: PersistentClaudeOptions = {}
  ): Promise<PersistentClaudeResult> {
    if (this.settingsBlocked) throw new Error('Native settings are unconfirmed. Execution is blocked; use explicit context recovery.');
    if (this.isDestroyed) return { success: false, error: 'Executor has been destroyed' };
    if (this.modelChange) return { success: false, error: 'Native model change is pending or unconfirmed. Retry /model after its reply, or use /clear (session-only schedules will be lost).' };
    if (((this.abortOperation || this.hasPendingCancellation()) && !(this.cleanupAdmission() && options.nativeScheduleManagement && options.nativeScheduleCurrent?.()))
      || this.hasUncertainShutdown() || ((this.scheduleCleanupHost || this.reviewedCleanupActive) && !options.nativeScheduleManagement)) {
      return { success: false, error: 'Native cleanup is still pending. Retry after cleanup.' };
    }

    try {
      assertWorkingDirectoryExists(this.currentWorkingDirectory);
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }

    return new Promise((resolve, reject) => {
      // Add to queue
      this.commandQueue.push({
        prompt,
        options,
        resolve,
        reject,
      });

      // Try to process queue
      this.processQueue();
    });
  }

  /**
   * Interrupt a verified native foreground, or retain the legacy stop path for unsupported/startup hosts.
   * A retained cancellation owns its unresolved evidence until retry or explicit destructive reset.
   */
  abort(): Promise<boolean> {
    if (this.abortOperation) return this.abortOperation;
    const occurrence = this.abortNativeScheduledOccurrence();
    if (occurrence) return occurrence;
    const operation = Promise.resolve().then(() => this.abortCurrent());
    this.abortOperation = operation;
    void operation.finally(() => { if (this.abortOperation === operation) this.abortOperation = undefined; }).catch(() => {});
    return operation;
  }

  hasActiveNativeScheduledOccurrence(): boolean {
    return !!this.scheduledInterrupt || (!!this.sessionSchedules?.busy && !this.isProcessing && !this.retainedAbort);
  }

  abortNativeScheduledOccurrence(): Promise<boolean> | undefined {
    if (!this.hasActiveNativeScheduledOccurrence()) return;
    if (this.modelChange) return Promise.reject(new Error('Native model change is pending or unconfirmed. Wait for its reply before interrupting a scheduled occurrence.'));
    if (this.abortOperation) return this.scheduledInterrupt ? this.abortOperation : undefined;
    let stop = this.scheduledInterrupt;
    const retry = !!stop;
    if (!stop) {
      const child = this.claudeProcess, session = this.sessionId;
      if (!child || !session || this.isProcessing || this.isStarting || this.delegationWorker || this.isDestroyed
        || this.hasUncertainShutdown() || this.turnLedger.session !== session) {
        return Promise.reject(new Error('Cannot verify the active scheduled occurrence on the original Claude host. Retry after its state settles.'));
      }
      const target = this.sessionSchedules!.captureInterruptTarget(session);
      if (!target) return Promise.resolve(false);
      if (!child.stdin?.writable || !this.turnLedger.canInterruptSchedule(target.ids, child.pid)) {
        return Promise.reject(new Error('Claude cannot safely target this scheduled occurrence. Wait for it to finish.'));
      }
      stop = { child, session, target, requestId: `interrupt-${randomUUID()}` };
      this.scheduledInterrupt = stop;
    }
    const operation = this.settleScheduledInterrupt(stop, retry);
    this.abortOperation = operation;
    void operation.finally(() => {
      if (this.abortOperation === operation) this.abortOperation = undefined;
      void this.processQueue();
    }).catch(() => {});
    return operation;
  }

  private async settleScheduledInterrupt(stop: ScheduledInterrupt, retry: boolean): Promise<boolean> {
    const ledger = this.turnLedger;
    const current = () => this.scheduledInterrupt === stop && this.claudeProcess === stop.child
      && this.sessionId === stop.session && ledger.session === stop.session && ledger.supported(stop.child.pid)
      && !this.isDestroyed && !this.hasUncertainShutdown();
    // Exact receipt ownership survives a timeout. An explicit retry joins the same request
    // even if a later wake is already running; it never writes another interrupt.
    if (!retry) {
      try {
        stop.child.stdin!.write(JSON.stringify({ type: 'control_request', request_id: stop.requestId,
          request: { subtype: 'interrupt', for_user_message_uuids: stop.target.ids } }) + '\n');
      } catch {
        this.scheduledInterrupt = undefined;
        throw new Error('Could not send the scoped Claude interrupt. Retry /abort while the occurrence is running.');
      }
    }
    await ledger.wait(() => !current() || !!stop.receipt && (stop.receipt !== 'stopped' || !!stop.target.outcome()),
      15_000, 'Native scheduled occurrence interruption');
    if (!current()) throw new Error('Scheduled interruption lost its original Claude host or session. Inspect the thread before retrying.');
    this.scheduledInterrupt = undefined;
    if (stop.receipt === 'rejected') throw new Error('Claude rejected the scheduled interrupt. Retry /abort while the occurrence is running.');
    if (stop.receipt === 'invalid' || stop.target.outcome() === 'ambiguous') {
      throw new Error('Claude returned unconfirmed scheduled interruption evidence. Check the occurrence result.');
    }
    const interrupted = stop.receipt === 'stopped' && stop.target.outcome() === 'cancelled';
    this.lastAbortMessage = interrupted ? 'Current scheduled occurrence interrupted. The Claude host and future schedules were retained.' : undefined;
    return interrupted;
  }

  private async abortCurrent(): Promise<boolean> {
    if (this.modelChange) throw new Error('Native model change is pending or unconfirmed. /abort cannot cancel a settings request; wait for its reply or explicitly /clear (session-only schedules will be lost).');
    if (this.retainedAbort || (this.preservesProcessOnAbort() && (this.isProcessing || this.isWaitingInput() || this.sessionSchedules?.hasPendingMutation))) {
      return this.interruptForeground();
    }
    if (this.preservesProcessOnAbort() && this.commandQueue.length) {
      this.commandEpoch++;
      for (const command of this.commandQueue.splice(0)) command.reject(new Error('Command aborted by user'));
      this.lastAbortMessage = 'Queued foreground work cancelled; Claude and future native schedules retained.';
      return true;
    }
    this.lastAbortMessage = undefined;
    if (!this.isProcessing && !this.isWaitingInput() && !this.isStarting && !this.commandQueue.length && !this.hasUncertainShutdown()) {
      console.log('[ClaudePersistent] No command is currently executing');
      return false;
    }

    this.commandEpoch++;
    const queued = this.commandQueue.splice(0);
    for (const command of queued) command.reject(new Error('Command aborted by user'));

    // If waiting for input, cancel the input request
    if (this.isWaitingForInput) {
      console.log('[ClaudePersistent] Cancelling input request...');
      this.isWaitingForInput = false;
      if (this.inputDetectionTimer) {
        clearTimeout(this.inputDetectionTimer);
        this.inputDetectionTimer = undefined;
      }
    }

    console.log('[ClaudePersistent] Aborting current command...');

    this.denyAllPendingApprovals('Task aborted by user');

    this.notifyForegroundAborted();

    // Mark as intentional stop before rejecting and stopping
    this.isStopping = true;

    // Reject current command if any
    if (this.currentCommandReject) {
      this.currentCommandReject(new Error('Command aborted by user'));
    }

    // Reset command state
    this.resetCurrentCommand();
    this.isProcessing = false;
    this.currentTaskId = null;
    this.currentTaskStartTime = 0;

    // Startup may not have published its child yet. Keep admission fenced until
    // that continuation settles, then stop its owned process with close evidence.
    try {
      if (this.startup) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([this.startup.catch(() => {}), new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('Claude startup cancellation could not be confirmed')), 10000);
          })]);
        } finally { clearTimeout(timer); }
      }
      await this.stopProcess();
      this.lastAbortMessage = 'Current work stopped by closing the Claude host. Session-only native schedules on that host were lost (native retained interruption was unavailable or startup was still pending).';
      this.shutdownUncertain = false;
      this.isStopping = false;
    } catch (error) {
      this.shutdownUncertain = true;
      throw error;
    }

    return true;
  }

  private nativeControl(subtype: string, fields: Record<string, unknown>): Promise<unknown> {
    const child = this.claudeProcess;
    const requestId = `abort-control-${randomUUID()}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pendingControlRequests.delete(requestId); reject(new Error('Native task cleanup acknowledgement timed out.')); }, 10_000);
      this.pendingControlRequests.set(requestId, { timer, resolve, reject });
      try {
        if (!child?.stdin?.writable) throw new Error('Native cancellation host is unavailable.');
        child.stdin.write(JSON.stringify({ type: 'control_request', request_id: requestId, request: { subtype, ...fields } }) + '\n');
      } catch (error) { clearTimeout(timer); this.pendingControlRequests.delete(requestId); reject(error); }
    });
  }

  private notifyForegroundAborted(): void {
    if (this.lifecycleHooks && !this.currentScheduleManagement && this.currentTaskId) {
      claudeCodeHooks.notifyTaskAborted({ taskId: this.currentTaskId, description: '',
        workingDirectory: this.currentWorkingDirectory, sessionId: this.sessionId || undefined,
        startTime: this.currentTaskStartTime }, 'Command aborted by user via /abort');
    }
  }

  private async interruptForeground(): Promise<boolean> {
    let state = this.retainedAbort;
    if (!state) {
      // The added input may still be queued. Target the already started original too.
      const child = this.claudeProcess;
      const id = this.addition ? [...this.turnLedger.inputs].find(input => this.turnLedger.turns.get(input)?.started)
        : this.turnLedger.foreground;
      if (!id || !child) throw new Error('Native foreground identity is unconfirmed; retry /abort or use /clear (session-only schedules will be lost).');
      state = { child, id, inputs: new Set(this.turnLedger.inputs), session: this.turnLedger.session!, ack: false, lease: false,
        cleanup: this.sessionSchedules?.captureCancellation() ?? (async () => {}) };
      this.retainedAbort = state;
      this.commandEpoch++;
      for (const command of this.commandQueue.splice(0)) command.reject(new Error('Command aborted by user'));
      this.denyAllPendingApprovals('Task aborted by user');
      this.notifyForegroundAborted();
      this.currentCommandReject?.(new Error('Command aborted by user'));
      this.resetCurrentCommand(); this.isProcessing = false;
      this.currentTaskId = null; this.currentTaskStartTime = 0;
    }
    const captured = state;
    const current = () => this.retainedAbort === captured && this.claudeProcess === captured.child
      && this.turnLedger.session === captured.session && !this.turnLedger.invalid && !this.isDestroyed && !this.isStopping;
    if (!current()) throw new Error('Native cancellation host identity changed. Use /clear for explicit destructive recovery.');
    await this.turnLedger.wait(() => current() && !!this.turnLedger.turns.get(captured.id)?.started, 15_000, 'Native foreground start identity');
    if (!state.requestId) {
      if (this.turnLedger.steered ? [...state.inputs].every(input => this.turnLedger.settled(input))
        : this.turnLedger.settled(state.id)) state.ack = true; // Never interrupt a later autonomous turn.
      else {
        const additionId = this.turnLedger.additionId;
        if (additionId && state.inputs.has(additionId) && !this.turnLedger.turns.get(additionId)?.started
          && !this.turnLedger.settled(additionId)) {
          // A targeted interrupt alone leaves queued text runnable. Withdraw only this UUID
          // before interrupting. A raced dequeue still needs the interrupt and both terminals.
          void this.nativeControl('cancel_async_message', { message_uuid: additionId }).catch(() => {});
        }
        state.requestId = `interrupt-${randomUUID()}`;
        // Native targeting accepts at most eight UUIDs; oversized lists silently
        // become unscoped interrupts. Target recent lineage but join every input.
        state.child.stdin!.write(JSON.stringify({ type: 'control_request', request_id: state.requestId,
          request: { subtype: 'interrupt', for_user_message_uuids: [...state.inputs].slice(-8) } }) + '\n');
      }
    }
    await this.turnLedger.wait(() => current() && captured.ack && [...captured.inputs].every(id => this.turnLedger.settled(id)), 15_000, 'Native foreground cancellation');
    // A previous failed cleanup may still have a native management turn. Do not overlap or replay it.
    await this.turnLedger.wait(() => current() && !this.isProcessing && !this.sessionSchedules?.busy, 15_000, 'Native cleanup admission');
    if (!state.work) {
      state.lease = true; this.scheduleCleanupHost = state.child;
      state.work = (async () => {
        const lease = () => current() && captured.lease;
        await captured.cleanup(lease);
        await this.turnLedger.wait(() => lease() && !this.isProcessing
          && (!this.turnLedger.foreground || this.turnLedger.settled(this.turnLedger.foreground)), 15_000, 'Native management terminal');
        for (const [id, task] of this.turnLedger.tasks) {
          if (!task.owner || !captured.inputs.has(task.owner) || task.terminal) continue;
          if (!lease()) throw new Error('Native task cleanup lease expired.');
          // Only a snapshot observed after this stop request can prove retirement.
          this.turnLedger.inventory = undefined;
          await this.nativeControl('stop_task', { task_id: id });
          await this.turnLedger.wait(() => lease() && (task.terminal || !!this.turnLedger.inventory && !this.turnLedger.inventory.has(id)), 10_000, 'Owned native task retirement');
        }
      })();
      void state.work.catch(() => {});
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let closed: (() => void) | undefined;
    try {
      await Promise.race([state.work, new Promise<never>((_, reject) => {
        closed = () => reject(new Error('Native cancellation host closed; session-only schedules were lost. Use /clear to recover.'));
        captured.child.once('close', closed);
        timer = setTimeout(() => reject(new Error('Native mutation cleanup remains pending. Retry /abort or use /clear; /clear loses session-only schedules.')), 75_000);
      })]);
      if (!current()) throw new Error('Native cancellation host changed during cleanup.');
      this.retainedAbort = undefined;
      this.lastAbortMessage = 'Current foreground work interrupted. Claude conversation and future native schedules were retained. Already-fired shared-session work may also have been interrupted; native task retirement does not prove all external effects stopped.';
      return true;
    } catch (error) {
      // Keep the handle/catalog and host fenced. Retry only after the previous cleanup unwinds.
      const work = state.work;
      void work?.finally(() => { if (captured.work === work) captured.work = undefined; }).catch(() => {});
      throw error;
    } finally {
      clearTimeout(timer); state.lease = false; this.scheduleCleanupHost = undefined;
      if (closed) captured.child.removeListener('close', closed);
    }
  }

  /** Explicit /clear recovery is destructive; never used as an interrupt timeout fallback. */
  async stopForContextReset(): Promise<void> {
    if (this.abortOperation) throw new Error('Cancellation is still settling; retry /clear after it returns.');
    if (this.startup || this.isStarting) { await this.abort(); return; }
    this.commandEpoch++;
    for (const command of this.commandQueue.splice(0)) command.reject(new Error('Conversation cleared'));
    this.notifyForegroundAborted();
    this.currentCommandReject?.(new Error('Conversation cleared'));
    this.resetCurrentCommand(); this.isProcessing = false;
    this.currentTaskId = null; this.currentTaskStartTime = 0;
    await this.stopProcess(); this.retainedAbort = undefined; this.scheduledInterrupt = undefined; this.shutdownUncertain = false;
  }

  /**
   * Reset execution context
   * Clears the session ID to start a fresh conversation on next command.
   * Initiates a process stop; this void API is not a shutdown acknowledgement.
   * Production callers cancel work and await destroy/waitForExit before resetting.
   * Concurrent execute calls remain fenced until the captured stop settles;
   * prompts interrupted during startup are not replayed into the fresh context.
   */
  resetContext(): void {
    this.settingsBlocked = false;
    this.cancelInputWaiters();
    this.nativeCreationEpoch++;
    console.log('[ClaudePersistent] Resetting session context');
    this.sessionId = null;

    // Remove session file so a new session will be created on next command
    try {
      if (fs.existsSync(this.sessionFilePath)) {
        fs.unlinkSync(this.sessionFilePath);
        console.log('[ClaudePersistent] Session file removed');
      }
    } catch (error) {
      console.error('[ClaudePersistent] Failed to remove session file:', error);
    }

    // Kill the running process — the session ID is baked in at startup via --resume,
    // so clearing it in memory is not enough. The process must be restarted fresh.
    this.stopProcess().catch((err) =>
      console.error('[ClaudePersistent] Failed to stop process on reset:', err)
    );
  }

  /** Switch only the session selection. Never recycle a live host to change a model. */
  private settingsBlocked = false;
  fenceSettings(): void { this.settingsBlocked = true; }

  async setModel(model: string, _onStream?: (chunk: string) => void): Promise<PersistentClaudeResult> {
    return this.changeModel(model);
  }

  async clearModel(): Promise<void> {
    const result = await this.changeModel(undefined);
    if (!result.success) throw new Error(result.error);
  }

  private async changeModel(model: string | undefined): Promise<PersistentClaudeResult> {
    const failure = (error: string): PersistentClaudeResult => ({ success: false, error });
    if (this.isDestroyed) return failure('Executor has been destroyed');
    if (model !== undefined && (!model.trim() || model.length > 512 || /[\x00-\x1f\x7f]/.test(model))) return failure('Invalid model identifier.');
    const workPending = () => this.isWorkBusy() || this.sessionSchedules?.hasPendingMutation
      || (this.turnLedger.supported(this.claudeProcess?.pid) && !!this.turnLedger.foreground
        && !this.turnLedger.settled(this.turnLedger.foreground));
    if (workPending() || (this.modelChange && !this.modelChange.retryable)) {
      return failure('Cannot change model while Claude work or a model change is pending.');
    }
    const validateEffort = (): string | undefined => {
      if (!this.effort) return;
      const entry = this.cachedRawEntries?.find(e => e.value === (model ?? 'default') || (model !== undefined && e.resolvedModel === model));
      if (!entry) return 'Cannot validate the saved reasoning effort. Reset /effort auto before changing models.';
      if (!entry.supportsEffort || !entry.supportedEffortLevels?.includes(this.effort)) {
        return 'The saved reasoning effort is incompatible with this model. Reset /effort auto before changing models.';
      }
    };
    const child = this.claudeProcess;
    if (!child) {
      // Cold preferences never start a model process just to validate or change a setting.
      const error = validateEffort();
      if (error) return failure(error);
      this.model = model; this.reportedModel = undefined; this.acknowledgedModel = undefined;
      return { success: true, output: model === undefined ? 'Model restored to default.' : `Model set to ${model}.` };
    }
    const previous = this.modelChange;
    const operation = { child, epoch: this.stopEpoch, session: this.sessionId, retryable: false };
    this.modelChange = operation;
    const current = (initialized = true) => this.modelChange === operation && this.claudeProcess === child
      && this.stopEpoch === operation.epoch && this.sessionId === operation.session && !this.turnLedger.invalid
      && (!initialized || (!!child.pid && this.turnLedger.pid === child.pid))
      && (!this.turnLedger.session || this.turnLedger.session === operation.session) && !this.isDestroyed && !this.hasUncertainShutdown();
    try {
      await this.listModels();
      if (!current(false)) throw new Error('Native model host changed before the request.');
      if (workPending()) throw new Error('Cannot change model while Claude work is pending.');
      // set_model has no advertised capability bit in the public SDK. Probe the
      // initialized host and require its correlated, explicit model receipt.
      if (!child.pid || this.turnLedger.pid !== child.pid || !child.stdin?.writable || child.killed) {
        throw new Error('In-process model changes require a matching initialized, writable native host. The current host and schedules were retained.');
      }
      const error = validateEffort();
      if (error) throw new Error(error);
    } catch (error) {
      if (this.modelChange === operation) this.modelChange = previous;
      return failure(error instanceof Error ? error.message : 'Cannot prepare native model change.');
    }

    return new Promise(resolve => {
      const requestId = `model-${randomUUID()}`;
      let returned = false;
      const finish = (result: PersistentClaudeResult) => { if (!returned) { returned = true; resolve(result); } };
      const uncertain = (reason: string, retryable = false) => {
        if (this.modelChange === operation) operation.retryable = retryable;
        finish(failure(`${reason} Model selection is unconfirmed; no preference was saved. Native jobs were not stopped. Wait for the pending reply or retry /model after a terminal error; /clear is destructive recovery and loses session-only schedules.`));
      };
      const validModel = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0
        && value.length <= 512 && !/[\x00-\x1f\x7f]/.test(value);
      // Keep the correlated receiver after the user-facing deadline. A late ACK
      // can settle admission, but must never save a preference or emit success.
      const timer = setTimeout(() => uncertain('Native model change timed out after 10000ms.'), 10_000);
      this.pendingControlRequests.set(requestId, {
        timer, awaitModelVerdict: true,
        resolve: response => {
          if (!current()) { uncertain('Native model host changed before acknowledgement.'); return; }
          const selected = (response as Record<string, unknown>)?.model;
          if (!validModel(selected)) { uncertain('Native model acknowledgement omitted a valid selection.', true); return; }
          this.recordModelSelection(selected);
          if (!returned) this.model = model;
          this.modelChange = undefined;
          finish({ success: true, output: model === undefined ? 'Model restored to default.' : `Model set to ${model}.` });
          void this.processQueue();
        },
        reject: error => {
          if (!current()) { uncertain('Native model host changed before acknowledgement.'); return; }
          const { nativeCode, nativeModel } = error as Error & { nativeCode?: string; nativeModel?: unknown };
          // A terminal response may report a changed selection even on failure.
          // verdict_pending is explicitly not a refusal and may still apply later.
          if (nativeCode !== 'verdict_pending' && validModel(nativeModel)) {
            this.recordModelSelection(nativeModel);
          }
          const refused = ['invalid_request', 'catalog_unknown', 'not_found', 'restricted_by_org', 'unavailable_for_account',
            'not_offered', 'alias_1m_disabled', 'alias_1m_unsupported', 'blocked_by_hook', 'check_failed',
            'check_rejected', 'credits_required', 'rate_limit', 'auth_failed', 'model_not_current'].includes(nativeCode ?? '');
          if (refused && validModel(nativeModel)) {
            this.modelChange = undefined;
            finish(failure(`Native model change refused (${nativeCode}); no preference was saved.`));
            void this.processQueue();
          } else uncertain('Native model change did not return a confirmed outcome.', nativeCode === 'internal_error');
        },
      });
      try {
        child.stdin!.write(JSON.stringify({ type: 'control_request', request_id: requestId,
          request: { subtype: 'set_model', ...(model === undefined ? {} : { model }) } }) + '\n', error => {
          if (error && this.pendingControlRequests.has(requestId)) uncertain('Native model request write failed.');
        });
      } catch { uncertain('Native model request write failed.'); }
    });
  }

  private recordModelSelection(model: string): void {
    this.acknowledgedModel = model;
    this.modelSelectionForeground = this.turnLedger.foreground;
    // Old in-flight responses cannot shadow a newly acknowledged session selection.
    // A later foreground can report the actual served model (including fallback).
    this.reportedModel = undefined;
  }

  /**
   * Query models available to the authenticated Claude backend using native control initialization.
   * Bounded by 10s timeout, cached per process instance, and rejects without injecting user prompts.
   */
  async listModels(): Promise<ExecutorModelInfo[]> {
    if (this.isDestroyed) {
      throw new Error('Executor has been destroyed');
    }

    if (this.cachedModelCatalog) {
      return parseClaudeModelsCatalog(this.cachedRawEntries, this.reportedModel || this.acknowledgedModel || this.model).models;
    }

    if (this.catalogInitPromise) {
      return this.catalogInitPromise;
    }

    const pending = this.performControlInitialization().finally(() => {
      if (this.catalogInitPromise === pending) this.catalogInitPromise = undefined;
    });
    this.catalogInitPromise = pending;
    return pending;
  }

  private async performControlInitialization(): Promise<ExecutorModelInfo[]> {
    await this.startProcess();

    const child = this.claudeProcess;
    if (!child || !child.stdin || child.killed) {
      throw new Error('Claude process is not available for control initialization');
    }

    // Install the lifecycle guard even in restricted mode so a native schedule
    // restored from an earlier unrestricted session cannot run unowned after the
    // execution policy changes. Creation and management remain rejected below.
    const scheduleHooks = !this.delegationWorker;
    if (scheduleHooks) this.schedules();
    const stdin = child.stdin;
    const requestId = `catalog-${randomUUID()}`;
    const requestPacket = {
      type: 'control_request',
      request_id: requestId,
      request: {
        subtype: 'initialize',
        ...(scheduleHooks ? { hooks: SCHEDULE_HOOKS } : {}),
      },
    };

    return new Promise<ExecutorModelInfo[]>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;

      const cleanup = () => {
        if (timer) clearTimeout(timer);
        this.pendingControlRequests.delete(requestId);
      };

      timer = setTimeout(() => {
        cleanup();
        reject(new Error('Claude control initialization timed out after 10000ms'));
      }, 10_000);

      this.pendingControlRequests.set(requestId, {
        resolve: async (response: unknown) => {
          cleanup();
          if (this.claudeProcess !== child || this.isDestroyed || this.isStopping) { reject(new Error('Claude catalog process is no longer active')); return; }
          try {
            const rawResponse = (response as Record<string, unknown>) || {};
            this.turnLedger.version = typeof rawResponse.claude_code_version === 'string' ? rawResponse.claude_code_version : undefined;
            this.turnLedger.pid = typeof rawResponse.pid === 'number' ? rawResponse.pid : undefined;
            const { models, rawEntries } = parseClaudeModelsCatalog(
              rawResponse.models,
              this.reportedModel || this.acknowledgedModel || this.model,
            );
            if (scheduleHooks && this.scheduleGuardRequired) {
              await this.readScheduleHookPolicy();
            }
            if (scheduleHooks) { this.schedules(); this.scheduleHooksReady = true; }
            this.cachedRawEntries = rawEntries;
            this.cachedModelCatalog = models;
            resolve(models);
          } catch (err) {
            reject(err instanceof Error ? err : new Error(String(err)));
          }
        },
        reject: (err: Error) => {
          cleanup();
          reject(err);
        },
        timer,
      });

      try {
        stdin.write(JSON.stringify(requestPacket) + '\n', (err) => {
          if (err) {
            cleanup();
            reject(new Error(`Failed to write control request to Claude stdin: ${err.message}`));
          }
        });
      } catch (err) {
        cleanup();
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /**
   * Query reasoning effort levels supported for the current model.
   */
  async listEfforts(): Promise<ExecutorEffortInfo> {
    if (this.isDestroyed) {
      return {
        choices: [],
        current: this.effort,
        default: undefined,
        supportsReset: true,
        unavailableReason: 'Executor has been destroyed',
      };
    }

    try {
      await this.listModels();
    } catch (err) {
      return {
        choices: [],
        current: this.effort,
        default: undefined,
        supportsReset: true,
        unavailableReason: err instanceof Error ? err.message : 'Claude model catalog unavailable',
      };
    }

    if (!this.cachedRawEntries) {
      return {
        choices: [],
        current: this.effort,
        default: undefined,
        supportsReset: true,
        unavailableReason: 'Reasoning effort is not supported for Claude Code.',
      };
    }

    const activeModel = this.reportedModel || this.acknowledgedModel || this.model;
    return resolveClaudeEfforts(this.cachedRawEntries, activeModel, this.effort);
  }

  /**
   * Set reasoning effort level for future commands.
   * 'auto' clears the override. Non-auto values validate against native supported levels.
   * Preserves the session while recycling the idle process and passing --effort to the next spawn.
   */
  async setEffort(effort: string): Promise<PersistentClaudeResult> {
    if (this.isDestroyed) {
      return { success: false, error: 'Executor has been destroyed' };
    }
    if (this.isBusy()) {
      return { success: false, error: 'Cannot change reasoning effort while Claude is busy' };
    }

    if (this.sessionSchedules?.hasJobs || this.sessionSchedules?.hasPendingMutation) {
      return { success: false, error: 'Reasoning effort changes require a process restart and are unavailable while native schedules exist. Cancel schedules explicitly first; they will not be stopped to change a preference.' };
    }
    const normalized = effort.trim().toLowerCase();
    if (normalized === 'auto' || normalized === '') {
      await this.stopProcess();
      this.effort = undefined;
      return {
        success: true,
        output: 'Reasoning effort restored to default.',
      };
    }

    let effortInfo: ExecutorEffortInfo;
    try {
      effortInfo = await this.listEfforts();
    } catch (err) {
      return {
        success: false,
        error: err instanceof Error ? err.message : 'Failed to query available reasoning efforts',
      };
    }

    if (effortInfo.unavailableReason || !effortInfo.choices.length) {
      return {
        success: false,
        error: effortInfo.unavailableReason || 'Reasoning effort is not supported for the current model.',
      };
    }

    const match = effortInfo.choices.find(c => c.value.toLowerCase() === normalized);
    if (!match) {
      return {
        success: false,
        error: `Unsupported reasoning effort: ${effort}. Supported values: auto, ${effortInfo.choices.map(c => c.value).join(', ')}.`,
      };
    }

    // Catalog lookup yields: a schedule or settings request may have arrived.
    if (this.isBusy() || this.sessionSchedules?.hasJobs || this.sessionSchedules?.hasPendingMutation) {
      return { success: false, error: 'Claude work or native schedules arrived while checking effort. Retry after explicitly retiring schedules.' };
    }
    await this.stopProcess();
    this.effort = match.value;
    return {
      success: true,
      output: `Reasoning effort set to ${match.value}.`,
    };
  }

  /**
   * Send /compact slash command to the running Claude process to compress conversation history.
   * This asks Claude CLI to summarize the conversation and reduce context size.
   * Returns a promise that resolves when compaction is complete.
   */
  compact(onStream?: (chunk: string) => void): Promise<PersistentClaudeResult> {
    if (this.modelChange) return Promise.resolve({ success: false, error: 'Native model change is pending or unconfirmed.' });
    if (this.hasPendingCancellation() || this.abortOperation) return Promise.resolve({ success: false, error: 'Native cancellation cleanup is pending.' });
    console.log('[ClaudePersistent] Sending /compact slash command');
    return new Promise((resolve, reject) => {
      if (this.isDestroyed) {
        resolve({ success: false, error: 'Executor has been destroyed' });
        return;
      }

      // If no session exists yet, nothing to compact
      if (!this.sessionId) {
        resolve({ success: true, output: 'No active session to compact.' });
        return;
      }

      this.commandQueue.push({
        prompt: '/compact',
        options: { onStream },
        resolve,
        reject,
        isSlashCommand: true,
      });
      this.processQueue();
    });
  }

  /**
   * Compact the conversation when context is full (Prompt too long).
   *
   * When the context window is already full, we cannot send /compact via stdin
   * because Claude CLI will reject it with "Prompt too long" as well.
   * Instead, we:
   * 1. Stop the current persistent process
   * 2. Run `claude --resume <sessionId> -p /compact` as a one-shot process
   *    so Claude CLI can compact the session externally
   * 3. Reload the session ID from disk (Claude CLI writes a new one after compact)
   * 4. Restart the persistent process with the new session ID
   */
  async compactWhenFull(onStream?: (chunk: string) => void): Promise<PersistentClaudeResult> {
    if (this.hasPendingCancellation() || this.abortOperation) return { success: false, error: 'Native cancellation cleanup is pending.' };
    console.log('[ClaudePersistent] Context full - running external compact');

    if (this.isDestroyed) {
      return { success: false, error: 'Executor has been destroyed' };
    }

    const sessionIdBeforeCompact = this.sessionId;
    if (!sessionIdBeforeCompact) {
      return { success: false, error: 'No active session to compact.' };
    }

    try {
      assertWorkingDirectoryExists(this.currentWorkingDirectory);
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }

    // Step 1: Stop the persistent process so it doesn't conflict
    await this.stopProcess();

    // Step 2: Run compact as a one-shot process outside the full context
    const compactResult = await new Promise<PersistentClaudeResult>((resolve) => {
      const child = spawn(
        this.claudeCommand,
        ['--resume', sessionIdBeforeCompact, '--print', '/compact'],
        {
          cwd: this.currentWorkingDirectory,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env, FORCE_COLOR: '0', CLAUDECODE: '', CLAUDE_CODE: '', CLAUDE_CODE_DISABLE_CRON: '1' },
        }
      );

      let output = '';
      child.stdout?.on('data', (data: Buffer) => {
        const chunk = data.toString();
        output += chunk;
        onStream?.(chunk);
      });
      child.stderr?.on('data', (data: Buffer) => {
        console.error('[ClaudePersistent] compact stderr:', data.toString());
      });
      child.on('close', (code: number | null) => {
        if (code === 0) {
          resolve({ success: true, output });
        } else {
          resolve({ success: false, error: `Compact process exited with code ${code}` });
        }
      });
      child.on('error', (err: Error) => {
        resolve({ success: false, error: err.message });
      });
    });

    if (!compactResult.success) {
      console.error('[ClaudePersistent] External compact failed:', compactResult.error);
      // Restart process with original session so the user is not left without a session
      await this.startProcess();
      return compactResult;
    }

    // Step 3: Reload session ID - Claude CLI writes a new session after compact
    this.loadSessionId();
    console.log(`[ClaudePersistent] Session after compact: ${this.sessionId}`);

    // Step 4: Restart the persistent process with the new (compacted) session
    await this.startProcess();

    return compactResult;
  }

  /**
   * Destroy executor and cleanup
   */
  destroy(): Promise<void> {
    if (this.destruction) return this.destruction;
    const operation = this.destroyOwnedResources();
    this.destruction = operation;
    void operation.finally(() => {
      if (this.destruction === operation) this.destruction = undefined;
    }).catch(() => {});
    return operation;
  }

  private async destroyOwnedResources(): Promise<void> {
    this.cancelInputWaiters();
    this.isDestroyed = true;

    // Clear queue and reject pending commands
    for (const command of this.commandQueue) {
      command.reject(new Error('Executor has been destroyed'));
    }
    this.commandQueue = [];

    this.clearApprovals('Executor destroyed');
    this.rejectPendingControlRequests('Executor has been destroyed');
    this.clearCatalogCache();

    if (this.currentCommandReject) {
      this.currentCommandReject(new Error('Executor has been destroyed'));
      this.resetCurrentCommand();
    }

    // Stop the published child first: startup may itself be waiting for that
    // child's close. Then join unpublished resource ownership before reporting
    // destruction complete. A timeout retains a retryable destroyed executor.
    await this.stopProcess();
    let startupDeadline: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled([this.startup, this.approvalStartup]),
        new Promise<never>((_, reject) => {
          startupDeadline = setTimeout(() => reject(new Error('Claude startup destruction could not be confirmed')), 10000);
        }),
      ]);
    } catch (error) {
      this.shutdownUncertain = true;
      throw error;
    } finally { clearTimeout(startupDeadline); }
    if (this.approvalServer) {
      const server = this.approvalServer;
      this.approvalServer = null;
      this.approvalSocketPath = undefined;
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
    if (this.approvalSocketDirectory) {
      fs.rmSync(this.approvalSocketDirectory, { recursive: true, force: true });
      this.approvalSocketDirectory = undefined;
    }

    this.scheduleOwnership?.close();
    // Remove all listeners
    this.removeAllListeners();
  }

  async waitForExit(): Promise<void> {
    if (!this.claudeProcess) return;
    await new Promise<void>(resolve => this.claudeProcess!.once('close', () => resolve()));
  }

  async waitForManagedProcessGroupExit(): Promise<void> {
    if (!this.delegationWorker) throw new Error('Managed worker process-group tracking was not enabled');
    if (this.nativeCaptureUnconfirmed || this.nativeObserver && this.isStarting) throw new Error('Native creation coverage could not be persisted');
    await this.nativeObservation;
    await this.workerGroups.waitForExit();
  }

  consumeSessionResumeFailure(): boolean {
    const failed = this.sessionResumeFailure;
    this.sessionResumeFailure = false;
    return failed;
  }

  /**
   * Delete the per-thread session file (.json) stored in claude-sessions/.
   * Called by ThreadExecutorPool before removing this executor from the pool.
   */
  async deleteThreadData(threadId: string): Promise<void> {
    if (this.delegationWorker) return;
    const sessionPath = this.sessionFilePath;
    try {
      await fs.promises.unlink(sessionPath);
    } catch {
      // File may not exist — not an error
    }
    this.sandbox.deleteData();
  }

  /**
   * Check if process is running
   */
  isProcessRunning(): boolean {
    return this.claudeProcess !== null && !this.claudeProcess.killed;
  }

  /**
   * Get current session ID
   */
  getSessionId(): string | null {
    return this.sessionId;
  }

  private hasMissingSessionError(value: string): boolean {
    return value.includes('No conversation found') || value.includes('Session not found');
  }
}
