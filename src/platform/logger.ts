/**
 * Structured JSONL logger with rotation, ring buffer, PII redaction and
 * child loggers (src/platform/logger.ts)
 *
 * PLATFORM LAYER RULE: never imports electron. When `logDir` is omitted the
 * logger is memory+console only (no fs). Logging must NEVER throw — every
 * filesystem interaction is wrapped in try/catch.
 */
import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { LogSink, LogLevel } from '../core/drivers';

export type LoggerMeta = Record<string, unknown>;

export interface LogEntry {
  ts: string;
  level: LogLevel;
  msg: string;
  runId?: string;
  route?: string;
  [k: string]: unknown;
}

export interface LoggerOptions {
  /** Directory for log files; omit → memory + console only. */
  logDir?: string;
  /** File base name; the active file is `<fileBase>.log`. Default 'automation'. */
  fileBase?: string;
  /** Rotate the active file when it exceeds this size. Default 5 MB. */
  maxFileBytes?: number;
  /** Number of rotated files to keep (`.log.1` .. `.<maxFiles>`). Default 5. */
  maxFiles?: number;
  /** Mirror entries to the console. Default true. */
  console?: boolean;
}

interface SharedState {
  ring: LogEntry[];
  subscribers: Set<(e: LogEntry) => void>;
  dir: string | null;
  filePath: string | null;
  maxFileBytes: number;
  maxFiles: number;
  consoleEnabled: boolean;
  dirReady: boolean;
  sizeKnown: boolean;
  currentSize: number;
}

type Bindings = { runId?: string; route?: string };

const RING_MAX = 1000;
const DEFAULT_MAX_FILE_BYTES = 5 * 1024 * 1024;
const DEFAULT_MAX_FILES = 5;
const DEFAULT_FILE_BASE = 'automation';
const MAX_SCRUB_DEPTH = 6;

/** Keys whose values are always masked before persisting. */
const SENSITIVE_KEY_RE = /pass(word)?|token|secret|authorization|cookie|bearer/i;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const BEARER_RE = /Bearer\s+[A-Za-z0-9\-._~+/=]+/gi;

/** Mask emails and bearer tokens inside a free-form message. */
function scrubText(msg: string): string {
  return msg.replace(BEARER_RE, 'Bearer ***').replace(EMAIL_RE, '[email]');
}

/** Deeply mask values under sensitive keys; strings pass through. */
function scrubDeep(value: unknown, depth: number): unknown {
  if (depth > MAX_SCRUB_DEPTH) return '[truncated]';
  if (Array.isArray(value)) return value.map((v) => scrubDeep(v, depth + 1));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SENSITIVE_KEY_RE.test(k) ? '***' : scrubDeep(v, depth + 1);
    }
    return out;
  }
  return value;
}

/** Mask sensitive top-level meta keys (and nested objects) recursively. */
function scrubMeta(meta: LoggerMeta): LoggerMeta {
  const out: LoggerMeta = {};
  for (const [k, v] of Object.entries(meta)) {
    out[k] = SENSITIVE_KEY_RE.test(k) ? '***' : scrubDeep(v, 1);
  }
  return out;
}

function emitConsole(level: LogLevel, msg: string): void {
  const text = `[${level}] ${msg}`;
  // debug/info go to stdout; warn/error to stderr (lint-friendly, correct streams).
  if (level === 'debug' || level === 'info') {
    process.stdout.write(`${text}\n`);
    return;
  }
  if (level === 'warn') console.warn(text);
  else console.error(text);
}

/**
 * Structured logger implementing core's `LogSink`. Children (via `child()`)
 * merge extra bindings and share the same files, ring buffer and subscribers.
 */
export class Logger implements LogSink {
  #shared: SharedState;
  #bindings: Bindings;

  constructor(opts: LoggerOptions = {}, shared?: SharedState, bindings?: Bindings) {
    this.#bindings = bindings ? { ...bindings } : {};
    if (shared) {
      this.#shared = shared;
      return;
    }
    const dir = typeof opts.logDir === 'string' && opts.logDir.length > 0 ? opts.logDir : null;
    const fileBase = opts.fileBase ?? DEFAULT_FILE_BASE;
    this.#shared = {
      ring: [],
      subscribers: new Set(),
      dir,
      filePath: dir ? join(dir, `${fileBase}.log`) : null,
      maxFileBytes: opts.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES,
      maxFiles: Math.max(1, opts.maxFiles ?? DEFAULT_MAX_FILES),
      consoleEnabled: opts.console ?? true,
      dirReady: false,
      sizeKnown: false,
      currentSize: 0,
    };
  }

  /** Derive a child logger; bindings are merged and win over per-call meta. */
  child(bindings: Bindings): Logger {
    const merged: Bindings = { ...this.#bindings };
    if (typeof bindings.runId === 'string') merged.runId = bindings.runId;
    if (typeof bindings.route === 'string') merged.route = bindings.route;
    return new Logger({}, this.#shared, merged);
  }

  /** Subscribe to every entry; returns an unsubscribe function. */
  subscribe(cb: (e: LogEntry) => void): () => void {
    this.#shared.subscribers.add(cb);
    return () => {
      this.#shared.subscribers.delete(cb);
    };
  }

  /** Snapshot of the in-memory ring buffer (oldest first). */
  entries(): LogEntry[] {
    return [...this.#shared.ring];
  }

  /** The most recent `n` entries (oldest first). */
  recent(n: number): LogEntry[] {
    if (n <= 0) return [];
    return this.#shared.ring.slice(-n);
  }

  debug(msg: string, meta?: LoggerMeta): void {
    this.#log('debug', msg, meta);
  }

  info(msg: string, meta?: LoggerMeta): void {
    this.#log('info', msg, meta);
  }

  warn(msg: string, meta?: LoggerMeta): void {
    this.#log('warn', msg, meta);
  }

  error(msg: string, meta?: LoggerMeta): void {
    this.#log('error', msg, meta);
  }

  #log(level: LogLevel, msg: string, meta?: LoggerMeta): void {
    const entry: LogEntry = { ts: new Date().toISOString(), level, msg: scrubText(msg) };
    if (meta) {
      for (const [k, v] of Object.entries(scrubMeta(meta))) {
        if (k === 'ts' || k === 'level' || k === 'msg') continue;
        entry[k] = v;
      }
    }
    for (const [k, v] of Object.entries(this.#bindings)) entry[k] = v;

    const shared = this.#shared;
    shared.ring.push(entry);
    if (shared.ring.length > RING_MAX) {
      shared.ring.splice(0, shared.ring.length - RING_MAX);
    }
    for (const cb of shared.subscribers) {
      try {
        cb(entry);
      } catch {
        // A broken subscriber must never break logging.
      }
    }
    if (shared.consoleEnabled) emitConsole(level, entry.msg);
    this.#writeFile(entry);
  }

  /** Append one JSON line, rotating first when over the size cap. */
  #writeFile(entry: LogEntry): void {
    const shared = this.#shared;
    if (!shared.dir || !shared.filePath) return;
    try {
      if (!shared.dirReady) {
        mkdirSync(shared.dir, { recursive: true });
        shared.dirReady = true;
      }
      const line = `${JSON.stringify(entry)}\n`;
      if (!shared.sizeKnown) {
        try {
          shared.currentSize = statSync(shared.filePath).size;
        } catch {
          shared.currentSize = 0;
        }
        shared.sizeKnown = true;
      }
      if (shared.currentSize > 0 && shared.currentSize + line.length > shared.maxFileBytes) {
        this.#rotate();
      }
      appendFileSync(shared.filePath, line, 'utf8');
      shared.currentSize += line.length;
    } catch {
      // Never throw from logging.
    }
  }

  /** Shift `.log.(i-1)` → `.log.i` and the active file to `.log.1`. */
  #rotate(): void {
    const shared = this.#shared;
    if (!shared.filePath) return;
    for (let i = shared.maxFiles - 1; i >= 1; i--) {
      try {
        renameSync(`${shared.filePath}.${i}`, `${shared.filePath}.${i + 1}`);
      } catch {
        // Missing older rotation — nothing to shift.
      }
    }
    try {
      renameSync(shared.filePath, `${shared.filePath}.1`);
    } catch {
      // Active file may not exist yet.
    }
    shared.currentSize = 0;
  }
}
