/**
 * Node HTTP adapter — src/adapters/playwright/nodeHttpDriver.ts
 *
 * Implements the pure `HttpDriver` port (src/core/drivers.ts) on global
 * `fetch` (Node 18+). Features:
 * - per-request timeout (`AbortSignal.timeout`) combined with an optional
 *   caller signal (`AbortSignal.any` when available, manual race otherwise);
 * - retries with exponential backoff for network-level failures and 5xx
 *   responses (2xx/4xx are never retried);
 * - a per-host circuit breaker: OPEN trips after `threshold` consecutive
 *   failures and stays OPEN for `cooldownMs`; after that it goes HALF-OPEN
 *   (one probe request — success resets to CLOSED, failure re-opens).
 *
 * Breaker accounting: 5xx outcomes and network errors count as failures;
 * 2xx/4xx reset the host's failure counter. Caller-initiated aborts are
 * re-thrown immediately (AbortError DOMException) and do NOT count against
 * the host's health.
 */

import type { HttpDriver, HttpRequestInit, HttpResponse } from '../../core/drivers';
import { retryWithBackoff } from '../../core/util';

export interface CircuitBreakerOptions {
  /** Consecutive failures before the circuit opens (default 5). */
  threshold?: number;
  /** How long the circuit stays open before a probe is allowed (default 30000). */
  cooldownMs?: number;
}

export interface NodeHttpDriverOptions {
  /** Retry attempts per request for network errors / 5xx (default 2). */
  retries?: number;
  /** Base backoff delay in ms (default 300). */
  baseMs?: number;
  breaker?: CircuitBreakerOptions;
}

interface BreakerState {
  failures: number;
  openedAt: number;
}

/** Wraps a 5xx response so the retry loop can hand it back after exhaustion. */
class Http5xxError extends Error {
  readonly response: HttpResponse;
  constructor(response: HttpResponse) {
    super(`HTTP ${response.status} from server`);
    this.name = 'Http5xxError';
    this.response = response;
  }
}

/** Default request timeout when `init.timeoutMs` is not provided. */
const DEFAULT_TIMEOUT_MS = 15_000;

export class NodeHttpDriver implements HttpDriver {
  private readonly retries: number;
  private readonly baseMs: number;
  private readonly threshold: number;
  private readonly cooldownMs: number;
  private readonly breakers = new Map<string, BreakerState>();

  constructor(opts: NodeHttpDriverOptions = {}) {
    this.retries = opts.retries ?? 2;
    this.baseMs = opts.baseMs ?? 300;
    this.threshold = opts.breaker?.threshold ?? 5;
    this.cooldownMs = opts.breaker?.cooldownMs ?? 30_000;
  }

  /** Host (with port) of `url` for breaker accounting. */
  private hostOf(url: string): string {
    try {
      return new URL(url).host;
    } catch {
      return url;
    }
  }

  private breakerFor(host: string): BreakerState {
    let state = this.breakers.get(host);
    if (!state) {
      state = { failures: 0, openedAt: 0 };
      this.breakers.set(host, state);
    }
    return state;
  }

  /** Throws when the circuit is OPEN; allows a probe when HALF-OPEN. */
  private assertRequestAllowed(host: string): void {
    const state = this.breakerFor(host);
    if (state.failures < this.threshold) return; // CLOSED
    if (Date.now() - state.openedAt >= this.cooldownMs) return; // HALF-OPEN probe
    throw new Error(`Circuit open for host ${host}`);
  }

  /** Success resets the host to CLOSED (zero failures). */
  private recordSuccess(host: string): void {
    const state = this.breakerFor(host);
    state.failures = 0;
    state.openedAt = 0;
  }

  /** One failure; re-opens (re-arms the cooldown) once over threshold. */
  private recordFailure(host: string): void {
    const state = this.breakerFor(host);
    state.failures += 1;
    if (state.failures >= this.threshold) state.openedAt = Date.now();
  }

  /**
   * Combine the caller signal with a timeout signal. Prefers the platform's
   * `AbortSignal.any`; falls back to a small manual race for older runtimes.
   */
  private combineSignals(init: HttpRequestInit): AbortSignal {
    const timeoutSignal = AbortSignal.timeout(init.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    if (!init.signal) return timeoutSignal;
    const caller = init.signal;

    type AnyCapable = { any?: (signals: AbortSignal[]) => AbortSignal };
    const anyFn = (AbortSignal as AnyCapable).any;
    if (typeof anyFn === 'function') {
      return anyFn.call(AbortSignal, [caller, timeoutSignal]);
    }

    const controller = new AbortController();
    if (caller.aborted) {
      controller.abort(caller.reason);
    } else {
      caller.addEventListener('abort', () => controller.abort(caller.reason), { once: true });
    }
    timeoutSignal.addEventListener('abort', () => controller.abort(timeoutSignal.reason), {
      once: true,
    });
    return controller.signal;
  }

  /** Single fetch attempt; 5xx becomes a retryable Http5xxError. */
  private async attemptOnce(method: string, url: string, init: HttpRequestInit): Promise<HttpResponse> {
    const res = await fetch(url, {
      method,
      headers: init.headers,
      body: init.body,
      signal: this.combineSignals(init),
    });
    const text = await res.text();
    const response: HttpResponse = { status: res.status, ok: res.ok, text };
    if (res.status >= 500) throw new Http5xxError(response);
    return response;
  }

  /**
   * Perform an HTTP request with retries and circuit-breaker accounting.
   * 2xx/4xx responses resolve normally; network failures throw after the
   * retries are exhausted; an exhausted 5xx returns the final 5xx response.
   * Caller aborts propagate immediately as AbortError DOMExceptions.
   */
  async request(method: string, url: string, init: HttpRequestInit = {}): Promise<HttpResponse> {
    const host = this.hostOf(url);
    this.assertRequestAllowed(host);
    if (init.signal?.aborted) {
      // Let the abort propagate as-is (DOMException AbortError).
      throw init.signal.reason instanceof Error
        ? init.signal.reason
        : new DOMException('The operation was aborted.', 'AbortError');
    }

    try {
      const response = await retryWithBackoff(
        () => {
          if (init.signal?.aborted) {
            throw init.signal.reason instanceof Error
              ? init.signal.reason
              : new DOMException('The operation was aborted.', 'AbortError');
          }
          return this.attemptOnce(method, url, init);
        },
        { retries: this.retries, baseMs: this.baseMs }
      );
      // 2xx/4xx: success resets the breaker.
      this.recordSuccess(host);
      return response;
    } catch (err) {
      if (init.signal?.aborted) throw err; // caller abort: not a host failure
      this.recordFailure(host);
      if (err instanceof Http5xxError) return err.response; // exhausted 5xx
      throw err;
    }
  }
}

/** Factory: create a NodeHttpDriver with retry/breaker options. */
export function createNodeHttpDriver(opts: NodeHttpDriverOptions = {}): NodeHttpDriver {
  return new NodeHttpDriver(opts);
}
