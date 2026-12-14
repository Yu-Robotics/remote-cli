import { realpathSync } from 'fs';
import path from 'path';
import os from 'os';

/**
 * Working-directory selection and independently restricted local file reads.
 */
export class DirectoryGuard {
  private allowedDirs: Set<string>;
  private homeDir: string;

  constructor(allowedDirectories: string[]) {
    this.allowedDirs = new Set(allowedDirectories);
    this.homeDir = os.homedir();
  }

  /**
   * Normalize path
   * @param targetPath Target path (supports ~, relative paths, absolute paths)
   * @param cwd Current working directory (for resolving relative paths)
   * @returns Normalized absolute path
   */
  normalizePath(targetPath: string, cwd?: string): string {
    if (!targetPath || targetPath.trim() === '') {
      throw new Error('Path cannot be empty');
    }

    if (targetPath.includes('\0')) throw new Error('Invalid path');
    if (targetPath === '~' || targetPath.startsWith('~/') || (path.sep === '\\' && targetPath.startsWith('~\\'))) {
      return path.resolve(path.join(this.homeDir, targetPath.slice(2)));
    }
    return path.resolve(cwd || process.cwd(), targetPath);
  }

  /** Apply the same protected-directory policy to typed paths and browser choices. */
  isWorkingDirectoryAllowed(targetPath: string, cwd?: string): boolean {
    const normalized = this.normalizePath(targetPath, cwd);
    const root = path.parse(normalized).root;
    if (normalized === root) return false;
    if (process.platform === 'win32') {
      if (/^\\\\[?.]\\/.test(normalized)) return false;
      const first = normalized.slice(root.length).split(path.sep)[0].replace(/[ .]+$/, '').toLowerCase();
      return !['windows', 'program files', 'program files (x86)', 'programdata', 'system volume information'].includes(first);
    }
    const value = process.platform === 'darwin' ? normalized.toLowerCase() : normalized;
    const protectedPaths = ['/etc', '/var', '/usr', '/bin', '/sbin', '/System', '/Library', '/boot', '/dev', '/proc', '/sys'];
    if (process.platform === 'darwin') protectedPaths.push('/system', '/library', '/private/etc');
    return !protectedPaths.some(dir => value === dir || value.startsWith(dir + path.sep));
  }

  /**
   * Check an explicitly guarded local file read, independently of working-directory selection.
   * @param targetPath Target path
   * @param cwd Current working directory
   * @returns Whether it is safe
   */
  isSafePath(targetPath: string, cwd?: string): boolean {
    try {
      const normalized = this.normalizePath(targetPath, cwd);

      // Check if it's a system directory
      const systemDirs = ['/etc', '/var', '/usr', '/bin', '/sbin', '/System', '/Library', '/boot', '/dev', '/proc', '/sys'];
      if (systemDirs.some(sysDir => normalized === sysDir || normalized.startsWith(sysDir + path.sep))) {
        return false;
      }

      // Check if outside user home directory (for absolute paths)
      if (path.isAbsolute(targetPath) && !targetPath.startsWith('~/')) {
        if (!normalized.startsWith(this.homeDir)) {
          return false;
        }
      }

      // Check if in allowed directories list
      if (this.allowedDirs.size === 0) {
        return false;
      }

      for (const allowedDir of this.allowedDirs) {
        const normalizedAllowedDir = this.normalizePath(allowedDir, cwd);

        // Check if it's the allowed directory itself or its subdirectory
        if (normalized === normalizedAllowedDir || normalized.startsWith(normalizedAllowedDir + path.sep)) {
          return true;
        }
      }

      return false;
    } catch (error) {
      return false;
    }
  }

  /**
   * Resolve working directory
   * @param targetPath Target path
   * @param cwd Current working directory
   * @returns Normalized working directory
   * @throws If path is not safe
   */
  resolveWorkingDirectory(targetPath: string, cwd?: string): string {
    const normalized = this.normalizePath(targetPath, cwd);

    const denied = () => new Error(`Path ${normalized} is not allowed as a working directory. Choose a non-system directory.`);
    if (!this.isWorkingDirectoryAllowed(normalized)) throw denied();
    // Preserve the selected spelling for session identity, but reject aliases to protected paths.
    let canonical: string;
    try { canonical = realpathSync.native(normalized); }
    catch (error) {
      // The caller checks existence before switching. A stale cwd must still allow /cd recovery.
      if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return normalized;
      throw error;
    }
    if (!this.isWorkingDirectoryAllowed(canonical)) throw denied();

    return normalized;
  }

  /**
   * Check if all paths are safe
   * @param paths Path list
   * @param cwd Current working directory
   * @returns Whether all are safe
   */
  areAllPathsSafe(paths: string[], cwd?: string): boolean {
    if (paths.length === 0) {
      return true;
    }

    return paths.every(p => this.isSafePath(p, cwd));
  }

  /**
   * Get allowed directories list
   * @returns Allowed directories list
   */
  getAllowedDirectories(): string[] {
    return Array.from(this.allowedDirs);
  }

  /**
   * Add allowed directory
   * @param directory Directory path
   */
  addAllowedDirectory(directory: string): void {
    if (!this.allowedDirs.has(directory)) {
      this.allowedDirs.add(directory);
    }
  }

  /**
   * Remove allowed directory
   * @param directory Directory path
   */
  removeAllowedDirectory(directory: string): void {
    this.allowedDirs.delete(directory);
  }
}
