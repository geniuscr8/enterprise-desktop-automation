/**
 * Global crash reporter (src/platform/crashReporter.ts)
 *
 * PLATFORM LAYER RULE: never imports electron. Attaches process-level
 * `uncaughtException` / `unhandledRejection` handlers that persist a PII-
 * scrubbed crash record as JSON. Every step is best-effort: this module must
 * never throw and never rethrow.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const BEARER_RE = /Bearer\s+[A-Za-z0-9\-._~+/=]+/gi;
const KV_SECRET_RE = /\b(password|token|secret)\s*=\s*\S+/gi;

/** Remove emails, bearer tokens and `password=...`-style pairs from text. */
export function scrubCrashText(text: string): string {
  return text
    .replace(BEARER_RE, 'Bearer ***')
    .replace(KV_SECRET_RE, '$1=***')
    .replace(EMAIL_RE, '[email]');
}

interface CrashRecord {
  ts: string;
  version: string;
  type: 'uncaughtException' | 'unhandledRejection';
  message: string;
  stack?: string;
}

function describe(err: unknown): { message: string; stack?: string } {
  if (err instanceof Error) {
    return { message: err.message, stack: err.stack ?? undefined };
  }
  return { message: String(err) };
}

export interface CrashReporterOptions {
  /** Directory that receives `crash-<timestamp>.json` files. */
  logDir: string;
  /** When false, crashes are only reported to the console. */
  enabled: boolean;
  /** Optional version provider recorded in each crash file. */
  getVersion?: () => string;
}

/**
 * Install process-level crash handlers. Returns an `uninstall()` that removes
 * the exact listeners added here (idempotent, safe in tests).
 */
export function installCrashReporter(opts: CrashReporterOptions): { uninstall(): void } {
  const version = opts.getVersion?.() ?? 'unknown';

  function writeCrash(type: CrashRecord['type'], err: unknown): void {
    const info = describe(err);
    const record: CrashRecord = {
      ts: new Date().toISOString(),
      version,
      type,
      message: scrubCrashText(info.message),
      stack: info.stack ? scrubCrashText(info.stack) : undefined,
    };
    try {
      mkdirSync(opts.logDir, { recursive: true });
      // Colons are invalid in Windows filenames — sanitize the ISO timestamp.
      const stamp = record.ts.replace(/[:.]/g, '-');
      const file = join(opts.logDir, `crash-${stamp}.json`);
      writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
    } catch {
      // Best-effort only: a failing crash write must never mask the crash.
    }
  }

  function report(type: CrashRecord['type'], err: unknown): void {
    try {
      const info = describe(err);
      console.error(`[crash:${type}] ${scrubCrashText(info.message)}`);
      if (info.stack) console.error(scrubCrashText(info.stack));
      if (opts.enabled) writeCrash(type, err);
    } catch {
      // Never rethrow from a crash handler.
    }
  }

  const onUncaughtException = (err: Error): void => {
    report('uncaughtException', err);
  };
  const onUnhandledRejection = (reason: unknown): void => {
    report('unhandledRejection', reason);
  };

  try {
    process.on('uncaughtException', onUncaughtException);
    process.on('unhandledRejection', onUnhandledRejection);
  } catch {
    // Environments without event-emitting process support (edge runtimes).
  }

  return {
    uninstall(): void {
      try {
        process.removeListener('uncaughtException', onUncaughtException);
        process.removeListener('unhandledRejection', onUnhandledRejection);
      } catch {
        // Listener table already gone (process teardown).
      }
    },
  };
}
