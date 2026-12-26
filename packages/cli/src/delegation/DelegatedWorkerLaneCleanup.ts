import fs from 'fs/promises';
import { archiveClearedAgyWorkerPolicy, detachAgySelection, retireSelectedAgyWorker, shouldRetainAgyWorkerLaneFiles } from '../executor/agy/AgySessionSelection';
import os from 'os';
import path from 'path';
import type { DelegatedWorkerLane } from './DelegatedWorkerSessionStore';
import { isWorkerLaneExecutorId } from './DelegatedWorkerSessionStore';

async function unlinkFile(file: string): Promise<void> {
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() && !stat.isSymbolicLink()) throw new Error(`Expected a file at ${file}`);
    await fs.unlink(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

async function cleanupAtHome(lane: DelegatedWorkerLane, home: string): Promise<void> {
  const root = path.join(home, '.remote-cli');
  const id = lane.executorThreadId;
  const pointer = (namespace: string) => path.join(root, `${namespace}-sessions`, `${id}.json`);

  switch (lane.backend) {
    case 'claude':
      await Promise.all([
        unlinkFile(pointer('claude')),
        unlinkFile(path.join(root, 'claude-sandbox', `${id}.json`)),
        unlinkFile(path.join(root, 'claude-approval', `${encodeURIComponent(id)}.sock`)),
      ]);
      return;
    case 'codex':
      await Promise.all([
        unlinkFile(pointer('codex')),
        unlinkFile(path.join(root, 'codex-sandbox', `${id}.json`)),
      ]);
      return;
    case 'agy':
      if (shouldRetainAgyWorkerLaneFiles(lane, home)) return;
      await unlinkFile(pointer('agy'));
      await fs.rm(path.join(root, 'agy-homes', id), { recursive: true, force: true });
      return;
    case 'opencode':
    case 'kimi':
    case 'zcode':
      await unlinkFile(pointer(lane.backend));
      return;
    case 'dsh':
      await unlinkFile(pointer('dsh'));
      await unlinkFile(path.join(root, 'dsh-sessions', `${id}.handoff.json`));
      return;
    case 'pi': {
      // Native files require the durable reset queue, creation receipts and writer proof.
      await unlinkFile(pointer('pi'));
      return;
    }
  }
}

/**
 * Removes only local state belonging to a synthetic lane ID. It never starts a
 * backend process and deliberately leaves provider-managed remote history alone.
 *
 * Backends historically use both `process.env.HOME` and `os.homedir()`. When
 * they disagree, clear the lane from both locations; the synthetic ID prevents
 * this from touching a direct user thread in either root.
 */
export async function cleanupDelegatedWorkerLane(lane: DelegatedWorkerLane, home?: string): Promise<void> {
  if (!isWorkerLaneExecutorId(lane.executorThreadId)) throw new Error('Invalid delegated worker executor ID');
  const homes = home ? [home] : [...new Set([process.env.HOME, os.homedir()].filter((value): value is string => Boolean(value)))];
  await Promise.all(homes.map(candidate => cleanupAtHome(lane, candidate)));
}

/** Disconnect native continuation without deleting workspaces, history, or settings. */
export async function clearDelegatedWorkerContext(lane: DelegatedWorkerLane, home?: string): Promise<void> {
  if (!isWorkerLaneExecutorId(lane.executorThreadId)) throw new Error('Invalid delegated worker executor ID');
  const homes = home ? [home] : [...new Set([process.env.HOME, os.homedir()].filter((value): value is string => Boolean(value)))];
  if (lane.backend === 'agy' && lane.nativeHistoryExitUnconfirmed) {
    // Historical exit uncertainty permits only a receipt-bound detach. Never
    // fall back to unlinking an unverified pointer or clearing a second home.
    const roots = [...new Set(homes.map(candidate => path.resolve(candidate)))];
    if (roots.length !== 1) throw new Error('AGY worker continuation proof has ambiguous home ownership.');
    return retireSelectedAgyWorker(lane, roots[0]);
  }
  // Live lane admission and exact-exit checks belong to the caller. Old AGY
  // recovery records are archived alongside the detached selection.
  for (const candidate of homes) {
    const directory = path.join(candidate, '.remote-cli', `${lane.backend}-sessions`);
    const pointer = path.join(directory, `${lane.executorThreadId}.json`);
    if (lane.backend === 'agy') {
      await archiveClearedAgyWorkerPolicy(lane, pointer, 'clear');
      if (detachAgySelection(pointer)) continue;
    }
    await unlinkFile(pointer);
    if (lane.backend === 'dsh') await unlinkFile(path.join(directory, `${lane.executorThreadId}.handoff.json`));
  }
}
