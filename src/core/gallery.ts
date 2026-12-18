/**
 * Pure report/gallery string builders — src/core/gallery.ts
 *
 * Port of lib/core.mjs buildGallery + writeReports. No fs, no DOM, no
 * node imports: everything is returned as strings and persisted by the
 * callers through their storage driver. Every interpolated value is
 * HTML-escaped; image sources stay relative (e.g. "admin/21-dashboard.jpg")
 * so the gallery renders next to the captured artifacts.
 */

import type { ApiTestResult } from './apiCrudRunner';
import { escapeHtml } from './util';

/** One entry in the screenshot/video gallery (structural subset of RouteResult). */
type GalleryEntry = {
  name: string;
  label?: string;
  path?: string;
  ok: boolean;
  file?: string;
  error?: string;
};

/** Metadata merged into the API report summary (allow_mutation, login_user, …). */
export interface ApiReportMeta {
  title?: string;
  baseUrl?: string;
  allowMutation?: boolean;
  loginUser?: string;
}

// ---------------------------------------------------------------------------
// Gallery (port of buildGallery — dark theme, stats, sections, lightbox)
// ---------------------------------------------------------------------------

/**
 * Build the standalone dark-theme HTML gallery: stats header, one section
 * per group, image cards for captured entries, failed cards with error
 * text, and a click/Esc lightbox. `generatedAt` defaults to now.
 */
export function buildGalleryHtml(
  resultsByGroup: Record<string, Array<{ name: string; label?: string; path?: string; ok: boolean; file?: string; error?: string }>>,
  title: string,
  generatedAt?: Date
): string {
  const groups = Object.entries(resultsByGroup);
  const all = groups.flatMap(([, rs]) => rs);
  const okCount = all.filter((r) => r.ok).length;
  const now = (generatedAt ?? new Date()).toLocaleString('en-US', { hour12: false });

  const renderCards = (rs: GalleryEntry[]): string =>
    rs
      .map((r) => {
        const label = escapeHtml(r.label || r.name);
        if (r.ok && r.file) {
          return (
            `<figure class="card"><a href="#" onclick="openLightbox(event,'${escapeHtml(r.file)}','${label}')">` +
            `<img src="${escapeHtml(r.file)}" alt="${label}" loading="lazy"></a>` +
            `<figcaption>${label}<span>${escapeHtml(r.path || '')}</span></figcaption></figure>`
          );
        }
        return (
          `<figure class="card failed"><figcaption>${label}<span>${escapeHtml(r.path || '')}</span>` +
          `<span class="err">${escapeHtml(r.error || 'capture failed')}</span></figcaption></figure>`
        );
      })
      .join('\n');

  const sections = groups
    .map(
      ([name, rs]) =>
        `<section><div class="section-head"><h2>${escapeHtml(name)}</h2><span class="cnt">${rs.length}</span></div>` +
        `<div class="grid">${renderCards(rs)}</div></section>`
    )
    .join('\n');

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)} — Gallery</title>
<style>
:root{--bg:#0b0f17;--panel:#131a29;--border:#24304d;--text:#e8edf7;--muted:#8b98b4;--accent:#6ea8ff}
*{box-sizing:border-box}body{margin:0;font-family:system-ui,Segoe UI,Roboto,sans-serif;background:var(--bg);color:var(--text)}
.container{max-width:1280px;margin:auto;padding:32px 20px 64px}
header{text-align:center}h1{margin:.2em 0;font-size:2rem}h1 span{color:var(--accent)}
.stats{display:flex;gap:12px;justify-content:center;flex-wrap:wrap;margin:18px 0 8px}
.stat{background:var(--panel);border:1px solid var(--border);border-radius:12px;padding:10px 18px;min-width:110px}
.stat .num{font-size:1.4rem;font-weight:700}.stat .lbl{color:var(--muted);font-size:.8rem}
.section{margin-top:36px}.section-head{display:flex;align-items:baseline;gap:10px;border-bottom:1px solid var(--border);padding-bottom:6px}
.section-head h2{margin:0;font-size:1.25rem;text-transform:capitalize}.cnt{color:var(--muted);font-size:.85rem}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:16px;margin-top:16px}
.card{margin:0;background:var(--panel);border:1px solid var(--border);border-radius:12px;overflow:hidden}
.card img{width:100%;height:180px;object-fit:cover;object-position:top;display:block}
.card figcaption{padding:10px 12px;font-size:.9rem}.card figcaption span{display:block;color:var(--muted);font-size:.78rem;margin-top:2px}
.card.failed figcaption .err{color:#ff8f8f}
footer{text-align:center;color:var(--muted);margin-top:48px;font-size:.85rem}
.lb{display:none;position:fixed;inset:0;background:rgba(3,6,12,.92);z-index:50;align-items:center;justify-content:center;flex-direction:column}
.lb.open{display:flex}.lb img{max-width:94vw;max-height:86vh;border-radius:10px}
.lb-title{color:#fff;margin-bottom:12px}.lb-hint{color:var(--muted);font-size:.8rem;margin-top:10px}
</style></head><body>
<div class="container">
<header><h1>${escapeHtml(title)} <span>Gallery</span></h1>
<p>Automated captures — ${escapeHtml(now)}</p>
<div class="stats">
<div class="stat"><div class="num">${all.length}</div><div class="lbl">Total</div></div>
<div class="stat"><div class="num">${okCount}</div><div class="lbl">Captured</div></div>
<div class="stat"><div class="num">${all.length - okCount}</div><div class="lbl">Failed</div></div>
</div></header>
${sections}
<footer>Generated automatically by the playwright-automations skill templates • ${escapeHtml(now)}</footer>
</div>
<div class="lb" id="lb" onclick="closeLightbox()"><div class="lb-title" id="lbTitle"></div><img id="lbImg" alt=""><div class="lb-hint">Click or press Esc to close</div></div>
<script>
function openLightbox(e,src,title){e.preventDefault();var lb=document.getElementById('lb');document.getElementById('lbImg').src=src;document.getElementById('lbTitle').textContent=title;lb.classList.add('open');}
function closeLightbox(){document.getElementById('lb').classList.remove('open');}
document.addEventListener('keydown',function(e){if(e.key==='Escape')closeLightbox();});
</script>
</body></html>`;
}

// ---------------------------------------------------------------------------
// API CRUD reports (port of writeReports)
// ---------------------------------------------------------------------------

/**
 * Build the JSON summary object/string and the Markdown table report for
 * an API CRUD run. Pure: the caller persists `summaryJson` and `markdown`
 * through its storage driver.
 */
export function buildApiReport(
  results: ApiTestResult[],
  meta: ApiReportMeta = {}
): { summary: Record<string, unknown>; summaryJson: string; markdown: string } {
  const title = meta.title ?? 'API CRUD Test';
  const baseUrl = meta.baseUrl ?? '';
  const passed = results.filter((r) => r.passed).length;
  const failed = results.length - passed;
  const startedAt = (results[0] && results[0].timestamp) || new Date().toISOString();
  const finishedAt = new Date().toISOString();
  const passRate = results.length ? `${((passed / results.length) * 100).toFixed(1)}%` : '0%';

  const summary: Record<string, unknown> = {
    suite: title,
    base_url: baseUrl,
    allow_mutation: meta.allowMutation,
    login_user: meta.loginUser,
    started_at: startedAt,
    finished_at: finishedAt,
    total: results.length,
    passed,
    failed,
    pass_rate: passRate,
    results,
  };
  const summaryJson = JSON.stringify(summary, null, 2);

  const md: string[] = [];
  md.push(`# ${title} Report`, '');
  md.push(`- **Base URL:** \`${baseUrl}\``);
  md.push(`- **Started:** ${startedAt}`);
  md.push(`- **Finished:** ${finishedAt}`);
  md.push(`- **Total:** ${results.length} | **Passed:** ${passed} | **Failed:** ${failed} | **Rate:** ${passRate}`, '');
  md.push('| # | Test | Status | Code | Duration | Details |');
  md.push('|---|------|--------|------|----------|---------|');
  results.forEach((r, i) => {
    const details = r.details ? JSON.stringify(r.details).replace(/\|/g, '\\|').slice(0, 160) : '';
    md.push(
      `| ${i + 1} | ${String(r.test).replace(/\|/g, '\\|')} | ${r.passed ? 'PASS' : 'FAIL'} | ${r.status} | ${r.duration_ms}ms | ${details} |`
    );
  });
  md.push('', '## Summary');
  md.push(failed === 0 ? `All ${passed} tests passed.` : `${failed} of ${results.length} tests failed — check the JSON report for details.`);
  md.push('', 'JSON: `api-crud-test.json`');

  return { summary, summaryJson, markdown: md.join('\n') };
}
