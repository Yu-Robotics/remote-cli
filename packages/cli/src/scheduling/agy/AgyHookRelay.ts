import * as fs from 'fs/promises';
import path from 'path';
import http from 'http';
import { isDeepStrictEqual } from 'util';
import { randomBytes, timingSafeEqual } from 'crypto';
import { checkTranscriptSize, readTranscriptChunks, transcriptLimitMessage, type TranscriptRecord } from './transcript';
import { openVerifiedFile } from '../../output/OutputSnapshots';
import { ownAgyHooks, type AgyHookLease } from './AgyHookOwnership';
import type { HookDecision, HookPayload } from './AgySessionSchedules';

export const AGY_HOOK_EVENTS = ['SessionStart', 'PreInvocation', 'PreToolUse', 'PostToolUse', 'PostInvocation', 'Stop'] as const;
const MAX_BODY = 256 * 1024;
const DIAGNOSTIC_LABEL = '[AgyHookRelay] Authenticated hook failure';
type HookEvent = (typeof AGY_HOOK_EVENTS)[number];
type FailureStage = 'body-overflow' | 'request-read' | 'json-parse' | 'envelope-validation'
  | 'transcript-read' | 'accept-callback' | 'response-encode';
const SAFE_ERROR_CODES = ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP', 'EISDIR', 'EIO',
  'ECONNRESET', 'ERR_STREAM_PREMATURE_CLOSE'] as const;
type FailureCode = (typeof SAFE_ERROR_CODES)[number]
  | 'body-limit' | 'request-read-failed' | 'invalid-json' | 'invalid-envelope'
  | 'invalid-transcript' | 'transcript-json' | 'transcript-location' | 'transcript-changed' | 'transcript-read-failed'
  | 'transcript-limit-snapshot' | 'transcript-limit-record' | 'transcript-limit-records' | 'transcript-limit'
  | 'accept-callback-failed' | 'response-encode-failed';
const TRANSCRIPT_ERRORS = new Map<string, FailureCode>([
  ['Unsupported AGY transcript schema.', 'invalid-transcript'],
  ['AGY transcript locator mismatch.', 'transcript-location'],
  ['AGY transcript symlink is not allowed.', 'transcript-location'],
  ['AGY transcript is not canonical.', 'transcript-location'],
  ['Output changed during snapshot.', 'transcript-changed'],
  ['Output scope changed.', 'transcript-changed'],
  ['Output root changed.', 'transcript-changed'],
]);

async function readTranscriptContents(expected: string, current: () => boolean, mode: 'strict' | 'live' | 'unprompted' = 'strict'): Promise<TranscriptRecord[]> {
  const file = openVerifiedFile(expected, current, checkTranscriptSize,
    mode === 'live' ? { verifyLineAppendOnce: true } : mode === 'unprompted' ? { allowEmpty: true } : undefined);
  try {
    return await readTranscriptChunks(file.chunks());
  } finally { file.close(); }
}

/** Read a saved session through the same bounded, no-follow native reader as the hook. */
export async function readAgyScheduleTranscript(home: string, session: string): Promise<TranscriptRecord[]> {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(session)) throw new Error('Invalid AGY transcript session.');
  const expected = path.join(await fs.realpath(home), '.gemini', 'antigravity-cli', 'brain', session, '.system_generated', 'logs', 'transcript_full.jsonl');
  if (await fs.realpath(expected) !== expected) throw new Error('AGY transcript is not canonical.');
  return readTranscriptContents(expected, () => true);
}

/** Event-triggered, authenticated loopback IO. This is not a filesystem watcher
 * or a scheduler. Never reads a locator outside the exact bound native session. */
export class AgyHookRelay {
  private readonly token = randomBytes(32).toString('hex');
  private readonly server = http.createServer((request, response) => { void this.receive(request, response); });
  private readonly diagnosed = new Set<string>();
  private session?: string;
  private chain: Promise<unknown> = Promise.resolve();
  private root = '';
  private closed = false;
  constructor(private readonly home: string,
    private readonly accept: (event: string, payload: HookPayload, records: TranscriptRecord[]) => HookDecision,
    private readonly fault: (limit?: string) => void) {
    this.server.requestTimeout = 5000; this.server.headersTimeout = 5000;
    this.server.maxConnections = 16;
  }
  async start(): Promise<{ url: string; token: string }> {
    this.root = await fs.realpath(this.home);
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject); this.server.listen(0, '127.0.0.1', () => { this.server.off('error', reject); resolve(); });
    });
    const address = this.server.address();
    if (!address || typeof address === 'string') throw new Error('AGY hook listener unavailable.');
    return { url: `http://127.0.0.1:${address.port}/hook`, token: this.token };
  }
  bindSession(session: string): void {
    if (this.session || !/^[a-zA-Z0-9_-]{1,128}$/.test(session)) throw new Error('AGY relay session cannot be rebound.');
    this.session = session;
  }
  async close(): Promise<void> {
    this.closed = true;
    this.server.closeAllConnections();
    await new Promise<void>(resolve => this.server.close(() => resolve()));
    await this.chain;
  }
  /** Only a worker whose initial setup failed before any prompt may lack its first row. */
  readCheckpointTranscript(session = this.session, unpromptedWorker = false): Promise<TranscriptRecord[]> {
    if (!session || !/^[a-zA-Z0-9_-]{1,128}$/.test(session)) throw new Error('Invalid AGY transcript session.');
    return this.read(this.transcriptPath(session), unpromptedWorker ? 'unprompted' : 'Stop', session);
  }
  /** After group exit, confirm the native transcript still matches the last authenticated hook. */
  async confirmsTerminal(records: TranscriptRecord[]): Promise<boolean> {
    await this.chain;
    try {
      return records.length > 0 && isDeepStrictEqual(await this.read(this.transcriptPath(), 'Stop'), records);
    } catch { return false; }
  }
  private transcriptPath(session = this.session): string {
    return path.join(this.root, '.gemini', 'antigravity-cli', 'brain', session!, '.system_generated', 'logs', 'transcript_full.jsonl');
  }
  private async receive(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    const authorization = request.headers.authorization ?? '';
    const expected = `Bearer ${this.token}`;
    if (this.closed || request.method !== 'POST' || request.url !== '/hook' || Buffer.byteLength(authorization) !== Buffer.byteLength(expected)
      || !timingSafeEqual(Buffer.from(authorization), Buffer.from(expected))) { response.writeHead(403).end(); return; }
    let stage: FailureStage = 'request-read';
    let event: HookEvent | undefined;
    try {
      const chunks: Buffer[] = []; let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        if (size > MAX_BODY) {
          response.writeHead(413).end(); request.destroy(); this.fault();
          this.diagnose('body-overflow', 413, undefined, 'body-limit');
          return;
        }
        chunks.push(chunk);
      }
      stage = 'json-parse';
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      stage = 'envelope-validation';
      const hookEvent = AGY_HOOK_EVENTS.find(name => name === body?.event);
      event = hookEvent;
      const payload = body?.payload;
      const session = this.session;
      if (!hookEvent || !payload || typeof payload !== 'object'
        || !session || payload.conversationId !== session) throw new Error('Invalid AGY hook envelope.');
      const live = () => !this.closed && this.session === session && !request.aborted
        && !response.destroyed && !response.socket?.destroyed;
      const next = this.chain.then(async () => {
        stage = 'transcript-read';
        if (!live()) throw new Error('AGY hook is no longer active.');
        const records = await this.read(payload.transcriptPath, hookEvent, session, live);
        if (!live()) throw new Error('AGY hook is no longer active.');
        stage = 'accept-callback';
        return this.accept(hookEvent, payload, records);
      });
      this.chain = next.catch(() => {});
      const result = await next;
      stage = 'response-encode';
      const encoded = JSON.stringify(result);
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(encoded);
    } catch (error) {
      this.fault(transcriptLimitMessage(error));
      this.diagnose(stage, 409, event, this.classifyFailure(stage, error));
      response.writeHead(409).end();
    }
  }
  private classifyFailure(stage: FailureStage, error: unknown): FailureCode {
    if (stage === 'json-parse') return 'invalid-json';
    if (stage === 'envelope-validation') return 'invalid-envelope';
    if (stage === 'response-encode') return 'response-encode-failed';
    try {
      const limit = transcriptLimitMessage(error);
      if (limit === 'AGY transcript exceeds the 64 MiB snapshot limit.') return 'transcript-limit-snapshot';
      if (limit === 'AGY transcript exceeds the 8 MiB record limit.') return 'transcript-limit-record';
      if (limit === 'AGY transcript exceeds the 20,000 record count limit.') return 'transcript-limit-records';
      if (limit !== undefined) return 'transcript-limit';
      if (typeof error === 'object' && error !== null) {
        // Never invoke exception getters or copy arbitrary values into a log.
        const code = Object.getOwnPropertyDescriptor(error, 'code')?.value;
        const known = SAFE_ERROR_CODES.find(candidate => candidate === code);
        if (known) return known;
        if (stage === 'transcript-read') {
          if (error instanceof SyntaxError) return 'transcript-json';
          const message = Object.getOwnPropertyDescriptor(error, 'message')?.value;
          return TRANSCRIPT_ERRORS.get(message) ?? 'transcript-read-failed';
        }
      }
    } catch { /* Diagnostics ignore hostile error objects. */ }
    if (stage === 'transcript-read') return 'transcript-read-failed';
    if (stage === 'accept-callback') return 'accept-callback-failed';
    return 'request-read-failed';
  }
  private diagnose(stage: FailureStage, status: 409 | 413, event: HookEvent | undefined, code: FailureCode): void {
    const key = `${stage}:${status}:${event ?? ''}:${code}`;
    if (this.diagnosed.has(key)) return;
    this.diagnosed.add(key);
    try {
      console.warn(DIAGNOSTIC_LABEL, { stage, status, ...(event ? { event } : {}), code });
    } catch { /* Diagnostics must never change fence or response behavior. */ }
  }
  private async read(locator: unknown, event: string, session = this.session, live?: () => boolean): Promise<TranscriptRecord[]> {
    const expected = this.transcriptPath(session);
    if (typeof locator !== 'string' || path.resolve(locator) !== expected) throw new Error('AGY transcript locator mismatch.');
    // Check every component, not just the basename. Refuse shared/redirected brain
    // paths even if the caller supplied a plausible conversation name.
    let current = this.root;
    for (const part of path.relative(this.root, expected).split(path.sep)) {
      current = path.join(current, part);
      try { if ((await fs.lstat(current)).isSymbolicLink()) throw new Error('AGY transcript symlink is not allowed.'); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT' && (event === 'SessionStart' || event === 'unprompted')) return [];
        throw error;
      }
    }
    if (await fs.realpath(expected) !== expected) throw new Error('AGY transcript is not canonical.');
    // Reuse the existing portable handle-relative no-follow reader, including
    // ancestor revalidation and native size/mtime checks. No path-read fallback
    // when the platform helper is missing. A replaced directory cannot redirect
    // the read after the locator check above.
    // Checkpoint and terminal reads share this path, but only authenticated live hooks may follow an append.
    return readTranscriptContents(expected, live ?? (() => !this.closed), live ? 'live' : event === 'unprompted' ? 'unprompted' : 'strict');
  }
}

/** Install one durably owned per-HOME overlay; never overwrite an unknown owner. */
export async function installAgyScheduleHooks(home: string, descriptor: { url: string; token: string }): Promise<AgyHookLease> {
  return ownAgyHooks(home, privateDir => {
    const endpointFile = path.join(privateDir, 'relay.json');
    // The descriptor belongs only to this overlay and contains no user credential.
    require('fs').writeFileSync(endpointFile, JSON.stringify(descriptor), { mode: 0o600, flag: 'wx' });
    const helper = path.join(__dirname, 'hookClient.js');
    const quote = (value: string) => {
      if (/[\r\n"`$%!]/.test(value)) throw new Error('AGY hook executable path cannot be safely quoted.');
      return `"${value}"`;
    };
    const group: Record<string, unknown> = { enabled: true };
    for (const event of AGY_HOOK_EVENTS) {
      const handler = { type: 'command', command: [process.execPath, helper, endpointFile, event].map(quote).join(' '), timeout: 10 };
      group[event] = event === 'PreToolUse' || event === 'PostToolUse' ? [{ matcher: '.*', hooks: [handler] }] : [handler];
    }
    return group;
  });
}
