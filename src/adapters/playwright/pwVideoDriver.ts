/**
 * Playwright video adapter — src/adapters/playwright/pwVideoDriver.ts
 *
 * Implements the pure `VideoDriver` port (src/core/drivers.ts). Playwright
 * records each context into `<dir>/*.webm`; after the session is closed the
 * freshest recording is moved to its final artifact path.
 *
 * Mirrors core.mjs `finalizeVideo` semantics exactly: best-effort, returns
 * the target path on success or null when nothing was produced / any step
 * failed. An injected `FsStorageDriver` is used for directory probes and the
 * rename when provided; node:fs is used directly otherwise (and always for
 * the binary copy+unlink fallback, since the StorageDriver port is text-only).
 */

import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { VideoDriver } from '../../core/drivers';
import type { FsStorageDriver } from './pwDownloadDriver';

export interface PwVideoDriverOptions {
  /** Optional storage adapter used for exists/list/rename/remove. */
  storage?: FsStorageDriver;
}

export class PwVideoDriver implements VideoDriver {
  private readonly storage: FsStorageDriver | null;

  constructor(opts: PwVideoDriverOptions = {}) {
    this.storage = opts.storage ?? null;
  }

  private async pathExists(p: string): Promise<boolean> {
    if (this.storage) return this.storage.exists(p);
    try {
      await fs.access(p);
      return true;
    } catch {
      return false;
    }
  }

  /** Direct child file names of `p` (empty when missing). */
  private async listFiles(p: string): Promise<string[]> {
    if (this.storage) return this.storage.listFiles(p);
    try {
      const entries = await fs.readdir(p, { withFileTypes: true });
      return entries.filter((e) => e.isFile()).map((e) => e.name);
    } catch {
      return [];
    }
  }

  private async mtimeMs(p: string): Promise<number> {
    if (this.storage) return this.storage.mtimeMs(p);
    try {
      const st = await fs.stat(p);
      return st.mtimeMs;
    } catch {
      return 0;
    }
  }

  private async ensureDir(p: string): Promise<void> {
    if (this.storage) {
      await this.storage.ensureDir(p);
      return;
    }
    await fs.mkdir(p, { recursive: true });
  }

  private async rename(from: string, to: string): Promise<void> {
    if (this.storage) {
      await this.storage.rename(from, to);
      return;
    }
    await fs.rename(from, to);
  }

  private async remove(p: string): Promise<void> {
    if (this.storage) {
      await this.storage.remove(p);
      return;
    }
    await fs.rm(p, { recursive: true, force: true });
  }

  /**
   * Pick the freshest `.webm` in `videoDir` (excluding `targetPath`) and move
   * it to `targetPath`. Returns the final path, or null when no recording
   * was produced (or any filesystem step failed — best effort, like core.mjs).
   */
  async finalize(videoDir: string, targetPath: string): Promise<string | null> {
    const dir = path.resolve(videoDir);
    const target = path.resolve(targetPath);
    try {
      if (!(await this.pathExists(dir))) return null;

      const targetBase = path.basename(target);
      const candidates: Array<{ file: string; mtime: number }> = [];
      for (const name of await this.listFiles(dir)) {
        if (!name.toLowerCase().endsWith('.webm')) continue;
        if (name === targetBase) continue;
        const file = path.join(dir, name);
        candidates.push({ file, mtime: await this.mtimeMs(file) });
      }
      if (candidates.length === 0) return null;

      // Newest recording wins.
      candidates.sort((a, b) => b.mtime - a.mtime);
      const source = candidates[0].file;

      await this.ensureDir(path.dirname(target));
      try {
        await this.rename(source, target);
      } catch {
        // Cross-device rename fails → copy + unlink fallback.
        const data = await fs.readFile(source);
        await fs.writeFile(target, data);
        await this.remove(source);
      }
      return target;
    } catch {
      return null;
    }
  }
}

/** Factory: create a PwVideoDriver with optional storage injection. */
export function createPwVideoDriver(opts: PwVideoDriverOptions = {}): PwVideoDriver {
  return new PwVideoDriver(opts);
}
