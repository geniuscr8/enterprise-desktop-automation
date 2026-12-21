/**
 * App shell — src/ui/App.tsx
 *
 * Owns global renderer state: tenant id, live run statuses (IPC push),
 * and the bounded live log ring (last 300 lines).
 * Subscriptions are registered once on mount and always cleaned up.
 */
import { useEffect, useState } from 'react';
import type { LogLine, RunStatusUpdate } from '../shared/ipc';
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

export default function App(): JSX.Element {
  const [tenantId] = useState<string>('default');
  const [activeTab, setActiveTab] = useState<TabId>('runner');
  const [statuses, setStatuses] = useState<RunStatusUpdate[]>([]);
  const [logs, setLogs] = useState<LogLine[]>([]);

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
      // Best-effort initial snapshot; the UI stays usable if IPC hiccups.
      try {
        const snapshot = await window.automationAPI.runStatus();
        if (!cancelled) setStatuses((prev) => snapshot.reduce(mergeStatus, prev));
      } catch {
        /* live pushes will still populate the queue */
      }
    })();

    return () => {
      cancelled = true;
      if (unsubStatus) unsubStatus();
      if (unsubLog) unsubLog();
    };
  }, []);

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
      {/* Persistent tabs: every panel stays mounted; only visibility toggles,
          so in-progress edits, logs and viewers survive tab switches. */}
      <main className="mx-auto w-full max-w-6xl flex-1 px-6 py-6">
        <div hidden={activeTab !== 'runner'}>
          <RunDashboard logs={logs} statuses={statuses} />
        </div>
        <div hidden={activeTab !== 'config'}>
          <ConfigEditor tenantId={tenantId} />
        </div>
        <div hidden={activeTab !== 'gallery'}>
          <GalleryViewer tenantId={tenantId} />
        </div>
        <div hidden={activeTab !== 'diagnostics'}>
          <DiagnosticsPanel tenantId={tenantId} />
        </div>
      </main>
    </div>
  );
}
