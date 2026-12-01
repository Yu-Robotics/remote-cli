import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { archiveAgyRecoveryRecords, assertAgyHistoryDeletable, detachAgySelection, loadAgySessionPointer, shouldRetainAgyWorkerLaneFiles } from '../../src/executor/agy/AgySessionSelection';
import { workerLaneExecutorId, type DelegatedWorkerLane } from '../../src/delegation/DelegatedWorkerSessionStore';
let root: string, pointer: string;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-selection-')));
  vi.spyOn(os, 'homedir').mockReturnValue(root); vi.stubEnv('HOME', root); vi.stubEnv('USERPROFILE', root);
  pointer = path.join(root, 'session.json');
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); });
it('preserves legacy pointers and durably quarantines malformed or schema-corrupt pointers', () => {
  expect(detachAgySelection(pointer)).toBe(false);
  expect(loadAgySessionPointer(pointer)).toEqual({ kind: 'absent' });
  fs.writeFileSync(pointer, JSON.stringify({ id: 'legacy' })); expect(detachAgySelection(pointer)).toBe(false);

  fs.writeFileSync(pointer, '{');
  expect(detachAgySelection(pointer)).toBe(false);
  expect(fs.existsSync(pointer)).toBe(false);
  const firstCorrupt = fs.readdirSync(root).find(name => name.startsWith('session.json.corrupt-'));
  expect(firstCorrupt).toBeDefined();
  expect(fs.readFileSync(path.join(root, firstCorrupt!), 'utf8')).toBe('{');

  const invalidSchema = JSON.stringify({ transport: 'acp' });
  fs.writeFileSync(pointer, invalidSchema);
  const loaded = loadAgySessionPointer(pointer);
  expect(loaded.kind).toBe('corrupt');
  expect(fs.existsSync(pointer)).toBe(false);
  expect(fs.readFileSync((loaded as { kind: 'corrupt'; quarantinedPath: string }).quarantinedPath, 'utf8')).toBe(invalidSchema);
});

it.each(['EACCES', 'EIO'] as const)('never treats %s read errors as absent or corrupt', code => {
  const original = JSON.stringify({ id: 'synthetic-session', transport: 'acp' });
  fs.writeFileSync(pointer, original);
  const spy = vi.spyOn(fs, 'openSync').mockImplementationOnce(() => {
    throw Object.assign(new Error(`Simulated ${code}`), { code });
  });
  try {
    expect(() => loadAgySessionPointer(pointer)).toThrow(code);
    expect(fs.readFileSync(pointer, 'utf8')).toBe(original);
    expect(fs.readdirSync(root).filter(name => name.startsWith('session.json.corrupt-'))).toEqual([]);
  } finally {
    spy.mockRestore();
  }
});
it.each(['.checkpoint.lock', '.native-schedules', '.allocation-unconfirmed'])('refuses native history deletion while %s exists', suffix => {
  const data = JSON.stringify({ id: 'synthetic-session', transport: 'acp' }); fs.writeFileSync(pointer, data);
  fs.writeFileSync(pointer + suffix, 'synthetic-evidence'); expect(() => assertAgyHistoryDeletable(pointer)).toThrow();
  expect(fs.readFileSync(pointer, 'utf8')).toBe(data);
});
it('archives exact selection and legacy checkpoint while leaving native history untouched', () => {
  const session = { id: 'synthetic-session', transport: 'acp', retired: true };
  fs.writeFileSync(pointer, JSON.stringify(session)); fs.writeFileSync(pointer + '.checkpoint', 'legacy proof');
  fs.writeFileSync(path.join(root, 'history'), 'old native history'); expect(detachAgySelection(pointer)).toBe(true);
  const archive = pointer + '.detached-acp', name = fs.readdirSync(archive)[0];
  expect(JSON.parse(fs.readFileSync(path.join(archive, name), 'utf8'))).toEqual({ session, retirement: 'unconfirmed', legacyCheckpoint: 'legacy proof' });
  expect(fs.readFileSync(path.join(root, 'history'), 'utf8')).toBe('old native history'); expect(fs.existsSync(pointer)).toBe(false);
});

it.each(['.checkpoint.lock', '.native-schedules', '.allocation-unconfirmed'])('clears a selection with stale %s while preserving its exact bytes', suffix => {
  const session = { id: 'synthetic-session', transport: 'acp' };
  fs.writeFileSync(pointer, JSON.stringify(session));
  const evidence = Buffer.from([0, 255, 10, 65]);
  fs.writeFileSync(pointer + suffix, evidence);
  expect(detachAgySelection(pointer)).toBe(true);
  const archive = pointer + '.recovery-records';
  const [batch] = fs.readdirSync(archive);
  expect(fs.readFileSync(path.join(archive, batch, path.basename(pointer + suffix)))).toEqual(evidence);
  expect(fs.existsSync(pointer + suffix)).toBe(false);
  expect(fs.existsSync(pointer)).toBe(false);
  expect(() => assertAgyHistoryDeletable(pointer)).toThrow('native data erasure');
  expect(detachAgySelection(pointer)).toBe(false);
  expect(fs.readdirSync(archive)).toEqual([batch]);
});
it('retains separate recovery attempts and permits another conversation reset', () => {
  for (const content of ['first attempt', 'second attempt']) {
    fs.writeFileSync(pointer + '.allocation-unconfirmed', content);
    archiveAgyRecoveryRecords(pointer);
  }
  const archive = pointer + '.recovery-records';
  expect(fs.readdirSync(archive).map(batch => fs.readFileSync(path.join(archive, batch,
    path.basename(pointer + '.allocation-unconfirmed')), 'utf8')).sort()).toEqual(['first attempt', 'second attempt']);
  fs.writeFileSync(pointer, JSON.stringify({ id: 'next-session', transport: 'acp' }));
  expect(detachAgySelection(pointer)).toBe(true);
});
it('preserves the original selection and marker when the archive cannot be created', () => {
  fs.writeFileSync(pointer, JSON.stringify({ id: 'synthetic-session', transport: 'acp' }));
  fs.writeFileSync(pointer + '.allocation-unconfirmed', 'original evidence');
  fs.writeFileSync(pointer + '.recovery-records', 'storage obstruction');
  expect(() => detachAgySelection(pointer)).toThrow();
  expect(fs.existsSync(pointer)).toBe(true);
  expect(fs.readFileSync(pointer + '.allocation-unconfirmed', 'utf8')).toBe('original evidence');
});

it('retains unproven-exit AGY worker lane home content even when the pointer is absent (L6)', () => {
  const laneId = '11111111-1111-4111-8111-111111111111';
  const executorThreadId = workerLaneExecutorId(laneId);
  const laneHome = path.join(root, '.remote-cli', 'agy-homes', executorThreadId);
  const baseLane: DelegatedWorkerLane = {
    id: laneId,
    executorThreadId,
    threadId: 'parent-thread',
    backend: 'agy',
    workingDirectory: root,
    workspaceGeneration: 0,
    state: 'dirty',
    createdAt: 1,
    updatedAt: 1,
    contextGeneration: 1,
  };

  // Absent pointer and absent lane home: nothing to retain.
  expect(shouldRetainAgyWorkerLaneFiles(baseLane, root)).toBe(false);

  // Absent pointer with empty lane home directory: nothing to retain.
  fs.mkdirSync(laneHome, { recursive: true });
  expect(shouldRetainAgyWorkerLaneFiles(baseLane, root)).toBe(false);

  // Absent pointer with non-empty lane home and unproven group exit: MUST retain.
  fs.writeFileSync(path.join(laneHome, 'history.db'), 'unproven native history');
  expect(shouldRetainAgyWorkerLaneFiles(baseLane, root)).toBe(true);
  expect(shouldRetainAgyWorkerLaneFiles({ ...baseLane, nativeGroupExitGeneration: 0 }, root)).toBe(true);

  // Same absent pointer with proven group exit for the current generation: erasure allowed.
  expect(shouldRetainAgyWorkerLaneFiles({ ...baseLane, nativeGroupExitGeneration: 1 }, root)).toBe(false);
});

function tryCreateFileSymlink(target: string, linkPath: string): boolean {
  try {
    fs.symlinkSync(target, linkPath, 'file');
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES')) return false;
    throw error;
  }
}

it('preserves pre-R1 valid read/detach admission for symlink, dangling symlink, hardlink, and >64 KiB pointers while marking them non-canonical (C1)', () => {
  // 1. Canonical regular file <= 64 KiB
  const canonicalPayload = JSON.stringify({ id: 'canonical-session', transport: 'acp' });
  fs.writeFileSync(pointer, canonicalPayload);
  expect(loadAgySessionPointer(pointer)).toEqual({
    kind: 'valid',
    pointer: { id: 'canonical-session', transport: 'acp' },
    canonical: true,
  });
  fs.rmSync(pointer, { force: true });

  // 2. Hardlink (nlink > 1)
  const hardlinkTarget = path.join(root, 'external-hardlink.json');
  const hardlinkBytes = Buffer.from(JSON.stringify({ id: 'hardlink-session', transport: 'acp' }));
  fs.writeFileSync(hardlinkTarget, hardlinkBytes);
  fs.linkSync(hardlinkTarget, pointer);
  expect(loadAgySessionPointer(pointer)).toEqual({
    kind: 'valid',
    pointer: { id: 'hardlink-session', transport: 'acp' },
    canonical: false,
  });
  expect(detachAgySelection(pointer)).toBe(true);
  expect(fs.existsSync(pointer)).toBe(false);
  expect(fs.readFileSync(hardlinkTarget)).toEqual(hardlinkBytes);

  // 3. Oversized valid JSON (>64 KiB)
  const oversizedObj = { id: 'oversized-session', transport: 'acp', padding: 'a'.repeat(70 * 1024) };
  fs.writeFileSync(pointer, JSON.stringify(oversizedObj));
  const loadedLarge = loadAgySessionPointer(pointer);
  expect(loadedLarge).toMatchObject({ kind: 'valid', canonical: false });
  if (loadedLarge.kind === 'valid') expect(loadedLarge.pointer.id).toBe('oversized-session');
  expect(detachAgySelection(pointer)).toBe(true);
  expect(fs.existsSync(pointer)).toBe(false);

  // 4. Valid symlink & dangling symlink & corrupt symlink (when filesystem supports symlinks)
  const externalTarget = path.join(root, 'external-symlink-target.json');
  const externalBytes = Buffer.from(JSON.stringify({ id: 'symlink-session', transport: 'acp' }));
  fs.writeFileSync(externalTarget, externalBytes);
  if (tryCreateFileSymlink(externalTarget, pointer)) {
    expect(loadAgySessionPointer(pointer)).toEqual({
      kind: 'valid',
      pointer: { id: 'symlink-session', transport: 'acp' },
      canonical: false,
    });
    expect(detachAgySelection(pointer)).toBe(true);
    expect(fs.existsSync(pointer)).toBe(false);
    expect(fs.readFileSync(externalTarget)).toEqual(externalBytes);

    // Dangling symlink treated as absent without throwing or mutating disk
    const missingTarget = path.join(root, 'missing-target.json');
    fs.symlinkSync(missingTarget, pointer, 'file');
    expect(loadAgySessionPointer(pointer)).toEqual({ kind: 'absent', danglingSymlink: true });
    expect(detachAgySelection(pointer)).toBe(false);
    expect(fs.lstatSync(pointer).isSymbolicLink()).toBe(true);
    fs.unlinkSync(pointer);

    // Corrupt symlink renames only the symlink entry aside without modifying target bytes or failing with ELOOP
    const corruptTarget = path.join(root, 'external-corrupt-target.json');
    const corruptBytes = Buffer.from('{malformed-json');
    fs.writeFileSync(corruptTarget, corruptBytes);
    fs.symlinkSync(corruptTarget, pointer, 'file');
    const quarantined = loadAgySessionPointer(pointer);
    expect(quarantined.kind).toBe('corrupt');
    expect(() => fs.lstatSync(pointer)).toThrow();
    if (quarantined.kind === 'corrupt') {
      expect(fs.lstatSync(quarantined.quarantinedPath).isSymbolicLink()).toBe(true);
    }
    expect(fs.readFileSync(corruptTarget)).toEqual(corruptBytes);
  }

  // 5. Directory at pointer path still rejected
  fs.mkdirSync(pointer);
  expect(() => loadAgySessionPointer(pointer)).toThrow('Unsafe AGY session pointer');
});

it.each(['EACCES', 'EIO'] as const)('fails safe by retaining AGY worker lane files on observational %s errors (C5)', code => {
  const laneId = '22222222-2222-4222-8222-222222222222';
  const executorThreadId = workerLaneExecutorId(laneId);
  const laneHome = path.join(root, '.remote-cli', 'agy-homes', executorThreadId);
  const lanePointer = path.join(root, '.remote-cli', 'agy-sessions', `${executorThreadId}.json`);
  fs.mkdirSync(laneHome, { recursive: true });
  fs.mkdirSync(path.dirname(lanePointer), { recursive: true });
  fs.writeFileSync(lanePointer, JSON.stringify({ id: 'legacy-worker' }));
  const baseLane: DelegatedWorkerLane = {
    id: laneId,
    executorThreadId,
    threadId: 'parent-thread',
    backend: 'agy',
    workingDirectory: root,
    workspaceGeneration: 0,
    state: 'dirty',
    createdAt: 1,
    updatedAt: 1,
    contextGeneration: 1,
  };

  // Error on readdirSync(laneHome) inside hasAgyLaneHomeContent
  const origReaddirSync = fs.readdirSync;
  const readdirSpy = vi.spyOn(fs, 'readdirSync').mockImplementation(((target: any, ...rest: any[]) => {
    if (String(target) === laneHome) throw Object.assign(new Error(`Simulated ${code}`), { code });
    return (origReaddirSync as any)(target, ...rest);
  }) as typeof fs.readdirSync);
  try {
    expect(shouldRetainAgyWorkerLaneFiles(baseLane, root)).toBe(true);
  } finally {
    readdirSpy.mockRestore();
  }

  // Error on readFileSync(pointer) even when group exit is confirmed
  const origReadFileSync = fs.readFileSync;
  const readSpy = vi.spyOn(fs, 'readFileSync').mockImplementation(((target: any, ...rest: any[]) => {
    if (String(target) === lanePointer) throw Object.assign(new Error(`Simulated ${code}`), { code });
    return (origReadFileSync as any)(target, ...rest);
  }) as typeof fs.readFileSync);
  try {
    expect(shouldRetainAgyWorkerLaneFiles({ ...baseLane, nativeGroupExitGeneration: 1 }, root)).toBe(true);
  } finally {
    readSpy.mockRestore();
  }

  // Error on lstatSync(laneHome)
  const origLstatSync = fs.lstatSync;
  const lstatSpy = vi.spyOn(fs, 'lstatSync').mockImplementation(((target: any, ...rest: any[]) => {
    if (String(target) === laneHome) throw Object.assign(new Error(`Simulated ${code}`), { code });
    return (origLstatSync as any)(target, ...rest);
  }) as typeof fs.lstatSync);
  try {
    expect(shouldRetainAgyWorkerLaneFiles(baseLane, root)).toBe(true);
  } finally {
    lstatSpy.mockRestore();
  }
});
