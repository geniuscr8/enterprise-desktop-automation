/**
 * Hardened Electron main process (src/desktop/main.ts)
 *
 * Security posture:
 *  - Single-instance lock.
 *  - CSP injected on every renderer-loaded response (dev localhost + file).
 *  - `local-artifact://` scheme: standard, secure, fetch+stream capable —
 *    handler serves ONLY files inside registered artifact roots (no `..`
 *    escapes, no unregistered roots).
 *  - contextIsolation + sandbox + webSecurity on; nodeIntegration off.
 *  - Default menu removed; window open / navigation denied outside the app.
 */
import { app, BrowserWindow, dialog, ipcMain, Menu, net, protocol, session, shell } from 'electron';
import { existsSync, statSync } from 'node:fs';
import { basename, dirname, extname, join, resolve as resolvePath, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { installCrashReporter } from '../platform/crashReporter';
import { createRunnerController } from './runnerController';
import type { RunnerController } from './runnerController';

const __dirname = dirname(fileURLToPath(import.meta.url));

// Packaged builds ship a Playwright browser under resources/browsers
// (electron-builder extraResources). Point Playwright at it unless the
// user/operator overrides the location explicitly.
if (app.isPackaged && !process.env.PLAYWRIGHT_BROWSERS_PATH) {
  const bundledBrowsers = join(process.resourcesPath, 'browsers');
  if (existsSync(bundledBrowsers)) process.env.PLAYWRIGHT_BROWSERS_PATH = bundledBrowsers;
}

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' local-artifact: data:",
  "media-src 'self' local-artifact:",
  "frame-src 'self' local-artifact:",
  "connect-src 'self'",
].join('; ');

// More permissive CSP for development (localhost)
const CSP_DEV = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-eval' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' 'data:' blob: http://localhost:* ws://localhost:*",
  "media-src 'self' 'data:' blob:",
  "connect-src 'self' ws://localhost:* http://localhost:*",
  "font-src 'self' 'data:'",
].join('; ');

// Must run before app ready; guarded so bundling/tests never crash on it.
try {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: 'local-artifact',
      privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true },
    },
  ]);
} catch {
  // Not running under a ready-able Electron runtime.
}

let controller: RunnerController | null = null;
let mainWindow: BrowserWindow | null = null;

// Standalone build: use the Playwright browsers bundled next to the app
// (extraResources -> resources/browsers). A user-provided override wins.
if (app.isPackaged && !process.env.PLAYWRIGHT_BROWSERS_PATH) {
  process.env.PLAYWRIGHT_BROWSERS_PATH = join(process.resourcesPath, 'browsers');
}

// Development flags - must be set before app.whenReady()
if (process.env.NODE_ENV === 'development' || process.env.ELECTRON_RENDERER_URL) {
  app.commandLine.appendSwitch('--disable-features', 'NetworkService,VizDisplayCompositor');
  app.commandLine.appendSwitch('--no-sandbox');
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Only in-app URLs may be navigated to: file://, local-artifact://, dev URL. */
function isAppUrl(url: string): boolean {
  try {
    const u = new URL(url);
    if (u.protocol === 'file:' || u.protocol === 'local-artifact:') return true;
    const dev = process.env.ELECTRON_RENDERER_URL;
    if (dev) {
      const d = new URL(dev);
      return u.protocol === d.protocol && u.hostname === d.hostname && u.port === d.port;
    }
    return false;
  } catch {
    return false;
  }
}

function contentTypeFor(p: string): string {
  switch (extname(p).toLowerCase()) {
    case '.html':
      return 'text/html; charset=utf-8';
    case '.webm':
      return 'video/webm';
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.png':
      return 'image/png';
    case '.json':
      return 'application/json';
    default:
      return 'application/octet-stream';
  }
}

function notFound(): Response {
  return new Response('Not found', { status: 404 });
}

/** Serve `<rootLabel>/<path>` only from registered artifact roots. */
function handleArtifactRequest(request: Request): Promise<Response> {
  return (async () => {
    try {
      const u = new URL(request.url);
      const rootLabel = decodeURIComponent(u.hostname);
      const rel = decodeURIComponent(u.pathname).replace(/^\/+/, '');
      if (!rel || rel.split('/').includes('..')) return notFound();

      const roots = controller?.getArtifactRoots() ?? [];
      const root = roots.find((r) => basename(r) === rootLabel || resolvePath(r) === rootLabel);
      if (!root) return notFound();

      const rootAbs = resolvePath(root);
      const resolved = resolvePath(rootAbs, rel);
      // Resolved path must stay inside the registered root (no traversal).
      if (resolved !== rootAbs && !resolved.startsWith(rootAbs + sep)) return notFound();
      if (!existsSync(resolved) || !statSync(resolved).isFile()) return notFound();

      const fetched = await net.fetch(pathToFileURL(resolved).href);
      const body = fetched.body ?? (await fetched.arrayBuffer());
      return new Response(body, {
        status: 200,
        headers: { 'Content-Type': contentTypeFor(resolved), 'Cache-Control': 'no-store' },
      });
    } catch {
      return notFound();
    }
  })();
}

// ---------------------------------------------------------------------------
// Window & wiring
// ---------------------------------------------------------------------------

function createWindow(): void {
  const isDev = Boolean(process.env.ELECTRON_RENDERER_URL);
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    webPreferences: {
      preload: join(__dirname, '../preload/preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: !isDev,
      webSecurity: true,
    },
  });
  Menu.setApplicationMenu(null);

  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!isAppUrl(url)) event.preventDefault();
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
    controller?.setSender(null);
  });

  if (process.env.ELECTRON_RENDERER_URL) {
    void mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    void mainWindow.loadFile(join(__dirname, '../renderer/index.html'));
  }
  controller?.setSender(mainWindow.webContents);
}

function hardenSession(): void {
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    try {
      const u = new URL(details.url);
      const devLocal =
        (u.protocol === 'http:' || u.protocol === 'https:') &&
        (u.hostname === 'localhost' || u.hostname === '127.0.0.1');
      const fileLike = u.protocol === 'file:' || u.protocol === 'local-artifact:';
      if (devLocal || fileLike) {
        callback({
          responseHeaders: {
            ...details.responseHeaders,
            'Content-Security-Policy': [devLocal ? CSP_DEV : CSP],
          },
        });
        return;
      }
    } catch {
      // Malformed URL — fall through to a no-op.
    }
    callback({});
  });
}

function registerDialogIpc(): void {
  ipcMain.handle('dialog:selectOutputDir', async () => {
    const result = await dialog.showOpenDialog({ properties: ['openDirectory'] });
    const chosen = result.filePaths[0] ?? null;
    if (chosen) controller?.setCurrentOutputDir(chosen);
    return chosen;
  });

  ipcMain.handle('shell:openOutputDir', async () => {
    const dir = controller?.getCurrentOutputDir();
    if (dir) await shell.openPath(dir);
  });
}

async function bootstrap(): Promise<void> {
  installCrashReporter({
    logDir: app.getPath('logs'),
    enabled: true,
    getVersion: () => app.getVersion(),
  });
  hardenSession();

  // Portable/testing override: AUTOMATION_USER_DATA_DIR keeps app data
  // (config, vault, audit, logs) in a caller-chosen directory.
  const userDataDir = process.env.AUTOMATION_USER_DATA_DIR?.trim() || app.getPath('userData');
  const logsDir = process.env.AUTOMATION_USER_DATA_DIR?.trim()
    ? join(userDataDir, 'logs')
    : app.getPath('logs');

  controller = createRunnerController({
    appRoot: join(userDataDir, '..'),
    userDataDir,
    logsDir,
    appPath: app.getAppPath(),
    resourcesPath: process.resourcesPath,
    appVersion: app.getVersion(),
  });

  protocol.handle('local-artifact', handleArtifactRequest);
  registerDialogIpc();
  createWindow();
}

// ---------------------------------------------------------------------------
// App lifecycle
// ---------------------------------------------------------------------------

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.on('web-contents-created', (_event, contents) => {
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-navigate', (event, url) => {
      if (!isAppUrl(url)) event.preventDefault();
    });
  });

  app.on('window-all-closed', () => {
    app.quit();
  });

  app.on('will-quit', () => {
    try {
      controller?.dispose();
    } catch {
      // Teardown must never block quit.
    }
  });

  void app
    .whenReady()
    .then(() => bootstrap())
    .catch((err: unknown) => {
      console.error('[main] bootstrap failed:', err instanceof Error ? err.message : String(err));
    });
}
