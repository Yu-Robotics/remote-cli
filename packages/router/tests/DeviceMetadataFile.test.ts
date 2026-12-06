import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { DeviceMetadataFile } from '../src/storage/DeviceMetadataFile';

describe('serialized device metadata file', () => {
  let root: string, filename: string, file: DeviceMetadataFile<{ value: number }>;
  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'device-metadata-')));
    filename = path.join(root, 'metadata.json');
    file = new DeviceMetadataFile(filename, () => ({ value: 0 }), (value): value is { value: number } =>
      !!value && typeof value === 'object' && Number.isSafeInteger((value as { value: number }).value));
  });
  afterEach(async () => { vi.restoreAllMocks(); await fs.rm(root, { recursive: true, force: true }); });

  it('copies a selected read without exposing the authoritative object', async () => {
    expect(file.readSelected(data => data.value)).toBeUndefined();
    await file.initialize();
    const selected = file.readSelected(data => ({ nested: data }))!;
    selected.nested.value = 9;
    expect(file.read()).toEqual({ value: 0 });
  });

  it('serializes a mutation submitted immediately after initialization', async () => {
    const initializing = file.initialize(), writing = file.mutate(draft => { draft.value++; });
    expect(await initializing).toBe(true); expect(await writing).toBe(true);
    expect(file.read()).toEqual({ value: 1 });
    expect(JSON.parse(await fs.readFile(filename, 'utf8'))).toEqual({ value: 1 });
  });

  it('orders reinitialization between accepted writes without losing the later mutation', async () => {
    await file.initialize(); await file.mutate(draft => { draft.value = 1; });
    const read = fs.readFile.bind(fs); let entered!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(fs, 'readFile').mockImplementationOnce(async (...args: Parameters<typeof fs.readFile>) => {
      entered(); await gate; return read(...args);
    });
    const loading = file.initialize(); await started;
    const writing = file.mutate(draft => { draft.value++; });
    release(); expect(await loading).toBe(true); expect(await writing).toBe(true);
    expect(file.read()).toEqual({ value: 2 });
    expect(JSON.parse(await fs.readFile(filename, 'utf8'))).toEqual({ value: 2 });
  });

  it('seals admission immediately and drains all accepted mutations before cleanup', async () => {
    await file.initialize();
    const rename = fs.rename.bind(fs);
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(fs, 'rename').mockImplementationOnce(async (...args) => {
      entered(); await gate; return rename(...args);
    });
    const first = file.mutate(draft => { draft.value++; });
    const second = file.mutate(draft => { draft.value++; });
    await started;
    let stopped = false;
    const stopping = file.stop().then(() => { stopped = true; });
    try {
      const late = vi.fn();
      expect(await file.mutate(late)).toBe(false);
      expect(await file.initialize()).toBe(false);
      expect(late).not.toHaveBeenCalled();
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(stopped).toBe(false);
    } finally { release(); await Promise.all([first, second, stopping]); }
    await expect(file.stop()).resolves.toBeUndefined();
    expect(JSON.parse(await fs.readFile(filename, 'utf8'))).toEqual({ value: 2 });
    expect(await fs.readdir(root)).toEqual(['metadata.json']);
  });

  it('reports a swallowed persistence failure when stopping, without reopening admission', async () => {
    await file.initialize();
    vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('Synthetic metadata write failure'));
    await expect(file.mutate(draft => { draft.value++; })).rejects.toThrow('write failed');
    vi.spyOn(fs, 'lstat').mockRejectedValueOnce(Object.assign(new Error('Synthetic reconciliation failure'), { code: 'EACCES' }));
    expect(await file.initialize()).toBe(false);
    await expect(file.stop()).rejects.toThrow('write failed');
    await expect(file.stop()).rejects.toThrow('write failed');
    expect(await file.mutate(draft => { draft.value++; })).toBe(false);
    expect(await fs.readdir(root)).toEqual([]);
  });

  it('does not turn a stale accepted mutation into a shutdown failure', async () => {
    await file.initialize();
    const writing = file.mutate(draft => { draft.value++; }, () => false);
    await expect(file.stop()).resolves.toBeUndefined();
    expect(await writing).toBe(false);
    expect(await fs.readdir(root)).toEqual([]);
  });

  it('does not overwrite directories or linked files and propagates read failures as unavailable', async () => {
    await fs.mkdir(filename);
    expect(await file.initialize()).toBe(false);
    await expect(file.mutate(draft => { draft.value = 1; })).rejects.toThrow('unavailable');
    expect((await fs.lstat(filename)).isDirectory()).toBe(true);
    const stat = await fs.lstat(filename);
    vi.spyOn(fs, 'lstat').mockResolvedValue({ ...stat, isFile: () => true, nlink: 2 } as any);
    expect(await file.initialize()).toBe(false);
    vi.spyOn(fs, 'lstat').mockRejectedValue(Object.assign(new Error('Synthetic read error'), { code: 'EACCES' }));
    expect(await file.initialize()).toBe(false);
    await expect(file.stop()).resolves.toBeUndefined();
  });
});
