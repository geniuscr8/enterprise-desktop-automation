import { describe, expect, it } from 'vitest';
import type { ApiTestResult } from '../../src/core/apiCrudRunner';
import { buildApiReport, buildGalleryHtml } from '../../src/core/gallery';

describe('buildGalleryHtml', () => {
  const resultsByGroup = {
    public: [
      { name: '01-home', label: 'Home', path: '/', ok: true, file: 'public/01-home.jpg' },
      { name: '02-about', label: 'About', path: '/about', ok: true, file: 'public/02-about.jpg' },
      {
        name: '03-broken',
        label: 'Broken',
        path: '/broken',
        ok: false,
        error: 'Timeout waiting for <img src=x onerror=1>',
      },
    ],
    admin: [
      { name: '10-admin', label: 'Admin', path: '/admin', ok: true, file: 'admin/10-admin.jpg' },
      { name: '11-evil', label: '<script>alert("xss")</script>', path: '/evil', ok: true, file: 'admin/11-evil.jpg' },
      {
        name: '12-fail',
        label: 'Failed One',
        path: '/fail',
        ok: false,
        error: 'HTTP 401 Unauthorized',
      },
    ],
  };

  it('renders title, group sections, images, counts and escaped labels', () => {
    const html = buildGalleryHtml(resultsByGroup, 'Demo Suite');

    // Title present (head + header).
    expect(html).toContain('Demo Suite');

    // Group section headers.
    expect(html).toContain('>public<');
    expect(html).toContain('>admin<');

    // Image src uses the entry's file path.
    expect(html).toContain('src="public/01-home.jpg"');
    expect(html).toContain('src="admin/11-evil.jpg"');

    // Counts: 6 total / 4 captured / 2 failed.
    expect(html).toMatch(/class="num">6<\/div><div class="lbl">Total</);
    expect(html).toMatch(/class="num">4<\/div><div class="lbl">Captured</);
    expect(html).toMatch(/class="num">2<\/div><div class="lbl">Failed</);
  });

  it('shows failed-card error text', () => {
    const html = buildGalleryHtml(resultsByGroup, 'Demo Suite');
    expect(html).toContain('Timeout waiting for');
    expect(html).toContain('HTTP 401 Unauthorized');
  });

  it('HTML-escapes malicious labels (no raw <script> injection)', () => {
    const html = buildGalleryHtml(resultsByGroup, 'Demo Suite');
    expect(html).not.toContain('<script>alert');
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('&lt;img src=x onerror=1&gt;');
  });

  it('empty results produce a valid document with zeroed counts', () => {
    const html = buildGalleryHtml({}, 'Empty Run');
    expect(html).toMatch(/class="num">0<\/div><div class="lbl">Total</);
    expect(html.toLowerCase()).toContain('<!doctype html>');
  });
});

describe('buildApiReport', () => {
  const results: ApiTestResult[] = [
    { test: 'Login', passed: true, status: 200, duration_ms: 12, timestamp: '2026-01-01T00:00:00.000Z' },
    { test: 'POST /categories (create categories)', passed: true, status: 201, duration_ms: 8, timestamp: '2026-01-01T00:00:00.001Z' },
    { test: 'GET /categories (list categories)', passed: true, status: 200, duration_ms: 5, timestamp: '2026-01-01T00:00:00.002Z' },
    {
      test: 'DELETE /categories/{id} (cleanup categories)',
      passed: false,
      status: 500,
      duration_ms: 3,
      timestamp: '2026-01-01T00:00:00.003Z',
      details: { error: 'boom' },
    },
  ];

  it('summary JSON parses with correct totals and pass rate', () => {
    const report = buildApiReport(results, { title: 'API CRUD', baseUrl: 'http://x.local', allowMutation: true });
    const summary = JSON.parse(report.summaryJson);
    expect(summary.total).toBe(4);
    expect(summary.passed).toBe(3);
    expect(summary.failed).toBe(1);
    // pass_rate "75.0%" — either a percent string or a 0..1 fraction.
    const rate = Number(String(summary.pass_rate).replace('%', ''));
    expect(rate === 75 || Math.abs(rate - 0.75) < 0.001).toBe(true);
    expect(summary.allow_mutation).toBe(true);
    expect(Array.isArray(summary.results)).toBe(true);
  });

  it('markdown contains a table with PASS/FAIL markers and test rows', () => {
    const report = buildApiReport(results, { title: 'API CRUD' });
    expect(report.markdown).toContain('# API CRUD Report');
    expect(report.markdown).toContain('| Test |');
    expect(report.markdown).toContain('PASS');
    expect(report.markdown).toContain('FAIL');
    expect(report.markdown).toContain('POST /categories (create categories)');
    expect(report.markdown).toContain('DELETE /categories/{id} (cleanup categories)');
    expect(report.markdown).toContain('1 of 4 tests failed');
  });

  it('all-passing runs get the success summary line', () => {
    const report = buildApiReport(results.slice(0, 3), { title: 'API CRUD' });
    expect(report.markdown).toContain('All 3 tests passed.');
    const summary = JSON.parse(report.summaryJson);
    expect(summary.pass_rate).toBe('100.0%');
  });
});
