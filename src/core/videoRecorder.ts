/**
 * Video recorder — src/core/videoRecorder.ts
 *
 * Port of videos.mjs: one .webm walkthrough per configured group. Same
 * group walk as runScreenshots (health wait, pre-login routes, login with
 * auto-register fallback, remaining routes, per-group video finalize,
 * identical browser launch/close semantics) with two differences: every
 * group records unless `group.video === false`, and the capture phase is a
 * plain visit (no screenshots, no image writes, no gallery build).
 *
 * The auth/discovery helpers below are a deliberate parallel port of the
 * private ones in screenshotRunner.ts — each runner file stays
 * self-contained and exports only its public entrypoint.
 */

import type { AuthConfig, NormalizedGroup, RouteConfig } from './configSchema';
import type { RunnerContext, TabDriver } from './drivers';
import { AbortError, abortableSleep, throwIfAborted } from './drivers';
import { FILL_SCRIPT, HARVEST_LINKS_SCRIPT } from './pageScripts';
import {
  CONFIRM_SELECTORS,
  EMAIL_SELECTORS,
  NAME_SELECTORS,
  PASSWORD_SELECTORS,
  SUBMIT_SELECTORS,
  visitRoute,
  waitForServer,
} from './screenshotRunner';
import type { RouteResult, ScreenshotRunResult } from './screenshotRunner';
import { joinRel } from './util';

// ---------------------------------------------------------------------------
// Auth helpers (parallel port of screenshotRunner's private helpers)
// ---------------------------------------------------------------------------

/** Best-effort error message extraction. */
function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Fill the first visible field; log (don't throw) when none matched. */
async function fillField(
  ctx: RunnerContext,
  tab: TabDriver,
  selectors: readonly string[],
  value: string,
  what: string
): Promise<void> {
  if (!(await tab.fillFirst([...selectors], value))) {
    ctx.log.warn(`${what}: no visible field matched — continuing`);
  }
}

/** Click the first visible submit control; fall back to pressing Enter. */
async function submitForm(ctx: RunnerContext, tab: TabDriver): Promise<void> {
  let clicked = false;
  try {
    clicked = await tab.clickFirst([...SUBMIT_SELECTORS]);
  } catch (err) {
    if (err instanceof AbortError) throw err;
    clicked = false;
  }
  if (!clicked) await tab.pressEnter();
}

interface Credentials {
  email: string;
  password: string;
  name: string;
}

/** Resolve credentials from the secret env NAMES in the auth block (never literals). */
function credentialsFor(ctx: RunnerContext, auth: AuthConfig): Credentials | null {
  const email = ctx.secrets(auth.emailEnv) ?? '';
  const password = ctx.secrets(auth.passwordEnv) ?? '';
  if (!email || !password) return null;
  return {
    email,
    password,
    name: ctx.secrets(auth.nameEnv ?? 'PW_USER_NAME') || auth.testUserName || 'Test User',
  };
}

/** Attempt a login; success is judged by the resulting URL. */
async function doLogin(ctx: RunnerContext, tab: TabDriver, auth: AuthConfig, creds: Credentials): Promise<boolean> {
  const cfg = ctx.config;
  throwIfAborted(ctx.signal);
  await tab.goto(`${cfg.baseUrl}${auth.loginPath}`, { waitUntil: cfg.waitUntil, timeoutMs: cfg.navTimeoutMs });
  await tab.waitForNetworkIdle(8000);
  await fillField(ctx, tab, EMAIL_SELECTORS, creds.email, 'login email');
  await fillField(ctx, tab, PASSWORD_SELECTORS, creds.password, 'login password');
  await submitForm(ctx, tab);
  if (auth.successUrlContains) {
    try {
      await tab.waitForUrlContains(auth.successUrlContains, 12000);
    } catch (err) {
      if (err instanceof AbortError) throw err;
    }
  } else {
    await abortableSleep(800, ctx.signal);
  }
  await abortableSleep(Math.min(cfg.pageDelayMs, 1000), ctx.signal);
  if (auth.successUrlContains) return tab.url().includes(auth.successUrlContains);
  return !tab.url().includes(auth.loginPath);
}

/** Best-effort auto-register (optional name, email/password, confirm field, submit). */
async function doRegister(ctx: RunnerContext, tab: TabDriver, auth: AuthConfig, creds: Credentials): Promise<boolean> {
  const cfg = ctx.config;
  const registerPath = auth.registerPath || '/register';
  throwIfAborted(ctx.signal);
  await tab.goto(`${cfg.baseUrl}${registerPath}`, { waitUntil: cfg.waitUntil, timeoutMs: cfg.navTimeoutMs });
  await tab.waitForNetworkIdle(8000);
  if (auth.registerFields?.name !== false) {
    // Name field is optional on many forms — DOM fallback fill, ignore failure.
    try {
      await tab.evaluate<boolean, { selectors: readonly string[]; value: string }>(FILL_SCRIPT, {
        selectors: NAME_SELECTORS,
        value: creds.name,
      });
    } catch (err) {
      if (err instanceof AbortError) throw err;
    }
  }
  await fillField(ctx, tab, EMAIL_SELECTORS, creds.email, 'register email');
  await fillField(ctx, tab, PASSWORD_SELECTORS, creds.password, 'register password');
  // Confirmation field is common but not universal — best effort only.
  try {
    await tab.evaluate<boolean, { selectors: readonly string[]; value: string }>(FILL_SCRIPT, {
      selectors: CONFIRM_SELECTORS,
      value: creds.password,
    });
  } catch (err) {
    if (err instanceof AbortError) throw err;
  }
  await submitForm(ctx, tab);
  if (auth.successUrlContains) {
    try {
      await tab.waitForUrlContains(auth.successUrlContains, 12000);
    } catch (err) {
      if (err instanceof AbortError) throw err;
    }
  } else {
    await abortableSleep(1000, ctx.signal);
  }
  await abortableSleep(Math.min(cfg.pageDelayMs, 1000), ctx.signal);
  if (auth.successUrlContains) return tab.url().includes(auth.successUrlContains);
  return !tab.url().includes(registerPath);
}

/**
 * Log the group in (auto-register fallback), or record a missing-credentials
 * failure entry and continue anonymously.
 */
async function authenticate(
  ctx: RunnerContext,
  tab: TabDriver,
  group: NormalizedGroup,
  groupResults: RouteResult[]
): Promise<void> {
  const auth = group.auth;
  if (!auth) return;
  const creds = credentialsFor(ctx, auth);
  if (!creds) {
    const msg = `Missing credentials: set ${auth.emailEnv} and ${auth.passwordEnv}`;
    ctx.log.warn(`${group.name}: ${msg} — continuing anonymously`);
    groupResults.push({
      group: group.name,
      name: '__login',
      label: 'Login',
      path: auth.loginPath || '',
      ok: false,
      error: msg,
    });
    return;
  }

  ctx.log.info(`Logging in as ${auth.loginPath} (${creds.email})…`);
  let ok = false;
  try {
    ok = await doLogin(ctx, tab, auth, creds);
  } catch (err) {
    if (err instanceof AbortError) throw err;
    ctx.log.warn(`Login attempt errored: ${messageOf(err)}`);
  }
  if (!ok && auth.autoRegister !== false) {
    ctx.log.warn('Login failed — attempting auto-register…');
    try {
      await doRegister(ctx, tab, auth, creds);
      try {
        ok = await doLogin(ctx, tab, auth, creds);
      } catch (err) {
        if (err instanceof AbortError) throw err;
        ok = false;
      }
      if (ok) ctx.log.info('Registered + logged in ✔');
      else ctx.log.warn('Registration uncertain');
    } catch (err) {
      if (err instanceof AbortError) throw err;
      ctx.log.warn(`Registration failed: ${messageOf(err)}`);
    }
  }
  if (!ok) ctx.log.warn('Login may have failed — protected pages may redirect');
}

// ---------------------------------------------------------------------------
// Route discovery (parallel port of expandRoutes)
// ---------------------------------------------------------------------------

/**
 * Expand `discoverFrom` routes into concrete ones by harvesting matching
 * links (absolute hrefs) from the listing page.
 */
async function expandRoutes(
  ctx: RunnerContext,
  tab: TabDriver,
  routes: RouteConfig[],
  groupName: string
): Promise<{ expanded: RouteConfig[]; failures: RouteResult[] }> {
  const cfg = ctx.config;
  const expanded: RouteConfig[] = [];
  const failures: RouteResult[] = [];
  for (const route of routes) {
    if (!route.discoverFrom) {
      expanded.push(route);
      continue;
    }
    throwIfAborted(ctx.signal);
    const label = route.label || route.name;
    try {
      await tab.goto(`${cfg.baseUrl}${route.discoverFrom}`, { waitUntil: cfg.waitUntil, timeoutMs: cfg.navTimeoutMs });
      await tab.waitForNetworkIdle(8000);
      const links = await tab.evaluate<string[], { linkSelector: string; limit: number }>(HARVEST_LINKS_SCRIPT, {
        linkSelector: route.linkSelector ?? 'a[href]',
        limit: route.limit ?? 1,
      });
      let made = 0;
      for (const href of Array.isArray(links) ? links : []) {
        if (made >= (route.limit ?? 1)) break;
        try {
          const u = new URL(href, cfg.baseUrl);
          expanded.push({
            path: u.pathname + u.search,
            name: `${route.name}-${made + 1}`,
            label: `${label} ${made + 1}`,
          });
          made++;
        } catch {
          /* skip unparseable href */
        }
      }
      if (!made) {
        failures.push({
          group: groupName,
          name: route.name,
          label,
          path: route.path || route.discoverFrom,
          ok: false,
          error: `No links matched "${route.linkSelector}" on ${route.discoverFrom}`,
        });
      }
    } catch (err) {
      if (err instanceof AbortError) throw err;
      failures.push({ group: groupName, name: route.name, label, path: route.discoverFrom, ok: false, error: messageOf(err) });
    }
  }
  return { expanded, failures };
}

/** Expand then visit a batch of routes, appending results (no screenshots). */
async function runVisits(
  ctx: RunnerContext,
  tab: TabDriver,
  routes: RouteConfig[],
  groupName: string,
  groupResults: RouteResult[]
): Promise<void> {
  if (!routes.length) return;
  const { expanded, failures } = await expandRoutes(ctx, tab, routes, groupName);
  for (const f of failures) groupResults.push(f);
  for (const route of expanded) {
    throwIfAborted(ctx.signal);
    try {
      groupResults.push(await visitRoute(ctx, tab, { ...route, group: groupName }));
    } catch (err) {
      if (err instanceof AbortError) throw err;
      groupResults.push({
        group: groupName,
        name: route.name,
        label: route.label || route.name,
        path: route.path || '',
        ok: false,
        error: messageOf(err),
      });
    }
  }
}

// ---------------------------------------------------------------------------
// Entrypoint
// ---------------------------------------------------------------------------

/**
 * Record one session video per configured group: visit every route
 * (pre-login routes first, then log in, then the rest), scroll through
 * each page, and finalize `<outputDir>/videos/<group>-session.webm` (or
 * the group's configured videoFileName) after the session closes. No
 * screenshots are written and no gallery is built. AbortError always
 * propagates after the browser is closed in a finally.
 */
export async function runVideos(ctx: RunnerContext): Promise<ScreenshotRunResult> {
  const cfg = ctx.config;
  const resultsByGroup: Record<string, RouteResult[]> = {};
  const videos: string[] = [];

  ctx.log.info(`=== ${cfg.projectName} — Video Recorder ===`);
  await waitForServer(ctx);
  throwIfAborted(ctx.signal);

  await ctx.drivers.browser.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
  });

  try {
    for (const group of cfg.groups) {
      throwIfAborted(ctx.signal);
      ctx.log.info(`—— Group "${group.name}" ——`);
      const groupResults: RouteResult[] = [];
      resultsByGroup[group.name] = groupResults;

      // Video mode records every group unless explicitly disabled.
      const recording = group.video !== false;
      if (recording) await ctx.drivers.storage.ensureDir(joinRel(cfg.outputDir, 'videos'));

      const session = await ctx.drivers.browser.newSession({
        viewport: cfg.viewport,
        deviceScaleFactor: cfg.deviceScaleFactor,
        recordVideo: recording ? { dir: joinRel(cfg.outputDir, 'videos'), size: cfg.video.size } : undefined,
      });
      let tab: TabDriver | null = null;
      try {
        tab = await session.newTab();
        const page: TabDriver = tab;
        page.setDefaultTimeout(cfg.navTimeoutMs);

        // Phase A — pre-login visits.
        await runVisits(
          ctx,
          page,
          group.routes.filter((r) => r.captureBeforeLogin),
          group.name,
          groupResults
        );

        // Phase B — authenticate this group if configured.
        await authenticate(ctx, page, group, groupResults);

        // Phase C — remaining routes in the (possibly authenticated) session.
        await runVisits(
          ctx,
          page,
          group.routes.filter((r) => !r.captureBeforeLogin),
          group.name,
          groupResults
        );
      } catch (err) {
        if (err instanceof AbortError) throw err;
        groupResults.push({
          group: group.name,
          name: '__group',
          label: group.name,
          path: '',
          ok: false,
          error: messageOf(err),
        });
      } finally {
        if (tab) await tab.close().catch(() => {});
        await session.close().catch(() => {});
      }

      // Finalize this group's session video (flushed only after close).
      if (recording) {
        await abortableSleep(300, ctx.signal);
        const videoDir = joinRel(cfg.outputDir, 'videos');
        const target = joinRel(videoDir, cfg.videoFileNames[group.name] ?? `${group.name}-session.webm`);
        try {
          const v = await ctx.drivers.video.finalize(videoDir, target);
          if (v) videos.push(target);
        } catch (err) {
          if (err instanceof AbortError) throw err;
          ctx.log.warn(`Could not rename video for group "${group.name}": ${messageOf(err)}`);
        }
      }
    }
  } finally {
    await ctx.drivers.browser.close().catch(() => {});
  }

  const all = Object.values(resultsByGroup).flat();
  const okCount = all.filter((r) => r.ok).length;
  const failCount = all.length - okCount;
  ctx.log.info(`Total: ${okCount} visited, ${failCount} failed`);
  if (videos.length) ctx.log.info(`${videos.length} session video(s) saved`);
  return { resultsByGroup, videos, okCount, failCount };
}
