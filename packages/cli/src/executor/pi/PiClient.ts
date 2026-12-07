import { spawnManaged } from '../ManagedSpawn';
import { ownedSpawn as spawn } from '../../delegation/OwnershipRuntime';
import { ChildProcess } from 'child_process';
import { StringDecoder } from 'string_decoder';
import { buildPiRpcArgs, consumeJsonl, type PiLaunchOptions, type PiRpcResponse, type PiTransport } from './PiTypes';
import { assertWorkingDirectoryExists } from '../../utils/WorkingDirectory';
import { ManagedProcessGroups } from '../ManagedProcessGroups';

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_KILL_ESCALATION_MS = 3_000;
const STDERR_TAIL_LIMIT = 4_000;

interface PendingRequest {
  resolve: (value: PiRpcResponse) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface PiClientOptions extends PiLaunchOptions {
  requestTimeoutMs?: number;
  killEscalationMs?: number;
}

/**
 * Persistent stdin/stdout JSONL client for `pi --mode rpc`.
 * Framing follows pi's RPC contract: split on LF only, never Node readline.
 */
export class PiClient implements PiTransport {
  private readonly workerGroups = new ManagedProcessGroups();
  private options: PiLaunchOptions;
  private readonly requestTimeoutMs: number;
  private readonly killEscalationMs: number;
  private proc: ChildProcess | null = null;
  private startPromise: Promise<void> | null = null;
  private stopPromise: Promise<void> | null = null;
  private unconfirmedStopProc: ChildProcess | null = null;
  private nextRequestId = 1;
  private pending = new Map<string, PendingRequest>();
  private handlers = new Set<(event: Record<string, any>) => void>();
  private decoder = new StringDecoder('utf8');
  private stdoutBuffer = '';
  private stderrTail = '';
  private stopping = false;

  constructor(options: PiClientOptions = {}) {
    const { requestTimeoutMs, killEscalationMs, ...launch } = options;
    this.options = launch;
    this.requestTimeoutMs = requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.killEscalationMs = killEscalationMs ?? DEFAULT_KILL_ESCALATION_MS;
  }

  updateLaunch(partial: Partial<PiLaunchOptions>): void {
    this.options = { ...this.options, ...partial };
  }

  runningProcessIdentity(): object | undefined { return this.proc ?? undefined; }

  isRunning(): boolean {
    return this.proc !== null;
  }

  isOfflineSettingsIdle(): boolean {
    return !this.proc && !this.startPromise && !this.stopPromise
      && !this.unconfirmedStopProc && this.pending.size === 0;
  }

  onEvent(handler: (event: Record<string, any>) => void): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  async start(beforeStart?: () => void): Promise<void> {
    if (this.stopPromise) await this.stopPromise;
    beforeStart?.();
    if (this.unconfirmedStopProc) throw new Error('Pi RPC process exit could not be confirmed');
    if (this.proc) return;
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.startInternal();
    try {
      await this.startPromise;
    } finally {
      this.startPromise = null;
    }
  }

  async request(command: Record<string, unknown>, timeoutMs = this.requestTimeoutMs): Promise<PiRpcResponse> {
    await this.start();
    return this.requestRunning(command, timeoutMs);
  }

  bindRunningProcess(): PiTransport['request'] {
    const process = this.proc;
    if (!process) throw new Error('Pi RPC process is unavailable');
    return (command, timeoutMs) => {
      if (process !== this.proc) return Promise.reject(new Error('The verified Pi RPC process has exited'));
      return this.requestRunning(command, timeoutMs);
    };
  }

  private requestRunning(command: Record<string, unknown>, timeoutMs = this.requestTimeoutMs): Promise<PiRpcResponse> {
    const id = typeof command.id === 'string' ? command.id : `req-${this.nextRequestId++}`;
    const payload = { ...command, id };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Pi RPC request timed out: ${String(command.type)}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.write(payload);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  send(message: Record<string, unknown>): void {
    this.write(message);
  }

  async stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    if (this.unconfirmedStopProc) {
      if (this.unconfirmedStopProc.exitCode === null && this.unconfirmedStopProc.signalCode === null) {
        throw new Error('Pi RPC process exit could not be confirmed');
      }
      this.unconfirmedStopProc = null;
    }
    const proc = this.proc;
    this.startPromise = null;
    this.stopping = true;
    this.proc = null;
    this.failAll(new Error('Pi RPC process stopped'));
    if (!proc) return;
    this.unconfirmedStopProc = proc;

    try {
      proc.stdin?.end();
    } catch {
      // The stream may already be closed.
    }

    const stopping = new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = () => {
        if (this.unconfirmedStopProc === proc) this.unconfirmedStopProc = null;
        if (settled) return;
        settled = true;
        clearTimeout(escalation);
        clearTimeout(giveUp);
        resolve();
      };
      const fail = () => {
        if (settled) return;
        settled = true;
        clearTimeout(escalation);
        clearTimeout(giveUp);
        reject(new Error('Pi RPC process exit could not be confirmed'));
      };

      proc.once('exit', finish);

      const escalation = setTimeout(() => {
        try { proc.kill('SIGKILL'); } catch { fail(); }
      }, this.killEscalationMs);
      if (typeof escalation.unref === 'function') escalation.unref();

      const giveUp = setTimeout(fail, this.killEscalationMs + 1_000);
      if (typeof giveUp.unref === 'function') giveUp.unref();

      if (proc.exitCode !== null || proc.signalCode !== null) {
        finish();
        return;
      }

      try {
        proc.kill();
      } catch {
        fail();
      }
    });
    this.stopPromise = stopping;
    try { await stopping; }
    finally { if (this.stopPromise === stopping) this.stopPromise = null; }
  }

  async waitForExit(): Promise<void> {
    if (this.stopPromise) await this.stopPromise;
    if (this.unconfirmedStopProc
      && this.unconfirmedStopProc.exitCode === null
      && this.unconfirmedStopProc.signalCode === null) {
      throw new Error('Pi RPC process exit could not be confirmed');
    }
  }

  async waitForManagedProcessGroupExit(): Promise<void> {
    if (!this.options.delegationWorker) throw new Error('Managed worker process-group tracking was not enabled');
    await this.workerGroups.waitForExit();
  }

  private async startInternal(): Promise<void> {
    assertWorkingDirectoryExists(this.options.cwd);
    this.stopping = false;
    this.stdoutBuffer = '';
    this.stderrTail = '';
    this.decoder = new StringDecoder('utf8');

    const { command, args } = buildPiRpcArgs(this.options);
    let proc: ChildProcess;
    try {
      proc = spawnManaged(this.options.delegationWorker === true, command, args, {
        ...(this.options.delegationWorker && process.platform !== 'win32' ? { detached: true } : {}),
        cwd: this.options.cwd,
        env: { ...process.env,
          ...(this.options.delegation || this.options.delegationWorker ? {
            REMOTE_CLI_DELEGATION_URL: this.options.delegation?.url,
            REMOTE_CLI_DELEGATION_TOKEN: this.options.delegation?.token,
            REMOTE_CLI_TOOL_GROUPS: this.options.delegation?.groups ? JSON.stringify(this.options.delegation.groups) : undefined,
          } : {}),
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      throw this.friendlySpawnError(error);
    }

    this.proc = proc;
    if (this.options.delegationWorker) this.workerGroups.track(proc);
    proc.stdout?.on('data', (data: Buffer) => this.handleStdout(proc, data));
    proc.stderr?.on('data', (data: Buffer) => {
      if (proc !== this.proc) return;
      this.stderrTail = (this.stderrTail + data.toString()).slice(-STDERR_TAIL_LIMIT);
    });
    proc.stdin?.on('error', (error: Error) => {
      if (proc === this.proc && !this.stopping) {
        this.failAll(new Error(`Pi RPC stdin error: ${error.message}`));
      }
    });
    proc.on('error', (error) => {
      if (proc !== this.proc) return;
      this.proc = null;
      this.failAll(this.friendlySpawnError(error));
    });
    proc.on('close', (code, signal) => {
      if (proc !== this.proc) return;
      const leftover = this.decoder.end();
      if (leftover) this.stdoutBuffer += leftover;
      if (this.stdoutBuffer.length > 0) this.handleLine(this.stdoutBuffer.endsWith('\r') ? this.stdoutBuffer.slice(0, -1) : this.stdoutBuffer);
      this.stdoutBuffer = '';
      this.proc = null;
      if (!this.stopping) {
        const tail = this.stderrTail.trim().slice(-500);
        this.failAll(new Error(
          `Pi RPC process exited unexpectedly (${code ?? signal ?? 'unknown'})${tail ? `: ${tail}` : ''}`
        ));
      }
    });
  }

  private write(message: Record<string, unknown>): void {
    const stdin = this.proc?.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) {
      throw new Error('Pi RPC process is not running');
    }
    stdin.write(`${JSON.stringify(message)}\n`);
  }

  private handleStdout(proc: ChildProcess, data: Buffer): void {
    if (proc !== this.proc) return;
    this.stdoutBuffer += this.decoder.write(data);
    const { lines, rest } = consumeJsonl(this.stdoutBuffer);
    this.stdoutBuffer = rest;
    for (const line of lines) this.handleLine(line);
  }

  private handleLine(line: string): void {
    let message: Record<string, any>;
    try {
      message = JSON.parse(line) as Record<string, any>;
    } catch {
      return;
    }

    if (message.type === 'response') {
      const id = typeof message.id === 'string' ? message.id : undefined;
      const pending = id ? this.pending.get(id) : undefined;
      if (pending) {
        this.pending.delete(id!);
        clearTimeout(pending.timer);
        pending.resolve(message as PiRpcResponse);
        return;
      }
    }

    this.emit(message);
  }

  private emit(event: Record<string, any>): void {
    for (const handler of this.handlers) {
      try {
        handler(event);
      } catch (error) {
        console.error('[PiClient] Event handler failed:', error);
      }
    }
  }

  private failAll(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    this.emit({ type: 'client_disconnected', error: error.message });
  }

  private friendlySpawnError(error: unknown): Error {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('ENOENT')) {
      return new Error('Pi CLI (pi) is not installed or not found on PATH. Install it with `npm install -g --ignore-scripts @earendil-works/pi-coding-agent`, or use /backend to switch to another backend.');
    }
    return new Error(`Failed to start Pi RPC: ${message}`);
  }
}
