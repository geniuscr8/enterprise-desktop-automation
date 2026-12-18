/**
 * Secrets storage ports (src/security/secretsStore.ts)
 *
 * Two implementations:
 *  - InMemorySecretsStore: tests / non-persistent dev usage.
 *  - SafeStorageSecretsStore: encrypted-at-rest blobs backed by Electron's
 *    `safeStorage`. The desktop layer (main process only) injects the three
 *    safeStorage primitives — this module never imports electron.
 *
 * Contract note: all methods are SYNCHRONOUS on purpose. `createSecretResolver`
 * must hand core a plain `(name) => string | null` function (core's
 * `SecretResolver`), which cannot await promises.
 *
 * SECURITY INVARIANTS:
 *  - Never fall back to plaintext when encryption is unavailable (throw).
 *  - Never log or embed secret values in errors.
 *  - Tenant/key identifiers are validated against ^[a-zA-Z0-9._-]+$ and may
 *    not be '.' or '..', which blocks path traversal outside baseDir.
 */

import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** Storage contract shared by all secret backends (fully synchronous). */
export interface SecretsStore {
  setSecret(tenantId: string, key: string, value: string): void;
  /** Missing secret → null (never throws for absence). */
  resolveSecret(tenantId: string, key: string): string | null;
  deleteSecret(tenantId: string, key: string): void;
  status(tenantId: string, keys: string[]): { configured: string[]; missing: string[] };
}

/** Identifier segment validation: blocks traversal and separators. */
const SEGMENT_RE = /^[a-zA-Z0-9._-]+$/;

/**
 * Validate a tenant/key path segment. Throws (without echoing the value) when
 * the segment could escape the store directory.
 */
function assertSegment(kind: 'tenant' | 'key', value: string): string {
  if (!SEGMENT_RE.test(value) || value === '.' || value === '..') {
    throw new Error(`Invalid ${kind} identifier for secrets store`);
  }
  return value;
}

function isSegmentValid(value: string): boolean {
  return SEGMENT_RE.test(value) && value !== '.' && value !== '..';
}

/** True only when `p` exists and is a regular file. */
function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * Map-based store keyed `${tenantId}::${key}`. Values live only in process
 * memory; intended for tests and ephemeral runs.
 */
export class InMemorySecretsStore implements SecretsStore {
  #data = new Map<string, Map<string, string>>();

  #bucket(tenantId: string): Map<string, string> {
    let bucket = this.#data.get(tenantId);
    if (!bucket) {
      bucket = new Map<string, string>();
      this.#data.set(tenantId, bucket);
    }
    return bucket;
  }

  setSecret(tenantId: string, key: string, value: string): void {
    this.#bucket(tenantId).set(key, value);
  }

  resolveSecret(tenantId: string, key: string): string | null {
    return this.#data.get(tenantId)?.get(key) ?? null;
  }

  deleteSecret(tenantId: string, key: string): void {
    this.#data.get(tenantId)?.delete(key);
  }

  status(tenantId: string, keys: string[]): { configured: string[]; missing: string[] } {
    const bucket = this.#data.get(tenantId);
    const configured: string[] = [];
    const missing: string[] = [];
    for (const key of keys) {
      (bucket?.has(key) ? configured : missing).push(key);
    }
    return { configured, missing };
  }
}

/**
 * The three safeStorage primitives, injected by the desktop layer so this
 * module stays Electron-free and unit-testable.
 */
export interface SafeStorageAdapter {
  isEncryptionAvailable: () => boolean;
  encryptString: (plain: string) => Buffer;
  decryptString: (blob: Buffer) => string;
}

/**
 * Encrypted-at-rest store: `<baseDir>/<tenantId>/<key>.bin` holds the
 * safeStorage-encrypted bytes of the secret. Synchronous fs throughout.
 */
export class SafeStorageSecretsStore implements SecretsStore {
  #baseDir: string;
  #adapter: SafeStorageAdapter;

  constructor(opts: { baseDir: string } & SafeStorageAdapter) {
    this.#baseDir = opts.baseDir;
    this.#adapter = {
      isEncryptionAvailable: opts.isEncryptionAvailable,
      encryptString: opts.encryptString,
      decryptString: opts.decryptString,
    };
  }

  /** Validated blob path; throws on traversal attempts. */
  #pathFor(tenantId: string, key: string): string {
    const tenant = assertSegment('tenant', tenantId);
    const name = assertSegment('key', key);
    return join(this.#baseDir, tenant, `${name}.bin`);
  }

  setSecret(tenantId: string, key: string, value: string): void {
    // Validate first so bad identifiers fail even before the availability check.
    const file = this.#pathFor(tenantId, key);
    if (!this.#adapter.isEncryptionAvailable()) {
      // Hard failure — plaintext fallback is never acceptable.
      throw new Error('Safe storage encryption is not available on this platform');
    }
    const blob = this.#adapter.encryptString(value);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, blob);
  }

  resolveSecret(tenantId: string, key: string): string | null {
    const file = this.#pathFor(tenantId, key);
    if (!isFile(file)) return null;
    try {
      return this.#adapter.decryptString(readFileSync(file));
    } catch {
      // Generic on purpose: never leak blob contents or crypto details.
      throw new Error('Failed to decrypt secret');
    }
  }

  deleteSecret(tenantId: string, key: string): void {
    const file = this.#pathFor(tenantId, key);
    rmSync(file, { force: true });
  }

  status(tenantId: string, keys: string[]): { configured: string[]; missing: string[] } {
    assertSegment('tenant', tenantId);
    const configured: string[] = [];
    const missing: string[] = [];
    for (const key of keys) {
      if (!isSegmentValid(key)) {
        missing.push(key);
        continue;
      }
      (isFile(this.#pathFor(tenantId, key)) ? configured : missing).push(key);
    }
    return { configured, missing };
  }
}

/**
 * Build a core-compatible `SecretResolver` bound to one tenant. Requires a
 * synchronous store (both provided stores are synchronous); a missing secret
 * resolves to `null` as core expects.
 */
export function createSecretResolver(
  store: SecretsStore,
  tenantId: string
): (name: string) => string | null {
  return (name: string) => store.resolveSecret(tenantId, name) ?? null;
}
