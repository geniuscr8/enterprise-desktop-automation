/**
 * Tiny pure helpers shared across src/core/. No imports of any kind —
 * these must remain runnable in every environment (browser, node, test).
 */

/** Join logical artifact path segments with '/' (never uses node:path). */
export function joinRel(...parts: Array<string | undefined | null>): string {
  return parts
    .filter((p): p is string => typeof p === 'string' && p.length > 0)
    .map((p) => p.replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''))
    .filter((p) => p.length > 0)
    .join('/')
    .replace(/\/{2,}/g, '/');
}

/** Strip a trailing slash from a base URL. */
export function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

/** Ensure a path-like starts with '/' for URL joining. */
export function ensureLeadingSlash(p: string): string {
  if (!p) return '/';
  return p.startsWith('/') ? p : `/${p}`;
}

export function escapeHtml(s: unknown): string {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Safe dotted-path getter: getByPath(obj, 'data.user.role'). */
export function getByPath(obj: unknown, dotPath: string | undefined): unknown {
  if (!obj || !dotPath) return undefined;
  return dotPath
    .split('.')
    .reduce<unknown>((acc, k) => (acc == null ? undefined : (acc as Record<string, unknown>)[k]), obj);
}

/**
 * Replace {{ts}} / {{rand}} / {{iso}} template variables in payloads.
 * `ts` is the epoch-ms of the current run step.
 */
export function applyTemplate<T>(value: T, ts: number): T {
  const rand = String(Math.floor(100000 + Math.random() * 900000));
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') {
      return v
        .replaceAll('{{ts}}', String(ts))
        .replaceAll('{{rand}}', rand)
        .replaceAll('{{iso}}', new Date(ts).toISOString());
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) out[k] = walk(val);
      return out;
    }
    return v;
  };
  return walk(value) as T;
}

/** Pluralize-friendly singularizer for resource names (categories → category). */
export function singularize(name: string): string {
  return String(name || '').replace(/ies$/, 'y').replace(/s$/, '');
}

/** Retry with exponential backoff + full jitter. */
export async function retryWithBackoff<T>(
  fn: () => Promise<T>,
  opts: {
    retries?: number;
    baseMs?: number;
    maxMs?: number;
    signal?: AbortSignal;
    onRetry?: (attempt: number, err: unknown, delayMs: number) => void;
  } = {}
): Promise<T> {
  const retries = opts.retries ?? 3;
  const baseMs = opts.baseMs ?? 300;
  const maxMs = opts.maxMs ?? 8000;
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (attempt === retries) break;
      const delay = Math.min(maxMs, baseMs * 2 ** attempt);
      const jittered = Math.floor(delay / 2 + Math.random() * (delay / 2));
      opts.onRetry?.(attempt + 1, err, jittered);
      await sleep(jittered);
    }
  }
  throw lastErr;
}
