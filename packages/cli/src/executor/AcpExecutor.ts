import { normalizeIncomingImage } from '../utils/IncomingImage';
import { SettingsPreviewFile } from '../settings/SettingsPreviewFile';
import { captureSettingsSelection, hasNoSettingsSelection } from '../settings/SettingsBootstrap';
import { hasDelegationTools } from '../managed/contract';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DirectoryGuard } from '../security/DirectoryGuard';
import type { ExecuteOptions, ExecuteResult, ExecutorModelInfo, ExecutorEffortInfo, IExecutor } from './IExecutor';
import { configuredExecutionMetadata } from './ExecutionMetadata';
import { AcpClient, type AcpEventCallbacks, type AcpToolCallUpdate, type AcpTransport } from './acp/AcpClient';
import type { AcpConfigOption, AcpConfigOptionValue, AcpContentBlock, AcpMcpServer, AcpPermissionOption, AcpSessionResult } from './acp/AcpTypes';
import { delegationSessionServers, sameConnection, type DelegationConnection } from '../delegation/contract';
import { assertWorkingDirectoryExists } from '../utils/WorkingDirectory';
import { ActivityTracker, extractTodoPlan } from './Activity';
import { captureHistoryTarget, historyIdentity, verifyHistoryDirectory, type HistoryEntry } from '../delegation/NativeHistoryFiles';
import { kimiDeletionCapability } from '../delegation/KimiSessionDeletion';
import type { NativeSessionDeletionTarget } from '../delegation/NativeSessionDeletion';

const CANCEL_GRACE_MS = 3_000;

export interface AcpExecutorOptions {
  model?: string;
  effort?: string;
  autoApprove?: boolean;
  initialWorkingDirectory?: string;
  acpCommand: string;
  acpArgs: string[];
  backendLabel: string;
  sessionNamespace: string;
  effortConfigId: string;
  effortAutoValue: string;
  installCommand: string;
  authCommand: string;
  threadId?: string;
  delegationWorker?: boolean;
  /** Override session pointer storage for isolated tests. */
  sessionBaseDir?: string;
  clientFactory?: (callbacks: AcpEventCallbacks, cwd: string) => AcpTransport;
  /** Opt-in to track and cancel a transport even before session initialization finishes. */
  managedLifecycle?: boolean;
  /** Native approval modes, for backends whose tool policy is separate from ACP permissions. */
  approvalModes?: { automatic: string; manual: string };
  /** Build a process-local environment immediately before spawning the transport. */
  spawnEnvironment?: () => NodeJS.ProcessEnv;
  /** Only Kimi's audited ACP creation path opts into native deletion receipts. */
  nativeDeletion?: { home: string; root: string };
  /** Persist an owned native storage scope before the corresponding transport starts. */
  prepareNativeSession?: (cwd: string) => Promise<void>;
  /** Capture backend-specific ownership only after newSession and pointer persistence. */
  nativeSessionCapture?: (session: {
    sessionId: string; executorThreadId: string; pointer: string; cwd: string;
    command: string; initialized: unknown;
  }) => Promise<NativeSessionDeletionTarget>;
}

interface QueuedCommand {
  prompt: string;
  options: ExecuteOptions;
  resolve: (result: ExecuteResult) => void;
  reject: (error: Error) => void;
}

interface SessionSelection {
  nativeDefaults?: boolean;
  model?: string;
  hostSessionId?: string;
  assertCurrent(): void;
}

interface ActiveCallbacks {
  onStream?: (chunk: string) => void;
  onDisplayText?: ExecuteOptions['onDisplayText'];
  onActivity?: ExecuteOptions['onActivity'];
  onToolUse?: ExecuteOptions['onToolUse'];
  onToolResult?: ExecuteOptions['onToolResult'];
  onPlanMode?: ExecuteOptions['onPlanMode'];
  onImage?: ExecuteOptions['onImage'];
  /** Present only on host-scheduled runs: required input is cancelled, never awaited. */
  onUnattendedInputRequired?: () => void;
}

interface PendingPermission {
  title: string;
  options: AcpPermissionOption[];
  isQuestion: boolean;
  resolve: (index: number) => void;
}

function unattendedOnce(options: ExecuteOptions): (() => void) | undefined {
  const report = options.onUnattendedInputRequired;
  if (!report) return undefined;
  let reported = false;
  return () => {
    if (reported) return;
    reported = true;
    report();
  };
}

function mapAcpToolCall(tool: AcpToolCallUpdate): { name: string; input: Record<string, unknown> } {
  if (tool.rawInput && typeof tool.rawInput === 'object' && !Array.isArray(tool.rawInput)) {
    return { name: mapAcpToolName(tool.kind, tool.title), input: tool.rawInput as Record<string, unknown> };
  }
  const title = tool.title ?? tool.toolCallId;
  const key = tool.kind === 'read' || tool.kind === 'write' ? 'file_path'
    : tool.kind === 'list' ? 'pattern'
      : 'command';
  return { name: mapAcpToolName(tool.kind, tool.title), input: { [key]: title } };
}

function mapAcpToolName(kind?: string, title?: string): string {
  if (kind === 'execute' || kind === 'exec') return 'Bash';
  if (kind === 'read') return 'Read';
  if (kind === 'write' || kind === 'edit') return 'Edit';
  if (kind === 'list' || kind === 'search') return 'Glob';
  return kind || title || 'Tool';
}

function acpToolResult(tool: AcpToolCallUpdate): { content: string; diff?: string } {
  const text: string[] = [];
  const diffs: string[] = [];
  for (const block of tool.content ?? []) {
    if (block.type === 'text') text.push(String(block.text ?? ''));
    else if (block.type === 'content' && block.content && typeof block.content === 'object') {
      const nested = block.content as Record<string, unknown>;
      if (nested.type === 'text') text.push(String(nested.text ?? ''));
      else text.push(JSON.stringify(nested));
    } else if (block.type === 'diff') {
      const filePath = String(block.path ?? 'file');
      const oldText = String(block.oldText ?? '');
      const newText = String(block.newText ?? '');
      diffs.push([
        `--- a/${filePath}`,
        `+++ b/${filePath}`,
        ...oldText.split('\n').map((line) => `-${line}`),
        ...newText.split('\n').map((line) => `+${line}`),
      ].join('\n'));
    } else if ('resource' in block) text.push(JSON.stringify(block.resource));
  }
  if (text.length === 0 && tool.rawOutput !== undefined) {
    text.push(typeof tool.rawOutput === 'string' ? tool.rawOutput : JSON.stringify(tool.rawOutput));
  }
  return { content: text.filter(Boolean).join('\n'), ...(diffs.length ? { diff: diffs.join('\n') } : {}) };
}

/** Flatten ACP select options supporting both flat items and grouped options containers. */
export function parseAcpSelectOptions(rawOptions: unknown): AcpConfigOptionValue[] {
  if (!Array.isArray(rawOptions)) {
    throw new Error('ACP select options must be an array');
  }
  const result: AcpConfigOptionValue[] = [];
  for (const item of rawOptions) {
    if (!item || typeof item !== 'object') {
      throw new Error(`Unsupported ACP option shape: ${JSON.stringify(item)}`);
    }
    if ('options' in item && Array.isArray((item as any).options)) {
      const groupName = typeof (item as any).group === 'string'
        ? (item as any).group
        : typeof (item as any).name === 'string'
          ? (item as any).name
          : undefined;
      for (const child of (item as any).options) {
        if (!child || typeof child !== 'object' || typeof child.value !== 'string') {
          throw new Error(`Unsupported ACP grouped option shape: ${JSON.stringify(child)}`);
        }
        result.push({
          value: child.value,
          name: typeof child.name === 'string' ? child.name : child.value,
          description: typeof child.description === 'string' ? child.description : undefined,
          group: typeof child.group === 'string' ? child.group : groupName,
        });
      }
    } else if (typeof (item as any).value === 'string') {
      result.push({
        value: (item as any).value,
        name: typeof (item as any).name === 'string' ? (item as any).name : (item as any).value,
        description: typeof (item as any).description === 'string' ? (item as any).description : undefined,
        group: typeof (item as any).group === 'string' ? (item as any).group : undefined,
      });
    } else {
      throw new Error(`Unsupported ACP option shape: ${JSON.stringify(item)}`);
    }
  }
  return result;
}

/** Shared executor implementation for CLI backends that expose ACP over stdio. */
export abstract class AcpExecutor implements IExecutor {
  private readonly directoryGuard: DirectoryGuard;
  private readonly autoApprove: boolean;
  private readonly threadId?: string;
  private readonly backendLabel: string;
  private readonly effortConfigId: string;
  private readonly effortAutoValue: string;
  private readonly installCommand: string;
  private readonly authCommand: string;
  private readonly sessionFilePath: string;
  private readonly clientFactory: (callbacks: AcpEventCallbacks, cwd: string) => AcpTransport;
  private currentWorkingDirectory: string;
  private model?: string;
  private effort?: string;
  private client: AcpTransport | null = null;
  private initializingSession?: Promise<{ client: AcpTransport; sessionId: string }>;
  private requireOriginalSession = false;
  private readonly transports = new Map<AcpTransport, boolean>();
  private readonly delegationWorker: boolean;
  private readonly pendingExits = new Set<Promise<void>>();
  private readonly workerTransports = new Set<AcpTransport>();
  private delegationConnection?: DelegationConnection;
  private replayingSession = false;
  private sessionId: string | null = null;
  private nativeObserver?: (target: NativeSessionDeletionTarget) => Promise<void>;
  private nativeCaptureFailure?: () => Promise<void>;
  private nativeCaptureUnconfirmed = false;
  private nativeReceiptOperations = 0;
  private configOptions: AcpConfigOption[] = [];
  private catalogLifecycleRevision = 0;
  private refreshedModelOption?: AcpConfigOption;
  private reportedConfigOptions: AcpConfigOption[] = [];
  private activeCallbacks: ActiveCallbacks = {};
  private commandQueue: QueuedCommand[] = [];
  private isProcessing = false;
  private hostTurn = false;
  private hostPromptClient?: AcpTransport;
  private isDestroyed = false;
  private abortTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingPermission: PendingPermission | null = null;
  private activeToolCalls = new Map<string, AcpToolCallUpdate>();
  private readonly activityTracker = new ActivityTracker();

  protected constructor(directoryGuard: DirectoryGuard, private readonly options: AcpExecutorOptions) {
    this.directoryGuard = directoryGuard;
    this.model = options.model;
    this.effort = options.effort;
    this.autoApprove = options.autoApprove ?? true;
    this.threadId = options.threadId;
    this.delegationWorker = options.delegationWorker ?? false;
    this.backendLabel = options.backendLabel;
    this.effortConfigId = options.effortConfigId;
    this.effortAutoValue = options.effortAutoValue;
    this.installCommand = options.installCommand;
    this.authCommand = options.authCommand;
    const command = options.acpCommand;
    const args = options.acpArgs;
    this.clientFactory = options.clientFactory
      ?? ((callbacks, cwd) => new AcpClient(command, args, cwd, callbacks, this.isDelegationManaged(), {
        delegationWorker: this.delegationWorker, env: options.spawnEnvironment?.(),
      }));

    try {
      this.currentWorkingDirectory = options.initialWorkingDirectory
        ? this.directoryGuard.resolveWorkingDirectory(options.initialWorkingDirectory)
        : process.cwd();
    } catch (error) {
      console.warn(`[${this.backendLabel}Executor] Failed to use initial working directory`, error);
      this.currentWorkingDirectory = process.cwd();
    }

    const sessionsDir = options.sessionBaseDir
      ?? path.join(os.homedir(), '.remote-cli', options.sessionNamespace);
    fs.mkdirSync(sessionsDir, { recursive: true });
    this.sessionFilePath = path.join(sessionsDir, `${this.threadId ?? 'default'}.json`);
    this.loadSessionPointer();
  }

  execute(prompt: string, options: ExecuteOptions = {}): Promise<ExecuteResult> {
    if (this.settingsBlocked) return Promise.reject(new Error('Native settings are unconfirmed. Execution is blocked; use explicit context recovery.'));
    if (this.isDestroyed) return Promise.reject(new Error('Executor has been destroyed'));
    if (options.hostScheduleSessionId !== undefined && (this.isBusy() || this.nativeReceiptOperations)) {
      return Promise.resolve({ success: false, error: 'The original scheduled conversation is busy.' });
    }
    return new Promise((resolve, reject) => {
      this.commandQueue.push({ prompt, options, resolve, reject });
      void this.processQueue();
    });
  }

  getCurrentWorkingDirectory(): string {
    return this.currentWorkingDirectory;
  }

  async configureManagedTools(connection?: DelegationConnection): Promise<void> {
    if (this.delegationWorker && connection) throw new Error('Managed child workers cannot register control tools.');
    await this.configureDelegation(connection);
  }

  async configureDelegation(connection?: DelegationConnection): Promise<void> {
    if (sameConnection(this.delegationConnection, connection)) return;
    if (this.isProcessing) throw new Error('Cannot change delegation during an active turn');
    this.destroyClient();
    await this.waitForExit();
    if (this.isDestroyed) throw new Error('Executor has been destroyed');
    this.delegationConnection = connection;
  }

  isBusy(): boolean {
    return this.isProcessing || this.commandQueue.length > 0;
  }

  async setWorkingDirectory(targetPath: string): Promise<void> {
    const resolved = this.directoryGuard.resolveWorkingDirectory(targetPath, this.currentWorkingDirectory);
    if (resolved === this.currentWorkingDirectory) return;
    if (this.isBusy()) throw new Error(`Cannot change working directory while ${this.backendLabel} is busy`);
    this.currentWorkingDirectory = resolved;
    this.destroyClient();
    this.clearSessionPointer();
  }

  /** Keep exit proof blocked if even the durable coverage-failure receipt could not be written. */
  private async reportNativeCaptureFailure(): Promise<void> {
    this.nativeCaptureUnconfirmed = true;
    if (this.nativeCaptureFailure) {
      await this.nativeCaptureFailure();
      this.nativeCaptureUnconfirmed = false;
    }
  }

  observeNativeSessionCreation(observer: (target: NativeSessionDeletionTarget) => Promise<void>, onFailure?: () => Promise<void>): void {
    if (!this.options.nativeDeletion && !this.options.nativeSessionCapture) return;
    if (!this.delegationWorker || !this.threadId?.startsWith('delegate-lane-')) throw new Error('Native observation requires a managed worker');
    this.nativeObserver = observer;
    this.nativeCaptureFailure = onFailure;
  }

  resetContext(): void {
    this.cancelPendingPermission();
    this.destroyClient();
    this.clearSessionPointer();
    this.settingsBlocked = false;
  }

  async abort(): Promise<boolean> {
    if (!this.client || !this.sessionId || !this.isProcessing) {
      if ((this.options.managedLifecycle || this.options.approvalModes || this.hostTurn) && this.isProcessing) {
        this.destroyClient();
        return true;
      }
      return false;
    }
    this.cancelPendingPermission();
    this.client.sendCancel(this.sessionId);
    this.clearAbortTimer();
    const client = this.client;
    this.abortTimer = setTimeout(() => {
      if (this.client === client && this.isProcessing) this.destroyClient();
    }, CANCEL_GRACE_MS);
    this.abortTimer.unref?.();
    return true;
  }

  async destroy(): Promise<void> {
    if (this.isDestroyed) return;
    this.isDestroyed = true;
    const queued = this.commandQueue.splice(0);
    for (const command of queued) command.reject(new Error('Executor has been destroyed'));
    this.cancelPendingPermission();
    this.destroyClient();
  }

  async waitForExit(): Promise<void> {
    if (!this.pendingExits.size) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([Promise.all(this.pendingExits), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Backend process exit could not be confirmed')), 8_000);
      })]);
    } finally { if (timer) clearTimeout(timer); }
  }

  async waitForManagedProcessGroupExit(): Promise<void> {
    if (!this.delegationWorker) throw new Error('Managed worker process-group tracking was not enabled');
    if (this.nativeCaptureUnconfirmed || this.nativeObserver && this.nativeReceiptOperations > 0) throw new Error('Native creation coverage could not be persisted');
    await Promise.all([...this.workerTransports].map(async client => {
      if (!client.waitForManagedProcessGroupExit) throw new Error('Worker transport cannot confirm managed process-group exit');
      await client.waitForManagedProcessGroupExit();
      this.workerTransports.delete(client);
    }));
  }

  isWaitingInput(): boolean {
    return this.pendingPermission !== null;
  }

  sendInput(input: string): boolean {
    const pending = this.pendingPermission;
    if (!pending) return false;
    const normalized = input.trim().toLowerCase();
    if (pending.isQuestion) {
      const cancelIndex = pending.options.findIndex((option) => option.kind.startsWith('reject'));
      if (normalized === 'cancel' || normalized === 'skip') {
        this.pendingPermission = null;
        pending.resolve(cancelIndex);
        return true;
      }
      const numeric = Number.parseInt(normalized, 10);
      const index = Number.isInteger(numeric) && numeric > 0
        ? pending.options.findIndex((option, optionIndex) => optionIndex === numeric - 1 && option.kind.startsWith('allow'))
        : pending.options.findIndex((option) => option.kind.startsWith('allow')
          && (option.name?.trim().toLowerCase() === normalized || option.optionId.toLowerCase() === normalized));
      if (index < 0) return false;
      this.pendingPermission = null;
      pending.resolve(index);
      return true;
    }
    const kind = normalized === 'always' ? 'allow_always'
      : normalized === 'yes' || normalized === 'y' || normalized === 'accept' ? 'allow_once'
        : normalized === 'no' || normalized === 'n' || normalized === 'decline' ? 'reject_once'
          : normalized === 'cancel' ? null
            : undefined;
    if (kind === undefined) return false;
    this.pendingPermission = null;
    if (kind === null) {
      pending.resolve(-1);
      return true;
    }
    let index = pending.options.findIndex((option) => option.kind === kind);
    if (index < 0 && kind === 'allow_once') index = pending.options.findIndex((option) => option.kind.startsWith('allow'));
    if (index < 0 && kind === 'reject_once') index = pending.options.findIndex((option) => option.kind.startsWith('reject'));
    pending.resolve(index);
    return true;
  }

  private settingsProof?: { client: AcpTransport; session: string; revision: number;
    lifecycle?: object; options: AcpConfigOption[] };

  private async mutateSetting(client: AcpTransport, session: string, key: string, value: string): Promise<void> {
    const revision = this.catalogLifecycleRevision;
    this.settingsProof = undefined;
    const request = client.setConfigOption(session, key, value);
    const lifecycle = client.sessionLifecycle?.();
    const result = await request;
    this.updateConfigOptions(result);
    if (result?.configOptions) this.settingsProof = { client, session, revision,
      lifecycle, options: structuredClone(result.configOptions) };
  }

  async verifySettingsSelection(model: string | undefined, effort: string | undefined,
    _provider?: string, resetEffort = false): Promise<void> {
    const proof = this.settingsProof;
    const expectedEffort = resetEffort ? this.effortAutoValue : effort;
    const matches = (options: AcpConfigOption[]) => (model === undefined || options.find(option => option.id === 'model')?.currentValue === model)
      && (expectedEffort === undefined || options.find(option => option.id === this.effortConfigId)?.currentValue === expectedEffort);
    if (!proof || !proof.lifecycle || this.isDestroyed || this.settingsBlocked || !this.client || !this.sessionId
      || proof.client !== this.client || proof.session !== this.sessionId || proof.revision !== this.catalogLifecycleRevision
      || this.client.sessionLifecycle?.() !== proof.lifecycle || !matches(proof.options) || !matches(this.reportedConfigOptions)) {
      throw new Error('Native model/effort confirmation is unavailable or mismatched.');
    }
  }

  private settingsControl?: () => void;
  assertSettingsControlCurrent(): void {
    this.settingsControl?.();
    const proof = this.settingsProof;
    if (proof && (!this.client || proof.client !== this.client || proof.session !== this.sessionId
      || proof.revision !== this.catalogLifecycleRevision || !proof.lifecycle
      || this.client.sessionLifecycle?.() !== proof.lifecycle)) throw new Error('Settings confirmation expired.');
  }

  async withSavedSettingsControl<T>(run: () => Promise<T>): Promise<T> {
    if (this.settingsControl) throw new Error('A settings control already owns this session.');
    this.prepareOfflineEffortReset().assertCurrent();
    const id = this.sessionId, revision = this.catalogLifecycleRevision;
    if (!id) throw new Error('Saved settings require an existing native session.');
    const pointer = captureSettingsSelection(this.sessionFilePath);
    const saved = JSON.parse(fs.readFileSync(this.sessionFilePath, 'utf8'));
    if (saved.id !== id || saved.cwd && saved.cwd !== this.currentWorkingDirectory) throw new Error('Saved settings selection changed.');
    const assertSelection = () => {
      pointer();
      if (this.isDestroyed || this.settingsBlocked || this.sessionId !== id || this.catalogLifecycleRevision !== revision) {
        throw new Error('Saved settings selection changed.');
      }
    };
    this.settingsProof = undefined;
    const { client } = await this.ensureSession({ hostSessionId: id, nativeDefaults: true, assertCurrent: assertSelection });
    const current = () => {
      assertSelection();
      if (this.client !== client || !client.sessionLifecycle?.()) throw new Error('Saved settings transport is no longer live.');
    };
    this.settingsControl = current;
    try {
      current();
      const result = await run();
      if (result && typeof result === 'object' && 'success' in result && result.success === false) {
        this.settingsControl = undefined;
        this.destroyClient(); await this.waitForExit();
      }
      return result;
    } catch (error) {
      this.settingsControl = undefined;
      this.destroyClient(); await this.waitForExit();
      throw error;
    } finally { this.settingsControl = undefined; }
  }

  async reconcileModelEffort(model: string | undefined, savedEffort: string): Promise<{ cleared: boolean; effort: string }> {
    await this.verifySettingsSelection(model, undefined);
    const proof = this.settingsProof!;
    const option = proof.options.find(entry => entry.id === this.effortConfigId);
    const current = option?.currentValue;
    if (!option || current === undefined || !parseAcpSelectOptions(option.options ?? []).some(entry => entry.value === current)
      && current !== this.effortAutoValue) throw new Error('Native model effort is not confirmed as valid.');
    await this.verifySettingsSelection(model, current);
    const cleared = current !== savedEffort;
    // Do not replay an old override onto a model that selected another valid effort.
    this.effort = cleared ? undefined : savedEffort;
    return { cleared, effort: current || 'default' };
  }

  cachedSettingsModels(): readonly ExecutorModelInfo[] | undefined {
    const option = this.refreshedModelOption ?? this.findConfigOption('model');
    if (!this.client || !option?.options) return undefined;
    return parseAcpSelectOptions(option.options).map(entry => ({ id: entry.value, displayName: entry.name }));
  }
  prepareOfflineEffortReset() {
    const session = this.sessionId, revision = this.catalogLifecycleRevision;
    const effort = this.effort;
    const selection = captureSettingsSelection(this.sessionFilePath);
    const assertCurrent = () => {
      if (this.client || this.sessionId !== session || this.catalogLifecycleRevision !== revision
        || this.isDestroyed || this.settingsBlocked || this.isBusy() || this.initializingSession
        || this.nativeReceiptOperations || this.nativeCaptureUnconfirmed || this.pendingExits.size
        || this.transports.size || this.pendingPermission || this.abortTimer || this.delegationWorker
        || this.effort !== effort) {
        throw new Error('Offline effort reset requires the same idle, confirmed settings owner.');
      }
      selection();
    };
    assertCurrent();
    return { assertCurrent, apply: () => { assertCurrent(); this.effort = undefined; } };
  }
  private settingsBlocked = false;
  fenceSettings(): void { this.settingsBlocked = true; }
  canPreviewSettings(): boolean {
    return !this.settingsBlocked && !this.isDestroyed && !this.isBusy() && !this.client && !this.sessionId
      && !this.initializingSession && !this.nativeReceiptOperations && !this.hostTurn
      && !this.pendingExits.size && !this.transports.size && hasNoSettingsSelection(this.sessionFilePath);
  }

  isProcessRunning(): boolean {
    return this.client !== null;
  }

  getSessionId(): string | null {
    return this.sessionId;
  }

  checkHostScheduleSession(id: string): void {
    this.assertHostScheduleSelection(id);
  }

  protected assertHostScheduleSelection(id: string): void {
    if (this.settingsBlocked || !id || this.sessionId !== id || this.delegationWorker || this.isDestroyed || this.abortTimer) {
      throw new Error('The original scheduled conversation is unavailable.');
    }
    const pointer = JSON.parse(fs.readFileSync(this.sessionFilePath, 'utf8'));
    if (pointer.id !== id || pointer.cwd && pointer.cwd !== this.currentWorkingDirectory) {
      throw new Error('The saved scheduled conversation changed.');
    }
  }

  getExecutionMetadata() {
    const data = configuredExecutionMetadata(this.model, this.effort);
    const model = this.reportedConfigOptions.find(option => option.id === 'model')?.currentValue;
    const effort = this.reportedConfigOptions.find(option => option.id === this.effortConfigId)?.currentValue;
    if (typeof model === 'string' && model.trim()) {
      data.model = model;
      data.modelSource = 'reported';
    }
    if (typeof effort === 'string' && effort.trim()) {
      data.reasoningEffort = effort;
      data.effortSource = 'reported';
    }
    return data;
  }

  async listModels(): Promise<ExecutorModelInfo[]> {
    await this.ensureSession();
    const modelOption = this.findConfigOption('model');
    if (!modelOption?.options) {
      return [];
    }
    const parsedModels = parseAcpSelectOptions(modelOption.options);
    const effortOption = this.findConfigOption(this.effortConfigId);
    let parsedEfforts: AcpConfigOptionValue[] = [];
    if (effortOption?.options) {
      try {
        parsedEfforts = parseAcpSelectOptions(effortOption.options);
      } catch {
        // Ignore invalid effort option shapes for model catalog
      }
    }
    const currentModelValue = modelOption.currentValue || this.model;
    return parsedModels.map((entry) => ({
      id: entry.value,
      displayName: entry.name,
      description: entry.description,
      isDefault: undefined,
      isCurrent: currentModelValue ? entry.value === currentModelValue : undefined,
      supportedReasoningEfforts: entry.value === currentModelValue && parsedEfforts.length > 0
        ? parsedEfforts.map((opt) => opt.value)
        : undefined,
      defaultReasoningEffort: undefined,
      inputModalities: ['text', 'image'],
    }));
  }

  /** Apply an explicitly refreshed native catalog only to the same idle context. */
  protected prepareIdleModelCatalogUpdate(): (models: ExecutorModelInfo[]) => ExecutorModelInfo[] {
    const revision = this.catalogLifecycleRevision;
    const client = this.client;
    const sessionId = this.sessionId;
    const cwd = this.currentWorkingDirectory;
    const assertCurrent = () => {
      if (this.isDestroyed || this.isBusy() || revision !== this.catalogLifecycleRevision
        || client !== this.client || sessionId !== this.sessionId || cwd !== this.currentWorkingDirectory) {
        throw new Error(`The ${this.backendLabel} thread changed or became busy during model discovery. Retry /model when it is idle.`);
      }
    };
    assertCurrent();
    return models => {
      assertCurrent();
      const current = this.findConfigOption('model')?.currentValue || this.model;
      const options: AcpConfigOption = { id: 'model', name: 'Model', type: 'select', currentValue: current,
        options: models.map(model => ({ value: model.id, name: model.displayName, description: model.description })) };
      this.refreshedModelOption = options;
      this.configOptions = [...this.configOptions.filter(option => option.id !== 'model'), options];
      // Catalog discovery does not report a new native model selection.
      return models.map(model => ({ ...model, isCurrent: current ? model.id === current : undefined }));
    };
  }

  /** Select a discovered alias through a fresh, lifecycle-fenced native process. */
  protected async selectIdleRefreshedModel(model: string, catalog: ExecutorModelInfo[]): Promise<ExecuteResult> {
    if (!catalog.some(entry => entry.id === model)) {
      return { success: false, settingsMutation: 'none', error: `Unknown ${this.backendLabel} model. Refresh /model and select an available alias.` };
    }
    try {
      if (this.isDestroyed || this.isBusy()) throw new Error('Model changes require an idle thread.');
      if (this.settingsControl) {
        // Exact saved-session control already started a fresh native process.
        this.assertSettingsControlCurrent();
        this.prepareIdleModelCatalogUpdate()(catalog);
        return await AcpExecutor.prototype.setModel.call(this, model);
      }
      const cwd = this.currentWorkingDirectory;
      this.destroyClient();
      const revision = this.catalogLifecycleRevision;
      const assertCurrent = () => {
        if (this.isDestroyed || this.isBusy() || revision !== this.catalogLifecycleRevision
          || cwd !== this.currentWorkingDirectory) throw new Error('The thread changed during model selection.');
      };
      await this.waitForExit();
      assertCurrent();
      this.prepareIdleModelCatalogUpdate()(catalog);
      await this.ensureSession({ model, assertCurrent });
      assertCurrent();
      this.model = model;
      return { success: true, output: `Model set to ${model}.` };
    } catch {
      return { success: false, error: `Could not select the refreshed ${this.backendLabel} model safely. Keep the thread idle, check native account access, and retry /model. The conversation binding was not replaced.` };
    }
  }

  async listEfforts(): Promise<ExecutorEffortInfo> {
    await this.ensureSession();
    const option = this.findConfigOption(this.effortConfigId);
    if (!option) {
      return {
        choices: [],
        supportsReset: false,
        unavailableReason: `The selected ${this.backendLabel} model does not expose reasoning effort controls.`,
      };
    }
    const parsed = parseAcpSelectOptions(option.options ?? []);
    const choices = parsed.map((entry) => ({
      value: entry.value,
      displayName: entry.name,
      description: entry.description,
    }));
    const currentVal = option.currentValue === this.effortAutoValue ? undefined : (option.currentValue || this.effort);
    return {
      choices,
      current: currentVal,
      default: undefined,
      supportsReset: true,
    };
  }

  async setModel(model: string): Promise<ExecuteResult> {
    const original = this.client;
    const { client, sessionId } = await this.ensureSession();
    const option = this.refreshedModelOption ?? this.findConfigOption('model');
    const parsed = option?.options ? parseAcpSelectOptions(option.options) : [];
    if (parsed.length && !parsed.some((entry) => entry.value === model)) {
      return { success: false, ...(original === client ? { settingsMutation: 'none' as const } : {}), error: `Unknown ${this.backendLabel} model: ${model}. Use /model to list available models.` };
    }
    try {
      await this.mutateSetting(client, sessionId, 'model', model);
      await this.applyApprovalMode(client, sessionId);
      this.model = model;
      return { success: true, output: `Model set to ${model}.` };
    } catch (error) {
      if (this.options.approvalModes) this.destroyClient();
      return { success: false, error: this.friendlyError(error) };
    }
  }

  async setEffort(effort: string): Promise<ExecuteResult> {
    const original = this.client;
    const { client, sessionId } = await this.ensureSession();
    const value = effort === 'auto' ? this.effortAutoValue : effort;
    const option = this.findConfigOption(this.effortConfigId);
    if (!option) return { success: false, ...(original === client ? { settingsMutation: 'none' as const } : {}), error: `The selected ${this.backendLabel} model does not expose reasoning effort controls.` };
    const parsed = option.options ? parseAcpSelectOptions(option.options) : [];
    if (effort !== 'auto' && parsed.length && !parsed.some((entry) => entry.value === value)) {
      return { success: false, ...(original === client ? { settingsMutation: 'none' as const } : {}), error: `Unsupported ${this.backendLabel} reasoning effort: ${effort}.` };
    }
    try {
      await this.mutateSetting(client, sessionId, this.effortConfigId, value);
      await this.applyApprovalMode(client, sessionId);
      this.effort = effort === 'auto' ? undefined : effort;
      return { success: true, output: `Reasoning effort set to ${effort}.` };
    } catch (error) {
      if (this.options.approvalModes) this.destroyClient();
      return { success: false, error: this.friendlyError(error) };
    }
  }

  async compactWhenFull(onStream?: (chunk: string) => void): Promise<ExecuteResult> {
    const { client, sessionId } = await this.ensureSession();
    if (client.compactSession) {
      try {
        const result = await client.compactSession(sessionId);
        const success = !['refusal', 'cancelled', 'error'].includes(result.stopReason);
        return {
          success,
          output: success ? 'Conversation compacted.' : undefined,
          error: success ? undefined : `${this.backendLabel} stopped with reason: ${result.stopReason}`,
          sessionAbbr: sessionId.slice(0, 8),
        };
      } catch (error) {
        return { success: false, error: this.friendlyError(error) };
      }
    }
    return this.execute('/compact', { onStream });
  }

  private metadataFile?: SettingsPreviewFile;
  private metadataOwned = false;
  prepareMetadataCleanup(identity: string): () => Promise<void> {
    if (identity !== this.threadId || !this.delegationWorker || this.client || this.sessionId
      || fs.lstatSync(this.sessionFilePath, { throwIfNoEntry: false })) return async () => {};
    this.metadataOwned = true;
    // Kimi local metadata historically follows its native-deletion ownership contract.
    if (!this.options.nativeDeletion) this.metadataFile = new SettingsPreviewFile(this.sessionFilePath);
    return async () => { await this.metadataFile?.remove(); };
  }

  async releaseMetadataSession(): Promise<void> {
    if (!this.metadataOwned || !this.client || !this.sessionId || this.isDestroyed) return;
    await this.client.deleteSession(this.sessionId);
  }

  async deleteThreadData(_threadId: string): Promise<void> {
    if (this.delegationWorker && this.options.nativeDeletion) { this.destroyClient(); return; }
    const stored = this.sessionId;
    try {
      if (stored && (!this.isDestroyed || !this.delegationWorker)) {
        const { client } = await this.ensureSession();
        await client.deleteSession(stored);
      }
    } catch (error) {
      console.warn(`[${this.backendLabel}Executor] Failed to delete session`, error);
    } finally {
      this.destroyClient();
      this.clearSessionPointer();
    }
  }

  private async processQueue(): Promise<void> {
    if (this.isProcessing || this.commandQueue.length === 0) return;
    const command = this.commandQueue.shift()!;
    this.isProcessing = true;
    this.hostTurn = command.options.hostScheduleSessionId !== undefined;
    try {
      command.resolve(await this.executeQueued(command.prompt, command.options));
    } catch (error) {
      // A rejected ACP request usually means the child process or transport is
      // no longer usable. Recreate it on the next command and resume the
      // persisted session instead of leaving subsequent requests pending.
      this.destroyClient();
      command.resolve({ success: false, error: this.friendlyError(error) });
    } finally {
      this.activeCallbacks = {};
      this.activeToolCalls.clear();
      this.clearAbortTimer();
      this.activityTracker.reset();
      this.activityTracker.setCallback(undefined);
      this.isProcessing = false;
      this.hostTurn = false;
      this.hostPromptClient = undefined;
      void this.processQueue();
    }
  }

  private async executeQueued(prompt: string, options: ExecuteOptions): Promise<ExecuteResult> {
    const blocks: AcpContentBlock[] = [];
    if (prompt) blocks.push({ type: 'text', text: prompt });
    try {
      for (const attachment of options.attachments ?? []) {
        if (attachment.type === 'image') blocks.push(normalizeIncomingImage(attachment));
      }
    } catch (error) {
      // Bad input must not retire a healthy host or dispatch a text-only prompt.
      return { success: false, error: (error as Error).message };
    }
    if (blocks.length === 0) return { success: false, error: 'Empty prompt' };

    let output = '';
    this.activeCallbacks = {
      onStream: (chunk) => {
        output += chunk;
        options.onStream?.(chunk);
      },
      onDisplayText: options.onDisplayText,
      onActivity: options.onActivity,
      onToolUse: options.onToolUse,
      onToolResult: options.onToolResult,
      onPlanMode: options.onPlanMode,
      onImage: options.onImage,
      onUnattendedInputRequired: unattendedOnce(options),
    };
    const pinned = options.hostScheduleSessionId;
    const revision = this.catalogLifecycleRevision;
    const selection = pinned === undefined ? undefined : {
      hostSessionId: pinned,
      assertCurrent: () => {
        if (revision !== this.catalogLifecycleRevision) throw new Error('Scheduled conversation initialization expired.');
        this.assertHostScheduleSelection(pinned);
      },
    };
    const { client, sessionId } = await this.ensureSession(selection);
    selection?.assertCurrent();
    if (options.resolvePrompt) {
      const resolved = options.resolvePrompt(sessionId);
      if (prompt) blocks.shift();
      if (resolved) blocks.unshift({ type: 'text', text: resolved });
    }
    // Native session restoration may replay history for legacy transcript consumers.
    // Only events from the new prompt belong to its public activity snapshot.
    this.activityTracker.reset();
    this.activityTracker.setCallback(options.onActivity);
    let result;
    if (selection) {
      selection.assertCurrent();
      this.hostPromptClient = client;
      result = await client.prompt(sessionId, blocks, selection.assertCurrent);
      selection.assertCurrent();
    } else result = await client.prompt(sessionId, blocks);
    const success = !['refusal', 'cancelled', 'error'].includes(result.stopReason);
    return {
      success,
      output,
      error: success ? undefined : `${this.backendLabel} stopped with reason: ${result.stopReason}`,
      sessionAbbr: sessionId.slice(0, 8),
    };
  }

  /** Only call after a provider has drained its native scheduler and session. */
  protected async stopSchedulingSession(): Promise<void> {
    if (this.isProcessing || this.commandQueue.length || this.initializingSession) throw new Error('Native session is busy.');
    if (this.client && !this.client.waitForExit) throw new Error('Native host cannot confirm exit.');
    this.destroyClient();
    await this.waitForExit();
  }

  protected async schedulingSession(): Promise<{ client: AcpTransport; sessionId: string }> {
    this.requireOriginalSession = true;
    try { return await this.ensureSession(); }
    finally { this.requireOriginalSession = false; }
  }


  protected async ensureSession(selection?: SessionSelection): Promise<{ client: AcpTransport; sessionId: string }> {
    this.settingsControl?.();
    if (this.hostTurn && selection?.hostSessionId === undefined) throw new Error('A scheduled turn owns the original conversation.');
    this.nativeReceiptOperations++;
    try {
      if (selection) return await this.ensureSessionInternal(selection);
      if (!this.initializingSession) {
        this.initializingSession = this.ensureSessionInternal().finally(() => { this.initializingSession = undefined; });
      }
      return await this.initializingSession;
    }
    finally { this.nativeReceiptOperations--; }
  }

  private async ensureSessionInternal(selection?: SessionSelection): Promise<{ client: AcpTransport; sessionId: string }> {
    if (this.settingsBlocked) throw new Error('Native settings are unconfirmed. Execution is blocked; use explicit context recovery.');
    const managed = this.isDelegationManaged() || selection !== undefined;
    selection?.assertCurrent();
    if (this.isDestroyed && managed) throw new Error('Executor has been destroyed');
    assertWorkingDirectoryExists(this.currentWorkingDirectory);
    if (this.client && this.sessionId) return { client: this.client, sessionId: this.sessionId };
    const revision = this.catalogLifecycleRevision;
    if (this.options.prepareNativeSession) {
      await this.options.prepareNativeSession(this.currentWorkingDirectory);
      selection?.assertCurrent();
      if (managed && (this.isDestroyed || revision !== this.catalogLifecycleRevision)) {
        throw new Error(`${this.backendLabel} session initialization was cancelled.`);
      }
    }
    this.reportedConfigOptions = [];
    // A previous process cannot advertise native approval capabilities for its replacement.
    if (this.options.approvalModes) this.configOptions = this.configOptions.filter(option => option.id !== 'mode');
    const client = this.createClient();
    if (this.delegationWorker) this.workerTransports.add(client);
    const trackInitialization = managed || this.options.approvalModes !== undefined;
    this.transports.set(client, trackInitialization);
    const assertCurrent = () => {
      selection?.assertCurrent();
      if (trackInitialization && (this.isDestroyed || revision !== this.catalogLifecycleRevision || !this.transports.has(client))) {
        throw new Error(`${this.backendLabel} session initialization was cancelled.`);
      }
    };
    try {
      const initialized = await client.initialize();
      assertCurrent();
      const servers = delegationSessionServers(this.delegationConnection);
      const extra: [AcpMcpServer[]?] = servers.length ? [servers] : [];
      let result;
      if (this.sessionId) {
        try {
          this.replayingSession = managed;
          result = selection?.hostSessionId
            ? await client.loadSession(this.sessionId, this.currentWorkingDirectory, extra[0], selection.assertCurrent)
            : await client.loadSession(this.sessionId, this.currentWorkingDirectory, ...extra);
          assertCurrent();
        } catch (error) {
          assertCurrent();
          const missingSession = /\bsession (?:not found|does not exist|no longer exists|is missing)\b/i
            .test(error instanceof Error ? error.message : String(error));
          if (this.requireOriginalSession || selection || !missingSession) throw error;
          console.warn(`[${this.backendLabel}Executor] Stored session could not be loaded; starting fresh`, error);
          this.clearSessionPointer();
        } finally { this.replayingSession = false; }
        if (result?.sessionId !== undefined && result.sessionId !== this.sessionId) {
          throw new Error(`${this.backendLabel} resumed a different conversation. The original selection was retained.`);
        }
      }
      if (!this.sessionId) {
        let nativeRoot: HistoryEntry | undefined;
        if (this.nativeObserver && this.options.nativeDeletion) {
          try { nativeRoot = await historyIdentity(path.resolve(this.currentWorkingDirectory, this.options.nativeDeletion.root), 'directory'); }
          catch { await this.reportNativeCaptureFailure(); }
          assertCurrent();
        }
        try { result = await client.newSession(this.currentWorkingDirectory, ...extra); }
        catch (error) { if (this.nativeObserver) await this.reportNativeCaptureFailure(); throw error; }
        try { assertCurrent(); }
        catch (error) { if (this.nativeObserver) await this.reportNativeCaptureFailure(); throw error; }
        if (!result.sessionId) {
          if (this.nativeObserver) await this.reportNativeCaptureFailure();
          throw new Error(`${this.backendLabel} did not return a session ID`);
        }
        this.sessionId = result.sessionId;
        try { this.saveSessionPointer(); }
        catch (error) { if (this.nativeObserver) await this.reportNativeCaptureFailure(); throw error; }
        if (this.nativeObserver && (this.options.nativeDeletion || this.options.nativeSessionCapture) && this.threadId) {
          let target: NativeSessionDeletionTarget | undefined;
          try {
            if (this.options.nativeSessionCapture) {
              target = await this.options.nativeSessionCapture({ sessionId: this.sessionId,
                executorThreadId: this.threadId, pointer: this.sessionFilePath, cwd: this.currentWorkingDirectory,
                command: this.options.acpCommand, initialized });
            } else if (this.options.nativeDeletion) {
              if (!kimiDeletionCapability(initialized)) throw new Error('Unaudited Kimi ACP capability');
              if (!nativeRoot) throw new Error('Kimi creation root is unconfirmed');
              await verifyHistoryDirectory(nativeRoot);
              const root = path.resolve(this.currentWorkingDirectory, this.options.nativeDeletion.root);
              target = await captureHistoryTarget({ backend: 'kimi', sessionId: this.sessionId, executorThreadId: this.threadId,
                home: this.options.nativeDeletion.home, nativeHome: root,
                scope: root, pointer: this.sessionFilePath,
                cwd: this.currentWorkingDirectory, command: this.options.acpCommand });
            }
          } catch { await this.reportNativeCaptureFailure(); }
          if (target) {
            try { await this.nativeObserver(target); }
            catch (error) { await this.reportNativeCaptureFailure(); throw error; }
          }
          assertCurrent();
        }
      }
      this.updateConfigOptions(result);
      assertCurrent();
      // Preserve cancellation through the cached client for existing transports.
      // Native approval policy must be confirmed before its client becomes reusable.
      if (!this.options.approvalModes && !selection?.hostSessionId) this.client = client;
      if (selection?.nativeDefaults) await this.applyApprovalMode(client, this.sessionId!, assertCurrent);
      else await this.applyConfiguredOptions(client, this.sessionId!, selection?.model, assertCurrent);
      assertCurrent();
      this.client = client;
      return { client, sessionId: this.sessionId! };
    } catch (error) {
      this.retireClient(client);
      if (this.client === client) this.client = null;
      throw error;
    }
  }

  private createClient(): AcpTransport {
    let client: AcpTransport;
    const acceptsTurn = () => !this.hostTurn || !!client && this.hostPromptClient === client && this.client === client;
    const callbacks: AcpEventCallbacks = {
      onTextChunk: (content) => { if (acceptsTurn()) this.handleContent(content, false); },
      onThoughtChunk: (content) => { if (acceptsTurn()) this.handleContent(content, true); },
      onToolCall: (tool) => {
        if (this.replayingSession || !acceptsTurn()) return;
        const previous = this.activeToolCalls.get(tool.toolCallId);
        const merged = { ...previous, ...tool };
        this.activeToolCalls.set(tool.toolCallId, merged);
        const mapped = mapAcpToolCall(merged);
        this.activeCallbacks.onToolUse?.({ id: tool.toolCallId, ...mapped,
          ...(typeof merged.title === 'string' ? { title: merged.title } : {}),
        });
        this.activityTracker.emitTool(mapped.name, mapped.input, merged.title);
      },
      onToolResult: (tool) => {
        if (this.replayingSession || !acceptsTurn()) return;
        const merged = { ...this.activeToolCalls.get(tool.toolCallId), ...tool };
        this.activeToolCalls.delete(tool.toolCallId);
        this.activeCallbacks.onToolResult?.({
          tool_use_id: tool.toolCallId,
          ...acpToolResult(merged),
          is_error: tool.status === 'failed',
        });
      },
      onPlan: (entries) => {
        if (this.replayingSession || !acceptsTurn()) return;
        this.activeCallbacks.onPlanMode?.(
          entries.map((entry) => `[${entry.status ?? 'pending'}] ${entry.content}`).join('\n')
        );
        if (Array.isArray(entries) && entries.length > 0) {
          const activity = extractTodoPlan({ todos: entries });
          if (activity) this.activityTracker.emitPlan(activity);
        }
      },
      onConfigOptions: (options) => { this.configOptions = options; this.reportedConfigOptions = options; },
      onPermissionRequest: async (title, options) => {
        if (!acceptsTurn()) return -1;
        const isQuestion = options.some((option) => /^q\d+_/.test(option.optionId));
        if (this.autoApprove && !isQuestion) {
          let allowed = options.findIndex((option) => option.kind === 'allow_once');
          if (allowed < 0) allowed = options.findIndex((option) => option.kind.startsWith('allow'));
          return allowed;
        }
        this.cancelPendingPermission();
        const unattended = this.activeCallbacks.onUnattendedInputRequired;
        if (unattended) {
          // No reply can reach this turn. Cancel natively instead of choosing an option.
          unattended();
          return -1;
        }
        const prompt = isQuestion
          ? [`\n${title}`, ...options.filter((option) => option.kind.startsWith('allow')).map((option, index) => `${index + 1}. ${option.name ?? option.optionId}`), 'Reply with an option number, option name, skip, or cancel.\n'].join('\n')
          : `\nApproval required for ${title}. Reply yes, always, no, or cancel.\n`;
        // Mark the turn as waiting before its prompt is observed by stream consumers.
        const pending = new Promise<number>((resolve) => {
          this.pendingPermission = { title, options, isQuestion, resolve };
        });
        this.activeCallbacks.onStream?.(prompt);
        return pending;
      },
    };
    client = this.clientFactory(callbacks, this.currentWorkingDirectory);
    return client;
  }

  private handleContent(content: AcpContentBlock, thinking: boolean): void {
    // The generic stream is also accumulated into final and delegated results.
    // Thought events must never enter either user-facing output channel.
    if (this.replayingSession || thinking) return;
    if (content.type === 'text' && typeof content.text === 'string') {
      this.activeCallbacks.onStream?.(content.text);
      this.activeCallbacks.onDisplayText?.(content.text);
      this.activityTracker.emitPublicText(content.text);
    } else if (content.type === 'image' && typeof content.data === 'string' && typeof content.mimeType === 'string') {
      this.activeCallbacks.onImage?.({ type: 'image', data: content.data, mimeType: content.mimeType });
    }
  }

  private async applyConfiguredOptions(client: AcpTransport, sessionId: string,
    selectedModel?: string, assertCurrent: () => void = () => {}): Promise<void> {
    const model = selectedModel ?? this.model;
    if (model) {
      await this.mutateSetting(client, sessionId, 'model', model);
      assertCurrent();
    }
    if (this.effort && selectedModel === undefined) {
      await this.mutateSetting(client, sessionId, this.effortConfigId, this.effort);
      assertCurrent();
    }
    await this.applyApprovalMode(client, sessionId, assertCurrent);
  }

  private async applyApprovalMode(client: AcpTransport, sessionId: string, assertCurrent: () => void = () => {}): Promise<void> {
    const modes = this.options.approvalModes;
    if (!modes) return;
    const value = this.autoApprove ? modes.automatic : modes.manual;
    const failure = `${this.backendLabel} could not confirm native ${this.autoApprove ? 'Never Ask' : 'manual approval'} mode. Upgrade the native CLI and retry; no prompt was sent.`;
    try {
      const option = this.findConfigOption('mode');
      if (option?.type !== 'select' || !parseAcpSelectOptions(option.options).some(entry => entry.value === value)) {
        throw new Error(failure);
      }
      const proof = this.settingsProof;
      if (proof && (proof.client !== client || proof.session !== sessionId
        || proof.revision !== this.catalogLifecycleRevision || !proof.lifecycle
        || proof.lifecycle !== client.sessionLifecycle?.())) this.settingsProof = undefined;
      const request = client.setConfigOption(sessionId, 'mode', value);
      const lifecycle = client.sessionLifecycle?.();
      const result = await request;
      assertCurrent();
      const confirmed = result?.configOptions?.find(entry => entry.id === 'mode');
      if (confirmed?.type !== 'select' || confirmed.currentValue !== value) throw new Error(failure);
      this.updateConfigOptions(result);
      // Only this correlated approval reply may advance the mutation proof.
      // Never adopt a lifecycle changed by an intervening operation or exit.
      if (proof && this.settingsProof === proof && proof.client === client
        && proof.session === sessionId && proof.revision === this.catalogLifecycleRevision) {
        proof.lifecycle = lifecycle;
      }
    } catch {
      assertCurrent();
      throw new Error(failure);
    }
  }

  private updateConfigOptions(result?: AcpSessionResult): void {
    if (result?.configOptions) {
      this.configOptions = result.configOptions;
      this.reportedConfigOptions = result.configOptions;
    }
  }

  private findConfigOption(id: string): AcpConfigOption | undefined {
    return this.configOptions.find((option) => option.id === id);
  }

  private loadSessionPointer(): void {
    try {
      const value = JSON.parse(fs.readFileSync(this.sessionFilePath, 'utf8')) as { id?: string; cwd?: string };
      if (value.id && (!value.cwd || value.cwd === this.currentWorkingDirectory)) this.sessionId = value.id;
    } catch {}
  }

  private saveSessionPointer(): void {
    fs.writeFileSync(this.sessionFilePath, JSON.stringify({ id: this.sessionId, cwd: this.currentWorkingDirectory }), 'utf8');
    this.metadataFile?.recordWrite();
  }

  private clearSessionPointer(): void {
    this.sessionId = null;
    this.configOptions = [];
    try {
      fs.unlinkSync(this.sessionFilePath);
    } catch {}
  }

  private destroyClient(): void {
    this.catalogLifecycleRevision++;
    this.refreshedModelOption = undefined;
    this.reportedConfigOptions = [];
    this.clearAbortTimer();
    this.cancelPendingPermission();
    for (const [client, managed] of this.transports) {
      if (managed || client === this.client) this.retireClient(client);
    }
    this.client = null;
  }

  private retireClient(client: AcpTransport): void {
    if (!this.transports.delete(client)) return;
    client.destroy();
    if (client.waitForExit) {
      const exited = client.waitForExit();
      this.pendingExits.add(exited);
      void exited.then(() => this.pendingExits.delete(exited), () => undefined);
    }
  }

  private isDelegationManaged(): boolean {
    return this.options.managedLifecycle === true || this.delegationWorker || hasDelegationTools(this.delegationConnection);
  }

  private clearAbortTimer(): void {
    if (this.abortTimer) clearTimeout(this.abortTimer);
    this.abortTimer = null;
  }

  private cancelPendingPermission(): void {
    const pending = this.pendingPermission;
    this.pendingPermission = null;
    pending?.resolve(-1);
  }

  private friendlyError(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error);
    // Match ENOENT only: a broader "not found" test also matches an ENOENT whose
    // text embeds a path containing that phrase, mislabelling the directory error.
    if (/ENOENT/i.test(message)) {
      return `${this.backendLabel} CLI is not installed or not found on PATH. Install it with \`${this.installCommand}\`, or use /backend to switch backends.`;
    }
    if (/provider\.auth|authentication required|no provider configured|not available in your country/i.test(message)) {
      return `${this.backendLabel} authentication failed: ${message}. Use /model to choose an available model or run \`${this.authCommand}\`.`;
    }
    return message;
  }
}
