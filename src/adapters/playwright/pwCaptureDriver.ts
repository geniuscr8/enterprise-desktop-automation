/**
 * Playwright capture adapter — src/adapters/playwright/pwCaptureDriver.ts
 *
 * Implements the pure `CaptureDriver` port (src/core/drivers.ts) on top of a
 * Playwright `Page`. Because pages are created per session, the driver holds
 * a *mutable* page binding:
 *
 * - `bind(page)` / `unbind()` are called by `PwBrowserManager` every time a
 *   tab is opened/closed inside the session that owns this driver instance.
 * - The runner receives the driver through `ctx.drivers.capture`; the session
 *   object returned by `PwBrowserManager.newSession()` additionally exposes
 *   it as `session.capture` (a non-contract convenience field) so the
 *   orchestrator/desktop layer can wire it into `RunnerContext`.
 *
 * Blur must be applied BEFORE capture — the runner calls `blur()` then
 * `capture()` (PII redaction is baked into the screenshot bytes).
 */

import type { CaptureDriver, CaptureOptions } from '../../core/drivers';
import { BLUR_SELECTORS_SCRIPT } from '../../core/pageScripts';
import type { Page } from 'playwright-core';

export class PwCaptureDriver implements CaptureDriver {
  private current: Page | null = null;

  /** Bind the "current" page (called by PwBrowserManager on newTab). */
  bind(page: Page): void {
    this.current = page;
  }

  /** Drop the current binding (called on tab close / session close). */
  unbind(): void {
    this.current = null;
  }

  /** Page currently bound, if any (used by the manager to guard unbind). */
  get boundPage(): Page | null {
    return this.current;
  }

  /** Whether `page` is the currently bound page. */
  isBound(page: Page): boolean {
    return this.current === page;
  }

  /** Capture the bound page as image bytes. */
  async capture(opts: CaptureOptions): Promise<Uint8Array> {
    const page = this.current;
    if (!page) throw new Error('PwCaptureDriver.capture: no page bound to this driver');
    const buffer = await page.screenshot({
      fullPage: opts.fullPage,
      type: opts.type,
      // Playwright only accepts `quality` for jpeg screenshots.
      quality: opts.type === 'jpeg' ? opts.quality : undefined,
    });
    return new Uint8Array(buffer);
  }

  /**
   * Apply the PII-redaction blur (core/pageScripts BLUR_SELECTORS_SCRIPT) to
   * every element matching the selectors. Returns the blurred element count.
   */
  async blur(selectors: string[]): Promise<number> {
    const page = this.current;
    if (!page) throw new Error('PwCaptureDriver.blur: no page bound to this driver');
    // BLUR_SELECTORS_SCRIPT is a function SOURCE string. Playwright ignores
    // the argument when evaluate() receives a string, so invoke it explicitly.
    const count = await page.evaluate(`(${BLUR_SELECTORS_SCRIPT})(${JSON.stringify(selectors)})`);
    return typeof count === 'number' ? count : 0;
  }
}

/** Factory: create a PwCaptureDriver (unbound until a tab opens). */
export function createPwCaptureDriver(): PwCaptureDriver {
  return new PwCaptureDriver();
}
