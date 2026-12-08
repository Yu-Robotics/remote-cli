import { constants } from 'fs';
import fs from 'fs/promises';
import path from 'path';
import { createHash, randomUUID } from 'crypto';
import { syncDirectory } from './OwnershipRuntime';

export const cleanupDigest = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

export async function readCleanupFile(file: string, limit = 128 * 1024): Promise<Buffer> {
  if (await fs.realpath(path.dirname(file)) !== path.dirname(file)) throw new Error('Cleanup storage is not canonical');
  const before = await fs.lstat(file);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > limit) {
    throw new Error('Unsafe cleanup evidence');
  }
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size) throw new Error('Cleanup evidence changed');
    const bytes = Buffer.alloc(before.size + 1);
    let count = 0;
    while (count < bytes.length) {
      const next = await handle.read(bytes, count, bytes.length - count, null);
      if (!next.bytesRead) break;
      count += next.bytesRead;
    }
    const after = await handle.stat(), named = await fs.lstat(file);
    if (count !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs
      || named.dev !== before.dev || named.ino !== before.ino) throw new Error('Cleanup evidence changed');
    return bytes.subarray(0, count);
  } finally { await handle.close(); }
}

const STAGING_UUID = '[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}';
export function cleanupStagingBase(name: string): string | undefined {
  return new RegExp(`^(.+)\\.preparing-(${STAGING_UUID})$`).exec(name)?.[1];
}

/** Inspect a complete atomic publication pair; never adopt arbitrary external hardlinks.
 * Mutation is opt-in and requires the caller's ownership of this evidence directory.
 * Quota scans use inspection only, including for archives owned by another repository.
 */
export async function recoverCleanupPublication(file: string, limit: number, options: {
  removeStaging?: boolean; expectedHash?: string; expectedBytes?: Buffer;
} = {}): Promise<string | undefined> {
  const parent = path.dirname(file);
  if (await fs.realpath(parent) !== parent) throw new Error('Cleanup storage is not canonical');
  const published = await fs.lstat(file);
  if (!published.isFile() || published.isSymbolicLink() || published.size > limit
    || process.getuid && (published.uid !== process.getuid() || (await fs.lstat(parent)).uid !== process.getuid())) throw new Error('Unsafe cleanup evidence');
  if (published.nlink === 1) return undefined;
  if (published.nlink !== 2) throw new Error('Unowned cleanup publication links');
  const siblings: string[] = [];
  for (const name of await fs.readdir(parent)) {
    if (cleanupStagingBase(name) !== path.basename(file)) continue;
    const candidate = path.join(parent, name), stat = await fs.lstat(candidate);
    if (stat.isFile() && !stat.isSymbolicLink() && stat.dev === published.dev && stat.ino === published.ino) siblings.push(candidate);
  }
  if (siblings.length !== 1) throw new Error('Unowned cleanup publication links');
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  const same = (stat: typeof published) => stat.isFile() && stat.dev === published.dev && stat.ino === published.ino
    && stat.nlink === 2 && stat.size === published.size && stat.mtimeMs === published.mtimeMs && stat.ctimeMs === published.ctimeMs;
  try {
    if (!same(await handle.stat())) throw new Error('Cleanup publication changed');
    const bytes = Buffer.alloc(published.size + 1); let count = 0;
    while (count < bytes.length) { const next = await handle.read(bytes, count, bytes.length - count, null); if (!next.bytesRead) break; count += next.bytesRead; }
    const data = bytes.subarray(0, count);
    if (count !== published.size || !same(await handle.stat()) || !same(await fs.lstat(file))
      || !same(await fs.lstat(siblings[0])) || await fs.realpath(parent) !== parent
      || options.expectedHash !== undefined && cleanupDigest(data) !== options.expectedHash
      || options.expectedBytes !== undefined && !data.equals(options.expectedBytes)) throw new Error('Cleanup publication changed');
    if (options.removeStaging) {
      await fs.unlink(siblings[0]); syncDirectory(parent);
      const final = await fs.lstat(file);
      if (!final.isFile() || final.dev !== published.dev || final.ino !== published.ino || final.nlink !== 1) throw new Error('Cleanup publication changed');
    }
    return siblings[0];
  } finally { await handle.close(); }
}

/** Independent, no-overwrite durable copy with atomic publication. */
export async function writeExclusiveCleanupFile(file: string, bytes: Buffer): Promise<void> {
  if (await fs.realpath(path.dirname(file)) !== path.dirname(file)) throw new Error('Cleanup storage is not canonical');
  try { await recoverCleanupPublication(file, bytes.length, { removeStaging: true, expectedBytes: bytes }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  try {
    if (!(await readCleanupFile(file, bytes.length)).equals(bytes)) throw new Error('Conflicting cleanup evidence');
    const existing = await fs.open(file, (process.platform === 'win32' ? constants.O_RDWR : constants.O_RDONLY) | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try { await existing.sync(); } finally { await existing.close(); }
    syncDirectory(path.dirname(file)); return;
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  // The original artifact is never linked. Publish a completely synced independent copy;
  // a crash while writing the temporary file cannot poison the authoritative backup name.
  const temporary = `${file}.preparing-${randomUUID()}`;
  const handle = await fs.open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0), 0o600);
  try { await handle.writeFile(bytes); await handle.sync(); }
  catch (error) { await handle.close(); await fs.unlink(temporary); throw error; }
  await handle.close();
  try {
    try { await fs.link(temporary, file); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  } finally { await fs.unlink(temporary); }
  if (!(await readCleanupFile(file, bytes.length)).equals(bytes)) throw new Error('Conflicting cleanup evidence');
  const saved = await fs.open(file, (process.platform === 'win32' ? constants.O_RDWR : constants.O_RDONLY) | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try { await saved.sync(); } finally { await saved.close(); }
  syncDirectory(path.dirname(file));
}
