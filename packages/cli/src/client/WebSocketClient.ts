import os from 'os';
import { nativeBindings } from '../native/NativeBindings';
import { taskEvent } from './TaskDiagnostics';
import WebSocket from 'ws';
import { v4 as uuidv4 } from 'uuid';
import { PROTOCOL_VERSION, CLI_VERSION } from '../types';
import { TaskRecovery, type RecoverableTask } from './TaskRecovery';
import { DeviceIdentity, signDeviceProof } from '../files/DeviceIdentity';
import { AutomaticFileEnrollment } from '../files/AutomaticFileEnrollment';

/**
 * WebSocket client configuration
 */
export interface WebSocketClientOptions {
  identityLoader?: () => Promise<DeviceIdentity | undefined>;
  automaticFileEnrollment?: AutomaticFileEnrollment;
  /** Reconnect interval (milliseconds), default 5000 */
  reconnectInterval?: number;
  /** Heartbeat interval (milliseconds), default 15000 */
  heartbeatInterval?: number;
  /** Maintenance features can opt out independently without changing the wire baseline. */
  maintenanceCapabilities?: { updateNotice: boolean; subscriptionInspection: boolean };
}

/**
 * Connection status
 */
export interface ConnectionStatus {
  connected: boolean;
  serverUrl: string;
  deviceId: string;
  lastHeartbeat?: number;
}

/**
 * WebSocket Client
 * Responsible for establishing and maintaining WebSocket connection with router server
 */
export class WebSocketClient {
  private serverUrl: string;
  private deviceId: string;
  private ws: WebSocket | null = null;
  private reconnectInterval: number;
  private heartbeatInterval: number;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private manualDisconnect = false;
  private connected = false;
  private connectionEpoch = 0;
  private lastReceivedAt = 0;
  private identity?: DeviceIdentity;
  private readonly identityLoader?: () => Promise<DeviceIdentity | undefined>;
  private readonly automaticFileEnrollment?: AutomaticFileEnrollment;
  private readonly maintenanceCapabilities: { updateNotice: boolean; subscriptionInspection: boolean };
  private readonly taskRecovery = new TaskRecovery(message => this.sendRaw(message));
  private messageHandlers: Array<(message: any) => void> = [];
  private errorHandlers: Array<(error: Error) => void> = [];
  private closeHandlers: Array<(code: number, reason: string) => void> = [];
  private connectHandlers: Array<() => void> = [];
  private taskResultAckHandlers = new Set<(messageId: string) => void>();

  constructor(serverUrl: string, deviceId: string, options: WebSocketClientOptions = {}) {
    this.serverUrl = serverUrl;
    this.deviceId = deviceId;
    this.identityLoader = options.identityLoader;
    this.automaticFileEnrollment = options.automaticFileEnrollment;
    this.maintenanceCapabilities = options.maintenanceCapabilities ?? { updateNotice: true, subscriptionInspection: true };
    this.reconnectInterval = options.reconnectInterval ?? 5000;
    this.heartbeatInterval = options.heartbeatInterval ?? 15000;
  }

  /**
   * Connect to server
   */
  async connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.manualDisconnect = false;

      try {
        const socket = new WebSocket(this.serverUrl, { handshakeTimeout: 15000 });
        this.ws = socket;
        const connectionEpoch = ++this.connectionEpoch;
        let automaticEnrollmentRequested = false;

        const onOpen = () => {
          if (this.ws !== socket) return;
          this.connected = true;
          taskEvent('socket_open', { connectionEpoch });
          this.lastReceivedAt = Date.now();
          this.startHeartbeat();
          void this.registerSocket(socket);
          this.connectHandlers.forEach(handler => handler());
          resolve();
        };

        const onError = (error: Error) => {
          if (this.ws !== socket) return;
          this.errorHandlers.forEach(handler => handler(error));
          if (!this.connected) {
            reject(error);
          }
        };

        const onClose = (code: number, reason: Buffer) => {
          if (this.ws !== socket) return;
          this.connected = false;
          taskEvent('socket_close', { connectionEpoch, code, reasonBytes: reason.length, manual: this.manualDisconnect });
          this.taskRecovery.disconnected();
          this.stopHeartbeat();
          const reasonStr = reason.toString();
          for (const handler of [...this.closeHandlers]) {
            try { handler(code, reasonStr); } catch { /* Notify every disconnect subscriber. */ }
          }

          if (!this.manualDisconnect) {
            this.scheduleReconnect();
          }
        };

        const onMessage = (data: WebSocket.Data) => {
          if (this.ws !== socket) return;
          try {
            const message = JSON.parse(data.toString());
            this.lastReceivedAt = Date.now();
            if (message.type === 'device_challenge') {
              if (this.identity && /^[a-f0-9]{64}$/.test(message.data?.nonce ?? '')) {
                this.sendRegistration(signDeviceProof(this.identity, this.deviceId, message.data.nonce));
              } else {
                this.errorHandlers.forEach(handler => handler(new Error('This device requires authentication. Run remote-cli files enable and approve its binding code.')));
                this.manualDisconnect = true;
                socket.close();
              }
              return;
            }
            if (message.type === 'binding_confirm' && message.data?.success === true) {
              this.taskRecovery.registered(message.data?.capabilities?.taskRecovery === true, connectionEpoch, message.data?.capabilities?.outputAttachmentHintsV1 === true);
              if (message.data?.capabilities?.automaticFileEnrollmentV1 === true && this.automaticFileEnrollment && !automaticEnrollmentRequested) {
                automaticEnrollmentRequested = true;
                // Enrollment preparation never blocks task dispatch or replaces a live socket.
                void this.automaticFileEnrollment.prepare(true).then(identity => {
                  if (!identity || this.ws !== socket || !this.connected || this.manualDisconnect) return;
                  this.identity = identity;
                  this.sendRaw({ type: 'automatic_file_enrollment', messageId: uuidv4(), timestamp: Date.now(),
                    data: AutomaticFileEnrollment.proof(identity, this.deviceId) });
                }).catch(() => {});
              }
            }
            if (message.type === 'task_resume_ack' || message.type === 'task_result_ack') {
              this.taskRecovery.acknowledge(message);
              if (message.type === 'task_result_ack' && typeof message.messageId === 'string' && message.messageId) {
                for (const handler of this.taskResultAckHandlers) {
                  try { handler(message.messageId); } catch { /* Isolate receipt subscribers. */ }
                }
              }
              return;
            }

            // Stop reconnecting if the router rejects this CLI version
            if (
              message.type === 'error' &&
              ['PROTOCOL_VERSION_INCOMPATIBLE', 'DEVICE_AUTH_REQUIRED'].includes(message.data?.code)
            ) {
              console.error(`\n[remote-cli] ${message.data.message}`);
              console.error('[remote-cli] Reconnection paused until this process restarts with a compatible CLI version.\n');
              this.manualDisconnect = true;
            }

            this.messageHandlers.forEach(handler => handler(message));
          } catch (error) {
            // Ignore malformed messages
          }
        };

        this.ws.on('open', onOpen);
        this.ws.on('error', onError);
        this.ws.on('close', onClose);
        this.ws.on('message', onMessage);
      } catch (error) {
        reject(error);
      }
    });
  }

  /**
   * Disconnect
   */
  disconnect(): void {
    this.manualDisconnect = true;
    const wasConnected = this.connected;
    this.connected = false;
    this.stopHeartbeat();
    this.clearReconnectTimer();
    this.taskRecovery.destroy();

    if (this.ws) {
      const socket = this.ws;
      this.ws = null;
      socket.close();
    }

    if (wasConnected) {
      for (const handler of [...this.closeHandlers]) {
        try { handler(1000, 'Client disconnected'); } catch { /* Complete shutdown for all subscribers. */ }
      }
    }

    // Clear all handlers
    this.messageHandlers = [];
    this.errorHandlers = [];
    this.closeHandlers = [];
    this.connectHandlers = [];
    this.taskResultAckHandlers.clear();
  }

  /**
   * Send message
   * @param message Message object
   */
  send(message: any): boolean {
    // Avoid accumulating image payloads behind a slow connection. Ordinary task
    // output retains its existing recovery semantics and is not blocked here.
    if (message?.streamType === 'image' && (this.ws?.bufferedAmount ?? 0) > 8 * 1024 * 1024) return false;
    return this.taskRecovery.send(message);
  }

  canSendTaskOutput(messageId: string): boolean {
    return this.connected && this.taskRecovery.canSendTaskOutput(messageId);
  }

  trackTask(task: RecoverableTask): void {
    this.taskRecovery.track(task);
  }

  hasPendingTaskResults(): boolean {
    return this.taskRecovery.hasPendingResults();
  }

  private sendRaw(message: any): void {
    if (!this.connected || !this.ws) {
      throw new Error('Not connected to server');
    }

    this.ws.send(JSON.stringify(message));
  }

  /**
   * Check if connected
   */
  isConnected(): boolean {
    return this.connected;
  }

  /**
   * Get connection status
   */
  getStatus(): ConnectionStatus {
    return {
      connected: this.connected,
      serverUrl: this.serverUrl,
      deviceId: this.deviceId
    };
  }

  /**
   * Register message handler
   * @param handler Message handler function
   */
  onMessage(handler: (message: any) => void): void {
    this.messageHandlers.push(handler);
  }

  /**
   * Register error handler
   * @param handler Error handler function
   */
  onError(handler: (error: Error) => void): void {
    this.errorHandlers.push(handler);
  }

  /**
   * Register close handler
   * @param handler Close handler function
   */
  onClose(handler: (code: number, reason: string) => void): () => void {
    const subscription = (code: number, reason: string) => handler(code, reason);
    this.closeHandlers.push(subscription);
    return () => { this.closeHandlers = this.closeHandlers.filter(value => value !== subscription); };
  }

  /** Observe Router result receipts after task recovery consumes them. */
  onTaskResultAck(handler: (messageId: string) => void): () => void {
    const subscription = (messageId: string) => handler(messageId);
    this.taskResultAckHandlers.add(subscription);
    return () => { this.taskResultAckHandlers.delete(subscription); };
  }

  /**
   * Register connect handler
   * @param handler Connect handler function
   */
  onConnect(handler: () => void): void {
    this.connectHandlers.push(handler);
  }

  /**
   * Event emitter style: on method
   * @param event Event name
   * @param handler Event handler
   */
  on(event: 'connected', handler: () => void): void;
  on(event: 'disconnected', handler: () => void): void;
  on(event: 'error', handler: (error: Error) => void): void;
  on(event: 'message', handler: (message: any) => void): void;
  on(event: string, handler: (...args: any[]) => void): void {
    switch (event) {
      case 'connected':
        this.onConnect(handler as () => void);
        break;
      case 'disconnected':
        this.onClose(() => handler());
        break;
      case 'error':
        this.onError(handler as (error: Error) => void);
        break;
      case 'message':
        this.onMessage(handler as (message: any) => void);
        break;
      default:
        console.warn(`Unknown event: ${event}`);
    }
  }

  /**
   * Send device registration message
   */
  private async registerSocket(socket: WebSocket): Promise<void> {
    try {
      const identity = this.identityLoader ? await this.identityLoader() : undefined;
      if (this.ws === socket && this.connected) { this.identity = identity; this.sendRegistration(); }
    } catch (error) {
      if (this.ws !== socket || !this.connected) return;
      this.manualDisconnect = true;
      this.errorHandlers.forEach(handler => handler(error instanceof Error ? error : new Error('Device identity could not be loaded.')));
      socket.close();
    }
  }

  private sendRegistration(signature?: string): void {
    if (this.ws && this.connected) {
      let outputFiles = false;
      let pendingOutputs = false;
      let hostname: string | undefined;
      try { hostname = os.hostname(); } catch { /* Optional display metadata must not prevent registration. */ }
      try { pendingOutputs = typeof nativeBindings().readChunk === 'function' && typeof nativeBindings().openOutputChild === 'function'; } catch { /* No native helper means no delayed reads. */ }
      if (this.identity) { try { outputFiles = typeof nativeBindings().readChunk === 'function' && typeof nativeBindings().openOutputChild === 'function'; } catch { /* Unsupported helpers cannot authorize output reads. */ } }
      this.ws.send(JSON.stringify({
        type: 'binding_request',
        messageId: uuidv4(),
        timestamp: Date.now(),
        data: {
          deviceId: this.deviceId,
          ...(hostname ? { hostname } : {}),
          protocolVersion: PROTOCOL_VERSION,
          ...(signature ? { deviceSignature: signature } : {}),
          capabilities: {
            ...(this.automaticFileEnrollment ? { automaticFileEnrollmentV1: true } : {}),
            queueStarted: true,
            explicitThreadAdmissionV1: true,
            outputAttachmentHintsV1: true,
            ...(pendingOutputs && this.automaticFileEnrollment ? { pendingOutputFilesV1: true } : {}),
            taskRecovery: true,
            scheduleResultsV1: true,
            hostSchedulesV1: true,
            agyHumanRecoveryV1: true,
            scheduleCardsV1: true,
            scheduleToolCardsV1: true,
            approvalCards: true,
            delegationProgress: true,
            delegationProgressText: true,
            workerContextReset: true,
            settingsCards: true,
            modelSpeedSettings: true,
            directoryCards: true,
            delegationCards: true,
            streamingContext: true,
            activityProgress: true,
            threadActivityV1: true,
            ...(this.maintenanceCapabilities.updateNotice ? { updateNotice: true } : {}),
            ...(this.maintenanceCapabilities.subscriptionInspection ? { subscriptionInspection: true, bankedResetReminder: true } : {}),
            ...(this.identity ? { fileTransferV1: true } : {}),
            ...(outputFiles ? { outputFilesV1: true } : {}),
          },
        }
      }));
    }
  }

  /**
   * Start heartbeat
   */
  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (this.ws && this.connected) {
        if (Date.now() - this.lastReceivedAt >= this.heartbeatInterval * 3) {
          this.ws.terminate();
          return;
        }
        this.ws.send(JSON.stringify({
          type: 'heartbeat',
          timestamp: Date.now()
        }));
      }
    }, this.heartbeatInterval);
  }

  /**
   * Stop heartbeat
   */
  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  /**
   * Schedule reconnection
   */
  private scheduleReconnect(): void {
    this.clearReconnectTimer();

    if (!this.manualDisconnect) {
      this.reconnectTimer = setTimeout(() => {
        this.connect().catch(error => {
          console.error('Reconnection failed:', error);
        });
      }, this.reconnectInterval);
    }
  }

  /**
   * Clear reconnect timer
   */
  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }
}
