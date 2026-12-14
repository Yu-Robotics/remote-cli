import { constants, type BigIntStats } from 'fs';
import fs from 'fs/promises';
import os from 'os';
import { createHash } from 'crypto';
import { bootIdentity } from './OwnershipRuntime';
import path from 'path';
import { exclusiveLocalVolume } from '../thread/AgyDeletionVolume';
import { workerLaneExecutorId, type DelegatedWorkerLane } from './DelegatedWorkerSessionStore';
import { isIdentityOnlyNativeHold, type NativeDeletionRequest } from './NativeSessionDeletion';
import { hasExactWorkerExit } from './WorkspaceExitProof';

// Only descend into recognized tool buckets. In particular, never sweep .cache,
// .npm, the Go module tree, or any of the native AGY storage as a whole.
const caches = [
  ['.cache/uv', /^(?:archive-v\d+|wheels-v\d+|simple-v\d+|interpreter-v\d+|sdists-v\d+|builds-v\d+|\.tmp[\w-]{6})$/],
  ['.cache/go-build', /^[a-f0-9]{2}$/],
  ['go/pkg/mod/cache/download', /^[a-z0-9][a-z0-9.-]*\.[a-z0-9-]+$/i],
  ['.npm/_cacache', /^(?:content-v\d+|index-v\d+|tmp)$/],
  ['.cache/node-gyp', /^\d+\.\d+\.\d+$/],
] as const;
const protectedName = /^(?:\.git|\.hg|\.svn|\.gemini|\.remote-cli|\.env(?:\..*)?|\.ssh|\.aws|\.azure|\.kube|\.gnupg|\.netrc|\.npmrc|\.pypirc|\.git-credentials|auth\.json|credentials(?:\.json)?)$/i;

async function inspect(file: string) {
  try { return await fs.lstat(file, { bigint: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}

function same(a: BigIntStats, b?: BigIntStats): boolean {
  return !!b && a.dev === b.dev && a.ino === b.ino && a.uid === b.uid && a.birthtimeNs === b.birthtimeNs;
}

// Keep each ancestor open during descent. Reject aliases, cross-device entries,
// replacement and unavailable procfs instead of falling back to recursive rm.
async function directory(file: string, expected: BigIntStats, canonical: string, visit: (fd: string) => Promise<void>) {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const fd = '/proc/self/fd/' + handle.fd;
    if (!same(expected, await handle.stat({ bigint: true })) || await fs.realpath(fd) !== canonical) {
      throw new Error('Worker cache directory changed');
    }
    await visit(fd);
  } finally { await handle.close(); }
}

interface CacheOptions {
  dryRun: boolean;
  current: () => boolean;
  limit?: number;
  deadline?: number;
}

/** Cache-only authority. Never produce exit evidence or change a native deletion receipt. */
export async function reclaimAgyWorkerCache(lane: DelegatedWorkerLane,
  requests: readonly NativeDeletionRequest[], options: CacheOptions) {
  const result = { files: 0, bytes: 0, held: false, partial: false, waiting: false,
    observation: undefined as DelegatedWorkerLane['agyCacheObservation'] };
  const hold = () => { result.held = true; return result; };
  if (process.platform !== 'linux' || !process.getuid || lane.backend !== 'agy' || lane.state !== 'dirty'
    || !lane.nativeDeleteRequested || lane.cleanupPending || lane.contextResetPending || lane.nativeSessionConflict
    || lane.nativeMaintenanceExitUnconfirmed || lane.nativeHistoryExitUnconfirmed || !options.current()
    || lane.executorThreadId !== workerLaneExecutorId(lane.id)) return hold();
  const exact = hasExactWorkerExit(lane) && (lane.nativeDeletion?.state === 'deleted' || isIdentityOnlyNativeHold(lane.nativeDeletion));
  const legacy = lane.nativeDeletion?.state === 'waiting-exit' && lane.nativeGroupExitGeneration === undefined
    && lane.shutdownConfirmedGeneration === undefined && !lane.nativeSession && !lane.nativeSessionHistory?.length;
  if (!exact && !legacy) return hold();
  const request = requests.find(r => r.threadId === lane.threadId && r.throughGeneration >= lane.workspaceGeneration);
  if (!request || await fs.realpath(os.homedir()) !== request.home.path) return hold();
  const parent = await inspect(request.home.path);
  if (!parent || String(parent.dev) !== request.home.dev || String(parent.ino) !== request.home.ino) return hold();
  const root = path.join(request.home.path, '.remote-cli');
  const home = path.join(root, 'agy-homes', lane.executorThreadId);
  const stat = await inspect(home);
  if (!stat) return result;
  if (!stat.isDirectory() || stat.uid !== BigInt(process.getuid()) || await fs.realpath(home) !== home
    || !await exclusiveLocalVolume(root)) return hold();
  for (const target of [...(lane.nativeSessionHistory ?? []), ...(lane.nativeSession ? [lane.nativeSession] : [])]) {
    if (target.backend !== 'agy' || target.nativeHome.path !== home || target.nativeHome.dev !== String(stat.dev)
      || target.nativeHome.ino !== String(stat.ino)) return hold();
  }
  let remaining = 32768;
  const stop = () => {
    if (!options.current() || --remaining < 0 || result.files >= (options.limit ?? 4096)
      || performance.now() >= (options.deadline ?? Infinity)) result.partial = true;
    return result.partial;
  };
  const owned = (s: BigIntStats) => s.dev === stat.dev && s.uid === stat.uid;
  await directory(home, stat, home, async base => {
    if (await inspect(path.join(base, '.remote-cli-agy-hooks.owner.json'))) {
      hold();
      return;
    }
    // Only the bucket contents are disposable. Keep the cache roots stable
    // across pages so an interrupted pass can retry after another CLI start.
    const roots = new Map<string, BigIntStats>();
    for (const [relative] of caches) {
      let file = home;
      for (const name of relative.split('/')) {
        file = path.join(file, name);
        const info = await inspect(file);
        if (!info?.isDirectory() || !owned(info)) break;
        if (file === path.join(home, relative)) roots.set(file, info);
      }
    }
    if (!roots.size) return;
    if (legacy) {
      // A reset permanently retires the generation. A second boot on the
      // same local host excludes surviving writers without trusting clocks.
      const { host, boot, namespace } = bootIdentity();
      const identity = (s: BigIntStats) => [String(s.dev), String(s.ino), String(s.birthtimeNs)];
      const checksum = (value: string) => createHash('sha256').update(JSON.stringify([
        host, namespace, value, lane.id, lane.threadId, lane.workspaceGeneration, lane.contextGeneration ?? 0,
        request.home, identity(stat), [...roots].map(([file, info]) => [file, identity(info)]),
      ])).digest('hex');
      const old = lane.agyCacheObservation;
      if (!old || typeof old.boot !== 'string' || !old.boot || old.checksum !== checksum(old.boot)) {
        result.observation = { boot, checksum: checksum(boot) };
        result.waiting = true;
      } else if (old.boot === boot) result.waiting = true;
      if (result.waiting && !options.dryRun) return;
    }
    async function walk(parent: string, canonical: string, parts: string[], bucket: RegExp, depth: number): Promise<void> {
      if (stop() || depth > 48) return;
      if (parts.length) {
        const [name, ...rest] = parts;
        const file = path.join(parent, name);
        const info = await inspect(file);
        if (!info?.isDirectory() || !owned(info)) return;
        const next = path.join(canonical, name);
        await directory(file, info, next, fd => walk(fd, next, rest, bucket, depth));
        return;
      }
      if (!depth && !same(await fs.stat(parent, { bigint: true }), roots.get(canonical))) return;
      if (await inspect(path.join(parent, '.git'))) return;
      const dir = await fs.opendir(parent);
      for await (const { name } of dir) {
        if (stop()) break;
        if (protectedName.test(name) || name.includes('\uFFFD') || (!depth && !bucket.test(name))) continue;
        const file = path.join(parent, name);
        const info = await inspect(file);
        if (!info || !owned(info)) continue;
        if (info.isDirectory()) {
          const next = path.join(canonical, name);
          await directory(file, info, next, fd => walk(fd, next, [], bucket, depth + 1));
          if (!options.dryRun && same(info, await inspect(file)) && !stop()) {
            try { await fs.rmdir(file); }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOTEMPTY') throw error; }
          }
        } else if (depth && info.isFile() && info.nlink === 1n) {
          if (!options.dryRun) {
            const now = await inspect(file);
            if (!same(info, now) || now?.ctimeNs !== info.ctimeNs) {
              hold();
              continue;
            }
            if (stop()) return;
            await fs.unlink(file);
          }
          result.files++;
          result.bytes += Number(info.blocks) * 512;
        }
      }
    }
    for (const [relative, bucket] of caches) {
      if (!roots.has(path.join(home, relative))) continue;
      try { await walk(base, home, relative.split('/'), bucket, 0); }
      catch { hold(); } // One unreadable tool cache must not block the others.
    }
  });
  return result;
}
