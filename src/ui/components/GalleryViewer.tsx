/**
 * GalleryViewer — browses run artifacts over the local-artifact: protocol:
 * the HTML gallery (iframe), recorded videos and screenshots with a lightbox.
 */
import { useEffect, useState } from 'react';

interface GalleryRun {
  dir: string;
  galleryHtmlPath?: string;
  apiReportPath?: string;
  videos: string[];
  screenshots: string[];
  startedAt?: string;
}

interface GalleryViewerProps {
  tenantId: string;
}

type InnerTab = 'gallery' | 'videos' | 'screenshots';

const INNER_TABS: ReadonlyArray<{ id: InnerTab; label: string }> = [
  { id: 'gallery', label: 'Gallery' },
  { id: 'videos', label: 'Videos' },
  { id: 'screenshots', label: 'Screenshots' },
];

/** Build a local-artifact:// URL for a path relative to the run directory.
 *  The main process serves roots by basename, so the host is the run dir's
 *  basename and the path is the forward-slashed relative artifact path. */
function artifactUrl(runDir: string, relative?: string): string {
  const base = runDir.replace(/[\\/]+$/, '');
  const rootLabel = base.split(/[\\/]/).pop() ?? base;
  const rel = relative
    ? `/${relative
        .replace(/^\/+/, '')
        .split(/[\\/]/)
        .map(encodeURIComponent)
        .join('/')}`
    : '';
  return `local-artifact://${encodeURIComponent(rootLabel)}${rel}`;
}

function fileName(p: string): string {
  const parts = p.split('/');
  return parts[parts.length - 1] || p;
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export default function GalleryViewer({ tenantId }: GalleryViewerProps): JSX.Element {
  const [runs, setRuns] = useState<GalleryRun[]>([]);
  const [selected, setSelected] = useState<number>(0);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<InnerTab>('gallery');
  const [lightbox, setLightbox] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoading(true);
      setError(null);
      try {
        const { runs: list } = await window.automationAPI.galleryList(tenantId);
        if (cancelled) return;
        setRuns(list);
        setSelected(0);
      } catch (e) {
        if (!cancelled) setError(`Failed to list runs: ${errorText(e)}`);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [tenantId]);

  // Close the lightbox with Esc while it is open.
  useEffect(() => {
    if (!lightbox) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setLightbox(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [lightbox]);

  const safeIndex = Math.min(selected, runs.length - 1);
  const run: GalleryRun | null = runs.length > 0 ? runs[safeIndex] : null;

  return (
    <div className="space-y-4">
      {error && (
        <p className="rounded-lg border border-red-800 bg-red-900/30 px-4 py-2 text-sm text-red-300">
          {error}
        </p>
      )}

      {loading ? (
        <p className="text-sm text-slate-400">Loading runs…</p>
      ) : runs.length === 0 || !run ? (
        <p className="rounded-xl border border-slate-700 bg-slate-800 px-4 py-10 text-center text-sm text-slate-400">
          No runs yet — start one from the Runner tab.
        </p>
      ) : (
        <>
          {/* Run selector + inner tabs */}
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-700 bg-slate-800 p-4">
            <label className="flex min-w-0 items-center gap-2 text-sm text-slate-300">
              Run
              <select
                value={safeIndex}
                onChange={(e) => setSelected(Number(e.target.value))}
                className="min-w-0 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-slate-200 outline-none focus:border-blue-500"
              >
                {runs.map((r, i) => (
                  <option key={r.dir} value={i}>
                    {r.startedAt ? `${new Date(r.startedAt).toLocaleString()} — ${r.dir}` : r.dir}
                  </option>
                ))}
              </select>
            </label>
            <div className="flex gap-1 rounded-lg bg-slate-900 p-1">
              {INNER_TABS.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setTab(t.id)}
                  className={
                    tab === t.id
                      ? 'rounded-md bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white'
                      : 'rounded-md px-3 py-1.5 text-xs font-medium text-slate-300 transition-colors hover:bg-slate-700 hover:text-white'
                  }
                >
                  {t.label}
                </button>
              ))}
            </div>
          </div>

          {/* Gallery — rendered by the protocol handler through an iframe */}
          {tab === 'gallery' && (
            <iframe
              src={artifactUrl(run.dir, 'gallery.html')}
              title="Run gallery"
              className="h-[70vh] w-full rounded-lg bg-slate-950"
            />
          )}

          {/* Videos */}
          {tab === 'videos' &&
            (run.videos.length === 0 ? (
              <p className="rounded-xl border border-slate-700 bg-slate-800 px-4 py-8 text-center text-sm text-slate-400">
                No videos recorded for this run.
              </p>
            ) : (
              <div className="grid gap-4 sm:grid-cols-2">
                {run.videos.map((v) => (
                  <figure key={v} className="rounded-xl border border-slate-700 bg-slate-800 p-3">
                    <video
                      controls
                      preload="metadata"
                      src={artifactUrl(run.dir, v)}
                      className="w-full rounded-lg bg-slate-950"
                    />
                    <figcaption className="mt-2 truncate font-mono text-xs text-slate-400" title={v}>
                      {fileName(v)}
                    </figcaption>
                  </figure>
                ))}
              </div>
            ))}

          {/* Screenshots */}
          {tab === 'screenshots' &&
            (run.screenshots.length === 0 ? (
              <p className="rounded-xl border border-slate-700 bg-slate-800 px-4 py-8 text-center text-sm text-slate-400">
                No screenshots captured for this run.
              </p>
            ) : (
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
                {run.screenshots.map((s) => (
                  <button
                    key={s}
                    type="button"
                    onClick={() => setLightbox(s)}
                    className="group overflow-hidden rounded-lg border border-slate-700 bg-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500"
                  >
                    <img
                      src={artifactUrl(run.dir, s)}
                      alt={fileName(s)}
                      loading="lazy"
                      className="h-32 w-full object-cover transition-transform group-hover:scale-[1.03]"
                    />
                  </button>
                ))}
              </div>
            ))}

          {/* Lightbox overlay */}
          {lightbox && (
            <div
              role="presentation"
              onClick={() => setLightbox(null)}
              className="fixed inset-0 z-50 flex cursor-zoom-out flex-col items-center justify-center bg-black/85 p-6"
            >
              <img
                src={artifactUrl(run.dir, lightbox)}
                alt={fileName(lightbox)}
                className="max-h-[80vh] max-w-full rounded-lg"
              />
              <p className="mt-3 max-w-full truncate font-mono text-xs text-slate-300">{lightbox}</p>
              <p className="mt-1 text-xs text-slate-500">Click anywhere or press Esc to close</p>
            </div>
          )}
        </>
      )}
    </div>
  );
}
