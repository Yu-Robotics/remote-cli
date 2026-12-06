import fs from 'fs/promises';
import path from 'path';
import { randomUUID } from 'crypto';
import { syncDirectory } from '../output/Durable';
import { privateDirectory } from '../files/FileIO';

class StaleMetadataMutation extends Error {}

/** One instance per sidecar per Router. Writes serialize and become visible only after fsync. */
export class DeviceMetadataFile<T> {
  private data?: T;
  private tail: Promise<unknown> = Promise.resolve();
  private failure?: Error;
  private writeFailure?: Error;
  private stopped = false;
  constructor(readonly filename: string, private readonly empty: () => T,
    private readonly validate: (value: unknown) => value is T) {}

  get available(): boolean { return this.data !== undefined && !this.failure; }
  read(): T | undefined { return this.available ? structuredClone(this.data) : undefined; }
  /** Copy only the requested view; renderers never clone an entire sidecar per label. */
  readSelected<R>(select: (data: Readonly<T>) => R): R | undefined {
    return this.available ? structuredClone(select(this.data!)) : undefined;
  }

  /** Explicit reinitialization reconciles uncertain replacement; corrupt bytes are never overwritten. */
  initialize(): Promise<boolean> {
    if (this.stopped) return Promise.resolve(false);
    const operation = this.tail.then(() => this.load());
    this.tail = operation.catch(() => undefined);
    return operation;
  }

  /** Seal admission synchronously, then join accepted writes including temporary-file cleanup. */
  async stop(): Promise<void> {
    this.stopped = true;
    await this.tail;
    if (this.writeFailure) throw this.writeFailure;
  }

  private async load(): Promise<boolean> {
    this.data = undefined; this.failure = undefined;
    try {
      let raw: unknown;
      try {
        const stat = await fs.lstat(this.filename);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > 128 * 1024 * 1024) throw new Error('Unsafe metadata file.');
        raw = JSON.parse(await fs.readFile(this.filename, 'utf8'));
      } catch (error: any) {
        if (error.code !== 'ENOENT') throw error;
        // A dangling link is not an absent optional store.
        if (await fs.lstat(this.filename).then(() => true, e => { if (e.code === 'ENOENT') return false; throw e; })) throw error;
        raw = this.empty();
      }
      if (!this.validate(raw)) throw new Error('Invalid metadata schema.');
      this.data = raw; this.writeFailure = undefined;
      return true;
    } catch {
      this.failure = new Error('Device metadata is unavailable; preserve the file and reinitialize after inspection.');
      return false;
    }
  }

  mutate(change: (draft: T) => boolean | void, current = () => true): Promise<boolean> {
    if (this.stopped) return Promise.resolve(false);
    const operation = this.tail.then(async () => {
      if (!this.available) throw this.failure ?? new Error('Device metadata has not been initialized.');
      if (!current()) return false;
      const draft = structuredClone(this.data!);
      if (change(draft) === false) return false;
      if (!this.validate(draft)) throw new Error('Invalid device metadata mutation.');
      try { await this.write(draft, current); }
      catch (error) {
        if (error instanceof StaleMetadataMutation) return false;
        this.writeFailure = this.failure = new Error('Device metadata write failed or replacement is uncertain; reinitialize before retrying.', { cause: error });
        throw this.failure;
      }
      this.data = draft;
      return true;
    });
    this.tail = operation.catch(() => undefined);
    return operation;
  }

  private async write(draft: T, current: () => boolean): Promise<void> {
    const check = () => { if (!current()) throw new StaleMetadataMutation(); };
    check();
    await privateDirectory(path.dirname(this.filename));
    const temporary = `${this.filename}.${randomUUID()}.tmp`;
    let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
    try {
      handle = await fs.open(temporary, 'wx', 0o600);
      await handle.writeFile(JSON.stringify(draft)); await handle.sync();
      await handle.close(); handle = undefined;
      for (let attempt = 0; ; attempt++) {
        check();
        try { await fs.rename(temporary, this.filename); break; }
        catch (error: any) {
          if (process.platform !== 'win32' || attempt >= 5 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
          await new Promise(resolve => setTimeout(resolve, 10 * 2 ** attempt));
        }
      }
      // Never classify a failure after replacement as a cancelled mutation.
      await syncDirectory(path.dirname(this.filename));
    } finally {
      await handle?.close();
      await fs.rm(temporary, { force: true });
    }
  }
}
