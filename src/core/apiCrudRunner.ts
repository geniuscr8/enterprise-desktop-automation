/**
 * API CRUD smoke-test runner — src/core/apiCrudRunner.ts
 *
 * Port of api-crud.mjs onto the HttpDriver contract: login → per-resource
 * create / list / update / delete (mutations only when explicitly allowed)
 * → optional follow-up checks → logout + post-logout auth check. Reports
 * are built with buildApiReport (from './gallery') and persisted through
 * the storage driver. Every request is preceded by an abort check so Stop
 * works instantly; credentials come only from ctx.secrets.
 */

import type { ApiResourceConfig } from './configSchema';
import type { RunnerContext } from './drivers';
import { AbortError, throwIfAborted } from './drivers';
import { buildApiReport } from './gallery';
import { applyTemplate, getByPath, joinRel, singularize } from './util';

/** One recorded API test outcome. */
export interface ApiTestResult {
  test: string;
  passed: boolean;
  status: number;
  duration_ms: number;
  timestamp: string;
  details?: unknown;
}

/** Aggregated outcome of an API CRUD run. */
export interface ApiRunResult {
  results: ApiTestResult[];
  passed: number;
  failed: number;
  passRate: string;
  jsonPath?: string;
  mdPath?: string;
}

interface ApiResponse {
  status: number;
  ok: boolean;
  json: unknown;
}

interface TestOutcome {
  ok: boolean;
  status: number;
  details?: unknown;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Format a pass rate ("87.5%", "0%" for empty runs). */
function passRateText(passed: number, total: number): string {
  return total ? `${((passed / total) * 100).toFixed(1)}%` : '0%';
}

/** Parse a response body as JSON when possible, else {raw: first 500 chars}. */
function parseJson(text: string): unknown {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return { raw: text.slice(0, 500) };
  }
}

/** Pull the created resource id out of a create/list payload (idPath → id → data.id → singular). */
function extractId(json: unknown, resource: ApiResourceConfig): unknown {
  const candidates: string[] = [];
  if (resource.idPath) candidates.push(resource.idPath);
  candidates.push('id', 'data.id');
  const singular = singularize(resource.name);
  if (singular) candidates.push(`${singular}.id`, `data.${singular}.id`);
  for (const c of candidates) {
    const v = getByPath(json, c);
    if (v !== undefined && v !== null) return v;
  }
  return null;
}

/** Unwrap a list payload: bare array or {data: [...]}. */
function listData(json: unknown): unknown[] | null {
  if (Array.isArray(json)) return json;
  if (isRecord(json) && Array.isArray(json.data)) return json.data;
  return null;
}

// ---------------------------------------------------------------------------
// Entrypoint
// ---------------------------------------------------------------------------

/**
 * Run the configured API CRUD suite. Mutating calls (POST/PUT/PATCH/DELETE)
 * run only when `opts.allowMutation` is true; otherwise the run is
 * read-only (login + GET list checks). Returns the recorded results and
 * the report paths written through the storage driver.
 */
export async function runApiCrud(ctx: RunnerContext, opts: { allowMutation: boolean }): Promise<ApiRunResult> {
  const cfg = ctx.config;
  const api = cfg.api;
  if (!api) throw new Error('no "api" section in config');
  const allowMutation = opts.allowMutation;

  const basePath = (api.basePath || '').replace(/\/$/, '');
  const API = `${cfg.baseUrl}${basePath.startsWith('/') || !basePath ? basePath : `/${basePath}`}`;

  ctx.log.info(`=== ${api.title || 'API CRUD Test'} ===`);
  ctx.log.info(`Base: ${API}`);
  if (!allowMutation) ctx.log.warn('Read-only mode: create/update/delete checks will be skipped.');

  const nowMs = (): number => (ctx.now ? ctx.now() : Date.now());
  const results: ApiTestResult[] = [];
  let passed = 0;
  let failed = 0;
  let token: string | null = null;
  let loginUser: string | undefined;

  const reportDir = joinRel(api.reportDir ?? 'test-results/logs');
  const jsonPath = joinRel(reportDir, 'api-crud-test.json');
  const mdPath = joinRel(reportDir, 'api-crud-test.md');

  const record = (name: string, ok: boolean, status: number, durationMs: number, details?: unknown): void => {
    results.push({
      test: name,
      passed: ok,
      status,
      duration_ms: durationMs,
      timestamp: new Date(nowMs()).toISOString(),
      ...(details !== undefined ? { details } : {}),
    });
    if (ok) passed++;
    else failed++;
    ctx.log.info(`[${ok ? 'PASS' : 'FAIL'}] ${name} -> ${status} (${durationMs}ms)`);
  };

  /** Time a test, record PASS/FAIL, and surface thrown errors as failures. */
  const runTest = async (name: string, fn: () => Promise<TestOutcome>): Promise<boolean> => {
    const start = nowMs();
    try {
      const { ok, status, details } = await fn();
      record(name, ok, status, nowMs() - start, details);
      return ok;
    } catch (err) {
      if (err instanceof AbortError) throw err;
      record(name, false, 0, nowMs() - start, { error: messageOf(err) });
      return false;
    }
  };

  /** JSON request through HttpDriver with optional Bearer auth. */
  const apiCall = async (method: string, path: string, body?: unknown, auth = true): Promise<ApiResponse> => {
    throwIfAborted(ctx.signal);
    const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json' };
    if (auth && token) headers.Authorization = `Bearer ${token}`;
    const res = await ctx.drivers.http.request(method, `${API}${path}`, {
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: ctx.signal,
    });
    return { status: res.status, ok: res.ok, json: parseJson(res.text) };
  };

  /** Build both reports, persist them, and return the run result. */
  const finish = async (): Promise<ApiRunResult> => {
    const report = buildApiReport(results, {
      title: api.title || 'API CRUD Test',
      baseUrl: API,
      allowMutation,
      loginUser,
    });
    await ctx.drivers.storage.ensureDir(reportDir);
    await ctx.drivers.storage.writeFile(jsonPath, report.summaryJson);
    await ctx.drivers.storage.writeFile(mdPath, report.markdown);
    ctx.log.info(`JSON log: ${jsonPath}`);
    ctx.log.info(`MD log: ${mdPath}`);
    ctx.log.info(`Done: ${passed} passed, ${failed} failed (${passRateText(passed, results.length)})`);
    return { results, passed, failed, passRate: passRateText(passed, results.length), jsonPath, mdPath };
  };

  try {
    // ---- 1. Login (if configured) ---------------------------------------
    const loginCfg = api.login;
    if (loginCfg) {
      const emailEnv = loginCfg.emailEnv || 'ADMIN_EMAIL';
      const passwordEnv = loginCfg.passwordEnv || 'ADMIN_PASSWORD';
      const email = ctx.secrets(emailEnv) || '';
      const password = ctx.secrets(passwordEnv) || '';
      loginUser = email || undefined;
      if (!email || !password) {
        ctx.log.error(`[ABORT] Missing credentials: set ${emailEnv} and ${passwordEnv}.`);
        record('Login', false, 0, 0, { error: `missing env ${emailEnv}/${passwordEnv}` });
        return finish();
      }
      await runTest('Login', async () => {
        const r = await apiCall('POST', loginCfg.path || '/login', { email, password, ...(loginCfg.extra ?? {}) }, false);
        if (r.ok) {
          const primary = getByPath(r.json, loginCfg.tokenField || 'token');
          const fallback = isRecord(r.json) ? r.json['token'] : undefined;
          const chosen = primary || fallback;
          token = chosen == null || chosen === '' ? null : String(chosen);
        }
        return { ok: r.ok && !!token, status: r.status, details: { role: getByPath(r.json, 'user.role') } };
      });
      if (!token) {
        ctx.log.error('[ABORT] No auth token returned — check credentials and that the test account exists.');
        return finish();
      }
    }

    // ---- 2. Per-resource CRUD -------------------------------------------
    for (const resource of api.resources ?? []) {
      throwIfAborted(ctx.signal);
      const ts = nowMs();
      let id: unknown = null;

      if (allowMutation) {
        await runTest(`POST ${resource.path} (create ${resource.name})`, async () => {
          const r = await apiCall('POST', resource.path, applyTemplate(resource.payload ?? {}, ts));
          if (r.ok) id = extractId(r.json, resource);
          return { ok: r.ok, status: r.status, details: { id } };
        });
      } else {
        ctx.log.info(`Skipping create for ${resource.name} (read-only mode)`);
      }

      await runTest(`GET ${resource.path} (list ${resource.name})`, async () => {
        const r = await apiCall('GET', resource.path);
        const data = listData(r.json);
        let ok = r.ok;
        if (resource.expectListArray) ok = ok && Array.isArray(data);
        if (!id && data && data.length > 0 && resource.idFromListFirst) {
          const first = data[0];
          id = extractId(first, resource) ?? (isRecord(first) && first['id'] != null ? first['id'] : null);
        }
        return { ok, status: r.status, details: { count: Array.isArray(data) ? data.length : undefined, id } };
      });

      if (allowMutation && id != null) {
        const method = resource.updateMethod ?? 'PUT';
        const resourceId = String(id);
        await runTest(`${method} ${resource.path}/{id} (update ${resource.name})`, async () => {
          const r = await apiCall(
            method,
            `${resource.path}/${resourceId}`,
            applyTemplate(resource.updatePayload ?? resource.payload ?? {}, ts)
          );
          return { ok: r.ok, status: r.status };
        });
      }

      if (allowMutation && id != null && resource.cleanup !== false) {
        const resourceId = String(id);
        await runTest(`DELETE ${resource.path}/{id} (cleanup ${resource.name})`, async () => {
          const r = await apiCall('DELETE', `${resource.path}/${resourceId}`);
          return { ok: r.ok, status: r.status };
        });
      }
    }

    // ---- 3. Optional follow-up checks ------------------------------------
    for (const check of api.checks ?? []) {
      throwIfAborted(ctx.signal);
      const method = check.method || 'GET';
      const name = check.name || `GET ${check.path}`;
      await runTest(name, async () => {
        const r = await apiCall(method, check.path);
        const expect = check.expectStatus ?? [200];
        return { ok: expect.includes(r.status), status: r.status, details: { expected: expect } };
      });
    }

    // ---- 4. Logout + post-logout auth check ------------------------------
    const logoutPath = api.logoutPath;
    if (logoutPath) {
      throwIfAborted(ctx.signal);
      await runTest(`POST ${logoutPath} (logout)`, async () => {
        const r = await apiCall('POST', logoutPath, {});
        return { ok: r.ok, status: r.status };
      });
      token = null;
      const checkAfterLogoutPath = api.checkAfterLogoutPath;
      if (checkAfterLogoutPath) {
        throwIfAborted(ctx.signal);
        await runTest(`GET ${checkAfterLogoutPath} after logout (should fail)`, async () => {
          const r = await apiCall('GET', checkAfterLogoutPath);
          return { ok: r.status === 401 || r.status === 403, status: r.status, details: { expected: '401/403' } };
        });
      }
    }
  } catch (err) {
    // Persist a partial report before propagating (e.g. on abort) — best effort.
    try {
      await finish();
    } catch {
      /* ignore secondary failures */
    }
    throw err;
  }

  return finish();
}
