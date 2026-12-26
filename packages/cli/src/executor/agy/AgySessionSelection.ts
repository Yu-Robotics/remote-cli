import fs, { constants } from 'fs';
import path from 'path';
import { isWorkerLaneExecutorId, type DelegatedWorkerLane } from '../../delegation/DelegatedWorkerSessionStore';
import { createHash, randomUUID } from 'crypto';
import { syncDirectory } from '../../delegation/OwnershipRuntime';
import { readAgyMetadata, verifyAgyDeletionTarget, type AgyDeletionTarget } from '../../delegation/AgySessionDeletion';
import { historyIdentity } from '../../delegation/NativeHistoryFiles';

export const agyOwnershipReview = 'Keep this thread and ask the device operator to inspect AGY ownership. Use /thread list to choose another thread if needed.';
export const agySavedSelectionDeletion = 'AGY ACP host retirement is unconfirmed. To delete the thread, run /clear in the target thread to reset its conversation and archive its AGY selection, then retry /thread delete <name>.';

const AGY_SESSION_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const MAX_POINTER_BYTES = 65536n;

export interface AgySessionPointerData {
  id: string;
  transport?: unknown;
  [key: string]: unknown;
}

export type AgySessionPointerResult =
  | { kind: 'absent'; danglingSymlink?: boolean }
  | { kind: 'valid'; pointer: AgySessionPointerData; canonical: boolean }
  | { kind: 'corrupt'; quarantinedPath: string };

/** Preflight for an explicit pointer reset, including when AGY is inactive.
 * Missing ownership is never permission to resume or erase native history. */
function present(file: string): boolean {
  try { fs.lstatSync(file); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
}

function hasCorruptPointerSidecar(pointer: string): boolean {
  const parent = path.dirname(pointer);
  const prefix = path.basename(pointer) + '.corrupt-';
  try {
    return fs.readdirSync(parent).some(name => name.startsWith(prefix));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function isValidAgyPointerObject(value: unknown): value is AgySessionPointerData {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return typeof record.id === 'string' && AGY_SESSION_ID_RE.test(record.id);
}

/**
 * Shared AGY pointer loader.
 *
 * Preserves pre-R1 read/admission semantics for valid regular files, symlinks
 * to regular files, hardlinks, oversized valid JSON (>64 KiB), and dangling
 * symlinks (treated as absent) while reporting `canonical` so physical native
 * erasure checks remain strictly restricted to canonical regular files <=64 KiB
 * with nlink === 1.
 *
 * Distinguishes ENOENT (absent), parse/schema corruption (atomically renamed
 * aside at the pointer entry itself to `<pointer>.corrupt-<timestamp>-<id>`
 * without modifying symlink targets), and OS I/O or permission errors such as
 * EACCES/EIO (always rethrown without mutating disk).
 */
export function loadAgySessionPointer(pointer: string): AgySessionPointerResult {
  let stat: fs.BigIntStats;
  try {
    stat = fs.lstatSync(pointer, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'absent' };
    throw error;
  }

  const isSymlink = stat.isSymbolicLink();
  const parent = path.dirname(pointer);
  const canonicalParent = fs.realpathSync(parent);
  let canonical = false;

  if (isSymlink) {
    let targetStat: fs.BigIntStats;
    try {
      targetStat = fs.statSync(pointer, { bigint: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { kind: 'absent', danglingSymlink: true };
      }
      throw error;
    }
    if (!targetStat.isFile()) {
      throw new Error('Unsafe AGY session pointer.');
    }
  } else {
    if (!stat.isFile()) {
      throw new Error('Unsafe AGY session pointer.');
    }
    const canonicalPointer = fs.realpathSync(pointer);
    canonical = stat.nlink === 1n
      && stat.size <= MAX_POINTER_BYTES
      && canonicalPointer === path.join(canonicalParent, path.basename(pointer));
  }

  let raw: string;
  let fd: number;
  try {
    const flags = isSymlink ? constants.O_RDONLY : (constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    fd = fs.openSync(pointer, flags);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return isSymlink ? { kind: 'absent', danglingSymlink: true } : { kind: 'absent' };
    }
    throw error;
  }
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile()) {
      throw new Error('Unsafe AGY session pointer.');
    }
    if (canonical && (opened.dev !== stat.dev || opened.ino !== stat.ino)) {
      throw new Error('AGY session pointer changed during read.');
    }
    raw = fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }

  try {
    const parsed: unknown = JSON.parse(raw);
    if (isValidAgyPointerObject(parsed)) {
      return { kind: 'valid', pointer: parsed, canonical };
    }
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }

  const quarantinedPath = `${pointer}.corrupt-${Date.now()}-${randomUUID().slice(0, 8)}`;
  fs.renameSync(pointer, quarantinedPath);
  if (process.platform !== 'win32' && !isSymlink) {
    const qfd = fs.openSync(quarantinedPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try { fs.fsyncSync(qfd); } finally { fs.closeSync(qfd); }
  }
  syncDirectory(canonicalParent);
  return { kind: 'corrupt', quarantinedPath };
}

/** Bind a clean exit to the original SQLite files and hook transcript. A changed
 * or redirected native store cannot inherit the previous process's proof. */
export function agyHostScheduleHistory(home: string, session: string, beforeFirstPrompt = false): string {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(session)) throw new Error('Invalid AGY checkpoint session.');
  const root = path.join(fs.realpathSync(home), '.gemini', 'antigravity-cli');
  const database = path.join(root, 'conversations', session + '.db');
  const transcript = path.join(root, 'brain', session, '.system_generated', 'logs', 'transcript_full.jsonl');
  const fingerprint = createHash('sha256');
  for (const file of [database, transcript, database + '-wal', database + '-shm', database + '-journal']) {
    if (file !== database && (file !== transcript || beforeFirstPrompt) && !present(file)) { fingerprint.update('absent\n'); continue; }
    const stat = fs.lstatSync(file, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || fs.realpathSync(file) !== file) throw new Error('AGY checkpoint history is redirected.');
    if (beforeFirstPrompt && file === transcript && stat.size !== 0n) throw new Error('AGY settings-only session already has a transcript.');
    fingerprint.update([stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join('/') + '\n');
  }
  return fingerprint.digest('hex');
}
/** Keep old recovery records as evidence without making them an execution lock.
 * Call only after live retirement or while holding the native HOME lease. */
export function archiveAgyRecoveryRecords(pointer: string): void {
  const records = ['.allocation-unconfirmed', '.checkpoint.lock', '.native-schedules']
    .map(suffix => pointer + suffix).filter(present);
  archiveRecords(pointer, records);
}

function archiveRecords(pointer: string, records: string[], batchName?: string): void {
  if (!records.length) return;
  const parent = path.dirname(pointer);
  if (fs.realpathSync(parent) !== parent) throw new Error('AGY recovery directory is redirected.');
  const archive = pointer + '.recovery-records';
  fs.mkdirSync(archive, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(archive).isDirectory() || fs.realpathSync(archive) !== archive) throw new Error('AGY recovery archive is redirected.');
  const batch = path.join(archive, batchName ?? randomUUID());
  if (!batchName || !present(batch)) fs.mkdirSync(batch, { mode: 0o700 });
  else if (!fs.lstatSync(batch).isDirectory() || fs.realpathSync(batch) !== batch || fs.readdirSync(batch).length) {
    throw new Error('AGY recovery archive batch is not empty or is redirected.');
  }
  syncDirectory(archive); syncDirectory(parent);
  for (const record of records) {
    fs.renameSync(record, path.join(batch, path.basename(record)));
    syncDirectory(batch); syncDirectory(parent);
  }
}

async function verifyWorkerFiles(target: AgyDeletionTarget, detached: boolean): Promise<void> {
  await verifyAgyDeletionTarget(target, detached, false, true);
  const database = await historyIdentity(target.createdFile.path, 'file');
  if (database.dev !== target.createdFile.dev || database.ino !== target.createdFile.ino) throw new Error('AGY database identity changed.');
}

async function detachedWorkerSelection(target: AgyDeletionTarget): Promise<'missing' | 'verified'> {
  const file = detachedSelectionFile(target.pointer, target.sessionId);
  if (present(path.dirname(file))) await historyIdentity(path.dirname(file), 'directory');
  if (present(file + '.tmp')) throw new Error('AGY selection archive is incomplete.');
  if (!present(file)) return 'missing';
  const saved = JSON.parse((await readAgyMetadata(file, 1024 * 1024)).toString('utf8'));
  if (saved?.retirement !== 'unconfirmed' || saved.session?.transport !== 'acp' || saved.session.adopted
    || saved.session.id !== target.sessionId
    || createHash('sha256').update(JSON.stringify(saved.session)).digest('hex') !== target.pointerHash) {
    throw new Error('AGY detached selection changed.');
  }
  return 'verified';
}

const workerProofRefusal = 'AGY worker clear could not verify the saved continuation proof. Original history was retained. '
  + 'Ask the device operator to inspect the AGY worker before retrying.';

function assertNoPendingWorkerRecords(pointer: string): void {
  if (hasCorruptPointerSidecar(pointer)
    || ['.allocation-unconfirmed', '.checkpoint.lock', '.native-schedules'].some(suffix => present(pointer + suffix))) {
    throw new Error(workerProofRefusal);
  }
}

function workerClearProof(raw: Buffer, generation: number) {
  const proof = JSON.parse(raw.toString('utf8'));
  if (!proof || typeof proof.sessionId !== 'string' || !AGY_SESSION_ID_RE.test(proof.sessionId)
    || !['hook-denial-v1', 'hook-denial-v2', 'worker-abort-v1'].includes(proof.policy)
    || typeof proof.closed !== 'boolean' || typeof proof.settled !== 'boolean'
    || (proof.claim !== undefined || proof.recoveredGeneration !== undefined)
      && (typeof proof.claim !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(proof.claim))
    || proof.recoveredGeneration !== undefined && (!Number.isSafeInteger(proof.recoveredGeneration)
      || proof.recoveredGeneration < 1 || proof.recoveredGeneration > generation)) throw new Error(workerProofRefusal);
  return proof;
}

async function selectedWorker(pointer: string, sessionId: string, target?: AgyDeletionTarget): Promise<AgySessionPointerData> {
  const bytes = await readAgyMetadata(pointer, Number(MAX_POINTER_BYTES));
  const session = JSON.parse(bytes.toString('utf8'));
  if (session?.transport !== 'acp' || session.id !== sessionId || session.adopted
    || target && createHash('sha256').update(bytes).digest('hex') !== target.pointerHash) throw new Error(workerProofRefusal);
  return session;
}

/** Only an explicit Worker Clear with exact current exit may retire a selection
 * with older unconfirmed writers. Never grant recovery or erasure authority. */
export async function retireSelectedAgyWorker(lane: DelegatedWorkerLane, home: string): Promise<void> {
  const current = lane.contextGeneration ?? 0;
  const target = lane.nativeSession;
  const pointer = path.join(home, '.remote-cli', 'agy-sessions', lane.executorThreadId + '.json');
  const policy = pointer + '.worker-policy';
  const refused = new Error(workerProofRefusal);
  try {
    if (lane.backend !== 'agy' || lane.state !== 'dirty' || !lane.contextResetPending || !lane.nativeHistoryExitUnconfirmed
      || lane.shutdownConfirmedGeneration !== current || lane.nativeGroupExitGeneration !== current
      || lane.nativeMaintenanceExitUnconfirmed || lane.nativeSessionConflict || lane.nativeDeleteRequested
      || lane.contextRetired || lane.workspaceDiscarded || lane.cleanupPending
      || target?.backend !== 'agy' || target.executorThreadId !== lane.executorThreadId || target.pointer !== pointer
      || lane.initializedPrompt && lane.initializedPrompt.sessionId !== target.sessionId) throw refused;
    assertNoPendingWorkerRecords(pointer);
    // A retry after archiving must prove the same generation's closed policy,
    // even if the pointer was detached before lane persistence failed.
    const batch = 'worker-clear-' + current;
    const live = present(policy);
    const selected = present(pointer);
    const archived = path.join(pointer + '.recovery-records', batch, path.basename(policy));
    const raw = await readAgyMetadata(live ? policy : archived, Number(MAX_POINTER_BYTES));
    const proof = workerClearProof(raw, current);
    if (!proof.closed || proof.sessionId !== target.sessionId || live && !selected) throw refused;
    await verifyWorkerFiles(target, !selected);
    const detached = await detachedWorkerSelection(target);
    if (live && detached === 'verified' || !selected && detached !== 'verified') throw refused;
    const checkpoint = pointer + '.checkpoint';
    const legacy = selected && detached === 'missing' && present(checkpoint)
      ? { legacyCheckpoint: (await readAgyMetadata(checkpoint, Number(MAX_POINTER_BYTES))).toString('utf8') } : {};
    if (!(await readAgyMetadata(live ? policy : archived, Number(MAX_POINTER_BYTES))).equals(raw)) throw refused;
    const session = selected && await selectedWorker(pointer, target.sessionId, target);
    if (present(pointer) !== selected || present(policy) !== live) throw refused;
    assertNoPendingWorkerRecords(pointer);
    if (live) archiveRecords(pointer, [policy], batch);
    if (session) {
      if (detached === 'missing') archiveDetachedSelection(pointer, session, legacy);
      // Recheck both archives, database ownership and the live pointer after
      // writing. A replacement must survive even a retry after restart.
      if (await detachedWorkerSelection(target) !== 'verified'
        || !(await readAgyMetadata(archived, Number(MAX_POINTER_BYTES))).equals(raw)) throw refused;
      await verifyWorkerFiles(target, false);
      await selectedWorker(pointer, target.sessionId, target);
      if (present(policy)) throw refused;
      assertNoPendingWorkerRecords(pointer);
      fs.unlinkSync(pointer);
      syncDirectory(path.dirname(pointer));
    }
  } catch {
    throw refused;
  }
}

/** A missing allocation receipt never authorizes starting or modifying that
 * worker. A different ready worker must already own a verified conversation. */
export async function verifiedAgyWorkerPeer(lane: DelegatedWorkerLane, pointer: string): Promise<boolean> {
  const target = lane.nativeSession;
  const current = lane.contextGeneration ?? 0;
  if (lane.backend !== 'agy' || lane.state !== 'ready' || !lane.pooled || lane.contextResetPending || lane.cleanupPending
    || lane.nativeHistoryExitUnconfirmed || lane.nativeMaintenanceExitUnconfirmed || lane.nativeSessionConflict
    || lane.nativeDeleteRequested || lane.contextRetired || lane.workspaceDiscarded
    || lane.nativeGroupExitGeneration !== current || lane.shutdownConfirmedGeneration !== current
    || target?.backend !== 'agy' || target.executorThreadId !== lane.executorThreadId || target.pointer !== pointer) return false;
  try {
    assertNoPendingWorkerRecords(pointer);
    const proof = workerClearProof(await readAgyMetadata(pointer + '.worker-policy', Number(MAX_POINTER_BYTES)), current);
    if (!proof.closed || proof.policy === 'hook-denial-v1' || proof.sessionId !== target.sessionId) return false;
    await verifyWorkerFiles(target, false);
    return (await selectedWorker(pointer, target.sessionId, target)).retired === false;
  } catch { return false; }
}

/** Only a persisted Worker clear may disconnect a continuation proof. Normal
 * ACP startup also archives recovery records and must keep this file live.
 * A pool hold leaves the original files untouched and never authorizes reuse. */
export async function archiveClearedAgyWorkerPolicy(lane: DelegatedWorkerLane, pointer: string,
  action: 'clear' | 'repair' | 'pool'): Promise<'peer-only' | 'verified-peer-only' | 'independent' | undefined> {
  const policy = pointer + '.worker-policy';
  const current = lane.contextGeneration ?? 0;
  const cleared = lane.lastClearedGeneration !== undefined && lane.lastClearedGeneration < current
    && !lane.nativeSession && !lane.initializedPrompt;
  const authorized = action === 'clear' ? lane.state === 'dirty' && lane.contextResetPending
    : cleared && lane.state === 'ready' && !lane.contextResetPending && !lane.cleanupPending;
  const refused = new Error(workerProofRefusal);
  try {
    const live = present(policy);
    const selected = present(pointer);
    if (action !== 'clear' && selected) {
      // Never reset a later selection based on a stale card. A restored
      // pointer to the cleared conversation cannot authorize its reuse.
      const session = JSON.parse((await readAgyMetadata(pointer, Number(MAX_POINTER_BYTES))).toString('utf8'));
      if (lane.nativeHistoryExitUnconfirmed || lane.nativeMaintenanceExitUnconfirmed || lane.nativeSessionConflict
        || !isValidAgyPointerObject(session) || session.adopted || lane.nativeSessionHistory?.some(target => target.sessionId === session.id)
        || live && workerClearProof(await readAgyMetadata(policy, Number(MAX_POINTER_BYTES)), current).sessionId !== session.id) throw refused;
      return;
    }
    const pool = action === 'pool' && lane.pooled === true;
    if (pool && lane.nativeSessionConflict && !live) {
      // Clear succeeded, then a later session/new never returned an identity.
      // Keep that allocation fenced and preserve its evidence byte for byte.
      const target = lane.nativeSessionHistory?.at(-1);
      if (!authorized || lane.backend !== 'agy' || !isWorkerLaneExecutorId(lane.executorThreadId)
        || lane.nativeMaintenanceExitUnconfirmed || lane.nativeHistoryExitUnconfirmed || lane.nativeDeleteRequested
        || lane.contextRetired || lane.workspaceDiscarded || lane.shutdownConfirmedGeneration !== current
        || lane.nativeGroupExitGeneration !== current || target?.backend !== 'agy'
        || target.executorThreadId !== lane.executorThreadId || target.pointer !== pointer) throw refused;
      await verifyWorkerFiles(target, true);
      if (await detachedWorkerSelection(target) !== 'verified') throw refused;
      const marker = await readAgyMetadata(pointer + '.allocation-unconfirmed', 128);
      if (!marker.equals(Buffer.from(JSON.stringify({ kind: 'agy-acp-allocation' }))) || hasCorruptPointerSidecar(pointer)
        || [pointer, policy, pointer + '.checkpoint', pointer + '.checkpoint.lock', pointer + '.native-schedules'].some(present)) throw refused;
      return 'verified-peer-only';
    }
    if (!live && (!pool || !lane.nativeSessionHistory?.length && !lane.nativeHistoryExitUnconfirmed)) return;
    if (!authorized || lane.backend !== 'agy' || !isWorkerLaneExecutorId(lane.executorThreadId)
      || path.basename(pointer) !== lane.executorThreadId + '.json' || lane.nativeMaintenanceExitUnconfirmed
      || lane.nativeSessionConflict || lane.nativeDeleteRequested || lane.contextRetired || lane.workspaceDiscarded) throw refused;
    if (pool) assertNoPendingWorkerRecords(pointer);
    if (lane.nativeGroupExitGeneration !== current || lane.nativeHistoryExitUnconfirmed) {
      if (pool) return 'peer-only';
      throw refused;
    }
    if (!live) return;

    const raw = await readAgyMetadata(policy, Number(MAX_POINTER_BYTES));
    const proof = workerClearProof(raw, !selected && cleared ? lane.lastClearedGeneration! : current);
    // An interrupted clear still owns nativeSession. A completed pre-fix
    // clear moved that same receipt to history, even if later retries failed.
    const target = lane.nativeSession ?? (!selected && cleared ? lane.nativeSessionHistory?.at(-1) : undefined);
    if (target && (target.backend !== 'agy' || target.executorThreadId !== lane.executorThreadId
      || target.pointer !== pointer || target.sessionId !== proof.sessionId)) throw refused;
    let hold = false;
    if (selected) {
      await selectedWorker(pointer, proof.sessionId, target);
    } else {
      if (target?.backend !== 'agy' || !proof.closed) throw refused;
      await verifyWorkerFiles(target, true);
      // A missing archive or obsolete detached policy is never repair authority.
      hold = await detachedWorkerSelection(target) === 'missing' || proof.policy === 'hook-denial-v1';
      if (hold && !pool) throw refused;
    }
    if (!(await readAgyMetadata(policy, Number(MAX_POINTER_BYTES))).equals(raw) || present(pointer) !== selected) throw refused;
    if (hold) {
      assertNoPendingWorkerRecords(pointer);
      return 'independent';
    }
    // Move the proof first. A failed detach leaves the lane pending and the
    // original pointer available to finish the same clear after restart.
    archiveRecords(pointer, [policy]);
  } catch {
    // Filesystem and JSON exceptions can contain native paths or history.
    throw refused;
  }
}

export function assertAgyHistoryDeletable(pointer: string): void {
  if (present(pointer + '.recovery-records')) throw new Error('AGY archived recovery evidence must be retained before native data erasure.');
  if (present(pointer + '.allocation-unconfirmed')) throw new Error('AGY allocation ownership is unconfirmed; retained evidence cannot be discarded.');
  if (present(pointer + '.checkpoint.lock')) throw new Error('AGY checkpoint transition is unconfirmed; retained state cannot be discarded.');
  if (present(pointer + '.native-schedules')) throw new Error('AGY native schedule ownership remains; keep the original selection and use a new thread.');
}

function detachedSelectionFile(pointer: string, id: string): string {
  return path.join(pointer + '.detached-acp', createHash('sha256').update(id).digest('hex') + '.json');
}

/** Archive an unconfirmed ACP selection before unlinking it. Returns false for
 * legacy, absent, or newly quarantined corrupt pointers. Never edits native history. */
export function detachAgySelection(pointer: string): boolean {
  archiveAgyRecoveryRecords(pointer);
  const loaded = loadAgySessionPointer(pointer);
  if (loaded.kind !== 'valid') return false;
  const session = loaded.pointer;
  if (session.transport !== 'acp') return false;
  archiveDetachedSelection(pointer, session);
  // A crash before unlink retains the refused pointer; afterwards the archive
  // keeps the unresolved data-erasure obligation across fresh sessions/restarts.
  fs.unlinkSync(pointer); syncDirectory(path.dirname(pointer));
  return true;
}

function archiveDetachedSelection(pointer: string, session: AgySessionPointerData, verified?: { legacyCheckpoint?: string }): void {
  const archive = pointer + '.detached-acp';
  fs.mkdirSync(archive, { recursive: true, mode: 0o700 });
  const file = detachedSelectionFile(pointer, session.id), temporary = file + '.tmp';
  if (verified && (fs.realpathSync(archive) !== archive || present(file))) throw new Error(workerProofRefusal);
  const evidence = { session, retirement: 'unconfirmed',
    ...(verified ?? (fs.existsSync(pointer + '.checkpoint') ? { legacyCheckpoint: fs.readFileSync(pointer + '.checkpoint', 'utf8') } : {})) };
  const fd = fs.openSync(temporary, verified ? 'wx' : 'w', 0o600);
  try { fs.writeFileSync(fd, JSON.stringify(evidence)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(temporary, file);
  syncDirectory(archive); syncDirectory(path.dirname(archive));
}

function hasAgyLaneHomeContent(home: string, executorThreadId: string): boolean {
  const laneHome = path.join(home, '.remote-cli', 'agy-homes', executorThreadId);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(laneHome);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    return true;
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) return true;
  try {
    return fs.readdirSync(laneHome).length > 0;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    return true;
  }
}

/**
 * Determine whether an AGY worker lane's native files must be retained intact
 * during parent logical thread deletion instead of erased.
 *
 * Observational filesystem errors (such as EACCES or EIO) fail safe by
 * returning true (retain) rather than erasing files or introducing a new
 * control block.
 */
export function shouldRetainAgyWorkerLaneFiles(lane: DelegatedWorkerLane, home: string): boolean {
  if (!isWorkerLaneExecutorId(lane.executorThreadId)) return true;
  if (lane.nativeHistoryExitUnconfirmed || lane.nativeMaintenanceExitUnconfirmed || lane.nativeSessionConflict) {
    return true;
  }
  try {
    const pointer = path.join(home, '.remote-cli', 'agy-sessions', lane.executorThreadId + '.json');
    for (const suffix of ['.recovery-records', '.allocation-unconfirmed', '.checkpoint.lock', '.native-schedules', '.detached-acp']) {
      if (present(pointer + suffix)) return true;
    }
    if (hasCorruptPointerSidecar(pointer)) return true;
    if (lane.nativeGroupExitGeneration !== (lane.contextGeneration ?? 0) && hasAgyLaneHomeContent(home, lane.executorThreadId)) {
      return true;
    }
    let stat: fs.BigIntStats;
    try {
      stat = fs.lstatSync(pointer, { bigint: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      return true;
    }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n || stat.size > MAX_POINTER_BYTES) {
      return true;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(pointer, 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      return true;
    }
    if (!isValidAgyPointerObject(parsed)) return true;
    if (parsed.transport === 'acp' && (lane.nativeGroupExitGeneration !== (lane.contextGeneration ?? 0)
      || lane.nativeSession?.backend !== 'agy' || lane.nativeSession.sessionId !== parsed.id
      || lane.nativeSession.executorThreadId !== lane.executorThreadId || lane.nativeSession.pointer !== pointer)) {
      return true;
    }
    return false;
  } catch {
    return true;
  }
}

/** Validate AGY worker lane identity for logical parent-thread deletion.
 * Retained recovery/detached/conflict files are preserved on disk rather than
 * blocking logical deletion of the parent thread. */
export function assertAgyWorkerLaneDeletable(lane: DelegatedWorkerLane): void {
  if (!isWorkerLaneExecutorId(lane.executorThreadId)) throw new Error('Invalid AGY worker lane identity.');
}
