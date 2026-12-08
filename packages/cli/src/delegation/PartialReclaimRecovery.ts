import { constants, type Stats } from 'fs';
import { performance } from 'perf_hooks';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { createHash } from 'crypto';
import type { DelegatedWorkspace } from './DelegatedWorkspaceManager';
import { runGit, gitText } from './GitCheckpoint';
import { LfsCheckoutVerifier } from './LfsCheckout';
import { assertDisposableTree, WorkspaceCleanupError } from './WorkspaceDisposal';

export const PARTIAL_RECLAIM_LIMITS = { entries: 100_000, bytes: 512 * 1024 * 1024, milliseconds: 120_000, batchFiles: 128, batchMilliseconds: 500, removalMilliseconds: 5000 };
type Entry = { name: string; identity: number[]; directory: boolean };
const identity = (stat: Stats): number[] => [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeMs, stat.ctimeMs, stat.nlink];
const same = (left: number[], right: number[]) => JSON.stringify(left) === JSON.stringify(right);
const hold = (): never => { throw new WorkspaceCleanupError('partial-recovery-unverified'); };
const missing = (e: unknown) => (e as NodeJS.ErrnoException).code === 'ENOENT';

/** Never query attributes through the caller's mutable index or working tree. */
async function immutableFilters(workspace: DelegatedWorkspace, tree: string, names: string[]): Promise<Set<string>> {
  if (!names.length) return new Set();
  try { await fs.lstat(path.join(workspace.source.commonDirectory, 'info', 'attributes')); return hold(); }
  catch (error) { if (!missing(error)) throw error; }
  const temporary = await fs.realpath(await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'remote-cli-attrs-')));
  try {
    const env = { GIT_INDEX_FILE: path.join(temporary, 'index'), GIT_OPTIONAL_LOCKS: '0' };
    await runGit(workspace.source.root, ['read-tree', tree], undefined, env);
    const values = (await runGit(workspace.source.root, ['-c', `core.attributesFile=${process.platform === 'win32' ? 'NUL' : '/dev/null'}`,
      'check-attr', '--cached', '-z', '--stdin', 'filter'], Buffer.from(names.join('\0') + '\0'), env)).toString().split('\0');
    const lfs = new Set<string>();
    for (let index = 2; index < values.length; index += 3) {
      if (values[index] === 'lfs') lfs.add(values[index - 2]);
      else if (!['unspecified', 'unset'].includes(values[index])) hold();
    }
    return lfs;
  } finally { await fs.rm(temporary, { recursive: true, force: true }); }
}

/** Remaining files must still match immutable output; absence is allowed only by the caller's saved intent. */
export async function inspectPartialReclaim(workspace: DelegatedWorkspace, tree: string, managedRoot: string): Promise<Entry[]> {
  const started = Date.now(); let entries = 0, bytes = 0;
  const budget = () => { if (entries > PARTIAL_RECLAIM_LIMITS.entries || bytes > PARTIAL_RECLAIM_LIMITS.bytes
    || Date.now() - started > PARTIAL_RECLAIM_LIMITS.milliseconds) hold(); };
  const root = await fs.lstat(workspace.directory);
  if (!root.isDirectory() || root.isSymbolicLink() || await fs.realpath(workspace.directory) !== workspace.directory
    || root.dev !== workspace.checkoutIdentity?.dev || root.ino !== workspace.checkoutIdentity?.ino
    || process.getuid && root.uid !== process.getuid()) hold();
  await assertDisposableTree(workspace.directory);
  const raw = await runGit(workspace.source.root, ['ls-tree', '-r', '-z', '--full-tree', tree]);
  if (!Buffer.from(raw.toString()).equals(raw)) hold();
  const files = new Map<string, { mode: string; oid: string }>();
  for (const entry of raw.toString().split('\0').filter(Boolean)) {
    const match = /^(100644|100755) blob ([a-f0-9]{40}|[a-f0-9]{64})\t(.+)$/s.exec(entry);
    if (!match) hold();
    const [, mode, oid, name] = match!;
    if (path.isAbsolute(name) || name.split('/').some(part => !part || part === '..' || part === '.git')
      || files.has(name)) hold();
    files.set(name, { mode, oid });
  }
  if (files.size > PARTIAL_RECLAIM_LIMITS.entries) hold();
  const lfsNames = await immutableFilters(workspace, tree, [...files.keys()]);
  const lfs = new LfsCheckoutVerifier(workspace.directory, workspace.source.root, managedRoot);
  if (lfsNames.size) await lfs.useSurvivingSourceMedia();
  const manifest: Entry[] = [];
  const walk = async (relative: string): Promise<void> => {
    const directory = path.join(workspace.directory, relative);
    if (await fs.realpath(directory) !== directory) hold();
    for (const name of (await fs.readdir(directory)).sort()) {
      entries++; budget();
      const child = relative ? `${relative}/${name}` : name, file = path.join(directory, name);
      const stat = await fs.lstat(file);
      if (name === '.git' || stat.dev !== root.dev || stat.isSymbolicLink()
        || !stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1)) hold();
      manifest.push({ name: child, identity: identity(stat), directory: stat.isDirectory() });
      const expected = files.get(child);
      if (stat.isDirectory()) { if (expected) hold(); await walk(child); continue; }
      if (!expected) continue; // Boundary-checked policy-1 extras; exports were verified by the caller.
      if (process.platform !== 'win32' && Boolean(stat.mode & 0o111) !== (expected.mode === '100755')) hold();
      if (lfsNames.has(child)) {
        await lfs.verify(file, expected.oid, expected.mode, count => { bytes += count; budget(); }); continue;
      }
      bytes += stat.size; budget();
      const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      try {
        if (!same(identity(await handle.stat()), identity(stat))) hold();
        const digest = createHash(expected.oid.length === 64 ? 'sha256' : 'sha1').update(`blob ${stat.size}\0`);
        const buffer = Buffer.alloc(64 * 1024); let read = 0;
        while (read <= stat.size) {
          const next = await handle.read(buffer, 0, Math.min(buffer.length, stat.size - read + 1), null);
          if (!next.bytesRead) break;
          read += next.bytesRead; digest.update(buffer.subarray(0, next.bytesRead)); budget();
        }
        if (read !== stat.size || digest.digest('hex') !== expected.oid || !same(identity(await handle.stat()), identity(stat))
          || !same(identity(await fs.lstat(file)), identity(stat))) hold();
      } finally { await handle.close(); }
    }
  };
  await walk(''); return manifest;
}

/** Local metadata witness for Git authority between full batch proofs. No Git subprocess or export read. */
export async function partialRefState(common: string, refs: readonly string[]): Promise<string> {
  const names = new Set(['packed-refs', 'reftable', 'worktrees']);
  for (const ref of refs) {
    if (!ref.startsWith('refs/') || /[\\:\0]/.test(ref) || ref.split('/').some(part => !part || part === '..' || part === '.')) hold();
    const parts = ref.split('/');
    for (let count = 1; count <= parts.length; count++) names.add(parts.slice(0, count).join('/'));
  }
  const result: unknown[] = [];
  for (const name of names) {
    try {
      const stat = await fs.lstat(path.join(common, name), { bigint: true });
      if (stat.isSymbolicLink() || name === 'reftable' || !stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1n)) hold();
      result.push([name, ...[stat.dev, stat.ino, stat.mode, stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs].map(String)]);
    } catch (error) { if (!missing(error)) throw error; result.push([name, null]); }
  }
  return JSON.stringify(result);
}

export async function removePartialReclaim(workspace: DelegatedWorkspace, tree: string, managedRoot: string,
  verifyAuthority: () => Promise<void>, verifyLocalAuthority: () => Promise<void> = verifyAuthority): Promise<void> {
  const before = await inspectPartialReclaim(workspace, tree, managedRoot);
  await verifyAuthority();
  const after = await inspectPartialReclaim(workspace, tree, managedRoot);
  if (JSON.stringify(before) !== JSON.stringify(after)) hold();
  const started = performance.now(); let lastFull = started, sinceFull = 0;
  const budget = () => {
    if (performance.now() - started >= PARTIAL_RECLAIM_LIMITS.removalMilliseconds) {
      throw new WorkspaceCleanupError('partial-recovery-yield', true);
    }
  };
  const step = async () => {
    budget();
    await verifyLocalAuthority();
    if (sinceFull >= PARTIAL_RECLAIM_LIMITS.batchFiles || performance.now() - lastFull >= PARTIAL_RECLAIM_LIMITS.batchMilliseconds) {
      await verifyAuthority(); sinceFull = 0; lastFull = performance.now();
    }
    budget(); sinceFull++;
  };
  for (const entry of after.filter(value => !value.directory)) {
    await step();
    const file = path.join(workspace.directory, entry.name);
    if (await fs.realpath(path.dirname(file)) !== path.dirname(file)
      || !same(identity(await fs.lstat(file)), entry.identity)) hold();
    await fs.unlink(file);
  }
  for (const entry of after.filter(value => value.directory).sort((a, b) => b.name.length - a.name.length)) {
    await step();
    const directory = path.join(workspace.directory, entry.name), stat = await fs.lstat(directory);
    if (await fs.realpath(directory) !== directory || !stat.isDirectory() || stat.isSymbolicLink()
      || stat.dev !== entry.identity[0] || stat.ino !== entry.identity[1]) hold();
    await fs.rmdir(directory);
  }
  budget(); await verifyAuthority(); budget(); await fs.rmdir(workspace.directory);
}
