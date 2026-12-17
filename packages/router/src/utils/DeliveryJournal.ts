import { constants, promises as fs } from 'fs';
import path from 'path';

const events = new Set([
  'card_task_bound', 'card_attempt', 'card_delivery', 'card_failure_summary', 'card_hash_skips', 'card_content_recovery',
  'task_result_received', 'task_finalization_started', 'task_finalization_waiting',
  'task_finalization_failed', 'task_finalization_skipped', 'task_finalization_complete',
  'result_ack_send', 'task_resume_received', 'task_resume_failed', 'resume_card_created',
  'resume_card_reused', 'resume_ack_send', 'router_message_failed', 'stream_progress',
  'socket_close', 'socket_error', 'socket_heartbeat_timeout', 'registered_socket_removed',
]);
const values = {
  action: ['split', 'copy', 'text', 'isolate'],
  operation: ['create', 'update', 'finalize', 'tail-clear', 'controls'],
  status: ['success', 'failure', 'unknown'],
  state: ['running', 'completed', 'failed'],
  reason: ['previous_card_finalizing', 'previous_card_missing', 'no_previous_stream',
    'same_recovery_terminal_retry', 'existing_active_card'],
  stage: ['images', 'pending_update', 'route', 'inline_parent', 'card', 'fallback', 'registration'],
  category: ['AxiosError', 'TypeError', 'SyntaxError', 'Error', 'ECONNRESET', 'ETIMEDOUT',
    'ECONNREFUSED', 'ERR_BAD_REQUEST', 'ERR_BAD_RESPONSE'],
};

// Build an independent disk schema. Console diagnostics can contain additional
// structures, SDK trace identifiers and error details that must stay out of it.
function record(event: string, fields: Record<string, unknown>): string {
  const row: Record<string, unknown> = { at: Date.now(), event };
  for (const key of ['task', 'card']) {
    const value = fields[key];
    if (typeof value === 'string' && /^[a-f0-9]{24}$/.test(value)) row[key] = value;
  }
  for (const [key, allowed] of Object.entries(values)) {
    const value = fields[key];
    if (typeof value === 'string' && allowed.includes(value)) row[key] = value;
  }
  for (const key of ['connectionEpoch', 'sequence', 'index', 'count', 'code', 'elapsedMs', 'utf8Bytes',
    'httpStatus', 'apiCode', 'subCode', 'lastSuccessAt', 'firstAt', 'lastAt', 'frames', 'lastFrameAt']) {
    if (Number.isSafeInteger(fields[key])) row[key] = fields[key];
  }
  for (const key of ['success', 'acceptedLocally', 'duplicate', 'registered', 'pendingUpdate']) {
    if (typeof fields[key] === 'boolean') row[key] = fields[key];
  }
  return JSON.stringify(row) + '\n';
}

/** Single Router writer. Never delay a Feishu operation on disk IO. */
export class DeliveryJournal {
  private pending: string[] = [];
  private draining?: Promise<void>;
  private warned = false;
  private readonly file: string;

  constructor(directory: string, private readonly maxBytes = 4 * 1024 * 1024) {
    this.file = path.join(directory, 'delivery.jsonl');
  }

  write(event: string, fields: Record<string, unknown>): void {
    if (!events.has(event)) return;
    try {
      if (this.pending.length >= 512) return this.warn();
      this.pending.push(record(event, fields));
      this.draining ??= Promise.resolve().then(() => this.drain());
    } catch { this.warn(); }
  }

  async flush(): Promise<void> { await this.draining; }

  private warn(): void {
    if (this.warned) return;
    this.warned = true;
    try { console.warn('[DeliveryDiagnostics] Some local journal records were dropped.'); } catch { /* optional */ }
  }

  private async drain(): Promise<void> {
    try {
      while (this.pending.length) {
        const batch = this.pending.splice(0, 64).join('');
        const size = Buffer.byteLength(batch);
        if (size > this.maxBytes) { this.warn(); continue; }
        const current = await fs.lstat(this.file).catch(error => {
          if (error.code !== 'ENOENT') throw error;
          return undefined;
        });
        if (current && (!current.isFile() || current.nlink !== 1)) throw new Error('Invalid journal file.');
        if (current && current.size + size > this.maxBytes) await fs.rename(this.file, this.file + '.1');
        const handle = await fs.open(this.file, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT
          | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0), 0o600);
        try {
          const stat = await handle.stat();
          if (!stat.isFile() || stat.nlink !== 1 || stat.size + size > this.maxBytes) throw new Error('Invalid journal target.');
          await handle.writeFile(batch);
        } finally { await handle.close(); }
      }
    } catch {
      this.pending = [];
      this.warn();
    } finally { this.draining = undefined; }
  }
}
