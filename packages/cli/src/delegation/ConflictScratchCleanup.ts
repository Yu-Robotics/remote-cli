import fs from 'fs/promises';
import path from 'path';
import { cleanupDigest, cleanupStagingBase, recoverCleanupPublication, readCleanupFile, writeExclusiveCleanupFile } from './ExclusiveCleanupFile';
import { runGit, gitText } from './GitCheckpoint';
import { assertDisposableTree, verifyWorkspaceExports } from './WorkspaceDisposal';
import { syncDirectory } from './OwnershipRuntime';
import { hashScratchFile, inspectConflictScratch, immutableArtifact, SCRATCH_LIMITS, scratchHold, scratchIdentity,
  type ScratchSnapshot, type ScratchLimits } from './ConflictScratchInspection';
import type { Artifact, IntegrationScratchReceipt } from './DelegatedWorkspaceManager';

type Retention = 'derived-merge-failure' | 'unclassified-external-window';
interface Intent extends Omit<ScratchSnapshot, 'blobs'> {
  version: 1; id: string; taskId: string; laneId: string; source: IntegrationScratchReceipt['source'];
  artifact: ReturnType<typeof immutableArtifact>; artifactHash?: string; blobs: Record<string, number>;
  retention: Retention; createdAt: number; revision: number;
}
interface Manifest { name: string; digest: string; bytes: number }
interface GcIntent { version: 1; id: string; intent: Intent; manifest: Manifest[]; removedHash: string }
export interface ScratchCleanupHost {
  readRecord(id: string): Promise<IntegrationScratchReceipt>;
  writeRecord(record: IntegrationScratchReceipt): Promise<void>;
  artifact(record: IntegrationScratchReceipt): Promise<Artifact>;
  registration(record: IntegrationScratchReceipt): Promise<{ head?: string; locked: boolean } | undefined>;
  checkActive(record: IntegrationScratchReceipt): Promise<void>;
}
const missing = (e: unknown) => (e as NodeJS.ErrnoException).code === 'ENOENT';
const exists = async (file: string) => fs.lstat(file).then(() => true, error => { if (missing(error)) return false; throw error; });
const json = (value: unknown) => Buffer.from(JSON.stringify(value));
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const hash = (value: unknown) => cleanupDigest(json(value));
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const HASH = /^[a-f0-9]{64}$/;

/** Caller holds source repository ownership throughout each operation. No native histories are touched. */
export class ConflictScratchCleanup {
  private static operations = new Map<string, Promise<void>>();
  constructor(private readonly root: string, private readonly host: ScratchCleanupHost,
    private readonly limits: ScratchLimits = SCRATCH_LIMITS) {}

  private async serial<T>(operation: () => Promise<T>): Promise<T> {
    const prior = ConflictScratchCleanup.operations.get(this.root) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>(resolve => { release = resolve; });
    ConflictScratchCleanup.operations.set(this.root, current);
    await prior;
    try { return await operation(); }
    finally { release(); if (ConflictScratchCleanup.operations.get(this.root) === current) ConflictScratchCleanup.operations.delete(this.root); }
  }
  private directory(id: string): string {
    if (!UUID.test(id)) scratchHold('scratch-binding-changed');
    return path.join(this.root, 'failed-integrations', id);
  }
  private async readEvidence(file: string, limit = 128 * 1024): Promise<Buffer> {
    const relative = path.relative(this.root, file).split(path.sep);
    if (relative[0] === 'failed-integrations' || relative[0] === 'failed-integration-gc') {
      const name = path.basename(file);
      const expectedHash = HASH.test(name) ? name : /^intent-[a-f0-9]{64}\.json$/.test(name) ? name.slice(7, -5) : undefined;
      await recoverCleanupPublication(file, limit, { removeStaging: true, expectedHash });
    }
    return readCleanupFile(file, limit);
  }
  private async read<T>(file: string): Promise<T> { return JSON.parse((await this.readEvidence(file, this.limits.attemptBytes)).toString()) as T; }
  private async safeDirectory(directory: string): Promise<void> {
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    if (await fs.realpath(directory) !== directory || !(await fs.lstat(directory)).isDirectory()) scratchHold('scratch-unsafe-boundary');
  }
  private async record(id: string, source: IntegrationScratchReceipt['source']): Promise<IntegrationScratchReceipt> {
    const record = await this.host.readRecord(id);
    if (record.id !== id || !equal(record.source, source) || record.directory !== path.join(this.root, `integration-${id}`)
      || !['conflict', 'cleanup-pending', 'reclaimed'].includes(record.state)) scratchHold('scratch-binding-changed');
    await this.host.checkActive(record);
    return record;
  }
  private async current(directory: string): Promise<{ file: string; bytes: Buffer; intent: Intent }> {
    let file = path.join(directory, 'intent.json');
    for (let depth = 0; depth < this.limits.revisions; depth++) {
      const bytes = await this.readEvidence(file, this.limits.attemptBytes), intent = JSON.parse(bytes.toString()) as Intent;
      if (intent.revision !== depth) scratchHold('scratch-evidence-conflict');
      const next = path.join(directory, `next-${cleanupDigest(bytes)}.json`);
      if (!await exists(next)) return { file, bytes, intent };
      const link = await this.read<{ file: string }>(next);
      if (!/^intent-[a-f0-9]{64}\.json$/.test(link.file)) scratchHold('scratch-evidence-conflict');
      file = path.join(directory, link.file);
      if (cleanupDigest(await this.readEvidence(file, this.limits.attemptBytes)) !== link.file.slice(7, -5)) scratchHold('scratch-evidence-conflict');
    }
    return scratchHold('scratch-quota-exceeded');
  }
  private async sourceProof(record: IntegrationScratchReceipt, intent: Intent): Promise<Artifact> {
    if (intent.version !== 1 || intent.id !== record.id || intent.taskId !== record.taskId || intent.laneId !== record.laneId
      || !equal(intent.source, record.source) || !['derived-merge-failure', 'unclassified-external-window'].includes(intent.retention)
      || !Number.isSafeInteger(intent.createdAt) || !Number.isSafeInteger(intent.revision)) scratchHold('scratch-binding-changed');
    if (!Array.isArray(intent.files) || intent.files.length > this.limits.entries || !Array.isArray(intent.indexEntries)
      || !Array.isArray(intent.rootIdentity) || intent.rootIdentity.length !== 7 || !intent.blobs || typeof intent.blobs !== 'object'
      || intent.files.some(file => !file || typeof file.name !== 'string' || path.isAbsolute(file.name)
        || file.name.split(/[\\/]/).some(part => !part || part === '..' || part === '.' || part === '.git')
        || !Array.isArray(file.identity) || file.identity.length !== 7)
      || ![intent.head, intent.merge, intent.artifact?.input?.commit].every(oid => typeof oid === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid))) {
      scratchHold('scratch-evidence-conflict');
    }
    const source = record.source;
    if (await fs.realpath(source.root) !== source.root || await gitText(source.root, ['rev-parse', '--show-toplevel']) !== source.root
      || await fs.realpath(path.resolve(source.root, await gitText(source.root, ['rev-parse', '--git-common-dir']))) !== source.commonDirectory) scratchHold('scratch-binding-changed');
    const root = await fs.lstat(source.root), common = await fs.lstat(source.commonDirectory);
    if (!equal([root.dev, root.ino, common.dev, common.ino], intent.sourceIdentity)) scratchHold('scratch-binding-changed');
    const artifact = await this.host.artifact(record);
    if (artifact.recovery || !equal(immutableArtifact(artifact), intent.artifact)
      || intent.artifactHash !== undefined && intent.artifactHash !== hash(immutableArtifact(artifact))) scratchHold('scratch-recovery-pending');
    await verifyWorkspaceExports(path.join(this.root, 'exports', artifact.taskId), artifact.exports ?? []);
    return artifact;
  }
  private pins(intent: Intent): Record<string, string> { return { base: intent.head, worker: intent.merge, input: intent.artifact.input.commit }; }
  private ref(id: string, name: string): string { return `refs/remote-cli/failed-integrations/${id}/${name}`; }
  private async pin(record: IntegrationScratchReceipt, intent: Intent): Promise<void> {
    for (const [name, oid] of Object.entries(this.pins(intent))) {
      let saved: string | undefined;
      try { saved = await gitText(record.source.root, ['rev-parse', '--verify', this.ref(record.id, name)]); } catch { /* Missing ref is created with compare-and-swap. */ }
      if (saved) { if (saved !== oid) scratchHold('scratch-evidence-conflict'); }
      else await runGit(record.source.root, ['update-ref', this.ref(record.id, name), oid, '0'.repeat(oid.length)]);
    }
  }
  private async evidence(record: IntegrationScratchReceipt, intent: Intent): Promise<Artifact> {
    const artifact = await this.sourceProof(record, intent);
    for (const [name, oid] of Object.entries(this.pins(intent))) {
      if (await gitText(record.source.root, ['rev-parse', this.ref(record.id, name)]) !== oid) scratchHold('scratch-evidence-conflict');
    }
    let total = 0;
    for (const [digest, size] of Object.entries(intent.blobs)) {
      if (!HASH.test(digest) || !Number.isSafeInteger(size) || size < 0 || size > this.limits.fileBytes) scratchHold('scratch-evidence-conflict');
      total += size; if (total > this.limits.attemptBytes) scratchHold('scratch-quota-exceeded');
      const data = await this.readEvidence(path.join(this.directory(record.id), digest), this.limits.fileBytes);
      if (data.length !== size || cleanupDigest(data) !== digest) scratchHold('scratch-evidence-conflict');
    }
    return artifact;
  }
  /** Account physical incomplete captures too. Never perform writes before capacity is established. */
  private async quota(record: IntegrationScratchReceipt, proposed: Map<string, Buffer>, metadataBytes: number): Promise<void> {
    const parent = path.join(this.root, 'failed-integrations');
    let names: string[];
    try { names = await fs.readdir(parent); } catch (error) { if (!missing(error)) throw error; names = []; }
    if (names.length > this.limits.globalAttempts) scratchHold('scratch-quota-exceeded');
    let global = 0, repository = 0, repositoryAttempts = 0, added = metadataBytes;
    for (const [digest, bytes] of proposed) {
      if (!await exists(path.join(this.directory(record.id), digest))) added += bytes.length;
    }
    for (const id of names) {
      if (!UUID.test(id)) scratchHold('scratch-evidence-conflict');
      const dir = this.directory(id), stat = await fs.lstat(dir);
      if (!stat.isDirectory() || stat.isSymbolicLink() || await fs.realpath(dir) !== dir) scratchHold('scratch-evidence-conflict');
      let sameRepository = true; // Unknown/incomplete captures conservatively count against this repository.
      try { sameRepository = (await this.host.readRecord(id)).source.commonDirectory === record.source.commonDirectory; } catch { /* Conservative quota accounting. */ }
      if (sameRepository) repositoryAttempts++;
      const files = await fs.readdir(dir);
      if (files.length > 10000) scratchHold('scratch-quota-exceeded');
      const publications = new Set<string>();
      for (const name of files) {
        if (cleanupStagingBase(name)) continue;
        const file = path.join(dir, name);
        const sibling = await recoverCleanupPublication(file, this.limits.attemptBytes, {
          expectedHash: HASH.test(name) ? name : /^intent-[a-f0-9]{64}\.json$/.test(name) ? name.slice(7, -5) : undefined,
        });
        if (sibling) publications.add(path.basename(sibling));
      }
      for (const name of files) {
        if (publications.has(name)) continue; // One physical inode, not two copies; no cross-repository mutation.
        const item = await fs.lstat(path.join(dir, name)).catch(error => {
          if (missing(error) && cleanupStagingBase(name)) return undefined; throw error;
        });
        if (!item) continue;
        // Temp-only crash remnants remain conservatively charged, never silently deleted.
        if (!item.isFile() || item.isSymbolicLink() || item.nlink !== 1 && !files.some(other => publications.has(other) && cleanupStagingBase(other) === name)) scratchHold('scratch-evidence-conflict');
        global += item.size; if (sameRepository) repository += item.size;
      }
    }
    const fresh = !names.includes(record.id);
    if (global + added > this.limits.globalBytes || repository + added > this.limits.repositoryBytes
      || names.length + Number(fresh) > this.limits.globalAttempts
      || repositoryAttempts + Number(fresh) > this.limits.repositoryAttempts) scratchHold('scratch-quota-exceeded');
  }
  private async capture(record: IntegrationScratchReceipt, artifact: Artifact, fresh: boolean,
    previous?: { file: string; bytes: Buffer; intent: Intent }): Promise<{ file: string; bytes: Buffer; intent: Intent }> {
    const snapshot = await inspectConflictScratch(this.root, record, artifact, this.limits);
    await this.record(record.id, record.source);
    const again = await inspectConflictScratch(this.root, record, await this.host.artifact(record), this.limits);
    if (snapshot.fingerprint !== again.fingerprint || !equal(snapshot.rootIdentity, again.rootIdentity)) scratchHold('scratch-snapshot-changed');
    if (previous?.intent.retention === 'unclassified-external-window'
      && snapshot.fingerprint === previous.intent.fingerprint && equal(snapshot.rootIdentity, previous.intent.rootIdentity)
      && equal(snapshot.sourceIdentity, previous.intent.sourceIdentity)
      && equal(immutableArtifact(artifact), previous.intent.artifact)
      && (previous.intent.artifactHash === undefined || previous.intent.artifactHash === hash(immutableArtifact(artifact)))) return previous;
    const revision = previous ? previous.intent.revision + 1 : 0;
    if (revision >= this.limits.revisions) scratchHold('scratch-quota-exceeded');
    const blobs = { ...(previous?.intent.blobs ?? {}), ...Object.fromEntries([...snapshot.blobs].map(([digest, bytes]) => [digest, bytes.length])) };
    if (Object.values(blobs).reduce((n, size) => n + size, 0) > this.limits.attemptBytes) scratchHold('scratch-quota-exceeded');
    const { blobs: payloads, ...saved } = snapshot;
    const intent: Intent = { ...saved, version: 1, id: record.id, taskId: record.taskId, laneId: record.laneId,
      source: record.source, artifact: immutableArtifact(artifact), artifactHash: hash(immutableArtifact(artifact)), blobs,
      retention: fresh && !previous ? 'derived-merge-failure' : 'unclassified-external-window', createdAt: Date.now(), revision };
    const bytes = json(intent), directory = this.directory(record.id);
    if (bytes.length + Object.values(blobs).reduce((total, size) => total + size, 0) > this.limits.attemptBytes) scratchHold('scratch-quota-exceeded');
    await this.quota(record, payloads, bytes.length + 256);
    await this.safeDirectory(directory);
    for (const [digest, data] of payloads) await writeExclusiveCleanupFile(path.join(directory, digest), data);
    await this.pin(record, intent);
    const file = path.join(directory, previous ? `intent-${cleanupDigest(bytes)}.json` : 'intent.json');
    await writeExclusiveCleanupFile(file, bytes);
    if (previous) await writeExclusiveCleanupFile(path.join(directory, `next-${cleanupDigest(previous.bytes)}.json`), json({ file: path.basename(file) }));
    return { file, bytes, intent };
  }
  private async remaining(record: IntegrationScratchReceipt, intent: Intent): Promise<ScratchSnapshot['files']> {
    const root = await fs.lstat(record.directory);
    if (!root.isDirectory() || root.isSymbolicLink() || root.dev !== intent.rootIdentity[0] || root.ino !== intent.rootIdentity[1]
      || await fs.realpath(record.directory) !== record.directory) scratchHold('scratch-unsafe-boundary');
    await assertDisposableTree(record.directory);
    const known = new Map(intent.files.map(file => [file.name, file])), remaining: ScratchSnapshot['files'] = [];
    const started = Date.now(); let entries = 0, bytes = 0;
    const charge = (size: number) => { bytes += size; if (entries > this.limits.entries || bytes > this.limits.readBytes
      || Date.now() - started > this.limits.milliseconds) scratchHold('scratch-quota-exceeded'); };
    const walk = async (relative: string): Promise<void> => {
      for (const name of (await fs.readdir(path.join(record.directory, relative))).sort()) {
        entries++; charge(0);
        const child = relative ? `${relative}/${name}` : name, file = path.join(record.directory, child), stat = await fs.lstat(file);
        if (stat.dev !== root.dev) scratchHold('scratch-unsafe-boundary');
        if (child === '.git' && stat.isFile() && cleanupDigest(await this.readEvidence(file)) === intent.gitNode) {
          remaining.push({ name: child, identity: scratchIdentity(stat) }); continue;
        }
        const expected = known.get(child);
        if (!expected || Boolean(expected.directory) !== stat.isDirectory() || Boolean(expected.link) !== stat.isSymbolicLink()) scratchHold('scratch-snapshot-changed');
        if (stat.isDirectory()) { remaining.push({ ...expected, identity: scratchIdentity(stat) }); await walk(child); }
        else {
          const digest = stat.isSymbolicLink() ? cleanupDigest(await fs.readlink(file, { encoding: 'buffer' })) : await hashScratchFile(file, charge);
          if (digest !== expected.sha256 || !stat.isSymbolicLink()
            && process.platform !== 'win32' && Boolean(stat.mode & 0o111) !== (expected.mode === '100755')) scratchHold('scratch-snapshot-changed');
          remaining.push({ ...expected, identity: scratchIdentity(stat) });
        }
      }
    };
    await walk(''); return remaining;
  }

  async close(id: string, lockSource: IntegrationScratchReceipt['source'], fresh = false): Promise<boolean> {
    return this.serial(async () => {
      let record = await this.record(id, lockSource);
      if (record.archiveState === 'gc-reclaimed') return false;
      const directory = this.directory(id), doneFile = path.join(directory, 'removed.json');
      let saved: Awaited<ReturnType<ConflictScratchCleanup['current']>>;
      if (await exists(path.join(directory, 'intent.json'))) {
        saved = await this.current(directory);
        await this.evidence(record, saved.intent);
        if (await exists(doneFile)) {
          const done = await this.read<{ intentHash: string }>(doneFile);
          if (done.intentHash !== cleanupDigest(saved.bytes) || await exists(record.directory)
            || await this.host.registration(record)) scratchHold('scratch-evidence-conflict');
          await this.host.writeRecord({ ...record, state: 'reclaimed', failedAttempt: id,
            ...(saved.intent.retention === 'unclassified-external-window' ? { archiveState: 'retained' as const } : {}) }); return false;
        }
        // Anything surviving an earlier call has an external window, even unchanged bytes.
        if (await exists(path.join(record.directory, '.git'))) saved = await this.capture(record, await this.host.artifact(record), false, saved);
        else if (saved.intent.retention === 'derived-merge-failure') {
          if (saved.intent.revision + 1 >= this.limits.revisions) scratchHold('scratch-quota-exceeded');
          const intent = { ...saved.intent, retention: 'unclassified-external-window' as const, revision: saved.intent.revision + 1 };
          const bytes = json(intent); await this.quota(record, new Map(), bytes.length + 256);
          const file = path.join(directory, `intent-${cleanupDigest(bytes)}.json`);
          await writeExclusiveCleanupFile(file, bytes);
          await writeExclusiveCleanupFile(path.join(directory, `next-${cleanupDigest(saved.bytes)}.json`), json({ file: path.basename(file) }));
          saved = { file, bytes, intent };
        }
      } else {
        if (record.state !== 'conflict') scratchHold('scratch-binding-changed');
        saved = await this.capture(record, await this.host.artifact(record), fresh);
      }
      await this.evidence(record, saved.intent);
      await this.record(id, lockSource);
      record = { ...record, state: 'cleanup-pending', failedAttempt: id, holdReason: 'failed-merge-attempt' };
      await this.host.writeRecord(record);
      if (await exists(record.directory)) {
        const registration = await this.host.registration(record);
        await this.remaining(record, saved.intent);
        if (registration) {
          if (registration.locked || registration.head !== saved.intent.head) scratchHold('scratch-binding-changed');
          const proof = await inspectConflictScratch(this.root, record, await this.host.artifact(record), this.limits);
          if (proof.fingerprint !== saved.intent.fingerprint) scratchHold('scratch-snapshot-changed');
          await this.record(id, lockSource); await this.evidence(record, saved.intent);
          await runGit(record.source.root, ['worktree', 'remove', '--force', record.directory]);
        } else {
          const files = await this.remaining(record, saved.intent);
          for (const entry of files.filter(file => !file.directory)) {
            await this.record(id, lockSource);
            const file = path.join(record.directory, entry.name);
            if (await fs.realpath(path.dirname(file)) !== path.dirname(file) || !equal(scratchIdentity(await fs.lstat(file)), entry.identity)) scratchHold('scratch-snapshot-changed');
            await fs.unlink(file);
          }
          for (const entry of files.filter(file => file.directory).sort((a, b) => b.name.length - a.name.length)) await fs.rmdir(path.join(record.directory, entry.name));
          await fs.rmdir(record.directory);
        }
      }
      await this.record(id, lockSource); await this.evidence(record, saved.intent);
      if (await exists(record.directory) || await this.host.registration(record)) scratchHold('scratch-snapshot-changed');
      await writeExclusiveCleanupFile(doneFile, json({ version: 1, state: 'removed', intentHash: cleanupDigest(saved.bytes) }));
      await this.host.writeRecord({ ...record, state: 'reclaimed', holdReason: undefined,
        ...(saved.intent.retention === 'unclassified-external-window' ? { archiveState: 'retained' as const } : {}) });
      return true;
    });
  }

  /** A separate durable GC intent makes missing files/refs on resume explicit, never blanket-pruned. */
  async gc(id: string, lockSource: IntegrationScratchReceipt['source']): Promise<boolean> {
    return this.serial(async () => {
      let record = await this.record(id, lockSource);
      if (record.state !== 'reclaimed' || ['gc-reclaimed', 'retained'].includes(record.archiveState ?? '')) return false;
      const directory = this.directory(id), gcRoot = path.join(this.root, 'failed-integration-gc'), gcFile = path.join(gcRoot, `${id}.json`);
      let intent: GcIntent;
      if (await exists(gcFile)) intent = await this.read<GcIntent>(gcFile);
      else {
        const saved = await this.current(directory), artifact = await this.evidence(record, saved.intent);
        const removed = await this.readEvidence(path.join(directory, 'removed.json'));
        if ((JSON.parse(removed.toString()) as { intentHash?: string }).intentHash !== cleanupDigest(saved.bytes)) scratchHold('scratch-evidence-conflict');
        if (saved.intent.retention === 'unclassified-external-window') {
          // Scheduling hint only: it never authorizes deletion or overrides immutable GC proof.
          await this.host.writeRecord({ ...record, archiveState: 'retained' }); return false;
        }
        if (saved.intent.revision !== 0
          || !(artifact.disposition === 'applied' || artifact.deliveredAtHead || Date.now() - saved.intent.createdAt > 30 * 86400_000)) return false;
        // Recover complete owned publications before taking the immutable manifest listing.
        // A temp-only remnant stays protected rather than becoming GC authority.
        for (const name of await fs.readdir(directory)) {
          if (!cleanupStagingBase(name)) await this.readEvidence(path.join(directory, name), this.limits.attemptBytes);
        }
        const manifest: Manifest[] = [];
        for (const name of (await fs.readdir(directory)).sort()) {
          if (cleanupStagingBase(name)) scratchHold('scratch-evidence-conflict');
          const bytes = await this.readEvidence(path.join(directory, name), this.limits.attemptBytes);
          manifest.push({ name, digest: cleanupDigest(bytes), bytes: bytes.length });
        }
        intent = { version: 1, id, intent: saved.intent, manifest, removedHash: cleanupDigest(removed) };
        await this.safeDirectory(gcRoot); await writeExclusiveCleanupFile(gcFile, json(intent));
      }
      if (intent.version !== 1 || intent.id !== id || intent.intent.retention !== 'derived-merge-failure' || intent.intent.revision !== 0
        || !intent.manifest.some(file => file.name === 'removed.json' && file.digest === intent.removedHash)) scratchHold('scratch-evidence-conflict');
      const gcBytes = await this.readEvidence(gcFile, this.limits.attemptBytes);
      if (record.archiveGcHash !== undefined && record.archiveGcHash !== cleanupDigest(gcBytes)) scratchHold('scratch-evidence-conflict');
      if (record.archiveGcHash === undefined) {
        // No destructive GC step precedes the durable cross-receipt binding.
        const original = await this.current(directory);
        const removed = await this.readEvidence(path.join(directory, 'removed.json'));
        if (!equal(original.intent, intent.intent) || cleanupDigest(removed) !== intent.removedHash
          || (JSON.parse(removed.toString()) as { intentHash?: string }).intentHash !== cleanupDigest(original.bytes)) scratchHold('scratch-evidence-conflict');
        await this.evidence(record, original.intent);
        record = { ...record, archiveGcHash: cleanupDigest(gcBytes) };
        await this.host.writeRecord(record);
      }
      const verifyGc = async () => {
        const current = await this.record(id, lockSource);
        if (current.state !== 'reclaimed' || current.archiveGcHash !== cleanupDigest(gcBytes)
          || ['gc-reclaimed', 'retained'].includes(current.archiveState ?? '')) scratchHold('scratch-evidence-conflict');
        if (!(await this.readEvidence(gcFile, this.limits.attemptBytes)).equals(gcBytes)) scratchHold('scratch-evidence-conflict');
        await this.sourceProof(current, intent.intent);
      };
      await verifyGc();
      if (await exists(record.directory) || await this.host.registration(record)) scratchHold('scratch-busy');
      if (await exists(directory)) {
        const names = await fs.readdir(directory);
        if (names.some(name => !intent.manifest.some(file => file.name === name))) scratchHold('scratch-evidence-conflict');
        for (const file of intent.manifest) {
          if (path.basename(file.name) !== file.name || !HASH.test(file.digest)) scratchHold('scratch-evidence-conflict');
          const target = path.join(directory, file.name);
          if (!await exists(target)) continue;
          if (cleanupDigest(await this.readEvidence(target, this.limits.attemptBytes)) !== file.digest) scratchHold('scratch-evidence-conflict');
        }
      }
      // Check every ref before the first destructive GC step; missing refs require this exact saved GC intent.
      for (const [name, oid] of Object.entries(this.pins(intent.intent))) {
        let saved: string | undefined;
        try { saved = await gitText(record.source.root, ['rev-parse', '--verify', this.ref(id, name)]); } catch { /* A prior GC step may have removed it. */ }
        if (saved && saved !== oid) scratchHold('scratch-evidence-conflict');
      }
      for (const file of intent.manifest) {
        await verifyGc();
        const target = path.join(directory, file.name);
        if (!await exists(target)) continue;
        if (cleanupDigest(await this.readEvidence(target, this.limits.attemptBytes)) !== file.digest) scratchHold('scratch-evidence-conflict');
        await fs.unlink(target);
      }
      if (await exists(directory)) await fs.rmdir(directory);
      for (const [name, oid] of Object.entries(this.pins(intent.intent))) {
        await verifyGc();
        let saved: string | undefined;
        try { saved = await gitText(record.source.root, ['rev-parse', '--verify', this.ref(id, name)]); } catch { /* Exact GC intent authorizes absence. */ }
        if (saved) { if (saved !== oid) scratchHold('scratch-evidence-conflict'); await runGit(record.source.root, ['update-ref', '-d', this.ref(id, name), oid]); }
      }
      syncDirectory(path.dirname(directory));
      await verifyGc();
      await this.host.writeRecord({ ...record, archiveState: 'gc-reclaimed' }); return true;
    });
  }
}
