/**
 * Typed IPC contracts shared between the Electron main process and the
 * React renderer. The preload script must expose EXACTLY this shape via
 * contextBridge as `window.automationAPI` — no `any`, no escape hatches.
 */

import type { ValidationResult } from '../core/configSchema';

export type IpcChannel =
  | 'run:start'
  | 'run:stop'
  | 'run:status'
  | 'config:load'
  | 'config:validate'
  | 'config:save'
  | 'config:versions'
  | 'config:diff'
  | 'config:revert'
  | 'dialog:selectOutputDir'
  | 'shell:openOutputDir'
  | 'gallery:list'
  | 'healthcheck'
  | 'audit:export'
  | 'logs:subscribe'
  | 'secrets:status'
  | 'secrets:set'
  | 'secrets:delete'
  | 'app:info'
  | 'app:openLocation';

export interface RunStartRequest {
  mode: 'screenshots' | 'videos' | 'api';
  headless: boolean;
  groups: string[];
  allowMutation: boolean;
}

export interface RunStatusUpdate {
  runId: string;
  state: 'queued' | 'running' | 'retrying' | 'finished' | 'failed' | 'stopped';
  mode: RunStartRequest['mode'];
  startedAt?: string;
  finishedAt?: string;
  okCount: number;
  failCount: number;
  message?: string;
}

export interface LogLine {
  ts: string;
  level: 'debug' | 'info' | 'warn' | 'error';
  runId?: string;
  route?: string;
  msg: string;
}

export interface ConfigVersionInfo {
  version: number;
  savedAt: string;
  actor: string;
  isCurrent: boolean;
}

export interface HealthcheckReport {
  ok: boolean;
  checks: Array<{
    name: string;
    ok: boolean;
    detail: string;
  }>;
}

export interface SecretsStatus {
  tenantId: string;
  configured: string[];
  missing: string[];
}

export type AppLocation = 'config' | 'logs' | 'output';

export interface BrowserInfo {
  /** How the runtime resolves a browser executable. */
  source: 'bundled' | 'configured' | 'channel' | 'unknown';
  /** Absolute executable path when known. */
  path?: string;
  /** Human-readable explanation for the setup screen. */
  detail: string;
  ready: boolean;
}

export interface AppInfo {
  version: string;
  platform: string;
  appPath: string;
  userDataDir: string;
  configDir: string;
  logsDir: string;
  outputDir: string | null;
  browser: BrowserInfo;
  /** Config + browser + vault + writable output are all present. */
  offlineReady: boolean;
}

export interface AutomationApi {
  runStart(req: RunStartRequest): Promise<{ runId: string; accepted: boolean; reason?: string }>;
  runStop(runId: string): Promise<{ stopped: boolean }>;
  runStatus(): Promise<RunStatusUpdate[]>;
  configLoad(tenantId: string): Promise<{ raw: unknown; path: string }>;
  /** Validated in the main process: AJV compiles with new Function, which the renderer CSP forbids. */
  configValidate(raw: unknown): Promise<ValidationResult>;
  configSave(tenantId: string, raw: unknown, actor: string): Promise<{ saved: true; version: number }>;
  configVersions(tenantId: string): Promise<ConfigVersionInfo[]>;
  configDiff(tenantId: string, version: number): Promise<{ diff: string }>;
  configRevert(tenantId: string, version: number, actor: string): Promise<{ reverted: true; version: number }>;
  selectOutputDir(): Promise<string | null>;
  openOutputDir(): Promise<void>;
  galleryList(tenantId: string): Promise<{ runs: Array<{ dir: string; galleryHtmlPath?: string; apiReportPath?: string; videos: string[]; screenshots: string[]; startedAt?: string }> }>;
  healthcheck(): Promise<HealthcheckReport>;
  auditExport(sinceIso?: string): Promise<{ jsonlPath: string; entries: number }>;
  secretsStatus(tenantId: string): Promise<SecretsStatus>;
  /** Values cross the bridge once and are encrypted at rest in the main process. */
  secretsSet(tenantId: string, key: string, value: string): Promise<{ ok: true; key: string }>;
  secretsDelete(tenantId: string, key: string): Promise<{ ok: true; key: string }>;
  appInfo(): Promise<AppInfo>;
  /** Opens only a known app-managed folder in the OS file manager. */
  openLocation(kind: AppLocation): Promise<void>;
  onRunStatus(cb: (u: RunStatusUpdate) => void): () => void;
  onLogLine(cb: (l: LogLine) => void): () => void;
}

declare global {
  interface Window {
    automationAPI: AutomationApi;
  }
}
