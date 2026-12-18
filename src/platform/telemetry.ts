/**
 * Minimal OTLP-ish metrics client (src/platform/telemetry.ts)
 *
 * PLATFORM LAYER RULE: never imports electron. Designed for air-gapped
 * tolerance — `flush()` never throws and every network error is swallowed;
 * when disabled (or no endpoint) all calls are no-ops.
 */

export interface TelemetryConfig {
  enabled: boolean;
  /** OTLP-style `/v1/metrics` URL; flush is a no-op without it. */
  endpoint?: string;
  serviceName?: string;
  /** Background flush cadence. Default 30000 ms. */
  flushIntervalMs?: number;
}

interface CounterState {
  name: string;
  value: number;
  labels?: Record<string, string>;
  ts: string;
}

interface HistogramState {
  name: string;
  count: number;
  sum: number;
  min: number;
  max: number;
  labels?: Record<string, string>;
  ts: string;
}

/** Simplified OTLP-ish wire metric (one record per instrument). */
interface WireMetric {
  name: string;
  kind: 'counter' | 'histogram';
  value: number;
  sum?: number;
  count?: number;
  min?: number;
  max?: number;
  labels?: Record<string, string>;
  ts: string;
}

const FLUSH_TIMEOUT_MS = 3000;
const DEFAULT_FLUSH_INTERVAL_MS = 30000;

/** Stable map key for an instrument + sorted label set. */
function seriesKey(name: string, labels?: Record<string, string>): string {
  if (!labels || Object.keys(labels).length === 0) return name;
  const flat = Object.keys(labels)
    .sort()
    .map((k) => `${k}=${String(labels[k])}`)
    .join(',');
  return `${name}|${flat}`;
}

/**
 * In-memory counters + histograms with periodic batched POST flush.
 * Histograms reset after each flush; counters stay cumulative.
 */
export class Telemetry {
  #cfg: TelemetryConfig;
  #counters = new Map<string, CounterState>();
  #histograms = new Map<string, HistogramState>();
  #timer: ReturnType<typeof setInterval> | null = null;

  constructor(cfg: TelemetryConfig) {
    this.#cfg = { ...cfg };
  }

  /** Increment a cumulative counter (optionally with labels). */
  increment(name: string, labels?: Record<string, string>): void {
    const key = seriesKey(name, labels);
    const existing = this.#counters.get(key);
    if (existing) {
      existing.value += 1;
      existing.ts = new Date().toISOString();
      return;
    }
    this.#counters.set(key, { name, value: 1, labels, ts: new Date().toISOString() });
  }

  /** Record one duration (ms) observation into a histogram series. */
  record(name: string, valueMs: number, labels?: Record<string, string>): void {
    if (!Number.isFinite(valueMs)) return;
    const key = seriesKey(name, labels);
    const existing = this.#histograms.get(key);
    if (existing) {
      existing.count += 1;
      existing.sum += valueMs;
      existing.min = Math.min(existing.min, valueMs);
      existing.max = Math.max(existing.max, valueMs);
      existing.ts = new Date().toISOString();
      return;
    }
    this.#histograms.set(key, {
      name,
      count: 1,
      sum: valueMs,
      min: valueMs,
      max: valueMs,
      labels,
      ts: new Date().toISOString(),
    });
  }

  /**
   * Push accumulated metrics. Returns false when disabled, unreachable, or on
   * ANY error — telemetry failures must never surface to the product.
   */
  async flush(): Promise<boolean> {
    const endpoint = this.#cfg.endpoint;
    if (!this.#cfg.enabled || !endpoint) return false;

    const metrics: WireMetric[] = [];
    for (const c of this.#counters.values()) {
      metrics.push({ name: c.name, kind: 'counter', value: c.value, sum: c.value, labels: c.labels, ts: c.ts });
    }
    for (const h of this.#histograms.values()) {
      metrics.push({
        name: h.name,
        kind: 'histogram',
        value: h.count > 0 ? h.sum / h.count : 0,
        sum: h.sum,
        count: h.count,
        min: h.min,
        max: h.max,
        labels: h.labels,
        ts: h.ts,
      });
    }
    // Histograms are per-window distributions; counters remain cumulative.
    this.#histograms.clear();
    if (metrics.length === 0) return true;

    const body = {
      resourceMetrics: [
        {
          serviceName: this.#cfg.serviceName ?? 'automation-platform',
          metrics,
        },
      ],
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FLUSH_TIMEOUT_MS);
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      return res.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Start the periodic flush timer (unref'd so it never blocks exit). */
  start(): void {
    if (!this.#cfg.enabled || !this.#cfg.endpoint || this.#timer) return;
    const intervalMs = this.#cfg.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
    this.#timer = setInterval(() => {
      void this.flush();
    }, Math.max(1000, intervalMs));
    this.#timer.unref?.();
  }

  /** Stop the periodic flush timer (safe to call repeatedly). */
  stop(): void {
    if (this.#timer) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
  }
}

/** Disabled singleton for tests / opt-out wiring. */
export const noopTelemetry: Telemetry = new Telemetry({ enabled: false });
