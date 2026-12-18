/**
 * Core driver contracts (ports) — src/core/drivers.ts
 *
 * HEXAGONAL ARCHITECTURE INVARIANT:
 * This file (and everything under src/core/) must stay 100% pure logic.
 * It may NOT import electron, playwright, node:fs, node:path, node:crypto,
 * src/security/*, src/platform/*, src/desktop/* or src/adapters/*.
 * Concrete implementations live in src/adapters/playwright/ and are
 * injected here through `RunnerContext`.
 *
 * All artifact paths handled by the core are logical/relative (e.g.
 * `"admin/21-dashboard.jpg"`); resolving them against an absolute
 * `outputDir` is the storage adapter's job.
 */

// ---------------------------------------------------------------------------
// Tab / browser
// ---------------------------------------------------------------------------

export type WaitUntil = 'load' | 'domcontentloaded' | 'networkidle' | 'commit';

export interface NavOptions {
  waitUntil?: WaitUntil;
  timeoutMs?: number;
}

export interface NavResult {
  status: number;
  url: string;
  ok: boolean;
  error?: string;
}

/**
 * A single tab/page handle. Numeric tab ids map 1:1 to adapter pages;
 * the core only ever sees this contract.
 */
export interface TabDriver {
  goto(url: string, opts?: NavOptions): Promise<NavResult>;
  url(): string;
  waitForUrlContains(fragment: string, timeoutMs: number): Promise<boolean>;
  /** Best-effort network-idle wait; resolves false on timeout. */
  waitForNetworkIdle(timeoutMs: number): Promise<boolean>;
  wait(ms: number): Promise<void>;
  /** Evaluate a serializable DOM script (see pageScripts.ts) with one arg. */
  evaluate<R = unknown, A = unknown>(script: string, arg?: A): Promise<R>;
  /** Fill the first visible matching field. Returns false when none matched. */
  fillFirst(selectors: string[], value: string, timeoutMs?: number): Promise<boolean>;
  /** Click the first visible matching element. Returns false when none matched. */
  clickFirst(selectors: string[], timeoutMs?: number): Promise<boolean>;
  pressEnter(): Promise<void>;
  setDefaultTimeout(ms: number): void;
  getDefaultTimeout(): number;
  close(): Promise<void>;
}

export interface VideoRecordOptions {
  dir: string;
  size?: { width: number; height: number };
}

export interface ContextOptions {
  viewport?: { width: number; height: number };
  deviceScaleFactor?: number;
  recordVideo?: VideoRecordOptions;
  extraHttpHeaders?: Record<string, string>;
}

/**
 * An isolated browsing session (BrowserContext). Closing it flushes any
 * session video to disk; storage state never leaks between sessions.
 */
export interface BrowserSession {
  newTab(): Promise<TabDriver>;
  close(): Promise<void>;
}

export type BrowserChannel = 'chromium' | 'chrome' | 'msedge';

export interface LaunchOptions {
  headless: boolean;
  executablePath?: string;
  channel?: BrowserChannel;
  args?: string[];
}

export interface BrowserManager {
  /** Launch (or reuse) the browser process. Idempotent. */
  launch(opts: LaunchOptions): Promise<void>;
  /** Create an isolated session; each call yields a fresh BrowserContext. */
  newSession(opts?: ContextOptions): Promise<BrowserSession>;
  close(): Promise<void>;
}

// ---------------------------------------------------------------------------
// Capture / storage / http / video
// ---------------------------------------------------------------------------

export interface CaptureOptions {
  fullPage: boolean;
  type: 'jpeg' | 'png';
  quality?: number;
}

export interface CaptureDriver {
  /** Capture the current viewport as image bytes (adapter decides how). */
  capture(opts: CaptureOptions): Promise<Uint8Array>;
  /** Apply a PII-redaction blur to every element matching the selectors. */
  blur(selectors: string[]): Promise<number>;
}

/**
 * All filesystem effects used by the core (artifact writes, config
 * persistence, retention cleanup). Implemented by the storage adapter;
 * faked in unit tests.
 */
export interface StorageDriver {
  ensureDir(p: string): Promise<void>;
  writeFile(p: string, data: string | Uint8Array): Promise<void>;
  readFile(p: string): Promise<string>;
  exists(p: string): Promise<boolean>;
  /** Direct child file names of a directory (empty when missing). */
  listFiles(p: string): Promise<string[]>;
  mtimeMs(p: string): Promise<number>;
  rename(from: string, to: string): Promise<void>;
  remove(p: string): Promise<void>;
}

export interface HttpRequestInit {
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface HttpResponse {
  status: number;
  ok: boolean;
  text: string;
}

export interface HttpDriver {
  request(method: string, url: string, init?: HttpRequestInit): Promise<HttpResponse>;
}

export interface VideoDriver {
  /**
   * After a recorded session is closed, pick the freshest `.webm` in
   * `videoDir` (excluding `targetPath`) and move it to `targetPath`.
   * Returns the final path, or null when no recording was produced.
   */
  finalize(videoDir: string, targetPath: string): Promise<string | null>;
}

// ---------------------------------------------------------------------------
// Logging, secrets, context
// ---------------------------------------------------------------------------

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogSink {
  debug(msg: string, meta?: Record<string, unknown>): void;
  info(msg: string, meta?: Record<string, unknown>): void;
  warn(msg: string, meta?: Record<string, unknown>): void;
  error(msg: string, meta?: Record<string, unknown>): void;
}

/** Resolves secret env names (`emailEnv`, `passwordEnv`, …) to values. */
export type SecretResolver = (name: string) => string | null | undefined;

export interface RunnerDrivers {
  browser: BrowserManager;
  capture: CaptureDriver;
  storage: StorageDriver;
  http: HttpDriver;
  video: VideoDriver;
}

/**
 * Everything a runner is allowed to touch. Constructed by the
 * orchestrator/desktop layer; the core never builds it itself.
 */
export interface RunnerContext {
  config: import('./configSchema').NormalizedConfig;
  secrets: SecretResolver;
  log: LogSink;
  /** Cooperative cancellation for mid-run aborts (UI Stop button). */
  signal: AbortSignal;
  drivers: RunnerDrivers;
  /** Injectable clock (ms since epoch) for deterministic tests. */
  now?: () => number;
}

// ---------------------------------------------------------------------------
// Errors & abort helpers
// ---------------------------------------------------------------------------

export class AbortError extends Error {
  constructor(message = 'Run aborted') {
    super(message);
    this.name = 'AbortError';
  }
}

/** Throws AbortError when the context signal is aborted. */
export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new AbortError();
}

/** Sleep that wakes early when the signal fires. */
export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new AbortError());
      return;
    }
    const t = setTimeout(finish, ms);
    function finish() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }
    function onAbort() {
      clearTimeout(t);
      reject(new AbortError());
    }
    const timer = setTimeout(() => signal?.removeEventListener('abort', onAbort), ms + 1);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Null logger for library-style usage. */
export const nullLog: LogSink = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};
