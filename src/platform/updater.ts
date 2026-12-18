/**
 * Auto-update orchestration (src/platform/updater.ts)
 *
 * PLATFORM LAYER RULE: electron / electron-updater are imported ONLY
 * dynamically inside try/catch — static imports are forbidden here so the
 * module stays testable and bundle-safe outside the Electron main process.
 *
 * Staging rollout percentage for `electron-updater` is server-driven
 * (update staging files); this client only surfaces the resulting status.
 */
import { existsSync } from 'node:fs';

export interface UpdateStatus {
  available: boolean;
  version?: string;
  downloaded: boolean;
  error?: string;
}

export interface AppUpdaterOptions {
  /**
   * Pre-download gate: when provided and it resolves false, `download()`
   * refuses to fetch (e.g. healthcheck must pass before updating).
   */
  healthcheckGate?: () => Promise<boolean>;
  /** Path of the previous installer, used by `rollback()` (e.g. an MSI/NSIS). */
  previousInstallerPath?: string;
  /**
   * PREFERRED injection: shell opener so platform/ never touches electron.
   * When omitted, `rollback()` falls back to a dynamic `import('electron')`.
   */
  openPath?: (p: string) => void;
}

interface ElectronUpdaterLike {
  autoUpdater: {
    autoDownload: boolean;
    checkForUpdates(): Promise<unknown>;
    downloadUpdate(): Promise<unknown>;
    quitAndInstall(): void;
  };
}

interface ElectronShellLike {
  shell?: { openPath(path: string): Promise<unknown> };
  default?: { shell?: { openPath(path: string): Promise<unknown> } };
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Extract `updateInfo.version` / `isUpdateAvailable` without trusting types. */
function interpretCheckResult(result: unknown): { available: boolean; version?: string } {
  if (!result || typeof result !== 'object') return { available: false };
  const rec = result as Record<string, unknown>;
  const info = rec.updateInfo;
  let version: string | undefined;
  if (info && typeof info === 'object' && typeof (info as Record<string, unknown>).version === 'string') {
    version = (info as Record<string, unknown>).version as string;
  }
  const flag = rec.isUpdateAvailable;
  const available = typeof flag === 'boolean' ? flag : Boolean(version);
  return { available, version };
}

/**
 * Wraps `electron-updater` with a healthcheck download gate and an offline
 * rollback path. All methods resolve instead of throwing.
 */
export class AppUpdater {
  #opts: AppUpdaterOptions;

  constructor(opts: AppUpdaterOptions = {}) {
    this.#opts = { ...opts };
  }

  /** Load electron-updater defensively; throws only when unavailable. */
  async #loadUpdater(): Promise<ElectronUpdaterLike['autoUpdater']> {
    const mod = (await import('electron-updater')) as unknown as Partial<ElectronUpdaterLike>;
    const autoUpdater = mod.autoUpdater;
    if (!autoUpdater || typeof autoUpdater.checkForUpdates !== 'function') {
      throw new Error('electron-updater unavailable');
    }
    autoUpdater.autoDownload = false;
    return autoUpdater as ElectronUpdaterLike['autoUpdater'];
  }

  /**
   * Check for updates. `electron-updater` staging percentage is handled
   * server-side; this only reports what the feed returns.
   */
  async check(): Promise<UpdateStatus> {
    try {
      const autoUpdater = await this.#loadUpdater();
      const result = await autoUpdater.checkForUpdates();
      const { available, version } = interpretCheckResult(result);
      return { available, version, downloaded: false };
    } catch {
      return { available: false, downloaded: false, error: 'electron-updater unavailable' };
    }
  }

  /** Alias matching electron-updater naming. */
  checkForUpdates(): Promise<UpdateStatus> {
    return this.check();
  }

  /** Download the pending update behind the healthcheck gate. */
  async download(): Promise<UpdateStatus> {
    if (this.#opts.healthcheckGate) {
      let gateOpen = false;
      try {
        gateOpen = await this.#opts.healthcheckGate();
      } catch {
        gateOpen = false;
      }
      if (!gateOpen) {
        return { available: false, downloaded: false, error: 'Healthcheck gate failed' };
      }
    }
    try {
      const autoUpdater = await this.#loadUpdater();
      await autoUpdater.downloadUpdate();
      return { available: true, downloaded: true };
    } catch (err) {
      return { available: false, downloaded: false, error: messageOf(err) };
    }
  }

  /** Quit and install the downloaded update (fire and forget). */
  install(): void {
    this.#loadUpdater()
      .then((autoUpdater) => {
        autoUpdater.quitAndInstall();
      })
      .catch(() => {
        // Updater missing or install refused — nothing else to do.
      });
  }

  /**
   * Re-launch the previous installer (manual rollback). Uses the injected
   * `openPath` when provided; otherwise falls back to a dynamic electron
   * import narrowed via `unknown` (keeps this module electron-free at rest).
   */
  async rollback(): Promise<{ rolledBack: boolean; error?: string }> {
    try {
      const path = this.#opts.previousInstallerPath;
      if (!path) return { rolledBack: false, error: 'No previous installer path configured' };
      if (!existsSync(path)) return { rolledBack: false, error: 'Previous installer file not found' };

      if (this.#opts.openPath) {
        this.#opts.openPath(path);
        return { rolledBack: true };
      }
      const mod = (await import('electron')) as unknown as ElectronShellLike;
      const shell = mod.shell ?? mod.default?.shell;
      if (!shell || typeof shell.openPath !== 'function') {
        return { rolledBack: false, error: 'Electron shell unavailable' };
      }
      await shell.openPath(path);
      return { rolledBack: true };
    } catch (err) {
      return { rolledBack: false, error: messageOf(err) };
    }
  }
}
