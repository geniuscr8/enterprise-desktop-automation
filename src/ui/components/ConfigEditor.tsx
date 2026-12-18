/**
 * ConfigEditor — raw JSON editing with client-side schema validation
 * (via the PURE core schema — safe to bundle in the renderer), versioned
 * saves, diffs, two-step reverts, output-dir picking and JSON import/export.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ChangeEvent } from 'react';
import type { ConfigVersionInfo } from '../../shared/ipc';

interface ConfigEditorProps {
  tenantId: string;
}

type Feedback = { kind: 'ok' | 'err'; text: string };
type ValidationSummary = { ok: boolean; issues: Array<{ field: string; message: string }> };

const ACTOR = 'local-user';

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function readOutputDir(raw: unknown): string | null {
  if (raw !== null && typeof raw === 'object' && 'outputDir' in raw) {
    const v = (raw as { outputDir: unknown }).outputDir;
    if (typeof v === 'string') return v;
  }
  return null;
}

function formatStamp(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
}

export default function ConfigEditor({ tenantId }: ConfigEditorProps): JSX.Element {
  const [text, setText] = useState<string>('');
  const [configPath, setConfigPath] = useState<string>('');
  const [loading, setLoading] = useState<boolean>(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [validation, setValidation] = useState<ValidationSummary | null>(null);
  const [saving, setSaving] = useState<boolean>(false);
  const [saveVersion, setSaveVersion] = useState<number | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  const [versions, setVersions] = useState<ConfigVersionInfo[]>([]);
  const [versionsError, setVersionsError] = useState<string | null>(null);
  const [diffVersion, setDiffVersion] = useState<number | null>(null);
  const [diffText, setDiffText] = useState<string | null>(null);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [pendingRevert, setPendingRevert] = useState<number | null>(null);
  const [revertNote, setRevertNote] = useState<Feedback | null>(null);

  const [outputDir, setOutputDir] = useState<string | null>(null);
  const [outputNote, setOutputNote] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const loadConfig = useCallback(async (): Promise<void> => {
    setLoading(true);
    setLoadError(null);
    try {
      const { raw, path } = await window.automationAPI.configLoad(tenantId);
      setConfigPath(path);
      setText(JSON.stringify(raw, null, 2));
      setOutputDir(readOutputDir(raw));
      setValidation(null);
      setSaveVersion(null);
      setSaveError(null);
    } catch (e) {
      setLoadError(`Failed to load config: ${errorText(e)}`);
    } finally {
      setLoading(false);
    }
  }, [tenantId]);

  const loadVersions = useCallback(async (): Promise<void> => {
    setVersionsError(null);
    try {
      setVersions(await window.automationAPI.configVersions(tenantId));
    } catch (e) {
      setVersionsError(`Failed to load versions: ${errorText(e)}`);
    }
  }, [tenantId]);

  useEffect(() => {
    void loadConfig();
    void loadVersions();
  }, [loadConfig, loadVersions]);

  const handleValidate = async (): Promise<void> => {
    setSaveVersion(null);
    try {
      const parsed: unknown = JSON.parse(text);
      // Delegated to the main process: AJV's new Function is blocked by the
      // renderer CSP (script-src 'self').
      const result = await window.automationAPI.configValidate(parsed);
      setValidation({ ok: result.ok, issues: result.issues });
    } catch (e) {
      setValidation({
        ok: false,
        issues: [{ field: '(root)', message: `Invalid JSON: ${errorText(e)}` }],
      });
    }
  };

  const handleSave = async (): Promise<void> => {
    setSaveError(null);
    setSaveVersion(null);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (e) {
      setSaveError(`Invalid JSON — nothing saved: ${errorText(e)}`);
      return;
    }
    setSaving(true);
    try {
      const res = await window.automationAPI.configSave(tenantId, parsed, ACTOR);
      setSaveVersion(res.version);
      setValidation(null);
      void loadVersions();
    } catch (e) {
      setSaveError(`Save failed: ${errorText(e)}`);
    } finally {
      setSaving(false);
    }
  };

  const showDiff = async (version: number): Promise<void> => {
    setPendingRevert(null);
    setRevertNote(null);
    setDiffVersion(version);
    setDiffText(null);
    setDiffError(null);
    try {
      const { diff } = await window.automationAPI.configDiff(tenantId, version);
      setDiffText(diff);
    } catch (e) {
      setDiffError(`Diff failed: ${errorText(e)}`);
    }
  };

  // Two-step inline confirm: first click arms the button, second click reverts.
  const handleRevert = async (version: number): Promise<void> => {
    if (pendingRevert !== version) {
      setPendingRevert(version);
      return;
    }
    setPendingRevert(null);
    setRevertNote(null);
    try {
      const res = await window.automationAPI.configRevert(tenantId, version, ACTOR);
      setRevertNote({ kind: 'ok', text: `Reverted to version ${res.version}.` });
      await loadConfig();
      await loadVersions();
    } catch (e) {
      setRevertNote({ kind: 'err', text: `Revert failed: ${errorText(e)}` });
    }
  };

  const pickOutputDir = async (): Promise<void> => {
    setOutputNote(null);
    try {
      const dir = await window.automationAPI.selectOutputDir();
      if (!dir) {
        setOutputNote('Folder picker canceled.');
        return;
      }
      try {
        // Parse-modify-stringify: best-effort formatting preservation (2-space).
        const parsed = JSON.parse(text) as Record<string, unknown>;
        parsed.outputDir = dir;
        setText(JSON.stringify(parsed, null, 2));
        setOutputDir(dir);
        setOutputNote('Output dir updated in the editor — press Save to apply it.');
      } catch (e) {
        setOutputNote(
          `Picked ${dir}, but the JSON has errors (${errorText(e)}) — set "outputDir" manually, then Save.`
        );
      }
    } catch (e) {
      setOutputNote(`Folder picker failed: ${errorText(e)}`);
    }
  };

  const exportJson = (): void => {
    try {
      const blob = new Blob([text], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `config-${tenantId}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (e) {
      setSaveError(`Export failed: ${errorText(e)}`);
    }
  };

  const importJson = (e: ChangeEvent<HTMLInputElement>): void => {
    const file = e.target.files?.[0];
    e.target.value = ''; // allow re-importing the same file later
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        setText(reader.result);
        setValidation(null);
        setSaveVersion(null);
        setSaveError(null);
      }
    };
    reader.onerror = () => setSaveError(`Import failed: could not read ${file.name}.`);
    reader.readAsText(file);
  };

  return (
    <div className="grid gap-6 lg:grid-cols-5">
      {/* Editor column */}
      <section className="space-y-4 lg:col-span-3">
        <div className="rounded-xl border border-slate-700 bg-slate-800 p-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <h2 className="text-sm font-semibold uppercase tracking-wide text-slate-400">
                Config JSON
              </h2>
              <p
                className="mt-0.5 truncate font-mono text-xs text-slate-500"
                title={configPath}
              >
                {configPath || '—'}
              </p>
            </div>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={handleValidate}
                className="rounded-lg border border-slate-600 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-200 transition-colors hover:border-blue-500 hover:text-blue-300"
              >
                Validate
              </button>
              <button
                type="button"
                onClick={() => void handleSave()}
                disabled={saving || loading}
                className="rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-blue-500 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {saving ? 'Saving…' : 'Save'}
              </button>
            </div>
          </div>

          <textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            spellCheck={false}
            placeholder={loading ? 'Loading config…' : '{}'}
            className="mt-4 h-96 w-full resize-y rounded-lg border border-slate-700 bg-slate-950 p-3 font-mono text-xs text-slate-200 outline-none focus:border-blue-500"
          />
          {loading && <p className="mt-2 text-xs text-slate-500">Loading config…</p>}
          {loadError && <p className="mt-2 text-sm text-red-400">{loadError}</p>}

          {/* Validation result */}
          {validation && (
            <div
              className={`mt-3 rounded-lg border p-3 ${
                validation.ok
                  ? 'border-green-700 bg-green-900/20'
                  : 'border-red-800 bg-red-900/20'
              }`}
            >
              {validation.ok ? (
                <p className="text-sm font-medium text-green-400">✓ Config is valid.</p>
              ) : (
                <div>
                  <p className="text-sm font-medium text-red-400">
                    ✗ Config has {validation.issues.length} issue
                    {validation.issues.length === 1 ? '' : 's'}:
                  </p>
                  <ul className="mt-1.5 space-y-1">
                    {validation.issues.map((iss, i) => (
                      <li key={`${iss.field}-${i}`} className="font-mono text-xs text-red-300">
                        {iss.field}: {iss.message}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
          {saveVersion !== null && (
            <p className="mt-2 text-sm text-green-400">Saved as version {saveVersion}.</p>
          )}
          {saveError && <p className="mt-2 text-sm text-red-400">{saveError}</p>}
        </div>

        {/* Output dir row */}
        <div className="rounded-xl border border-slate-700 bg-slate-800 p-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <h3 className="text-sm font-semibold uppercase tracking-wide text-slate-400">
                Output dir
              </h3>
              <p className="mt-0.5 truncate font-mono text-xs text-slate-300" title={outputDir ?? ''}>
                {outputDir ?? '(not set — defaults to /screenshots)'}
              </p>
            </div>
            <button
              type="button"
              onClick={() => void pickOutputDir()}
              className="rounded-lg border border-slate-600 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-200 transition-colors hover:border-blue-500 hover:text-blue-300"
            >
              Choose folder…
            </button>
          </div>
          {outputNote && <p className="mt-2 text-xs text-amber-300">{outputNote}</p>}
        </div>

        {/* Raw JSON import / export */}
        <div className="rounded-xl border border-slate-700 bg-slate-800 p-5">
          <h3 className="text-sm font-semibold uppercase tracking-wide text-slate-400">
            Raw JSON import / export
          </h3>
          <div className="mt-3 flex gap-2">
            <button
              type="button"
              onClick={exportJson}
              className="rounded-lg border border-slate-600 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-200 transition-colors hover:border-blue-500 hover:text-blue-300"
            >
              Export JSON
            </button>
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="rounded-lg border border-slate-600 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-200 transition-colors hover:border-blue-500 hover:text-blue-300"
            >
              Import JSON
            </button>
            <input
              ref={fileInputRef}
              type="file"
              accept="application/json,.json"
              onChange={importJson}
              className="hidden"
            />
          </div>
        </div>
      </section>

      {/* Versions column */}
      <section className="space-y-4 lg:col-span-2">
        <div className="rounded-xl border border-slate-700 bg-slate-800 p-5">
          <div className="flex items-center justify-between gap-3">
            <h2 className="text-sm font-semibold uppercase tracking-wide text-slate-400">
              Versions
            </h2>
            <button
              type="button"
              onClick={() => void loadVersions()}
              className="rounded-lg border border-slate-600 bg-slate-900 px-2.5 py-1 text-xs text-slate-300 transition-colors hover:border-slate-500 hover:text-slate-100"
            >
              Refresh
            </button>
          </div>
          {versionsError && <p className="mt-2 text-sm text-red-400">{versionsError}</p>}
          {versions.length === 0 ? (
            <p className="mt-3 text-sm text-slate-500">
              No saved versions yet — press Save to create the first one.
            </p>
          ) : (
            <ul className="mt-3 space-y-2">
              {versions.map((v) => (
                <li
                  key={v.version}
                  className={`rounded-lg border p-3 ${
                    diffVersion === v.version
                      ? 'border-blue-500 bg-blue-600/10'
                      : 'border-slate-700 bg-slate-900'
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => void showDiff(v.version)}
                      className="min-w-0 text-left"
                      title="Show diff for this version"
                    >
                      <span className="font-mono text-sm text-slate-100">v{v.version}</span>
                      {v.isCurrent && (
                        <span className="ml-2 rounded bg-green-600/30 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-green-300">
                          CURRENT
                        </span>
                      )}
                      <span className="block truncate text-xs text-slate-500">
                        {formatStamp(v.savedAt)} · {v.actor}
                      </span>
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleRevert(v.version)}
                      className={
                        pendingRevert === v.version
                          ? 'shrink-0 rounded-lg bg-red-600 px-2.5 py-1 text-xs font-semibold text-white'
                          : 'shrink-0 rounded-lg border border-slate-600 px-2.5 py-1 text-xs text-slate-300 transition-colors hover:border-red-500 hover:text-red-300'
                      }
                    >
                      {pendingRevert === v.version ? 'Confirm revert?' : 'Revert to this version'}
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
          {revertNote && (
            <p className={`mt-3 text-sm ${revertNote.kind === 'ok' ? 'text-green-400' : 'text-red-400'}`}>
              {revertNote.text}
            </p>
          )}
        </div>

        {/* Diff view */}
        <div className="rounded-xl border border-slate-700 bg-slate-800 p-5">
          <h2 className="text-sm font-semibold uppercase tracking-wide text-slate-400">
            Diff{diffVersion !== null ? ` · v${diffVersion} vs current` : ''}
          </h2>
          {diffError && <p className="mt-2 text-sm text-red-400">{diffError}</p>}
          <pre className="mt-3 max-h-80 overflow-auto whitespace-pre-wrap rounded-lg bg-slate-950 p-3 font-mono text-xs text-slate-300">
            {diffText ?? (diffVersion === null ? 'Select a version to view its diff.' : 'Loading…')}
          </pre>
        </div>
      </section>
    </div>
  );
}
