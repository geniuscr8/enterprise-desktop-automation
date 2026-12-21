/**
 * Playwright browser adapter — src/adapters/playwright/pwBrowserManager.ts
 *
 * Implements the pure `BrowserManager` port (src/core/drivers.ts).
 *
 * Playwright vs playwright-core is resolved dynamically at launch time
 * (`loadPlaywright`): `playwright` (with bundled browsers) is preferred and
 * `playwright-core` is the fallback. On Android the `process.platform` value
 * is spoofed to `linux` for the duration of the import because Playwright's
 * launcher does not recognize `android`.
 *
 * SESSION/CAPTURE WIRING (documented contract for the orchestrator):
 * `newSession()` returns an object that is a `BrowserSession` AND carries one
 * extra non-contract field `capture: PwCaptureDriver`. The manager creates
 * one `PwCaptureDriver` per session, binds every page opened through
 * `session.newTab()` and unbinds it when the page/session closes. The
 * orchestrator/desktop layer reads `session.capture` and injects it into
 * `RunnerContext.drivers.capture`.
 */

import { promises as fs, createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import type { Browser, BrowserContext } from 'playwright-core';
import type { BrowserManager, BrowserSession, ContextOptions, LaunchOptions } from '../../core/drivers';
import { PwTabDriver } from './pwTabDriver';
import { PwCaptureDriver } from './pwCaptureDriver';

/** The subset of the Playwright API used by the adapters. */
export type PlaywrightModule = typeof import('playwright-core');

/** Injectable log function (defaults to console). */
export type PwLogFn = (message: string, ...meta: unknown[]) => void;

const defaultLog: PwLogFn = (message: string, ...meta: unknown[]) => {
  // Adapter diagnostics are informational; the desktop logger captures them.
  // eslint-disable-next-line no-console
  console.log(message, ...meta);
};

/** Module resolution order: full `playwright` first, then `playwright-core`. */
const PLAYWRIGHT_CANDIDATES: string[] = ['playwright', 'playwright-core'];

/**
 * Dynamically load the Playwright module. Non-literal specifiers keep the
 * optional `playwright` dependency truly optional at typecheck time.
 */
export async function loadPlaywright(): Promise<PlaywrightModule> {
  const isAndroid = process.platform === 'android';
  if (isAndroid) {
    try {
      // Read-only on some platforms; wrapped for safety.
      Object.defineProperty(process, 'platform', { value: 'linux' });
    } catch {
      // keep original platform — playwright-core may still load
    }
  }
  try {
    let lastErr: unknown = null;
    for (const specifier of PLAYWRIGHT_CANDIDATES) {
      try {
        return (await import(specifier)) as unknown as PlaywrightModule;
      } catch (err) {
        lastErr = err;
      }
    }
    const detail = lastErr instanceof Error ? lastErr.message : String(lastErr);
    throw new Error(
      `Playwright is not installed or could not be loaded (tried: ${PLAYWRIGHT_CANDIDATES.join(', ')}). ` +
        `Run: npm i playwright — original error: ${detail}`
    );
  } finally {
    if (isAndroid) {
      try {
        Object.defineProperty(process, 'platform', { value: 'android' });
      } catch {
        // best-effort restore
      }
    }
  }
}

/**
 * When `PW_EXPECTED_BROWSER_SHA256` is set, verify the browser binary's
 * sha256 against it; a mismatch is a hard error (supply-chain guard).
 */
async function verifyChecksum(exePath: string): Promise<void> {
  const expected = process.env.PW_EXPECTED_BROWSER_SHA256?.trim();
  if (!expected) return;
  const hash = createHash('sha256');
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(exePath);
    stream.on('data', (chunk: string | Buffer) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve());
  });
  const actual = hash.digest('hex');
  if (actual.toLowerCase() !== expected.toLowerCase()) {
    throw new Error(
      `Browser binary checksum mismatch for ${exePath}: expected ${expected}, got ${actual}`
    );
  }
}

/** Args every launched browser needs in constrained environments. */
const BASE_LAUNCH_ARGS = ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'];

export class PwBrowserManager implements BrowserManager {
  private readonly log: PwLogFn;
  private pw: PlaywrightModule | null = null;
  private browser: Browser | null = null;
  /** Headless mode of the live browser; null when none is launched. */
  private launchedHeadless: boolean | null = null;

  constructor(log: PwLogFn = defaultLog) {
    this.log = log;
  }

  /** Launch (or reuse) the browser process. Idempotent for the same mode. */
  async launch(opts: LaunchOptions): Promise<void> {
    if (this.browser) {
      if (this.launchedHeadless === opts.headless) return;
      // Mode changed (e.g. pre-warmed headless, now a headed run): relaunch.
      await this.close();
    }
    this.pw = await loadPlaywright();

    // Executable precedence: explicit option > PW_EXECUTABLE_PATH > CHROME_PATH.
    const exe = opts.executablePath ?? process.env.PW_EXECUTABLE_PATH ?? process.env.CHROME_PATH;

    // Channel only applies when we have no explicit executable.
    const useChannel =
      !exe && (opts.channel === 'chrome' || opts.channel === 'msedge') ? opts.channel : undefined;

    if (exe) {
      try {
        await fs.access(exe);
      } catch {
        throw new Error(`Browser executable not found at: ${exe}`);
      }
      await verifyChecksum(exe);
    }

    const args = [...BASE_LAUNCH_ARGS, ...(opts.args ?? [])];
    try {
      this.browser = await this.pw.chromium.launch({
        headless: opts.headless,
        executablePath: exe,
        channel: useChannel,
        args,
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(`Failed to launch Chromium browser: ${detail}`);
    }
    this.launchedHeadless = opts.headless;
    const how = exe ? `executable ${exe}` : useChannel ? `channel ${useChannel}` : 'bundled chromium';
    this.log(`[pw] browser launched (headless=${opts.headless}, ${how})`);
  }

  /**
   * Create an isolated session (fresh BrowserContext). The returned object
   * satisfies `BrowserSession` and additionally exposes `capture`, a
   * per-session `PwCaptureDriver` whose page binding is managed here.
   */
  async newSession(opts: ContextOptions = {}): Promise<BrowserSession & { capture: PwCaptureDriver }> {
    const pw = this.pw;
    const browser = this.browser;
    if (!pw || !browser) throw new Error('Browser not launched — call launch() first');

    if (opts.recordVideo) {
      await fs.mkdir(opts.recordVideo.dir, { recursive: true });
    }

    const context: BrowserContext = await browser.newContext({
      viewport: opts.viewport,
      deviceScaleFactor: opts.deviceScaleFactor,
      recordVideo: opts.recordVideo
        ? { dir: opts.recordVideo.dir, size: opts.recordVideo.size }
        : undefined,
      extraHTTPHeaders: opts.extraHttpHeaders,
    });

    const capture = new PwCaptureDriver();
    let closed = false;

    const session: BrowserSession & { capture: PwCaptureDriver } = {
      newTab: async () => {
        const page = await context.newPage();
        capture.bind(page);
        page.once('close', () => {
          if (capture.isBound(page)) capture.unbind();
        });
        return new PwTabDriver(page);
      },
      close: async () => {
        if (closed) return;
        closed = true;
        capture.unbind();
        try {
          await context.close();
        } catch (err) {
          this.log('[pw] context close failed:', err instanceof Error ? err.message : String(err));
        }
      },
      capture,
    };
    return session;
  }

  /** Close the browser process. Idempotent. */
  async close(): Promise<void> {
    const browser = this.browser;
    this.browser = null;
    this.launchedHeadless = null;
    if (browser) {
      try {
        await browser.close();
      } catch (err) {
        this.log('[pw] browser close failed:', err instanceof Error ? err.message : String(err));
      }
    }
  }
}

/** Factory: create a PwBrowserManager with an optional injected log fn. */
export function createPwBrowserManager(log?: PwLogFn): PwBrowserManager {
  return new PwBrowserManager(log);
}
