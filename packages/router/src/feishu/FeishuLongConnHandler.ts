import { sniffImageMime } from '../utils/ImageMime';
import { buttonRows, packButtonRuns, threadButtonLabel, threadsForQuickSwitch, newThreadPresentation } from './ThreadButtonLayout';
import { cardNodes } from '../binding/AdaptiveDeviceLayout';
import { UnifiedThreadManager, managerOpener } from '../binding/UnifiedThreadManager';
import { cardSourceLabel, deviceSourceElement, escapeCardSource, type CardDeviceLabel } from '../utils/CardSource';
import { CardReflow, CardReflowState, isCardContentRejection, nextPage, previousPage } from '../utils/CardReflow';
import { isScheduledResult, prepareScheduledResult } from '../utils/ScheduledResultCard';
import { scheduleCardContent, type ScheduleCards } from './ScheduleCards';
import type { InlineFileCards } from '../output/InlineFileCards';
import { ASSISTANT_FOOTER_ID, THREAD_CONTROLS_ID } from '../output/InlineFileCards';
import { OutputApiRejection } from '../output/OutputTransfers';
import { CardDeliveryDiagnostics, type CardDiagnosticContext, deliveryEvent, safeCardError, safeSdkLogger, taskCorrelation } from '../utils/DeliveryDiagnostics';
import * as lark from '@larksuiteoapi/node-sdk';
import { v4 as uuidv4 } from 'uuid';
import { BindingManager, type DeviceEnrollmentBoundary } from '../binding/BindingManager';
import { ConnectionHub } from '../websocket/ConnectionHub';
import { MAX_THREADS, MessageType, ThreadSummary, Attachment, QueueConfirmationInfo, canSteerQueue, QUEUE_STEER_ID_PREFIX, QUEUE_ACTION_ID_PREFIX } from '../types';
import { EXECUTION_HEADER_BYTES, executionHeader, scheduledResultHeader, type ExecutionHeader, type ExecutionStatus } from './ExecutionHeader';
import { queueLabel, queueReceiptCard, type QueueAction, type QueueResult } from './QueueReceipt';
import type { DeviceBinding, ExecutionMetadata, ActivityProgressInfo } from '../types';
import { ACTIVITY_ELEMENT_ID, ACTIVITY_TEXT_LIMIT, createActivityElement, parseActivityProgress } from '../utils/ActivityProgress';
import { TOOL_CALL_ELEMENT_PREFIX } from '../utils/ToolFormatter';
import { createExecutionMetadataElement } from '../utils/ExecutionMetadata';
import { JsonStore, THREAD_SWITCH_RECEIPT_LIMIT, THREAD_SWITCH_RECEIPT_TTL_MS } from '../storage/JsonStore';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createHash } from 'crypto';
import { Readable } from 'stream';
import type { FileInput } from '../files/FileTransfers';
import type { SelectionFence } from '../binding/ThreadSelectionManager';
import type { WorkerContextCards } from './WorkerContextCards';
import type { SettingsCards } from './SettingsCards';
import { CommandMenu, commandMenuHeader } from './CommandMenu';
import { DevicePicker, devicePickerHeader } from './DevicePicker';
import { isRetiredMachineCommand, RETIRED_MACHINE_COMMAND_MESSAGE } from './RetiredCommands';
import { CARD_TABLE_LIMIT, countCardTables, isCardMarkdownParseError, isCardTableLimitError, limitCardTables, plainTextCard, prepareTableElements } from '../utils/CardTables';

interface QueueActionState {
  action: QueueAction;
  messageId: string;
  cardMessageId: string;
  openId: string;
  deviceId: string;
  threadId: string;
  epoch: string;
  queueId: string;
  sent: Promise<void>;
  processedAt: number;
  started?: boolean;
  delivery?: Promise<boolean>;
}
// An escaped activity character takes at most six bytes, including a JSON-escaped lone surrogate.
const ACTIVITY_RESERVE = createActivityElement({ source: 'state', text: 'x'.repeat(6 * ACTIVITY_TEXT_LIMIT) });
const SWITCH_PENDING = 'Thread switch in progress. This message was not sent. Wait for confirmation or check /thread, then resend.';

/**
 * Feishu Long Connection Handler configuration
 */
export interface FeishuLongConnHandlerConfig {
  appId: string;
  appSecret: string;
  store: JsonStore;
}

interface MenuContext {
  deviceId?: string;
  threadId?: string;
  threadName?: string;
  fence?: SelectionFence;
  topLevel: boolean;
}

interface ActivityShellState {
  activity?: ActivityProgressInfo;
  threadName?: string;
  scheduled?: boolean;
  waiting?: boolean;
  /** Only the delivered active tail needs a snapshot for migration/surplus cleanup. */
  tail?: { index: number; elements: any[]; activity?: ActivityProgressInfo };
  updatedAt?: number;
  finishedAt?: number;
}

interface ToolPageRemainder {
  ids: Set<string>;
  elements: any[];
}

class PageRejection {
  constructor(readonly index: number, readonly cleanup = false) {}
}

interface CardDeliveryOptions {
  /** A standalone menu on success or an unsent-command notice on failure. */
  bare?: boolean;
  menuHeader?: ExecutionHeader;
  current?: () => Promise<boolean>;
  onDelivered?: (cardIds: string[], queueCardId?: string) => void | Promise<void>;
  skippedBeforeAdmission?: boolean;
  requestCancelled?: boolean;
  interrupted?: boolean;
}

function escapeCardText(value: unknown): string {
  return String(value ?? '')
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .replace(/[\\`*_{}\[\]()<>!#|~]/g, '\\$&');
}

function formatUtcDateTime(timestamp: number): string {
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return 'Unknown time (UTC)';
  const pad = (part: number) => String(part).padStart(2, '0');
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())} UTC`;
}

/**
 * Feishu Long Connection Handler
 * Uses Feishu SDK's WSClient for WebSocket long connection
 */
export class FeishuLongConnHandler {
  private readonly devicePicker: DevicePicker;
  threadManager?: UnifiedThreadManager;
  deviceLabel?: CardDeviceLabel;
  onAliasCommand?: (owner: string, selector: string, alias: string | null) => Promise<void>;
  onAfterUnbind?: (owner: string, device: string) => Promise<void>;
  private nextPageOrder = 0;
  private readonly cardSources = new Map<string, {
    openId: string; deviceId: string; order: number; rootId: string;
    queue?: { id: string; backend?: string; threadName?: string };
  }>();
  setCardSource(card: string, openId: string, deviceId: string, rootId = card): void {
    if (!this.cardSources.has(card)) this.cardSources.set(card, { openId, deviceId, rootId, order: ++this.nextPageOrder });
    while (this.cardSources.size > 10000) this.cardSources.delete(this.cardSources.keys().next().value!);
  }
  private cardSource(card: string): { openId: string; deviceId: string } | undefined {
    return this.cardSources.get(card) ?? this.store.getCardThread?.(card);
  }
  private sourceControlCurrent(owner: string, cardId: string): () => boolean {
    try {
      const source = this.store.getCardThread(cardId);
      return () => {
        try { return !!source && source.openId === owner && source.expiresAt > Date.now()
          && this.store.getCardThread(cardId)?.epoch === source.epoch
          && this.bindingManager.getCardThreadEpoch(owner, source.deviceId) === source.epoch; }
        catch { return false; }
      };
    } catch { return () => false; }
  }
  private sourceLabel(owner: string, device: string): string { return cardSourceLabel(owner, device, this.deviceLabel); }
  private selectionError(fence?: SelectionFence, deviceId?: string): string | undefined {
    if (!fence) return;
    if (fence.switchPending) return SWITCH_PENDING;
    if ((deviceId && deviceId !== fence.deviceId) || this.onValidateSelection?.(fence) === false) {
      return 'Selection changed while preparing this message. It was not sent. Check /thread, then resend.';
    }
  }
  private dispatchCurrent(mode: 'selected' | 'origin' | 'selection-intent', owner: string, device: string, fence?: SelectionFence): () => boolean {
    const epoch = fence?.epoch ?? this.bindingManager.getCardThreadEpoch(owner, device);
    const connection = this.connectionHub?.getRegisteredConnection?.(device);
    return () => this.bindingManager.getCardThreadEpoch(owner, device) === epoch && !!epoch
      && (!connection || this.connectionHub?.isBoundConnectionCurrent(connection, owner, id => this.store.getUserByDeviceId(id)) === true)
      && (mode === 'origin' || !fence || !this.onValidateSelection || this.onValidateSelection(fence));
  }
  async openScopedCommandMenu(owner: string, device: string, thread: ThreadSummary): Promise<void> {
    await this.openCommandMenu(owner, undefined, thread.id, thread.name, device, false, uuidv4());
  }
  async sendManagedCommand(owner: string, device: string, command: string, thread: ThreadSummary | undefined,
    intent: SelectionFence | undefined, current: () => boolean, receipt: boolean, knownThreadIds?: string[]): Promise<void> {
    if (!current()) throw new Error('The original target changed.');
    if (intent) {
      const sent = await this.handleRegularCommand(owner, uuidv4(), command, undefined, true, undefined, undefined,
        undefined, device, false, intent, undefined, undefined, current, knownThreadIds);
      if (!sent) throw new Error('New thread command was not sent. Reopen /thread.');
    } else {
      const result = await this.handleSlashCommandPassthrough(owner, uuidv4(), command, command.split(' ')[0], thread?.id,
        thread?.name, device, false, undefined, true, undefined, current, receipt);
      if (result) throw new Error(result);
    }
  }
  private readonly cardDiagnostics = new CardDeliveryDiagnostics();
  bindDiagnosticTask(cardId: string, taskId: string): void { this.cardDiagnostics.bind(cardId, taskId); }
  workerContexts?: WorkerContextCards;
  settingsCards?: SettingsCards;
  scheduleCards?: ScheduleCards;
  private client: lark.Client;
  private wsClient: lark.WSClient | null = null;
  private bindingManager: BindingManager;
  private readonly store: JsonStore;
  private connectionHub: ConnectionHub | null = null;
  private appId: string;
  private appSecret: string;
  // Feishu message size limit (4000 chars per message) - DEPRECATED for Card 2.0
  private readonly FEISHU_MESSAGE_LIMIT = 4000;
  // Feishu Card 2.0 limits (from official docs)
  // Count nested tagged nodes and retain a 20-node safety buffer.
  private readonly CARD_ELEMENT_LIMIT = 180;
  private readonly CARD_DATA_SIZE_LIMIT = 3000000; // Max 3MB in UTF-8 bytes for the serialized data field
  private readonly CARD_SIZE_BUFFER = 100000; // Safety buffer: use 2.9MB instead of 3MB
  // Track message chains: messageId -> [messageId1, messageId2, ...]
  private messageChains: Map<string, string[]> = new Map();
  private readonly cardReflows = new WeakMap<string[], CardReflowState>();
  // Store thread switch card state for re-patching after thread switch.
  // Entries are cleaned up after THREAD_SWITCH_STATE_TTL_MS (1 day).
  private threadSwitchCardState = new Map<string, { header?: ExecutionHeader; baseElements: any[]; threads: ThreadSummary[]; activeThreadId?: string; sourceDeviceId?: string; replyLabel?: string; replyThreadId?: string; hasDeviceControls?: boolean; createdAt: number }>();
  private readonly THREAD_SWITCH_STATE_TTL_MS = 24 * 60 * 60 * 1000; // 1 day
  // Only Feishu delivery IDs identify retries. A fresh click on the same button remains valid.
  private readonly switchEvents = new Map<string, number>();
  private threadSwitchStateCleanupTimer: NodeJS.Timeout | null = null;
  // Remember successful card payloads without retaining another copy of the content.
  private cardContentHashes = new Map<string, string[]>();
  private plainTextCards = new Map<string, Set<number>>();
  /** Remember delivered tool ownership and non-tool content, never another copy of tool previews. */
  private toolPageRemainders = new Map<string, Map<number, ToolPageRemainder>>();
  private activityShells = new Map<string, ActivityShellState>();
  // Per-message serialization locks to prevent concurrent updates from creating duplicates
  private messageLocks: Map<string, Promise<any>> = new Map();
  private queueCardDecisions = new Map<string, Promise<void>>();
  // Prevent repeated clicks on the same queue confirmation card from sending duplicate commands.
  private queueActionStates = new Map<string, QueueActionState>();
  private readonly QUEUE_ACTION_STATE_TTL_MS = 24 * 60 * 60 * 1000;
  // Pattern to match tool use separator lines
  private readonly TOOL_USE_PATTERN = /─+ TOOL USE ─+/;
  private readonly TOOL_SEPARATOR_PATTERN = /─{20,}/;
  private readonly commandMenus = new Map<string, MenuContext & {
    openId: string; menu: CommandMenu; expires: number; devices: Map<string, { epoch: string; boundAt: number }>;
  }>();

  constructor(config: FeishuLongConnHandlerConfig) {
    this.appId = config.appId;
    this.appSecret = config.appSecret;
    this.store = config.store;
    this.bindingManager = new BindingManager(config.store);

    // Initialize Feishu SDK client for API calls
    this.client = new lark.Client({
      appId: config.appId,
      appSecret: config.appSecret,
      appType: lark.AppType.SelfBuild,
      domain: lark.Domain.Feishu,
      logger: safeSdkLogger(),
    });
    this.devicePicker = new DevicePicker({
      bindings: this.bindingManager,
      label: (owner, device) => this.deviceLabel?.(owner, device),
      connection: deviceId => this.connectionHub?.getOnlineConnection(deviceId),
      create: async (owner, elements) => {
        const result = await this.client.im.message.create({ params: { receive_id_type: 'open_id' },
          data: { receive_id: owner, msg_type: 'interactive', uuid: uuidv4(),
            content: JSON.stringify({ schema: '2.0', header: devicePickerHeader, body: { elements } }) } });
        const id = result?.data?.message_id;
        return result?.code === 0 && typeof id === 'string' && id.trim() ? id : null;
      },
      patch: async (cardId, elements) => {
        const result = await this.client.im.message.patch({ path: { message_id: cardId },
          data: { content: JSON.stringify({ schema: '2.0', header: devicePickerHeader, body: { elements } }) } });
        return result?.code === 0;
      },
      notify: (owner, text) => this.sendMessage(owner, text),
      beginSwitch: (owner, device) => { this.onDeviceSwitchIntent?.(owner, device); },
      switched: async (owner, oldDevice, device) => { await this.onDeviceSwitch?.(owner, oldDevice ?? undefined, device); },
    });
  }

  /**
   * Set ConnectionHub (called from RouterServer)
   */
  setConnectionHub(hub: ConnectionHub): void {
    this.connectionHub = hub;
  }

  /**
   * Callback to register streaming message with RouterServer.
   * pendingNewThread=true signals that this command will create a new thread,
   * so the server can persist its selection when the correlated response arrives.
   */
  private onStartStreaming?: (messageId: string, openId: string, feishuMessageId: string | null, deviceId: string, threadId?: string, pendingNewThread?: boolean, queueCardId?: string, threadName?: string, selectionIntent?: SelectionFence, managementReceipt?: boolean, knownThreadIds?: string[]) => void | Promise<void>;
  private onCaptureSelection?: (openId: string, deviceId: string) => SelectionFence;
  private onValidateSelection?: (fence: SelectionFence) => boolean;

  setOnValidateSelection(callback: (fence: SelectionFence) => boolean): void {
    this.onValidateSelection = callback;
  }

  setOnCaptureSelection(callback: (openId: string, deviceId: string) => SelectionFence): void {
    this.onCaptureSelection = callback;
  }

  /**
   * Set streaming start callback
   */
  setOnStartStreaming(callback: (messageId: string, openId: string, feishuMessageId: string | null, deviceId: string, threadId?: string, pendingNewThread?: boolean, queueCardId?: string, threadName?: string, selectionIntent?: SelectionFence, managementReceipt?: boolean, knownThreadIds?: string[]) => void | Promise<void>): void {
    this.onStartStreaming = callback;
  }

  /**
   * Callback to resolve threadId from a Feishu card message_id (for parent_id routing)
   */
  private onResolveThread?: (feishuMessageId: string, openId: string) => Promise<{ threadId: string; deviceId: string } | undefined>;

  /**
   * Set thread resolution callback
   */
  setOnResolveThread(callback: (feishuMessageId: string, openId: string) => Promise<{ threadId: string; deviceId: string } | undefined>): void {
    this.onResolveThread = callback;
  }

  /**
   * Callback invoked when a user clicks a thread switch button on a Feishu card.
   * RouterServer sets this directly after construction.
   */
  onCardSwitchThread?: (openId: string, cardId: string, threadId: string, threadName: string, switchEventHash?: string) => Promise<string | void | { notice: string }>;

  /**
   * Callback invoked when a user clicks the "+ New" thread button on a Feishu card.
   * RouterServer sets this directly after construction.
   */
  onCardNewThread?: (openId: string, cardId: string, delivery?: string) => Promise<void | string>;
  /** Callback invoked when a user confirms or cancels a queued command. */
  onApprovalAction?: (openId: string, requestId: string, cardId: string, decision: string) => Promise<string>;
  onMaintenanceAction?: (openId: string, id: string, cardId: string, action: string, offset?: number) => Promise<string>;
  onTipsCommand?: (openId: string, content: string) => Promise<void>;
  inlineFiles?: InlineFileCards;
  onInlineFilePage?: (openId: string, cardId: string, payload: unknown) => Promise<string>;
  onOutputFileAction?: (openId: string, cardId: string, payload: unknown) => Promise<string>;
  onAutomaticFileEnrollment?: (openId: string, cardId: string, payload: unknown) => Promise<string>;
  onTipsAction?: (openId: string, cardId: string, payload: unknown) => Promise<string>;
  onUserActivity?: (openId: string) => Promise<void>;
  onQueueAction?: (openId: string, action: QueueAction, queueId: string, threadId: string, cardMessageId?: string) => Promise<'sent' | 'already_processed'>;

  /**
   * Callback invoked after a user switches to a different device.
   * Selection observers must preserve original-device ownership and reply routes.
   */
  onNewThreadCatalog?: (openId: string, deviceId: string) => Promise<ThreadSummary[]>;
  onBeginSelection?: (openId: string, deviceId: string) => SelectionFence;
  onDeviceSwitchIntent?: (openId: string, newDeviceId: string) => void;
  onDeviceSwitch?: (openId: string, oldDeviceId: string | undefined, newDeviceId: string) => void | Promise<void>;
  onApproveDeviceKey?: (openId: string, deviceId: string, publicKey: string) => Promise<void>;
  onDeviceEnrollmentBoundary?: DeviceEnrollmentBoundary;
  onDeviceBound?: (deviceId: string) => void | Promise<void>;
  onRevokeDevice?: (deviceId: string) => Promise<void>;
  onFileMessage?: (input: FileInput) => Promise<void>;
  onResolveFile?: (openId: string, sourceOrCardId: string) => { id: string; deviceId: string; threadId: string } | undefined;
  private readonly fileAdmissions = new Map<string, Promise<void>>();

  /**
   * Callback to resolve the user's currently active thread (for new top-level messages
   * that have no parent_id).
   */
  private onResolveActiveThread?: (openId: string, deviceId: string) => Promise<{ threadId: string; threadName: string } | undefined>;
  onRecoverThreads?: (openId: string, deviceId: string, messageId: string, fence?: SelectionFence) => Promise<boolean>;
  onCommandNotSent?: (messageId: string, deviceId: string) => Promise<void>;

  /**
   * Set active thread resolution callback
   */
  setOnResolveActiveThread(callback: (openId: string, deviceId: string) => Promise<{ threadId: string; threadName: string } | undefined>): void {
    this.onResolveActiveThread = callback;
  }

  /**
   * Handle message event
   */
  private async handleMessageEvent(data: any): Promise<void> {
    try {
      const message = data.message;
      const sender = data.sender;

      // Admission is ordered with later text; bulk downloads remain asynchronous.
      if (message.message_type !== 'text' && message.message_type !== 'post' && message.message_type !== 'image' && message.message_type !== 'file') {
        console.log(`[FeishuHandler] Skipping message type: ${message.message_type}`);
        return;
      }

      const openId = sender.sender_id.open_id;
      const messageId = message.message_id;
      this.recordUserActivity(openId);

      // Extract parent_id for reply-based thread routing
      const parentId: string | undefined = message.parent_id || undefined;
      let fileReference = parentId ? this.onResolveFile?.(openId, parentId) : undefined;
      // Capture before an earlier upload or an image download can outlive a switch.
      const binding = !parentId && this.onCaptureSelection ? this.store.getUserBinding(openId) : undefined;
      const deviceAtReceipt = binding?.devices?.find(device => device.deviceId === binding.activeDeviceId);
      const received = deviceAtReceipt ? this.onCaptureSelection?.(openId, deviceAtReceipt.deviceId) : undefined;
      if (message.message_type === 'file') {
        const resolved = parentId ? await this.onResolveThread?.(parentId, openId) : undefined;
        if (parentId && !fileReference && !resolved) {
          await this.replyToMessage(messageId, 'This message has no active conversation link. It may be an informational notice or an expired card. Choose a thread and send your message again.');
          return;
        }
        const referencedDevice = fileReference?.deviceId ?? resolved?.deviceId;
        const previous = this.fileAdmissions.get(openId) ?? Promise.resolve();
        const destination = (async () => {
          const device = referencedDevice
            ? (await this.bindingManager.getUserDevices(openId)).find(item => item.deviceId === referencedDevice)
            : await this.bindingManager.getActiveDevice(openId);
          if (!device) throw new Error('File reception requires an active, authenticated CLI.');
          const fence = received ?? this.onCaptureSelection?.(openId, device.deviceId);
          if (!parentId && fence?.switchPending) throw new Error(SWITCH_PENDING);
          const active = parentId ? undefined : await this.onResolveActiveThread?.(openId, device.deviceId);
          return { deviceId: device.deviceId, threadId: fileReference?.threadId ?? resolved?.threadId ?? active?.threadId, fence,
            current: this.dispatchCurrent(parentId ? 'origin' : 'selected', openId, device.deviceId, fence) };
        })().then(route => ({ route }), error => ({ error }));
        const admission = previous.catch(() => {}).then(async () => {
          try {
            const file = JSON.parse(message.content);
            const captured = await destination;
            if ('error' in captured) throw captured.error;
            const { deviceId, threadId, current } = captured.route;
            if (!this.onFileMessage) throw new Error('File reception requires an upgraded Router and an active, authenticated CLI.');
            if (typeof file.file_key !== 'string' || !/^[a-zA-Z0-9_-]{1,512}$/.test(file.file_key)
              || typeof messageId !== 'string' || !/^[a-zA-Z0-9_-]{1,200}$/.test(messageId)) throw new Error('Invalid file attachment.');
            {
              const devices = await this.bindingManager.getUserDevices(openId);
              if (!current() || !devices.some(device => device.deviceId === deviceId)) {
                throw new Error('This file was superseded or the device changed before reception.');
              }
            }
            if (parentId) {
              const parent = this.onResolveFile?.(openId, parentId) ?? await this.onResolveThread?.(parentId, openId);
              if (!parent || parent.deviceId !== deviceId || parent.threadId !== threadId) throw new Error('The original file route expired.');
            }
            await this.onFileMessage({ openId, deviceId, threadId,
              messageId, fileKey: file.file_key, name: file.file_name });
          } catch (error) {
            await this.replyToMessage(messageId, `📎 File not received: ${error instanceof Error ? error.message : 'Please try again.'}`);
          }
        });
        this.fileAdmissions.set(openId, admission);
        try { await admission; } finally { if (this.fileAdmissions.get(openId) === admission) this.fileAdmissions.delete(openId); }
        return;
      }
      // Abort must remain responsive while file admission/download is pending.
      const commandText = this.parseMessageContent(message).trim();
      // Reject old client commands before preview logging or backend passthrough.
      if (isRetiredMachineCommand(commandText)) {
        await this.replyToMessage(messageId, RETIRED_MACHINE_COMMAND_MESSAGE);
        return;
      }
      const localControl = message.message_type !== 'image'
        && /^\/(?:thread(?:\s+list)?$|(?:help|tips|bind|unbind(?:all)?|device)(?:\s|$))/i.test(commandText);
      if (!localControl && received?.switchPending) {
        await this.replyToMessage(messageId, SWITCH_PENDING);
        return;
      }
      if (commandText !== '/abort') await this.fileAdmissions.get(openId)?.catch(() => {});
      // The file may have been admitted while this reply was waiting above.
      if (parentId) fileReference = this.onResolveFile?.(openId, parentId);

      let content = '';
      let attachments: Attachment[] | undefined;

      if (message.message_type === 'image' || message.message_type === 'post') {
        const parsed = message.message_type === 'post' ? this.parsePostContent(message) : undefined;
        content = parsed?.content ?? '';
        let imageKeys = parsed?.imageKeys;
        if (!imageKeys) {
          try {
            imageKeys = [JSON.parse(message.content).image_key];
          } catch {
            imageKeys = [''];
          }
        }
        const downloaded = await Promise.all(imageKeys.map(imageKey =>
          typeof imageKey === 'string' && imageKey ? this.downloadFeishuImage(messageId, imageKey) : Promise.resolve(null)));
        if (downloaded.some(image => image === null)) {
          await this.replyToMessage(messageId, 'Image not received: an image could not be downloaded or has an empty or unsupported image payload. Please resend it. This message was not sent to the backend.');
          return;
        }
        attachments = downloaded.length ? downloaded as Attachment[] : undefined;
        if (attachments?.length && !content) content = 'Describe this image';
      } else {
        content = this.parseMessageContent(message);
      }

      console.log(`[FeishuHandler] Received ${message.message_type} from ${openId}, msgId=${messageId}`);

      // If content is empty after parsing and no attachments, ignore the message
      if (!content && (!attachments || attachments.length === 0)) {
        console.log(`[FeishuHandler] Empty content and no attachments, ignoring message`);
        return;
      }

      const resolved = parentId ? await this.onResolveThread?.(parentId, openId) : undefined;
      if (parentId && !fileReference && !resolved) {
        await this.replyToMessage(messageId, 'This message has no active conversation link. It may be an informational notice or an expired card. Choose a thread and send your message again.');
        return;
      }
      const targetThreadId = fileReference?.threadId ?? resolved?.threadId;
      const sourceDeviceId = fileReference?.deviceId ?? resolved?.deviceId;
      const issue = !localControl && this.selectionError(received);
      if (issue) {
        await this.replyToMessage(messageId, issue);
        return;
      }

      // Check if it's a command (only for text messages)
      if (message.message_type !== 'image' && this.isCommand(content)) {
        await this.handleCommand(openId, messageId, content, targetThreadId, undefined, sourceDeviceId, !parentId, parentId, received);
      } else {
        console.log(`[FeishuHandler] Handling regular command, msgId=${messageId}`);
        const human = sender.sender_type === 'user' && (message.message_type === 'text' || message.message_type === 'post')
          && !attachments?.length && !fileReference && typeof message.create_time === 'string' && /^\d{13}$/.test(message.create_time)
          ? { createdAt: Number(message.create_time), parentId } : undefined;
        await this.handleRegularCommand(openId, messageId, content, targetThreadId, false, undefined, attachments,
          fileReference, sourceDeviceId, !parentId, received, human, ...(parentId ? [parentId] as const : []));
        console.log(`[FeishuHandler] Finished handling regular command, msgId=${messageId}`);
      }
    } catch (error) {
      console.error('Error in handleMessageEvent:', error);
    }
  }

  /**
   * Parse message content from text or post (rich text) messages.
   * Post message content has two possible structures:
   *   Direct (message events): {"title":"","content":[[{tag,text,style}],...]}
   *   Wrapped (legacy/API):    {"zh_cn":{"title":"","content":[[...]]}}
   * Each inner array is a paragraph.
   */
  private parseMessageContent(message: any): string {
    try {
      if (message.message_type === 'post') {
        return this.parsePostContent(message).content;
      }

      // Default: plain text message
      const content = JSON.parse(message.content);
      return (content.text || '').trim();
    } catch {
      return '';
    }
  }

  private parsePostContent(message: any): { content: string; imageKeys: string[] } {
    try {
      const rawContent = JSON.parse(message.content);
      let paragraphs: any[][];
      if (Array.isArray(rawContent.content)) {
        paragraphs = rawContent.content;
      } else {
        const languageBlock = rawContent.zh_cn ?? rawContent.en_us ?? Object.values(rawContent)[0] as any;
        paragraphs = languageBlock?.content ?? [];
      }

      const content = paragraphs
        .map((nodes: any[]) =>
          nodes
            .filter((node: any) => node.tag === 'text')
            .map((node: any) => node.text ?? '')
            .join('')
        )
        .filter((line: string) => line.trim() !== '')
        .join('\n')
        .trim();
      const imageKeys = paragraphs
        .flatMap((nodes: any[]) => nodes)
        .filter((node: any) => node?.tag === 'img')
        .map((node: any) => typeof node.image_key === 'string' ? node.image_key : '');

      return { content, imageKeys };
    } catch {
      return { content: '', imageKeys: [] };
    }
  }

  /**
   * Check if it's a command
   */
  private isCommand(content: string): boolean {
    return content.startsWith('/');
  }

  /**
   * Handle command
   */
  private async handleCommand(openId: string, messageId: string, content: string, threadId?: string, threadName?: string,
    sourceDeviceId?: string, useActiveThread = false, parentId?: string, received?: SelectionFence): Promise<void> {
    if (isRetiredMachineCommand(content)) {
      await this.replyToMessage(messageId, RETIRED_MACHINE_COMMAND_MESSAGE);
      return;
    }
    if (useActiveThread && this.threadManager && ['/thread', '/thread list'].includes(content.trim().toLowerCase().replace(/\s+/g, ' '))) {
      try { await this.threadManager.open(openId); }
      catch { await this.replyToMessage(messageId, 'Could not open thread controls. Retry /thread.'); }
      return;
    }
    const parts = content.trim().split(/\s+/);
    const command = parts[0].toLowerCase();
    const route: [SelectionFence?, boolean?, string?] = parentId ? [undefined, false, parentId] : received ? [received] : [];

    switch (command) {
      case '/skills':
        if (parts.length === 1) {
          await this.openCommandMenu(openId, messageId, threadId, threadName, sourceDeviceId, useActiveThread);
          break;
        }
        if (content.trim() === '/skills list') content = '/skills';
        await this.handleSlashCommandPassthrough(openId, messageId, content, command, threadId, threadName, sourceDeviceId, useActiveThread, ...route);
        break;

      case '/bind':
        if (parts.length >= 2) {
          await this.handleBindCommand(openId, messageId, parts[1]);
        } else {
          await this.replyToMessage(messageId, 'Please provide binding code, format: /bind ABC-123-XYZ');
        }
        break;

      case '/unbind':
      case '/unbindall':
        if (command === '/unbind' && parts.length === 1) {
          await this.handleDeviceCommand(openId, messageId, ['unbind']);
        } else {
          await this.replyToMessage(messageId, 'No devices were unbound. Use /unbind to choose one device or /device unbind <index|id> to review it.');
        }
        break;

      case '/device':
        await this.handleDeviceCommand(openId, messageId, parts.slice(1), content);
        break;

      case '/help':
        await this.handleHelpCommand(openId, messageId);
        break;

      case '/tips':
        if (this.onTipsCommand) await this.onTipsCommand(openId, content);
        else await this.replyToMessage(messageId, 'Tips are not available on this Router.');
        break;

      default:
        // Pass through unknown slash commands to the client
        // This allows users to use their local Claude Code custom commands
        await this.handleSlashCommandPassthrough(openId, messageId, content, command, threadId, threadName, sourceDeviceId, useActiveThread, ...route);
    }
  }

  /**
   * Handle slash command passthrough to client
   * Passes unknown slash commands to the local Claude Code instance
   */
  private async handleSlashCommandPassthrough(
    openId: string,
    messageId: string,
    content: string,
    command: string,
    threadId?: string,
    threadName?: string,
    sourceDeviceId?: string,
    useActiveThread = false,
    originalFence?: SelectionFence,
    fromMenu = false,
    parentId?: string,
    externalCurrent = () => true,
    managementReceipt = false,
    routeMode?: 'selected' | 'origin'
  ): Promise<string | void> {
    let pending: { commandId: string; cardId: string | null; deviceId: string } | undefined;
    const fail = async (message: string) => {
      if (pending) {
        try { await this.onCommandNotSent?.(pending.commandId, pending.deviceId); }
        catch (error) { deliveryEvent('unsent_command_cleanup_failed', safeCardError(error)); }
        if (pending.cardId) {
          const delivered = await this.finalizeStreamingMessage(pending.cardId, [{ tag: 'markdown', content: message }],
            undefined, undefined, undefined, threadName, undefined, undefined, undefined, undefined, false, { bare: true });
          if (delivered && !fromMenu) return;
        }
      }
      if (fromMenu) return message;
      await this.replyToMessage(messageId, message);
    };
    if (isRetiredMachineCommand(content)) return fail(RETIRED_MACHINE_COMMAND_MESSAGE);
    try {
      // Find user binding
      const binding = await this.bindingManager.getUserBinding(openId);
      if (!binding) {
        return fail('❌ You have not bound a device yet, please send /bind <binding-code> to bind first');
      }

      // Resolve the destination and selection together.
      const activeDevice = sourceDeviceId
        ? binding.devices.find((device: any) => device.deviceId === sourceDeviceId)
        : await this.bindingManager.getActiveDevice(openId);
      if (!activeDevice) {
        return fail('❌ No active device found. Please use /device list to view your devices');
      }

      // Check if ConnectionHub is available
      if (!this.connectionHub) {
        return fail('❌ Server error: ConnectionHub not initialized');
      }

      // Check if device is online
      if (!this.connectionHub.isDeviceOnline(activeDevice.deviceId)) {
        return fail(`❌ Device ${this.sourceLabel(openId, activeDevice.deviceId)} is currently offline, please ensure the device is started and connected to the server`);
      }

      if (useActiveThread && (content.trim() === '/thread' || content.trim() === '/thread list')
        && await this.onRecoverThreads?.(openId, activeDevice.deviceId, messageId)) return;

      const selectionFence = originalFence ?? this.onCaptureSelection?.(openId, activeDevice.deviceId);
      if (useActiveThread) {
        const issue = this.selectionError(selectionFence, activeDevice.deviceId);
        if (issue) return fail(issue);
        try {
          const selected = await this.onResolveActiveThread?.(openId, activeDevice.deviceId);
          threadId = selected?.threadId;
          threadName = selected?.threadName;
        } catch (error) {
          if (error instanceof Error && error.message.startsWith('Saved thread selection is invalid')) {
            return fail(`❌ ${error.message}`);
          }
          throw error;
        }
      }

      const creating = /^\/thread\s+new(?:\s|$)/.test(content);
      if (parentId) {
        const origin = await this.onResolveThread?.(parentId, openId) ?? this.onResolveFile?.(openId, parentId);
        if (!origin || origin.deviceId !== activeDevice.deviceId || origin.threadId !== threadId) return fail('The original conversation link expired.');
      }
      const validDispatch = this.dispatchCurrent(routeMode ?? (sourceDeviceId ? 'origin' : 'selected'), openId, activeDevice.deviceId, selectionFence);
      const dispatchCurrent = () => validDispatch() && externalCurrent();
      const knownThreads = creating ? await this.onNewThreadCatalog?.(openId, activeDevice.deviceId) : undefined;
      if (creating && knownThreads && knownThreads.length >= MAX_THREADS) return fail('This device has reached its thread limit.');
      if (!dispatchCurrent()) {
        return fail('The device or thread selection changed. Reopen /skills.');
      }

      console.log(`[FeishuHandler] Passing through slash command: ${command}${threadId ? ` (threadId=${threadId})` : ''}`);

      // Generate message ID first
      const commandMessageId = uuidv4();

      // Register streaming session BEFORE sending command
      // A slash command can become a standalone menu. Wait for actual execution output before coloring it.
      const feishuMessageId = await this.sendStreamingStart(openId, `🤔 Executing ${command}...`, threadName,
        undefined, commandMessageId, undefined, activeDevice.deviceId, null);
      pending = { commandId: commandMessageId, cardId: feishuMessageId, deviceId: activeDevice.deviceId };
      const currentBinding = await this.bindingManager.getUserBinding(openId);
      if (!currentBinding?.devices.some((device: any) => device.deviceId === activeDevice.deviceId)) {
        return fail('Device ownership changed before the command could be sent. Reopen /skills.');
      }
      if (!dispatchCurrent()) {
        return fail('This command was superseded or the device changed before it could be sent. Reopen /skills.');
      }
      console.log(`[FeishuHandler] Created card ${feishuMessageId} for slash command ${commandMessageId}`);
      if (this.onStartStreaming) {
        await this.onStartStreaming(commandMessageId, openId, feishuMessageId, activeDevice.deviceId, creating ? undefined : threadId, creating, undefined, creating ? undefined : threadName, creating ? undefined : selectionFence, managementReceipt, ...(creating ? [knownThreads?.map(thread => thread.id)] : []));
      }

      if (!dispatchCurrent()) {
        return fail('This command was superseded or the device changed before it could be sent. Reopen /skills.');
      }
      if (parentId) {
        const origin = await this.onResolveThread?.(parentId, openId) ?? this.onResolveFile?.(openId, parentId);
        if (!origin || origin.deviceId !== activeDevice.deviceId || origin.threadId !== threadId) return fail('The original conversation link expired.');
      }
      if (!dispatchCurrent()) return fail('The original device changed before dispatch.');
      // Send slash command to device - the client will execute it locally
      const success = await this.connectionHub.sendToDevice(activeDevice.deviceId, {
        type: MessageType.COMMAND,
        messageId: commandMessageId,
        timestamp: Date.now(),
        content,
        openId,
        isSlashCommand: true,
        threadId, // Forward threadId to CLI for per-thread routing
      });

      if (!success) {
        return fail('❌ Command sending failed, please try again later');
      }
    } catch (error) {
      console.error('Error handling slash command passthrough:', error);
      return fail('❌ Error processing command, please try again later');
    }
  }

  /**
   * Handle bind command
   */
  private async handleBindCommand(openId: string, messageId: string, code: string): Promise<void> {
    try {
      const redemption = await this.bindingManager.redeemBindingCode(openId, code, 'Device', this.onApproveDeviceKey,
        this.onDeviceEnrollmentBoundary);
      if (!redemption) {
        await this.replyToMessage(messageId, '❌ Binding code is invalid or expired, please generate a new one');
        return;
      }
      if (redemption.alreadyBound && !redemption.bindingCode.devicePublicKey) {
        await this.replyToMessage(messageId, '❌ This device is already bound to your account');
        return;
      }
      await this.onDeviceBound?.(redemption.bindingCode.deviceId);
      if (redemption.bindingCode.devicePublicKey) {
        if (redemption.newDeviceEnrollment) {
          const statusNote = redemption.isFirstDevice
            ? '\n\n📱 This is your first device and will be set as active.'
            : '\n\n📱 Use /thread to select a thread on this device.';
          await this.replyToMessage(messageId,
            `🔐 Device key approved. Start the upgraded CLI.${statusNote}\n\nOlder credentialless CLIs cannot connect as this device.`);
        } else {
          await this.replyToMessage(messageId,
            '🔐 Device key approved. Reconnect the upgraded CLI. Older credentialless CLIs cannot connect as this device.');
        }
        return;
      }


      const statusNote = redemption.isFirstDevice
        ? '\n\n📱 This is your first device and will be set as active.'
        : '\n\n📱 Use /thread to select a thread on this device.';
      await this.replyToMessage(
        messageId,
        `✅ Binding successful!\n\nDevice ID: ${redemption.bindingCode.deviceId}\n\nYou can now control your device through Feishu.${statusNote}\n\nUse /device list to view all your devices.`
      );
    } catch (error) {
      console.error('Error binding user:', error);
      await this.replyToMessage(messageId, '❌ Binding failed, please try again later');
    }
  }

  /**
   * Handle device command
   * Usage:
   *   /device - List all bound devices (same as /device list)
   *   /device list - List all bound devices
   *   /device switch <device-id|index> - Switch active device (by ID or index number)
   *   /device <device-id|index> - Quick switch to device (by ID or index number)
   *   /device unbind [device-id|index] - Review one device before unbinding
   */
  private async handleDeviceCommand(openId: string, messageId: string, args: string[], rawContent?: string): Promise<void> {
    try {
      if ((args.length === 0 || args.length === 1 && args[0].toLowerCase() === 'list')
        && await this.devicePicker.open(openId)) return;
      const binding = await this.bindingManager.getUserBinding(openId);
      if (!binding) {
        await this.replyToMessage(
          messageId,
          '❌ You have not bound a device yet, please send /bind <binding-code> to bind first'
        );
        return;
      }

      // No args - show device list
      if (args.length === 0) {
        await this.handleDeviceList(openId, messageId, binding);
        return;
      }

      const subcommand = args[0]?.toLowerCase();
      if (subcommand === 'alias' || subcommand === 'alias-clear') {
        try {
          if (!args[1] || !this.onAliasCommand || subcommand === 'alias' && args.length < 3) throw new Error('Use /device alias <stable-selector> <alias> or /device alias-clear <stable-selector>.');
          // Preserve the original label so whitespace tokenization cannot hide forbidden controls.
          const alias = rawContent?.match(/^\s*\/device\s+alias\s+\S+ ([\s\S]*)$/i)?.[1] ?? args.slice(2).join(' ');
          if (rawContent && /[\p{Cc}\p{Cs}\p{Cf}\p{Zl}\p{Zp}]/u.test(rawContent)) throw new Error('Device aliases cannot contain control or direction characters.');
          await this.onAliasCommand(openId, args[1], subcommand === 'alias-clear' ? null : alias);
          await this.replyToMessage(messageId, subcommand === 'alias-clear' ? 'Device alias cleared.' : 'Device alias saved.');
        } catch (error) { await this.replyToMessage(messageId, error instanceof Error ? error.message : 'Device alias was not saved. Check the selector and label.'); }
        return;
      }

      switch (subcommand) {
        case 'list':
          await this.handleDeviceList(openId, messageId, binding);
          break;

        case 'switch':
          if (args.length < 2) {
            await this.replyToMessage(messageId, '❌ Please provide device ID or index, format: /device switch <device-id-or-index>');
            return;
          }
          await this.handleDeviceSwitch(openId, messageId, args[1], binding);
          break;

        case 'unbind':
          if (args.length > 2 || args[1]?.toLowerCase() === 'all') {
            await this.replyToMessage(messageId, 'Choose exactly one device with /unbind or /device unbind <index|id>.');
            return;
          }
          await this.openUnbindMenu(openId, messageId, binding.devices, args[1]);
          break;

        default:
          // If the argument looks like a number (index) or device ID, treat it as a quick switch
          await this.handleDeviceSwitch(openId, messageId, args[0], binding);
      }
    } catch (error) {
      console.error('Error handling device command:', error);
      await this.replyToMessage(messageId, '❌ Error processing device command, please try again later');
    }
  }

  /**
   * Handle /device list
   */
  private async handleDeviceList(openId: string, messageId: string, binding: any): Promise<void> {
    const devices = binding.devices;
    if (devices.length === 0) {
      await this.replyToMessage(messageId, '❌ No devices found');
      return;
    }

    let message = `📱 Your Devices (${devices.length})\n\n`;

    for (let i = 0; i < devices.length; i++) {
      const device = devices[i];
      const isOnline = this.connectionHub?.isDeviceOnline(device.deviceId) || false;
      const status = isOnline ? '🟢 Online' : '🔴 Offline';
      const activeIndicator = device.isActive ? ' ⭐ ACTIVE' : '';

      message += `${i + 1}. **${(this.deviceLabel ? this.sourceLabel(openId, device.deviceId) : cardSourceLabel(openId, device.deviceId, () => device.deviceName))}**${activeIndicator}\n`;
      message += `   ID: \`${device.deviceId}\`\n`;
      message += `   Status: ${status}\n`;
      message += `   Bound: ${new Date(device.boundAt).toLocaleString('en-US')}\n\n`;
    }

    message += `\n💡 Use /thread to select a device and thread for future messages.`;
    message += `\n   Typed fallback: /device <index|id> or /device switch <index|id>`;

    await this.replyToMessage(messageId, message);
  }

  /**
   * Resolve device identifier (ID or index) to device ID
   * @returns Resolved device ID or null if not found
   */
  private resolveDeviceIdentifier(identifier: string, binding: any): string | null {
    // Try to parse as index (1-based)
    const index = parseInt(identifier, 10);
    if (!isNaN(index) && index > 0 && index <= binding.devices.length) {
      return binding.devices[index - 1].deviceId;
    }

    // Treat as device ID - check if it exists
    const device = binding.devices.find((d: any) => d.deviceId === identifier);
    if (device) {
      return device.deviceId;
    }

    return null;
  }

  /**
   * Handle /device switch <device-id-or-index>
   * Also handles quick switch: /device <device-id-or-index>
   */
  private async handleDeviceSwitch(openId: string, messageId: string, identifier: string, binding?: any, expectedEpoch?: string): Promise<void> {
    try {
      // Get binding if not provided
      const userBinding = binding || await this.bindingManager.getUserBinding(openId);
      if (!userBinding) {
        await this.replyToMessage(messageId, '❌ You have not bound a device yet');
        return;
      }

      // Capture the old selected device without changing its ownership lifetime.
      const oldDeviceId = userBinding.activeDeviceId;

      // Resolve identifier to device ID
      const deviceId = expectedEpoch !== undefined ? identifier
        : this.resolveDeviceIdentifier(identifier, userBinding);

      if (!deviceId) {
        await this.replyToMessage(
          messageId,
          `❌ Device "${identifier}" not found. Use /device to see available devices and their indices.`
        );
        return;
      }

      const beginSwitch = () => this.onDeviceSwitchIntent?.(openId, deviceId);
      if (expectedEpoch === undefined) beginSwitch();
      const result = expectedEpoch === undefined ? await this.bindingManager.switchActiveDevice(openId, deviceId)
        : await this.bindingManager.switchActiveDevice(openId, deviceId, expectedEpoch, beginSwitch);

      if (!result) {
        await this.replyToMessage(messageId, '❌ Device switch failed');
        return;
      }

      const device = await this.bindingManager.getActiveDevice(openId);
      if (!device) {
        await this.replyToMessage(messageId, '❌ Failed to get active device after switch');
        return;
      }

      // Notify observers after the authoritative selection commit.
      await this.onDeviceSwitch?.(openId, oldDeviceId, deviceId);

      await this.replyToMessage(
        messageId,
        `✅ Switched to device: **${(this.deviceLabel ? this.sourceLabel(openId, device.deviceId) : cardSourceLabel(openId, device.deviceId, () => device.deviceName))}**\n\nDevice ID: \`${device.deviceId}\`` +
          (expectedEpoch === undefined ? '' : '\nOpen /skills for this device.')
      );
    } catch (error) {
      console.error('Error switching device:', error);
      await this.replyToMessage(messageId, '❌ Failed to switch device, please try again later');
    }
  }

  private async openUnbindMenu(openId: string, messageId: string, devices: DeviceBinding[], selector?: string): Promise<void> {
    if (!devices.length) {
      await this.replyToMessage(messageId, 'No devices are bound.');
      return;
    }
    let index: number | undefined;
    if (selector !== undefined) {
      const exact = devices.findIndex(device => device.deviceId === selector);
      const position = /^[1-9]\d*$/.test(selector) ? Number(selector) - 1 : -1;
      if (exact >= 0 && devices[position] && position !== exact) {
        await this.replyToMessage(messageId, 'That ID also matches a different device number. Use /unbind to choose by name.');
        return;
      }
      index = exact >= 0 ? exact : position;
      if (!devices[index]) {
        await this.replyToMessage(messageId, 'Device not found. Use /unbind to choose a device.');
        return;
      }
    }
    try {
      await this.sendCommandMenu(openId, messageId, devices, { topLevel: true }, { index });
    } catch {
      await this.replyToMessage(messageId, 'Could not open the confirmation card. No devices were unbound. Retry /unbind.');
    }
  }

  /** Only a confirmed menu action may reach this point. Never resolve the ID as an index again. */
  private async unbindConfirmedDevice(openId: string, cardId: string, device: DeviceBinding, epoch: string): Promise<void> {
    const label = cardSourceLabel(openId, device.deviceId, this.deviceLabel ?? (() => device.deviceName));
    const removed = await this.bindingManager.unbindDevice(openId, device.deviceId,
      async id => { await this.onRevokeDevice?.(id); }, epoch).catch(() => {
        throw new Error('Could not confirm device removal. Check /device before retrying.');
      });
    if (!removed) throw new Error('Device binding changed. Reopen /unbind.');
    await this.onAfterUnbind?.(openId, device.deviceId);
    let response = `✅ Device **${escapeCardSource(label)}** has been unbound.`;
    if (device.isActive) {
      const next = await this.bindingManager.getActiveDevice(openId);
      response += next ? `\n\n📱 New active device: **${escapeCardSource(this.sourceLabel(openId, next.deviceId))}**`
        : '\n\n⚠️ No devices remaining. Use /bind to add a new device.';
    }
    await this.replyToMessage(cardId, response);
  }

  private async openCommandMenu(openId: string, messageId?: string, threadId?: string, threadName?: string,
    sourceDeviceId?: string, topLevel = true, eventId?: string): Promise<void> {
    try {
      const devices = await this.bindingManager.getUserDevices(openId);
      const device = sourceDeviceId
        ? devices.find(candidate => candidate.deviceId === sourceDeviceId)
        : await this.bindingManager.getActiveDevice(openId);
      if (sourceDeviceId && !device) throw new Error('Device binding expired.');
      const deviceId = device?.deviceId;
      const fence = deviceId ? this.onCaptureSelection?.(openId, deviceId) : undefined;
      if (topLevel && deviceId) {
        if (fence?.switchPending) {
          if (messageId) await this.replyToMessage(messageId, SWITCH_PENDING);
          else await this.sendMessage(openId, SWITCH_PENDING);
          return;
        }
        const selected = await this.onResolveActiveThread?.(openId, deviceId);
        threadId = selected?.threadId;
        threadName = selected?.threadName;
      }
      await this.sendCommandMenu(openId, eventId || messageId, devices, { deviceId, threadId, threadName, fence, topLevel });
    } catch {
      const fallback = 'Could not open the command menu. Use /help for commands or /skills list for backend skills.';
      if (messageId) await this.replyToMessage(messageId, fallback);
      else await this.sendMessage(openId, fallback);
    }
  }

  private async sendCommandMenu(openId: string, requestId: string | undefined, devices: DeviceBinding[], context: MenuContext,
    unbindOnly?: { index?: number }): Promise<void> {
    const { deviceId, threadName, threadId } = context;
    const targets = new Map(devices.map(item => [item.deviceId, {
      epoch: this.bindingManager.getCardThreadEpoch(openId, item.deviceId), boundAt: item.boundAt,
    }]));
    const target = unbindOnly ? 'Device settings' : deviceId
      ? this.sourceLabel(openId, deviceId) + ' / ' + (threadName || threadId || 'default') : 'No device bound';
    const menu = new CommandMenu(target, devices.map(d => ({ deviceId: d.deviceId,
      deviceName: cardSourceLabel(openId, d.deviceId, this.deviceLabel ?? (() => d.deviceName)) })), unbindOnly);
    const result = await this.client.im.message.create({ params: { receive_id_type: 'open_id' },
      data: { receive_id: openId, msg_type: 'interactive', uuid: requestId
        ? createHash('sha256').update(JSON.stringify([openId, requestId])).digest('hex').slice(0, 40) : uuidv4(),
        content: JSON.stringify({ schema: '2.0', header: commandMenuHeader, body: { elements: menu.render() } }) } });
    const cardId = result?.data?.message_id;
    if (result.code || !cardId) throw new Error('Menu delivery failed.');
    if (this.commandMenus.has(cardId)) return;
    if (this.commandMenus.size >= 1000) this.commandMenus.delete(this.commandMenus.keys().next().value!);
    this.commandMenus.set(cardId, { ...context, openId, menu, devices: targets, expires: Date.now() + 3_600_000 });
  }

  private async clickCommandMenu(openId: string, cardId: string, action: { rev?: number; op?: string; value?: string },
    form: unknown): Promise<string> {
    const state = this.commandMenus.get(cardId);
    if (!state || state.openId !== openId || state.expires <= Date.now()) throw new Error('Reopen /skills for a fresh menu.');
    const validate = () => {
      if (this.commandMenus.get(cardId) !== state || state.expires <= Date.now()) throw new Error('Reopen /skills for a fresh menu.');
      if (state.fence && !(state.topLevel ? this.onValidateSelection?.(state.fence) : this.bindingManager.getCardThreadEpoch(openId, state.deviceId!) === state.fence.epoch)) throw new Error('Selection changed. Reopen /skills.');
    };
    validate();
    return state.menu.click(action, form, async elements => {
      validate();
      const result = await this.client.im.message.patch({ path: { message_id: cardId },
        data: { content: JSON.stringify({ schema: '2.0', header: commandMenuHeader, body: { elements } }) } });
      if (result.code) throw new Error('Menu update failed.');
    }, async content => {
      if (isRetiredMachineCommand(content)) throw new Error(RETIRED_MACHINE_COMMAND_MESSAGE);
      const [command, operation, target] = content.split(/\s+/);
      validate();
      if (command === '/device' && (operation === 'switch' || operation === 'unbind')) {
        const binding = await this.bindingManager.getUserBinding(openId);
        validate();
        const offered = state.devices.get(target);
        const device = binding?.devices.find(item => item.deviceId === target);
        if (!device || !offered?.epoch || device.boundAt !== offered.boundAt
          || this.bindingManager.getCardThreadEpoch(openId, target) !== offered.epoch) {
          throw new Error('Device binding changed. Reopen /skills.');
        }
        if (operation === 'switch') await this.handleDeviceSwitch(openId, cardId, target, binding, offered.epoch);
        else {
          if (action.op !== 'confirm_unbind') throw new Error('Use /unbind and confirm one device.');
          this.commandMenus.delete(cardId);
          await this.unbindConfirmedDevice(openId, cardId, device, offered.epoch);
        }
        return;
      }
      if (['/bind', '/device', '/tips', '/help'].includes(command)) {
        await this.handleCommand(openId, cardId, content);
        return;
      }
      if (content === '/thread' && this.threadManager) {
        await this.threadManager.open(openId);
        return;
      }
      if (!state.deviceId) throw new Error('Bind a device and reopen /skills.');
      if (command === '/thread' && content === '/thread list' && state.topLevel
        && await this.onRecoverThreads?.(openId, state.deviceId, cardId, state.fence)) return;
      const failure = await this.handleSlashCommandPassthrough(openId, cardId, content, command, state.threadId, state.threadName,
        state.deviceId, false, state.fence, true, undefined, () => { validate(); return true; }, false, state.topLevel ? 'selected' : 'origin');
      if (failure) throw new Error(failure);
    });
  }

  private async handleHelpCommand(openId: string, messageId: string): Promise<void> {
    const helpMessage = `📖 Feishu Remote Control Help

Device management commands:
/bind <binding-code> - Bind a new device
/unbind - Choose one device to review before unbinding
/device - List all your devices and their connection status
/device list - List all your devices and their connection status
/thread - Select a device and thread for future messages
/device switch <device-id-or-index> - Switch active device (typed fallback)
/device <device-id-or-index> - Switch active device (typed fallback)
/device unbind <device-id-or-index> - Review and confirm unbinding one device. Its scheduled tasks will stop.
/help - Show help information
/tips - Browse illustrated tips and manage subscriptions or mute

Backend and session commands (sent to active device):
/cd <directory> - Change working directory
/clear - Clear conversation context and start fresh session
/status - Show backend, model, effort, queue, and thread status
/context - Show current session context and queue diagnostics
/skills - Open the interactive command menu
/skills list - List installed skills for the active backend
/abort - Abort the currently executing command
/queue - Inspect or manage confirmed messages for busy threads
/schedule - Manage one-shot and cron tasks in this thread. Use /schedule help for commands.
/files [clear] - List staged attachments or remove unused local copies
/model [name] - Show models or set this thread's model
/effort [auto|low|medium|high] - Show or set Codex/AGY reasoning effort
/goal [objective|pause|resume|clear] - Manage a native Codex goal; /goal help shows budget options
/delegation [on|off] - Delegate between installed agent backends in the current thread
/backend - List backends and show the current thread's effective backend
/backend <index> - Switch all threads and clear per-thread backend overrides
/backend <index> @ - Switch only the current thread
/backend default @ - Clear the current thread override and follow the global backend

Regular messages will be sent to your active device for execution.

Multi-device support:
• You can bind multiple devices to your account
• Only one device is active at a time
• Commands are sent to the active device
• Use /device or /device list to see your devices
• Use /thread to select a device and thread together
• Typed fallback: /device 1, /device switch 2, or /device <device-id>

Examples:
• "/device" - List all devices
• "/thread" - Browse devices and select a thread
• "/cd ~/projects/myapp" - Change to project directory
• "/clear" - Start a fresh Claude conversation
• "List files in current directory"
• "Run tests"
• "View recent git commits"`;

    await this.replyToMessage(messageId, helpMessage);
  }

  /**
   * Handle regular command (non-slash commands)
   */
  private async handleRegularCommand(openId: string, messageId: string, content: string, threadId?: string, pendingNewThread = false, threadName?: string, attachments?: Attachment[], fileReference?: { id: string; deviceId: string }, sourceDeviceId?: string, useActiveThread = false, originalFence?: SelectionFence, human?: { createdAt: number; parentId?: string }, parentId?: string, externalCurrent = () => true, knownThreadIds?: string[]): Promise<boolean> {
    if (isRetiredMachineCommand(content)) {
      await this.replyToMessage(messageId, RETIRED_MACHINE_COMMAND_MESSAGE);
      return false;
    }
    let unsent: { commandId: string; cardId: string | null; deviceId: string } | undefined;
    try {
      // Find user binding
      const binding = await this.bindingManager.getUserBinding(openId);
      if (!binding) {
        await this.replyToMessage(
          messageId,
          '❌ You have not bound a device yet, please send /bind <binding-code> to bind first'
        );
        return false;
      }

      // Get active device
      const destinationDeviceId = fileReference?.deviceId ?? sourceDeviceId;
      const activeDevice = destinationDeviceId
        ? binding.devices.find((device: any) => device.deviceId === destinationDeviceId)
        : await this.bindingManager.getActiveDevice(openId);
      if (!activeDevice) {
        await this.replyToMessage(
          messageId,
          '❌ No active device found. Please use /device list to view your devices'
        );
        return false;
      }

      // Check if ConnectionHub is available
      if (!this.connectionHub) {
        await this.replyToMessage(messageId, '❌ Server error: ConnectionHub not initialized');
        return false;
      }

      // Check if device is online
      if (!this.connectionHub.isDeviceOnline(activeDevice.deviceId)) {
        await this.replyToMessage(
          messageId,
          `❌ Device ${this.sourceLabel(openId, activeDevice.deviceId)} is currently offline, please ensure the device is started and connected to the server`
        );
        return false;
      }

      const selectionFence = originalFence ?? this.onCaptureSelection?.(openId, activeDevice.deviceId);
      if (useActiveThread) {
        const issue = this.selectionError(selectionFence, activeDevice.deviceId);
        if (issue) {
          await this.replyToMessage(messageId, issue);
          return false;
        }
        try {
          const selected = await this.onResolveActiveThread?.(openId, activeDevice.deviceId);
          threadId = selected?.threadId;
          threadName = selected?.threadName;
        } catch (error) {
          if (error instanceof Error && error.message.startsWith('Saved thread selection is invalid')) {
            if (useActiveThread && (content.trim() === '/thread' || content.trim() === '/thread list')
              && await this.onRecoverThreads?.(openId, activeDevice.deviceId, messageId)) return false;
            await this.replyToMessage(messageId, `❌ ${error.message}`);
            return false;
          }
          throw error;
        }
      }

      const validDispatch = this.dispatchCurrent(!useActiveThread && originalFence ? 'selection-intent' : destinationDeviceId ? 'origin' : 'selected', openId, activeDevice.deviceId, selectionFence);
      const dispatchCurrent = () => validDispatch() && externalCurrent();

      const route = human && this.connectionHub.supportsAgyHumanRecovery(activeDevice.deviceId)
        ? this.connectionHub.getAuthenticatedRoute(activeDevice.deviceId) : undefined;
      if (route && route.openId !== openId) throw new Error('The authenticated device owner changed.');
      if (human?.parentId && (!threadId || !sourceDeviceId)) throw new Error('The replied-to thread route is incomplete.');
      const epoch = route ? this.bindingManager.getCardThreadEpoch(openId, activeDevice.deviceId, 'schedule') : undefined;
      const humanSource = human && route && epoch ? { originalMessageId: messageId, createdAt: human.createdAt,
        threadId: threadId ?? null, deviceId: activeDevice.deviceId, bindingEpoch: epoch, registrationId: route.registrationId } : undefined;
      if (human && !humanSource && !this.store.mayForwardUnclaimedHumanMessage(messageId, human.createdAt)) {
        throw new Error('This Feishu message was already claimed or is too old to verify.');
      }
      if (humanSource) {
        await this.bindingManager.consumeAgyConfirmation(openId, activeDevice.deviceId, epoch!, messageId, humanSource.createdAt);
      }

      // Generate message ID first
      const commandMessageId = uuidv4();
      console.log(`[FeishuHandler] Creating streaming card for command ${commandMessageId}${threadId ? ` (threadId=${threadId})` : ''}${pendingNewThread ? ' (pendingNewThread)' : ''}`);

      // Register streaming session BEFORE sending command to avoid race condition
      // where stream chunks arrive before registration
      const feishuMessageId = await this.sendStreamingStart(openId, attachments ? '🖼️ Processing image...' : '🤔 Processing...', threadName, undefined, commandMessageId, undefined, activeDevice.deviceId);
      unsent = { commandId: commandMessageId, cardId: feishuMessageId, deviceId: activeDevice.deviceId };
      const currentBinding = await this.bindingManager.getUserBinding(openId);
      if (!currentBinding?.devices.some((device: any) => device.deviceId === activeDevice.deviceId)) {
        throw new Error('Device ownership changed before the command could be sent.');
      }
      if (!dispatchCurrent()) {
        throw new Error('This command was superseded or the device changed before it could be sent.');
      }
      console.log(`[FeishuHandler] Created card ${feishuMessageId} for command ${commandMessageId}`);
      if (this.onStartStreaming) {
        await this.onStartStreaming(commandMessageId, openId, feishuMessageId, activeDevice.deviceId, threadId, pendingNewThread, undefined, threadName, selectionFence, ...((pendingNewThread ? [false, knownThreadIds] : []) as [boolean?, string[]?]));
      }

      if (!dispatchCurrent()) {
        throw new Error('This command was superseded or the device changed before it could be sent.');
      }
      if (humanSource) {
        const destination = human?.parentId ? await this.onResolveThread?.(human.parentId, openId)
          : await this.onResolveActiveThread?.(openId, activeDevice.deviceId);
        if (destination?.threadId !== threadId || (human?.parentId && (!destination || !('deviceId' in destination)
          || destination.deviceId !== activeDevice.deviceId)) || (!human?.parentId
          && (await this.bindingManager.getActiveDevice(openId))?.deviceId !== activeDevice.deviceId)
          || this.connectionHub.getAuthenticatedRoute(activeDevice.deviceId) !== route
          || this.bindingManager.getCardThreadEpoch(openId, activeDevice.deviceId, 'schedule') !== epoch
          || !dispatchCurrent()) {
          throw new Error('The human message destination changed before dispatch.');
        }
      } else if (human && this.connectionHub.supportsAgyHumanRecovery(activeDevice.deviceId)
        && this.connectionHub.getAuthenticatedRoute(activeDevice.deviceId)) {
        // A signed connection may replace a legacy peer while its card is being prepared.
        throw new Error('The device registered an authenticated route before dispatch. Resend the message.');
      }
      if (parentId) {
        const origin = await this.onResolveThread?.(parentId, openId) ?? this.onResolveFile?.(openId, parentId);
        if (!origin || origin.deviceId !== activeDevice.deviceId || origin.threadId !== threadId) throw new Error('The original conversation link expired.');
      }
      if (!dispatchCurrent()) throw new Error('The original device changed before dispatch.');
      // Send command to device
      const success = await this.connectionHub.sendToDevice(activeDevice.deviceId, {
        type: MessageType.COMMAND,
        messageId: commandMessageId,
        timestamp: Date.now(),
        content,
        attachments,
        ...(humanSource && { humanSource }),
        ...(fileReference ? { fileIds: [fileReference.id] } : {}),
        openId,
        threadId, // Forward threadId to CLI for per-thread routing
      });

      if (!success) throw new Error('Command sending failed.');
      return true;
    } catch (error) {
      console.error('Error handling regular command:', error);
      if (unsent) {
        const notice = 'Command was not sent. Check the device and thread, then resend your message.';
        try { await this.onCommandNotSent?.(unsent.commandId, unsent.deviceId); }
        catch (failure) { deliveryEvent('unsent_command_cleanup_failed', safeCardError(failure)); }
        if (unsent.cardId && await this.finalizeStreamingMessage(unsent.cardId, [{ tag: 'markdown', content: notice }],
          undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, false, { bare: true })) return false;
        await this.replyToMessage(messageId, notice);
        return false;
      }
      await this.replyToMessage(messageId, '❌ Error processing command, please try again later');
    }
    return false;
  }

  /**
   * Download an image and label its bytes by signature, without decoding or transcoding.
   */
  private async downloadFeishuImage(messageId: string, imageKey: string): Promise<Attachment | null> {
    let temporaryDirectory: string | undefined;
    try {
      console.log(`[FeishuHandler] Downloading image resource: messageId=${messageId}, imageKey=${imageKey}`);

      const resource = await this.client.im.messageResource.get({
        path: {
          message_id: messageId,
          file_key: imageKey,
        },
        params: {
          type: 'image',
        }
      });

      if (!resource) {
        throw new Error('Empty response from Feishu SDK');
      }

      temporaryDirectory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'remote-cli-feishu-image-'));
      const temporaryPath = path.join(temporaryDirectory, 'attachment');
      await resource.writeFile(temporaryPath);
      const buffer = await fs.promises.readFile(temporaryPath);
      const mimeType = sniffImageMime(buffer);
      if (!mimeType) return null;
      return { type: 'image', data: buffer.toString('base64'), mimeType };
    } catch (error: any) {
      console.error('[FeishuHandler] Failed to download Feishu image:', error?.message || error);
      return null;
    } finally {
      if (temporaryDirectory) {
        await fs.promises.rm(temporaryDirectory, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  }

  /** A per-transfer SDK instance bounds token lookup and pre-body requests too. */
  async downloadFileResource(messageId: string, fileKey: string, signal: AbortSignal): Promise<Readable> {
    const httpInstance = Object.create(lark.defaultHttpInstance);
    httpInstance.request = (options: any) => lark.defaultHttpInstance.request({ ...options, timeout: 20_000, signal, maxRedirects: 0 });
    for (const method of ['get', 'delete', 'head', 'options']) {
      httpInstance[method] = (url: string, options: any = {}) => httpInstance.request({ ...options, method, url });
    }
    for (const method of ['post', 'put', 'patch']) {
      httpInstance[method] = (url: string, data: any, options: any = {}) => httpInstance.request({ ...options, method, url, data });
    }
    const silent = () => {};
    const client = new lark.Client({ appId: this.appId, appSecret: this.appSecret, domain: lark.Domain.Feishu,
      appType: lark.AppType.SelfBuild, httpInstance,
      // SDK errors may contain authorization headers; never print them.
      logger: { error: silent, warn: silent, info: silent, debug: silent, trace: silent },
    });
    try {
      const resource = await client.im.messageResource.get({ path: { message_id: messageId, file_key: fileKey }, params: { type: 'file' } });
      const stream = resource.getReadableStream();
      if (signal.aborted) { stream.destroy(); throw new Error('File download cancelled.'); }
      return stream;
    } catch (cause: any) {
      const error = new Error(signal.aborted ? 'File download cancelled.' : 'Feishu file download failed or timed out. Check bot access to this chat and retry.');
      const code = ['ECONNRESET', 'ETIMEDOUT', 'ECONNABORTED', 'EPIPE', 'EAI_AGAIN'].includes(cause?.code) ? cause.code
        : [429, 502, 503, 504].includes(cause?.response?.status) ? 'RETRY' : undefined;
      if (!signal.aborted && code) Object.assign(error, { code });
      throw error;
    }
  }

  /**
   * Helper to convert readable stream to buffer
   */
  private streamToBuffer(stream: NodeJS.ReadableStream): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      stream.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      stream.on('error', (err) => reject(err));
      stream.on('end', () => resolve(Buffer.concat(chunks)));
    });
  }

  /**
   * Reply to a message
   */
  private async replyToMessage(messageId: string, text: string): Promise<void> {
    try {
      await this.client.im.message.reply({
        path: { message_id: messageId },
        data: {
          msg_type: 'text',
          content: JSON.stringify({ text }),
        },
      });
    } catch (error: any) {
      deliveryEvent('text_reply_failed', safeCardError(error));
    }
  }

  /**
   * Send message to user
   */
  async sendMessage(openId: string, text: string): Promise<boolean> {
    return !!await this.sendMessageWithReceipt(openId, text);
  }

  async sendMessageWithReceipt(openId: string, text: string): Promise<string | null> {
    try {
      const receipt = await this.client.im.message.create({
        params: { receive_id_type: 'open_id' },
        data: {
          receive_id: openId,
          msg_type: 'text',
          content: JSON.stringify({ text }),
        },
      });
      const id = receipt?.data?.message_id;
      if (receipt?.code || typeof id !== 'string' || !id.trim()) throw new Error('Feishu text delivery was not confirmed.');
      return id;
    } catch (error: any) {
      deliveryEvent('text_message_failed', safeCardError(error));
      return null;
    }
  }

  /**
   * Send streaming message with card update support
   * Returns message_id for updating
   */
  async sendStreamingStart(openId: string, initialText: string = '🤔 Thinking...', threadName?: string, cwd?: string, diagnosticTaskId?: string, initialElements?: any[], sourceDeviceId?: string, initialStatus: ExecutionStatus | null = 'running'): Promise<string | null> {
    let attempted = false;
    try {
      const elements = this.createResponseHeaderElements(threadName || 'Resolving thread...', cwd, sourceDeviceId ? { openId, deviceId: sourceDeviceId } : undefined);
      elements.push(...prepareScheduledResult(initialElements ?? [{ tag: 'markdown', content: initialText }]));

      const header = initialElements ? (isScheduledResult(initialElements) ? scheduledResultHeader(threadName) : undefined)
        : initialStatus ? executionHeader(threadName, initialStatus) : undefined;
      const content = JSON.stringify({ schema: '2.0', header, body: { elements } });
      attempted = true;
      const result = await this.cardDiagnostics.deliver({ operation: 'create', taskId: diagnosticTaskId }, content, () => this.client.im.message.create({
        params: { receive_id_type: 'open_id' },
        data: {
          receive_id: openId,
          msg_type: 'interactive',
          content,
        },
      }));
      const cardId = result?.code ? null : result?.data?.message_id || null;
      if (cardId) {
        if (sourceDeviceId) this.setCardSource(cardId, openId, sourceDeviceId);
        if (initialStatus === 'running' && !initialElements) {
          this.activityShells.set(cardId, { threadName, updatedAt: Date.now(), tail: { index: 0, elements } });
        }
      }
      return cardId;
    } catch (error: any) {
      // Actual request failures are already aggregated at the send boundary.
      if (!attempted) deliveryEvent('card_preparation_failed', safeCardError(error));
      return null;
    }
  }

  /**
   * Serialize async operations per messageId to prevent race conditions.
   * Concurrent calls for the same messageId will queue and execute in order.
   */
  private async withMessageLock<T>(messageId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.messageLocks.get(messageId) || Promise.resolve();
    const current = previous.then(fn, fn); // Run fn after previous completes (even if it failed)
    this.messageLocks.set(messageId, current);
    try {
      return await current;
    } finally {
      // Clean up lock if this is still the latest operation
      if (this.messageLocks.get(messageId) === current) {
        this.messageLocks.delete(messageId);
      }
    }
  }

  /**
   * Split text into chunks that fit within Feishu's message size limit
   * Tries to split at newlines to keep context intact
   *
   * Reserves space for continuation indicators:
   * - "~➡️ Continued in next message...~" (40 chars) at end of non-final chunks
   * - "~⬅️ Continued from previous message...~" (44 chars) at start of continuation chunks
   */
  private splitTextIntoChunks(text: string, limit: number = this.FEISHU_MESSAGE_LIMIT): string[] {
    // Reserve space for continuation indicator
    const continuationOverhead = 50; // "\n\n_➡️ Continued in next message..._"
    const effectiveLimit = limit - continuationOverhead;

    if (text.length <= limit) {
      return [text];
    }

    const chunks: string[] = [];
    let remainingText = text;

    while (remainingText.length > 0) {
      if (remainingText.length <= limit) {
        chunks.push(remainingText);
        break;
      }

      // Try to find a good split point (newline, space, or just at limit)
      let splitPoint = effectiveLimit;

      // Look for last newline before limit
      const lastNewline = remainingText.lastIndexOf('\n', effectiveLimit);
      if (lastNewline > effectiveLimit * 0.7) { // Only split at newline if it's not too far back
        splitPoint = lastNewline + 1;
      } else {
        // Look for last space before limit
        const lastSpace = remainingText.lastIndexOf(' ', effectiveLimit);
        if (lastSpace > effectiveLimit * 0.8) { // Only split at space if it's close to limit
          splitPoint = lastSpace + 1;
        }
      }

      chunks.push(remainingText.substring(0, splitPoint));
      remainingText = remainingText.substring(splitPoint);
    }

    return chunks;
  }

  private cardNodeLimit(reserveFiles = false, titled = false): number {
    return this.CARD_ELEMENT_LIMIT - (reserveFiles ? 40 : 0) - (titled ? 1 : 0);
  }
  private cardByteLimit(reserveFiles = false, titled = false): number {
    return (reserveFiles ? 2_850_000 : this.CARD_DATA_SIZE_LIMIT - this.CARD_SIZE_BUFFER) - (titled ? EXECUTION_HEADER_BYTES : 0);
  }
  /** Include the body wrapper and current worker decoration, not UTF-16 string length. */
  private cardByteLength(elements: any[]): number {
    const body = JSON.stringify({ schema: '2.0', body: { elements } });
    return Buffer.byteLength(this.workerContexts?.decorate(body) ?? body);
  }
  private elementBytes(element: any): number { return this.cardByteLength([element]) - this.cardByteLength([]); }

  /** Split oversized Markdown without dropping text, splitting surrogate pairs, or retrying an empty prefix. */
  private splitLargeMarkdown(elements: any[], maxBytes: number): any[] {
    return elements.flatMap(element => {
      if (element.tag !== 'markdown' || typeof element.content !== 'string' || this.elementBytes(element) <= maxBytes) return [element];
      const parts: any[] = [];
      let remaining = element.content;
      while (remaining.length) {
        let low = 0, high = remaining.length + 1;
        while (low + 1 < high) {
          const middle = Math.floor((low + high) / 2);
          if (this.elementBytes({ ...element, content: remaining.slice(0, middle) }) <= maxBytes) low = middle;
          else high = middle;
        }
        if (low < remaining.length && /[\uD800-\uDBFF]/.test(remaining[low - 1])) low--;
        if (!low) throw new Error('Card metadata leaves no room for output text.');
        parts.push({ ...element, content: remaining.slice(0, low) });
        remaining = remaining.slice(low);
      }
      return parts;
    });
  }

  /**
   * Split Card 2.0 elements into chunks based on Feishu limits
   *
   * Card packing budgets:
   * 1. Element count: Max 200 tagged nodes per card (we use 180 for safety)
   * 2. Data size: Max 3,000,000 UTF-8 bytes in the serialized data field
   * 3. Tables: A conservative budget including tables embedded in Markdown
   *
   * This function splits elements into chunks that satisfy these limits,
   * and adds continuation indicators between chunks for better UX.
   *
   * Note: Element counting uses recursive tag counting - all nodes with 'tag' property
   * are counted, including nested components, text elements, and container children.
   *
   * @param elements Array of Feishu Card 2.0 elements
   * @param continuationHeaderElements Header elements repeated at the top of continuation cards
   * @param trailingElements Final controls and footer elements that must remain together
   * @returns Array of element chunks, each satisfying Feishu's limits
   */
  private splitElementsIntoChunks(elements: any[], continuationHeaderElements: any[] = [], trailingElements: any[] = [],
    activityTail?: any, keepCompletionWithBody = false, reserveFiles = false,
    titled = continuationHeaderElements.length > 0): any[][] {
    elements = prepareTableElements(elements);
    // Check if we need to split at all
    const needsSplitting = this.checkIfElementsNeedSplitting(activityTail ? [...elements, activityTail] : elements, reserveFiles, titled);
    console.log(`[FeishuHandler] Elements check: count=${elements.length}, needsSplitting=${needsSplitting}`);

    if (!needsSplitting) {
      return [activityTail ? [...elements, activityTail] : elements];
    }

    // Account for the repeated header once per page, including the first page.
    // Keeping it outside the packed body avoids a header-only card for large Markdown.
    const hasInitialHeader = continuationHeaderElements.length > 0
      && continuationHeaderElements.every((header, index) => elements[index] === header);
    if (hasInitialHeader) elements = elements.slice(continuationHeaderElements.length);
    const chunks: any[][] = [];
    let currentChunk: any[] = [];
    let currentChunkSize = 0;
    let currentChunkTaggedNodes = 0;
    let currentChunkTables = 0;
    const headerTables = countCardTables(continuationHeaderElements);

    // Reserve space for continuation indicators and the repeated card header.
    const continuationHeaderTaggedNodes = continuationHeaderElements.reduce(
      (total, element) => total + this.countTaggedNodes(element, true),
      0,
    );
    // Keep the same space for activity before the first snapshot, during updates and after completion.
    const reserveActivity = continuationHeaderElements.length > 0 || !!activityTail;
    const continuationIndicatorSize = this.cardByteLength([...continuationHeaderElements,
      nextPage(), previousPage(),
      ...(reserveActivity ? [ACTIVITY_RESERVE] : [])]);
    // Earlier pages never host Files. Changing the attachment journal must not change
    // their Markdown boundaries or move already delivered tool rows to new owners.
    elements = this.splitLargeMarkdown(elements, this.cardByteLimit(false, titled) - continuationIndicatorSize - 1);
    const continuationIndicatorCount = 2 + continuationHeaderTaggedNodes + (reserveActivity ? 1 : 0);

    // Keep the completion block with the final body item when they fit on a
    // continuation card. Include the whole worker group, never just its details.
    const trailingStart = keepCompletionWithBody && trailingElements.length ? elements.indexOf(trailingElements[0]) : -1;
    let finalBodyStart = trailingStart - 1;
    const workerTail = /^dw_\d+_details$/.test(elements[finalBodyStart]?.element_id ?? '')
      ? elements[finalBodyStart].element_id.slice(0, -'details'.length) : undefined;
    if (workerTail && ['header', 'body', 'meta', 'details'].every((suffix, index) =>
      elements[finalBodyStart - 3 + index]?.element_id === `${workerTail}${suffix}`)) finalBodyStart -= 3;
    const finalGroup = finalBodyStart >= (hasInitialHeader ? 0 : continuationHeaderElements.length)
      ? elements.slice(finalBodyStart) : [];
    const keepFinalBody = finalGroup.length > trailingElements.length
      && finalGroup.reduce((sum, item) => sum + this.countTaggedNodes(item, true), 0) + continuationIndicatorCount <= this.cardNodeLimit(reserveFiles, titled)
      && finalGroup.reduce((sum, item) => sum + this.elementBytes(item) + 1, 0) + continuationIndicatorSize <= this.cardByteLimit(reserveFiles, titled)
      && countCardTables(finalGroup) + headerTables <= CARD_TABLE_LIMIT;

    for (let i = 0; i < elements.length; i++) {
      const element = elements[i];
      const elementSize = this.elementBytes(element) + 1;
      const elementTaggedNodes = this.countTaggedNodes(element, true);
      const elementTables = countCardTables(element);

      // Keep worker identity, visible content and diagnostics together when packing cards.
      const workerPrefix = /^dw_\d+_header$/.test(element.element_id ?? '')
        ? element.element_id.slice(0, -'header'.length) : undefined;
      const workerGroup = workerPrefix ? elements.slice(i, i + 4) : [];
      const isWorkerGroup = workerGroup.length === 4 && ['header', 'body', 'meta', 'details']
        .every((suffix, index) => workerGroup[index].element_id === `${workerPrefix}${suffix}`);
      // The switch controls caption and all button rows also travel together.
      const group = keepFinalBody && i === finalBodyStart ? finalGroup
        : isWorkerGroup ? workerGroup : element === trailingElements[0] ? trailingElements : [element];
      const groupSize = group.reduce((sum, item) => sum + this.elementBytes(item) + 1, 0);
      const groupTaggedNodes = group.reduce((sum, item) => sum + this.countTaggedNodes(item, true), 0);
      const groupTables = countCardTables(group);

      // Only the group ending the reply needs room for an inline file panel. If it
      // cannot share the current page, move the complete group to a continuation.
      const fileTail = reserveFiles && i + group.length === elements.length;
      const wouldExceedElementLimit =
        currentChunkTaggedNodes + groupTaggedNodes > this.cardNodeLimit(fileTail, titled) - continuationIndicatorCount;
      const wouldExceedSizeLimit =
        currentChunkSize + groupSize + continuationIndicatorSize > this.cardByteLimit(fileTail, titled);
      const wouldExceedTableLimit = currentChunkTables + groupTables + headerTables > CARD_TABLE_LIMIT;

      if (currentChunk.length > 0 && (wouldExceedElementLimit || wouldExceedSizeLimit || wouldExceedTableLimit)) {
        // Start a new chunk
        chunks.push(currentChunk);
        currentChunk = [];
        currentChunkSize = 0;
        currentChunkTaggedNodes = 0;
        currentChunkTables = 0;
      }

      currentChunk.push(element);
      currentChunkSize += elementSize;
      currentChunkTaggedNodes += elementTaggedNodes;
      currentChunkTables += elementTables;
    }

    // Add the last chunk if not empty
    if (currentChunk.length > 0) {
      chunks.push(currentChunk);
    }

    console.log(`[FeishuHandler] Split ${elements.length} top-level elements into ${chunks.length} chunk(s)`);

    // Add continuation indicators between chunks
    if (chunks.length > 1) {
      for (let i = 0; i < chunks.length; i++) {
        const isFirst = i === 0;
        const isLast = i === chunks.length - 1;

        if (!isLast) {
          // Add "continued in next message" indicator at the end
          chunks[i].push(nextPage());
        }

        if (!isFirst) {
          // Repeat the normal card header before the continuation indicator so
          // every card in a long response identifies its thread and workspace.
          chunks[i].unshift(...continuationHeaderElements, previousPage());
        }
      }
    }

    if (!chunks.length) chunks.push([]);
    if (hasInitialHeader) chunks[0].unshift(...continuationHeaderElements);
    if (activityTail) chunks[chunks.length - 1].push(activityTail);
    if (chunks.some((chunk, index) => this.checkIfElementsNeedSplitting(chunk, reserveFiles && index === chunks.length - 1, titled))) {
      throw new Error('An indivisible card element exceeds the delivery budget.');
    }
    return chunks;
  }

  /**
   * Recursively count all nodes with 'tag' property in the element tree
   * According to Feishu docs, all nodes with 'tag' property count towards the 200 limit
   *
   * @param obj The object or array to count tags in
   * @param reserveWorkerErrors Reserve a future error row for each Worker context control
   * @returns Total count of nodes with 'tag' property
   */
  private countTaggedNodes(obj: any, reserveWorkerErrors = false): number {
    if (!obj || typeof obj !== 'object') {
      return 0;
    }

    let count = 0;

    // If this object has a 'tag' property, count it
    if (obj.tag) {
      count = 1;
    }

    // Worker decoration adds source attribution and may later add an error row. Reserve both per control.
    const controlElements = obj.columns?.[0]?.elements;
    if (reserveWorkerErrors && typeof obj.element_id === 'string' && obj.element_id.startsWith('wc_')
      && controlElements?.[0]?.behaviors?.[0]?.value?.action === 'worker_context_clear'
      ) count += Math.max(0, 2 - controlElements.filter((element: any) => element.tag === 'markdown').length);

    // Recursively count in all properties
    for (const key in obj) {
      if (obj.hasOwnProperty(key)) {
        const value = obj[key];
        if (Array.isArray(value)) {
          // Recursively count in array elements
          for (const item of value) {
            count += this.countTaggedNodes(item, reserveWorkerErrors);
          }
        } else if (typeof value === 'object' && value !== null) {
          // Recursively count in nested objects
          count += this.countTaggedNodes(value, reserveWorkerErrors);
        }
      }
    }

    return count;
  }

  /**
   * Check if elements array needs to be split based on Feishu limits
   * @param elements Array of elements to check
   * @returns true if splitting is needed
   */
  private checkIfElementsNeedSplitting(elements: any[], reserveFiles = false, titled = false): boolean {
    // Safety check: ensure elements is an array
    if (!Array.isArray(elements)) {
      console.error('[FeishuHandler] checkIfElementsNeedSplitting received non-array:', typeof elements);
      return false;
    }

    // Check element count limit - MUST count ALL nodes with 'tag' property recursively
    const totalTaggedNodes = elements.reduce((sum, element) => sum + this.countTaggedNodes(element, true), 0);

    const nodeLimit = this.cardNodeLimit(reserveFiles, titled);
    console.log(`[FeishuHandler] Element count check: top-level=${elements.length}, total tagged nodes=${totalTaggedNodes}, limit=${nodeLimit}`);

    if (totalTaggedNodes > nodeLimit) {
      console.log(`[FeishuHandler] Total tagged nodes (${totalTaggedNodes}) exceeds limit (${nodeLimit})`);
      return true;
    }
    if (countCardTables(elements) > CARD_TABLE_LIMIT) return true;

    // Check data size limit
    const jsonSize = this.cardByteLength(elements);
    const sizeLimit = this.cardByteLimit(reserveFiles, titled);

    console.log(`[FeishuHandler] Card preflight size: ${jsonSize} UTF-8 bytes, limit: ${sizeLimit} bytes`);

    // Use buffer for safety (2.9MB instead of 3MB)
    if (jsonSize > sizeLimit) {
      console.log(`[FeishuHandler] Data size (${jsonSize}) exceeds limit (${sizeLimit})`);
      return true;
    }

    return false;
  }

  /**
   * Create a continuation card message
   * Used when elements need to be split across multiple cards
   *
   * @param openId User's open_id to send the message to
   * @param elements Array of Feishu Card 2.0 elements
   * @returns The new message ID, or null on error
   */
  private async createContinuationCard(openId: string, elements: any[], onTextFallback?: () => void, allowFallback = true, header?: Record<string, unknown>, rootId?: string, diagnosticIndex?: number, current?: () => Promise<boolean>): Promise<string | null> {
    let attempted = false;
    try {
      const content = JSON.stringify({ schema: '2.0', ...(header ? { header } : {}), body: { elements: limitCardTables(elements) } });
      attempted = true;
      const result = await this.sendCardRequest(content, async body => {
        if (current && !await current()) throw new Error('Schedule delivery ownership changed.');
        const response = await this.client.im.message.create({
          params: { receive_id_type: 'open_id' },
          data: {
            receive_id: openId,
            msg_type: 'interactive',
            content: body,
          },
        });
        if (response.code === 0 && response.data?.message_id) this.inlineFiles?.remember(response.data.message_id, rootId ?? response.data.message_id, body);
        if (!response.code && response.data?.message_id) this.workerContexts?.remember(response.data.message_id,
          rootId ?? response.data.message_id, body);
        return response;
      }, onTextFallback, allowFallback, { operation: 'create', rootId, index: diagnosticIndex });

      if (rootId && this.hasCardReflow(rootId) && (result?.code !== 0 || typeof result.data?.message_id !== 'string')) return null;
      return result.data?.message_id || null;
    } catch (error: any) {
      if (rootId && diagnosticIndex !== undefined && isCardContentRejection(error)) throw new PageRejection(diagnosticIndex);
      // Actual request failures are already aggregated at the send boundary.
      if (!attempted) deliveryEvent('card_preparation_failed', safeCardError(error));
      return null;
    }
  }

  /** Retry a confirmed table-limit or Markdown parse rejection once with readable text. */
  private async sendCardRequest(content: string, send: (body: string) => Promise<any>, onTextFallback?: () => void, allowFallback = true, context: CardDiagnosticContext = { operation: 'update' }): Promise<any> {
    const checkedSend = async (body: string) => {
      const decorated = this.workerContexts?.decorate(body) ?? body;
      if (Buffer.byteLength(decorated) > this.cardByteLimit()) throw new Error('Card payload exceeds the UTF-8 delivery budget.');
      const result = await this.cardDiagnostics.deliver(context, decorated, () => send(decorated));
      if (result?.code) throw result;
      return result;
    };
    try {
      return await checkedSend(content);
    } catch (error) {
      const tableLimit = isCardTableLimitError(error);
      if (!allowFallback || (!tableLimit && !isCardMarkdownParseError(error))) throw error;
      console.warn(`[FeishuHandler] ${tableLimit ? 'Card table limit reached' : 'Card Markdown parse failed'}; retrying this card as text.`);
      onTextFallback?.();
      return checkedSend(JSON.stringify(plainTextCard(JSON.parse(content))));
    }
  }

  /**
   * Send a standalone (non-streaming) card for a background task notification.
   *
   * Unlike streaming cards, this is a one-shot interactive message: the event
   * payload is complete at send time and there may be no active streaming
   * session. Returns the Feishu message ID so the caller can register the
   * card in cardThreadMap for reply-to-continue-thread routing.
   */
  async sendTaskNotificationCard(openId: string, elements: any[], header?: Record<string, unknown>): Promise<string | null> {
    return this.createContinuationCard(openId, elements, undefined, true, header);
  }

  /** A single passive send: never fall back, execute examples, or register task routes. */
  async sendTipCard(openId: string, elements: any[], header: Record<string, unknown>, deliveryKey: string): Promise<string | null> {
    const result = await this.client.im.message.create({
      params: { receive_id_type: 'open_id' },
      data: { receive_id: openId, msg_type: 'interactive', uuid: deliveryKey,
        content: JSON.stringify({ schema: '2.0', header, body: { elements } }) },
    });
    return result?.code === 0 && result.data?.message_id ? result.data.message_id : null;
  }

  async updateTipCard(cardId: string, elements: any[], header: Record<string, unknown>): Promise<void> {
    await this.withMessageLock(cardId, async () => {
      const result = await this.client.im.message.patch({ path: { message_id: cardId },
        data: { content: JSON.stringify({ schema: '2.0', header, body: { elements } }) } });
      if (result?.code !== 0) throw new Error('Could not update tip card.');
    });
  }

  private hasCardReflow(rootId: string): boolean {
    const chain = this.messageChains.get(rootId);
    return !!chain && this.cardReflows.has(chain);
  }

  private async patchAssistantCard(cardId: string, rootId: string, content: string, current?: () => Promise<boolean>): Promise<any> {
    const send = async (body: string) => {
      if (current && !await current()) throw new Error('Schedule delivery ownership changed.');
      const result = await this.client.im.message.patch({ path: { message_id: cardId }, data: { content: body } });
      if (this.hasCardReflow(rootId) && typeof result?.code !== 'number') throw new Error('Unconfirmed assistant card update.');
      return result;
    };
    return this.inlineFiles ? this.inlineFiles.write(cardId, rootId, content, send) : send(content);
  }
  async patchInlineOutputCard(cardId: string, content: string): Promise<void> {
    const body = this.workerContexts?.decorate(content) ?? content;
    const result = await this.outputRequest(6000, client => client.im.message.patch({ path: { message_id: cardId }, data: { content: body } }));
    if (result?.code !== 0) throw new Error('Inline card update unconfirmed.');
  }

  private readonly outputLogger = safeSdkLogger();

  /** A per-operation deadline also aborts SDK token requests and the actual HTTP transport. */
  private async outputRequest<T>(timeout: number, run: (client: lark.Client) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout); timer.unref();
    const httpInstance = Object.create(lark.defaultHttpInstance);
    httpInstance.request = (options: any) => lark.defaultHttpInstance.request({ ...options, timeout,
      signal: controller.signal, maxRedirects: 0, maxContentLength: 64 * 1024, maxBodyLength: 20 * 1024 * 1024 + 64 * 1024 });
    for (const method of ['get', 'delete', 'head', 'options']) {
      httpInstance[method] = (url: string, options: any = {}) => httpInstance.request({ ...options, method, url });
    }
    for (const method of ['post', 'put', 'patch']) {
      httpInstance[method] = (url: string, data: any, options: any = {}) => httpInstance.request({ ...options, method, url, data });
    }
    try {
      const client = new lark.Client({ appId: this.appId, appSecret: this.appSecret, appType: lark.AppType.SelfBuild,
        domain: lark.Domain.Feishu, httpInstance, logger: this.outputLogger });
      return await run(client);
    } catch (cause) {
      const safe = safeCardError(cause);
      throw Object.assign(new Error('Output service request outcome unknown.'), { code: safe.category,
        response: { status: safe.httpStatus, data: { code: safe.apiCode,
          msg: safe.subCode === undefined ? undefined : `ErrCode: ${safe.subCode}`, error: { log_id: safe.traceId } } } });
    } finally { clearTimeout(timer); controller.abort(); }
  }

  /** Strict receipts: missing codes/IDs are unknown, never invented success. */
  async createOutputCard(openId: string, content: string, uuid: string): Promise<string> {
    const result = await this.cardDiagnostics.deliver({ operation: 'create' }, content, () => this.outputRequest(6000, client => client.im.message.create({
      params: { receive_id_type: 'open_id' }, data: { receive_id: openId, msg_type: 'interactive', uuid, content },
    })));
    return this.outputMessageReceipt(result);
  }

  async patchOutputCard(cardId: string, content: string): Promise<void> {
    await this.withMessageLock(cardId, async () => {
      const result = await this.cardDiagnostics.deliver({ operation: 'update', rootId: cardId }, content,
        () => this.outputRequest(6000, client => client.im.message.patch({ path: { message_id: cardId }, data: { content } })));
      if (result?.code !== 0) {
        if (typeof result?.code === 'number' && result.code !== 0) throw new OutputApiRejection();
        throw new Error('Output card update outcome unknown.');
      }
    });
  }

  async uploadOutputFile(filename: string, name: string): Promise<string> {
    const stream = fs.createReadStream(filename);
    stream.on('error', () => {});
    try {
      const result = await this.outputRequest(110_000, client => client.im.file.create({ data: { file_type: 'stream', file_name: name, file: stream } }));
      // This SDK returns the upload data directly, unlike message.create.
      if (typeof result?.file_key === 'string' && result.file_key) return result.file_key;
      throw new Error('File upload outcome unknown.');
    } finally { stream.destroy(); if (!stream.closed) await new Promise<void>(resolve => stream.once('close', resolve)); }
  }

  async sendOutputFile(openId: string, content: string, uuid: string): Promise<string> {
    const result = await this.outputRequest(10_000, client => client.im.message.create({ params: { receive_id_type: 'open_id' },
      data: { receive_id: openId, msg_type: 'file', uuid, content } }));
    return this.outputMessageReceipt(result);
  }

  private outputMessageReceipt(result: any): string {
    if (result?.code === 0 && typeof result.data?.message_id === 'string' && result.data.message_id && result.data.message_id.length <= 512) return result.data.message_id;
    if (typeof result?.code === 'number' && result.code !== 0) throw new OutputApiRejection();
    throw new Error('Output message outcome unknown.');
  }

  private recordUserActivity(openId: string): void {
    // Activity persistence must never delay task admission or expose private identifiers in logs.
    try {
      void this.onUserActivity?.(openId).catch(() => console.error('[Tips] Could not record user activity.'));
    } catch {
      console.error('[Tips] Could not record user activity.');
    }
  }

  async updateScheduleCard(cardId: string, elements: any[], current: () => Promise<boolean>): Promise<void> {
    await this.withMessageLock(cardId, async () => {
      const content = scheduleCardContent(elements);
      if (!await current()) return;
      const result = await this.client.im.message.patch({ path: { message_id: cardId }, data: { content } });
      if (result.code) throw new Error('Schedule card update failed.');
    });
  }

  async updateApprovalCard(cardId: string, elements: any[], header?: Record<string, unknown>): Promise<void> {
    await this.withMessageLock(cardId, async () => {
      const result = await this.client.im.message.patch({ path: { message_id: cardId },
        data: { content: JSON.stringify({ schema: '2.0', ...(header ? { header } : {}), body: { elements } }) } });
      if (result?.code !== 0) throw new Error('Card update was not confirmed. Retry the control.');
    });
  }

  /**
   * Upload a generated image for use in a Feishu card.
   */
  async uploadImage(data: string, mimeType: string): Promise<string | null> {
    try {
      const image = Buffer.from(data, 'base64');
      if (image.length === 0 || image.length > 2 * 1024 * 1024) {
        console.error('[FeishuHandler] Generated image exceeds the 2 MiB upload limit');
        return null;
      }
      const supportedTypes = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/tiff', 'image/bmp', 'image/x-icon']);
      if (!supportedTypes.has(mimeType.toLowerCase())) {
        console.error(`[FeishuHandler] Unsupported generated image type: ${mimeType}`);
        return null;
      }
      const result = await this.client.im.image.create({
        data: { image_type: 'message', image },
      });
      return result?.image_key || null;
    } catch (error: any) {
      console.error('[FeishuHandler] Failed to upload generated image:', error?.message || error);
      return null;
    }
  }

  /**
   * Update streaming message content
   * Automatically creates new messages if content exceeds Feishu's size limit
   *
   * This method uses an incremental approach to prevent content duplication:
   * - Unchanged cards are not patched again
   * - Changed cards are updated even when chunk boundaries or headers change
   * - New messages are only created when the last message exceeds the limit
   *
   * @param messageId The Feishu message ID
   * @param elements Array of Feishu Card 2.0 elements
   * @param openId User's open_id for creating continuation messages
   * @param threadName Thread name shown in continuation card headers
   */
  async updateStreamingMessage(messageId: string, elements: any[], openId?: string, threadName?: string, cwd?: string, activity?: ActivityProgressInfo, current?: () => Promise<boolean>): Promise<boolean> {
    return this.withMessageLock(messageId, async () => {
      const shell = this.activityShells.get(messageId) ?? {};
      // A delayed patch must not reopen a completed card, even without activity events.
      if (shell.finishedAt !== undefined) return false;
      shell.updatedAt = Date.now();
      shell.threadName = threadName || shell.threadName;
      if (isScheduledResult(elements)) shell.scheduled = true;
      shell.activity = parseActivityProgress(activity) ?? shell.activity;
      this.activityShells.set(messageId, shell);
      const headerElements = this.createResponseHeaderElements(shell.threadName || 'Resolving thread...', cwd, this.cardSource(messageId));
      const pages = await this.deliverStreamingMessage(messageId, [...headerElements, ...prepareScheduledResult(elements)], openId, headerElements, undefined, current);
      return pages !== false;
    });
  }

  private releaseExecutionCard(rootId: string): void {
    // Keep only a small guard against late output after the final write.
    this.activityShells.set(rootId, { finishedAt: Date.now() });
    this.messageChains.delete(rootId);
    this.cardContentHashes.delete(rootId);
    this.plainTextCards.delete(rootId);
    this.toolPageRemainders.delete(rootId);
  }

  /** Update only the confirmed live tail, serialized with page migration and final delivery. */
  async updateExecutionStatus(rootId: string, status: 'waiting' | 'running' | 'disconnected' | 'interrupted',
    current: () => Promise<boolean>): Promise<void> {
    await this.withMessageLock(rootId, async () => {
      const shell = this.activityShells.get(rootId);
      const retiring = status === 'disconnected' || status === 'interrupted';
      if (!shell || (shell.finishedAt !== undefined && !retiring)) return;
      try {
        if (!await current()) return;
        if (!retiring && !!shell.waiting === (status === 'waiting')) return;
        shell.waiting = status === 'waiting';
        shell.updatedAt = Date.now();
        const tail = shell.tail;
        if (!tail) return;
        const index = tail.index;
        const cardId = index === 0 ? rootId : this.messageChains.get(rootId)?.[index];
        if (!cardId) return;
        const elements = status === 'running' && tail.activity
          ? [...tail.elements, createActivityElement(tail.activity)] : tail.elements;
        const fallback = this.plainTextCards.get(rootId);
        const plain = fallback?.has(index);
        const content = JSON.stringify({ schema: '2.0', header: executionHeader(shell.threadName, status, undefined, shell.scheduled),
          body: { elements: plain ? plainTextCard(elements) : elements } });
        const hashes = this.cardContentHashes.get(rootId);
        if (hashes) hashes[index] = '';
        await this.sendCardRequest(content, async body => {
          const result = await this.patchAssistantCard(cardId, rootId, body, current);
          if (!result?.code) this.workerContexts?.remember(cardId, rootId, body);
          return result;
        }, () => fallback?.add(index), !plain, { operation: 'update', rootId, cardId, index });
        if (hashes && !retiring && !fallback?.has(index)) hashes[index] = createHash('sha256').update(content).digest('hex');
      } catch (error) {
        deliveryEvent('execution_status_update_failed', safeCardError(error));
      } finally {
        if (retiring) this.releaseExecutionCard(rootId);
      }
    });
  }

  /** Return the exact pages used for delivery. Binding a control must never run the paginator again. */
  private async deliverStreamingMessage(messageId: string, elements: any[], openId: string | undefined,
    header: any[], final?: {
      title?: ExecutionHeader; trailingElements: any[]; keepCompletionWithBody: boolean; reserveFiles: boolean; current?: () => Promise<boolean>;
    }, streamCurrent?: () => Promise<boolean>): Promise<any[][] | false> {
    try {
      const chain = this.messageChains.get(messageId) ?? [messageId];
      this.messageChains.set(messageId, chain);
      const shell = this.activityShells.get(messageId);
      // Keep the same pagination while approval is pending. Hide the live activity only at delivery.
      const activity = !final && shell?.activity ? createActivityElement(shell.activity) : undefined;
      const title = final ? final.title : executionHeader(shell?.threadName, shell?.waiting ? 'waiting' : 'running', undefined, shell?.scheduled);
      const normal = this.splitElementsIntoChunks(elements, header, final?.trailingElements,
        activity, final?.keepCompletionWithBody, final?.reserveFiles, !!title);
      const tail = final?.trailingElements ?? (activity ? [activity] : []);
      let state = this.cardReflows.get(chain);
      const layout = (choices: CardReflowState) => new CardReflow(choices, (page, last) =>
        !this.checkIfElementsNeedSplitting(page, last && !!final?.reserveFiles, !!title));
      let reflow = state ? layout(state) : undefined;
      let chunks = reflow ? reflow.render(normal, header, tail) : normal;
      for (let attempt = 0; ; attempt++) {
        const isolated = state?.isolated;
        if (isolated) {
          if (!final || !openId) return false;
          const answer = reflow!.remainingAnswer(isolated.rejected);
          if (!answer.length) return false;
          const note = { tag: 'markdown', text_size: 'notation', content: 'Some earlier details could not be displayed.' };
          const pages = this.splitElementsIntoChunks([...header, note, ...answer, ...tail],
            header, tail, undefined, final.keepCompletionWithBody, final.reserveFiles, !!title);
          // Keep previously confirmed IDs in the reply route, without re-sending their content.
          chunks = [...Array.from({ length: isolated.start }, () => []), ...pages];
        }
        try {
          const delivered = await this.writeAssistantPages(messageId, chain, chunks, openId, !!final,
            title, isolated?.start ?? 0, final?.current ?? streamCurrent);
          return delivered ? chunks : false;
        } catch (error) {
          // No replay on ambiguous outcomes, one-shot menus, or failure of the isolated answer.
          if (!(error instanceof PageRejection) || !header.length || !openId || isolated) return false;
          if (!state) {
            state = new CardReflowState();
            this.cardReflows.set(chain, state);
            reflow = layout(state);
            reflow.render(normal, header, tail);
          }
          const step = !error.cleanup && attempt < 8 && reflow!.advance(error.index);
          if (step) {
            const updated = reflow!.render(normal, header, tail);
            if (updated.length > chunks.length) {
              // The Markdown parser fallback belongs to the page that moved, not its previous slot.
              const previous = this.plainTextCards.get(messageId);
              if (previous?.size) this.plainTextCards.set(messageId,
                new Set([...previous].map(i => i > error.index ? i + 1 : i)));
            }
            chunks = updated;
          } else {
            if (!final || !reflow!.remainingAnswer(error.index).length) return false;
            state.isolated = { start: chain.length, rejected: error.index };
          }
          deliveryEvent('card_content_recovery', { card: taskCorrelation(messageId), index: error.index,
            action: step || 'isolate', count: attempt + 1 });
        }
      }
    } catch {
      // SDK errors can contain the entire card. Only the send boundary logs them.
      return false;
    }
  }

  /** Advance hashes and card indices only after a confirmed write. Recheck moved tool owners on every reflow. */
  private async writeAssistantPages(messageId: string, chain: string[], chunks: any[][], openId: string | undefined,
    final: boolean, title: ExecutionHeader | undefined, start: number, current?: () => Promise<boolean>): Promise<boolean> {
    const diagnosticOperation = final ? 'finalize' : 'update';
    const shell = this.activityShells.get(messageId);
    const tailIndex = chunks.length - 1;
    const archivedHeader = (index: number) => executionHeader(shell?.threadName, 'running', index + 1, shell?.scheduled);
    const pageHeader = (index: number) => title && index !== tailIndex ? archivedHeader(index) : title;
    let hashes = this.cardContentHashes.get(messageId);
    if (!hashes) {
      hashes = [];
      this.cardContentHashes.set(messageId, hashes);
    }
    let fallbackCards = this.plainTextCards.get(messageId);
    if (!fallbackCards) {
      fallbackCards = new Set();
      this.plainTextCards.set(messageId, fallbackCards);
    }
    const remainders = this.toolPageRemainders.get(messageId) ?? new Map<number, ToolPageRemainder>();
    const isTool = (element: any) => (element.tag === 'collapsible_panel' || element.tag === 'markdown')
      && typeof element.element_id === 'string' && element.element_id.startsWith(TOOL_CALL_ELEMENT_PREFIX);
    const nextToolIds = chunks.map(chunk => new Set<string>(chunk.filter(isTool).map(element => element.element_id)));
    const clearDeliveredPage = async (index: number, elements: any[]) => {
      const cardId = chain[index];
      const fallback = fallbackCards.has(index);
      const header = archivedHeader(index);
      const content = JSON.stringify({ schema: '2.0', header, body: { elements: fallback ? plainTextCard(elements) : elements } });
      await this.sendCardRequest(content, async body => {
        const result = await this.patchAssistantCard(cardId, messageId, body, current);
        if (!result?.code) this.workerContexts?.remember(cardId, messageId, body);
        return result;
      }, () => fallbackCards.add(index), !fallback, { operation: 'tail-clear', cardId, rootId: messageId, index })
        .catch(error => { throw isCardContentRejection(error) ? new PageRejection(index, true) : error; });
      hashes[index] = '';
    };
    // Remove previous owners before publishing moved tools, including still-active
    // source pages. Failed cleanup keeps its receipt and cannot acknowledge the update.
    for (const [index, remainder] of remainders) {
      if (index < start) continue;
      if ([...remainder.ids].every(id => nextToolIds[index]?.has(id))) continue;
      await clearDeliveredPage(index, remainder.elements);
      remainders.delete(index);
      if (shell?.tail?.index === index) shell.tail = undefined;
    }
    // In-order writes below retire the old tail before a new page is created.
    // Shrink and isolated answers can skip that page, so retire it explicitly.
    if (shell?.tail && (shell.tail.index > tailIndex || shell.tail.index < start)) {
      const previous = shell.tail;
      try {
        await clearDeliveredPage(previous.index, previous.elements);
      } catch (error) {
        // An isolated answer exists because Feishu rejected an earlier page.
        // A confirmed rejection there must not block the independent final answer.
        if (previous.index >= start || !(error instanceof PageRejection)) throw error;
      }
      shell.tail = undefined;
    }
    const rememberPage = (index: number) => {
      if (nextToolIds[index].size) {
        remainders.set(index, { ids: nextToolIds[index], elements: [
          ...chunks[index].filter(element => !isTool(element) && element.element_id !== ACTIVITY_ELEMENT_ID),
          { tag: 'markdown', text_size: 'notation', content: 'Tool details moved to another card.' },
        ] });
        this.toolPageRemainders.set(messageId, remainders);
      } else remainders.delete(index);
      if (shell?.tail?.index === index) shell.tail = undefined;
      if (shell && !final && index === tailIndex) shell.tail = { index, activity: shell.activity,
        elements: chunks[index].filter(element => element.element_id !== ACTIVITY_ELEMENT_ID) };
    };
    if (!final && shell?.waiting) {
      chunks[tailIndex] = chunks[tailIndex].filter(element => element.element_id !== ACTIVITY_ELEMENT_ID);
    }
    const payloadFor = (index: number) => JSON.stringify({ schema: '2.0', header: pageHeader(index),
      body: { elements: fallbackCards.has(index) ? plainTextCard(chunks[index]) : chunks[index] } });
    const payloads = chunks.map((_, index) => payloadFor(index));
    const nextHashes = payloads.map(payload => createHash('sha256').update(payload).digest('hex'));
    const usePlainText = (index: number) => {
      fallbackCards.add(index);
      payloads[index] = payloadFor(index);
      nextHashes[index] = createHash('sha256').update(payloads[index]).digest('hex');
    };
    const patchCard = async (index: number): Promise<void> => {
      if (hashes[index] === nextHashes[index]) {
        this.cardDiagnostics.skip({ operation: diagnosticOperation, cardId: chain[index], rootId: messageId, index });
        return;
      }
      await this.sendCardRequest(payloads[index], async content => {
        const result = await this.patchAssistantCard(chain[index], messageId, content, current);
        if (!result?.code) this.workerContexts?.remember(chain[index], messageId, content);
        return result;
      }, () => usePlainText(index), !fallbackCards.has(index), { operation: diagnosticOperation, cardId: chain[index], rootId: messageId, index })
        .catch(error => { throw isCardContentRejection(error) ? new PageRejection(index) : error; });
      // Failed requests must remain eligible for retry.
      hashes[index] = nextHashes[index];
      rememberPage(index);
    };

    for (let index = start; index < chunks.length; index++) {
      if (index < chain.length) {
        await patchCard(index);
      } else {
        if (!openId) break; // Legacy callers may patch only the root without a recipient.
        const id = await this.createContinuationCard(openId,
          fallbackCards.has(index) ? plainTextCard(chunks[index]) : chunks[index],
          () => usePlainText(index), !fallbackCards.has(index), pageHeader(index), messageId, index, current);
        if (!id) return false;
        const source = this.cardSource(messageId);
        if (source) this.setCardSource(id, source.openId, source.deviceId, messageId);
        chain.push(id);
        hashes[index] = nextHashes[index];
        rememberPage(index);
      }
    }
    return true;
  }

  /**
   * Finalize streaming message
   * Automatically creates new messages if content exceeds Feishu's size limit
   *
   * @param messageId The Feishu message ID
   * @param elements Array of Feishu Card 2.0 elements
   * @param sessionAbbr Optional session abbreviation
   * @param openId User's open_id for creating continuation messages
   * @param replyThreadId Thread that produced the reply, independent of the selected thread
   */
  async finalizeStreamingMessage(messageId: string, elements: any[], sessionAbbr?: string, openId?: string, cwd?: string, threadName?: string, threads?: ThreadSummary[], replyThreadId?: string, queueConfirmation?: QueueConfirmationInfo, executionMetadata?: ExecutionMetadata, success = true, options?: CardDeliveryOptions): Promise<boolean> {
    return this.withMessageLock(messageId, () => this._finalizeStreamingMessage(messageId, elements, sessionAbbr, openId, cwd, threadName, threads, replyThreadId, queueConfirmation, executionMetadata, success, options));
  }

  private async _finalizeStreamingMessage(messageId: string, elements: any[], sessionAbbr?: string, openId?: string, cwd?: string, threadName?: string, threads?: ThreadSummary[], replyThreadId?: string, queueConfirmation?: QueueConfirmationInfo, executionMetadata?: ExecutionMetadata, success = true, options?: CardDeliveryOptions): Promise<boolean> {
    try {
      const shell = this.activityShells.get(messageId) ?? {};
      shell.finishedAt = Date.now();
      shell.threadName = threadName || queueConfirmation?.threadName || shell.threadName;
      if (isScheduledResult(elements)) shell.scheduled = true;
      this.activityShells.set(messageId, shell);
      const bare = options?.bare === true;
      const status: ExecutionStatus | undefined = bare ? (success ? undefined : 'notSent')
        : queueConfirmation ? 'waiting' : options?.skippedBeforeAdmission ? 'skipped'
        : options?.interrupted ? 'interrupted' : success ? 'completed'
        : options?.requestCancelled ? 'stopped' : 'failed';
      // File offers can race with delivery. Only a completed, non-bare reply can
      // host the panel, including offers received after the final card is sent.
      const reserveFiles = !bare && !!this.inlineFiles;
      // Build completion note
      let noteContent = queueConfirmation ? '⏳ Awaiting queue confirmation'
        : status === 'skipped' ? '⏭️ Skipped without execution' : status === 'interrupted' ? 'Connection interrupted'
        : status === 'stopped' ? 'Request stopped' : success ? '✅ Completed' : '❌ Failed';
      if (sessionAbbr) {
        noteContent += ` · Session: ${sessionAbbr}`;
      }

      // Menus own the whole body. An unsent notice also omits the footer and controls
      // but explicitly replaces the processing header, without repeating the input.
      const headerElements = bare ? [] : this.createResponseHeaderElements(shell.threadName || 'Resolving thread...', cwd, this.cardSource(messageId));
      const finalElements: any[] = [...headerElements];
      const footerElements: any[] = bare ? [] : [{ tag: 'markdown', ...(reserveFiles ? { element_id: ASSISTANT_FOOTER_ID } : {}), content: noteContent }];
      const metadataElement = !bare && !queueConfirmation ? createExecutionMetadataElement(executionMetadata) : null;
      if (metadataElement) footerElements.push(metadataElement);
      finalElements.push(...prepareScheduledResult(elements), ...footerElements);

      const queueElements = queueConfirmation ? this.createQueueConfirmationElements(queueConfirmation) : [];
      finalElements.push(...queueElements);

      // Append thread switch buttons when at least one thread exists
      let threadSwitchElements: any[] = [];
      // The reply's owner and the destination of new messages are independent.
      const source = this.cardSource(messageId);
      let sourceSelected = !source;
      let activeThreadId: string | undefined;
      try {
        const activeDevice = openId ? await this.bindingManager.getActiveDevice(openId) : null;
        const selected = openId && activeDevice ? await this.onResolveActiveThread?.(openId, activeDevice.deviceId) : undefined;
        sourceSelected = !source || activeDevice?.deviceId === source.deviceId;
        if (sourceSelected) activeThreadId = selected?.threadId;
      } catch { /* Invalid preferences are handled at command admission, not by failing a response card. */ }
      if (sourceSelected) activeThreadId ??= threads?.find(thread => thread.name === 'default')?.id;
      const replyThread = threads?.find(thread => thread.id === replyThreadId);
      const replyThreadName = threadName ?? replyThread?.name;
      const replyWorkspace = cwd ? path.posix.basename(cwd.replace(/\\/g, '/')) || cwd : replyThread?.workspaceName;
      const replyLabel = replyThreadName
        ? [source ? this.sourceLabel(source.openId, source.deviceId) : undefined, replyThreadName, replyWorkspace].filter((value): value is string => typeof value === 'string' && !!value).map(value => escapeCardSource(value)).join(' · ')
        : undefined;
      let adaptive: { token: string; elements: any[] } | undefined;
      if (!bare && threads?.length) {
        const sourceElements = () => {
          let selectedId = activeThreadId;
          if (source) {
            const binding = this.store.getUserBinding(source.openId);
            const selected = this.bindingManager.getThreadSelection(source.openId, source.deviceId);
            selectedId = binding?.activeDeviceId === source.deviceId
              ? selected.status === 'valid' ? selected.threadId : selected.status === 'none' ? threads.find(t => t.name === 'default')?.id : undefined
              : undefined;
          }
          return this.createThreadSwitchElements(threads, selectedId, replyLabel, [], !source || !this.threadManager, replyThreadId);
        };
        if (source && this.threadManager) {
          const minimum = cardNodes(sourceElements()) + 18;
          const budget = this.cardNodeLimit(reserveFiles, true);
          adaptive = this.threadManager.responseControls(source.openId, source.deviceId, sourceElements,
            Math.max(minimum, Math.min(100, budget - cardNodes(finalElements))),
            Math.max(Buffer.byteLength(JSON.stringify(sourceElements())) + 2000,
              Math.min(48000, 2_800_000 - Buffer.byteLength(JSON.stringify(finalElements)))));
        }
        threadSwitchElements = adaptive?.elements ?? [...sourceElements(),
          ...(source && this.threadManager ? buttonRows([managerOpener()]) : [])];
        finalElements.push(...threadSwitchElements);
      }
      if (!bare && !threadSwitchElements.length && this.threadManager) {
        threadSwitchElements = [{ tag: 'hr', element_id: THREAD_CONTROLS_ID }, managerOpener()];
        finalElements.push(...threadSwitchElements);
      }

      // Reuse streaming update logic: only create cards, never delete.
      // Repack changed previews and clear obsolete tool copies without retracting messages.
      const title = status ? executionHeader(shell.threadName, status, undefined, shell.scheduled) : options?.menuHeader;
      const chunks = await this.deliverStreamingMessage(messageId, finalElements, openId, headerElements, {
        title, trailingElements: [...footerElements, ...queueElements, ...threadSwitchElements],
        keepCompletionWithBody: !bare && !queueConfirmation, reserveFiles, current: options?.current,
      });
      if (!chunks || (options?.current && !await options.current())) {
        return false;
      }

      // Bind interactive controllers (settings cards) to the actual delivered
      // card IDs before any callback can arrive.
      const chain = this.messageChains.get(messageId);
      const lastChunkIndex = chunks.length - 1;
      const lastCardId = chain?.[lastChunkIndex];
      const order = lastCardId ? this.cardSources.get(lastCardId)?.order ?? 0 : 0;
      if (adaptive && lastCardId) this.threadManager!.noteResponseDelivery(adaptive.token, order);
      if (options?.onDelivered && chain?.length) {
        if (queueElements.length) {
          const page = chunks.findIndex(chunk => chunk.includes(queueElements.at(-1)));
          const source = this.cardSources.get(chain[page]);
          if (source && queueConfirmation) {
            source.queue = {
              id: queueConfirmation.id,
              backend: queueLabel(queueConfirmation.backend),
              threadName: queueLabel(queueConfirmation.threadName, queueConfirmation.threadId),
            };
          }
          await options.onDelivered([...chain], chain[page]);
        } else await options.onDelivered([...chain]);
      }

      if (options?.current && !await options.current()) return false;
      if (!bare && this.inlineFiles && lastCardId) {
        try { await this.inlineFiles.bind(messageId, lastCardId); } catch { /* Hold file controls if the complete durable parent binding is unavailable. */ }
      }

      // Store thread switch card state for later refresh (before cleanup)
      if (!bare && threads?.length && lastCardId) {
        const baseElements = chunks[lastChunkIndex].filter((element) => !threadSwitchElements.includes(element));
        this.threadSwitchCardState.set(lastCardId, {
          header: title,
          baseElements: this.plainTextCards.get(messageId)?.has(lastChunkIndex) ? plainTextCard(baseElements) : baseElements,
          threads,
          activeThreadId, sourceDeviceId: source?.deviceId,
          replyLabel, replyThreadId, hasDeviceControls: this.hasDeviceControls(threadSwitchElements),
          createdAt: Date.now(),
        });
        if (adaptive) await this.threadManager!.bindResponse(adaptive.token, lastCardId, (controls, current) =>
          this.patchAdaptiveControls(lastCardId, messageId, controls, reserveFiles, current), {
            nodes: this.cardNodeLimit(reserveFiles, true) - this.countTaggedNodes(baseElements, true),
            bytes: this.cardByteLimit(reserveFiles, true) - this.cardByteLength(baseElements) - 1,
          }, order);
      }

      this.releaseExecutionCard(messageId);

      return true;
    } catch (error: any) {
      deliveryEvent('card_finalize_failed', safeCardError(error));
      return false;
    }
  }

  /**
   * Create Feishu Card 2.0 elements for thread switching buttons.
   * Button rows remain directly visible and retain their switching callbacks.
   */
  private createThreadSwitchElements(threads: ThreadSummary[], activeThreadId?: string, replyLabel?: string,
    remote: any[] = [], opener = true, replyThreadId?: string): any[] {
    const visible = threadsForQuickSwitch(threads);
    const buttons = visible.map(thread => ({
      tag: 'button', text: { tag: 'plain_text', content: threadButtonLabel(thread, thread.id === activeThreadId) },
      type: thread.id === activeThreadId ? 'primary' : 'default', disabled: false,
      behaviors: [{ type: 'callback', value: { action: 'switch_thread', threadId: thread.id, threadName: thread.name } }],
    }));
    const next = newThreadPresentation(threads.length);
    const target = replyThreadId && replyThreadId !== activeThreadId ? visible.find(thread => thread.id === activeThreadId) : undefined;
    const destination = target ? `\n**New messages at last update:** ${escapeCardSource(target.name)}` : '';
    return [
      { tag: 'hr', ...(this.inlineFiles || this.threadManager ? { element_id: THREAD_CONTROLS_ID } : {}) },
      ...(replyLabel ? [{ tag: 'markdown', content: `📍 **Reply from:** ${replyLabel}${destination}` }] : []),
      ...buttonRows([...buttons, { tag: 'button', text: { tag: 'plain_text', content: next.label },
        type: 'default', disabled: next.disabled, behaviors: [{ type: 'callback', value: { action: 'new_thread' } }] }]),
      ...(threads.length > buttons.length ? [{ tag: 'markdown',
        content: `Showing ${buttons.length} of ${threads.length} threads. Use /thread to view and select other threads.` }] : []),
      ...packButtonRuns([...remote, ...(this.threadManager && opener ? [managerOpener()] : [])]),
    ];
  }

  private createResponseHeaderElements(threadName?: string, cwd?: string, source?: { openId: string; deviceId: string }): any[] {
    const headerParts: string[] = [];
    if (source) headerParts.push(`Device: ${escapeCardSource(this.sourceLabel(source.openId, source.deviceId))}`);
    // Keep the full name available if the title is abbreviated. Legacy cards without
    // a device source still need a stable metadata row for continuation layout.
    if (threadName && (!source || Array.from(threadName).length > 40)) {
      headerParts.push(`🧵 **${escapeCardSource(threadName)}**`);
    }
    if (cwd) {
      const home = process.env.HOME;
      const formattedCwd = home && (cwd === home || cwd.startsWith(`${home}/`))
        ? `~${cwd.slice(home.length)}` : cwd;
      headerParts.push(!/[`<>\r\n]/.test(formattedCwd) ? `📂 \`${formattedCwd}\`` : `📂 ${escapeCardSource(formattedCwd)}`);
    }
    return headerParts.length > 0
      ? [{ tag: 'markdown', ...(source && { text_size: 'notation' }), content: headerParts.join('  ·  ') }, { tag: 'hr' }]
      : [];
  }

  private createQueueConfirmationElements(info: QueueConfirmationInfo): any[] {
    const button = (action: QueueAction, content: string) => ({
      tag: 'column', width: 'auto',
      elements: [{
        tag: 'button', text: { tag: 'plain_text', content }, type: action === 'confirm' ? 'primary' : 'default',
        behaviors: [{ type: 'callback', value: { action: `queue_${action}`, queueId: info.id, threadId: info.threadId } }],
      }],
    });
    const preview = escapeCardText(info.preview).trim() || 'Message preview unavailable';
    const context = `<text_tag color='orange'>Awaiting confirmation</text_tag> · ${escapeCardText(info.threadName)} · ${escapeCardText(info.backend)}\n`
      + `Queued: ${Number.isSafeInteger(info.pendingCount) && info.pendingCount >= 0 ? info.pendingCount : 'Unknown'} · Directory: \`${escapeCardText(info.cwd)}\`\n`
      + `Expires ${formatUtcDateTime(info.expiresAt)}`;
    return [
      { tag: 'hr' },
      { tag: 'markdown', content: `**${preview}**` },
      { tag: 'markdown', text_size: 'notation', content: context },
      {
        tag: 'column_set',
        flex_mode: 'stretch',
        columns: [
          button('confirm', 'Add to queue'),
          ...(canSteerQueue(info) ? [button('steer', 'Add to current turn')] : []),
          button('cancel', 'Cancel'),
        ],
      },
    ];
  }

  private hasDeviceControls(elements: any[]): boolean {
    return elements.some(element => element.behaviors?.[0]?.value?.action === 'thread_manager'
      || this.hasDeviceControls(element.columns ?? element.elements ?? []));
  }

  private async patchAdaptiveControls(cardId: string, rootId: string, controls: any[], reserveFiles: boolean,
    current?: () => boolean): Promise<void> {
    await this.withMessageLock(rootId, async () => {
      if (current && !current()) throw new Error('Reply controls are no longer current.');
      const state = this.threadSwitchCardState.get(cardId);
      if (!state) throw new Error('This reply view expired. Reopen /thread.');
      const elements = [...state.baseElements, ...controls];
      if (this.countTaggedNodes(elements, true) > this.cardNodeLimit(reserveFiles, true)
        || this.cardByteLength(elements) > this.cardByteLimit(reserveFiles, true)) throw new Error('Open /thread for more device controls.');
      const content = JSON.stringify({ schema: '2.0', header: state.header, body: { elements: limitCardTables(elements) } });
      await this.sendCardRequest(content, async body => {
        const result = await this.patchAssistantCard(cardId, rootId, body, current && (async () => current()));
        if (result?.code !== 0) throw new Error('Reply controls update was not confirmed. Reopen /thread.');
        state.hasDeviceControls = this.hasDeviceControls(controls);
        this.workerContexts?.remember(cardId, rootId, body);
        return result;
      }, undefined, true, { operation: 'controls', cardId, rootId });
    });
  }

  async refreshThreadSwitchButtons(cardMessageId: string, deviceId: string, newActiveThreadId?: string): Promise<boolean> {
    if (this.threadManager?.hasResponse(cardMessageId)) {
      return this.threadManager.refreshResponse(cardMessageId);
    }
    if (newActiveThreadId === undefined) { newActiveThreadId = deviceId; deviceId = this.store.getCardThread?.(cardMessageId)?.deviceId ?? ''; }
    const rootId = this.workerContexts?.rootFor(cardMessageId) ?? this.inlineFiles?.rootFor(cardMessageId) ?? cardMessageId;
    return this.withMessageLock(rootId, async () => {
      const state = this.threadSwitchCardState.get(cardMessageId);
      // Without the adaptive controller a local-only patch would erase visible remote buttons.
      if (!state || state.hasDeviceControls) return false;
      const updatedElements = [
        ...state.baseElements,
        ...this.createThreadSwitchElements(state.threads, !state.sourceDeviceId || state.sourceDeviceId === deviceId ? newActiveThreadId : undefined,
          state.replyLabel, [], true, state.replyThreadId),
      ];
      const response = await this.sendCardRequest(JSON.stringify({ schema: '2.0', header: state.header, body: { elements: updatedElements } }), async content => {
        const result = await this.patchAssistantCard(cardMessageId, rootId, content);
        if (result?.code === 0) this.workerContexts?.remember(cardMessageId, rootId, content);
        return result;
      }, undefined, true, { operation: 'controls', cardId: cardMessageId, rootId });
      if (response?.code !== 0) return false;
      this.threadSwitchCardState.set(cardMessageId, { ...state, activeThreadId: newActiveThreadId });
      return true;
    });
  }

  async refreshWorkerContextCard(cardId: string, rootId: string): Promise<void> {
    await this.withMessageLock(rootId, async () => {
      const content = this.workerContexts?.contentFor(cardId);
      if (!content) return;
      await this.sendCardRequest(content, async body => {
        const result = await this.patchAssistantCard(cardId, rootId, body);
        if (!result?.code) this.workerContexts?.remember(cardId, rootId, body);
        return result;
      }, undefined, true, { operation: 'controls', cardId, rootId });
      // A concurrent reset can change controls without changing the streaming source elements.
      this.cardContentHashes.delete(rootId);
    });
  }

  /**
   * Handle Feishu card interactive action (button click).
   * Called by card.action.trigger event from Feishu long connection.
   */
  async handleCardAction(data: any): Promise<{ toast?: any } | void> {
    const openId = data?.operator?.open_id;
    const actionValue = data?.action?.value;
    if (!openId || !actionValue) return;

    let parsed: { action: string; threadId?: string; threadName?: string; queueId?: string; requestId?: string; decision?: string; id?: string; offset?: number; rev?: number; op?: string; value?: string };
    try {
      parsed = typeof actionValue === 'string' ? JSON.parse(actionValue) : actionValue;
    } catch {
      return;
    }

    if (!parsed || typeof parsed !== 'object') return;
    this.recordUserActivity(openId);
    const switchEvent = () => typeof data.event_id === 'string' && data.event_id.length > 0 && data.event_id.length <= 200
      ? createHash('sha256').update(JSON.stringify([openId, data.event_id])).digest('hex') : undefined;
    if (parsed.action === 'device_picker') {
      return this.devicePicker.callback(openId, data.context?.open_message_id, parsed);
    }
    if (this.threadManager && ['thread_manager_open', 'thread_manager', 'thread_remote'].includes(parsed.action)) {
      const payload = parsed as any;
      const current = this.threadManager.callbackCurrent(openId, data.context?.open_message_id, payload);
      const operation = parsed.action === 'thread_manager_open' ? this.threadManager.open(openId).then(() => 'Device manager opened.')
        : parsed.action === 'thread_remote' ? this.threadManager.shortcut(openId, payload.token, data.context?.open_message_id)
        : this.threadManager.action(openId, data.context?.open_message_id, payload, data.action.form_value, switchEvent());
      try { return { toast: { type: 'info', content: await this.threadManager.acknowledge(openId, operation, current) } }; }
      catch (error) { return { toast: { type: 'error', content: error instanceof Error ? error.message : 'Reopen /thread.' } }; }
    }
    if (parsed.action === 'command_menu') {
      const click = this.clickCommandMenu(openId, data.context?.open_message_id, parsed, data.action.form_value)
        .then(content => ({ type: 'info', content }), error => ({
          type: 'error', content: error instanceof Error ? error.message : 'Reopen /skills.',
        }));
      // Feishu requires an acknowledgement within three seconds, including network time.
      let timer: NodeJS.Timeout | undefined;
      try {
        const toast = await Promise.race([click, new Promise<undefined>(resolve => {
          timer = setTimeout(() => resolve(undefined), 1200);
        })]);
        if (toast) return { toast };
        void click.then(result => {
          if (result.type === 'error') return this.replyToMessage(data.context.open_message_id, result.content);
        }).catch(() => {});
        return { toast: { type: 'info', content: 'Processing your selection.' } };
      } finally { clearTimeout(timer); }
    }
    if (parsed.action === 'automatic_file_enrollment') {
      const cardId = data?.context?.open_message_id;
      if (typeof cardId !== 'string' || !this.onAutomaticFileEnrollment) return { toast: { type: 'error', content: 'File approval unavailable.' } };
      try { return { toast: { type: 'info', content: await this.onAutomaticFileEnrollment(openId, cardId, parsed) } }; }
      catch { return { toast: { type: 'error', content: 'File approval could not be completed. Existing text access is unchanged.' } }; }
    }
    if (parsed.action === 'output_file_approval') {
      const cardId = data?.context?.open_message_id;
      if (typeof cardId !== 'string' || !this.inlineFiles) return { toast: { type: 'error', content: 'File approval unavailable.' } };
      try { return { toast: { type: 'info', content: await this.inlineFiles.requestApproval(openId, cardId, parsed) } }; }
      catch { return { toast: { type: 'error', content: 'File approval could not be requested. Use remote-cli files enable.' } }; }
    }
    if (parsed.action === 'output_page') {
      const cardId = data?.context?.open_message_id;
      if (typeof cardId !== 'string' || !this.onInlineFilePage) return { toast: { type: 'error', content: 'File controls unavailable.' } };
      try { return { toast: { type: 'info', content: await this.onInlineFilePage(openId, cardId, parsed) } }; }
      catch { return { toast: { type: 'error', content: 'File controls unavailable.' } }; }
    }
    if (parsed.action === 'output_file') {
      const cardId = data?.context?.open_message_id;
      if (typeof cardId !== 'string' || !this.onOutputFileAction) return { toast: { type: 'error', content: 'Output files unavailable.' } };
      try { return { toast: { type: 'info', content: await this.onOutputFileAction(openId, cardId, parsed) } }; }
      catch { return { toast: { type: 'error', content: 'File retrieval could not be admitted.' } }; }
    }
    if (parsed.action === 'tips') {
      const cardId = data?.context?.open_message_id;
      if (typeof cardId !== 'string' || !this.onTipsAction) {
        return { toast: { type: 'error', content: 'This tip card is unavailable. Run /tips again.' } };
      }
      try {
        return { toast: { type: 'info', content: await this.onTipsAction(openId, cardId, parsed) } };
      } catch {
        return { toast: { type: 'error', content: 'Could not update tips. Please try /tips again.' } };
      }
    }

    if (parsed.action === 'schedule') {
      const cardId = data?.context?.open_message_id;
      if (typeof cardId !== 'string' || !this.scheduleCards) return { toast: { type: 'error', content: 'Schedule controls are unavailable. Use /schedule list.' } };
      try { return { toast: { type: 'info', content: await this.scheduleCards.click(openId, cardId, parsed) } }; }
      catch (error) { return { toast: { type: 'error', content: error instanceof Error ? error.message : 'Schedule action failed.' } }; }
    }

    if (parsed.action === 'settings') {
      const cardId = data?.context?.open_message_id;
      if (typeof parsed.id !== 'string' || typeof cardId !== 'string' || !this.settingsCards) {
        return { toast: { type: 'error', content: 'This settings card has expired. Run the command again.' } };
      }
      try {
        return { toast: { type: 'info', content: await this.settingsCards.click(openId, cardId, parsed) } };
      } catch (error) {
        return { toast: { type: 'error', content: error instanceof Error ? error.message : 'Settings action failed.' } };
      }
    }

    if (parsed.action === 'worker_context_clear') {
      const cardId = data?.context?.open_message_id;
      if (typeof parsed.id !== 'string' || typeof cardId !== 'string' || !this.workerContexts) {
        return { toast: { type: 'error', content: 'This Worker control has expired. Use a newer Worker card.' } };
      }
      try {
        return { toast: { type: 'info', content: await this.workerContexts.click(openId, parsed.id, cardId) } };
      } catch (error) {
        return { toast: { type: 'error', content: error instanceof Error ? error.message : 'Could not clear Worker context.' } };
      }
    }

    if (parsed.action === 'maintenance_view' || parsed.action === 'maintenance_reply') {
      const cardId = data?.context?.open_message_id;
      if (!parsed.id || !cardId || !this.onMaintenanceAction) return { toast: { type: 'error', content: 'This maintenance card is no longer available.' } };
      try {
        const content = await this.onMaintenanceAction(openId, parsed.id, cardId,
          parsed.action === 'maintenance_view' ? 'view' : parsed.decision ?? '', parsed.offset);
        return { toast: { type: 'info', content } };
      } catch (error) {
        return { toast: { type: 'error', content: error instanceof Error ? error.message : 'Maintenance action failed.' } };
      }
    }

    if (parsed.action === 'approval_reply') {
      const cardId = data?.context?.open_message_id;
      if (!parsed.requestId || !parsed.decision || !cardId || !this.onApprovalAction) {
        return { toast: { type: 'error', content: 'This approval is no longer available.' } };
      }
      try {
        const content = await this.onApprovalAction(openId, parsed.requestId, cardId, parsed.decision);
        return { toast: { type: 'info', content } };
      } catch (error) {
        return { toast: { type: 'error', content: error instanceof Error ? error.message : 'Approval failed.' } };
      }
    }

    if (parsed.action === 'switch_thread' && parsed.threadId) {
      const openMessageId = data?.context?.open_message_id;
      if (typeof openMessageId !== 'string') return { toast: { type: 'error', content: 'This thread card has expired. Run /thread list for a fresh card.' } };
      const delivery = switchEvent();
      if (delivery) {
        const now = Date.now();
        if ((this.switchEvents.get(delivery) ?? 0) > now) {
          return { toast: { type: 'info', content: 'Switch request already received. Check /thread for the current selection.' } };
        }
        this.switchEvents.delete(delivery);
        this.switchEvents.set(delivery, now + THREAD_SWITCH_RECEIPT_TTL_MS);
        if (this.switchEvents.size > THREAD_SWITCH_RECEIPT_LIMIT) this.switchEvents.delete(this.switchEvents.keys().next().value!);
      }
      try {
        const operation = this.onCardSwitchThread?.(openId, openMessageId, parsed.threadId, parsed.threadName ?? parsed.threadId, delivery);
        if (this.threadManager && operation) {
          const content = await this.threadManager.acknowledge(openId, operation.then(value => typeof value === 'object' ? value.notice : `Switched to: ${value ?? parsed.threadId}`), this.sourceControlCurrent(openId, openMessageId));
          return { toast: { type: content.startsWith('Switched to:') ? 'success' : 'info', content } };
        }
        const selectedName = await operation;
        if (selectedName && typeof selectedName === 'object') {
          return { toast: { type: 'info', content: selectedName.notice } };
        }
        this.refreshThreadSwitchButtons(openMessageId, this.store.getCardThread(openMessageId)?.deviceId ?? '', parsed.threadId).catch((err) =>
          deliveryEvent('card_controls_failed', safeCardError(err))
        );
        return { toast: { type: 'success', content: `Switched to: ${selectedName ?? parsed.threadName ?? parsed.threadId}` } };
      } catch (error) {
        deliveryEvent('card_switch_failed', safeCardError(error));
        return { toast: { type: 'error', content: error instanceof Error ? error.message : 'Thread selection failed.' } };
      }
    }

    if (parsed.action === 'new_thread') {
      const openMessageId = data?.context?.open_message_id;
      if (typeof openMessageId !== 'string') return { toast: { type: 'error', content: 'This thread card has expired. Run /thread list for a fresh card.' } };
      try {
        const operation = this.onCardNewThread?.(openId, openMessageId, switchEvent());
        if (this.threadManager && operation) return { toast: { type: 'info', content: await this.threadManager.acknowledge(openId, operation.then(result => result ?? 'New thread requested on the original device.'), this.sourceControlCurrent(openId, openMessageId)) } };
        await operation;
        return { toast: { type: 'info', content: 'Creating new thread...' } };
      } catch (error) {
        deliveryEvent('card_new_thread_failed', safeCardError(error));
        return { toast: { type: 'error', content: error instanceof Error ? error.message : 'Could not create a thread.' } };
      }
    }

    if ((parsed.action === 'queue_confirm' || parsed.action === 'queue_steer' || parsed.action === 'queue_cancel') && parsed.queueId && parsed.threadId) {
      try {
        const action = parsed.action === 'queue_confirm' ? 'confirm' : parsed.action === 'queue_steer' ? 'steer' : 'cancel';
        const queueActionResult = await this.onQueueAction?.(
          openId,
          action,
          parsed.queueId,
          parsed.threadId,
          data?.context?.open_message_id,
        );
        if (queueActionResult === 'already_processed') {
          return { toast: { type: 'info', content: 'This queue request was already processed' } };
        }
        if (queueActionResult !== 'sent') throw new Error('Queue action unavailable.');
        const content = action === 'steer' ? 'Current turn update requested'
          : action === 'confirm' ? 'Queue confirmation sent' : 'Queue cancellation sent';
        return { toast: { type: 'info', content } };
      } catch (error) {
        deliveryEvent('card_queue_action_failed', safeCardError(error));
        return { toast: { type: 'error', content: 'Queue action failed. Check /queue on the original device.' } };
      }
    }
  }

  /**
   * Send a command triggered by a card button action (no real Feishu messageId).
   * Reuses handleRegularCommand flow: creates streaming card, sends command to device.
   */
  async sendCommandFromCardAction(openId: string, content: string, pendingNewThread = false, sourceDeviceId?: string, selectionIntent?: SelectionFence): Promise<void> {
    // Generate a synthetic message ID — card actions don't have a Feishu message to reply to,
    // so error replies fall back to sendMessage (plain text, not threaded).
    const syntheticMessageId = uuidv4();
    await this.handleRegularCommand(openId, syntheticMessageId, content, undefined, pendingNewThread, undefined, undefined,
      undefined, sourceDeviceId, false, selectionIntent);
  }

  /** Only queue confirmation registers a separate execution. */
  async sendQueueActionFromCardAction(openId: string, action: QueueAction, queueId: string, threadId: string, cardMessageId?: string): Promise<'sent' | 'already_processed'> {
    const route = cardMessageId && this.store.getCardThread(cardMessageId);
    if (!cardMessageId || !route || route.queueId !== queueId || route.openId !== openId || route.threadId !== threadId
      || (action === 'steer' && route.canSteer !== true)) {
      throw new Error('This queue card has expired. Use /queue on the original device.');
    }
    const { deviceId, epoch } = route;
    const fence = this.onCaptureSelection?.(openId, deviceId);
    const originCurrent = this.dispatchCurrent('origin', openId, deviceId, fence);
    const current = () => !!this.store.getCardThread(cardMessageId)
      && ['openId', 'deviceId', 'threadId', 'epoch', 'expiresAt', 'queueId', 'canSteer'].every(key =>
        (this.store.getCardThread(cardMessageId) as any)?.[key] === (route as any)[key]) && originCurrent()
      && this.bindingManager.getCardThreadEpoch(openId, deviceId) === epoch;
    const device = (await this.bindingManager.getUserDevices(openId)).find(item => item.deviceId === deviceId);
    const hub = this.connectionHub;
    if (!current() || device?.deviceId !== deviceId || !hub?.isDeviceOnline(deviceId)) {
      throw new Error('The original device changed or is offline.');
    }

    this.removeExpiredQueueActionStates();
    const key = JSON.stringify([openId, deviceId, epoch, threadId, queueId]);
    const previous = this.queueActionStates.get(key);
    if (previous) {
      await previous.sent;
      return 'already_processed';
    }

    const messageId = (action === 'steer' ? QUEUE_STEER_ID_PREFIX : QUEUE_ACTION_ID_PREFIX) + uuidv4();
    const send = async () => {
      let executionId: string | undefined;
      if (action === 'confirm') {
        executionId = uuidv4();
        const placeholder = hub.supportsQueueStarted(deviceId) ? null
          : await this.sendStreamingStart(openId, 'Requesting queue confirmation...', undefined, undefined, executionId, undefined, deviceId);
        await this.onStartStreaming?.(executionId, openId, placeholder, deviceId, threadId, false, cardMessageId, undefined, fence);
      }
      if (!current()) throw new Error('The device changed before the queue action could be sent.');
      const suffix = executionId ? ` ${executionId}` : '';
      const sent = await hub.sendToDevice(deviceId, {
        type: MessageType.COMMAND, messageId, timestamp: Date.now(),
        content: `/queue ${action} ${queueId}${suffix}`, openId, threadId,
      });
      if (!sent) throw new Error('Failed to send queue action to device');
      await this.updateQueueConfirmationCard(cardMessageId, action, current);
    };
    const sent = Promise.resolve().then(send);
    this.queueActionStates.set(key, {
      action, messageId, cardMessageId, openId, deviceId, threadId, epoch, queueId, sent, processedAt: Date.now(),
    });
    // An idle thread can start before the send promise settles.
    this.queueCardDecisions.set(cardMessageId, sent);
    try {
      await sent;
      return 'sent';
    } catch (error) {
      this.queueActionStates.delete(key);
      throw error;
    } finally {
      this.queueCardDecisions.delete(cardMessageId);
    }
  }

  private replaceQueueControls(cardId: string, current: () => boolean, replace: () => Promise<void>): Promise<boolean> {
    const rootId = this.cardSources.get(cardId)?.rootId ?? cardId;
    return this.withMessageLock(rootId, async () => {
      if (!current()) return false;
      // The action was already dispatched. Never repaint its buttons over the receipt.
      this.threadManager?.retireResponse(cardId);
      this.threadSwitchCardState.delete(cardId);
      await replace();
      return true;
    });
  }

  /** Leave a historical queue receipt after output moves to a new card. */
  async markQueueCardStarted(cardMessageId: string, current: () => boolean = () => true): Promise<void> {
    await this.queueCardDecisions.get(cardMessageId);
    await this.replaceQueueControls(cardMessageId, current, async () => {
      // The execution and the confirmation have different request IDs. A late
      // confirmation must never move the receipt back from started to queued.
      for (const state of this.queueActionStates.values()) {
        if (state.cardMessageId === cardMessageId && state.action === 'confirm') state.started = true;
      }
      await this.patchQueueReceipt(cardMessageId, this.queuePresentation(cardMessageId, 'started'));
    });
  }

  private removeExpiredQueueActionStates(): void {
    const expiry = Date.now() - this.QUEUE_ACTION_STATE_TTL_MS;
    for (const [queueId, state] of this.queueActionStates) {
      if (state.processedAt <= expiry) {
        this.queueActionStates.delete(queueId);
      }
    }
  }

  private queueRouteCurrent(state: QueueActionState): boolean {
    const route = this.store.getCardThread(state.cardMessageId);
    return !!route && route.queueId === state.queueId && route.epoch === state.epoch
      && route.openId === state.openId && route.deviceId === state.deviceId && route.threadId === state.threadId
      && (state.action !== 'steer' || route.canSteer === true)
      && state.processedAt > Date.now() - this.QUEUE_ACTION_STATE_TTL_MS
      && this.bindingManager.getCardThreadEpoch(state.openId, state.deviceId) === state.epoch;
  }

  private queueResponseState(messageId: string, openId: string, deviceId: string, threadId?: string): QueueActionState | undefined {
    this.removeExpiredQueueActionStates();
    for (const state of this.queueActionStates.values()) {
      if (state.messageId !== messageId) continue;
      return state.openId === openId && state.deviceId === deviceId && state.threadId === threadId
        && this.queueRouteCurrent(state) ? state : undefined;
    }
  }

  isQueueResponseCurrent(messageId: string, openId: string, deviceId: string, threadId?: string): boolean {
    return !!this.queueResponseState(messageId, openId, deviceId, threadId);
  }

  async deliverQueueReceipt(messageId: string, openId: string, deviceId: string, threadId: string,
    result: QueueResult, connectionCurrent: () => boolean): Promise<boolean> {
    const state = this.queueResponseState(messageId, openId, deviceId, threadId);
    if (!state || !connectionCurrent()) return false;
    const current = () => connectionCurrent() && this.queueRouteCurrent(state);
    const deliver = async () => {
      // Wait for the pending update even if the CLI replied immediately.
      await state.sent;
      if (!current()) return false;
      const receipt = this.queuePresentation(state.cardMessageId, state.action, result);
      try {
        return await this.replaceQueueControls(state.cardMessageId, current, async () => {
          if (!state.started) await this.patchQueueReceipt(state.cardMessageId, receipt);
        });
      } catch (error) {
        deliveryEvent('card_queue_update_failed', safeCardError(error));
        return current() && (state.started || this.sendMessage(openId, receipt.text));
      }
    };
    const delivery = state.delivery ??= deliver();
    try {
      const delivered = await delivery;
      if (!delivered && state.delivery === delivery) state.delivery = undefined;
      return delivered && current();
    } catch {
      if (state.delivery === delivery) state.delivery = undefined;
      return false;
    }
  }

  private queuePresentation(cardId: string, action: QueueAction | 'started', result?: QueueResult) {
    const route = this.store.getCardThread(cardId);
    const source = this.cardSources.get(cardId);
    const queue = source?.queue && route && source.queue.id === route.queueId
      && source.openId === route.openId && source.deviceId === route.deviceId ? source.queue : undefined;
    const origin = route ?? source;
    const deviceName = origin && queueLabel(this.sourceLabel(origin.openId, origin.deviceId), origin.deviceId);
    return queueReceiptCard(action, { backend: queue?.backend, threadName: queue?.threadName, deviceName }, result);
  }

  private async patchQueueReceipt(cardId: string, receipt: ReturnType<typeof queueReceiptCard>): Promise<void> {
    const response = await this.client.im.message.patch({
      path: { message_id: cardId }, data: { content: JSON.stringify(receipt.card) },
    });
    if (response?.code !== 0) throw new Error('Queue card update was not confirmed.');
  }

  private async updateQueueConfirmationCard(cardMessageId: string, action: QueueAction, current: () => boolean): Promise<void> {
    try {
      await this.replaceQueueControls(cardMessageId, current, () =>
        this.patchQueueReceipt(cardMessageId, this.queuePresentation(cardMessageId, action)));
    } catch (error) {
      deliveryEvent('card_queue_update_failed', safeCardError(error));
    }
  }

  /**
   * Start the Feishu WebSocket long connection
   */
  async start(): Promise<void> {
    try {
      console.log('Starting Feishu WebSocket long connection...');

      // Create WSClient with event dispatcher
      this.wsClient = new lark.WSClient({
        appId: this.appId,
        appSecret: this.appSecret,
        loggerLevel: lark.LoggerLevel.info,
      });

      // Start WebSocket client with event handler
      await this.wsClient.start({
        eventDispatcher: new lark.EventDispatcher({}).register({
          'im.message.receive_v1': async (data: any) => {
            await this.handleMessageEvent(data);
          },
          'card.action.trigger': async (data: any) => {
            return this.handleCardAction(data);
          },
          'application.bot.menu_v6': async data => {
            const openId = data.operator?.operator_id?.open_id;
            if (openId && (data.event_key === 'skills' || data.event_key === '/skills')) {
              await this.openCommandMenu(openId, undefined, undefined, undefined, undefined, true, data.event_id || data.uuid);
            }
          },
        })
      });

      console.log('✅ Feishu WebSocket long connection established');
      console.log('   Listening for messages from Feishu...');

      // Periodically evict stale threadSwitchCardState entries (1-day TTL, checked hourly)
      this.threadSwitchStateCleanupTimer = setInterval(() => {
        const cutoff = Date.now() - this.THREAD_SWITCH_STATE_TTL_MS;
        for (const [id, state] of this.threadSwitchCardState.entries()) {
          if (state.createdAt < cutoff) {
            this.threadSwitchCardState.delete(id);
          }
        }
        for (const [id, state] of this.activityShells) {
          if ((state.finishedAt ?? state.updatedAt ?? 0) < cutoff && !this.messageLocks.has(id)) {
            this.releaseExecutionCard(id);
            this.activityShells.delete(id);
          }
        }
      }, 60 * 60 * 1000); // every hour
    } catch (error) {
      console.error('Failed to start Feishu WebSocket connection:', error);
      throw error;
    }
  }

  /**
   * Stop the Feishu connection
   */
  async stop(): Promise<void> {
    this.cardDiagnostics.close();
    await this.devicePicker.stop();
    try {
      console.log('Stopping Feishu WebSocket connection...');

      // Close WebSocket connection — must call close() to stop internal ping
      // timers and reconnect loops; simply nulling the reference leaves them running
      if (this.wsClient) {
        try {
          this.wsClient.close({ force: true });
        } catch {
          // ignore SDK close errors
        }
        this.wsClient = null;
      }

      // Stop thread switch state cleanup timer
      if (this.threadSwitchStateCleanupTimer) {
        clearInterval(this.threadSwitchStateCleanupTimer);
        this.threadSwitchStateCleanupTimer = null;
      }

      await this.bindingManager.close();
      this.activityShells.clear();
      this.toolPageRemainders.clear();
      console.log('✅ Feishu WebSocket connection stopped');
    } catch (error) {
      console.error('Error stopping Feishu WebSocket connection:', error);
      throw error;
    }
  }

  /**
   * Get BindingManager instance
   */
  getBindingManager(): BindingManager {
    return this.bindingManager;
  }
}
