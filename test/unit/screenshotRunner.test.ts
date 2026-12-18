import { describe, expect, it } from 'vitest';
import { AbortError } from '../../src/core/drivers';
import {
  EMAIL_SELECTORS,
  runScreenshots,
} from '../../src/core/screenshotRunner';
import { cloneConfig, makeCtx, type TestContext } from './helpers/fakes';

function adminTab(ctx: TestContext) {
  const tabs = ctx.fakes.browser.sessions.flatMap((s) => s.tabs);
  const tab = tabs.find((t) => t.gotoUrls.some((u) => u.includes('/login')));
  expect(tab).toBeTruthy();
  return tab!;
}

const pathsOf = (urls: string[]) => urls.map((u) => new URL(u).pathname);

describe('runScreenshots', () => {
  it('exports non-empty selector fallback arrays', () => {
    expect(Array.isArray(EMAIL_SELECTORS)).toBe(true);
    expect(EMAIL_SELECTORS.length).toBeGreaterThan(0);
    expect(EMAIL_SELECTORS.every((s) => typeof s === 'string' && s.length > 0)).toBe(true);
  });

  it('happy path: both groups run in order, captureBeforeLogin first, discovery expands, gallery written', async () => {
    const cfg = cloneConfig();
    cfg.groups!.public!.routes = [
      { path: '/', name: '01-home' },
      { path: '/pre', name: '00-pre', captureBeforeLogin: true },
    ];
    const ctx = makeCtx({ config: cfg });

    const res = await runScreenshots(ctx);

    // 5 captures: public(01-home, 00-pre) + admin(10-admin, 20-item-1, 20-item-2)
    expect(res.okCount).toBe(5);
    expect(res.failCount).toBe(0);
    expect(Object.keys(res.resultsByGroup).sort()).toEqual(['admin', 'public']);
    expect(res.resultsByGroup.public.length).toBe(2);
    expect(res.resultsByGroup.admin.map((r) => r.name).sort()).toEqual([
      '10-admin',
      '20-item-1',
      '20-item-2',
    ]);

    const storage = ctx.fakes.storage;
    expect(storage.files.has('public/01-home.jpg')).toBe(true);
    expect(storage.files.has('admin/10-admin.jpg')).toBe(true);
    expect(storage.files.has('admin/20-item-1.jpg')).toBe(true);
    expect(storage.files.has('admin/20-item-2.jpg')).toBe(true);

    // The captureBeforeLogin route was captured BEFORE the admin auth attempt.
    const preIdx = storage.writeOrder.indexOf('public/00-pre.jpg');
    const adminIdx = storage.writeOrder.indexOf('admin/10-admin.jpg');
    expect(preIdx).toBeGreaterThanOrEqual(0);
    expect(preIdx).toBeLessThan(adminIdx);

    // Discovery came from the HARVEST script (goto /listing then item pages).
    const tab = ctx.fakes.browser.sessions.flatMap((s) => s.tabs).find((t) =>
      t.gotoUrls.some((u) => u.includes('/listing')),
    );
    expect(tab).toBeTruthy();
    expect(pathsOf(tab!.gotoUrls)).toContain('/listing');
    expect(res.resultsByGroup.admin.every((r) => r.ok)).toBe(true);

    // Gallery written through the storage driver.
    expect(storage.files.has('gallery.html')).toBe(true);
    expect(res.galleryPath).toBe('gallery.html');
  });

  it('missing creds: __login failure entry names the env vars; protected route still captured anonymously', async () => {
    const ctx = makeCtx({ config: cloneConfig(), secrets: null });

    const res = await runScreenshots(ctx);

    const login = res.resultsByGroup.admin.find((r) => r.name === '__login');
    expect(login).toBeTruthy();
    expect(login!.ok).toBe(false);
    expect(String(login!.error)).toMatch(/ADMIN_EMAIL/);
    expect(String(login!.error)).toMatch(/ADMIN_PASSWORD/);

    const protectedRoute = res.resultsByGroup.admin.find((r) => r.name === '10-admin');
    expect(protectedRoute!.ok).toBe(true);
    expect(ctx.fakes.storage.files.has('admin/10-admin.jpg')).toBe(true);
    expect(res.failCount).toBe(1);

    // Public group has no auth: no __login entry there.
    expect(res.resultsByGroup.public.some((r) => r.name === '__login')).toBe(false);
  });

  it('login success path: goto /login then /admin, no /register attempt', async () => {
    const cfg = cloneConfig();
    cfg.groups!.admin!.routes = [{ path: '/admin', name: '10-admin' }];
    const ctx = makeCtx({ config: cfg }); // waitForUrlContains defaults to true

    await runScreenshots(ctx);

    const tab = adminTab(ctx);
    const paths = pathsOf(tab.gotoUrls);
    expect(paths).toContain('/login');
    expect(paths).toContain('/admin');
    expect(paths.indexOf('/login')).toBeLessThan(paths.indexOf('/admin'));
    expect(paths).not.toContain('/register');
  });

  it('login fail -> autoRegister: gotos include /register then a /login retry', async () => {
    const cfg = cloneConfig();
    cfg.groups!.admin!.auth = {
      loginPath: '/login',
      emailEnv: 'ADMIN_EMAIL',
      passwordEnv: 'ADMIN_PASSWORD',
      successUrlContains: '/admin',
      autoRegister: true,
      registerPath: '/register',
    };
    cfg.groups!.admin!.routes = [{ path: '/admin', name: '10-admin' }];
    const ctx = makeCtx({ config: cfg });

    // Queue: login wait fails, register wait fails, retry login succeeds.
    // The tab is created inside the run, so the helper wires the wait queue in.
    const res = await runScreenshotsWithWaitQueue(ctx);
    // public/01-home ok + admin/10-admin ok (after the register+retry login).
    expect(res.okCount).toBe(2);
    expect(res.resultsByGroup.admin.every((r) => r.ok)).toBe(true);

    const t = adminTab(ctx);
    const paths = pathsOf(t.gotoUrls);
    expect(paths).toContain('/register');
    const regIdx = paths.indexOf('/register');
    expect(regIdx).toBeGreaterThan(-1);
    expect(paths.slice(regIdx + 1)).toContain('/login');
  });

  it('abort mid-run: rejects with AbortError and closes the browser', async () => {
    const controller = new AbortController();
    const ctx = makeCtx({ config: cloneConfig(), signal: controller.signal });
    const origCapture = ctx.fakes.capture.capture.bind(ctx.fakes.capture);
    ctx.fakes.capture.capture = async (opts) => {
      const bytes = await origCapture(opts);
      controller.abort();
      return bytes;
    };

    let err: unknown;
    try {
      await runScreenshots(ctx);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(AbortError);
    expect((err as Error).name).toBe('AbortError');
    expect(ctx.fakes.browser.closed).toBe(true);
    // Everything created before the abort was closed.
    for (const session of ctx.fakes.browser.sessions) expect(session.closed).toBe(true);
    for (const tab of ctx.fakes.browser.sessions.flatMap((s) => s.tabs)) expect(tab.closed).toBe(true);
  });

  it('video enabled: recordVideo opts passed per session and finalize called per group', async () => {
    const cfg = cloneConfig();
    cfg.video = { enabled: true, size: { width: 1280, height: 720 } };
    const ctx = makeCtx({ config: cfg });

    const res = await runScreenshots(ctx);

    expect(ctx.fakes.browser.sessions.length).toBe(2);
    for (const session of ctx.fakes.browser.sessions) {
      expect(session.opts?.recordVideo).toBeTruthy();
    }
    const targets = ctx.fakes.video.finalized.map((f) => f.targetPath);
    expect(targets.length).toBe(2);
    expect(targets.some((t) => t.endsWith('public-session.webm'))).toBe(true);
    expect(targets.some((t) => t.endsWith('admin-session.webm'))).toBe(true);
    expect(res.videos.length).toBe(2);
    expect(res.okCount).toBe(4);
  });
});

/** Helper for the auto-register test: wires the wait-result queue into the admin tab. */
async function runScreenshotsWithWaitQueue(ctx: TestContext) {
  const manager = ctx.fakes.browser;
  const original = manager.newSession.bind(manager);
  manager.newSession = async (opts) => {
    const session = await original(opts);
    const originalNewTab = session.newTab.bind(session);
    (session as any).newTab = async () => {
      const tab = await originalNewTab();
      tab.waitUrlResults = [false, false, true]; // login fail, register fail, retry ok
      return tab;
    };
    return session;
  };
  return runScreenshots(ctx);
}
