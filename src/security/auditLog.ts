/**
 * Tamper-evident append-only audit log (src/security/auditLog.ts)
 *
 * JSONL file where every entry carries `prevHash` (previous entry's hash, or
 * 'GENESIS' for the first) and `hash` = sha256 over a canonical pipe-joined
 * payload. Any edit or deletion of a historical line breaks verification.
 *
 * Rotation: when the active file exceeds `maxFileBytes` it is renamed to
 * `<file>.1` (replacing an older rotation) before the next append; the hash
 * chain restarts from GENESIS in each fresh file, which `verify()` accepts
 * because it validates per-file chains.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { createHash } from 'node:crypto';

/** One append-only audit record with hash-chain linkage. */
export interface AuditEntry {
  seq: number;
  ts: string;
  actor: string;
  action: string;
  target?: string;
  details?: Record<string, unknown>;
  prevHash: string;
  hash: string;
}

export interface AuditVerifyResult {
  ok: boolean;
  entries: number;
  brokenAtSeq?: number;
  error?: string;
}

export interface AuditExportResult {
  jsonlPath: string;
  entries: number;
}

export interface AuditLoggerOptions {
  file: string;
  /** Actor factory (e.g. current OS user); defaults to 'system'. */
  actor?: () => string;
  /** Injectable clock for deterministic tests. */
  now?: () => Date;
  /** Rotate at this size; default 10 MB. */
  maxFileBytes?: number;
}

const DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024;
const GENESIS_HASH = 'GENESIS';

/**
 * Deterministic entry hash, exported for tests and verification:
 * sha256(`${seq}|${ts}|${actor}|${action}|${target}|${JSON.stringify(details)}|${prevHash}`).
 * Undefined target/details stringify as 'undefined' — the exact same
 * expression is used at append and verify time, so results always match.
 */
export function computeEntryHash(e: Omit<AuditEntry, 'hash'>): string {
  const payload = `${e.seq}|${e.ts}|${e.actor}|${e.action}|${e.target}|${JSON.stringify(e.details)}|${e.prevHash}`;
  return createHash('sha256').update(payload, 'utf8').digest('hex');
}

/**
 * Append-only JSONL audit logger with SHA-256 hash chaining. Synchronous fs
 * so an entry is durable before the audited action proceeds.
 */
export class AuditLogger {
  #file: string;
  #actor: () => string;
  #now: () => Date;
  #maxFileBytes: number;

  constructor(opts: AuditLoggerOptions) {
    this.#file = opts.file;
    this.#actor = opts.actor ?? (() => 'system');
    this.#now = opts.now ?? (() => new Date());
    this.#maxFileBytes = opts.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  }

  /** Path of the active audit file. */
  get file(): string {
    return this.#file;
  }

  /**
   * Append one entry: seq = last seq + 1 (0 when empty), prevHash = last
   * hash or 'GENESIS'. Rotates the file first when it grew beyond
   * `maxFileBytes` (rename to `<file>.1`, overwriting any old rotation).
   */
  append(action: string, target?: string, details?: Record<string, unknown>): AuditEntry {
    mkdirSync(dirname(this.#file), { recursive: true });
    this.#rotateIfNeeded();

    const last = this.#readLastEntry();
    const seq = last ? last.seq + 1 : 0;
    const prevHash = last ? last.hash : GENESIS_HASH;
    const base = {
      seq,
      ts: this.#now().toISOString(),
      actor: this.#actor(),
      action,
      target,
      details,
      prevHash,
    };
    const entry: AuditEntry = { ...base, hash: computeEntryHash(base) };
    appendFileSync(this.#file, `${JSON.stringify(entry)}\n`, 'utf8');
    return entry;
  }

  /**
   * Recompute every stored hash and the prevHash/seq chain. Returns the first
   * broken point (malformed line, seq gap, prevHash mismatch or hash mismatch).
   */
  verify(): AuditVerifyResult {
    const lines = this.#readLines();
    let expectedPrev = GENESIS_HASH;
    let expectedSeq = 0;
    let count = 0;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      let entry: AuditEntry;
      try {
        entry = JSON.parse(line) as AuditEntry;
      } catch {
        return { ok: false, entries: count, error: `Malformed JSON at line ${i + 1}` };
      }
      if (entry.prevHash !== expectedPrev) {
        return {
          ok: false,
          entries: count,
          brokenAtSeq: entry.seq,
          error: `Hash chain broken at seq ${entry.seq}: prevHash mismatch`,
        };
      }
      if (entry.seq !== expectedSeq) {
        return {
          ok: false,
          entries: count,
          brokenAtSeq: entry.seq,
          error: `Sequence gap at seq ${entry.seq}`,
        };
      }
      if (entry.hash !== computeEntryHash(entry)) {
        return {
          ok: false,
          entries: count,
          brokenAtSeq: entry.seq,
          error: `Hash mismatch at seq ${entry.seq}: entry was modified`,
        };
      }
      expectedPrev = entry.hash;
      expectedSeq = entry.seq + 1;
      count += 1;
    }
    return { ok: true, entries: count };
  }

  /** Parsed entries, oldest first; `sinceIso` filters on `ts >= sinceIso`. */
  entries(sinceIso?: string): AuditEntry[] {
    const out: AuditEntry[] = [];
    for (const line of this.#readLines()) {
      try {
        const entry = JSON.parse(line) as AuditEntry;
        if (!sinceIso || entry.ts >= sinceIso) out.push(entry);
      } catch {
        // Skip malformed lines; verify() reports them.
      }
    }
    return out;
  }

  /** Write filtered entries as JSONL to `targetFile`. */
  exportTo(targetFile: string, sinceIso?: string): AuditExportResult {
    const list = this.entries(sinceIso);
    mkdirSync(dirname(targetFile), { recursive: true });
    const body = list.map((entry) => JSON.stringify(entry)).join('\n');
    writeFileSync(targetFile, list.length > 0 ? `${body}\n` : '', 'utf8');
    return { jsonlPath: targetFile, entries: list.length };
  }

  /** Rename to `<file>.1` (replacing old rotation) when over the size cap. */
  #rotateIfNeeded(): void {
    try {
      if (!existsSync(this.#file)) return;
      if (statSync(this.#file).size <= this.#maxFileBytes) return;
      renameSync(this.#file, `${this.#file}.1`);
    } catch {
      // Rotation is best-effort; the append below still proceeds.
    }
  }

  /** Last parseable entry of the active file, or null (fresh/corrupt). */
  #readLastEntry(): AuditEntry | null {
    try {
      if (!existsSync(this.#file)) return null;
      const lines = readFileSync(this.#file, 'utf8').split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i].trim();
        if (!line) continue;
        try {
          return JSON.parse(line) as AuditEntry;
        } catch {
          // Corrupt tail: start a fresh chain; verify() flags the bad line.
          return null;
        }
      }
      return null;
    } catch {
      return null;
    }
  }

  #readLines(): string[] {
    if (!existsSync(this.#file)) return [];
    return readFileSync(this.#file, 'utf8')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  }
}
