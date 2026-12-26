import { captureSettingsSelection, hasNoSettingsSelection } from '../settings/SettingsBootstrap';
import { AgyHostScheduleUnavailable, AgyManualResumeScheduleSkip } from '../scheduling/types';
import { AGY_LOGIN_FILES } from './agy/AgyHomeAuth';
import { AgyAcpRuntime } from './agy/AgyAcpRuntime';
import { agyHostScheduleHistory, agyOwnershipReview, agySavedSelectionDeletion, archiveAgyRecoveryRecords, detachAgySelection, loadAgySessionPointer } from './agy/AgySessionSelection';
import { createHash, randomUUID } from 'crypto';
import { isDeepStrictEqual } from 'util';
import type { AgyCommandCheckpoint } from './agy/AgyCommandTasks';
import { readAgyScheduleTranscript } from '../scheduling/agy/AgyHookRelay';
import { verifyAgyContextHistory, isAgyVerifiedHistory, type AgyVerifiedHistory } from './agy/AgyRecoveredHistory';
import { kernelGate, syncDirectory, type KernelGate } from '../delegation/OwnershipRuntime';
import { execFile, execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DirectoryGuard } from '../security/DirectoryGuard';
import type { AgyHumanConfirmation, IExecutor, ExecuteOptions, ExecuteResult, ExecutorModelInfo, ExecutorEffortInfo } from './IExecutor';
import { FEISHU_MESSAGE_CLOCK_SKEW_MS, FEISHU_MESSAGE_MAX_AGE_MS, type ApprovalAction } from '../types';
import { configuredExecutionMetadata } from './ExecutionMetadata';
import { stripAnsi } from '../utils/stripAnsi';
import { delegationSessionServers, delegationEnvironment, sameConnection, type DelegationConnection } from '../delegation/contract';
import { isValidModelSlug, parseAgyModels } from './agy/AgyModels';
import { isWorkerLaneExecutorId, type AgyWorkerAssignment } from '../delegation/DelegatedWorkerSessionStore';
import type { AgyDeletionTarget } from '../delegation/AgySessionDeletion';
import type { NativeDirectoryIdentity } from '../delegation/NativeSessionDeletion';
import { normalizeIncomingImage } from '../utils/IncomingImage';

export interface AgyExecutorOptions {
  model?: string;
  effort?: string;
  autoApprove?: boolean;
  forceFileTokenStorage?: boolean;
  initialWorkingDirectory?: string;
  agyCommand?: string;
  threadId?: string;
  delegationWorker?: boolean;
  disposableWorkerCheckout?: string;
  agyAssignment?: AgyWorkerAssignment;
  inactivityTimeoutMs?: number;
}
const DEFAULT_INACTIVITY_TIMEOUT_MS = 10 * 60 * 1000;
const ACCOUNT_USAGE_TIMEOUT_MS = 15_000;
const ACCOUNT_USAGE_MAX_BUFFER = 128 * 1024;
const SUPPORTED_EFFORTS = ['low', 'medium', 'high'] as const;
/**
 * Entries shared from the real ~/.gemini into each per-thread HOME via symlink.
 * agy resolves its data directory from $HOME/.gemini — without sharing these,
 * every thread would need its own agy login and would re-download program data.
 * These links are not a filesystem security boundary.
 */
const AGY_HOME_SHARED_FILES = [
  'oauth_creds.json',
  'google_accounts.json',
  'settings.json',
  'installation_id',
  'trustedFolders.json',
  'GEMINI.md',
];
const AGY_HOME_SHARED_DIRS = ['skills', 'config'];
/** Shared login, settings, and programs inside .gemini/antigravity-cli. */
const AGY_CLI_SHARED_FILES = ['settings.json', 'installation_id'];
const AGY_CLI_SHARED_DIRS = ['bin', 'builtin', 'cache', 'updater'];

/**
 * Map an AGY tool call to a Claude-compatible { name, input } shape so the
 * router's ToolFormatter renders it with the same card style as Claude tools.
 * Unknown tools keep their raw name and parameters (generic rendering).
 *
 * AGY parameter keys are PascalCase (e.g. run_command takes `CommandLine`).
 */
function mapAgyTool(
  toolName: string,
  parameters: Record<string, unknown>,
): { name: string; input: Record<string, unknown> } {
  switch (toolName) {
    case 'run_command':
      return { name: 'Bash', input: { command: parameters.CommandLine ?? '' } };
    case 'view_file':
      return { name: 'Read', input: { file_path: parameters.AbsolutePath ?? parameters.Path ?? '' } };
    case 'write_to_file':
      return { name: 'Write', input: { file_path: parameters.AbsolutePath ?? parameters.Path ?? '' } };
    case 'replace_file_content':
    case 'multi_replace_file_content':
    case 'sed_file':
      return { name: 'Edit', input: { file_path: parameters.AbsolutePath ?? parameters.Path ?? '' } };
    case 'grep_search':
      return { name: 'Grep', input: parameters };
    case 'find_by_name':
      return { name: 'Glob', input: parameters };
    case 'search_web':
      return { name: 'WebSearch', input: { query: parameters.Query ?? parameters.query ?? '' } };
    case 'read_url_content':
      return { name: 'WebFetch', input: { url: parameters.Url ?? '' } };
    default:
      return { name: toolName, input: parameters };
  }
}


export { parseAgyModels };

/** Verified recovered history supersedes older policies, which cannot revalidate its prefix. */
function hostCheckpointPolicy(idleHistory?: string, digest?: string, verified?: AgyVerifiedHistory): string {
  return verified !== undefined ? 'host-timed-chat-v4' : idleHistory !== undefined ? 'host-timed-chat-v3'
    : digest !== undefined ? 'host-timed-chat-v2' : 'host-timed-chat-v1';
}

interface HostCheckpointEvidence {
  id: string;
  generation: string;
  history: string;
  commands?: AgyCommandCheckpoint;
  digest?: string;
  verified?: AgyVerifiedHistory;
}

export function agyTokenStorageEnv(forceFileTokenStorage?: boolean): Record<string, string> {
  return forceFileTokenStorage === true ? { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'true' } : {};
}

class AgyCheckpointHistoryChanged extends Error {}

/** ACP is the sole conversation transport. Legacy metadata remains readable only
 * for explicit selection reset and exact history cleanup. */
export class AgyExecutor implements IExecutor {
  private currentWorkingDirectory: string;
  private model?: string;
  private effort?: string;
  private readonly autoApprove: boolean;
  private readonly tokenStorageEnv: Record<string, string>;
  private readonly agyCommand: string;
  private readonly threadId?: string;
  private readonly agyHome?: string;
  private readonly delegationWorker: boolean;
  private agyAssignment?: AgyWorkerAssignment;
  private readonly disposableWorkerCheckout?: string;
  private readonly inactivityTimeoutMs: number;
  private readonly sessionFilePath: string;
  private conversationId: string | null = null;
  private legacy = false;
  private acpLeaseUnconfirmed = false;
  private acp?: AgyAcpRuntime;
  private isDestroyed = false;
  private isProcessing = false;
  private transitioning = false;
  private shutdownUncertain = false;
  private delegationConnection?: DelegationConnection;
  private pendingDelegationConnection?: { connection?: DelegationConnection };
  private nativeObserver?: (target: AgyDeletionTarget) => Promise<void>;
  private nativeCaptureFailure?: () => Promise<void>;
  private workerProof?: { sessionId: string; policy: string; settled: boolean; closed: boolean; claim?: string; recoveredGeneration?: number;
    checksTranscriptPreflight?: true; setupHistory?: AgyVerifiedHistory; interrupted?: { binding: string; store: string; prefix: AgyVerifiedHistory } };
  private scheduleOwner?: { sessionId: string; hostId: string; retired: boolean };
  private resumeCurrent = false;
  private allocationUnconfirmed = false;
  private hostGeneration?: string;
  private ownedPointer?: fs.BigIntStats;
  private awaitingManualRecovery = false;
  // Keep the timer fence across failed human recovery attempts, even if the
  // retired runtime has already been detached or its replacement failed load.
  private relayRecoveryRequired = false;
  private retiringSelection = false;
  private unpromptedReconnect?: { sessionId: string; generation: string; history: string };

  constructor(private readonly directoryGuard: DirectoryGuard, options: AgyExecutorOptions = {}) {
    this.model = options.model; this.effort = options.effort;
    this.autoApprove = options.autoApprove ?? true; this.agyCommand = options.agyCommand ?? 'agy';
    this.tokenStorageEnv = agyTokenStorageEnv(options.forceFileTokenStorage);
    this.threadId = options.threadId; this.delegationWorker = options.delegationWorker ?? false;
    this.agyAssignment = options.agyAssignment;
    this.disposableWorkerCheckout = options.disposableWorkerCheckout;
    this.inactivityTimeoutMs = options.inactivityTimeoutMs ?? DEFAULT_INACTIVITY_TIMEOUT_MS;
    this.currentWorkingDirectory = options.initialWorkingDirectory ? directoryGuard.resolveWorkingDirectory(options.initialWorkingDirectory) : process.cwd();
    if (this.threadId) {
      const sessions = path.join(os.homedir(), '.remote-cli', 'agy-sessions');
      fs.mkdirSync(sessions, { recursive: true });
      this.sessionFilePath = path.join(sessions, `${this.threadId}.json`);
      this.agyHome = path.join(os.homedir(), '.remote-cli', 'agy-homes', this.threadId);
    } else this.sessionFilePath = path.join(this.currentWorkingDirectory, '.agy-session');
    this.allocationUnconfirmed = fs.existsSync(this.sessionFilePath + '.allocation-unconfirmed');
    const loadedPointer = loadAgySessionPointer(this.sessionFilePath);
    if (loadedPointer.kind === 'valid') {
      this.conversationId = loadedPointer.pointer.id;
      this.legacy = loadedPointer.pointer.transport !== 'acp';
      this.acpLeaseUnconfirmed = !this.legacy;
    } else if (loadedPointer.kind === 'corrupt') {
      console.warn(`[AgyExecutor] Quarantined corrupt AGY session pointer to ${path.basename(loadedPointer.quarantinedPath)}.`);
    }
    // Persisted recovery records describe old hosts; only this runtime can own live schedules.
    if (this.delegationWorker && fs.existsSync(this.sessionFilePath + '.worker-policy')) {
      this.workerProof = this.readWorkerProof();
    }
  }
  private writeNativeState(file: string, data: unknown): void {
    const temporary = file + '.' + randomUUID() + '.tmp';
    const fd = fs.openSync(temporary, 'wx', 0o600);
    try { fs.writeFileSync(fd, JSON.stringify(data)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(temporary, file); syncDirectory(path.dirname(file));
    if (file === this.sessionFilePath) this.ownedPointer = fs.lstatSync(file, { bigint: true });
  }
  private hostSelection(id: string) {
    const stat = fs.lstatSync(this.sessionFilePath);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 65536) throw new Error('Unsafe AGY selection.');
    const pointer = JSON.parse(fs.readFileSync(this.sessionFilePath, 'utf8'));
    if (pointer.id !== id || pointer.transport !== 'acp') throw new Error('The original AGY conversation changed.');
    return pointer;
  }
  private checkpointConfiguration(evidence: HostCheckpointEvidence): string {
    const configuration = ['agy-host-checkpoint-v2', this.threadId, this.agyHome, this.currentWorkingDirectory,
      this.agyCommand, this.effort, this.autoApprove, evidence];
    return 'v2:' + createHash('sha256').update(JSON.stringify(configuration)).digest('hex');
  }

  private previousCheckpointModel?: string;
  private matchesLegacyConfiguration(configuration: string, evidence: HostCheckpointEvidence, recordedModel?: string): boolean {
    const bound = evidence.digest !== undefined || evidence.commands?.idleDenialHistory !== undefined || evidence.verified !== undefined;
    const matches = (model?: string) => {
      const fields = [this.threadId, this.agyHome, this.currentWorkingDirectory, this.agyCommand, model,
        this.effort, this.autoApprove, ...(bound ? [evidence] : [])];
      return createHash('sha256').update(JSON.stringify(fields)).digest('hex') === configuration;
    };
    if (matches(this.model) || matches(undefined) || (this.previousCheckpointModel && matches(this.previousCheckpointModel))) return true;
    if (recordedModel && matches(recordedModel)) {
      this.previousCheckpointModel = recordedModel;
      return true;
    }
    // A changed command is itself a possible cause of the mismatch. Do not launch
    // a configured override to discover model names before verifying the old hash.
    if (this.agyCommand !== 'agy') return false;
    // Admission is synchronous, including the final check under the hook lease. Only
    // legacy hashes need this bounded catalog lookup. Cache the matching input, never admission.
    try {
      if (this.agyHome && fs.existsSync(path.join(this.agyHome, '.gemini', 'antigravity-cli'))) {
        this.linkLoginFiles(this.agyHome);
      }
      const stdout = execFileSync(this.agyCommand, ['models'], {
        cwd: this.currentWorkingDirectory, env: { ...process.env, ...this.tokenStorageEnv, HOME: this.agyHome, USERPROFILE: this.agyHome },
        timeout: 3000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      });
      const previous = parseAgyModels(stdout).find(entry => matches(entry.id));
      if (!previous) return false;
      this.previousCheckpointModel = previous.id;
      return true;
    } catch { return false; }
  }
  private cleanHostSelection(id: string, recordedModel?: string) {
    const pointer = this.hostSelection(id);
    const checkpoint = pointer.hostScheduleCheckpoint;
    const digest = checkpoint?.toolErrorDigest;
    const idleHistory = checkpoint?.commands?.idleDenialHistory;
    const verified = checkpoint?.verifiedHistory;
    const evidence = { id, generation: checkpoint?.generation, history: checkpoint?.history, commands: checkpoint?.commands, digest, verified };
    const policy = hostCheckpointPolicy(idleHistory, digest, verified);
    if (!this.agyHome || !checkpoint || checkpoint.policy !== policy
      || [digest, idleHistory].some(hash => hash !== undefined && (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)))
      || verified !== undefined && !isAgyVerifiedHistory(verified, true)
      || typeof pointer.hostGeneration !== 'string' || checkpoint.generation !== pointer.hostGeneration) {
      throw new Error('Saved AGY ACP chat cannot safely resume: the clean host-timed checkpoint is missing or changed.');
    }
    if (Object.hasOwn(checkpoint, 'configurationVersion')) {
      if (checkpoint.configurationVersion !== 2 || checkpoint.configuration !== this.checkpointConfiguration(evidence)) {
        throw new Error('Saved AGY ACP chat cannot safely resume: the clean host-timed checkpoint is missing or changed.');
      }
    } else if (typeof checkpoint.configuration === 'string' && /^[a-f0-9]{64}$/.test(checkpoint.configuration)) {
      if (!this.matchesLegacyConfiguration(checkpoint.configuration, evidence, recordedModel)) {
        // An older hash does not identify which setting changed. Keep the slot unadmitted;
        // a later slot can verify the full proof again when the prior model is known.
        throw new AgyHostScheduleUnavailable('The original AGY session is present, but its legacy checkpoint configuration could not be verified.');
      }
    } else throw new Error('Saved AGY ACP chat cannot safely resume: the clean host-timed checkpoint is missing or changed.');
    if (checkpoint.history !== agyHostScheduleHistory(this.agyHome, id)) {
      throw new AgyCheckpointHistoryChanged('Saved AGY ACP chat cannot safely resume: the clean host-timed checkpoint is missing or changed.');
    }
    return pointer;
  }
  private mainContextBinding(id: string, generation: string): string | undefined {
    if (!this.agyHome || !this.threadId || this.delegationWorker) return;
    const file = path.join(this.agyHome, '.gemini', 'antigravity-cli', 'conversations', id + '.db');
    const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!stat?.isFile() || !stat.ino || stat.nlink !== 1n || fs.realpathSync(file) !== file) return;
    return createHash('sha256').update(JSON.stringify(['agy-main-context-v1', this.threadId, this.agyHome,
      this.currentWorkingDirectory, this.agyCommand, this.autoApprove, id, generation, String(stat.dev), String(stat.ino)])).digest('hex');
  }
  private legacyMainContext?: { binding: string; history: string; pointer: ReturnType<AgyExecutor['manualSelection']> };
  async prepareAgyHostSchedule(id: string, scheduleId: string, command?: string): Promise<void> {
    this.legacyMainContext = undefined;
    if (this.acp || !this.agyHome || !/^managed-[a-f0-9]{48}$/.test(scheduleId)) return;
    this.assertHostScheduleOwner(id);
    const selected = this.hostSelection(id);
    if (Object.hasOwn(selected, 'hostScheduleCheckpoint') || Object.hasOwn(selected, 'mainContextBinding')) return;
    if ((command ?? 'agy') !== this.agyCommand) return;
    const pointer = this.manualSelection(id);
    const binding = this.mainContextBinding(id, selected.hostGeneration);
    if (!binding) return;
    const history = agyHostScheduleHistory(this.agyHome, id);
    try {
      verifyAgyContextHistory(await readAgyScheduleTranscript(this.agyHome, id), scheduleId, id);
    } catch { return; }
    if (isDeepStrictEqual(pointer, this.manualSelection(id)) && history === agyHostScheduleHistory(this.agyHome, id)) {
      this.legacyMainContext = { binding, history, pointer };
    }
  }
  private pinnedContextCandidate(id: string, pointer: ReturnType<AgyExecutor['hostSelection']>): boolean {
    return !Object.hasOwn(pointer, 'hostScheduleCheckpoint') || (!pointer.hostScheduleCheckpoint?.commands?.idleDenialHistory
      && this.historyChangedOnBoundDatabase(id, pointer));
  }
  private pinnedContextSelection(id: string) {
    const selection = this.manualSelection(id);
    const binding = this.mainContextBinding(id, selection.pointer.hostGeneration);
    if (!binding) throw new AgyManualResumeScheduleSkip('required');
    if (binding !== selection.pointer.mainContextBinding && !(this.legacyMainContext?.binding === binding
      && isDeepStrictEqual(selection, this.legacyMainContext.pointer)
      && this.legacyMainContext.history === agyHostScheduleHistory(this.agyHome!, id))) throw new AgyManualResumeScheduleSkip('required');
    return selection;
  }
  checkHostScheduleSession(id: string, recordedModel?: string, boundHostSchedule = false): void {
    this.assertHostScheduleOwner(id);
    if (this.relayRecoveryRequired) throw new AgyManualResumeScheduleSkip('required', true);
    const pointer = this.hostSelection(id);
    const mainGeneration = this.threadId && this.agyHome && pointer.retired === false
      && typeof pointer.hostGeneration === 'string' && (!this.hostGeneration || this.hostGeneration === pointer.hostGeneration)
      && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(pointer.hostGeneration);
    if (boundHostSchedule && (!this.acp || this.acp.exitedBetweenTurns && this.acp.sessionId === id) && mainGeneration
      && this.pinnedContextCandidate(id, pointer) && (pointer.mainContextBinding || this.legacyMainContext) && this.ownedPointerCurrent()) {
      this.pinnedContextSelection(id);
      agyHostScheduleHistory(this.agyHome!, id);
      return;
    }
    if (this.acp && pointer.mainContextBinding && pointer.mainContextBinding !== this.mainContextBinding(id, pointer.hostGeneration)) {
      throw new Error('The original AGY conversation changed.');
    }
    if (Object.hasOwn(pointer, 'manualResumeConsumedGeneration')) {
      if (mainGeneration && this.ownedPointerCurrent() && pointer.manualResumeConsumedGeneration === pointer.hostGeneration
        && !Object.hasOwn(pointer, 'hostScheduleCheckpoint')
        && (!this.acp || this.acp.sessionId === id)) {
        if (this.acp?.canScheduleAfterManualResume && pointer.hostGeneration === this.hostGeneration) return;
        throw new AgyManualResumeScheduleSkip('consumed', this.acp?.observationRestricted === true);
      }
      throw new Error('AGY recovery selection changed.');
    }
    if ((!this.acp || this.acp.exitedBetweenTurns) && mainGeneration && (this.acpLeaseUnconfirmed || this.awaitingManualRecovery)
      && this.ownedPointerCurrent() && !Object.hasOwn(pointer, 'hostScheduleCheckpoint')) {
      throw new AgyManualResumeScheduleSkip('required');
    }
    if (!this.acp) {
      if (this.cleanHostSelection(id, recordedModel).hostScheduleCheckpoint.commands?.idleDenialHistory) {
        throw new Error('AGY idle denial checkpoint permits ordinary chat only.');
      }
      return;
    }
    if (this.acp.sessionId !== id || !this.hostGeneration || pointer.hostGeneration !== this.hostGeneration) {
      throw new Error('The original AGY conversation changed.');
    }
    if (!this.acp.hostScheduleAvailable) {
      if (!mainGeneration || !this.ownedPointerCurrent()) throw new Error('The original AGY conversation changed.');
      throw new AgyHostScheduleUnavailable(this.acp.observationRestricted
        ? 'AGY live observation is unconfirmed; host scheduling is unavailable.'
        : 'AGY host timing requires a verified foreground conversation with no uncertain native work.');
    }
  }
  private ownedPointerCurrent(): boolean {
    if (!this.ownedPointer) return true;
    const stat = fs.lstatSync(this.sessionFilePath, { bigint: true });
    return stat.isFile() && stat.nlink === 1n && stat.size <= 65536n
      && stat.dev === this.ownedPointer.dev && stat.ino === this.ownedPointer.ino
      && stat.ctimeNs === this.ownedPointer.ctimeNs;
  }
  private applyPendingDelegationConnection(): void {
    if (!this.pendingDelegationConnection) return;
    this.delegationConnection = this.pendingDelegationConnection.connection;
    this.pendingDelegationConnection = undefined;
  }
  private assertHostScheduleOwner(id: string, allowTransitioning = false): void {
    if (!id || id !== this.conversationId || this.isDestroyed || this.shutdownUncertain || (!allowTransitioning && this.transitioning)
      || this.delegationWorker || this.legacy || this.scheduleOwner) {
      throw new Error('The original AGY scheduled conversation is unavailable.');
    }
  }
  isHostScheduleWaitingForCommand(sessionId: string, cwd: string, allowUnverifiedDeferral = false): boolean {
    try {
      this.assertHostScheduleOwner(sessionId);
      const pointer = this.hostSelection(sessionId);
      return this.currentWorkingDirectory === cwd && !!this.acp
        && (allowUnverifiedDeferral ? this.acp.waitingForCommandAdmission : this.acp.waitingForCommand)
        && this.acp.sessionId === sessionId && !!this.hostGeneration && pointer.retired === false
        && pointer.hostGeneration === this.hostGeneration && this.ownedPointerCurrent()
        && (!pointer.mainContextBinding || pointer.mainContextBinding === this.mainContextBinding(sessionId, pointer.hostGeneration))
        && (!Object.hasOwn(pointer, 'manualResumeConsumedGeneration')
          || pointer.manualResumeConsumedGeneration === pointer.hostGeneration && !Object.hasOwn(pointer, 'hostScheduleCheckpoint'));
    } catch { return false; }
  }
  private readWorkerProof(): NonNullable<AgyExecutor['workerProof']> {
    const file = this.sessionFilePath + '.worker-policy';
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 65536 || fs.realpathSync.native(file) !== path.join(fs.realpathSync.native(os.homedir()),
      '.remote-cli', 'agy-sessions', this.threadId + '.json.worker-policy')) throw new Error('Unsafe AGY worker proof.');
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  }
  private workerBinding(id: string): string {
    const pointer = this.hostSelection(id);
    const root = path.join(fs.realpathSync.native(os.homedir()), '.remote-cli');
    if (pointer.retired !== false || fs.realpathSync.native(this.sessionFilePath) !== path.join(root, 'agy-sessions', this.threadId + '.json')
      || fs.realpathSync.native(this.agyHome!) !== path.join(root, 'agy-homes', this.threadId!)) throw new Error('AGY worker selection changed.');
    const stat = fs.lstatSync(this.sessionFilePath, { bigint: true });
    const cwd = fs.realpathSync.native(this.currentWorkingDirectory);
    // Git recreates the checkout at the same path. Its repository directory
    // stays in place, while shared-directory workers retain the cwd itself.
    const workspaceRoot = this.disposableWorkerCheckout ? path.dirname(fs.realpathSync.native(this.disposableWorkerCheckout)) : cwd;
    const workspace = fs.statSync(workspaceRoot, { bigint: true });
    return createHash('sha256').update(JSON.stringify([id, this.threadId, this.agyHome, cwd,
      String(workspace.dev), String(workspace.ino), this.agyCommand, String(stat.dev), String(stat.ino), String(stat.ctimeNs)])).digest('hex');
  }
  private saveWorkerProof(): void {
    if (this.workerProof) this.writeNativeState(this.sessionFilePath + '.worker-policy', this.workerProof);
  }
  private assertNoRetainedSchedules(): void {
    if (this.acp?.hasJobs || this.scheduleOwner) throw new Error('AGY native notifications remain owned and unconfirmed. Settings and transport changes are unavailable; inspect /schedule list.');
  }
  private assertScheduleResettable(allowOwnedRetirement = false, detachSelection = false): void {
    if (fs.existsSync(this.sessionFilePath + '.recovery-records')) throw new Error('Archived AGY recovery records must be retained before native data erasure.');
    if (!this.scheduleOwner && fs.existsSync(this.sessionFilePath + '.native-schedules')) throw new Error('Saved AGY schedule ownership must be verified before native data erasure.');
    if (this.allocationUnconfirmed || fs.existsSync(this.sessionFilePath + '.allocation-unconfirmed')) throw new Error(`AGY allocation ownership is unconfirmed. ${agyOwnershipReview}`);
    if (fs.existsSync(this.sessionFilePath + '.checkpoint.lock')) throw new Error('AGY checkpoint transition is unconfirmed. Retry after it finishes. If it stays blocked, ask the device operator to inspect the checkpoint.');
    if (this.acpLeaseUnconfirmed && !this.acp && !detachSelection) {
      if (this.scheduleOwner || fs.existsSync(this.sessionFilePath + '.native-schedules')) throw new Error(`Saved AGY host retirement is unconfirmed and schedule ownership remains. ${agyOwnershipReview}`);
      throw new Error(agySavedSelectionDeletion);
    }
    if (this.scheduleOwner && this.scheduleOwner.sessionId !== this.conversationId) throw new Error(`AGY schedule owner does not match the original conversation. ${agyOwnershipReview}`);
    if (this.scheduleOwner && !this.scheduleOwner.retired && !(allowOwnedRetirement && this.acp?.canRetireForContextReset)) throw new Error(`AGY native notifications have unresolved ownership. ${agyOwnershipReview}`);
  }
  private historyChangedOnBoundDatabase(id: string, pointer: ReturnType<AgyExecutor['hostSelection']>): boolean {
    if (!pointer.mainContextBinding || pointer.mainContextBinding !== this.mainContextBinding(id, pointer.hostGeneration)) return false;
    try { this.cleanHostSelection(id); }
    catch (error) { return error instanceof AgyCheckpointHistoryChanged; }
    return false;
  }
  private manualSelection(id: string, cleanCheckpoint = false) {
    const pointer = cleanCheckpoint ? this.cleanHostSelection(id) : this.hostSelection(id);
    if (!this.threadId || path.basename(this.threadId) !== this.threadId || isWorkerLaneExecutorId(this.threadId) || this.delegationWorker || this.legacy
      || pointer.retired !== false || Object.hasOwn(pointer, 'hostScheduleCheckpoint') && !cleanCheckpoint && !this.historyChangedOnBoundDatabase(id, pointer)
      || typeof pointer.hostGeneration !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(pointer.hostGeneration)
      || Object.hasOwn(pointer, 'manualResumeConsumedGeneration') && pointer.manualResumeConsumedGeneration !== pointer.hostGeneration
      || fs.lstatSync(this.sessionFilePath + '.worker-policy', { throwIfNoEntry: false })) {
      throw new Error('AGY recovery requires the original checkpoint-less main chat.');
    }
    if (Object.hasOwn(pointer, 'mainContextBinding') && pointer.mainContextBinding !== this.mainContextBinding(id, pointer.hostGeneration)) {
      throw new Error('The selected AGY database or its execution configuration changed.');
    }
    const configRoot = path.join(fs.realpathSync(os.homedir()), '.remote-cli');
    if (fs.realpathSync(this.sessionFilePath) !== path.join(configRoot, 'agy-sessions', this.threadId + '.json')
      || fs.realpathSync(this.agyHome!) !== path.join(configRoot, 'agy-homes', this.threadId)) {
      throw new Error('The original AGY selection is redirected.');
    }
    const stat = fs.lstatSync(this.sessionFilePath, { bigint: true });
    return { pointer, ino: stat.ino, dev: stat.dev, ctime: stat.ctimeNs };
  }

  private verifyLiveMainSelection(id: string): void {
    const selected = this.manualSelection(id);
    if (selected.pointer.hostGeneration !== this.hostGeneration || selected.dev !== this.ownedPointer?.dev
      || selected.ino !== this.ownedPointer?.ino || selected.ctime !== this.ownedPointer?.ctimeNs) {
      throw new Error('The selected AGY conversation changed before dispatch.');
    }
  }

  private checkConfirmation(source: AgyHumanConfirmation, now = Date.now()): void {
    if (!source || typeof source.current !== 'function' || !source.current() || typeof source.originalMessageId !== 'string'
      || !/^[a-zA-Z0-9_-]{1,200}$/.test(source.originalMessageId) || !Number.isSafeInteger(source.createdAt)
      || source.createdAt <= now - FEISHU_MESSAGE_MAX_AGE_MS || source.createdAt > now + FEISHU_MESSAGE_CLOCK_SKEW_MS) throw new Error('The original Feishu message expired or its route changed.');
  }

  private readRecoveryReceipts(file: string, now: number) {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    const receipts: Record<string, number> = {};
    let updatedAt = now;
    if (stat) {
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 512 * 1024) throw new Error('Unsafe AGY message receipt storage.');
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!data || !Number.isSafeInteger(data.updatedAt) || data.updatedAt > now + FEISHU_MESSAGE_CLOCK_SKEW_MS || !data.receipts
        || typeof data.receipts !== 'object' || Array.isArray(data.receipts)) throw new Error('Invalid AGY message receipt storage.');
      updatedAt = Math.max(now, data.updatedAt);
      for (const [key, time] of Object.entries(data.receipts)) {
        if (!/^[a-f0-9]{64}$/.test(key) || typeof time !== 'number' || !Number.isSafeInteger(time)
          || time > data.updatedAt + FEISHU_MESSAGE_CLOCK_SKEW_MS) throw new Error('Invalid AGY confirmation receipt.');
        if (time > updatedAt - FEISHU_MESSAGE_MAX_AGE_MS) receipts[key] = time;
      }
    }
    return { updatedAt, receipts };
  }

  needsAgyHumanRecovery(originalMessageId: string): boolean {
    if ((this.acp && !this.acp.canRecoverForHuman) || this.resumeCurrent || !this.conversationId || this.legacy || this.delegationWorker) return false;
    const file = path.join(fs.realpathSync(os.homedir()), '.remote-cli', 'agy-confirmations.json');
    const key = createHash('sha256').update(originalMessageId).digest('hex');
    if (Object.hasOwn(this.readRecoveryReceipts(file, Date.now()).receipts, key)) throw new Error('This Feishu message already resumed AGY.');
    const pointer = this.hostSelection(this.conversationId);
    return !Object.hasOwn(pointer, 'hostScheduleCheckpoint') || this.historyChangedOnBoundDatabase(this.conversationId, pointer);
  }

  /** Runs under the thread HOME lease. The device-wide gate also serializes different threads and resets. */
  private consumeConfirmation(source: AgyHumanConfirmation): void {
    const root = path.join(fs.realpathSync(os.homedir()), '.remote-cli');
    if (fs.realpathSync(root) !== root) throw new Error('The AGY confirmation directory is redirected.');
    const file = path.join(root, 'agy-confirmations.json');
    const gate = kernelGate(file + '.gate');
    if (!gate) throw new Error('AGY message receipt storage is busy. Send a new Feishu message.');
    try {
      const now = Date.now();
      this.checkConfirmation(source, now);
      const { updatedAt, receipts } = this.readRecoveryReceipts(file, now);
      if (source.createdAt <= updatedAt - FEISHU_MESSAGE_MAX_AGE_MS) throw new Error('The original Feishu message expired.');
      const key = createHash('sha256').update(source.originalMessageId).digest('hex');
      if (Object.hasOwn(receipts, key)) throw new Error('This Feishu message was already consumed for AGY recovery.');
      if (Object.keys(receipts).length >= 4096) throw new Error('AGY message receipt storage is full. Send a new Feishu message later.');
      receipts[key] = source.createdAt;
      gate.verify();
      this.writeNativeState(file, { updatedAt, receipts });
    } finally { gate.close(); }
  }

  private async runtime(legacyNativeScheduling = false, manual?: { selection: ReturnType<AgyExecutor['manualSelection']>; history: string; source: AgyHumanConfirmation }, recoverPinned = false): Promise<AgyAcpRuntime> {
    if (this.settingsBlocked) throw new Error('Native settings are unconfirmed. Execution is blocked; use explicit context recovery.');
    if (this.acp) return this.acp;
    this.applyPendingDelegationConnection();
    if (this.isDestroyed || this.shutdownUncertain) throw new Error('AGY executor is closed or its process exit is unconfirmed.');
    if (!this.threadId || !this.agyHome) throw new Error('AGY ACP requires a thread-scoped HOME. Select a thread before chatting.');
    if (this.legacy) throw new Error(this.delegationWorker
      ? 'Legacy AGY worker history cannot execute over ACP. Use this worker card Clear action or parent /clear after task/artifact closeout; original history is retained.'
      : 'Legacy AGY conversation cannot execute over ACP. Use explicit /clear to start fresh; original native history is retained.');
    if (this.delegationWorker && this.workerProof && !this.conversationId) throw new Error('The saved AGY worker selection is missing; retained history cannot be replaced.');
    const assignment = this.agyAssignment;
    const target = assignment?.target;
    const recoveredGeneration = this.workerProof?.recoveredGeneration;
    if (assignment && target) {
      if (!this.delegationWorker || !isWorkerLaneExecutorId(this.threadId) || target.executorThreadId !== this.threadId
        || target.sessionId !== this.conversationId || target.pointer !== this.sessionFilePath
        || target.cwd !== this.currentWorkingDirectory || target.command !== this.agyCommand
        || !Number.isSafeInteger(assignment.generation) || assignment.generation <= (recoveredGeneration ?? 0)
        || recoveredGeneration !== undefined && (!Number.isSafeInteger(recoveredGeneration) || recoveredGeneration < 1)) {
        throw new Error('AGY worker assignment no longer matches the selected session.');
      }
      const { verifyAgyDeletionTarget } = await import('../delegation/AgySessionDeletion');
      await verifyAgyDeletionTarget(assignment.target, false, false, true);
    }
    // Denied retries can advance the lane without changing a legacy claim.
    // The manager rejects gaps in process-group evidence and supplies the
    // preceding generation only after both exit checks on this acquisition.
    const stranded = !!target && recoveredGeneration !== undefined
      && assignment !== undefined && assignment.previousExitGeneration === assignment.generation - 1
      && this.workerProof?.closed === false && this.workerProof.settled === false
      && this.workerProof.policy === 'hook-denial-v2' && this.workerProof.sessionId === target.sessionId
      && Object.keys(this.workerProof).length === 6
      && typeof this.workerProof.claim === 'string'
      && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(this.workerProof.claim);
    // A later clean turn does not remove older unfinished rows from the native history.
    const recoverWorkerAssignment = stranded || !!target && this.workerProof?.closed === true
      && (this.workerProof.policy === 'hook-denial-v2' && !this.workerProof.interrupted && typeof this.workerProof.settled === 'boolean'
        || this.workerProof.policy === 'worker-abort-v1' && !!this.workerProof.interrupted && this.workerProof.settled === true)
      && (this.workerProof.claim === undefined && recoveredGeneration === undefined
        || typeof this.workerProof.claim === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(this.workerProof.claim));
    let cleanGeneration: string | undefined;
    let savedCheckpoint: { commands?: AgyCommandCheckpoint; toolErrorDigest?: string; verifiedHistory?: AgyVerifiedHistory } | undefined;
    const pinnedContext = recoverPinned && this.conversationId && this.pinnedContextCandidate(this.conversationId, this.hostSelection(this.conversationId))
      ? this.pinnedContextSelection(this.conversationId) : undefined;
    const pinnedHistory = pinnedContext ? agyHostScheduleHistory(this.agyHome!, this.conversationId!) : undefined;
    if (this.conversationId) {
      if (this.scheduleOwner) throw new Error('AGY saved chat cannot safely resume: native notifications remain unconfirmed. Use a new thread.');
      const proof = this.workerProof;
      if (!manual && !pinnedContext && !this.delegationWorker && this.hostSelection(this.conversationId).hostScheduleCheckpoint) {
        const pointer = this.cleanHostSelection(this.conversationId);
        cleanGeneration = pointer.hostGeneration;
        savedCheckpoint = pointer.hostScheduleCheckpoint;
      }
      if (!manual && !pinnedContext && !cleanGeneration && (!this.resumeCurrent || this.delegationWorker) && !(this.delegationWorker && proof?.sessionId === this.conversationId
        && (proof.policy === 'hook-denial-v2' && !proof.interrupted || proof.policy === 'worker-abort-v1' && !!proof.interrupted)
        && (recoverWorkerAssignment || !target && proof.settled === true && recoveredGeneration === undefined && proof.closed === true))) {
        const guidance = this.delegationWorker ? 'Use the worker card Clear action or explicit /clear after task closeout.'
          : 'Send a fresh Feishu message to the original thread from an authenticated device. Use explicit /clear only to start fresh.';
        throw new Error(`Saved AGY ACP chat cannot safely resume: pending work is unconfirmed. ${guidance} Original history is retained.`);
      }
    }
    const env = this.buildEnv(); env.HOME = this.agyHome; env.USERPROFILE = this.agyHome;
    let scope: NativeDirectoryIdentity | undefined;
    let preexisting = new Set<string>();
    if (this.nativeObserver && !this.conversationId) {
      const root = path.join(this.agyHome, '.gemini', 'antigravity-cli');
      if (fs.realpathSync(root) !== root) throw new Error('AGY creation root is redirected.');
      const stat = fs.lstatSync(root, { bigint: true }); scope = { path: root, dev: String(stat.dev), ino: String(stat.ino) };
      const store = path.join(root, 'conversations');
      if (fs.existsSync(store) && fs.realpathSync(store) !== store) throw new Error('AGY history is redirected.');
      const names = fs.existsSync(store) ? fs.readdirSync(store) : [];
      if (names.length > 4096) throw new Error('AGY history inventory is too large.');
      preexisting = new Set(names.map(name => name.replace(/\.db(?:-wal|-shm|-journal)?$/, '')));
    }
    const original = this.conversationId;
    const firstSetup = this.resumeCurrent && original && this.unpromptedReconnect?.sessionId === original
      ? this.unpromptedReconnect : undefined;
    const hostScheduleChat = !this.delegationWorker && (!!manual || !!pinnedContext || !!cleanGeneration || !!firstSetup || !original
      && (!legacyNativeScheduling || this.delegationConnection?.groups?.includes('scheduling') === true));
    let priorHostHistories: Set<string> | undefined;
    // A controlled reconnect is single-use; a failed load cannot authorize retries.
    this.resumeCurrent = false;
    this.unpromptedReconnect = undefined;
    const savedWorker = this.workerProof;
    const interrupted = savedWorker?.interrupted;
    const setupHistory = savedWorker?.setupHistory;
    if (setupHistory !== undefined && (!recoverWorkerAssignment || !isAgyVerifiedHistory(setupHistory, true)
      || interrupted || savedWorker?.settled !== false)) throw new Error('AGY worker setup history is unconfirmed.');
    let binding: string | undefined;
    let workerDatabase: string | undefined;
    let workerLoadStore: string | undefined;
    const databaseIdentity = (id: string): string | undefined => {
      const file = path.join(fs.realpathSync.native(this.agyHome!), '.gemini', 'antigravity-cli', 'conversations', id + '.db');
      const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
      return stat?.isFile() && stat.nlink === 1n && stat.ino && fs.realpathSync.native(file) === file
        ? String(stat.dev) + '/' + String(stat.ino) : undefined;
    };
    const verifyAssignmentFiles = () => {
      if (target && (databaseIdentity(target.sessionId) !== target.createdFile.dev + '/' + target.createdFile.ino
        || createHash('sha256').update(fs.readFileSync(this.sessionFilePath)).digest('hex') !== target.pointerHash)) {
        throw new Error('AGY worker creation receipt no longer matches its database or pointer.');
      }
    };
    const verifyWorkerBinding = (id: string) => {
      if (!binding || this.workerBinding(id) !== binding || !isDeepStrictEqual(this.readWorkerProof(), this.workerProof)) {
        throw new Error('AGY worker ownership changed.');
      }
      verifyAssignmentFiles();
    };
    let firstManualPrompt = !!manual;
    const nativeDefaultModel = original && !this.delegationWorker ? this.nativeDefaultModel(this.hostSelection(original)) : undefined;
    this.acp = new AgyAcpRuntime({ command: this.agyCommand, home: this.agyHome, cwd: this.currentWorkingDirectory,
      threadId: this.threadId, env,
      recoverStoredRecords: () => {
        archiveAgyRecoveryRecords(this.sessionFilePath);
        this.allocationUnconfirmed = false;
      },
      model: this.model ?? nativeDefaultModel, nativeDefaultModel,
      effort: this.effort, autoApprove: this.autoApprove,
      sessionId: original ?? undefined, worker: this.delegationWorker,
      managedCoordinator: !!this.delegationConnection && this.delegationConnection.groups?.includes('delegation') !== false,
      hostScheduleChat, commandCheckpoint: savedCheckpoint?.commands, toolErrorDigest: savedCheckpoint?.toolErrorDigest,
      onMainRelayFault: () => { this.relayRecoveryRequired = true; },
      verifiedHistory: savedCheckpoint?.verifiedHistory ?? pinnedContext?.pointer.hostScheduleCheckpoint?.verifiedHistory,
      validatedChatLoad: !!cleanGeneration || !!pinnedContext, recoverPinnedContext: !!pinnedContext,
      workerHistory: interrupted?.prefix ?? setupHistory,
      emptyWorkerSetup: setupHistory?.count === 0,
      ...(recoverWorkerAssignment && { recoverWorkerAssignment: true }),
      prepareWorkerLoad: original && this.delegationWorker ? () => {
        binding = this.workerBinding(original);
        workerDatabase = databaseIdentity(original);
        verifyAssignmentFiles();
        // A manager-authorized assignment may observe a later passive append. Pin the
        // current store through load admission, then let the runtime verify the saved prefix.
        if (interrupted) workerLoadStore = agyHostScheduleHistory(this.agyHome!, original);
        if (!savedWorker || (!savedWorker.closed && !stranded) || (!savedWorker.settled && !recoverWorkerAssignment) || !isDeepStrictEqual(this.readWorkerProof(), savedWorker)
          || interrupted && (!isWorkerLaneExecutorId(this.threadId!) || !isAgyVerifiedHistory(interrupted.prefix, true) || interrupted.binding !== binding
            || !/^[a-f0-9]{64}$/.test(interrupted.store) || !recoverWorkerAssignment && interrupted.store !== workerLoadStore)) throw new Error('AGY worker continuation proof changed.');
      } : undefined,
      claimWorkerLoad: original && this.delegationWorker ? () => {
        // Startup can yield to native initialization and transcript IO. Verify
        // the saved identity again before replacing any prior abort proof.
        verifyWorkerBinding(original);
        if (databaseIdentity(original) !== workerDatabase
          || interrupted && workerLoadStore !== agyHostScheduleHistory(this.agyHome!, original)) {
          throw new Error('AGY worker history changed.');
        }
        this.agyAssignment = undefined;
        this.workerProof = { sessionId: original, policy: 'hook-denial-v2', settled: false, closed: false, claim: randomUUID(),
          ...(setupHistory && { setupHistory }),
          ...(recoverWorkerAssignment && { recoveredGeneration: assignment!.generation, checksTranscriptPreflight: true }) };
        this.saveWorkerProof();
      } : undefined,
      verifyWorkerLoad: original && this.delegationWorker ? afterRejection => {
        verifyWorkerBinding(original);
        if (afterRejection && (!workerDatabase || databaseIdentity(original) !== workerDatabase)) {
          throw new Error('Original AGY worker database is unavailable.');
        }
        if (interrupted && workerLoadStore !== agyHostScheduleHistory(this.agyHome!, original)) throw new Error('AGY worker history changed.');
      } : undefined,
      closeUnpromptedWorker: this.delegationWorker && (original ? target : this.nativeObserver) ? (id, history) => {
        // The manager must still authorize the next assignment. Preserve a checked
        // prefix even when the second transcript read failed before admission.
        const proof = this.workerProof;
        if (this.retiringSelection || !proof || proof.closed || proof.sessionId !== id || this.conversationId !== id) return;
        verifyWorkerBinding(id);
        if (!workerDatabase || databaseIdentity(id) !== workerDatabase) throw new Error('Original AGY worker database is unavailable.');
        this.workerProof = { ...proof, closed: true, settled: false, setupHistory: history };
        this.saveWorkerProof();
      } : undefined,
      consumeManualConfirmation: manual ? () => this.consumeConfirmation(manual.source) : undefined,
      beforeManualLoad: manual && original ? () => {
        this.checkConfirmation(manual.source);
        const selection = this.manualSelection(original);
        if (!isDeepStrictEqual(selection, manual.selection) || agyHostScheduleHistory(this.agyHome!, original) !== manual.history) {
          throw new Error('The selected AGY conversation changed before manual load.');
        }
        // Claim this generation under the hook lease. Another waiting confirmation cannot reuse it.
        this.hostGeneration = randomUUID();
        const pointer = { ...selection.pointer };
        delete pointer.hostScheduleCheckpoint;
        this.writeNativeState(this.sessionFilePath, { ...pointer, hostGeneration: this.hostGeneration,
          manualResumeConsumedGeneration: this.hostGeneration, mainContextBinding: this.mainContextBinding(original, this.hostGeneration) });
        this.acpLeaseUnconfirmed = true;
        this.awaitingManualRecovery = false;
      } : undefined,
      beforeSessionLoad: original && (cleanGeneration || firstSetup || pinnedContext) ? () => {
        const pointer = firstSetup || pinnedContext ? this.hostSelection(original) : this.cleanHostSelection(original);
        if (pinnedContext && (!isDeepStrictEqual(pinnedContext, this.pinnedContextSelection(original))
          || pinnedHistory !== agyHostScheduleHistory(this.agyHome!, original))
          || pointer.hostGeneration !== (firstSetup?.generation ?? cleanGeneration ?? pinnedContext?.pointer.hostGeneration)
          || cleanGeneration && !isDeepStrictEqual(pointer.hostScheduleCheckpoint, savedCheckpoint)
          || firstSetup && firstSetup.history !== agyHostScheduleHistory(this.agyHome!, original, true)) {
          throw new Error('AGY host-timed checkpoint was replaced.');
        }
        delete pointer.hostScheduleCheckpoint;
        delete pointer.manualResumeConsumedGeneration;
        this.hostGeneration = randomUUID();
        this.writeNativeState(this.sessionFilePath, { ...pointer, hostGeneration: this.hostGeneration,
          mainContextBinding: this.mainContextBinding(original, this.hostGeneration) });
        this.acpLeaseUnconfirmed = true;
        this.awaitingManualRecovery = false;
      } : undefined,
      mcpServers: delegationSessionServers(this.delegationConnection), mapTool: mapAgyTool,
      beforeAllocation: () => {
        if (this.delegationWorker && [this.sessionFilePath, this.sessionFilePath + '.worker-policy'].some(file =>
          fs.lstatSync(file, { throwIfNoEntry: false }))) throw new Error('AGY worker selection changed before allocation.');
        if (hostScheduleChat) {
          // Ordinary chat can still start when fresh-history provenance is unavailable.
          const root = path.join(fs.realpathSync(this.agyHome!), '.gemini', 'antigravity-cli');
          try {
            if (fs.realpathSync(root) === root) {
              const histories = new Set<string>();
              for (const directory of ['conversations', 'brain']) {
                const store = path.join(root, directory);
                if (!fs.lstatSync(store, { throwIfNoEntry: false })) continue;
                if (fs.realpathSync(store) !== store) throw new Error('AGY history is redirected.');
                const names = fs.readdirSync(store);
                if (names.length > 4096) throw new Error('AGY history inventory is too large.');
                for (const name of names) histories.add(name.split('.')[0].toLowerCase());
              }
              priorHostHistories = histories;
            }
          } catch { /* Incomplete history inventory cannot establish fresh ownership. */ }
        }
        this.writeNativeState(this.sessionFilePath + '.allocation-unconfirmed', { kind: 'agy-acp-allocation' });
      },
      saveSession: async (id, initialModel) => {
        if (original && this.delegationWorker) {
          if (id !== original) throw new Error('AGY loaded identity changed.');
          if (target) verifyWorkerBinding(original);
          if (interrupted && (!workerDatabase || databaseIdentity(id) !== workerDatabase)) throw new Error('AGY worker database was replaced during load.');
          workerDatabase = databaseIdentity(id);
        }
        if (original) { if (id !== original) throw new Error('AGY loaded identity changed.'); return; }
        this.conversationId = id; this.acpLeaseUnconfirmed = true; this.awaitingManualRecovery = false;
        this.hostGeneration = priorHostHistories && !priorHostHistories.has(id.toLowerCase()) ? randomUUID() : undefined;
        this.writeNativeState(this.sessionFilePath, { id, transport: 'acp', retired: false, savedAt: new Date().toISOString(),
          hostGeneration: this.hostGeneration,
          ...(!this.delegationWorker && initialModel && isValidModelSlug(initialModel) ? { nativeDefaultModel: initialModel } : {}) });
        fs.rmSync(this.sessionFilePath + '.allocation-unconfirmed', { force: true });
        if (this.delegationWorker) {
          binding = this.workerBinding(id);
          workerDatabase = databaseIdentity(id);
          this.workerProof = { sessionId: id, policy: 'hook-denial-v2', settled: true, closed: false, claim: randomUUID() };
          this.saveWorkerProof();
        }
        if (this.nativeObserver) {
          try {
            if (!scope || preexisting.has(id)) throw new Error('AGY allocation is not a fresh owned identity.');
            const { captureAgyDeletionTarget } = await import('../delegation/AgySessionDeletion');
            const target = await captureAgyDeletionTarget({ sessionId: id, executorThreadId: this.threadId!, home: os.homedir(), cwd: this.currentWorkingDirectory, command: this.agyCommand });
            if (target.scope.dev !== scope.dev || target.scope.ino !== scope.ino) throw new Error('AGY creation root changed.');
            await this.nativeObserver(target);
          } catch {
            if (this.workerProof) { this.workerProof.settled = false; this.saveWorkerProof(); }
            await this.nativeCaptureFailure?.();
            throw new Error('AGY creation receipt could not be persisted. No prompt was sent.');
          }
        }
      },
      beforePrompt: () => {
        if (pinnedContext && original) this.verifyLiveMainSelection(original);
        if (hostScheduleChat && this.hostGeneration && this.conversationId && this.ownedPointerCurrent()) {
          const pointer = this.hostSelection(this.conversationId);
          if (pointer.hostGeneration !== this.hostGeneration) throw new Error('AGY main conversation generation changed.');
          const binding = this.mainContextBinding(this.conversationId, this.hostGeneration);
          if (pointer.mainContextBinding && pointer.mainContextBinding !== binding) throw new Error('AGY main conversation database changed.');
          if (binding && !pointer.mainContextBinding) this.writeNativeState(this.sessionFilePath, { ...pointer, mainContextBinding: binding });
        }
        if (manual && original) {
          if (firstManualPrompt) {
            this.checkConfirmation(manual.source);
            firstManualPrompt = false;
            manual.source.current = () => false;
          }
          this.verifyLiveMainSelection(original);
        }
        if (this.workerProof) {
          verifyWorkerBinding(this.workerProof.sessionId);
          delete this.workerProof.setupHistory;
          this.workerProof.settled = false; this.saveWorkerProof();
        }
      },
      settledPrompt: reusable => {
        if (this.workerProof && !this.workerProof.closed) {
          verifyWorkerBinding(this.workerProof.sessionId);
          this.workerProof.settled = reusable; this.saveWorkerProof();
        }
      },
      workerClosed: (prefix, aborted) => {
        const proof = this.workerProof;
        if (!proof || this.retiringSelection) return;
        verifyWorkerBinding(proof.sessionId);
        if (interrupted && !prefix) proof.settled = false;
        if (prefix && (aborted || proof.settled)) {
          try {
            if (!isWorkerLaneExecutorId(this.threadId!) || !workerDatabase || databaseIdentity(proof.sessionId) !== workerDatabase) throw new Error('Original AGY worker database is unavailable.');
            proof.policy = 'worker-abort-v1';
            proof.interrupted = { binding: binding!, store: agyHostScheduleHistory(this.agyHome!, proof.sessionId), prefix };
            proof.settled = true;
          } catch { proof.settled = false; }
        }
        proof.closed = true;
        this.saveWorkerProof();
      },
      ownedSessionClosed: (id, cleanHistory, unpromptedHistory, commands, toolErrorDigest, verifiedHistory) => {
        if (id === this.conversationId) this.acpLeaseUnconfirmed = false;
        // The deletion path rechecks the installed pointer after exit. Writing
        // a checkpoint here could replace an intervening selection.
        if (this.retiringSelection) return;
        if ((cleanHistory || unpromptedHistory) && this.hostGeneration && id === this.conversationId) {
          const pointer = this.hostSelection(id);
          if (pointer.hostGeneration !== this.hostGeneration) throw new Error('AGY host-timed selection changed before retirement.');
          if (cleanHistory) {
            delete pointer.manualResumeConsumedGeneration;
            this.writeNativeState(this.sessionFilePath, { ...pointer, hostScheduleCheckpoint: {
              policy: hostCheckpointPolicy(commands?.idleDenialHistory, toolErrorDigest, verifiedHistory), generation: this.hostGeneration,
              configurationVersion: 2,
              configuration: this.checkpointConfiguration({ id, generation: this.hostGeneration,
                history: cleanHistory, commands, digest: toolErrorDigest, verified: verifiedHistory }),
              history: cleanHistory, commands, toolErrorDigest, verifiedHistory,
            } });
          } else if (unpromptedHistory && this.transitioning) {
            // Only a controlled reconnect can carry settings-only provenance across group retirement.
            this.unpromptedReconnect = { sessionId: id, generation: this.hostGeneration, history: unpromptedHistory };
          }
        }
      },
      retainScheduleOwner: (sessionId, hostId, retired) => {
        this.scheduleOwner = { sessionId, hostId, retired };
        this.writeNativeState(this.sessionFilePath + '.native-schedules', this.scheduleOwner);
      },
    });
    return this.acp;
  }
  private buildEnv(): NodeJS.ProcessEnv {
    const delegationEnv = this.delegationConnection ? delegationEnvironment(this.delegationConnection)
      : this.delegationWorker ? { REMOTE_CLI_DELEGATION_URL: undefined, REMOTE_CLI_DELEGATION_TOKEN: undefined } : {};
    const env: NodeJS.ProcessEnv = { ...process.env, ...this.tokenStorageEnv, ...delegationEnv };
    if (this.agyHome) {
      this.ensureThreadHome();
      env.HOME = this.agyHome;
      if (process.platform === 'win32') env.USERPROFILE = this.agyHome;
    }
    return env;
  }

  /**
   * Create the thread's HOME layout: auth/config files and program directories
   * symlinked from the real ~/.gemini, data directories left for agy to create
   * per-thread. Runs before every spawn and leaves any files that agy replaced
   * locally untouched rather than overwriting shared credentials.
   */
  private ensureThreadHome(): void {
    const realGemini = path.join(os.homedir(), '.gemini');
    const threadGemini = path.join(this.agyHome!, '.gemini');
    fs.mkdirSync(threadGemini, { recursive: true });
    for (const name of AGY_HOME_SHARED_FILES) this.linkShared(realGemini, threadGemini, name, 'file');
    for (const name of AGY_HOME_SHARED_DIRS) {
      if (name === 'config') {
        // An interrupted overlay transaction may temporarily have no config
        // directory. Only its kernel-gated restoration may replace that entry.
        try { fs.lstatSync(path.join(this.agyHome!, '.remote-cli-agy-hooks.owner.json')); continue; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      }
      this.linkShared(realGemini, threadGemini, name, 'dir');
    }

    const realCli = path.join(realGemini, 'antigravity-cli');
    const threadCli = path.join(threadGemini, 'antigravity-cli');
    fs.mkdirSync(threadCli, { recursive: true });
    this.linkLoginFiles(this.agyHome!);
    for (const name of AGY_CLI_SHARED_FILES) this.linkShared(realCli, threadCli, name, 'file');
    for (const name of AGY_CLI_SHARED_DIRS) {
      if (this.delegationWorker && name === 'cache') {
        // Never replace a legacy shared link. Such lanes cannot receive deletion receipts.
        if (!fs.existsSync(path.join(threadCli, name))) fs.mkdirSync(path.join(threadCli, name));
      } else this.linkShared(realCli, threadCli, name, 'dir');
    }
  }

  /** Catalog previews repair only the selected thread's native login links. */
  private linkLoginFiles(home: string): void {
    const masterCli = path.join(os.homedir(), '.gemini', 'antigravity-cli');
    const threadCli = path.join(home, '.gemini', 'antigravity-cli');
    const homes = path.join(fs.realpathSync.native(os.homedir()), '.remote-cli', 'agy-homes');
    const expected = path.join(homes, path.basename(home), '.gemini', 'antigravity-cli');
    if (path.relative(expected, fs.realpathSync.native(threadCli)) !== '' || !fs.statSync(threadCli).isDirectory()) {
      throw new Error('Cannot share AGY authentication through a redirected thread HOME.');
    }
    // A marker changes which credential AGY opens. Never complete a local
    // login with files from a different account or shadow a local legacy login.
    for (const name of AGY_LOGIN_FILES) {
      const link = path.join(threadCli, name);
      const entry = fs.lstatSync(link, { throwIfNoEntry: false });
      if (!entry) continue;
      if (entry.isSymbolicLink()) {
        const target = path.resolve(threadCli, fs.readlinkSync(link));
        if (path.relative(path.join(masterCli, name), target) === '' || !fs.statSync(link, { throwIfNoEntry: false })) continue;
      }
      console.warn(`[AgyExecutor] Thread-local ${name} replaced its shared link; preserving the thread login without adding shared credentials.`);
      return;
    }
    // Only a dangling link requires a lock. Hold it across the remaining
    // entries so a second repair cannot interleave the token and its marker.
    let gate: KernelGate | undefined;
    try {
      for (const name of AGY_LOGIN_FILES) {
        const master = path.join(masterCli, name);
        if (!fs.statSync(master, { throwIfNoEntry: false })?.isFile()) continue;
        const link = path.join(threadCli, name);
        if (fs.lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()
          && !fs.statSync(link, { throwIfNoEntry: false })) {
          gate ??= kernelGate(path.join(home, '.remote-cli-agy-file-login.gate'));
          if (!gate) throw new Error('AGY file login is being restored. Retry the model query.');
          this.repairRelocatedFileToken(link, master, expected, gate);
        }
        this.linkShared(masterCli, threadCli, name, 'file');
      }
    } finally { gate?.close(); }
  }

  private repairRelocatedFileToken(link: string, master: string, expectedDirectory: string, gate: KernelGate): void {
    const entry = fs.lstatSync(link, { bigint: true, throwIfNoEntry: false });
    if (!entry?.isSymbolicLink() || fs.statSync(link, { throwIfNoEntry: false })) return;
    const target = fs.readlinkSync(link);
    const store = path.join('.gemini', 'antigravity-cli', path.basename(link));
    const oldHome = path.dirname(path.dirname(path.dirname(target)));
    if (!path.isAbsolute(target) || target !== path.join(oldHome, store)
      || path.relative(path.join(fs.realpathSync.native(os.homedir()), store), fs.realpathSync.native(master)) !== '') {
      throw new Error('The broken AGY login link does not identify the original file store.');
    }
    const replacement = path.join(path.dirname(link), '.remote-cli-login-' + randomUUID());
    fs.symlinkSync(master, replacement, 'file');
    try {
      gate.verify();
      if (path.relative(expectedDirectory, fs.realpathSync.native(path.dirname(link))) !== '') {
        throw new Error('Cannot share AGY authentication through a redirected thread HOME.');
      }
      const current = fs.lstatSync(link, { bigint: true, throwIfNoEntry: false });
      if (!current?.isSymbolicLink() || current.ino !== entry.ino || current.dev !== entry.dev
        || fs.readlinkSync(link) !== target || fs.statSync(link, { throwIfNoEntry: false })) return;
      fs.renameSync(replacement, link);
    } finally {
      if (fs.lstatSync(replacement, { throwIfNoEntry: false })?.isSymbolicLink()) fs.unlinkSync(replacement);
    }
  }

  /**
   * Symlink one entry of the master store into the thread home. A regular
   * thread-local replacement may be stale or newer than the master. Never
   * overwrite either copy without a reliable cross-process freshness rule.
   */
  private linkShared(masterDir: string, threadDir: string, name: string, type: 'file' | 'dir'): void {
    const master = path.join(masterDir, name);
    if (!fs.existsSync(master)) return;
    const link = path.join(threadDir, name);
    if (fs.existsSync(link)) {
      let isLink = false;
      try {
        isLink = fs.lstatSync(link).isSymbolicLink();
      } catch {
        return; // lstat failed — leave the entry untouched
      }
      if (isLink) return;
      if (name === 'oauth_creds.json' || name === 'google_accounts.json' || AGY_LOGIN_FILES.includes(name)) {
        console.warn(`[AgyExecutor] Thread-local ${name} replaced its shared link; leaving both copies untouched.`);
      }
      return;
    }
    try { fs.symlinkSync(master, link, type); }
    catch (error) {
      // Another catalog query or ACP startup can establish the same link first.
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || !fs.existsSync(link)) throw error;
    }
  }

  getCurrentWorkingDirectory(): string { return this.currentWorkingDirectory; }
  getSessionId(): string | null { return this.conversationId; }
  getExecutionMetadata() {
    const metadata = configuredExecutionMetadata(this.model, this.effort);
    const reported = this.acp?.reportedModel;
    if (reported) { metadata.model = reported; metadata.modelSource = 'reported'; }
    return metadata;
  }
  async verifySettingsSelection(model: string | undefined, effort: string | undefined): Promise<void> {
    // AGY's session settings helper already verifies model aliases and thought-level replies.
    if (!this.acp?.running || model !== undefined && this.model !== model) {
      throw new Error('AGY native model confirmation is unavailable or mismatched.');
    }
    if (effort !== undefined && this.effort !== effort) throw new Error('AGY effort confirmation is unavailable.');
  }
  async reconcileModelEffort(model: string | undefined, savedEffort: string): Promise<{ cleared: boolean; effort: string }> {
    await this.verifySettingsSelection(model, undefined);
    const effort = this.acp!.confirmedSettingsEffort();
    const cleared = effort !== savedEffort;
    this.effort = cleared ? undefined : savedEffort;
    return { cleared, effort };
  }
  prepareOfflineEffortReset() {
    const runtime = this.acp, session = this.conversationId;
    const effort = this.effort;
    const saved = session ? this.manualSelection(session, Object.hasOwn(this.hostSelection(session), 'hostScheduleCheckpoint')) : undefined;
    const selection = captureSettingsSelection(this.sessionFilePath);
    const assertCurrent = () => {
      if (this.acp !== runtime || this.conversationId !== session || this.isProcessRunning()
        || this.isDestroyed || this.settingsBlocked || this.isBusy() || this.allocationUnconfirmed
        || this.scheduleOwner || this.delegationWorker || this.legacy
        || runtime && (!runtime.exitedBetweenTurns || runtime.hasJobs || runtime.pendingMutation
          || runtime.cleanupMutationPending || runtime.blocked) || this.effort !== effort) {
        throw new Error('Offline effort reset requires the same idle, confirmed settings owner.');
      }
      if (session) {
        this.assertHostScheduleOwner(session);
        if (!isDeepStrictEqual(saved, this.manualSelection(session, Object.hasOwn(saved!.pointer, 'hostScheduleCheckpoint')))) throw new Error('Settings selection changed.');
      } else if (!hasNoSettingsSelection(this.sessionFilePath)) throw new Error('Settings selection identity is unconfirmed.');
      selection();
    };
    assertCurrent();
    return { assertCurrent, apply: () => { assertCurrent(); this.effort = undefined; } };
  }
  private settingsBlocked = false;
  fenceSettings(): void { this.settingsBlocked = true; this.acp?.fenceSettings?.(); }
  canPreviewSettings(): boolean {
    return !this.settingsBlocked && !this.isDestroyed && !this.isBusy() && !this.acp && !this.conversationId
      && !this.workerProof && !this.legacy && !this.allocationUnconfirmed && !this.scheduleOwner
      && !this.acpLeaseUnconfirmed && hasNoSettingsSelection(this.sessionFilePath);
  }

  isProcessRunning(): boolean { return !!this.acp?.running; }
  isBusy(): boolean { return this.isProcessing || this.transitioning || this.shutdownUncertain || !!this.acp?.busy; }
  getSteerTarget(): string | undefined {
    if (!this.isProcessing || this.isDestroyed || this.transitioning || this.shutdownUncertain || this.retiringSelection
      || this.delegationWorker || this.settingsBlocked || this.scheduleOwner || !this.conversationId
      || this.acp?.sessionId !== this.conversationId) return;
    return this.acp.getSteerTarget();
  }
  async steerTurn(target: string, text: string): Promise<'submitted' | 'unavailable' | 'unknown'> {
    if (!target || target !== this.getSteerTarget()) return 'unavailable';
    return this.acp!.steerTurn(target, text);
  }
  hasUncertainShutdown(): boolean { return this.shutdownUncertain; }
  isWaitingInput(): boolean { return this.acp?.isWaitingInput() ?? false; }
  requiresAuthenticatedInput(): boolean { return this.acp?.requiresAuthenticatedInput ?? false; }
  cancelRecoveredInput(): void { this.acp?.cancelRecoveredInput(); }
  hasDeferredManagedTools(): boolean { return this.pendingDelegationConnection !== undefined; }
  sendInput(input: string, confirmation?: AgyHumanConfirmation): boolean { return this.acp?.sendInput(input, confirmation) ?? false; }
  respondToApproval(id: string, action: ApprovalAction): boolean { return this.acp?.respondToApproval(id, action) ?? false; }
  preservesProcessOnAbort(): boolean { return true; }
  hasPendingCancellation(): boolean { return !!this.acp?.hasJobs && !!this.acp.blocked; }
  hasPendingScheduleMutation(): boolean { return this.acp?.cleanupMutationPending ?? false; }
  // Shared destructive-settings recovery is not an AGY capability. Busy
  // transitions are already enforced by isBusy/resetContext and must not bypass
  // the caller's schedule-idle guard.
  hasPendingSettingsChange(): boolean { return false; }
  async resumeAgyChat(message: string, options: ExecuteOptions, confirmation: AgyHumanConfirmation): Promise<ExecuteResult> {
    // Copy options before awaiting startup so the confirmation cannot be redirected.
    const turn = { ...options, inactivityTimeout: options.inactivityTimeout ?? this.inactivityTimeoutMs };
    if (!message.trim() || turn.hostScheduleSessionId !== undefined || turn.resolvePrompt || turn.attachments?.length
      || this.isBusy() || !this.conversationId || this.resumeCurrent) {
      throw new Error('AGY recovery requires one fresh human text message on the original idle chat.');
    }
    const id = this.conversationId;
    if (this.acp && !this.acp.canRecoverForHuman) {
      throw new Error('The live AGY host does not require cold recovery.');
    }
    this.assertHostScheduleOwner(id);
    const source = { ...confirmation };
    const now = Date.now();
    this.checkConfirmation(source, now);
    const receiptFile = path.join(fs.realpathSync(os.homedir()), '.remote-cli', 'agy-confirmations.json');
    const { updatedAt, receipts } = this.readRecoveryReceipts(receiptFile, now);
    if (source.createdAt <= updatedAt - FEISHU_MESSAGE_MAX_AGE_MS) throw new Error('The original Feishu message expired.');
    const receiptKey = createHash('sha256').update(source.originalMessageId).digest('hex');
    if (Object.hasOwn(receipts, receiptKey)) throw new Error('This Feishu message was already consumed for AGY recovery.');
    const currentRoute = source.current;
    const questionRouteCurrent = source.routeCurrent ?? currentRoute;
    const questionRouteKey = source.routeKey;
    const onAdmitted = turn.onAgyHumanPromptAdmitted;
    if (onAdmitted) {
      turn.onAgyHumanPromptAdmitted = current => onAdmitted(() => current() && questionRouteCurrent());
    }
    let questionRuntime: AgyAcpRuntime | undefined;
    const checkAnswer = (answer: AgyHumanConfirmation) => {
      if (!questionRouteCurrent() || !questionRouteKey || answer.routeKey !== questionRouteKey) {
        throw new Error('The AGY recovery question route changed.');
      }
      this.assertHostScheduleOwner(id, true);
      if (questionRuntime !== this.acp) throw new Error('The AGY host changed before receiving the answer.');
      this.verifyLiveMainSelection(id);
      this.checkConfirmation(answer);
    };
    const questionAuth = {
      routeCurrent: () => questionRouteCurrent() && !this.isDestroyed && !this.shutdownUncertain
        && this.conversationId === id && questionRuntime === this.acp,
      check: checkAnswer,
      consume: (answer: AgyHumanConfirmation) => {
        checkAnswer(answer);
        this.consumeConfirmation(answer);
      },
    };
    const selection = this.manualSelection(id);
    this.transitioning = true;
    try {
      const history = agyHostScheduleHistory(this.agyHome!, id);
      if (this.acp) {
        const relayRecovery = !this.acp.exitedBetweenTurns;
        if (this.acp.sessionId !== id || selection.pointer.hostGeneration !== this.hostGeneration
          || relayRecovery && !selection.pointer.mainContextBinding
          || selection.dev !== this.ownedPointer?.dev || selection.ino !== this.ownedPointer?.ino
          || selection.ctime !== this.ownedPointer?.ctimeNs) throw new Error('The exited AGY host no longer owns this selection.');
        // Keep this runtime attached until both the exact group join and hook restoration succeed.
        await this.acp.close();
        if (!isDeepStrictEqual(this.manualSelection(id), selection)) throw new Error('The selected AGY conversation changed during retirement.');
        // A lost route must preserve a relay fence. A normally exited host
        // keeps its previous cold timer and deferred tool behavior.
        if (relayRecovery) this.checkConfirmation(source);
        this.acp = undefined;
        this.awaitingManualRecovery = true;
        this.applyPendingDelegationConnection();
        if (!relayRecovery) this.checkConfirmation(source);
      }
      const runtime = await this.runtime(false, { selection, history, source });
      questionRuntime = runtime;
      let completed = false;
      try {
        const result = await runtime.execute(message, { ...turn, attachments: undefined }, undefined, questionAuth);
        completed = result.success || runtime.lastTurnSettledNormally;
        if (completed && !runtime.observationRestricted) this.relayRecoveryRequired = false;
        return result;
      } finally {
        if (!completed && !runtime.needsHumanContinuation) {
          await this.stopForContextReset();
          this.acp = undefined;
          // Confirmed retirement permits correcting a saved model without loading it.
          // A fresh authenticated message still owns recovery of the original session.
          this.awaitingManualRecovery = true;
        }
      }
    } finally { this.transitioning = false; }
  }
  async execute(prompt: string, options: ExecuteOptions = {}): Promise<ExecuteResult> {
    if (this.settingsBlocked) throw new Error('Native settings are unconfirmed. Execution is blocked; use explicit context recovery.');
    if (this.isBusy() || this.isDestroyed) throw new Error('AGY executor is busy or destroyed.');
    // Reject malformed image input before starting AGY.
    for (const attachment of options.attachments ?? []) {
      if (attachment?.type === 'image') normalizeIncomingImage(attachment);
    }
    const pinned = options.hostScheduleSessionId;
    const recoverPinned = pinned !== undefined && !!options.beforeHostScheduleDispatch && !!options.resolvePrompt;
    if (pinned !== undefined) this.checkHostScheduleSession(pinned, undefined, recoverPinned);
    if (this.acp?.exitedBetweenTurns && !recoverPinned) throw new Error('AGY exited between turns. Send a fresh Feishu message to resume the original conversation.');
    this.isProcessing = true;
    try {
      if (this.acp?.exitedBetweenTurns && pinned !== undefined) {
        const selected = this.pinnedContextSelection(pinned);
        await this.acp.close();
        if (!isDeepStrictEqual(selected, this.pinnedContextSelection(pinned))) throw new Error('The exited AGY selection changed during retirement.');
        this.acp = undefined;
        this.applyPendingDelegationConnection();
        options.beforeHostScheduleDispatch?.();
      }
      const runtime = await this.runtime(false, undefined, recoverPinned);
      try { await runtime.start(); }
      catch (error) {
        if (runtime.allocationUnconfirmed) {
          this.allocationUnconfirmed = true;
          await this.nativeCaptureFailure?.();
        }
        if (!runtime.running && !this.delegationWorker) {
          this.acp = undefined;
          if (this.conversationId && !this.delegationWorker) this.awaitingManualRecovery = true;
        }
        throw error;
      }
      if (pinned !== undefined) {
        const resolve = options.resolvePrompt;
        options = { ...options, resolvePrompt: id => {
          this.checkHostScheduleSession(pinned);
          return resolve?.(id) ?? prompt;
        } };
      }
      const result = await runtime.execute(prompt, { ...options, inactivityTimeout: options.inactivityTimeout ?? this.inactivityTimeoutMs });
      if (pinned === undefined && !runtime.observationRestricted && (result.success || runtime.lastTurnSettledNormally)) {
        this.relayRecoveryRequired = false;
      }
      return result;
    } finally { this.isProcessing = false; }
  }
  async configureManagedTools(connection?: DelegationConnection): Promise<void> { await this.configureDelegation(connection); }
  async configureDelegation(connection?: DelegationConnection): Promise<void> {
    if (this.delegationWorker && connection) throw new Error('Managed child workers cannot register control tools.');
    if (sameConnection(this.delegationConnection, connection)) {
      this.pendingDelegationConnection = undefined;
      return;
    }
    if (this.isBusy()) throw new Error('AGY work or native notifications are busy.');
    this.assertNoRetainedSchedules();
    if (this.acp && (!this.acp.reusable || this.acp.requiresVerifiedReconnect && !this.acp.hostScheduleAvailable)) {
      // Keep the live chat and its scheduling fence; apply the change at the next
      // authenticated recovery or explicit reset rather than an unconfirmed reload.
      const verifiedError = this.acp.canDeferToolsAfterVerifiedError;
      if (verifiedError) {
        const id = this.acp.sessionId;
        if (!id || !this.ownedPointerCurrent()) throw new Error('The original AGY conversation changed.');
        this.checkHostScheduleSession(id);
      }
      if (this.acp.canRecoverForHuman || this.acp.needsHumanContinuation || this.acp.reusable || this.acp.canDeferForegroundTools || verifiedError) {
        this.pendingDelegationConnection = { connection };
        return;
      }
      throw new Error('AGY chat outcome is unconfirmed; reconnect was refused.');
    }
    this.transitioning = true;
    try {
      if (this.acp) {
        const requiresCheckpoint = this.acp.requiresVerifiedReconnect;
        await this.acp.close();
        this.acp = undefined;
        // runtime() must validate the saved prefix again. If close could not
        // seal it, only a new authenticated foreground message may resume it.
        this.resumeCurrent = !requiresCheckpoint;
        this.awaitingManualRecovery = true;
      }
      this.delegationConnection = connection;
      this.pendingDelegationConnection = undefined;
    } finally { this.transitioning = false; }
  }
  async setWorkingDirectory(target: string): Promise<void> {
    const resolved = this.directoryGuard.resolveWorkingDirectory(target, this.currentWorkingDirectory);
    if (resolved === this.currentWorkingDirectory) return;
    await this.resetContext(); this.currentWorkingDirectory = resolved;
  }
  async resetContext(): Promise<void> {
    if (this.isBusy()) throw new Error('Cannot clear AGY while work, native notifications or process retirement is pending.');
    if (this.acp?.running && !this.acp.canRetireForContextReset) throw new Error('Cannot clear AGY while native notifications or task mutations are active.');
    this.transitioning = true;
    try {
      if (this.acp) { await this.acp.close(); this.acp = undefined; }
      archiveAgyRecoveryRecords(this.sessionFilePath);
      this.allocationUnconfirmed = false;
      this.scheduleOwner = undefined;
      this.applyPendingDelegationConnection();
      if (this.acpLeaseUnconfirmed && !this.legacy) {
        if (!detachAgySelection(this.sessionFilePath)) throw new Error('AGY selection changed; clear was refused.');
      } else fs.rmSync(this.sessionFilePath, { force: true });
      this.settingsBlocked = false; this.conversationId = null; this.legacy = false; this.acpLeaseUnconfirmed = false; this.awaitingManualRecovery = false; this.resumeCurrent = false;
      this.relayRecoveryRequired = false;
      this.hostGeneration = undefined;
      this.ownedPointer = undefined;
      this.unpromptedReconnect = undefined;
      this.workerProof = undefined;
      fs.rmSync(this.sessionFilePath + '.worker-policy', { force: true });
    } finally { this.transitioning = false; }
  }
  async stopForContextReset(): Promise<void> {
    if (!this.acp) return;
    // Keep admission fenced until close joins the original runtime's process group.
    this.shutdownUncertain = true;
    try { await this.acp.close(); }
    catch (cause) {
      if (this.delegationWorker) throw cause;
      throw new Error('AGY host retirement is unconfirmed. To reset this conversation, retry /clear in the original thread once the host can exit. Its native history is retained.', { cause });
    }
    this.shutdownUncertain = false;
  }
  private async retireUnsettledRuntime(runtime: AgyAcpRuntime): Promise<void> {
    if (this.acp !== runtime || this.delegationWorker || runtime.hasJobs) return;
    this.shutdownUncertain = true;
    try {
      await runtime.close();
    } catch {
      // Keep this.acp attached and shutdownUncertain=true so retirement stays
      // retryable without pretending the process exited or permitting overlap.
      return;
    }
    this.shutdownUncertain = false;
    // Keep the retired relay fence attached until a fresh human confirmation.
    // Detaching here could let a bound timer use ordinary cold recovery.
    if (this.acp === runtime && !(runtime.canRecoverForHuman && !runtime.exitedBetweenTurns)) {
      this.acp = undefined;
      if (this.conversationId) this.awaitingManualRecovery = true;
    }
  }
  async abort(reason?: 'cancelled' | 'timed_out'): Promise<boolean> {
    if (this.acp && !this.delegationWorker && (this.shutdownUncertain || this.acp.canRetireUnsettledRequest || this.acp.canAbortRelayCommands)) {
      if (reason === 'timed_out') return false;
      if (this.isProcessing || this.transitioning) return false;
      await this.retireUnsettledRuntime(this.acp);
      return !this.shutdownUncertain;
    }
    return await this.acp?.abort(reason) ?? false;
  }
  abortStatusMessage(): string {
    return this.acp?.hasJobs ? 'AGY foreground interrupted; native timers may still queue reminders and dispatch is blocked. Inspect /schedule list. No work is replayed.'
      : 'AGY foreground cancelled. Completed tool side effects remain; unconfirmed outcomes stay blocked.';
  }
  async destroy(): Promise<void> {
    this.isDestroyed = true;
    await this.stopForContextReset();
  }
  async waitForExit(): Promise<void> { if (this.isDestroyed) await this.destroy(); }
  async waitForManagedProcessGroupExit(): Promise<void> {
    if (!this.delegationWorker) throw new Error('AGY process-group verification requires a managed worker.');
    // Allocation and history ownership do not prove whether the process group is alive.
    // Keep failed worker runtimes so this joins their exact group even after startup cleanup.
    await this.acp?.waitForManagedProcessGroupExit();
  }
  observeNativeSessionCreation(observer: (target: AgyDeletionTarget) => Promise<void>, onFailure?: () => Promise<void>): void {
    if (!this.delegationWorker || !this.threadId?.startsWith('delegate-lane-') || this.acp) throw new Error('AGY native observation requires an unstarted managed worker.');
    this.nativeObserver = observer; this.nativeCaptureFailure = onFailure;
  }
  private async settings(change: { model?: string; effort?: string; mode?: string; resetModel?: boolean; resetEffort?: boolean }): Promise<void> {
    this.assertNoRetainedSchedules();
    if (this.isBusy() || this.isDestroyed) throw new Error('AGY is busy or destroyed.');
    if (!this.acp && this.conversationId && !this.delegationWorker && !this.legacy && !this.resumeCurrent) {
      const pointer = this.hostSelection(this.conversationId);
      if (Object.hasOwn(pointer, 'hostScheduleCheckpoint')) {
        // Loading consumes the checkpoint before a native control can run.
        this.cleanHostSelection(this.conversationId);
      }
      throw new Error('Send a normal message in this AGY thread to resume the saved conversation before changing settings, then retry.');
    }
    this.transitioning = true;
    let runtime: AgyAcpRuntime | undefined;
    try { runtime = await this.runtime(); await runtime.changeSettings(change); }
    catch (error) {
      if (runtime?.allocationUnconfirmed) {
        this.allocationUnconfirmed = true;
        await this.nativeCaptureFailure?.();
      }
      if (runtime && !runtime.running && !this.delegationWorker) {
        this.acp = undefined;
      }
      throw error;
    }
    finally { this.transitioning = false; }
  }
  private nativeDefaultModel(pointer: ReturnType<AgyExecutor['hostSelection']>): string | undefined {
    return typeof pointer.nativeDefaultModel === 'string' && isValidModelSlug(pointer.nativeDefaultModel)
      ? pointer.nativeDefaultModel : undefined;
  }
  /** Record only the preference. Foreground recovery retains ownership of loading the pointer. */
  async configureAgyRecoveryModel(model: string | undefined, persist?: () => Promise<void>): Promise<ExecuteResult | undefined> {
    const id = this.conversationId;
    if (!id || this.delegationWorker || this.legacy || this.resumeCurrent || this.acp && !this.acp.exitedBetweenTurns) return;
    if (!this.acp && this.ownedPointer && !this.awaitingManualRecovery) return;
    const pointer = this.hostSelection(id);
    // Preference writes must not consume clean checkpoints or change timer admission.
    const cleanCheckpoint = Object.hasOwn(pointer, 'hostScheduleCheckpoint');
    if (!pointer.hostGeneration) return;
    if (this.isBusy()) throw new Error('AGY is busy.');
    this.assertHostScheduleOwner(id);
    if (this.acp) this.verifyLiveMainSelection(id);
    let original = this.manualSelection(id, cleanCheckpoint);
    if (model === undefined && !this.nativeDefaultModel(pointer)) {
      throw new Error('The original AGY native model default was not recorded. Select an explicit model; the saved preference was not changed.');
    }
    this.transitioning = true;
    try {
      if (model !== undefined && !(await this.listModels()).some(entry => entry.id === model)) {
        return { success: false, error: 'The requested model is unavailable in the current AGY model catalog.' };
      }
      this.assertHostScheduleOwner(id, true);
      if (!isDeepStrictEqual(this.manualSelection(id, cleanCheckpoint), original)) throw new Error('The selected AGY conversation changed.');
      if (cleanCheckpoint && !Object.hasOwn(original.pointer.hostScheduleCheckpoint, 'configurationVersion')) {
        // Migrate only after full legacy configuration, history and ownership validation.
        // This write does not claim a native host or consume recovery admission.
        const checkpoint = original.pointer.hostScheduleCheckpoint;
        const migrated = { ...original.pointer, hostScheduleCheckpoint: { ...checkpoint, configurationVersion: 2,
          configuration: this.checkpointConfiguration({ id, generation: checkpoint.generation, history: checkpoint.history,
            commands: checkpoint.commands, digest: checkpoint.toolErrorDigest, verified: checkpoint.verifiedHistory }) } };
        const owned = this.ownedPointer;
        try { this.writeNativeState(this.sessionFilePath, migrated); } finally { this.ownedPointer = owned; }
        original = this.manualSelection(id, true);
      }
      await persist?.();
      try {
        this.assertHostScheduleOwner(id, true);
        if (!isDeepStrictEqual(this.manualSelection(id, cleanCheckpoint), original)) throw new Error('Selection changed.');
      } catch {
        throw new Error('AGY model preference may already be saved, but the conversation changed during persistence. Reopen settings to inspect the saved preference; native confirmation is still pending.');
      }
      this.model = model;
      return { success: true, modelPendingConfirmation: true,
        output: `AGY model configured: ${model ?? 'original native default'}. Native confirmation is pending the next admitted prompt in this thread.` };
    } finally { this.transitioning = false; }
  }
  async setModel(model: string): Promise<ExecuteResult> {
    const deferred = await this.configureAgyRecoveryModel(model);
    if (deferred) return deferred;
    await this.settings({ model }); this.model = model;
    return { success: true, output: `AGY model confirmed: ${model}.` };
  }
  /** AGY-specific control; no shared backend mode semantics are changed. */
  async setMode(mode: string): Promise<ExecuteResult> {
    await this.settings({ mode });
    return { success: true, output: `AGY mode confirmed: ${mode}.` };
  }
  async clearModel(): Promise<void> {
    if (await this.configureAgyRecoveryModel(undefined)) return;
    await this.settings({ resetModel: true }); this.model = undefined;
  }
  async setEffort(effort: string): Promise<ExecuteResult> {
    const value = effort.trim().toLowerCase();
    if (value !== 'auto' && !SUPPORTED_EFFORTS.includes(value as typeof SUPPORTED_EFFORTS[number])) return { success: false, settingsMutation: 'none', error: 'Supported AGY efforts: auto, low, medium, high.' };
    await this.settings(value === 'auto' ? { resetEffort: true } : { effort: value });
    this.effort = value === 'auto' ? undefined : value;
    return { success: true, output: `AGY effort confirmed: ${value}.` };
  }
  async withNativeScheduleOperation<T>(id: string, current: () => boolean, run: () => Promise<T>, inTurn: boolean): Promise<T> {
    if (this.transitioning || this.shutdownUncertain) throw new Error('AGY context transition is pending.');
    return (await this.runtime(true)).withOperation(id, current, run, inTurn);
  }
  nativeScheduleAction(id: string) { return this.acp?.action(id); }
  async getAccountUsage(): Promise<string | null> {
    let env: NodeJS.ProcessEnv;
    try {
      env = this.buildEnv();
    } catch (error) {
      console.warn('[AgyExecutor] Account usage environment is unavailable:', error);
      return null;
    }

    const [usage, credits] = await Promise.all([
      this.runInformationalCommand('/usage', env),
      this.runInformationalCommand('/credits', env),
    ]);
    const sections = [
      usage ? `Model quota:\n${usage}` : null,
      credits ? `Credits:\n${credits}` : null,
    ].filter((section): section is string => section !== null);
    return sections.length > 0 ? sections.join('\n\n') : null;
  }

  private runInformationalCommand(
    command: '/usage' | '/credits',
    env: NodeJS.ProcessEnv,
  ): Promise<string | null> {
    return new Promise((resolve) => {
      execFile(this.agyCommand, ['-p', command], {
        cwd: this.currentWorkingDirectory,
        env,
        encoding: 'utf8',
        timeout: ACCOUNT_USAGE_TIMEOUT_MS,
        maxBuffer: ACCOUNT_USAGE_MAX_BUFFER,
      }, (error, stdout) => {
        if (error) {
          console.warn(`[AgyExecutor] ${command} is unavailable: ${error.message}`);
          resolve(null);
          return;
        }
        resolve(stripAnsi(stdout).trim() || null);
      });
    });
  }

  private redactCatalogDiagnostic(raw: unknown): string {
    let text = stripAnsi(typeof raw === 'string' ? raw : raw instanceof Error ? raw.message : String(raw ?? ''))
      .replace(/[\r\n\t]+/g, ' ');
    for (const candidate of [this.agyHome, os.homedir()]) {
      if (candidate && candidate.length > 1) text = text.split(candidate).join('[PATH]');
    }
    text = text
      .replace(/(?:Bearer\s+\S+|token[=:\s]+\S+|ya29\.[A-Za-z0-9._-]+|sk-[A-Za-z0-9_-]+)/gi, '[REDACTED]')
      .replace(/(?:\/(?:home|Users)\/[^\s'"]+|[A-Za-z]:\\Users\\[^\s'"]+)/g, '[PATH]')
      .trim();
    return text.length > 200 ? text.slice(0, 197) + '...' : text;
  }

  async listModels(context?: { threadId: string }): Promise<ExecutorModelInfo[]> {
    // An existing thread may have its own provider settings. Before its first
    // launch (including metadata previews), query the shared account directly.
    if (context && !/^[a-zA-Z0-9_-]{1,128}$/.test(context.threadId)) throw new Error('Invalid AGY catalog thread ID.');
    const home = context ? path.join(os.homedir(), '.remote-cli', 'agy-homes', context.threadId) : this.agyHome;
    const env: NodeJS.ProcessEnv = { ...process.env, ...this.tokenStorageEnv };
    try {
      if (home && fs.existsSync(path.join(home, '.gemini', 'antigravity-cli'))) {
        this.linkLoginFiles(home);
        env.HOME = home;
        env.USERPROFILE = home;
      }
    } catch (error) {
      console.warn('[AgyExecutor] Model catalog setup failed:', this.redactCatalogDiagnostic(error));
      throw error;
    }
    return new Promise((resolve, reject) => {
      execFile(
        this.agyCommand,
        ['models'],
        { cwd: this.currentWorkingDirectory, env, timeout: 10_000, maxBuffer: 1024 * 1024 },
        (error, stdout, stderr) => {
          if (error) {
            const err = error as NodeJS.ErrnoException & { killed?: boolean; signal?: NodeJS.Signals | null };
            console.warn('[AgyExecutor] Model catalog query failed:', {
              code: err.code ?? null,
              signal: err.signal ?? null,
              killed: err.killed === true,
              detail: this.redactCatalogDiagnostic(stderr || error.message),
            });
            reject(new Error(`Failed to list AGY models: ${error.message}`));
            return;
          }
          try {
            const models = parseAgyModels(stdout, this.acp?.reportedModel ?? this.model);
            if (!models.length) {
              throw new Error('AGY returned no usable model entries. Refresh and check the installed AGY version.');
            }
            resolve(models);
          } catch (parseError) {
            console.warn('[AgyExecutor] Model catalog parse failed:', this.redactCatalogDiagnostic(parseError));
            reject(parseError);
          }
        }
      );
    });
  }

  async listEfforts(): Promise<ExecutorEffortInfo> {
    return {
      choices: SUPPORTED_EFFORTS.map((effort) => ({
        value: effort,
        displayName: effort,
      })),
      current: this.effort,
      default: undefined,
      supportsReset: true,
    };
  }

  async compactWhenFull(_onStream?: (chunk: string) => void): Promise<ExecuteResult> {
    this.assertNoRetainedSchedules();
    if (this.delegationWorker || this.legacy || this.settingsBlocked || this.isDestroyed || this.isBusy()
      || this.retiringSelection || this.allocationUnconfirmed) {
      throw new Error('AGY compaction requires an idle, confirmed main conversation.');
    }
    const runtime = this.acp, id = this.conversationId;
    if (!id) return { success: false, error: 'No active AGY conversation to compact.' };
    if (!runtime || runtime.exitedBetweenTurns) {
      throw new Error('Send a normal message in this AGY thread to resume the saved conversation before running /compact.');
    }
    const assertCurrent = () => {
      if (runtime !== this.acp || this.conversationId !== id || runtime.sessionId !== id || !runtime.running
        || runtime.exitedBetweenTurns || this.isDestroyed || this.shutdownUncertain || this.settingsBlocked) {
        throw new Error('The selected AGY conversation changed during compaction.');
      }
      this.assertNoRetainedSchedules();
      this.verifyLiveMainSelection(id);
    };
    this.transitioning = true;
    try { return await runtime.compact(this.inactivityTimeoutMs, assertCurrent); }
    finally { this.transitioning = false; }
  }

  canRetireAgySelection(threadId: string): boolean {
    if (this.delegationWorker || threadId !== this.threadId) throw new Error('AGY deletion requires the original main thread.');
    if (this.isBusy() || this.acp && !this.acp.canRetireForContextReset) throw new Error('AGY native work is still active.');
    if (this.scheduleOwner && this.scheduleOwner.sessionId !== this.conversationId) {
      throw new Error(`AGY schedule owner does not match the original conversation. ${agyOwnershipReview}`);
    }
    if (this.scheduleOwner && !this.scheduleOwner.retired && !this.acp?.canRetireForContextReset) {
      throw new Error(`AGY native notifications have unresolved ownership. ${agyOwnershipReview}`);
    }
    if (fs.existsSync(this.sessionFilePath + '.recovery-records')
      || this.allocationUnconfirmed || fs.existsSync(this.sessionFilePath + '.allocation-unconfirmed')
      || fs.existsSync(this.sessionFilePath + '.checkpoint.lock')
      || (!this.scheduleOwner && fs.existsSync(this.sessionFilePath + '.native-schedules'))) {
      return false;
    }
    if (!this.acp || !this.conversationId || this.legacy) return false;
    if (this.acp.sessionId !== this.conversationId) throw new Error('AGY session ownership changed before deletion.');
    const stat = fs.lstatSync(this.sessionFilePath, { bigint: true });
    if (!this.ownedPointer || stat.dev !== this.ownedPointer.dev || stat.ino !== this.ownedPointer.ino
      || stat.ctimeNs !== this.ownedPointer.ctimeNs || !stat.isFile() || stat.nlink !== 1n || stat.size > 65536n) {
      throw new Error('The selected AGY conversation changed before deletion.');
    }
    const pointer = JSON.parse(fs.readFileSync(this.sessionFilePath, 'utf8'));
    if (pointer.transport !== 'acp' || pointer.id !== this.conversationId || pointer.hostGeneration !== this.hostGeneration) {
      throw new Error('The selected AGY conversation changed before deletion.');
    }
    return true;
  }

  async retireAgySelection(threadId: string): Promise<void> {
    const owned = this.canRetireAgySelection(threadId);
    this.retiringSelection = true;
    try { await this.destroy(); } finally { this.retiringSelection = false; }
    if (owned) {
      this.assertScheduleResettable();
      if (this.acpLeaseUnconfirmed || !this.canRetireAgySelection(threadId)) throw new Error('AGY session retirement is unconfirmed.');
      fs.unlinkSync(this.sessionFilePath);
      syncDirectory(path.dirname(this.sessionFilePath));
      this.conversationId = null;
    }
  }

  async deleteThreadData(_threadId: string): Promise<void> {
    if (fs.existsSync(this.sessionFilePath + '.detached-acp')) throw new Error('Detached AGY history has unconfirmed predecessor ownership; data erasure is refused.');
    this.assertScheduleResettable(true); await this.destroy(); this.assertScheduleResettable();
    if (this.delegationWorker) return;
    fs.rmSync(this.sessionFilePath, { force: true }); this.conversationId = null;
    if (this.scheduleOwner?.retired) { fs.rmSync(this.sessionFilePath + '.native-schedules', { force: true }); this.scheduleOwner = undefined; }
    if (this.agyHome) fs.rmSync(this.agyHome, { recursive: true, force: true });
  }
}
