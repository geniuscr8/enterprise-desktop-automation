/**
 * Screenshot runner — src/core/screenshotRunner.ts
 *
 * Port of the playwright-automations skill templates (screenshots.mjs and
 * lib/core.mjs: walkGroups / captureRoute / login + auto-register /
 * route discovery / gallery) onto the pure-core driver contracts.
 *
 * Pure orchestration only: every effect (browser, storage, http, video
 * finalize) goes through `ctx.drivers`, credentials only through
 * `ctx.secrets`, and every wait through `abortableSleep` so an aborted
 * `ctx.signal` stops the run instantly. The PII blur pass is deliberately
 * NOT applied here — the policy layer configures it on the capture adapter.
 */

import type { AuthConfig, NormalizedGroup, RouteConfig } from './configSchema';
import type { RunnerContext, TabDriver } from './drivers';
import { AbortError, abortableSleep, throwIfAborted } from './drivers';
import { buildGalleryHtml } from './gallery';
import { FILL_SCRIPT, HARVEST_LINKS_SCRIPT, SCROLL_SCRIPT } from './pageScripts';
import { joinRel } from './util';

// ---------------------------------------------------------------------------
// Selector fallbacks (verbatim port of lib/core.mjs)
// ---------------------------------------------------------------------------

/** Login/register email field fallbacks — first visible match wins. */
export const EMAIL_SELECTORS: readonly string[] = [
  '#email',
  'input[name="email"]',
  'input[type="email"]',
  'input[name="username"]',
];

/** Login/register password field fallbacks. */
export const PASSWORD_SELECTORS: readonly string[] = [
  '#password',
  'input[name="password"]',
  'input[type="password"]',
];

/** Register "name" field fallbacks. */
export const NAME_SELECTORS: readonly string[] = [
  '#name',
  'input[name="name"]',
  'input[autocomplete="name"]',
];

/** Password-confirmation field fallbacks (common framework variants). */
export const CONFIRM_SELECTORS: readonly string[] = [
  '#password_confirmation',
  'input[name="password_confirmation"]',
  'input[name="confirmPassword"]',
  'input[name="passwordConfirm"]',
];

/** Submit control fallbacks (submit buttons/inputs plus common text labels). */
export const SUBMIT_SELECTORS: readonly string[] = [
  'button[type="submit"]',
  'input[type="submit"]',
  'form button:not([type="button"])',
  'button:has-text("Sign in")',
  'button:has-text("Log in")',
  'button:has-text("Login")',
];

// ---------------------------------------------------------------------------
// Result contracts
// ---------------------------------------------------------------------------

/** Shared result entry for screenshot AND video runs. */
export interface RouteResult {
  group: string;
  name: string;
  label: string;
  path: string;
  ok: boolean;
  status?: number;
  file?: string;
  error?: string;
}

/** Aggregated outcome of a screenshots (or videos) run. */
export interface ScreenshotRunResult {
  resultsByGroup: Record<string, RouteResult[]>;
  videos: string[];
  galleryPath?: string;
  okCount: number;
  failCount: number;
}

// ---------------------------------------------------------------------------
// Small helpers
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

// ---------------------------------------------------------------------------
// Auth (port of core.mjs doLogin / doRegister)
// ---------------------------------------------------------------------------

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

/**
 * Best-effort auto-register (optional name via DOM script, email/password,
 * optional confirmation field, submit). Success judged by resulting URL.
 */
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
 * failure entry and continue anonymously. Port of the walkGroups auth phase.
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
// Route discovery + capture (port of core.mjs expandRoutes / captureRoute)
// ---------------------------------------------------------------------------

/**
 * Expand `discoverFrom` routes into concrete ones by harvesting matching
 * links (absolute hrefs) from the listing page. Returns expanded routes
 * plus failure entries for listings with no matches / failed navigations.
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

/** Navigate, settle, scroll, then capture and persist one screenshot. */
async function captureRoute(ctx: RunnerContext, tab: TabDriver, route: RouteConfig, groupName: string): Promise<RouteResult> {
  const cfg = ctx.config;
  const ext = cfg.imageType === 'png' ? 'png' : 'jpg';
  const file = joinRel(groupName, `${route.name}.${ext}`);
  const label = route.label || route.name || route.path || '';
  const path = route.path ?? '/';
  throwIfAborted(ctx.signal);
  try {
    const nav = await tab.goto(`${cfg.baseUrl}${path}`, { waitUntil: cfg.waitUntil, timeoutMs: cfg.navTimeoutMs });
    await tab.waitForNetworkIdle(10000);
    await abortableSleep(cfg.pageDelayMs, ctx.signal);
    await tab.evaluate(SCROLL_SCRIPT, cfg.scrollPauseMs);
    await abortableSleep(300, ctx.signal);
    const bytes = await ctx.drivers.capture.capture(
      cfg.imageType === 'png'
        ? { fullPage: cfg.fullPage, type: 'png' }
        : { fullPage: cfg.fullPage, type: 'jpeg', quality: cfg.imageQuality }
    );
    await ctx.drivers.storage.writeFile(file, bytes);
    ctx.log.info(`${label} → ${file}`);
    return { group: groupName, name: route.name, label, path, ok: true, status: nav.status, file };
  } catch (err) {
    if (err instanceof AbortError) throw err;
    ctx.log.warn(`${label} failed: ${messageOf(err)}`);
    return { group: groupName, name: route.name, label, path, ok: false, error: messageOf(err) };
  }
}

/** Expand then capture a batch of routes, appending results (and failures). */
async function runCaptures(
  ctx: RunnerContext,
  tab: TabDriver,
  routes: RouteConfig[],
  groupName: string,
  groupResults: RouteResult[],
  capture: (route: RouteConfig) => Promise<RouteResult>
): Promise<void> {
  if (!routes.length) return;
  const { expanded, failures } = await expandRoutes(ctx, tab, routes, groupName);
  for (const f of failures) groupResults.push(f);
  for (const route of expanded) {
    throwIfAborted(ctx.signal);
    try {
      groupResults.push(await capture(route));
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
// Public API
// ---------------------------------------------------------------------------

/**
 * Ping the configured base URL until it responds (any status < 500 counts
 * as reachable). Returns false after exhausting health.retries — callers
 * continue anyway, matching the reference templates.
 */
export async function waitForServer(ctx: RunnerContext): Promise<boolean> {
  const cfg = ctx.config;
  const health = cfg.health;
  ctx.log.info(`Waiting for server at ${cfg.baseUrl} …`);
  for (let i = 1; i <= health.retries; i++) {
    throwIfAborted(ctx.signal);
    let up = false;
    try {
      const res = await ctx.drivers.http.request('GET', cfg.baseUrl, {
        timeoutMs: health.timeoutMs,
        signal: ctx.signal,
      });
      up = res.status > 0 && res.status < 500;
    } catch (err) {
      if (err instanceof AbortError) throw err;
      up = false;
    }
    if (up) {
      ctx.log.info('Server is up ✔');
      return true;
    }
    ctx.log.warn(`Retry ${i}/${health.retries} — server not ready yet`);
    if (i < health.retries) await abortableSleep(health.retryMs, ctx.signal);
  }
  ctx.log.warn('Server never responded — continuing anyway (some pages may fail)');
  return false;
}

/**
 * Visit a route for video recording: load, settle, scroll through, return.
 * Never throws for route errors (only for aborts) — failures come back as
 * `ok: false` results. Reused by videoRecorder; `route.group` (optional)
 * is copied onto the result.
 */
export async function visitRoute(
  ctx: RunnerContext,
  tab: TabDriver,
  route: { path?: string; name?: string; label?: string; group?: string }
): Promise<RouteResult> {
  const cfg = ctx.config;
  const label = route.label || route.path || route.name || '';
  const name = route.name || route.path || '';
  const path = route.path ?? '';
  const result: RouteResult = { group: route.group ?? '', name, label, path, ok: true };
  throwIfAborted(ctx.signal);
  try {
    const nav = await tab.goto(`${cfg.baseUrl}${path}`, { waitUntil: cfg.waitUntil, timeoutMs: cfg.navTimeoutMs });
    await tab.waitForNetworkIdle(8000);
    await abortableSleep(cfg.pageDelayMs, ctx.signal);
    await tab.evaluate(SCROLL_SCRIPT, cfg.scrollPauseMs);
    await abortableSleep(400, ctx.signal);
    result.status = nav.status;
    ctx.log.info(`${label} ✔ [${nav.status}]`);
  } catch (err) {
    if (err instanceof AbortError) throw err;
    result.ok = false;
    result.error = messageOf(err);
    ctx.log.warn(`${label} failed: ${messageOf(err)}`);
  }
  return result;
}

/**
 * Walk every configured group: capture `captureBeforeLogin` routes in an
 * anonymous session, log in (auto-register fallback), capture the rest,
 * finalize each recorded session video, then build gallery.html through
 * the storage driver. AbortError always propagates after the browser is
 * closed in a finally.
 */
export async function runScreenshots(
  ctx: RunnerContext,
  opts?: { buildGallery?: boolean }
): Promise<ScreenshotRunResult> {
  const cfg = ctx.config;
  const resultsByGroup: Record<string, RouteResult[]> = {};
  const videos: string[] = [];
  let galleryPath: string | undefined;

  ctx.log.info(`=== ${cfg.projectName} — Screenshot Capture ===`);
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

      // Screenshots mode records a session video only when opted in.
      const recording = group.video === true || (cfg.video.enabled && group.video !== false);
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

        // Phase A — pre-login captures (login/register pages themselves).
        await runCaptures(
          ctx,
          page,
          group.routes.filter((r) => r.captureBeforeLogin),
          group.name,
          groupResults,
          (route) => captureRoute(ctx, page, route, group.name)
        );

        // Phase B — authenticate this group if configured.
        await authenticate(ctx, page, group, groupResults);

        // Phase C — remaining routes in the (possibly authenticated) session.
        await runCaptures(
          ctx,
          page,
          group.routes.filter((r) => !r.captureBeforeLogin),
          group.name,
          groupResults,
          (route) => captureRoute(ctx, page, route, group.name)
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

    if (opts?.buildGallery !== false) {
      throwIfAborted(ctx.signal);
      await ctx.drivers.storage.writeFile('gallery.html', buildGalleryHtml(resultsByGroup, cfg.projectName));
      galleryPath = 'gallery.html';
    }
  } finally {
    await ctx.drivers.browser.close().catch(() => {});
  }

  const all = Object.values(resultsByGroup).flat();
  const okCount = all.filter((r) => r.ok).length;
  const failCount = all.length - okCount;
  ctx.log.info(`Total: ${okCount} captured, ${failCount} failed`);
  if (videos.length) ctx.log.info(`${videos.length} session video(s) saved`);
  return { resultsByGroup, videos, galleryPath, okCount, failCount };
}
