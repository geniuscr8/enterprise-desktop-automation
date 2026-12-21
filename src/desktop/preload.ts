/**
 * Preload bridge (src/desktop/preload.ts)
 *
 * Exposes EXACTLY the `AutomationApi` contract from ../shared/ipc as
 * `window.automationAPI` via contextBridge. No node APIs, no remote, no
 * channels beyond the IpcChannel union. Event channels ('run:status',
 * 'logs:stream') are push-based; subscriptions return unsubscribe functions.
 */
import { contextBridge, ipcRenderer } from 'electron';
import type { AppLocation, AutomationApi, LogLine, RunStatusUpdate } from '../shared/ipc';

type StatusCb = (u: RunStatusUpdate) => void;
type LogCb = (l: LogLine) => void;

const statusCbs = new Set<StatusCb>();
const logCbs = new Set<LogCb>();

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

ipcRenderer.on('run:status', (_event, payload: unknown) => {
  if (!isRecord(payload) || typeof payload.runId !== 'string') return;
  const update = payload as unknown as RunStatusUpdate;
  for (const cb of statusCbs) {
    try {
      cb(update);
    } catch {
      // A faulty renderer listener must not break the bridge.
    }
  }
});

ipcRenderer.on('logs:stream', (_event, payload: unknown) => {
  if (!isRecord(payload) || typeof payload.ts !== 'string' || typeof payload.msg !== 'string') return;
  const line = payload as unknown as LogLine;
  for (const cb of logCbs) {
    try {
      cb(line);
    } catch {
      // ditto
    }
  }
});

const api: AutomationApi = {
  runStart: (req) => ipcRenderer.invoke('run:start', req),
  runStop: (runId) => ipcRenderer.invoke('run:stop', runId),
  runStatus: () => ipcRenderer.invoke('run:status'),
  configLoad: (tenantId) => ipcRenderer.invoke('config:load', tenantId),
  configValidate: (raw) => ipcRenderer.invoke('config:validate', raw),
  configSave: (tenantId, raw, actor) => ipcRenderer.invoke('config:save', { tenantId, raw, actor }),
  configVersions: (tenantId) => ipcRenderer.invoke('config:versions', tenantId),
  configDiff: (tenantId, version) => ipcRenderer.invoke('config:diff', { tenantId, version }),
  configRevert: (tenantId, version, actor) => ipcRenderer.invoke('config:revert', { tenantId, version, actor }),
  selectOutputDir: () => ipcRenderer.invoke('dialog:selectOutputDir'),
  openOutputDir: () => ipcRenderer.invoke('shell:openOutputDir'),
  galleryList: (tenantId) => ipcRenderer.invoke('gallery:list', tenantId),
  healthcheck: () => ipcRenderer.invoke('healthcheck'),
  auditExport: (sinceIso) => ipcRenderer.invoke('audit:export', { sinceIso: sinceIso ?? null }),
  secretsStatus: (tenantId) => ipcRenderer.invoke('secrets:status', tenantId),
  secretsSet: (tenantId, key, value) =>
    ipcRenderer.invoke('secrets:set', { tenantId, key, value }),
  secretsDelete: (tenantId, key) =>
    ipcRenderer.invoke('secrets:delete', { tenantId, key }),
  appInfo: () => ipcRenderer.invoke('app:info'),
  openLocation: (kind: AppLocation) => ipcRenderer.invoke('app:openLocation', kind),
  onRunStatus: (cb) => {
    statusCbs.add(cb);
    return () => {
      statusCbs.delete(cb);
    };
  },
  onLogLine: (cb) => {
    logCbs.add(cb);
    return () => {
      logCbs.delete(cb);
    };
  },
};

contextBridge.exposeInMainWorld('automationAPI', api);
