import { describe, expect, it } from 'vitest';
import { runApiCrud } from '../../src/core/apiCrudRunner';
import { waitForServer } from '../../src/core/screenshotRunner';
import { FIXED_NOW, cloneConfig, makeCtx, type TestContext } from './helpers/fakes';

function mutationCtx(): TestContext {
  const cfg = cloneConfig();
  cfg.api = {
    ...cfg.api!,
    title: 'API CRUD Test',
    reportDir: 'test-results/logs',
    login: { path: '/auth/login', emailEnv: 'ADMIN_EMAIL', passwordEnv: 'ADMIN_PASSWORD', tokenField: 'token' },
    logoutPath: '/auth/logout',
    checkAfterLogoutPath: '/me',
    resources: [
      {
        name: 'categories',
        path: '/categories',
        idPath: 'id',
        payload: { name: `Test Cat {{ts}}` },
        updatePayload: { name: 'Updated {{ts}}' },
        updateMethod: 'PUT',
        cleanup: true,
      },
    ],
  };
  const ctx = makeCtx({ config: cfg });
  ctx.fakes.http.responses = [
    { status: 200, ok: true, text: JSON.stringify({ token: 't123' }) }, // login
    { status: 201, ok: true, text: JSON.stringify({ id: 'abc' }) }, // create
    { status: 200, ok: true, text: JSON.stringify({ data: [{ id: 'x' }] }) }, // list
    { status: 200, ok: true, text: JSON.stringify({ id: 'abc' }) }, // update
    { status: 200, ok: true, text: '{}' }, // delete
    { status: 200, ok: true, text: '{}' }, // logout
    { status: 401, ok: false, text: 'unauthorized' }, // post-logout GET
  ];
  return ctx;
}

describe('runApiCrud', () => {
  it('full mutation flow: login -> create -> list -> update -> delete -> logout -> 401 check', async () => {
    const ctx = mutationCtx();
    const res = await runApiCrud(ctx, { allowMutation: true });

    const calls = ctx.fakes.http.calls;
    expect(calls.map((c) => c.method)).toEqual(['POST', 'POST', 'GET', 'PUT', 'DELETE', 'POST', 'GET']);
    expect(calls[0].url).toBe('http://localhost:59999/api/auth/login');
    expect(calls[1].url).toBe('http://localhost:59999/api/categories');
    // id 'abc' captured from the create response body drives update + cleanup.
    expect(calls[3].url).toBe('http://localhost:59999/api/categories/abc');
    expect(calls[4].url).toBe('http://localhost:59999/api/categories/abc');
    expect(calls[5].url).toBe('http://localhost:59999/api/auth/logout');
    expect(calls[6].url).toBe('http://localhost:59999/api/me');

    // Bearer token from login is attached to authed calls, not to login itself.
    expect(calls[0].init?.headers && (calls[0].init!.headers as any).Authorization).toBeUndefined();
    expect((calls[1].init!.headers as any).Authorization).toBe('Bearer t123');
    expect((calls[3].init!.headers as any).Authorization).toBe('Bearer t123');

    // applyTemplate ran: name contains 'Test Cat' with the injected ts (no leftovers).
    const createBody = JSON.parse(String(calls[1].init?.body));
    expect(createBody.name).toBe(`Test Cat ${FIXED_NOW}`);
    expect(createBody.name).not.toContain('{{');
    const updateBody = JSON.parse(String(calls[3].init?.body));
    expect(updateBody.name).toBe(`Updated ${FIXED_NOW}`);

    // 7 recorded tests, all passed.
    expect(res.results.length).toBe(7);
    expect(res.results.every((t) => t.passed)).toBe(true);
    expect(res.passed).toBe(7);
    expect(res.failed).toBe(0);
    expect(res.results.map((t) => t.test)).toContain('GET /me after logout (should fail)');

    // Reports persisted through the storage driver.
    const jsonKey = 'test-results/logs/api-crud-test.json';
    const mdKey = 'test-results/logs/api-crud-test.md';
    expect(ctx.fakes.storage.files.has(jsonKey)).toBe(true);
    expect(ctx.fakes.storage.files.has(mdKey)).toBe(true);
    expect(res.jsonPath).toBe(jsonKey);
    expect(res.mdPath).toBe(mdKey);
    const report = JSON.parse(String(ctx.fakes.storage.files.get(jsonKey)));
    expect(report.passed).toBe(7);
    expect(report.failed).toBe(0);
  });

  it('allowMutation false: no POST/PUT/DELETE except the login POST; read-only log', async () => {
    const ctx = mutationCtx();
    // Drop logout so the only POST is the login itself (mutate the normalized
    // api object — normalizeConfig keeps a reference to raw.api).
    const api = ctx.config.api!;
    delete (api as { logoutPath?: string }).logoutPath;
    delete (api as { checkAfterLogoutPath?: string }).checkAfterLogoutPath;
    ctx.fakes.http.responses = [
      { status: 200, ok: true, text: JSON.stringify({ token: 't123' }) }, // login
      { status: 200, ok: true, text: JSON.stringify({ data: [] }) }, // list
    ];

    const res = await runApiCrud(ctx, { allowMutation: false });

    for (const call of ctx.fakes.http.calls) {
      expect(['PUT', 'DELETE', 'PATCH']).not.toContain(call.method);
      if (call.method === 'POST') expect(call.url).toContain('/auth/login');
    }
    expect(ctx.fakes.http.calls.some((c) => c.method === 'POST')).toBe(true);
    expect(ctx.fakes.http.calls.some((c) => c.method === 'GET')).toBe(true);
    expect(ctx.logEntries.some((e) => /read-only/i.test(e.msg))).toBe(true);
    expect(res.results.every((t) => t.passed)).toBe(true);
  });

  it('missing creds: Login failure recorded, no further calls, report still written', async () => {
    const ctx = makeCtx({ config: cloneConfig(), secrets: null });

    const res = await runApiCrud(ctx, { allowMutation: true });

    expect(ctx.fakes.http.calls.length).toBe(0);
    expect(res.results.length).toBeGreaterThanOrEqual(1);
    const login = res.results.find((t) => /login/i.test(t.test));
    expect(login).toBeTruthy();
    expect(login!.passed).toBe(false);
    expect(res.failed).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(login!.details)).toMatch(/ADMIN_EMAIL|ADMIN_PASSWORD/);
    expect(ctx.fakes.storage.files.has('test-results/logs/api-crud-test.json')).toBe(true);
  });

  it('config without api section throws', async () => {
    const cfg = cloneConfig();
    delete (cfg as { api?: unknown }).api;
    const ctx = makeCtx({ config: cfg });
    await expect(runApiCrud(ctx, { allowMutation: true })).rejects.toThrow(/api/);
  });
});

describe('waitForServer (exported from screenshotRunner)', () => {
  it('returns true immediately when the server is up', async () => {
    const ctx = makeCtx();
    await expect(waitForServer(ctx)).resolves.toBe(true);
    expect(ctx.fakes.http.calls.length).toBe(1);
    expect(ctx.fakes.http.calls[0].method).toBe('GET');
  });

  it('retries 5xx responses until the server is ready', async () => {
    const cfg = cloneConfig();
    cfg.health = { retries: 10, retryMs: 5, timeoutMs: 1000 };
    const ctx = makeCtx({ config: cfg });
    ctx.fakes.http.responses = [
      { status: 503, ok: false, text: 'nope' },
      { status: 503, ok: false, text: 'nope' },
      { status: 200, ok: true, text: 'ok' },
    ];

    await expect(waitForServer(ctx)).resolves.toBe(true);
    expect(ctx.fakes.http.calls.length).toBe(3);
  });

  it('gives up after health.retries and returns false', async () => {
    const cfg = cloneConfig();
    cfg.health = { retries: 3, retryMs: 5, timeoutMs: 1000 };
    const ctx = makeCtx({ config: cfg });
    ctx.fakes.http.responses = [
      { status: 500, ok: false, text: 'down' },
      { status: 500, ok: false, text: 'down' },
      { status: 500, ok: false, text: 'down' },
    ];

    await expect(waitForServer(ctx)).resolves.toBe(false);
    expect(ctx.fakes.http.calls.length).toBe(3);
  });
});
