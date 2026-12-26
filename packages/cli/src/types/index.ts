import type { AttachmentHints } from '../output/Protocol';
import { version } from '../../package.json';
import type { ThreadSummary } from '../thread/types';

/**
 * WebSocket protocol version.
 * Increment this when making breaking changes to the wire format.
 * See CLAUDE.md § Protocol Versioning for rules on when to bump.
 */
export const PROTOCOL_VERSION = 1;
export const FEISHU_MESSAGE_MAX_AGE_MS = 300_000;
export const FEISHU_MESSAGE_CLOCK_SKEW_MS = 30_000;

/**
 * CLI npm package version, used to compare against the router version on startup.
 * Auto-imported from package.json.
 */
export const CLI_VERSION = version;

/**
 * Tool use information for structured messages
 */
export interface ToolUseInfo {
  name: string;
  id: string;
  input: Record<string, any>;
  /** Optional per-call labels supplied by the backend, not execution-wide activity. */
  title?: string;
  description?: string;
}

/**
 * Tool result information for structured messages
 */
export interface ToolResultInfo {
  tool_use_id: string;
  content: string;
  is_error: boolean;
  /** Optional unified diff for file-change results. */
  diff?: string;
  /** Optional bounded native web results; content remains the old-peer fallback. */
  webSearch?: WebSearchResultsInfo;
}

export interface WebSearchResultsInfo {
  results: Array<{ title?: string; url?: string; snippet?: string }>;
  /** Native entries excluded from this preview, including unsupported entries. */
  omittedResults: number;
}

/** Lifecycle event for a delegated worker displayed inside its coordinator card. */
export type DelegationProgressPhase =
  | 'started'
  | 'text'
  | 'tool_use'
  | 'tool_result'
  | 'waiting_input'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'timed_out'
  | 'interrupted';

/** Bounded delegated-worker progress associated with the coordinator's streaming card. */
export interface DelegationProgressInfo {
  /** Optional, CLI-owned identity for a capability-negotiated context reset. */
  workerContext?: { laneId: string; generation: number };
  taskId: string;
  backend: string;
  phase: DelegationProgressPhase;
  /** This worker's bounded execution snapshot, never the coordinator's settings. */
  executionMetadata?: ExecutionMetadata;
  /** Optional public activity snapshot; never a result or worker liveness signal. */
  activity?: ActivityProgressInfo;
  /** Verified native input state, emitted only with activity-progress support. */
  waitingForInput?: boolean;
  objective?: string;
  toolUse?: ToolUseInfo;
  toolResult?: ToolResultInfo;
  /** Latest bounded displayable worker text. This is not a task result or liveness signal. */
  latestText?: string;
  summary?: string;
  error?: string;
  startedAt?: number;
}

/**
 * Content block types for structured streaming messages
 */
export type ContentBlockType = 'text' | 'tool_use' | 'tool_result' | 'divider' | 'redacted_thinking' | 'image';

/**
 * Base content block interface
 */
export interface ContentBlock {
  type: ContentBlockType;
}

/**
 * Text content block
 */
export interface TextBlock extends ContentBlock {
  type: 'text';
  content: string;
}

/**
 * Image content block (base64 encoded)
 */
export interface ImageBlock extends ContentBlock {
  type: 'image';
  data: string; // base64 data
  mimeType: string;
}

/**
 * Attachment for incoming messages
 */
export type Attachment = ImageBlock;

/** Confirmation payload for a message waiting to be added to a busy thread queue. */
export interface QueueConfirmationInfo {
  id: string;
  /** The CLI has pinned this text to the current foreground execution. */
  canSteer?: boolean;
  threadId: string;
  threadName: string;
  backend: string;
  cwd: string;
  preview: string;
  pendingCount: number;
  expiresAt: number;
}

/** Emitted immediately before a confirmed queued task starts executing. */
export interface QueueStartedInfo {
  /** Native schedule results reuse queue routing only after capability negotiation. */
  source?: 'schedule';
  /** Required with source=schedule; at most 256 characters. */
  scheduleId?: string;
  /** Original device binding for CLI-hosted schedule results. */
  bindingEpoch?: string;
  threadName: string;
  backend: string;
  cwd: string;
  preview: string;
  remainingCount: number;
}

/**
 * Tool use content block
 */
export interface ToolUseBlock extends ContentBlock {
  type: 'tool_use';
  tool: ToolUseInfo;
}

/**
 * Tool result content block
 */
export interface ToolResultBlock extends ContentBlock {
  type: 'tool_result';
  result: ToolResultInfo;
}

/**
 * Divider content block (for visual separation)
 */
export interface DividerBlock extends ContentBlock {
  type: 'divider';
}

/**
 * Redacted thinking content block (for safety-filtered reasoning)
 * When Claude's or other AI models' internal reasoning is flagged by safety systems,
 * the thinking block is encrypted and returned as redacted_thinking.
 * This applies to Claude 3.7 Sonnet and Gemini models.
 */
export interface RedactedThinkingBlock extends ContentBlock {
  type: 'redacted_thinking';
  /** Encrypted thinking content (not human-readable) */
  redacted_thinking: string;
}

/**
 * Union type for all content blocks
 */
export type ContentBlockUnion = TextBlock | ToolUseBlock | ToolResultBlock | DividerBlock | RedactedThinkingBlock | ImageBlock;

/**
 * Structured content for rich message formatting
 */
export interface StructuredContent {
  /** Array of content blocks */
  blocks: ContentBlockUnion[];
  /** Optional session abbreviation for completion tracking */
  sessionAbbr?: string;
}

/**
 * Incoming message from router server
 */
export interface IncomingMessage {
  type: 'command' | 'status' | 'ping';
  humanSource?: { threadId: string | null; originalMessageId: string; createdAt: number; deviceId: string; bindingEpoch: string; registrationId: string };
  messageId: string;
  content?: string;
  /** Optional attachments (e.g. images) */
  attachments?: Attachment[];
  /** References to staged files; file bytes never travel in this envelope. */
  fileIds?: string[];
  workingDirectory?: string;
  openId?: string;
  timestamp: number;
  /** Whether this is a passthrough slash command */
  isSlashCommand?: boolean;
  /** Target thread ID for multi-thread routing (optional — defaults to default thread) */
  threadId?: string;
}

/**
 * Stream message types
 */
export type StreamType = 'text' | 'tool_use' | 'tool_result' | 'redacted_thinking' | 'plan_mode' | 'image' | 'delegation_progress' | 'activity';

/**
 * Background task notification payload shared by executor backends
 *
 * Sent by the CLI when a background task reaches a terminal state. Unlike
 * stream messages, this is not tied to any in-flight command's streaming
 * card — the router renders it as a standalone card.
 */
export interface TaskNotificationInfo {
  /** Background task ID */
  taskId: string;
  /** Terminal status of the task */
  status: 'completed' | 'failed' | 'stopped';
  /** Short task result summary */
  summary: string;
  /** Path to the task's full output file on the local machine */
  outputFile: string;
}

/** Metadata for restoring task routing without replaying output. */
export interface TaskResumeInfo {
  /** Available only for a terminal execution; never reconstructed from current preferences. */
  executionMetadata?: ExecutionMetadata;
  attachmentHints?: AttachmentHints;
  recoveryId: string;
  threadName: string;
  backend: string;
  cwd: string;
  preview: string;
  state: 'running' | 'completed' | 'failed';
  error?: string;
  /** Present only when the original active request was explicitly cancelled by the CLI. */
  requestCancelled?: true;
}

/** Provenance is not a guarantee about a proxy's underlying model identity. */
export type ExecutionMetadataSource = 'reported' | 'configured' | 'default' | 'unknown';

export interface ExecutionMetadata {
  backend: string;
  model?: string;
  modelSource: ExecutionMetadataSource;
  reasoningEffort?: string;
  effortSource: ExecutionMetadataSource;
}

/** Public progress provenance, not private reasoning or an estimated percentage. */
export interface ActivityProgressInfo {
  source: 'public_text' | 'reasoning_summary' | 'plan' | 'tool' | 'state';
  text: string;
}

/** Outgoing message to router server. */
export interface OutgoingMessage {
  type: 'result' | 'progress' | 'status' | 'pong' | 'structured' | 'stream' | 'response' | 'task_notification' | 'queue_started' | 'task_resume' | 'stream_context';
  messageId: string;
  success?: boolean;
  /** Optional on a failed, correlated AGY host timer result that never ran. */
  skippedBeforeAdmission?: true;
  /** Optional on a failed response when the CLI explicitly cancelled the original active request. */
  requestCancelled?: true;
  /** Negotiated, dedicated settings card; legacy peers receive output only. */
  settingsMenu?: import('./Settings').SettingsMenu;
  /** Optional scheduleCardsV1 view; legacy peers receive text only. */
  scheduleMenu?: import('./ScheduleCards').ScheduleMenu;
  /** Plain text output (for backward compatibility) */
  output?: string;
  /** Structured content for rich formatting (new format) */
  structuredContent?: StructuredContent;
  error?: string;
  message?: string;
  status?: any;
  timestamp: number;
  workingDirectory?: string;
  openId?: string;
  /** Stream chunk (for streaming messages) */
  chunk?: string;
  /** Positive local ordinal shared by text deltas of one assistant item. Never a native ID. */
  textItemId?: number;
  /** Stream type (for typed streaming) */
  streamType?: StreamType;
  /** Tool use info (when streamType === 'tool_use') */
  toolUse?: ToolUseInfo;
  /** Tool result info (when streamType === 'tool_result') */
  toolResult?: ToolResultInfo;
  /** Delegated-worker lifecycle update (when streamType === 'delegation_progress'). */
  delegationProgress?: DelegationProgressInfo;
  /** Capability-negotiated coordinator activity, separate from answer text. */
  activity?: ActivityProgressInfo;
  /** Plan content (when streamType === 'plan_mode') */
  planContent?: string;
  /** Generated image content (when streamType === 'image') */
  image?: ImageBlock;
  /** Background task notification (when type === 'task_notification') */
  taskNotification?: TaskNotificationInfo;
  /** Thread ID that produced this output (optional — for multi-thread routing) */
  threadId?: string;
  /** Thread display name for task notifications and negotiated stream_context messages. */
  threadName?: string;
  /** Runtime thread summaries (for card display) */
  threads?: ThreadSummary[];
  /** Queue confirmation requested for a busy thread. */
  queueConfirmation?: QueueConfirmationInfo;
  /** Optional outcome for the clicked queue card. Older routers still receive output or error. */
  queueReceipt?: { status: 'queued'; position: number; paused: boolean }
    | { status: 'cancelled' | 'invalid' | 'full' | import('../executor/IExecutor').SteerResult };
  /** Metadata for a fresh execution card when type is queue_started. */
  queueStarted?: QueueStartedInfo;
  /** Bounded task metadata; never contains buffered stream output. */
  taskResume?: TaskResumeInfo;
  /** Current working directory for responses and negotiated stream_context messages. */
  cwd?: string;
  /** Session abbreviation */
  sessionAbbr?: string;
  /** Request-scoped execution settings; absent for legacy peers and local controls. */
  executionMetadata?: ExecutionMetadata;
  attachmentHints?: AttachmentHints;
}

/** Optional approval-card protocol; negotiated through approvalCards capability. */
export type ApprovalAction = 'approve' | 'deny' | 'remember';
export type ApprovalStatus = 'approved' | 'denied' | 'remembered' | 'expired';

export interface ApprovalRequestInfo {
  requestId: string;
  kind: 'command' | 'file' | 'permissions';
  description: string;
  canRemember: boolean;
  writableRoots?: string[];
}

export interface ApprovalRequestMessage {
  type: 'approval_request';
  messageId: string;
  taskMessageId: string;
  openId: string;
  threadId: string;
  threadName: string;
  cwd: string;
  approval: ApprovalRequestInfo;
  timestamp: number;
}

export interface ApprovalResponseMessage {
  type: 'approval_response';
  messageId: string;
  taskMessageId: string;
  openId: string;
  threadId: string;
  action: ApprovalAction;
  timestamp: number;
}

export interface ApprovalResolvedMessage {
  type: 'approval_resolved';
  messageId: string;
  openId: string;
  threadId: string;
  status: ApprovalStatus | 'pending';
  error?: string;
  timestamp: number;
}
