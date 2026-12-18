/**
 * API CRUD e2e — test/integration/apiCrud.e2e.test.ts
 *
 * Browser-less full-stack run: the real apiCrudRunner drives the real
 * NodeHttpDriver against the local fixture server (login → bearer token →
 * create / list / update / delete with cleanup), writing its JSON + Markdown
 * reports through a real FsStorageDriver on a temp dir.
 */

import { mkdtemp, readFile, rm } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { normalizeConfig } from '../../src/core/configSchema';
import type { RunnerContext } from '../../src/core/drivers';
import { runApiCrud } from '../../src/core/apiCrudRunner';
import { FsStorageDriver } from '../../src/adapters/playwright/pwDownloadDriver';
import { NodeHttpDriver } from '../../src/adapters/playwright/nodeHttpDriver';
import { createSecretResolver, InMemorySecretsStore } from '../../src/security/secretsStore';
import {
  findChromiumExecutable,
  FIXTURE_EMAIL,
  FIXTURE_PASSWORD,
  makeLogSink,
  startFixtureServer,
  type FixtureServer,
} from './fixtureServer';

// Keep the shared browser guard exercised (this suite itself needs no GUI).
const browserAvailable = (await findChromiumExecutable()) !== null;

describe('runApiCrud e2e (NodeHttpDriver + fixture server)', () => {
  let server: FixtureServer;
  let outDir: string;
  const { log, lines } = makeLogSink('[api-e2e]');

  beforeAll(async () => {
    server = await startFixtureServer();
    outDir = await mkdtemp(path.join(os.tmpdir(), 'automation-api-'));
  }, 30_000);

  afterAll(async () => {
    await server?.close();
    if (outDir) await rm(outDir, { recursive: true, force: true });
  });

  function buildContext(allowMutationConfig: boolean): RunnerContext {
    const secretsStore = new InMemorySecretsStore();
    secretsStore.setSecret('default', 'API_EMAIL', FIXTURE_EMAIL);
    secretsStore.setSecret('default', 'API_PASSWORD', FIXTURE_PASSWORD);

    const config = normalizeConfig({
      tenantId: 'default',
      projectName: 'Integration API',
      baseUrl: server.url,
      outputDir: 'api-out',
      api: {
        title: 'Fixture API CRUD',
        basePath: '/api/v1',
        allowMutation: allowMutationConfig,
        reportDir: 'reports',
        login: {
          path: '/login',
          emailEnv: 'API_EMAIL',
          passwordEnv: 'API_PASSWORD',
          tokenField: 'token',
        },
        resources: [
          {
            name: 'categories',
            path: '/admin/categories',
            expectListArray: true,
            payload: { name: 'Cat {{ts}}' },
            updatePayload: { name: 'Updated {{ts}}' },
            updateMethod: 'PUT',
            cleanup: true,
          },
        ],
      },
    });

    return {
      config,
      secrets: createSecretResolver(secretsStore, 'default'),
      log,
      signal: new AbortController().signal,
      drivers: {
        // The API runner never touches the browser-side drivers — stubs throw
        // loudly if that ever changes.
        browser: {
          launch: async () => {
            throw new Error('browser must not be launched by the API runner');
          },
          newSession: async () => {
            throw new Error('browser must not be launched by the API runner');
          },
          close: async () => {},
        },
        capture: {
          capture: async () => {
            throw new Error('capture must not be used by the API runner');
          },
          blur: async () => {
            throw new Error('capture must not be used by the API runner');
          },
        },
        storage: new FsStorageDriver({ rootDir: outDir }),
        http: new NodeHttpDriver({ retries: 1, baseMs: 100 }),
        video: { finalize: async () => null },
      },
    };
  }

  it(
    'logs in, performs authorized CRUD with cleanup and writes reports',
    async () => {
      const result = await runApiCrud(buildContext(true), { allowMutation: true });

      // Every recorded test passed (login, create, list, update, cleanup).
      expect(result.failed).toBe(0);
      expect(result.results.length).toBeGreaterThanOrEqual(5);
      expect(result.results.every((r) => r.passed)).toBe(true);
      expect(result.passRate).toBe('100.0%');

      // Mutation verbs actually hit the fixture with the bearer token.
      expect(server.methods).toContain('POST /api/v1/admin/categories');
      expect(server.methods).toContain('PUT /api/v1/admin/categories/c2');
      expect(server.methods).toContain('DELETE /api/v1/admin/categories/c2');
      expect(server.lastAuth()).toBe('Bearer test-token');

      // The list endpoint enforced auth (a 401 would have failed the run).
      expect(result.results.some((r) => r.test.includes('list categories'))).toBe(true);

      // Reports were persisted through the storage driver.
      expect(result.jsonPath).toBe('reports/api-crud-test.json');
      expect(result.mdPath).toBe('reports/api-crud-test.md');
      const jsonReport = JSON.parse(await readFile(path.join(outDir, 'reports', 'api-crud-test.json'), 'utf8')) as {
        results: Array<{ test: string; passed: boolean }>;
      };
      expect(jsonReport.results.length).toBe(result.results.length);
      const mdReport = await readFile(path.join(outDir, 'reports', 'api-crud-test.md'), 'utf8');
      expect(mdReport).toContain('Fixture API CRUD');
    },
    60_000
  );

  it(
    'read-only mode skips mutations entirely',
    async () => {
      const hitsBefore = server.hits.length;
      const result = await runApiCrud(buildContext(false), { allowMutation: false });

      expect(result.failed).toBe(0);
      expect(result.results.some((r) => r.test.startsWith('POST '))).toBe(false);
      expect(result.results.some((r) => r.test.startsWith('DELETE '))).toBe(false);

      // Only login + list (and no create/update/delete) arrived at the server.
      const newMethods = server.methods.slice(hitsBefore);
      expect(newMethods).toContain('POST /api/v1/login');
      expect(newMethods).toContain('GET /api/v1/admin/categories');
      expect(newMethods.some((m) => m.startsWith('PUT ') || m.startsWith('DELETE '))).toBe(false);
    },
    60_000
  );

  it('fixture enforces bearer auth on protected GETs (contract check)', async () => {
    const http = new NodeHttpDriver({ retries: 0 });
    const anon = await http.request('GET', `${server.url}/api/v1/admin/categories`);
    expect(anon.status).toBe(401);

    const authed = await http.request('GET', `${server.url}/api/v1/admin/categories`, {
      headers: { Authorization: 'Bearer test-token' },
    });
    expect(authed.status).toBe(200);
    expect(JSON.parse(authed.text)).toEqual({ data: [{ id: 'c1' }] });
  });
});
