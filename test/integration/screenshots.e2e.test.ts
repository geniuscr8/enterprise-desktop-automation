/**
 * Screenshots e2e — test/integration/screenshots.e2e.test.ts
 *
 * FULL stack, no mocks: real Chromium (when available) driven by the real
 * PwBrowserManager/PwTabDriver/PwCaptureDriver adapters, real FsStorageDriver
 * on a temp dir, real NodeHttpDriver, real secrets store — all pointed at the
 * local fixture server. Exercises the exact runScreenshots path users get:
 * health wait, public group, form login (+cookie), admin page, route
 * discovery from /listing and the gallery build.
 *
 * When no Chromium executable can be found the whole browser-dependent suite
 * self-skips (CI runners without browsers stay green).
 */

import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { normalizeConfig } from '../../src/core/configSchema';
import type {
  BrowserManager,
  CaptureDriver,
  CaptureOptions,
  RunnerContext,
} from '../../src/core/drivers';
import { runScreenshots } from '../../src/core/screenshotRunner';
import { PwBrowserManager } from '../../src/adapters/playwright/pwBrowserManager';
import type { PwCaptureDriver } from '../../src/adapters/playwright/pwCaptureDriver';
import { FsStorageDriver } from '../../src/adapters/playwright/pwDownloadDriver';
import { PwVideoDriver } from '../../src/adapters/playwright/pwVideoDriver';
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

// ---------------------------------------------------------------------------
// Browser availability guard
// ---------------------------------------------------------------------------

const exe = await findChromiumExecutable();
const d = exe ? describe : describe.skip;

// ---------------------------------------------------------------------------
// Session → RunnerContext capture wiring
// ---------------------------------------------------------------------------

/**
 * PwBrowserManager hands every session its own PwCaptureDriver (via
 * `session.capture`). The runner only sees `ctx.drivers.capture`, so this
 * proxy forwards to the currently active session's driver — exactly what the
 * orchestrator/desktop layer does when it builds a RunnerContext.
 */
class SessionCaptureProxy implements CaptureDriver {
  current: PwCaptureDriver | null = null;

  async capture(opts: CaptureOptions): Promise<Uint8Array> {
    if (!this.current) throw new Error('No active session capture driver (session not opened yet)');
    return this.current.capture(opts);
  }

  async blur(selectors: string[]): Promise<number> {
    if (!this.current) throw new Error('No active session capture driver (session not opened yet)');
    return this.current.blur(selectors);
  }
}

// ---------------------------------------------------------------------------
// Always-on guard test
// ---------------------------------------------------------------------------

describe('browser availability guard', () => {
  it('resolves an existing executable or null (never a dangling path)', async () => {
    const found = await findChromiumExecutable();
    if (found === null) {
      expect(found).toBeNull();
    } else {
      expect(existsSync(found)).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// Real-browser screenshots e2e (skipped when no Chromium is available)
// ---------------------------------------------------------------------------

d('runScreenshots e2e (real Chromium + fixture server)', () => {
  let server: FixtureServer | undefined;
  let outDir: string | undefined;
  const { log, lines } = makeLogSink('[shots-e2e]');

  beforeAll(async () => {
    server = await startFixtureServer();
    outDir = await mkdtemp(path.join(os.tmpdir(), 'automation-shots-'));
  }, 60_000);

  afterAll(async () => {
    await server?.close();
    if (outDir) await rm(outDir, { recursive: true, force: true });
  });

  it(
    'captures public + authenticated groups with login, discovery and gallery',
    async () => {
      const storage = new FsStorageDriver({ rootDir: outDir! });
      const secretsStore = new InMemorySecretsStore();
      secretsStore.setSecret('default', 'ADMIN_EMAIL', FIXTURE_EMAIL);
      secretsStore.setSecret('default', 'ADMIN_PASSWORD', FIXTURE_PASSWORD);

      // Real browser manager; the runner launches it itself (headless).
      const manager = new PwBrowserManager((msg) => lines.push(`[pw] ${msg}`));
      const proxy = new SessionCaptureProxy();
      const browser: BrowserManager = {
        launch: (opts) => manager.launch({ ...opts, executablePath: exe ?? undefined }),
        newSession: async (opts) => {
          const session = await manager.newSession(opts);
          proxy.current = session.capture;
          return session;
        },
        close: () => manager.close(),
      };

      const config = normalizeConfig({
        tenantId: 'default',
        projectName: 'Integration Screenshots',
        baseUrl: server!.url,
        outputDir: 'shots',
        pageDelayMs: 120,
        scrollPauseMs: 60,
        navTimeoutMs: 15000,
        waitUntil: 'load',
        health: { retries: 3, retryMs: 200, timeoutMs: 2000 },
        groups: {
          public: {
            routes: [{ path: '/', name: '01-home' }],
          },
          admin: {
            auth: {
              loginPath: '/login',
              emailEnv: 'ADMIN_EMAIL',
              passwordEnv: 'ADMIN_PASSWORD',
              successUrlContains: '/account',
            },
            routes: [
              { path: '/admin', name: '10-admin' },
              { discoverFrom: '/listing', linkSelector: 'a.item', limit: 2, name: '20-item' },
            ],
          },
        },
      });

      const ctx: RunnerContext = {
        config,
        secrets: createSecretResolver(secretsStore, 'default'),
        log,
        signal: new AbortController().signal,
        drivers: {
          browser,
          capture: proxy,
          storage,
          http: new NodeHttpDriver({ retries: 1, baseMs: 100 }),
          video: new PwVideoDriver(),
        },
      };

      const result = await runScreenshots(ctx);

      // Nothing failed end-to-end.
      expect(result.failCount).toBe(0);
      expect(result.okCount).toBeGreaterThanOrEqual(4);

      // The admin group produced exactly: 10-admin + 2 discovered items.
      const admin = result.resultsByGroup.admin ?? [];
      expect(admin).toHaveLength(3);
      expect(admin.map((r) => r.name)).toEqual(['10-admin', '20-item-1', '20-item-2']);
      expect(admin.every((r) => r.ok)).toBe(true);

      // The screenshot exists on disk and is a real (non-trivial) JPEG.
      const shotPath = path.join(outDir!, 'admin', '10-admin.jpg');
      const shotStat = await stat(shotPath);
      expect(shotStat.size).toBeGreaterThan(1000);

      // gallery.html was written through the storage driver and lists groups.
      expect(await storage.exists('gallery.html')).toBe(true);
      const gallery = await readFile(path.join(outDir!, 'gallery.html'), 'utf8');
      expect(gallery).toContain('admin');
      expect(gallery).toContain('01-home');

      // The fixture actually served login, listing and discovered items.
      expect(server!.hits).toContain('/login');
      expect(server!.hits).toContain('/listing');
      expect(server!.hits).toContain('/items/1');

      // Public group captured the home page.
      const pub = result.resultsByGroup.public ?? [];
      expect(pub).toHaveLength(1);
      expect(pub[0]?.ok).toBe(true);
      expect(await storage.exists('public/01-home.jpg')).toBe(true);
    },
    120_000
  );
});
