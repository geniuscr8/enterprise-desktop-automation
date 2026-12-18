/**
 * Adapter integration tests — test/integration/adapters.test.ts
 *
 * Real adapters against the local fixture server and the real filesystem:
 * - NodeHttpDriver: 5xx retry behavior and the per-host circuit breaker
 *   (CLOSED → OPEN → HALF-OPEN probe → CLOSED).
 * - PwVideoDriver.finalize: newest .webm moved to the target path.
 * - FsStorageDriver: write/read roundtrip and maxFiles retention pruning.
 * - PwCaptureDriver.blur: real blur pass on a live fixture page (skipped
 *   when no Chromium executable is available).
 */

import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NodeHttpDriver } from '../../src/adapters/playwright/nodeHttpDriver';
import { FsStorageDriver, enforceRetention } from '../../src/adapters/playwright/pwDownloadDriver';
import { PwVideoDriver } from '../../src/adapters/playwright/pwVideoDriver';
import { PwBrowserManager } from '../../src/adapters/playwright/pwBrowserManager';
import {
  findChromiumExecutable,
  startFixtureServer,
  type FixtureServer,
} from './fixtureServer';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const exe = await findChromiumExecutable();
const d = exe ? describe : describe.skip;

describe('NodeHttpDriver (retries + circuit breaker)', () => {
  it('retries 5xx responses until the fixture recovers', async () => {
    const server = await startFixtureServer();
    try {
      const http = new NodeHttpDriver({ retries: 2, baseMs: 25, breaker: { threshold: 10 } });
      const res = await http.request('GET', `${server.url}/flaky`);
      expect(res.status).toBe(200);
      expect(JSON.parse(res.text)).toEqual({ ok: true });
      // Two 500s + the final 200 = three hits.
      expect(server.flakyHits()).toBe(3);
    } finally {
      await server.close();
    }
  });

  it('opens the circuit after repeated failures, then half-open recovers', async () => {
    const server = await startFixtureServer();
    try {
      const http = new NodeHttpDriver({
        retries: 0,
        baseMs: 10,
        breaker: { threshold: 2, cooldownMs: 300 },
      });

      // Two consecutive 5xx requests trip the breaker (threshold: 2).
      const first = await http.request('GET', `${server.url}/flaky`);
      expect(first.status).toBe(500);
      const second = await http.request('GET', `${server.url}/flaky`);
      expect(second.status).toBe(500);

      // Next call is rejected locally without touching the network.
      await expect(http.request('GET', `${server.url}/`)).rejects.toThrow(/Circuit open/);
      expect(server.flakyHits()).toBe(2);

      // After the cooldown the breaker half-opens: the probe succeeds.
      await sleep(450);
      const probe = await http.request('GET', `${server.url}/flaky`);
      expect(probe.status).toBe(200);

      // Back to CLOSED — normal requests flow again.
      const healthy = await http.request('GET', `${server.url}/`);
      expect(healthy.status).toBe(200);
    } finally {
      await server.close();
    }
  });
});

describe('PwVideoDriver.finalize (real filesystem)', () => {
  let root: string;

  beforeAll(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'automation-video-'));
  }, 30_000);

  afterAll(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('moves the newest .webm to the target path and returns it', async () => {
    const videoDir = path.join(root, 'videos');
    await mkdir(videoDir, { recursive: true });
    await writeFile(path.join(videoDir, 'old.webm'), 'older-recording');
    await writeFile(path.join(videoDir, 'new.webm'), 'newer-recording');
    await writeFile(path.join(videoDir, 'notes.txt'), 'not a video');

    // Make the age ordering explicit (creation order alone is too coarse).
    const past = new Date(Date.now() - 60_000);
    await utimes(path.join(videoDir, 'old.webm'), past, past);

    const video = new PwVideoDriver();
    const target = path.join(root, 'final', 'admin-session.webm');
    const moved = await video.finalize(videoDir, target);

    expect(moved).toBe(target);
    expect(await readFile(target, 'utf8')).toBe('newer-recording');

    // The source was moved (not copied), the non-webm file was untouched.
    expect(existsSync(path.join(videoDir, 'new.webm'))).toBe(false);
    expect(existsSync(path.join(videoDir, 'notes.txt'))).toBe(true);

    // A second finalize picks the next-newest remaining recording.
    const second = await video.finalize(videoDir, path.join(root, 'final', 'public-session.webm'));
    expect(second).toBe(path.join(root, 'final', 'public-session.webm'));
    expect(await readFile(second!, 'utf8')).toBe('older-recording');
  });

  it('returns null when the video dir or the dir contents are missing', async () => {
    const video = new PwVideoDriver();
    expect(await video.finalize(path.join(root, 'missing-dir'), path.join(root, 'x.webm'))).toBeNull();

    const emptyDir = path.join(root, 'empty-videos');
    await mkdir(emptyDir, { recursive: true });
    expect(await video.finalize(emptyDir, path.join(root, 'y.webm'))).toBeNull();
  });
});

describe('FsStorageDriver (roundtrip + retention)', () => {
  let root: string;

  beforeAll(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'automation-storage-'));
  }, 30_000);

  afterAll(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('writes, lists, stats and reads logical paths back', async () => {
    const storage = new FsStorageDriver({ rootDir: root });
    await storage.ensureDir('shots');
    await storage.writeFile('shots/alpha.txt', 'alpha');
    await storage.writeFile('shots/beta.txt', 'beta');
    await storage.writeFile('shots/gamma.txt', 'gamma');

    expect(await storage.exists('shots/beta.txt')).toBe(true);
    expect(await storage.exists('shots/missing.txt')).toBe(false);
    expect(await storage.readFile('shots/beta.txt')).toBe('beta');
    expect((await storage.listFiles('shots')).sort()).toEqual(['alpha.txt', 'beta.txt', 'gamma.txt']);
    expect(await storage.mtimeMs('shots/beta.txt')).toBeGreaterThan(0);
    expect(await storage.mtimeMs('shots/missing.txt')).toBe(0);

    // Binary writes round-trip through Uint8Array.
    const bytes = new Uint8Array([0, 1, 2, 250, 251]);
    await storage.writeFile('shots/blob.bin', bytes);
    const roundtripped = await readFile(path.join(root, 'shots', 'blob.bin'));
    expect([...roundtripped]).toEqual([...bytes]);
  });

  it('maxFiles retention deletes the oldest files first', async () => {
    const storage = new FsStorageDriver({ rootDir: root });
    const dir = 'retention';
    for (const name of ['a.txt', 'b.txt', 'c.txt']) {
      await storage.writeFile(`${dir}/${name}`, name);
    }
    // a=oldest, b=middle, c=newest (explicit mtimes beat fs granularity).
    const base = Date.now() - 30_000;
    await utimes(path.join(root, dir, 'a.txt'), new Date(base), new Date(base));
    await utimes(path.join(root, dir, 'b.txt'), new Date(base + 1000), new Date(base + 1000));

    const deleted = await enforceRetention(storage, dir, { maxFiles: 2 });

    expect(deleted).toEqual([`${dir}/a.txt`]);
    expect(await storage.exists(`${dir}/a.txt`)).toBe(false);
    expect(await storage.exists(`${dir}/b.txt`)).toBe(true);
    expect(await storage.exists(`${dir}/c.txt`)).toBe(true);
    expect((await readdir(path.join(root, dir))).sort()).toEqual(['b.txt', 'c.txt']);

    // The driver method honours its constructor policy too.
    const strict = new FsStorageDriver({ rootDir: root, retention: { maxFiles: 1 } });
    const deleted2 = await strict.enforceRetention(dir);
    expect(deleted2).toEqual([`${dir}/b.txt`]);
    expect(await storage.exists(`${dir}/c.txt`)).toBe(true);
  });
});

d('PwCaptureDriver.blur (real Chromium)', () => {
  let server: FixtureServer;

  beforeAll(async () => {
    server = await startFixtureServer();
  }, 30_000);

  afterAll(async () => {
    await server?.close();
  });

  it(
    'blurs matching elements on a live page and reports the count',
    async () => {
      const manager = new PwBrowserManager(() => {});
      try {
        await manager.launch({ headless: true, executablePath: exe ?? undefined });
        const session = await manager.newSession();
        try {
          const capture = session.capture;
          const tab = await session.newTab();
          const nav = await tab.goto(`${server.url}/`, { waitUntil: 'load', timeoutMs: 20000 });
          expect(nav.ok).toBe(true);

          // The home page has one <h1> plus 20 lazy paragraphs.
          const h1Blurred = await capture.blur(['h1']);
          expect(h1Blurred).toBeGreaterThanOrEqual(1);

          const paragraphs = await capture.blur(['p.lazy']);
          expect(paragraphs).toBeGreaterThanOrEqual(20);

          // Non-matching selectors blur nothing (invalid selectors too).
          expect(await capture.blur(['.does-not-exist'])).toBe(0);
        } finally {
          await session.close();
        }
      } finally {
        await manager.close();
      }
    },
    90_000
  );
});
