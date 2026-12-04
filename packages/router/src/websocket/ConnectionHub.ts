import { randomUUID } from 'crypto';
import { WebSocket } from 'ws';

export interface RegisteredConnection {
  deviceId: string;
  socket: WebSocket;
  generation: number;
  instance: string;
}

/**
 * WebSocket Connection Hub
 * Manages all device WebSocket connections, responsible for message routing and connection management
 */
export class ConnectionHub {
  private readonly instance = randomUUID();
  private generation = 0;
  private readonly registered = new Map<string, RegisteredConnection>();

  /** Registration identity includes legacy peers; callers must check current binding ownership. */
  getRegisteredConnection(deviceId: string): RegisteredConnection | undefined {
    const route = this.registered.get(deviceId);
    return route && this.isRegisteredConnectionCurrent(route) ? { ...route } : undefined;
  }

  isRegisteredConnectionCurrent(route: RegisteredConnection): boolean {
    const current = this.registered.get(route.deviceId);
    return current?.instance === route.instance && current.generation === route.generation
      && current.socket === route.socket && this.connections.get(route.deviceId) === route.socket
      && route.socket.readyState === WebSocket.OPEN;
  }

  /** Pair registered transport identity with a live owner lookup, without granting key authentication. */
  isBoundConnectionCurrent(route: RegisteredConnection, openId: string,
    owner: (deviceId: string) => string | null | undefined): boolean {
    return this.isRegisteredConnectionCurrent(route) && owner(route.deviceId) === openId;
  }

  // Store deviceId -> WebSocket mapping
  private connections: Map<string, WebSocket>;
  // Store deviceId -> last active time mapping
  private lastActiveMap: Map<string, number>;
  private authenticatedRoutes = new WeakMap<WebSocket, { deviceId: string; openId: string; registrationId: string }>();

  setAuthenticatedRoute(deviceId: string, ws: WebSocket, openId: string, registrationId: string): void {
    if (this.isCurrentConnection(deviceId, ws)) this.authenticatedRoutes.set(ws, { deviceId, openId, registrationId });
  }

  getAuthenticatedRoute(deviceId: string) {
    const ws = this.connections.get(deviceId);
    const route = ws && this.authenticatedRoutes.get(ws);
    return route?.deviceId === deviceId ? route : undefined;
  }

  private humanRecoveryConnections = new WeakSet<WebSocket>();
  private queueStartedDevices = new Set<string>();
  private fileSessions = new Map<string, { id: string; openId: string }>();

  setFileSession(deviceId: string, session: { id: string; openId: string }): void {
    this.fileSessions.set(deviceId, session);
  }

  getFileSession(deviceId: string): { id: string; openId: string } | undefined {
    return this.fileSessions.get(deviceId);
  }

  disconnectDevice(deviceId: string): void {
    const ws = this.connections.get(deviceId);
    this.unregisterConnection(deviceId);
    ws?.close();
  }

  constructor() {
    this.connections = new Map();
    this.lastActiveMap = new Map();
  }

  /**
   * Register device connection
   * @param deviceId Device unique identifier
   * @param ws WebSocket connection
   */
  registerConnection(deviceId: string, ws: WebSocket, capabilities?: {
    queueStarted?: boolean; agyHumanRecoveryV1?: boolean;
    authenticatedRoute?: { openId: string; registrationId: string };
  }): void {
    if (capabilities?.agyHumanRecoveryV1 === true) this.humanRecoveryConnections.add(ws);
    else this.humanRecoveryConnections.delete(ws);
    if (capabilities?.authenticatedRoute) this.authenticatedRoutes.set(ws, { deviceId, ...capabilities.authenticatedRoute });
    else this.authenticatedRoutes.delete(ws);
    this.fileSessions.delete(deviceId);
    const oldWs = this.connections.get(deviceId);
    // Replace the mapping first so the old socket cannot unregister its replacement.
    for (const [id, route] of this.registered) {
      if (route.socket === ws && id !== deviceId) this.unregisterConnection(id, ws);
    }
    this.connections.set(deviceId, ws);
    this.registered.set(deviceId, { deviceId, socket: ws, generation: ++this.generation, instance: this.instance });
    if (oldWs && oldWs !== ws) {
      try {
        oldWs.close();
      } catch (error) {
        // Ignore close errors
      }
    }

    this.lastActiveMap.set(deviceId, Date.now());
    if (capabilities?.queueStarted === true) this.queueStartedDevices.add(deviceId);
    else this.queueStartedDevices.delete(deviceId);
  }

  supportsAgyHumanRecovery(deviceId: string): boolean {
    const connection = this.connections.get(deviceId);
    return !!connection && this.humanRecoveryConnections.has(connection);
  }

  /** Older clients need an execution card prepared at confirmation time. */
  supportsQueueStarted(deviceId: string): boolean {
    return this.queueStartedDevices.has(deviceId);
  }

  /**
   * Unregister device connection
   * @param deviceId Device unique identifier
   */
  isCurrentConnection(deviceId: string, ws: WebSocket): boolean {
    return this.connections.get(deviceId) === ws;
  }

  /** Capture a live socket for a Router-owned control without changing authentication. */
  getOnlineConnection(deviceId: string): WebSocket | undefined {
    const connection = this.connections.get(deviceId);
    return connection?.readyState === WebSocket.OPEN ? connection : undefined;
  }

  unregisterConnection(deviceId: string, ws?: WebSocket): boolean {
    if (ws && !this.isCurrentConnection(deviceId, ws)) return false;
    this.connections.delete(deviceId);
    this.registered.delete(deviceId);
    this.fileSessions.delete(deviceId);
    this.lastActiveMap.delete(deviceId);
    this.queueStartedDevices.delete(deviceId);
    return true;
  }

  /**
   * Send message to specified device
   * @param deviceId Device unique identifier
   * @param message Message object
   * @returns Whether sending was successful
   */
  async sendToDevice(deviceId: string, message: any): Promise<boolean> {
    const ws = this.connections.get(deviceId);

    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return false;
    }

    try {
      const messageStr = JSON.stringify(message);
      ws.send(messageStr);

      // Update last active time
      this.lastActiveMap.set(deviceId, Date.now());

      return true;
    } catch (error) {
      // Sending failed, connection may be disconnected
      return false;
    }
  }

  /**
   * Check if device is online
   * @param deviceId Device unique identifier
   * @returns Whether it is online
   */
  isDeviceOnline(deviceId: string): boolean {
    return this.connections.has(deviceId);
  }

  /**
   * Get device last active time
   * @param deviceId Device unique identifier
   * @returns Last active timestamp, returns undefined if device does not exist
   */
  getLastActiveTime(deviceId: string): number | undefined {
    return this.lastActiveMap.get(deviceId);
  }

  /**
   * Get list of all online device IDs
   * @returns Device ID array
   */
  getOnlineDevices(): string[] {
    return Array.from(this.connections.keys());
  }

  /**
   * Update device last active time
   * @param deviceId Device unique identifier
   */
  updateLastActive(deviceId: string): void {
    if (this.connections.has(deviceId)) {
      this.lastActiveMap.set(deviceId, Date.now());
    }
  }

  /**
   * Get connection statistics
   * @returns Connection statistics
   */
  getConnectionStats(): {
    totalConnections: number;
    deviceIds: string[];
  } {
    const deviceIds = this.getOnlineDevices();
    return {
      totalConnections: deviceIds.length,
      deviceIds
    };
  }

  /**
   * Broadcast message to all devices
   * @param message Message object
   */
  async broadcast(message: any): Promise<void> {
    const messageStr = JSON.stringify(message);
    const promises: Promise<void>[] = [];

    for (const [deviceId, ws] of this.connections.entries()) {
      const promise = new Promise<void>((resolve) => {
        try {
          ws.send(messageStr);
          this.lastActiveMap.set(deviceId, Date.now());
        } catch (error) {
          // Sending failed, ignore this device
        } finally {
          resolve();
        }
      });
      promises.push(promise);
    }

    await Promise.all(promises);
  }

  /**
   * Clean up stale connections
   * @param timeoutMs Timeout duration (milliseconds)
   */
  cleanupStaleConnections(timeoutMs: number): void {
    const now = Date.now();
    const staleDevices: string[] = [];

    for (const [deviceId, lastActive] of this.lastActiveMap.entries()) {
      if (now - lastActive > timeoutMs) {
        staleDevices.push(deviceId);
      }
    }

    for (const deviceId of staleDevices) {
      const ws = this.connections.get(deviceId);
      if (ws) {
        try {
          ws.close();
        } catch (error) {
          // Ignore close errors
        }
      }
      this.unregisterConnection(deviceId);
    }
  }

  /**
   * Close all connections
   */
  closeAllConnections(): void {
    for (const ws of this.connections.values()) {
      try {
        // Use terminate() instead of close() to immediately destroy the socket
        // without waiting for the WebSocket close handshake (which has a 30s timeout
        // per connection and blocks httpServer.close() during shutdown)
        ws.terminate();
      } catch (error) {
        // Ignore close errors
      }
    }

    this.connections.clear();
    this.registered.clear();
    this.fileSessions.clear();
    this.lastActiveMap.clear();
    this.queueStartedDevices.clear();
  }
}
