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
  });
});
