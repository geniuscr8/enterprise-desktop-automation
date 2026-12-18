/**
 * Playwright tab adapter — src/adapters/playwright/pwTabDriver.ts
 *
 * Implements the pure `TabDriver` port (src/core/drivers.ts) by wrapping a
 * single Playwright `Page`. Navigation failures are reported as `NavResult`
 * entries (never thrown), matching core.mjs semantics where a failed
 * navigation is still a recorded step.
 */

import type { NavOptions, NavResult, TabDriver } from '../../core/drivers';
import { retryWithBackoff } from '../../core/util';
import { FILL_SCRIPT, SUBMIT_SCRIPT } from '../../core/pageScripts';
import type { Page } from 'playwright-core';

/** Playwright's own default timeout, mirrored for getDefaultTimeout(). */
const DEFAULT_TIMEOUT_MS = 30_000;

export class PwTabDriver implements TabDriver {
  private closed = false;
  private defaultTimeoutMs = DEFAULT_TIMEOUT_MS;

  constructor(private readonly page: Page) {}

  /**
   * Navigate with up to 2 attempts on network-level errors. Playwright throws
   * only for network-level failures (4xx/5xx responses resolve normally), so
   * retrying thrown errors never retries HTTP error statuses. Never throws:
   * a failed navigation is returned as `{ status: 0, ok: false, error }`.
   */
  async goto(url: string, opts: NavOptions = {}): Promise<NavResult> {
    try {
      const resp = await retryWithBackoff(
        () =>
          this.page.goto(url, {
            waitUntil: opts.waitUntil,
            timeout: opts.timeoutMs,
          }),
        { retries: 1, baseMs: 400 }
      );
      return {
        status: resp?.status() ?? 0,
        url: this.page.url(),
        ok: resp !== null && resp.ok(),
      };
    } catch (err) {
      return {
        status: 0,
        url,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  url(): string {
    return this.page.url();
  }

  async title(): Promise<string> {
    return this.page.title();
  }

  /** Waits until the page URL contains `fragment`; false on timeout. */
  async waitForUrlContains(fragment: string, timeoutMs: number): Promise<boolean> {
    try {
      await this.page.waitForURL(`**${fragment}**`, { timeout: timeoutMs });
      return true;
    } catch {
      return false;
    }
  }

  /** Best-effort network-idle wait; false on timeout. */
  async waitForNetworkIdle(timeoutMs: number): Promise<boolean> {
    try {
      await this.page.waitForLoadState('networkidle', { timeout: timeoutMs });
      return true;
    } catch {
      return false;
    }
  }

  async wait(ms: number): Promise<void> {
    await this.page.waitForTimeout(ms);
  }

  /**
   * Evaluate a serializable DOM script (see core/pageScripts.ts) with one
   * argument. Playwright accepts function-source strings for page functions.
   */
  async evaluate<R = unknown, A = unknown>(script: string, arg?: A): Promise<R> {
    // `script` is a function SOURCE string from src/core/pageScripts.ts.
    // Playwright ignores the second argument when evaluate() gets a string,
    // so invoke the function explicitly instead of passing it through.
    const expression =
      arg === undefined ? `(${script})()` : `(${script})(${JSON.stringify(arg)})`;
    return (await this.page.evaluate(expression)) as R;
  }

  /**
   * Fill the first visible field matching one of the selectors. Falls back to
   * the DOM-level FILL_SCRIPT when no Playwright locator matches. Returns
   * false only when the fallback also failed.
   */
  async fillFirst(selectors: string[], value: string, timeoutMs = 2000): Promise<boolean> {
    for (const sel of selectors) {
      try {
        const loc = this.page.locator(sel).first();
        await loc.waitFor({ state: 'visible', timeout: timeoutMs });
        await loc.fill(value, { timeout: timeoutMs });
        return true;
      } catch {
        // try the next selector
      }
    }
    try {
      const fn = FILL_SCRIPT as unknown as (arg: { selectors: string[]; value: string }) => boolean;
      return await this.page.evaluate(fn, { selectors, value });
    } catch {
      return false;
    }
  }

  /**
   * Click the first visible element matching one of the selectors. Falls back
   * to the DOM-level SUBMIT_SCRIPT. Returns false when nothing matched.
   */
  async clickFirst(selectors: string[], timeoutMs = 2000): Promise<boolean> {
    for (const sel of selectors) {
      try {
        const loc = this.page.locator(sel).first();
        await loc.waitFor({ state: 'visible', timeout: timeoutMs });
        await loc.click({ timeout: 5000 });
        return true;
      } catch {
        // try the next selector
      }
    }
    try {
      const fn = SUBMIT_SCRIPT as unknown as (arg: { selectors: string[] }) => boolean;
      return await this.page.evaluate(fn, { selectors });
    } catch {
      return false;
    }
  }

  async pressEnter(): Promise<void> {
    await this.page.keyboard.press('Enter');
  }

  setDefaultTimeout(ms: number): void {
    this.defaultTimeoutMs = ms;
    this.page.setDefaultTimeout(ms);
  }

  getDefaultTimeout(): number {
    return this.defaultTimeoutMs;
  }

  /** Idempotent close. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      await this.page.close();
    } catch {
      // page may already be closed — nothing to do
    }
  }
}

/** Factory: wrap a Playwright Page in the TabDriver port. */
export function createPwTabDriver(page: Page): PwTabDriver {
  return new PwTabDriver(page);
}
