/**
 * DiagnosticsPanel — environment healthcheck, role display, audit-log
 * export and secrets status.
 *
 * SECURITY: secrets are rendered as configured/missing chips only — the API
 * returns key NAMES, never values, and this panel must keep it that way.
 */
import { useEffect, useState } from 'react';
import type { HealthcheckReport, SecretsStatus } from '../../shared/ipc';

interface DiagnosticsPanelProps {
  tenantId: string;
}

type Feedback = { kind: 'ok' | 'err'; text: string };

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export default function DiagnosticsPanel({ tenantId }: DiagnosticsPanelProps): JSX.Element {
  const [report, setReport] = useState<HealthcheckReport | null>(null);
  const [checking, setChecking] = useState<boolean>(false);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [auditNote, setAuditNote] = useState<Feedback | null>(null);
  const [exporting, setExporting] = useState<boolean>(false);
  const [secrets, setSecrets] = useState<SecretsStatus | null>(null);
  const [secretsError, setSecretsError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const s = await window.automationAPI.secretsStatus(tenantId);
        if (!cancelled) setSecrets(s);
      } catch (e) {
        if (!cancelled) setSecretsError(`Failed to load secrets status: ${errorText(e)}`);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [tenantId]);

  const runHealthcheck = async (): Promise<void> => {
    setCheckError(null);
    setReport(null);
    setChecking(true);
    try {
      setReport(await window.automationAPI.healthcheck());
    } catch (e) {
      setCheckError(`Healthcheck failed: ${errorText(e)}`);
    } finally {
      setChecking(false);
    }
  };

  const exportAudit = async (): Promise<void> => {
    setAuditNote(null);
    setExporting(true);
    try {
      const res = await window.automationAPI.auditExport();
      setAuditNote({
        kind: 'ok',
        text: `Audit log exported — ${res.entries} entries → ${res.jsonlPath}`,
      });
    } catch (e) {
      setAuditNote({ kind: 'err', text: `Audit export failed: ${errorText(e)}` });
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="grid gap-6 lg:grid-cols-2">
      {/* Healthcheck */}
      <section className="rounded-xl border border-slate-700 bg-slate-800 p-5">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-sm font-semibold uppercase tracking-wide text-slate-400">
            Healthcheck
          </h2>
          <button
            type="button"
            onClick={() => void runHealthcheck()}
            disabled={checking}
            className="rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-blue-500 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {checking ? 'Checking…' : 'Run healthcheck'}
          </button>
        </div>
        {checkError && <p className="mt-3 text-sm text-red-400">{checkError}</p>}
        {report && (
          <div className="mt-3">
            <p className={`text-sm font-medium ${report.ok ? 'text-green-400' : 'text-amber-300'}`}>
              {report.ok ? 'All checks passed.' : 'Some checks failed.'}
            </p>
            <ul className="mt-2 space-y-2">
              {report.checks.map((c) => (
                <li
                  key={c.name}
                  className="flex items-start gap-2 rounded-lg border border-slate-700 bg-slate-900 px-3 py-2"
                >
                  <span className={`text-sm font-bold ${c.ok ? 'text-green-400' : 'text-red-400'}`}>
                    {c.ok ? '✓' : '✗'}
                  </span>
                  <div className="min-w-0">
                    <p className="text-sm text-slate-200">{c.name}</p>
                    <p className="break-words text-xs text-slate-500">{c.detail}</p>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        )}
        {!report && !checkError && !checking && (
          <p className="mt-3 text-sm text-slate-500">
            Run a healthcheck to verify the Playwright environment.
          </p>
        )}
      </section>

      {/* Role */}
      <section className="rounded-xl border border-slate-700 bg-slate-800 p-5">
        <h2 className="text-sm font-semibold uppercase tracking-wide text-slate-400">Role</h2>
        <p className="mt-3 text-sm font-semibold text-slate-100">Operator (local)</p>
        <p className="mt-1 text-xs leading-relaxed text-slate-400">
          RBAC roles are evaluated and enforced server-side; this client only displays the local
          operator role and never grants permissions itself.
        </p>
      </section>

      {/* Audit trail */}
      <section className="rounded-xl border border-slate-700 bg-slate-800 p-5">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-sm font-semibold uppercase tracking-wide text-slate-400">
            Audit trail
          </h2>
          <button
            type="button"
            onClick={() => void exportAudit()}
            disabled={exporting}
            className="rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-blue-500 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {exporting ? 'Exporting…' : 'Export audit log'}
          </button>
        </div>
        {auditNote ? (
          <p
            className={`mt-3 break-all text-sm ${auditNote.kind === 'ok' ? 'text-green-400' : 'text-red-400'}`}
          >
            {auditNote.text}
          </p>
        ) : (
          <p className="mt-3 text-sm text-slate-500">
            Export the append-only audit log (JSONL) for compliance review.
          </p>
        )}
      </section>

      {/* Secrets status */}
      <section className="rounded-xl border border-slate-700 bg-slate-800 p-5 lg:col-span-2">
        <h2 className="text-sm font-semibold uppercase tracking-wide text-slate-400">
          Secrets status
        </h2>
        {/* SECURITY: only key NAMES and configured/missing status are shown here.
            Secret VALUES never cross the IPC boundary and must never be displayed. */}
        {secretsError && <p className="mt-3 text-sm text-red-400">{secretsError}</p>}
        {secrets ? (
          <div className="mt-3 flex flex-wrap gap-2">
            {secrets.configured.map((k) => (
              <span
                key={`ok-${k}`}
                className="rounded-full border border-green-700 bg-green-900/30 px-3 py-1 font-mono text-xs text-green-300"
              >
                ✓ {k}
              </span>
            ))}
            {secrets.missing.map((k) => (
              <span
                key={`miss-${k}`}
                className="rounded-full border border-amber-600 bg-amber-900/30 px-3 py-1 font-mono text-xs text-amber-300"
              >
                ✗ {k} missing
              </span>
            ))}
            {secrets.configured.length === 0 && secrets.missing.length === 0 && (
              <p className="text-sm text-slate-500">No secrets registered for this tenant.</p>
            )}
          </div>
        ) : (
          !secretsError && <p className="mt-3 text-sm text-slate-500">Loading secrets status…</p>
        )}
      </section>
    </div>
  );
}
