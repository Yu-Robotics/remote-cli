import fs from 'fs/promises';
import { constants } from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import { syncDirectory } from './OwnershipRuntime';

const HASH = /^[a-f0-9]{64}$/;
const STAGE = /^\.capture-[a-f0-9-]{36}$/;
const RECEIPT = '.capture.json';
type Identity = { dev: string; ino: string };
interface Intent { version: 1; root: Identity; stage: string; identity: Identity; names: string[] }
const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
const identity = (stat: { dev: bigint; ino: bigint }): Identity => ({ dev: String(stat.dev), ino: String(stat.ino) });
const same = (a: Identity, b: Identity) => a.dev === b.dev && a.ino === b.ino;

async function directoryIdentity(directory: string): Promise<Identity> {
  const stat = await fs.lstat(directory, { bigint: true });
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.ino <= 0n || await fs.realpath(directory) !== directory) {
    throw new Error('Export transaction directory identity is unsafe');
  }
  return identity(stat);
}

/** The caller holds the exact task/lane lease. No existing published file is overwritten. */
export async function stageWorkspaceExports(directory: string, payloads: ReadonlyMap<string, Buffer>): Promise<void> {
  if (payloads.size > 16 || [...payloads.keys()].some(name => !HASH.test(name))) throw new Error('Invalid export transaction');
  const root = await directoryIdentity(directory);
  const stage = `.capture-${randomUUID()}`;
  const staging = path.join(directory, stage);
  await fs.mkdir(staging, { mode: 0o700 });
  const intent: Intent = { version: 1, root, stage, identity: await directoryIdentity(staging), names: [...payloads.keys()] };
  // Publish only a complete fsynced receipt. A crash before publication leaves at
  // most bounded unpublished metadata and an empty stage, never payload bytes.
  const temporaryReceipt = path.join(directory, `.capture.${randomUUID()}.tmp`);
  let published = false;
  try {
    const receipt = await fs.open(temporaryReceipt, 'wx', 0o600);
    try { await receipt.writeFile(JSON.stringify(intent)); await receipt.sync(); } finally { await receipt.close(); }
    await fs.link(temporaryReceipt, path.join(directory, RECEIPT));
    published = true;
    syncDirectory(directory);
  } finally {
    // These names belong to this invocation. Do not glob orphan temporary files on replay.
    await fs.unlink(temporaryReceipt).catch(error => { if (!absent(error)) throw error; });
    if (!published) await fs.rmdir(staging);
    syncDirectory(directory);
  }
  for (const [name, data] of payloads) {
    const temporary = path.join(staging, name);
    const handle = await fs.open(temporary, 'wx', 0o600);
    try { await handle.writeFile(data); await handle.sync(); } finally { await handle.close(); }
    syncDirectory(staging);
    // A hard link publishes without replacement and leaves exact inode evidence for rollback.
    try { await fs.link(temporary, path.join(directory, name)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    syncDirectory(directory);
  }
}

/** Replay only this receipt's files. Keep exports only after a durable verified artifact commit. */
export async function settleWorkspaceExports(directory: string, retain: boolean): Promise<void> {
  let root: Identity;
  try { root = await directoryIdentity(directory); } catch (error) { if (absent(error)) return; throw error; }
  const file = path.join(directory, RECEIPT);
  let stat;
  try { stat = await fs.lstat(file, { bigint: true }); } catch (error) { if (absent(error)) return; throw error; }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 8192n) throw new Error('Invalid export receipt');
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  let intent: Intent;
  try {
    if (!same(identity(await handle.stat({ bigint: true })), identity(stat))) throw new Error('Export receipt changed');
    const bytes = Buffer.alloc(8193);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (BigInt(bytesRead) !== stat.size) throw new Error('Export receipt changed');
    intent = JSON.parse(bytes.subarray(0, bytesRead).toString('utf8'));
  } finally { await handle.close(); }
  if (intent.version !== 1 || !intent.root || !same(root, intent.root) || !STAGE.test(intent.stage)
    || !intent.identity || !Array.isArray(intent.names) || intent.names.length > 16
    || new Set(intent.names).size !== intent.names.length || intent.names.some(name => !HASH.test(name))) {
    throw new Error('Export receipt identity is unavailable');
  }
  const staging = path.join(directory, intent.stage);
  let exists = true;
  try { if (!same(await directoryIdentity(staging), intent.identity)) throw new Error('Export staging was replaced'); }
  catch (error) { if (!absent(error)) throw error; exists = false; }
  if (exists) {
    for (const name of intent.names) {
      const temporary = path.join(staging, name), published = path.join(directory, name);
      let owned;
      try { owned = await fs.lstat(temporary, { bigint: true }); } catch (error) { if (absent(error)) continue; throw error; }
      if (!owned.isFile() || owned.isSymbolicLink()) throw new Error('Export staging file was replaced');
      if (!retain) {
        try {
          const target = await fs.lstat(published, { bigint: true });
          if (target.isFile() && !target.isSymbolicLink() && same(identity(target), identity(owned))) {
            await fs.unlink(published); syncDirectory(directory);
          }
        } catch (error) { if (!absent(error)) throw error; }
      }
      await fs.unlink(temporary); syncDirectory(staging);
    }
    await fs.rmdir(staging); syncDirectory(directory);
  }
  const after = await fs.lstat(file, { bigint: true });
  if (!same(identity(stat), identity(after)) || !same(root, await directoryIdentity(directory))) throw new Error('Export receipt changed');
  await fs.unlink(file); syncDirectory(directory);
  // Only remove the exact empty task export directory, never existing delivered files.
  if (!retain) try { await fs.rmdir(directory); syncDirectory(path.dirname(directory)); }
  catch (error) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error; }
}
