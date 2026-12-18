/**
 * App shell — src/ui/App.tsx
 *
 * Owns global renderer state: tenant id, live run statuses (IPC push),
 * the bounded live log ring (last 300 lines) and the license banner.
 * Subscriptions are registered once on mount and always cleaned up.
 */
import { useEffect, useMemo, useState } from 'react';
import type { LicenseStatus, LogLine, RunStatusUpdate } from '../shared/ipc';
import RunDashboard from './components/RunDashboard';
import ConfigEditor from './components/ConfigEditor';
import GalleryViewer from './components/GalleryViewer';
import DiagnosticsPanel from './components/DiagnosticsPanel';

type TabId = 'runner' | 'config' | 'gallery' | 'diagnostics';

const TABS: ReadonlyArray<{ id: TabId; label: string }> = [
  { id: 'runner', label: 'Runner' },
  { id: 'config', label: 'Config Editor' },
  { id: 'gallery', label: 'Gallery' },
  { id: 'diagnostics', label: 'Diagnostics' },
];

const MAX_LOG_LINES = 300;

/** Upsert a status update: one entry per runId, newest activity last. */
function mergeStatus(prev: RunStatusUpdate[], next: RunStatusUpdate): RunStatusUpdate[] {
  const rest = prev.filter((s) => s.runId !== next.runId);
  rest.push(next);
  return rest;
}

/** Ring buffer: keep only the last MAX_LOG_LINES lines. */
function pushLog(prev: LogLine[], line: LogLine): LogLine[] {
  const next =
    prev.length >= MAX_LOG_LINES ? prev.slice(prev.length - MAX_LOG_LINES + 1) : prev.slice();
  next.push(line);
  return next;
}

interface BannerMeta {
  dot: string;
  text: string;
}

function licenseBanner(license: LicenseStatus | null): BannerMeta {
  if (!license) return { dot: 'bg-slate-500', text: 'License: checking…' };
  const who = license.licensee ? ` — ${license.licensee}` : '';
  switch (license.state) {
    case 'valid':
      return { dot: 'bg-green-500', text: `License valid${who}` };
    case 'expiring': {
      let days: number | null = null;
      if (license.expiresAt) {
        const ms = new Date(license.expiresAt).getTime() - Date.now();
        if (Number.isFinite(ms)) days = Math.max(0, Math.ceil(ms / 86_400_000));
      }
      if (days === null && typeof license.graceDaysLeft === 'number') days = license.graceDaysLeft;
      return {
        dot: 'bg-amber-400',
        text: `License expiring${days !== null ? ` — ${days} day${days === 1 ? '' : 's'} left` : ''}${who}`,
      };
    }
    case 'expired':
      return { dot: 'bg-red-500', text: `License expired${who}` };
    case 'unlicensed':
    default:
      return { dot: 'bg-red-500', text: `Unlicensed${who}` };
  }
}

export default function App(): JSX.Element {
  const [tenantId] = useState<string>('default');
  const [activeTab, setActiveTab] = useState<TabId>('runner');
  const [statuses, setStatuses] = useState<RunStatusUpdate[]>([]);
  const [logs, setLogs] = useState<LogLine[]>([]);
  const [license, setLicense] = useState<LicenseStatus | null>(null);

  useEffect(() => {
    // Live IPC subscriptions — every unsub is captured and invoked on unmount
    // (StrictMode-safe: mount → cleanup → mount re-registers cleanly).
    let unsubStatus: (() => void) | undefined;
    let unsubLog: (() => void) | undefined;
    try {
      unsubStatus = window.automationAPI.onRunStatus((u) =>
        setStatuses((prev) => mergeStatus(prev, u))
      );
    } catch {
      unsubStatus = undefined;
    }
    try {
      unsubLog = window.automationAPI.onLogLine((l) => setLogs((prev) => pushLog(prev, l)));
    } catch {
      unsubLog = undefined;
    }

    let cancelled = false;
    (async () => {
      // Best-effort initial snapshots; the UI stays usable if IPC hiccups.
      try {
        const snapshot = await window.automationAPI.runStatus();
        if (!cancelled) setStatuses((prev) => snapshot.reduce(mergeStatus, prev));
      } catch {
        /* live pushes will still populate the queue */
      }
      try {
        const lic = await window.automationAPI.licenseStatus();
        if (!cancelled) setLicense(lic);
      } catch {
        /* banner stays in the 'checking' state */
      }
    })();

    return () => {
      cancelled = true;
      if (unsubStatus) unsubStatus();
      if (unsubLog) unsubLog();
    };
  }, []);

  const banner = useMemo(() => licenseBanner(license), [license]);

  return (
    <div className="flex min-h-screen flex-col bg-slate-900 text-slate-100">
      <header className="border-b border-slate-800 bg-slate-900 px-6 pb-4 pt-5">
        <div className="mx-auto flex w-full max-w-6xl items-center justify-between gap-4">
          <div>
            <h1 className="text-lg font-semibold tracking-tight">Playwright Automations Desktop</h1>
            <p className="mt-0.5 text-xs text-slate-400">
              Enterprise desktop automation console · tenant{' '}
              <span className="font-mono text-slate-300">{tenantId}</span>
            </p>
          </div>
          <button
            type="button"
            onClick={() => setActiveTab('diagnostics')}
            title="License status — open Diagnostics"
            className="flex shrink-0 items-center gap-2 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 transition-colors hover:border-slate-600 hover:bg-slate-700"
          >
            <span className={`inline-block h-2.5 w-2.5 rounded-full ${banner.dot}`} aria-hidden="true" />
            {banner.text}
          </button>
        </div>
        <nav className="mx-auto mt-4 flex w-full gap-1 rounded-xl bg-slate-800 p-1 sm:w-fit">
          {TABS.map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTab(tab.id)}
              className={
                activeTab === tab.id
                  ? 'rounded-lg bg-blue-600 px-4 py-1.5 text-sm font-medium text-white shadow'
                  : 'rounded-lg px-4 py-1.5 text-sm font-medium text-slate-300 transition-colors hover:bg-slate-700 hover:text-white'
              }
            >
              {tab.label}
            </button>
          ))}
        </nav>
      </header>
      <main className="mx-auto w-full max-w-6xl flex-1 px-6 py-6">
        {activeTab === 'runner' && <RunDashboard logs={logs} statuses={statuses} />}
        {activeTab === 'config' && <ConfigEditor tenantId={tenantId} />}
        {activeTab === 'gallery' && <GalleryViewer tenantId={tenantId} />}
        {activeTab === 'diagnostics' && <DiagnosticsPanel tenantId={tenantId} />}
      </main>
    </div>
  );
}
