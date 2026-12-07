import fs from 'fs';
import path from 'path';
import { openHistoryAnchor } from '../delegation/HistoryAnchor';
import { historyIdentity, type HistoryEntry } from '../delegation/NativeHistoryFiles';

/** One absent-at-reservation metadata leaf, captured immediately after our own write.
 * No directory inventory, recursive deletion, prefix authorization, or history traversal. */
export class SettingsPreviewFile {
  private readonly absent: boolean;
  private written?: fs.BigIntStats;
  private parent?: fs.BigIntStats;

  constructor(private readonly file: string) {
    this.absent = !fs.lstatSync(file, { throwIfNoEntry: false });
  }

  recordWrite(): void {
    if (!this.absent) return;
    try {
      const parent = path.dirname(this.file);
      if (fs.realpathSync(parent) !== parent) return;
      const stat = fs.lstatSync(this.file, { bigint: true });
      if (!stat.isFile() || stat.nlink !== 1n) return;
      this.written = stat;
      this.parent = fs.lstatSync(parent, { bigint: true });
    } catch { /* Missing capture authority retains this exact leaf. */ }
  }

  async remove(): Promise<void> {
    if (!this.written || !this.parent) return;
    let file: HistoryEntry;
    try { file = await historyIdentity(this.file, 'file'); }
    catch { return; }
    const root = await historyIdentity(path.dirname(this.file), 'directory');
    const old = this.written;
    if (root.dev !== String(this.parent.dev) || root.ino !== String(this.parent.ino)
      || file.dev !== String(old.dev) || file.ino !== String(old.ino)
      || file.size !== String(old.size) || file.mtime !== String(old.mtimeNs)) return;
    const anchor = await openHistoryAnchor(root, [file]);
    try { await anchor.remove(file); }
    finally { await anchor.close(); }
  }
}
