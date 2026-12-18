/**
 * Filesystem storage adapter — src/adapters/playwright/pwDownloadDriver.ts
 *
 * Implements the pure `StorageDriver` port (src/core/drivers.ts) on node:fs.
 * The core hands over *logical* artifact paths (e.g. "admin/21-dashboard.jpg");
 * `resolve()` maps them against `rootDir` (or `process.cwd()` when unset).
 *
 * Also hosts `enforceRetention` (method + standalone), used by the desktop
 * layer after runs to prune download/screenshot directories.
 */

import { promises as fsp, readdirSync } from 'node:fs';
import * as path from 'node:path';
import type { StorageDriver } from '../../core/drivers';

/** Retention policy applied to artifact directories after a run. */
export interface RetentionPolicy {
  /** Keep at most this many files (oldest deleted first). */
  maxFiles?: number;
  /** Delete files whose mtime is older than this many days. */
  maxAgeDays?: number;
}

export interface FsStorageDriverOptions {
  /** Base directory for logical (relative) artifact paths. */
  rootDir?: string;
  /** Default policy used by the `enforceRetention` method. */
  retention?: RetentionPolicy;
}

export class FsStorageDriver implements StorageDriver {
  private readonly rootDir?: string;
  private readonly retention: RetentionPolicy;

  constructor(opts: FsStorageDriverOptions = {}) {
    this.rootDir = opts.rootDir;
    this.retention = opts.retention ?? {};
  }

  /** Absolute path for a logical path (absolute input passes through). */
  private resolve(p: string): string {
    if (path.isAbsolute(p)) return p;
    return path.join(this.rootDir ?? process.cwd(), p);
  }

  async ensureDir(p: string): Promise<void> {
    await fsp.mkdir(this.resolve(p), { recursive: true });
  }

  async writeFile(p: string, data: string | Uint8Array): Promise<void> {
    const resolved = this.resolve(p);
    await fsp.mkdir(path.dirname(resolved), { recursive: true });
    await fsp.writeFile(resolved, data);
  }

  async readFile(p: string): Promise<string> {
    return fsp.readFile(this.resolve(p), 'utf8');
  }

  async exists(p: string): Promise<boolean> {
    try {
      await fsp.access(this.resolve(p));
      return true;
    } catch {
      return false;
    }
  }

  /** Direct child FILE names of a directory (empty when missing). */
  async listFiles(p: string): Promise<string[]> {
    try {
      const entries = readdirSync(this.resolve(p), { withFileTypes: true });
      return entries.filter((e) => e.isFile()).map((e) => e.name);
    } catch {
      return [];
    }
  }

  /** Modification time in ms; 0 when the path is missing/unreadable. */
  async mtimeMs(p: string): Promise<number> {
    try {
      const st = await fsp.stat(this.resolve(p));
      return st.mtimeMs;
    } catch {
      return 0;
    }
  }

  async rename(from: string, to: string): Promise<void> {
    const resolvedTo = this.resolve(to);
    await fsp.mkdir(path.dirname(resolvedTo), { recursive: true });
    await fsp.rename(this.resolve(from), resolvedTo);
  }

  async remove(p: string): Promise<void> {
    await fsp.rm(this.resolve(p), { recursive: true, force: true });
  }

  /** Prune `dir` with this driver's default policy. See `enforceRetention`. */
  async enforceRetention(dir: string): Promise<string[]> {
    return enforceRetention(this, dir, this.retention);
  }
}

/**
 * Delete files in `dir` beyond the retention policy: everything older than
 * `maxAgeDays`, then the oldest files beyond `maxFiles`. Returns the deleted
 * absolute paths. Logging is the caller's job.
 */
export async function enforceRetention(
  storage: Pick<StorageDriver, 'listFiles' | 'mtimeMs' | 'remove'>,
  dir: string,
  retention: RetentionPolicy
): Promise<string[]> {
  const { maxFiles, maxAgeDays } = retention;
  if (maxFiles === undefined && maxAgeDays === undefined) return [];

  const names = await storage.listFiles(dir);
  const entries: Array<{ name: string; mtime: number }> = [];
  for (const name of names) {
    entries.push({ name, mtime: await storage.mtimeMs(`${dir}/${name}`) });
  }
  // Oldest first (mtime 0 = unknown → treated as oldest).
  entries.sort((a, b) => a.mtime - b.mtime);

  const deleted: string[] = [];
  const remove = async (name: string): Promise<void> => {
    await storage.remove(`${dir}/${name}`);
    deleted.push(`${dir}/${name}`);
  };

  if (maxAgeDays !== undefined && maxAgeDays >= 0) {
    const cutoff = Date.now() - maxAgeDays * 86_400_000;
    for (const entry of entries) {
      if (entry.mtime < cutoff) await remove(entry.name);
    }
  }

  if (maxFiles !== undefined && maxFiles >= 0) {
    const survivors = entries.filter((e) => !deleted.includes(`${dir}/${e.name}`));
    let excess = survivors.length - maxFiles;
    for (const entry of survivors) {
      if (excess <= 0) break;
      await remove(entry.name);
      excess--;
    }
  }

  return deleted;
}

/** Factory: create an FsStorageDriver rooted at `rootDir`. */
export function createFsStorageDriver(opts: FsStorageDriverOptions = {}): FsStorageDriver {
  return new FsStorageDriver(opts);
}
