import fs from 'fs/promises';
import path from 'path';
import { createHash } from 'crypto';
import type { Stats } from 'fs';
import { constants } from 'fs';
import { gitText, runGit } from './GitCheckpoint';
import { assertDisposableTree, verifyWorkspaceExports, WorkspaceCleanupError } from './WorkspaceDisposal';
import type { Artifact, IntegrationScratchReceipt } from './DelegatedWorkspaceManager';
import { cleanupDigest, readCleanupFile } from './ExclusiveCleanupFile';

export const SCRATCH_LIMITS = { fileBytes: 16 * 1024 * 1024, attemptBytes: 64 * 1024 * 1024,
  repositoryBytes: 256 * 1024 * 1024, globalBytes: 512 * 1024 * 1024, repositoryAttempts: 128,
  globalAttempts: 512, revisions: 8, entries: 100_000, readBytes: 512 * 1024 * 1024, milliseconds: 120_000 };
export type ScratchLimits = typeof SCRATCH_LIMITS;
export type ScratchHold = 'scratch-binding-changed' | 'scratch-busy' | 'scratch-evidence-conflict'
  | 'scratch-quota-exceeded' | 'scratch-snapshot-changed' | 'scratch-recovery-pending' | 'scratch-unsafe-boundary';
export function scratchHold(reason: ScratchHold): never { throw new WorkspaceCleanupError(reason, true); }
export const scratchIdentity = (s: Stats): number[] => [s.dev, s.ino, s.mode, s.size, s.mtimeMs, s.ctimeMs, s.nlink];
export const immutableArtifact = (a: Artifact) => ({ taskId: a.taskId, laneId: a.laneId, threadId: a.threadId,
  workspaceGeneration: a.workspaceGeneration, source: a.source, input: a.input, output: a.output, tree: a.tree,
  originalHead: a.originalHead, disposalPolicy: a.disposalPolicy, exports: a.exports ?? [] });
export interface ScratchFile { name: string; directory?: boolean; link?: boolean; mode?: string; oid?: string;
  sha256?: string; bytes?: number; capture?: string; identity: number[] }
export interface ScratchIndexEntry { name: string; mode: string; oid: string; stage: number; capture?: string }
export interface ScratchSnapshot {
  head: string; merge: string; sourceIdentity: number[]; rootIdentity: number[]; gitDirectory: string;
  gitNode: string; indexHash: string; indexEntries: ScratchIndexEntry[]; files: ScratchFile[];
  blobs: Map<string, Buffer>; fingerprint: string;
}
const within = (root: string, file: string) => {
  const relative = path.relative(root, file);
  return relative !== '' && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`);
};

/** Hash unchanged immutable files without applying the compact-payload size limit. */
export async function hashScratchFile(file: string, charge: (bytes: number) => void): Promise<string> {
  const before = await fs.lstat(file);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1
    || await fs.realpath(path.dirname(file)) !== path.dirname(file)) scratchHold('scratch-unsafe-boundary');
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  const digest = createHash('sha256'); let length = 0;
  try {
    if (JSON.stringify(scratchIdentity(await handle.stat())) !== JSON.stringify(scratchIdentity(before))) scratchHold('scratch-snapshot-changed');
    const buffer = Buffer.alloc(65536);
    while (length <= before.size) {
      const next = await handle.read(buffer, 0, Math.min(buffer.length, before.size - length + 1), null);
      if (!next.bytesRead) break;
      length += next.bytesRead; charge(next.bytesRead); digest.update(buffer.subarray(0, next.bytesRead));
    }
    if (length !== before.size || JSON.stringify(scratchIdentity(await handle.stat())) !== JSON.stringify(scratchIdentity(before))
      || JSON.stringify(scratchIdentity(await fs.lstat(file))) !== JSON.stringify(scratchIdentity(before))) scratchHold('scratch-snapshot-changed');
    return digest.digest('hex');
  } finally { await handle.close(); }
}

export async function inspectConflictScratch(root: string, record: IntegrationScratchReceipt, artifact: Artifact,
  limits: ScratchLimits = SCRATCH_LIMITS): Promise<ScratchSnapshot> {
  const started = Date.now(); let count = 0, bytes = 0, captured = 0;
  const budget = (size = 0) => { bytes += size; if (count > limits.entries || bytes > limits.readBytes
    || Date.now() - started > limits.milliseconds) scratchHold('scratch-quota-exceeded'); };
  if (!['conflict', 'cleanup-pending'].includes(record.state) || record.taskId !== artifact.taskId
    || record.laneId !== artifact.laneId || JSON.stringify(record.source) !== JSON.stringify(artifact.source)
    || record.directory !== path.join(root, `integration-${record.id}`)) scratchHold('scratch-binding-changed');
  if (artifact.recovery) scratchHold('scratch-recovery-pending');
  const source = record.source;
  if (await fs.realpath(source.root) !== source.root || await gitText(source.root, ['rev-parse', '--show-toplevel']) !== source.root
    || await fs.realpath(path.resolve(source.root, await gitText(source.root, ['rev-parse', '--git-common-dir']))) !== source.commonDirectory) {
    scratchHold('scratch-binding-changed');
  }
  const sourceStat = await fs.lstat(source.root), commonStat = await fs.lstat(source.commonDirectory);
  const stat = await fs.lstat(record.directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || await fs.realpath(record.directory) !== record.directory
    || process.getuid && stat.uid !== process.getuid()) scratchHold('scratch-unsafe-boundary');
  await assertDisposableTree(record.directory);
  if (await gitText(record.directory, ['branch', '--show-current'])
    || await gitText(record.directory, ['rev-parse', '--show-toplevel']) !== record.directory
    || await fs.realpath(path.resolve(record.directory, await gitText(record.directory, ['rev-parse', '--git-common-dir']))) !== source.commonDirectory) {
    scratchHold('scratch-binding-changed');
  }
  const head = await gitText(record.directory, ['rev-parse', 'HEAD']);
  const merge = await gitText(record.directory, ['rev-parse', 'MERGE_HEAD']);
  if (head === merge || merge !== artifact.output || await gitText(source.root, ['rev-parse', `${head}^`]) !== artifact.input.commit) {
    scratchHold('scratch-binding-changed');
  }
  const wrapper = await runGit(source.root, ['cat-file', 'commit', head]); budget(wrapper.length);
  if (wrapper.length > 65536 || !wrapper.toString().endsWith(`\n\nRemote CLI integration input ${artifact.taskId}\n`)) scratchHold('scratch-binding-changed');
  const durable = new Set<string>();
  // A sample is disposable only when all three immutable trees agree at the
  // same path. An object reachable elsewhere is not evidence for this file.
  const examples = new Map<string, { oid: string; trees: number }>();
  for (const ref of [head, merge, artifact.input.commit]) {
    const tree = await runGit(source.root, ['ls-tree', '-r', '-z', '--full-tree', ref]); budget(tree.length);
    if (!Buffer.from(tree.toString()).equals(tree)) scratchHold('scratch-unsafe-boundary');
    for (const line of tree.toString().split('\0').filter(Boolean)) {
      const match = /^(100644|100755|120000) blob ([a-f0-9]{40}|[a-f0-9]{64})\t(.+)$/s.exec(line);
      if (!match) scratchHold('scratch-unsafe-boundary');
      durable.add(match![2]);
      if (match![3].split('/').at(-1) === '.env.example') {
        const prior = examples.get(match![3]);
        if (match![1] !== '100644' || prior && prior.oid !== match![2]) scratchHold('scratch-unsafe-boundary');
        examples.set(match![3], { oid: match![2], trees: (prior?.trees ?? 0) + 1 });
      }
    }
  }
  const index = await runGit(record.directory, ['ls-files', '--stage', '-z']); budget(index.length);
  const indexEntries: ScratchIndexEntry[] = [], expected = new Map<string, ScratchIndexEntry[]>(), blobs = new Map<string, Buffer>();
  const save = (data: Buffer): string => {
    const digest = cleanupDigest(data);
    if (!blobs.has(digest)) {
      captured += data.length;
      if (data.length > limits.fileBytes || captured > limits.attemptBytes) scratchHold('scratch-quota-exceeded');
      blobs.set(digest, data);
    }
    return digest;
  };
  const lines = index.toString().split('\0').filter(Boolean);
  if (!lines.length || lines.length > limits.entries || !Buffer.from(index.toString()).equals(index)) scratchHold('scratch-unsafe-boundary');
  for (const line of lines) {
    const match = /^(100644|100755|120000) ([a-f0-9]{40}|[a-f0-9]{64}) ([0-3])\t(.+)$/s.exec(line);
    if (!match || !within(record.directory, path.resolve(record.directory, match[4]))
      || match[4].split('/').includes('.git')) scratchHold('scratch-unsafe-boundary');
    const entry: ScratchIndexEntry = { mode: match![1], oid: match![2], stage: Number(match![3]), name: match![4] };
    if (entry.name.split('/').at(-1) === '.env.example'
      && (entry.stage !== 0 || entry.mode !== '100644' || examples.get(entry.name)?.oid !== entry.oid)) {
      scratchHold('scratch-unsafe-boundary');
    }
    if (!durable.has(entry.oid)) {
      const size = Number(await gitText(source.root, ['cat-file', '-s', entry.oid]));
      if (!Number.isSafeInteger(size) || size < 0 || size > limits.fileBytes) scratchHold('scratch-quota-exceeded');
      const data = await runGit(source.root, ['cat-file', 'blob', entry.oid]); budget(data.length);
      entry.capture = save(data);
    }
    indexEntries.push(entry); expected.set(entry.name, [...(expected.get(entry.name) ?? []), entry]);
  }
  const gitDirectory = await fs.realpath(path.resolve(record.directory, await gitText(record.directory, ['rev-parse', '--git-dir'])));
  if (!within(path.join(source.commonDirectory, 'worktrees'), gitDirectory)) scratchHold('scratch-binding-changed');
  const savedIndex = await readCleanupFile(path.join(gitDirectory, 'index'), limits.readBytes); budget(savedIndex.length);
  const files: ScratchFile[] = []; let gitNode = '';
  const walk = async (relative: string): Promise<void> => {
    const directory = path.join(record.directory, relative);
    if (await fs.realpath(directory) !== directory) scratchHold('scratch-unsafe-boundary');
    for (const name of (await fs.readdir(directory)).sort()) {
      count++; budget();
      const child = relative ? `${relative}/${name}` : name, file = path.join(directory, name), current = await fs.lstat(file);
      const example = examples.get(child);
      if (current.dev !== stat.dev || !current.isDirectory() && !current.isFile() && !current.isSymbolicLink()
        || current.isFile() && current.nlink !== 1) scratchHold('scratch-unsafe-boundary');
      if (/^(?:\.env(?:\..*)?|auth\.json|credentials\.json)$/i.test(name)
        && (!example || example.trees !== 3 || !current.isFile() || expected.get(child)?.length !== 1)) scratchHold('scratch-unsafe-boundary');
      if (child === '.git' && current.isFile()) { gitNode = cleanupDigest(await readCleanupFile(file)); continue; }
      if (name === '.git') scratchHold('scratch-unsafe-boundary');
      if (current.isDirectory()) { files.push({ name: child, directory: true, identity: scratchIdentity(current) }); await walk(child); continue; }
      const mode = current.isSymbolicLink() ? '120000' : process.platform !== 'win32' && current.mode & 0o111 ? '100755' : '100644';
      const digest = createHash(head.length === 64 ? 'sha256' : 'sha1'), sha256 = createHash('sha256');
      const data: Buffer[] = []; let length = 0;
      const feed = (chunk: Buffer) => { length += chunk.length; budget(chunk.length); digest.update(chunk); sha256.update(chunk); if (current.size <= limits.fileBytes) data.push(Buffer.from(chunk)); };
      if (current.isSymbolicLink()) {
        const link = await fs.readlink(file, { encoding: 'buffer' }); digest.update(`blob ${link.length}\0`); feed(link);
      } else {
        digest.update(`blob ${current.size}\0`);
        const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
        try {
          if (JSON.stringify(scratchIdentity(await handle.stat())) !== JSON.stringify(scratchIdentity(current))) scratchHold('scratch-snapshot-changed');
          const buffer = Buffer.alloc(65536);
          while (length <= current.size) {
            const next = await handle.read(buffer, 0, Math.min(buffer.length, current.size - length + 1), null);
            if (!next.bytesRead) break;
            feed(buffer.subarray(0, next.bytesRead));
          }
          if (length !== current.size || JSON.stringify(scratchIdentity(await handle.stat())) !== JSON.stringify(scratchIdentity(current))) scratchHold('scratch-snapshot-changed');
        } finally { await handle.close(); }
      }
      if (JSON.stringify(scratchIdentity(await fs.lstat(file))) !== JSON.stringify(scratchIdentity(current))) scratchHold('scratch-snapshot-changed');
      const oid = digest.digest('hex'), fileRecord: ScratchFile = { name: child, identity: scratchIdentity(current),
        mode, link: current.isSymbolicLink(), oid, sha256: sha256.digest('hex'), bytes: length };
      const match = expected.get(child)?.find(entry => entry.oid === oid && (entry.mode === mode
        || process.platform === 'win32' && !current.isSymbolicLink() && ['100644', '100755'].includes(entry.mode)));
      // Windows file attributes do not encode Git's executable bit; retain the immutable index mode.
      if (process.platform === 'win32' && match) fileRecord.mode = match.mode;
      const matches = !!match;
      if (example) {
        if (!matches || oid !== example.oid) scratchHold('scratch-unsafe-boundary');
        examples.delete(child);
      }
      if (current.isSymbolicLink() && (!matches || !durable.has(oid))) scratchHold('scratch-unsafe-boundary');
      if (!matches || !durable.has(oid)) {
        if (length > limits.fileBytes) scratchHold('scratch-quota-exceeded');
        fileRecord.capture = save(Buffer.concat(data));
      }
      files.push(fileRecord);
    }
  };
  await walk('');
  if (examples.size) scratchHold('scratch-unsafe-boundary');
  if (!gitNode || !(await readCleanupFile(path.join(gitDirectory, 'index'), limits.readBytes)).equals(savedIndex)) scratchHold('scratch-snapshot-changed');
  await verifyWorkspaceExports(path.join(root, 'exports', artifact.taskId), artifact.exports ?? []);
  return { head, merge, gitDirectory, gitNode, indexHash: cleanupDigest(savedIndex), indexEntries, files, blobs,
    sourceIdentity: [sourceStat.dev, sourceStat.ino, commonStat.dev, commonStat.ino], rootIdentity: scratchIdentity(stat),
    fingerprint: cleanupDigest(Buffer.from(JSON.stringify([head, merge, cleanupDigest(savedIndex), files]))) };
}
