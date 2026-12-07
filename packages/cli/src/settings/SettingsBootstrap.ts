import fs from 'fs';
import path from 'path';

/** Absence check only, never deletion authority. Retain all unknown sidecars. */
export function hasNoSettingsSelection(pointer: string): boolean {
  try {
    const parent = path.dirname(pointer);
    if (fs.realpathSync(parent) !== path.resolve(parent) || !fs.lstatSync(parent).isDirectory()) return false;
    const name = path.basename(pointer);
    return !fs.readdirSync(path.dirname(pointer)).some(entry => entry === name || entry.startsWith(name + '.'));
  } catch { return false; }
}

/** Snapshot one selection entry, never traversing or modifying native history. */
export function captureSettingsSelection(pointer: string): () => void {
  const read = () => {
    const parent = path.dirname(pointer);
    if (fs.realpathSync(parent) !== path.resolve(parent)) throw new Error('Settings selection is redirected.');
    const stat = fs.lstatSync(pointer, { bigint: true, throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink !== 1n)) throw new Error('Settings selection identity is unconfirmed.');
    return stat ? [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':') : undefined;
  };
  const original = read();
  return () => { if (read() !== original) throw new Error('Settings selection changed.'); };
}
