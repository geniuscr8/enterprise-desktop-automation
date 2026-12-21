/**
 * Desktop wiring hub (src/desktop/runnerController.ts)
 *
 * Composes platform (logger/telemetry), security (policy/audit/
 * secrets), orchestrator (queue/pool) and Playwright adapters, then registers
 * every `IpcChannel` handler from ../shared/ipc. Heavy singletons are built
 * lazily on the first IPC call so importing this module stays cheap.
 *
 * Every handler catches its own errors and resolves with a structured
 * `{ error }` payload instead of rejecting across the bridge.
 */
import { ipcMain, safeStorage } from 'electron';
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { extname, join, resolve as resolvePath } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Dirent } from 'node:fs';
import { Logger } from '../platform/logger';
import { Telemetry } from '../platform/telemetry';
import { AuditLogger } from '../security/auditLog';
import { loadPolicy, PolicyEngine } from '../security/policyEngine';
import { SafeStorageSecretsStore, createSecretResolver } from '../security/secretsStore';
import { JobQueue } from '../orchestrator/jobQueue';
import type { JobHandle } from '../orchestrator/jobQueue';
import { WorkerPool } from '../orchestrator/workerPool';
import type { CtxFactoryOptions, RunSpec } from '../orchestrator/workerPool';
import { can, roleFromPolicy } from '../orchestrator/rbac';
import type { Permission, Role } from '../orchestrator/rbac';
import { TenantConfigStore } from '../adapters/playwright/fileStorageDriver';
import { FsStorageDriver } from '../adapters/playwright/pwDownloadDriver';
import { PwBrowserManager } from '../adapters/playwright/pwBrowserManager';
import { NodeHttpDriver } from '../adapters/playwright/nodeHttpDriver';
import { PwVideoDriver } from '../adapters/playwright/pwVideoDriver';
import { normalizeConfig, validateConfig } from '../core/configSchema';
import type { AutomationConfig, NormalizedConfig } from '../core/configSchema';
import type { CaptureDriver, RunnerContext, StorageDriver } from '../core/drivers';
import { runApiCrud } from '../core/apiCrudRunner';
import { runScreenshots } from '../core/screenshotRunner';
import { runVideos } from '../core/videoRecorder';
import type { ConfigVersionInfo, HealthcheckReport, IpcChannel } from '../shared/ipc';
import type { RunStartRequest, RunStatusUpdate, SecretsStatus } from '../shared/ipc';

/** The controller's public surface used by main.ts. */
export interface RunnerController {
  /** Absolute directories the `local-artifact://` protocol may serve. */
  getArtifactRoots(): string[];
  /** Output dir of the last run (or user selection); null before any run. */
  getCurrentOutputDir(): string | null;
  /** Called by main.ts when the user picks a directory via dialog. */
  setCurrentOutputDir(dir: string): void;
  /** Live event sink (the main window's webContents); null detaches. */
  setSender(wc: { send(channel: string, payload: unknown): void } | null): void;
  /** Stop the queue, telemetry timer and log subscription. */
  dispose(): void;
}

export interface RunnerControllerOptions {
  appRoot: string;
  userDataDir: string;
  logsDir: string;
  /** Path to the installed application (holds the bundled `config` templates). */
  appPath: string;
  /** electron's `process.resourcesPath`, where bundled browsers are unpacked. */
  resourcesPath: string;
  appVersion: string;
}

const ACTOR = 'local-user';
const SECRET_KEYS = [
  'USER_EMAIL',
  'USER_PASSWORD',
  'PW_EMAIL',
  'PW_PASSWORD',
  'ADMIN_EMAIL',
  'ADMIN_PASSWORD',
  'API_EMAIL',
  'API_PASSWORD',
];
const MAX_TRACKED_RUNS = 50;
const MAX_GALLERY_DEPTH = 4;

// ---------------------------------------------------------------------------
// Small narrowing helpers (no `any` anywhere)
// ---------------------------------------------------------------------------

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function str(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback;
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function tenantIdOf(payload: unknown): string {
  if (typeof payload === 'string' && payload) return payload;
  const id = str(asRecord(payload).tenantId);
  return id || 'default';
}

function parseRunStart(payload: unknown): RunStartRequest {
  const rec = asRecord(payload);
  const mode = rec.mode === 'videos' ? 'videos' : rec.mode === 'api' ? 'api' : 'screenshots';
  const groups = Array.isArray(rec.groups) ? rec.groups.filter((g): g is string => typeof g === 'string') : [];
  return { mode, headless: rec.headless !== false, groups, allowMutation: rec.allowMutation === true };
}

/** True when `candidate` quacks like core's CaptureDriver. */
function pickCaptureDriver(candidate: unknown): CaptureDriver {
  if (candidate && typeof candidate === 'object') {
    const o = candidate as Record<string, unknown>;
    if (typeof o.capture === 'function' && typeof o.blur === 'function') {
      return candidate as CaptureDriver;
    }
  }
  return new UnavailableCaptureDriver();
}

/** Stand-in capture driver (api mode / missing session capture) that fails loudly on use. */
class UnavailableCaptureDriver implements CaptureDriver {
  async capture(): Promise<Uint8Array> {
    throw new Error('Capture driver unavailable for this session');
  }

  async blur(_selectors: string[]): Promise<number> {
    return 0;
  }
}

/** Direct child file names of `dir` matching one of `exts` (empty when missing). */
function listDirFiles(dir: string, exts: string[]): string[] {
  try {
    return readdirSync(dir)
      .filter((name) => exts.includes(extname(name).toLowerCase()))
      .sort();
  } catch {
    return [];
  }
}

/** Depth-limited walk collecting image files as '/'-relative paths. */
function walkImages(root: string, skipDirs: string[]): string[] {
  const out: string[] = [];
  const visit = (dir: string, rel: string, depth: number): void => {
    if (depth > MAX_GALLERY_DEPTH) return;
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const relPath = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!skipDirs.includes(e.name)) visit(join(dir, e.name), relPath, depth + 1);
        continue;
      }
      if (!e.isFile()) continue;
      const ext = extname(e.name).toLowerCase();
      if (ext === '.jpg' || ext === '.jpeg' || ext === '.png') out.push(relPath);
    }
  };
  visit(root, '', 0);
  return out;
}

interface LoadedConfig {
  tenantId: string;
  config: AutomationConfig;
  configDir: string;
}

class DefaultRunnerController implements RunnerController {
  #opts: RunnerControllerOptions;
  #initialized = false;
  #disposed = false;

  #logger: Logger = new Logger({ console: true });
  #unsubLogs: (() => void) | null = null;
  #telemetry: Telemetry = new Telemetry({ enabled: false });
  /** Permissive until #ensureInit swaps in the real (possibly strict) policy. */
  #policy: PolicyEngine = new PolicyEngine(null);
  #audit: AuditLogger | null = null;
  #secrets: SafeStorageSecretsStore | null = null;
  #tenantStore: TenantConfigStore | null = null;
  #queue: JobQueue | null = null;
  #pool: WorkerPool | null = null;
  #browser: PwBrowserManager | null = null;

  #sender: { send(channel: string, payload: unknown): void } | null = null;
  #activeRunId: string | null = null;
  #runs = new Map<string, RunStatusUpdate>();
  #aborts = new Map<string, AbortController>();
  #currentOutputDir: string | null = null;

  constructor(opts: RunnerControllerOptions) {
    this.#opts = { ...opts };
  }

  // -- lifecycle ------------------------------------------------------------

  /** Register all IPC handlers and return the public controller surface. */
  start(): RunnerController {
    this.#register('run:start', (p) => this.#onRunStart(p));
    this.#register('run:stop', (p) => this.#onRunStop(p));
    this.#register('run:status', () => [...this.#runs.values()]);
    this.#register('config:load', (p) => this.#onConfigLoad(p));
    // Validation stays in the main process: AJV compiles with new Function,
    // which the renderer's CSP (script-src 'self') forbids.
    this.#register('config:validate', (p) => validateConfig(p));
    this.#register('config:save', (p) => this.#onConfigSave(p));
    this.#register('config:versions', (p) => this.#onConfigVersions(p));
    this.#register('config:diff', (p) => this.#onConfigDiff(p));
    this.#register('config:revert', (p) => this.#onConfigRevert(p));
    this.#register('gallery:list', (p) => this.#onGalleryList(p));
    this.#register('healthcheck', () => this.#onHealthcheck());
    this.#register('audit:export', (p) => this.#onAuditExport(p));
    this.#register('logs:subscribe', () => this.#logger.recent(200));
    this.#register('secrets:status', (p) => this.#onSecretsStatus(p));
    return this;
  }

  #register(channel: IpcChannel, fn: (payload: unknown) => unknown): void {
    ipcMain.handle(channel, async (_event, payload: unknown) => {
      try {
        if (this.#disposed) return { error: 'Runner controller disposed' };
        this.#ensureInit();
        return await fn(payload);
      } catch (err) {
        this.#logger.error(`IPC ${channel} failed`, { error: messageOf(err) });
        return { error: messageOf(err) };
      }
    });
  }

  /** Build heavy singletons once (first IPC call, keep import cheap). */
  #ensureInit(): void {
    if (this.#initialized) return;
    this.#initialized = true;

    this.#logger = new Logger({ logDir: this.#opts.logsDir, fileBase: 'automation', console: true });
    this.#unsubLogs = this.#logger.subscribe((entry) => this.#send('logs:stream', entry));

    const telemetryEndpoint = process.env.AUTOMATION_TELEMETRY_ENDPOINT;
    this.#telemetry = new Telemetry({
      enabled: Boolean(telemetryEndpoint),
      endpoint: telemetryEndpoint,
      serviceName: 'automation-desktop',
    });
    this.#telemetry.start();

    this.#policy = loadPolicy(join(this.#appRoot, 'config', 'policy.json'), { requireSignature: false });
    this.#audit = new AuditLogger({ file: join(this.#userDataDir, 'audit', 'audit.jsonl'), actor: () => ACTOR });
    this.#secrets = new SafeStorageSecretsStore({
      baseDir: join(this.#userDataDir, 'vault'),
      isEncryptionAvailable: () => {
        try {
          return safeStorage.isEncryptionAvailable();
        } catch {
          return false;
        }
      },
      encryptString: (plain) => safeStorage.encryptString(plain),
      decryptString: (blob) => safeStorage.decryptString(blob),
    });
    this.#tenantStore = new TenantConfigStore({ rootDir: join(this.#appRoot, 'config') });
    this.#queue = new JobQueue({
      concurrency: this.#policy.maxConcurrentBrowsers ?? 1,
      onStateChange: (h) => this.#onQueueStateChange(h),
    });
    this.#pool = new WorkerPool(
      {
        policy: this.#policy,
        audit: this.#audit,
        secrets: this.#secrets,
        log: this.#logger,
        outputDirRoot: join(this.#appRoot, 'config'),
        configDirRoot: join(this.#appRoot, 'config'),
      },
      this.#queue
    );
    this.#browser = new PwBrowserManager((message, ...meta) => this.#logger.info(message, { args: meta }));

    // Pre-warm the browser process so the first run starts without paying
    // launch cost. Sessions stay per-run (fresh BrowserContext) to preserve
    // isolation between runs.
    void this.#warmBrowser();

    // Prime the output dir from the stored tenant config, best effort.
    const loaded = this.#loadTenantConfig();
    if (loaded) {
      this.#currentOutputDir = resolvePath(loaded.configDir, loaded.config.outputDir ?? 'screenshots');
    }
  }

  /** Launch the browser ahead of the first run (fire-and-forget, idempotent). */
  async #warmBrowser(): Promise<void> {
    const browser = this.#browser;
    if (!browser) return;
    try {
      const executablePath = process.env.PW_EXECUTABLE_PATH ?? process.env.CHROME_PATH;
      await browser.launch({ headless: true, executablePath: executablePath || undefined });
      this.#logger.info('[browser] pre-warmed at startup');
    } catch (err) {
      // A failed warm-up must never block the app; the next run retries.
      this.#logger.warn('[browser] pre-warm failed', { error: messageOf(err) });
    }
  }

  get #appRoot(): string {
    return this.#opts.appRoot;
  }

  get #userDataDir(): string {
    return this.#opts.userDataDir;
  }

  get #logsDir(): string {
    return this.#opts.logsDir;
  }

  // -- public surface ---------------------------------------------------------

  getArtifactRoots(): string[] {
    try {
      this.#ensureInit();
    } catch {
      // Fall through to whatever roots already exist.
    }
    const roots = [this.#currentOutputDir, this.#logsDir, join(this.#appRoot, 'config')];
    return roots.filter((r): r is string => typeof r === 'string' && existsSync(r));
  }

  getCurrentOutputDir(): string | null {
    try {
      this.#ensureInit();
    } catch {
      // Initialization problems must not break getters.
    }
    return this.#currentOutputDir;
  }

  setCurrentOutputDir(dir: string): void {
    this.#currentOutputDir = dir;
  }

  setSender(wc: { send(channel: string, payload: unknown): void } | null): void {
    this.#sender = wc;
  }

  dispose(): void {
    this.#disposed = true;
    try {
      this.#queue?.stopAll();
    } catch {
      // Queue may already be drained.
    }
    try {
      this.#telemetry.stop();
    } catch {
      // Timer already cleared.
    }
    this.#unsubLogs?.();
    this.#unsubLogs = null;
    this.#sender = null;
  }

  // -- shared internals -------------------------------------------------------

  #send(channel: string, payload: unknown): void {
    const sender = this.#sender;
    if (!sender) return;
    try {
      sender.send(channel, payload);
    } catch {
      // Sender (webContents) may be destroyed mid-flight.
    }
  }

  #pruneRuns(): void {
    while (this.#runs.size > MAX_TRACKED_RUNS) {
      const oldest = this.#runs.keys().next();
      if (oldest.done) break;
      this.#runs.delete(oldest.value);
    }
  }

  /** Effective local role from the signed policy (fallback 'Operator'). */
  #role(): Role {
    return roleFromPolicy(this.#policy, 'Operator');
  }

  #rbacAllowed(permission: Permission): boolean {
    return can(this.#role(), permission);
  }

  /** Load + validate the tenant config (default tenant, honoring tenantId). */
  #loadTenantConfig(): LoadedConfig | null {
    const store = this.#tenantStore;
    if (!store) return null;
    let tenantId = 'default';
    let raw = store.load(tenantId);
    const nestedTenant = str(asRecord(raw).tenantId);
    if (raw && nestedTenant && nestedTenant !== tenantId) {
      const nested = store.load(nestedTenant);
      if (nested) {
        tenantId = nestedTenant;
        raw = nested;
      }
    }
    if (!raw) return null;
    if (!validateConfig(raw).ok) return null;
    return {
      tenantId,
      config: raw as AutomationConfig,
      configDir: join(this.#appRoot, 'config', 'tenants', tenantId),
    };
  }

  #onQueueStateChange(handle: JobHandle): void {
    const runId = handle.id;
    const prev = this.#runs.get(runId);
    // JobState matches RunStatusUpdate['state'] exactly.
    const state: RunStatusUpdate['state'] = handle.state;
    const update: RunStatusUpdate = {
      runId,
      state,
      mode: prev?.mode ?? 'screenshots',
      okCount: prev?.okCount ?? 0,
      failCount: prev?.failCount ?? 0,
      message: handle.error ?? prev?.message,
      startedAt: handle.startedAt ?? prev?.startedAt,
      finishedAt: handle.finishedAt ?? prev?.finishedAt,
    };
    this.#runs.set(runId, update);
    this.#pruneRuns();

    if (state === 'finished' || state === 'failed' || state === 'stopped') {
      if (this.#activeRunId === runId) this.#activeRunId = null;
      this.#aborts.delete(runId);
      this.#telemetry.increment(`automation.runs.${state}`, { mode: update.mode });
      const startedMs = update.startedAt ? Date.parse(update.startedAt) : Number.NaN;
      if (Number.isFinite(startedMs)) {
        this.#telemetry.record('automation.run.duration_ms', Date.now() - startedMs, { mode: update.mode });
      }
    }
    this.#send('run:status', update);
  }

  /** Build the RunnerContext for one session (browser, capture, storage, …). */
  async #buildContext(
    runId: string,
    req: RunStartRequest,
    cfg: NormalizedConfig,
    tenantId: string,
    configDir: string,
    outputDirAbs: string,
    opts: CtxFactoryOptions
  ): Promise<RunnerContext> {
    const browser = this.#browser;
    if (!browser) throw new Error('Browser manager not initialized');
    const executablePath = process.env.PW_EXECUTABLE_PATH ?? process.env.CHROME_PATH;
    await browser.launch({ headless: req.headless, executablePath: executablePath || undefined });

    const recordVideo =
      req.mode === 'videos' && cfg.video.enabled
        ? { dir: join(outputDirAbs, 'videos'), size: cfg.video.size }
        : undefined;
    const session = await browser.newSession({
      viewport: cfg.viewport,
      deviceScaleFactor: cfg.deviceScaleFactor,
      recordVideo,
    });
    // The pool closes tracked sessions (then dirs) in its guaranteed cleanup.
    opts.tracker.trackContext(session);

    const storage: StorageDriver = new FsStorageDriver({
      rootDir: req.mode === 'api' ? configDir : outputDirAbs,
      retention: { maxAgeDays: 30, maxFiles: 2000 },
    });

    const secrets = this.#secrets;
    if (!secrets) throw new Error('Secrets store not initialized');

    return {
      config: cfg,
      secrets: createSecretResolver(secrets, tenantId),
      log: this.#logger.child({ runId }),
      signal: opts.signal,
      drivers: {
        browser,
        capture: pickCaptureDriver(session.capture),
        storage,
        http: new NodeHttpDriver(),
        video: new PwVideoDriver(),
      },
    };
  }

  // -- handlers -----------------------------------------------------------------

  async #onRunStart(payload: unknown): Promise<{ runId: string; accepted: boolean; reason?: string }> {
    const req = parseRunStart(payload);
    const refused = (reason: string): { runId: string; accepted: boolean; reason: string } => ({
      runId: '',
      accepted: false,
      reason,
    });

    if (this.#activeRunId) return refused('Run already in progress');
    if (!this.#rbacAllowed('run.start')) {
      return refused(`RBAC: role '${this.#role()}' is not permitted 'run.start'`);
    }

    const store = this.#tenantStore;
    if (!store) return refused('Tenant store not initialized');
    let tenantId = 'default';
    let raw = store.load(tenantId);
    const nestedTenant = str(asRecord(raw).tenantId);
    if (raw && nestedTenant && nestedTenant !== tenantId) {
      const nested = store.load(nestedTenant);
      if (nested) {
        tenantId = nestedTenant;
        raw = nested;
      }
    }
    if (!raw) return refused('No tenant configuration found');
    const validation = validateConfig(raw);
    if (!validation.ok) return refused(validation.errors.join('; '));

    const cfgRaw = raw as AutomationConfig;
    const configDir = join(this.#appRoot, 'config', 'tenants', tenantId);
    const outputDirAbs = resolvePath(configDir, cfgRaw.outputDir ?? 'screenshots');
    const normalized = normalizeConfig(cfgRaw, {
      baseUrl: process.env.BASE_URL,
      recordVideo:
        req.mode === 'videos' || process.env.PW_RECORD_VIDEO === '1' || process.env.PW_RECORD_VIDEO === 'true',
    });

    const capturePolicy = this.#policy.capturePolicy;
    if (req.mode === 'screenshots' && !capturePolicy.screenshots) {
      return refused('Policy: screenshot capture is disabled');
    }
    if (req.mode === 'videos' && !capturePolicy.video) {
      return refused('Policy: video capture is disabled');
    }

    const wanted = new Set(req.groups);
    const selectedGroups = wanted.size > 0 ? normalized.groups.filter((g) => wanted.has(g.name)) : normalized.groups;
    if (selectedGroups.length === 0) return refused('No matching groups in config');

    // Pre-validate every route against policy before anything is submitted.
    for (const group of selectedGroups) {
      for (const route of group.routes) {
        if (!route.path) continue; // discoverFrom routes resolve at runtime
        let url: string;
        try {
          url = new URL(route.path, normalized.baseUrl).href;
        } catch {
          return refused(`Route '${route.name}' has an invalid URL`);
        }
        const decision = this.#policy.urlAllowed(url);
        if (!decision.allowed) {
          return refused(`Policy blocked route '${route.name}': ${decision.reason ?? 'denied'}`);
        }
      }
    }

    const effectiveConfig: NormalizedConfig = { ...normalized, groups: selectedGroups };
    const runId = randomUUID();
    const ac = new AbortController();
    this.#aborts.set(runId, ac);
    this.#activeRunId = runId;
    const startedAt = new Date().toISOString();
    this.#runs.set(runId, { runId, state: 'queued', mode: req.mode, startedAt, okCount: 0, failCount: 0 });
    this.#pruneRuns();

    const ctxFactory = (opts: CtxFactoryOptions): Promise<RunnerContext> =>
      this.#buildContext(runId, req, effectiveConfig, tenantId, configDir, outputDirAbs, opts);
    const runFn = async (ctx: RunnerContext): Promise<unknown> => {
      if (req.mode === 'api') return await runApiCrud(ctx, { allowMutation: req.allowMutation });
      if (req.mode === 'videos') return await runVideos(ctx);
      return await runScreenshots(ctx);
    };

    // The pool audits run.start / run.finish / run.fail itself.
    this.#telemetry.increment('automation.runs.started', { mode: req.mode });

    const pool = this.#pool;
    if (!pool) return refused('Worker pool not initialized');
    try {
      const spec: RunSpec = {
        runId,
        mode: req.mode,
        headless: req.headless,
        groups: req.groups,
        allowMutation: req.allowMutation,
        tenantId,
        actor: ACTOR,
        executablePath: process.env.PW_EXECUTABLE_PATH ?? process.env.CHROME_PATH,
      };
      pool.submit(spec, ctxFactory, runFn);
    } catch (err) {
      this.#activeRunId = null;
      this.#aborts.delete(runId);
      return { runId, accepted: false, reason: messageOf(err) };
    }

    const queued = this.#runs.get(runId);
    if (queued) this.#send('run:status', queued);
    return { runId, accepted: true };
  }

  #onRunStop(payload: unknown): { stopped: boolean } {
    const runId = typeof payload === 'string' ? payload : str(asRecord(payload).runId);
    if (!runId) return { stopped: false };
    this.#aborts.get(runId)?.abort();
    try {
      this.#pool?.abort(runId);
      this.#queue?.abort(runId);
    } catch {
      // Unknown run id — nothing to abort.
    }
    this.#audit?.append('run.stop', runId);
    return { stopped: true };
  }

  async #onConfigLoad(payload: unknown): Promise<{ raw: unknown; path: string }> {
    const tenantId = tenantIdOf(payload);
    const raw = (await this.#tenantStore?.load(tenantId)) ?? null;
    return { raw, path: join(this.#appRoot, 'config', 'tenants', tenantId, 'config.json') };
  }

  async #onConfigSave(payload: unknown): Promise<{ saved: true; version: number }> {
    const rec = asRecord(payload);
    const tenantId = str(rec.tenantId) || 'default';
    const actor = str(rec.actor) || ACTOR;
    if (!this.#rbacAllowed('config.write')) {
      throw new Error(`RBAC: role '${this.#role()}' is not permitted 'config.write'`);
    }
    const validation = validateConfig(rec.raw);
    if (!validation.ok) throw new Error(`Invalid config: ${validation.errors.join('; ')}`);
    const store = this.#tenantStore;
    if (!store) throw new Error('Tenant store not initialized');
    const saved = await store.save(tenantId, rec.raw, actor);
    this.#audit?.append('config.edit', tenantId, { version: saved.version, actor });
    return { saved: true, version: saved.version };
  }

  async #onConfigVersions(payload: unknown): Promise<ConfigVersionInfo[]> {
    const tenantId = tenantIdOf(payload);
    const versions = (await this.#tenantStore?.listVersions(tenantId)) ?? [];
    const out: ConfigVersionInfo[] = [];
    for (const v of versions) {
      const rec = asRecord(v);
      const version = num(rec.version);
      if (version === undefined) continue;
      out.push({
        version,
        savedAt: str(rec.savedAt),
        actor: str(rec.actor, 'unknown'),
        isCurrent: rec.isCurrent === true,
      });
    }
    return out;
  }

  async #onConfigDiff(payload: unknown): Promise<{ diff: string }> {
    const rec = asRecord(payload);
    const tenantId = str(rec.tenantId) || 'default';
    const version = num(rec.version) ?? 0;
    return { diff: (await this.#tenantStore?.diff(tenantId, version)) ?? '' };
  }

  async #onConfigRevert(payload: unknown): Promise<{ reverted: true; version: number }> {
    const rec = asRecord(payload);
    const tenantId = str(rec.tenantId) || 'default';
    const version = num(rec.version) ?? 0;
    const actor = str(rec.actor) || ACTOR;
    if (!this.#rbacAllowed('config.revert')) {
      throw new Error(`RBAC: role '${this.#role()}' is not permitted 'config.revert'`);
    }
    const store = this.#tenantStore;
    if (!store) throw new Error('Tenant store not initialized');
    const result = asRecord(await store.revert(tenantId, version, actor));
    const revertedVersion = num(result.version) ?? version;
    this.#audit?.append('config.revert', tenantId, { version: revertedVersion, actor });
    return { reverted: true, version: revertedVersion };
  }

  #onGalleryList(_payload: unknown): {
    runs: Array<{ dir: string; galleryHtmlPath?: string; apiReportPath?: string; videos: string[]; screenshots: string[]; startedAt?: string }>;
  } {
    // Single latest-run layout; tenantId reserved for multi-tenant galleries.
    const dir = this.#currentOutputDir;
    if (!dir || !existsSync(dir)) return { runs: [] };

    const videos = listDirFiles(join(dir, 'videos'), ['.webm']).map((f) => `videos/${f}`);
    const screenshots = walkImages(dir, ['videos']);
    const galleryHtmlPath = existsSync(join(dir, 'gallery.html')) ? 'gallery.html' : undefined;
    const apiReportPath = existsSync(join(dir, 'api-report.json'))
      ? 'api-report.json'
      : existsSync(join(dir, 'report', 'api-report.json'))
        ? 'report/api-report.json'
        : undefined;
    let startedAt: string | undefined;
    try {
      startedAt = statSync(dir).mtime.toISOString();
    } catch {
      startedAt = undefined;
    }
    return { runs: [{ dir, galleryHtmlPath, apiReportPath, videos, screenshots, startedAt }] };
  }

  async #onHealthcheck(): Promise<HealthcheckReport> {
    const checks: HealthcheckReport['checks'] = [];

    // 1) Chromium executable (skip a real launch — too heavy for the UI).
    const exe = process.env.PW_EXECUTABLE_PATH ?? process.env.CHROME_PATH;
    if (exe) {
      const ok = existsSync(exe);
      checks.push({ name: 'chromium', ok, detail: ok ? `executable: ${exe}` : `executable not found: ${exe}` });
    } else {
      checks.push({ name: 'chromium', ok: true, detail: 'bundled' });
    }

    // 2) Output dir write probe.
    {
      let ok = false;
      let detail: string;
      const dir = this.#currentOutputDir;
      if (!dir) {
        detail = 'No output directory configured';
      } else {
        try {
          mkdirSync(dir, { recursive: true });
          const probe = join(dir, `.write-probe-${Date.now()}`);
          writeFileSync(probe, 'ok', 'utf8');
          rmSync(probe, { force: true });
          ok = true;
          detail = `Writable: ${dir}`;
        } catch (err) {
          detail = `Not writable: ${messageOf(err)}`;
        }
      }
      checks.push({ name: 'outputDir', ok, detail });
    }

    // 3) Secrets vault (safeStorage availability).
    {
      let ok = false;
      let detail: string;
      try {
        ok = safeStorage.isEncryptionAvailable();
        detail = ok ? 'safeStorage encryption available' : 'safeStorage encryption unavailable';
      } catch (err) {
        detail = `safeStorage error: ${messageOf(err)}`;
      }
      checks.push({ name: 'vault', ok, detail });
    }

    // 4) Endpoint reachability (only when a valid config exists).
    {
      const loaded = this.#loadTenantConfig();
      if (!loaded) {
        checks.push({ name: 'endpoint', ok: false, detail: 'No valid tenant config' });
      } else {
        try {
          const http = new NodeHttpDriver();
          const res = await http.request('GET', loaded.config.baseUrl ?? '', { timeoutMs: 3000 });
          checks.push({
            name: 'endpoint',
            ok: res.ok,
            detail: `${loaded.config.baseUrl} → status ${res.status}`,
          });
        } catch (err) {
          checks.push({ name: 'endpoint', ok: false, detail: `${loaded.config.baseUrl} unreachable: ${messageOf(err)}` });
        }
      }
    }

    return { ok: checks.every((c) => c.ok), checks };
  }

  #onAuditExport(payload: unknown): { jsonlPath: string; entries: number } {
    const rec = asRecord(payload);
    const sinceIso = typeof rec.sinceIso === 'string' && rec.sinceIso ? rec.sinceIso : undefined;
    const audit = this.#audit;
    if (!audit) throw new Error('Audit logger not initialized');
    const target = join(this.#logsDir, `audit-export-${Date.now()}.jsonl`);
    const result = audit.exportTo(target, sinceIso);
    return { jsonlPath: result.jsonlPath, entries: result.entries };
  }

  #onSecretsStatus(payload: unknown): SecretsStatus {
    const tenantId = tenantIdOf(payload);
    const store = this.#secrets;
    if (!store) throw new Error('Secrets store not initialized');
    const status = store.status(tenantId, SECRET_KEYS);
    const out: SecretsStatus = { tenantId, configured: status.configured, missing: status.missing };
    return out;
  }
}

/** Compose all layers and register IPC handlers. Called once from main.ts. */
export function createRunnerController(opts: RunnerControllerOptions): RunnerController {
  return new DefaultRunnerController(opts).start();
}
