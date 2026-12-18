/**
 * Versioned tenant config store — src/adapters/playwright/fileStorageDriver.ts
 *
 * Tenant-isolated, append-only config persistence used by the desktop layer.
 *
 * Layout under `rootDir` (the repo's config dir, see `defaultConfigRoot`):
 * - `tenants/<tenantId>/config.json`          — current config
 * - `tenants/<tenantId>/versions/v<N>.json`   — immutable version snapshots
 * - `tenants/<tenantId>/versions/meta.json`   — [{ version, savedAt, actor }]
 *
 * Every write appends a new version; `revert` re-saves an old version as a
 * new one, so history is never rewritten. Tenant ids are sanitized to
 * `[a-zA-Z0-9._-]` before touching the filesystem (traversal guard).
 */

import { promises as fsp, readdirSync } from 'node:fs';
import * as path from 'node:path';

export interface TenantConfigStoreOptions {
  /** Repo config dir that contains (or will contain) `tenants/`. */
  rootDir: string;
}

/** One entry of `versions/meta.json`. */
export interface TenantVersionMeta {
  version: number;
  savedAt: string;
  actor: string;
  note?: string;
}

/** A listed version enriched with currency info. */
export interface TenantVersionInfo extends TenantVersionMeta {
  /** True only for the LATEST version while `config.json` exists. */
  isCurrent: boolean;
}

export interface TenantSaveResult {
  /** Version number written by this save. */
  version: number;
  /** Previous current config (null when none existed). */
  previousRaw: unknown;
}

/** Max number of diff lines emitted per diff() call. */
const DIFF_CAP = 200;

const VERSION_FILE_RE = /^v(\d+)\.json$/;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Defensive parse of a meta.json payload. */
function parseMeta(raw: unknown): TenantVersionMeta[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(isPlainObject).map((e) => ({
    version: typeof e.version === 'number' ? e.version : 0,
    savedAt: typeof e.savedAt === 'string' ? e.savedAt : '',
    actor: typeof e.actor === 'string' ? e.actor : 'unknown',
    note: typeof e.note === 'string' ? e.note : undefined,
  }));
}

/** Recursive leaf diff between two JSON values; appends +/- lines. */
function diffValues(a: unknown, b: unknown, dotPath: string, lines: string[]): void {
  if (a !== undefined && b !== undefined && isPlainObject(a) && isPlainObject(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const key of keys) {
      if (lines.length > DIFF_CAP) return;
      diffValues(a[key], b[key], dotPath ? `${dotPath}.${key}` : key, lines);
    }
    return;
  }
  // undefined = field absent on that side (added / removed leaf).
  const aJson = a === undefined ? undefined : JSON.stringify(a);
  const bJson = b === undefined ? undefined : JSON.stringify(b);
  if (aJson !== bJson) {
    if (aJson !== undefined) lines.push(`- ${dotPath}: ${aJson}`);
    if (bJson !== undefined) lines.push(`+ ${dotPath}: ${bJson}`);
  }
}

export class TenantConfigStore {
  private readonly rootDir: string;

  constructor(opts: TenantConfigStoreOptions) {
    this.rootDir = opts.rootDir;
  }

  /**
   * Sanitize a tenant id: strip everything outside `[a-zA-Z0-9._-]` to make
   * path traversal impossible; throw when nothing remains.
   */
  resolveTenantId(tenantId: string): string {
    const safe = String(tenantId ?? '').replace(/[^a-zA-Z0-9._-]/g, '');
    if (!safe) throw new Error(`Invalid tenant id: ${JSON.stringify(tenantId)}`);
    return safe;
  }

  /** Absolute path of `defaultConfigRoot(appRoot)`-style repo config root. */
  static defaultConfigRoot(appRoot: string): string {
    return path.join(appRoot, 'config');
  }

  private tenantDir(tenantId: string): string {
    return path.join(this.rootDir, 'tenants', tenantId);
  }
  private versionsDir(tenantId: string): string {
    return path.join(this.tenantDir(tenantId), 'versions');
  }
  private configFile(tenantId: string): string {
    return path.join(this.tenantDir(tenantId), 'config.json');
  }
  private versionFile(tenantId: string, version: number): string {
    return path.join(this.versionsDir(tenantId), `v${version}.json`);
  }
  private metaFile(tenantId: string): string {
    return path.join(this.versionsDir(tenantId), 'meta.json');
  }

  private async readJson(file: string): Promise<unknown> {
    const text = await fsp.readFile(file, 'utf8');
    return JSON.parse(text) as unknown;
  }

  /** Highest known version = max over version files AND meta entries. */
  private async maxVersion(tenantId: string): Promise<number> {
    let max = 0;
    try {
      for (const name of readdirSync(this.versionsDir(tenantId), { withFileTypes: true })) {
        if (!name.isFile()) continue;
        const m = VERSION_FILE_RE.exec(name.name);
        if (m) max = Math.max(max, Number.parseInt(m[1], 10) || 0);
      }
    } catch {
      // versions dir missing → only meta can contribute
    }
    try {
      for (const entry of parseMeta(await this.readJson(this.metaFile(tenantId)))) {
        max = Math.max(max, entry.version);
      }
    } catch {
      // meta missing → ignore
    }
    return max;
  }

  private async readMeta(tenantId: string): Promise<TenantVersionMeta[]> {
    try {
      return parseMeta(await this.readJson(this.metaFile(tenantId)));
    } catch {
      return [];
    }
  }

  /**
   * Persist `raw` as the tenant's current config and append an immutable
   * version snapshot. Returns the new version number and the previous
   * current config (null when this is the first save).
   */
  async save(tenantId: string, raw: unknown, actor: string): Promise<TenantSaveResult> {
    const id = this.resolveTenantId(tenantId);
    await fsp.mkdir(this.versionsDir(id), { recursive: true });

    const previousRaw = await this.load(id);
    const next = (await this.maxVersion(id)) + 1;

    const body = JSON.stringify(raw, null, 2);
    await fsp.writeFile(this.versionFile(id, next), body, 'utf8');

    const meta = await this.readMeta(id);
    meta.push({ version: next, savedAt: new Date().toISOString(), actor });
    await fsp.writeFile(this.metaFile(id), JSON.stringify(meta, null, 2), 'utf8');

    await fsp.writeFile(this.configFile(id), body, 'utf8');
    return { version: next, previousRaw };
  }

  /** Current config, or null when the tenant has none. */
  async load(tenantId: string): Promise<unknown> {
    const id = this.resolveTenantId(tenantId);
    try {
      return await this.readJson(this.configFile(id));
    } catch {
      return null;
    }
  }

  /** All known versions (meta order) with `isCurrent` on the latest one. */
  async listVersions(tenantId: string): Promise<TenantVersionInfo[]> {
    const id = this.resolveTenantId(tenantId);
    const meta = await this.readMeta(id);
    if (meta.length === 0) return [];
    let configExists = false;
    try {
      await fsp.access(this.configFile(id));
      configExists = true;
    } catch {
      configExists = false;
    }
    const latest = meta.reduce((acc, e) => Math.max(acc, e.version), 0);
    return meta.map((e) => ({
      version: e.version,
      savedAt: e.savedAt,
      actor: e.actor,
      ...(e.note !== undefined ? { note: e.note } : {}),
      isCurrent: configExists && e.version === latest,
    }));
  }

  /** A specific version snapshot, or null when it does not exist. */
  async readVersion(tenantId: string, version: number): Promise<unknown> {
    const id = this.resolveTenantId(tenantId);
    try {
      return await this.readJson(this.versionFile(id, version));
    } catch {
      return null;
    }
  }

  /**
   * Structural diff of `version` versus the current config: lines
   * `- <path>: <old>` / `+ <path>: <new>` for changed, added and removed
   * leaf fields (objects are recursed; arrays compare as whole values),
   * capped at 200 lines.
   */
  async diff(tenantId: string, version: number): Promise<string> {
    const id = this.resolveTenantId(tenantId);
    const oldRaw = await this.readVersion(id, version);
    if (oldRaw === null) {
      throw new Error(`Version ${version} not found for tenant ${id}`);
    }
    const currentRaw = await this.load(id);
    const lines: string[] = [];
    diffValues(oldRaw, currentRaw, '', lines);
    if (lines.length > DIFF_CAP) {
      lines.length = DIFF_CAP;
      lines.push(`... (diff truncated at ${DIFF_CAP} lines)`);
    }
    return lines.join('\n');
  }

  /**
   * Restore an old version: its content is re-saved as a NEW version, so
   * history stays append-only. Returns the newly created version number.
   */
  async revert(tenantId: string, version: number, actor: string): Promise<{ version: number }> {
    const id = this.resolveTenantId(tenantId);
    const raw = await this.readVersion(id, version);
    if (raw === null) {
      throw new Error(`Version ${version} not found for tenant ${id}`);
    }
    const saved = await this.save(id, raw, actor);
    return { version: saved.version };
  }
}

/** Repo config root: `<appRoot>/config` (contains `tenants/`). */
export function defaultConfigRoot(appRoot: string): string {
  return path.join(appRoot, 'config');
}

/** Factory: create a TenantConfigStore rooted at `rootDir`. */
export function createTenantConfigStore(opts: TenantConfigStoreOptions): TenantConfigStore {
  return new TenantConfigStore(opts);
}
