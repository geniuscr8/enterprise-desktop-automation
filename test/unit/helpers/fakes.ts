/**
 * Shared in-memory fakes for fake-driven core runner tests.
 *
 * Everything here implements the port contracts from src/core/drivers.ts
 * (see src/core/drivers.ts — hexagonal architecture: runners only ever see
 * these interfaces, never playwright/electron/node builtins).
 */
import {
  SCROLL_SCRIPT,
  HARVEST_LINKS_SCRIPT,
} from '../../../src/core/pageScripts';
import { normalizeConfig } from '../../../src/core/configSchema';
import type { AutomationConfig, NormalizedConfig } from '../../../src/core/configSchema';
import type {
  BrowserManager,
  BrowserSession,
  CaptureDriver,
  CaptureOptions,
  ContextOptions,
  HttpRequestInit,
  HttpResponse,
  LaunchOptions,
  LogSink,
  LogLevel,
  RunnerContext,
  SecretResolver,
  StorageDriver,
  TabDriver,
  VideoDriver,
} from '../../../src/core/drivers';

// ---------------------------------------------------------------------------
// Valid baseline config
// ---------------------------------------------------------------------------

/** A valid minimal-plus config: two groups (public + admin w/ auth + discovery), api section. */
export const validConfig: AutomationConfig = {
  projectName: 'Test',
  baseUrl: 'http://localhost:59999',
  outputDir: 'shots',
  groups: {
    public: {
      routes: [{ path: '/', name: '01-home' }],
    },
    admin: {
      auth: {
        loginPath: '/login',
        emailEnv: 'ADMIN_EMAIL',
        passwordEnv: 'ADMIN_PASSWORD',
        successUrlContains: '/admin',
      },
      routes: [
        { path: '/admin', name: '10-admin' },
        { discoverFrom: '/listing', linkSelector: 'a.item', limit: 2, name: '20-item' },
      ],
    },
  },
  api: {
    // Path only — the runner joins it onto cfg.baseUrl.
    basePath: '/api',
    allowMutation: false,
    reportDir: 'test-results/logs',
    login: {
      path: '/auth/login',
      emailEnv: 'ADMIN_EMAIL',
      passwordEnv: 'ADMIN_PASSWORD',
      tokenField: 'token',
    },
  },
};

/** Deep-clone the baseline config so tests can mutate it freely. */
export function cloneConfig(): AutomationConfig {
  return JSON.parse(JSON.stringify(validConfig)) as AutomationConfig;
}

// ---------------------------------------------------------------------------
// Logging fake
// ---------------------------------------------------------------------------

export interface LogEntry {
  level: LogLevel;
  msg: string;
  meta?: Record<string, unknown>;
}

export function collectingLog(sink: LogEntry[]): LogSink {
  const push = (level: LogLevel) => (msg: string, meta?: Record<string, unknown>) => {
    sink.push({ level, msg, meta });
  };
  return {
    debug: push('debug'),
    info: push('info'),
    warn: push('warn'),
    error: push('error'),
  };
}

// ---------------------------------------------------------------------------
// Tab / browser fakes
// ---------------------------------------------------------------------------

export interface FakeCall {
  op: string;
  args: unknown[];
}

export const DEFAULT_BASE_URL = 'http://localhost:59999';

export class FakeTabDriver implements TabDriver {
  calls: FakeCall[] = [];
  gotoUrls: string[] = [];
  fills: Array<{ selectors: string[]; value: string }> = [];
  clicks: Array<{ selectors: string[] }> = [];
  /** Result queue for waitForUrlContains: shifted when non-empty, `true` by default. */
  waitUrlResults: boolean[] = [];
  /** Optional override queue for HARVEST_LINKS_SCRIPT results. */
  harvestQueue: string[][] = [];
  urlValue = 'about:blank';
  navStatus = 200;
  closed = false;
  baseUrl = DEFAULT_BASE_URL;
  private defaultTimeout = 30000;

  async goto(url: string, opts?: { waitUntil?: string; timeoutMs?: number }): Promise<{ status: number; url: string; ok: boolean }> {
    this.calls.push({ op: 'goto', args: [url, opts] });
    this.gotoUrls.push(url);
    this.urlValue = url;
    return { status: this.navStatus, url, ok: true };
  }

  url(): string {
    return this.urlValue;
  }

  async waitForUrlContains(fragment: string, timeoutMs: number): Promise<boolean> {
    this.calls.push({ op: 'waitForUrlContains', args: [fragment, timeoutMs] });
    const queued = this.waitUrlResults.length > 0 ? this.waitUrlResults.shift()! : true;
    if (queued) {
      // Simulate a successful navigation so tab.url() reflects the fragment.
      if (!this.urlValue.includes(fragment)) {
        this.urlValue = fragment.startsWith('http')
          ? fragment
          : this.baseUrl + (fragment.startsWith('/') ? fragment : `/${fragment}`);
      }
    }
    return queued;
  }

  async waitForNetworkIdle(_timeoutMs: number): Promise<boolean> {
    this.calls.push({ op: 'waitForNetworkIdle', args: [_timeoutMs] });
    return true;
  }

  async wait(_ms: number): Promise<void> {
    this.calls.push({ op: 'wait', args: [_ms] });
  }

  async evaluate<R = unknown, A = unknown>(script: string, arg?: A): Promise<R> {
    this.calls.push({ op: 'evaluate', args: [script, arg] });
    if (script === SCROLL_SCRIPT) return null as R;
    if (script === HARVEST_LINKS_SCRIPT) {
      if (this.harvestQueue.length > 0) return this.harvestQueue.shift() as R;
      const limit = (arg as { limit?: number } | undefined)?.limit ?? 2;
      const links = Array.from({ length: limit }, (_, i) => `${this.baseUrl}/listing/${i + 1}`);
      return links as R;
    }
    return null as R;
  }

  async fillFirst(selectors: string[], value: string, _timeoutMs?: number): Promise<boolean> {
    this.calls.push({ op: 'fillFirst', args: [selectors, value] });
    this.fills.push({ selectors: [...selectors], value });
    return true;
  }

  async clickFirst(selectors: string[], _timeoutMs?: number): Promise<boolean> {
    this.calls.push({ op: 'clickFirst', args: [selectors] });
    this.clicks.push({ selectors: [...selectors] });
    return true;
  }

  async pressEnter(): Promise<void> {
    this.calls.push({ op: 'pressEnter', args: [] });
  }

  setDefaultTimeout(ms: number): void {
    this.defaultTimeout = ms;
  }

  getDefaultTimeout(): number {
    return this.defaultTimeout;
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

export class FakeSession implements BrowserSession {
  tabs: FakeTabDriver[] = [];
  closed = false;
  readonly opts?: ContextOptions;

  constructor(
    public readonly manager: FakeBrowserManager,
    opts?: ContextOptions,
  ) {
    this.opts = opts;
  }

  async newTab(): Promise<FakeTabDriver> {
    const tab = new FakeTabDriver();
    this.tabs.push(tab);
    return tab;
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

export class FakeBrowserManager implements BrowserManager {
  launches: LaunchOptions[] = [];
  sessions: FakeSession[] = [];
  closed = false;

  get openSessions(): FakeSession[] {
    return this.sessions.filter((s) => !s.closed);
  }

  async launch(opts: LaunchOptions): Promise<void> {
    this.launches.push(opts);
  }

  async newSession(opts?: ContextOptions): Promise<FakeSession> {
    const session = new FakeSession(this, opts);
    this.sessions.push(session);
    return session;
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

// ---------------------------------------------------------------------------
// Capture / storage / http / video fakes
// ---------------------------------------------------------------------------

export class FakeCaptureDriver implements CaptureDriver {
  captures = 0;
  captureOptions: CaptureOptions[] = [];
  blurCalls: string[][] = [];
  /** Optional hook fired after each capture (e.g. to trigger a mid-run abort). */
  onCapture?: () => void;

  async capture(opts: CaptureOptions): Promise<Uint8Array> {
    this.captures++;
    this.captureOptions.push(opts);
    const bytes = new Uint8Array([1, 2, 3]);
    this.onCapture?.();
    return bytes;
  }

  async blur(selectors: string[]): Promise<number> {
    this.blurCalls.push([...selectors]);
    return selectors.length;
  }
}

export class FakeStorageDriver implements StorageDriver {
  files = new Map<string, string | Uint8Array>();
  dirs = new Set<string>();
  /** Order of successful writes (for ordering assertions). */
  writeOrder: string[] = [];
  /** Number of writes that should fail with a disk-full error before succeeding. */
  failNextWrites = 0;
  private mtimeCounter = 1000;

  async ensureDir(p: string): Promise<void> {
    this.dirs.add(p);
  }

  async writeFile(p: string, data: string | Uint8Array): Promise<void> {
    if (this.failNextWrites > 0) {
      this.failNextWrites--;
      throw new Error('ENOSPC: no space left on device (fake)');
    }
    this.files.set(p, data);
    this.writeOrder.push(p);
  }

  async readFile(p: string): Promise<string> {
    const v = this.files.get(p);
    if (v === undefined) throw new Error(`ENOENT: no such file: ${p}`);
    return typeof v === 'string' ? v : new TextDecoder().decode(v);
  }

  async exists(p: string): Promise<boolean> {
    return this.files.has(p) || this.dirs.has(p);
  }

  async listFiles(p: string): Promise<string[]> {
    const prefix = p.endsWith('/') ? p : `${p}/`;
    return [...this.files.keys()]
      .filter((k) => k.startsWith(prefix) && !k.slice(prefix.length).includes('/'))
      .map((k) => k.slice(prefix.length))
      .sort();
  }

  async mtimeMs(p: string): Promise<number> {
    this.mtimeCounter += 1;
    return this.files.has(p) || this.dirs.has(p) ? this.mtimeCounter : 0;
  }

  async rename(from: string, to: string): Promise<void> {
    const v = this.files.get(from);
    if (v === undefined) throw new Error(`ENOENT: no such file: ${from}`);
    this.files.delete(from);
    this.files.set(to, v);
    const idx = this.writeOrder.indexOf(from);
    if (idx >= 0) this.writeOrder[idx] = to;
  }

  async remove(p: string): Promise<void> {
    this.files.delete(p);
    this.dirs.delete(p);
  }
}

export class FakeHttpDriver {
  calls: Array<{ method: string; url: string; init?: HttpRequestInit }> = [];
  /** Programmable response queue, shifted per request. */
  responses: HttpResponse[] = [];
  /** Optional dynamic handler taking precedence over the queue. */
  handler?: (method: string, url: string, init?: HttpRequestInit) => HttpResponse;

  async request(method: string, url: string, init?: HttpRequestInit): Promise<HttpResponse> {
    this.calls.push({ method, url, init });
    if (this.handler) return this.handler(method, url, init);
    const next = this.responses.shift();
    return next ?? { status: 200, ok: true, text: JSON.stringify({ token: 't123' }) };
  }
}

export class FakeVideoDriver implements VideoDriver {
  finalized: Array<{ videoDir: string; targetPath: string }> = [];
  /** When true, finalize throws (simulating a video flush failure). */
  fail = false;

  async finalize(videoDir: string, targetPath: string): Promise<string> {
    if (this.fail) throw new Error('video finalize failed (fake)');
    this.finalized.push({ videoDir, targetPath });
    return targetPath;
  }
}

// ---------------------------------------------------------------------------
// Context assembly
// ---------------------------------------------------------------------------

export const FIXED_NOW = 1767000000000;

export interface FakeBundle {
  browser: FakeBrowserManager;
  capture: FakeCaptureDriver;
  storage: FakeStorageDriver;
  http: FakeHttpDriver;
  video: FakeVideoDriver;
}

export function makeFakes(): FakeBundle {
  return {
    browser: new FakeBrowserManager(),
    capture: new FakeCaptureDriver(),
    storage: new FakeStorageDriver(),
    http: new FakeHttpDriver(),
    video: new FakeVideoDriver(),
  };
}

export interface MakeCtxOptions {
  /** Raw config — normalized with normalizeConfig before being put on the ctx. */
  config?: AutomationConfig;
  /** Pass a fully-normalized config instead of `config`. */
  normalized?: NormalizedConfig;
  envOverrides?: { baseUrl?: string; recordVideo?: boolean };
  /** `null` → every secret resolves to null (missing creds scenarios). */
  secrets?: SecretResolver | null;
  drivers?: Partial<FakeBundle>;
  signal?: AbortSignal;
  now?: () => number;
  log?: LogSink;
}

export type TestContext = RunnerContext & {
  fakes: FakeBundle;
  logEntries: LogEntry[];
};

/** Default env-like secret resolver: knows the two ADMIN_* names. */
export function defaultSecrets(): SecretResolver {
  return (name: string) => {
    if (name === 'ADMIN_EMAIL') return 'admin@example.test';
    if (name === 'ADMIN_PASSWORD') return 'sup3r-secret-pw';
    return null;
  };
}

export function makeCtx(opts: MakeCtxOptions = {}): TestContext {
  const fakes = opts.drivers ? { ...makeFakes(), ...opts.drivers } : makeFakes();
  const logEntries: LogEntry[] = [];
  const log = opts.log ?? collectingLog(logEntries);
  const secrets: SecretResolver =
    opts.secrets === null ? () => null : (opts.secrets ?? defaultSecrets());
  const config = opts.normalized ?? normalizeConfig(opts.config ?? cloneConfig(), opts.envOverrides);
  return {
    config,
    secrets,
    log,
    signal: opts.signal ?? new AbortController().signal,
    drivers: fakes,
    now: opts.now ?? (() => FIXED_NOW),
    fakes,
    logEntries,
  };
}
