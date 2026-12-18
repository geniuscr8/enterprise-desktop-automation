/**
 * RunDashboard — run controls (mode / headless / groups / mutation guard),
 * live queue status strip and the streaming log console.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { LogLine, RunStartRequest, RunStatusUpdate } from '../../shared/ipc';

interface RunDashboardProps {
  logs: LogLine[];
  statuses: RunStatusUpdate[];
}

type Mode = RunStartRequest['mode'];
type Feedback = { kind: 'ok' | 'err'; text: string };

const MODES: ReadonlyArray<{ id: Mode; label: string }> = [
  { id: 'screenshots', label: 'Screenshots' },
  { id: 'videos', label: 'Videos' },
  { id: 'api', label: 'API CRUD' },
];

const TERMINAL_STATES: ReadonlySet<RunStatusUpdate['state']> = new Set<
  RunStatusUpdate['state']
>(['finished', 'failed', 'stopped']);

const STATE_BADGE: Record<RunStatusUpdate['state'], string> = {
  queued: 'bg-slate-600 text-slate-100',
  running: 'bg-blue-600 text-white animate-pulse',
  retrying: 'bg-amber-500 text-slate-900',
  finished: 'bg-green-600 text-white',
  failed: 'bg-red-600 text-white',
  stopped: 'bg-slate-700 text-slate-300',
};

const LEVEL_COLOR: Record<LogLine['level'], string> = {
  debug: 'text-slate-500',
  info: 'text-slate-200',
  warn: 'text-amber-300',
  error: 'text-red-400',
};

function formatClock(ts: string): string {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '--:--:--';
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export default function RunDashboard({ logs, statuses }: RunDashboardProps): JSX.Element {
  const [mode, setMode] = useState<Mode>('screenshots');
  const [headless, setHeadless] = useState<boolean>(true);
  const [allowMutation, setAllowMutation] = useState<boolean>(false);
  const [groupNames, setGroupNames] = useState<string[]>([]);
  const [selectedGroups, setSelectedGroups] = useState<ReadonlySet<string>>(new Set());
  const [starting, setStarting] = useState<boolean>(false);
  const [stopping, setStopping] = useState<boolean>(false);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [tenantId, setTenantId] = useState<string>('default');
  const logBoxRef = useRef<HTMLDivElement | null>(null);

  // Group names + tenant id come from the loaded tenant config.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const { raw } = await window.automationAPI.configLoad(tenantId);
        const cfg = raw as { groups?: Record<string, unknown>; tenantId?: string };
        if (cancelled) return;
        setGroupNames(Object.keys(cfg.groups ?? {}).sort());
        const rawTenant =
          typeof cfg.tenantId === 'string' && cfg.tenantId.length > 0 ? cfg.tenantId : 'default';
        if (rawTenant !== tenantId) setTenantId(rawTenant); // converge on the config's own tenant
      } catch {
        if (!cancelled) {
          setGroupNames([]);
          setFeedback({
            kind: 'err',
            text: 'Could not load config groups — runs will target all groups.',
          });
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [tenantId]);

  // Keep the log console pinned to the newest line.
  useEffect(() => {
    const el = logBoxRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [logs]);

  // Latest non-terminal run = the "active" run a Stop applies to.
  const activeRun = useMemo<RunStatusUpdate | null>(() => {
    for (let i = statuses.length - 1; i >= 0; i -= 1) {
      const s = statuses[i];
      if (!TERMINAL_STATES.has(s.state)) return s;
    }
    return null;
  }, [statuses]);

  const toggleGroup = (name: string): void => {
    setSelectedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };

  const handleStart = async (): Promise<void> => {
    setFeedback(null);
    setStarting(true);
    try {
      const res = await window.automationAPI.runStart({
        mode,
        headless,
        groups: Array.from(selectedGroups), // empty array = all groups
        allowMutation: mode === 'api' ? allowMutation : false,
      });
      if (res.accepted) {
        setFeedback({
          kind: 'ok',
          text: `Run accepted — ${res.runId.slice(0, 8)} queued (${mode}${
            headless ? ', headless' : ', headed'
          }).`,
        });
      } else {
        setFeedback({ kind: 'err', text: `Run rejected${res.reason ? `: ${res.reason}` : '.'}` });
      }
    } catch (e) {
      setFeedback({ kind: 'err', text: `Run start failed: ${errorText(e)}` });
    } finally {
      setStarting(false);
    }
  };

  const handleStop = async (): Promise<void> => {
    if (!activeRun) {
      setFeedback({ kind: 'err', text: 'No active run to stop.' });
      return;
    }
    setFeedback(null);
    setStopping(true);
    try {
      const res = await window.automationAPI.runStop(activeRun.runId);
      setFeedback({
        kind: 'ok',
        text: res.stopped
          ? `Stop requested for ${activeRun.runId.slice(0, 8)}.`
          : `Stop signal sent — ${activeRun.runId.slice(0, 8)} was not running.`,
      });
    } catch (e) {
      setFeedback({ kind: 'err', text: `Stop failed: ${errorText(e)}` });
    } finally {
      setStopping(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Run controls */}
      <section className="rounded-xl border border-slate-700 bg-slate-800 p-5">
        <h2 className="text-sm font-semibold uppercase tracking-wide text-slate-400">
          Run controls
        </h2>

        <div className="mt-4 flex flex-wrap items-start gap-6">
          {/* Mode selector (segmented) */}
          <div>
            <p className="mb-2 text-xs font-medium text-slate-400">Mode</p>
            <div className="flex overflow-hidden rounded-lg border border-slate-700">
              {MODES.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => setMode(m.id)}
                  className={
                    mode === m.id
                      ? 'bg-blue-600 px-4 py-2 text-sm font-medium text-white'
                      : 'bg-slate-900 px-4 py-2 text-sm text-slate-300 transition-colors hover:bg-slate-700 hover:text-white'
                  }
                >
                  {m.label}
                </button>
              ))}
            </div>
          </div>

          {/* Headless toggle */}
          <label className="mt-6 flex cursor-pointer select-none items-center gap-2 text-sm text-slate-200">
            <input
              type="checkbox"
              checked={headless}
              onChange={(e) => setHeadless(e.target.checked)}
              className="h-4 w-4 rounded border-slate-600 bg-slate-900 accent-blue-500"
            />
            Headless
          </label>

          {/* Mutation guard — only meaningful for API CRUD runs */}
          {mode === 'api' && (
            <label className="mt-6 flex cursor-pointer select-none items-center gap-2 text-sm font-semibold text-red-400">
              <input
                type="checkbox"
                checked={allowMutation}
                onChange={(e) => setAllowMutation(e.target.checked)}
                className="h-4 w-4 rounded border-red-700 bg-slate-900 accent-red-500"
              />
              allowMutation
              <span className="rounded bg-red-900/50 px-1.5 py-0.5 text-xs font-bold tracking-wider">
                MUTATING
              </span>
            </label>
          )}
        </div>

        {/* Groups — none selected means run all groups */}
        <div className="mt-4">
          <p className="mb-2 text-xs font-medium text-slate-400">
            Groups{' '}
            {selectedGroups.size === 0 && (
              <span className="text-slate-500">(none selected = all groups)</span>
            )}
          </p>
          {groupNames.length === 0 ? (
            <p className="text-xs text-slate-500">
              No groups found in config — all groups will run.
            </p>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              {groupNames.map((name) => {
                const checked = selectedGroups.has(name);
                return (
                  <label
                    key={name}
                    className={`flex cursor-pointer select-none items-center gap-2 rounded-lg border px-3 py-1.5 text-sm transition-colors ${
                      checked
                        ? 'border-blue-500 bg-blue-600/20 text-blue-200'
                        : 'border-slate-700 bg-slate-900 text-slate-300 hover:border-slate-600'
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggleGroup(name)}
                      className="h-3.5 w-3.5 accent-blue-500"
                    />
                    {name}
                  </label>
                );
              })}
              {selectedGroups.size > 0 && (
                <button
                  type="button"
                  onClick={() => setSelectedGroups(new Set())}
                  className="rounded-lg px-2 py-1.5 text-xs text-slate-400 underline-offset-2 hover:text-slate-200 hover:underline"
                >
                  Clear selection
                </button>
              )}
            </div>
          )}
        </div>

        {/* Start / Stop */}
        <div className="mt-5 flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={() => void handleStart()}
            disabled={starting}
            className="rounded-lg bg-blue-600 px-5 py-2 text-sm font-semibold text-white transition-colors hover:bg-blue-500 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {starting ? 'Starting…' : 'Start run'}
          </button>
          <button
            type="button"
            onClick={() => void handleStop()}
            disabled={stopping || !activeRun}
            title={activeRun ? `Stop ${activeRun.runId.slice(0, 8)}` : 'No active run'}
            className="rounded-lg border border-red-800 bg-red-900/30 px-5 py-2 text-sm font-semibold text-red-300 transition-colors hover:bg-red-900/60 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {stopping ? 'Stopping…' : 'Stop'}
          </button>
          {activeRun && (
            <span className="text-xs text-slate-400">
              Active run{' '}
              <span className="font-mono text-slate-300">{activeRun.runId.slice(0, 8)}</span>
            </span>
          )}
        </div>

        {feedback && (
          <p
            role="status"
            className={`mt-3 text-sm ${feedback.kind === 'ok' ? 'text-green-400' : 'text-red-400'}`}
          >
            {feedback.text}
          </p>
        )}
      </section>

      {/* Queue status strip */}
      <section className="rounded-xl border border-slate-700 bg-slate-800 p-5">
        <h2 className="text-sm font-semibold uppercase tracking-wide text-slate-400">
          Queue status
        </h2>
        {statuses.length === 0 ? (
          <p className="mt-3 text-sm text-slate-500">No runs yet this session.</p>
        ) : (
          <div className="mt-3 flex flex-wrap gap-2">
            {statuses.map((s) => (
              <div
                key={s.runId}
                className="flex items-center gap-2 rounded-lg border border-slate-700 bg-slate-900 px-3 py-2"
              >
                <span className={`rounded px-2 py-0.5 text-xs font-semibold ${STATE_BADGE[s.state]}`}>
                  {s.state}
                </span>
                <span className="font-mono text-xs text-slate-300">{s.runId.slice(0, 8)}</span>
                <span className="text-xs text-slate-400">
                  ok <span className="text-green-400">{s.okCount}</span> · fail{' '}
                  <span className="text-red-400">{s.failCount}</span>
                </span>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Live log console */}
      <section className="rounded-xl border border-slate-700 bg-slate-800 p-5">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-sm font-semibold uppercase tracking-wide text-slate-400">
            Live logs
          </h2>
          <span className="text-xs text-slate-500">
            {logs.length} line{logs.length === 1 ? '' : 's'} (last 300 kept)
          </span>
        </div>
        <div
          ref={logBoxRef}
          className="mt-3 h-80 overflow-y-auto rounded-lg bg-slate-950 p-3 font-mono text-xs leading-relaxed"
        >
          {logs.length === 0 ? (
            <p className="text-slate-600">Waiting for log output…</p>
          ) : (
            logs.map((l, i) => (
              <div key={`${i}-${l.ts}`} className={`whitespace-pre-wrap ${LEVEL_COLOR[l.level]}`}>
                {`${formatClock(l.ts)} ${l.level.toUpperCase().padEnd(5, ' ')}${
                  l.runId ? `[${l.runId.slice(0, 8)}] ` : ''
                }${l.msg}`}
              </div>
            ))
          )}
        </div>
      </section>
    </div>
  );
}
