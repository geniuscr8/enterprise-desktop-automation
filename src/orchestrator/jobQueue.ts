/**
 * Bounded-concurrency job queue (src/orchestrator/jobQueue.ts)
 *
 * Priority-ordered FIFO queue with N workers, per-job AbortSignals, exponential
 * backoff retries and idle notification. Pure Node — no Electron, no
 * Playwright — so it is fully unit-testable with fake jobs.
 */

import os from 'node:os';

export type JobState = 'queued' | 'running' | 'retrying' | 'finished' | 'failed' | 'stopped';

export interface Job<T = unknown> {
  id: string;
  /** Higher runs first; default 0. Ties keep FIFO order. */
  priority?: number;
  run: (signal: AbortSignal) => Promise<T>;
  /** Retries after a throw; default 0 (no retry). */
  maxRetries?: number;
  /** Exponential backoff base: base * 2**retry, capped at 10 s; default 500. */
  baseBackoffMs?: number;
}

/** Observable snapshot of a job's lifecycle. */
export interface JobHandle<T = unknown> {
  id: string;
  state: JobState;
  result?: T;
  error?: string;
  attempts: number;
  startedAt?: string;
  finishedAt?: string;
}

const TERMINAL_STATES: ReadonlySet<JobState> = new Set(['finished', 'failed', 'stopped']);
const MAX_BACKOFF_MS = 10_000;

/** Default worker count: cores−1 clamped to [1, 4]. */
function defaultConcurrency(): number {
  const parallelism = Math.max(1, os.availableParallelism?.() ?? os.cpus().length);
  return Math.max(1, Math.min(4, parallelism - 1));
}

interface PendingEntry {
  job: Job<unknown>;
  handle: JobHandle<unknown>;
  /** Monotonic insertion counter for FIFO tie-breaking. */
  seq: number;
  /** Retries already consumed (drives the backoff exponent). */
  retryCount: number;
}

/**
 * Priority job queue. Workers pull jobs as slots free; retries re-enter the
 * queue after an exponential backoff (capped at 10 s). Every state transition
 * is reported through `onStateChange` with a handle snapshot.
 */
export class JobQueue {
  #concurrency: number;
  #onStateChange?: (handle: JobHandle) => void;
  #handles = new Map<string, JobHandle<unknown>>();
  #pending: PendingEntry[] = [];
  #controllers = new Map<string, AbortController>();
  #retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  #idleWaiters: Array<() => void> = [];
  #active = 0;
  #seq = 0;

  constructor(opts: { concurrency?: number; onStateChange?: (h: JobHandle) => void } = {}) {
    this.#concurrency =
      opts.concurrency === undefined ? defaultConcurrency() : Math.max(1, Math.floor(opts.concurrency));
    this.#onStateChange = opts.onStateChange;
  }

  /**
   * Add a job and start it when a slot is free. Throws if the id belongs to a
   * still-active job (queued/running/retrying); re-enqueueing a finished,
   * failed or stopped id is allowed and replaces its handle.
   */
  enqueue<T>(job: Job<T>): JobHandle<T> {
    const existing = this.#handles.get(job.id);
    if (existing && !TERMINAL_STATES.has(existing.state)) {
      throw new Error(`Job ${job.id} is already active in the queue`);
    }
    const handle: JobHandle<T> = { id: job.id, state: 'queued', attempts: 0 };
    this.#handles.set(job.id, handle as JobHandle<unknown>);
    this.#pending.push({
      job: job as Job<unknown>,
      handle: handle as JobHandle<unknown>,
      seq: this.#seq++,
      retryCount: 0,
    });
    this.#emit(handle as JobHandle<unknown>);
    this.#pump();
    return handle;
  }

  /**
   * Abort a job: queued or waiting-to-retry → 'stopped' and removed; running
   * → its AbortSignal fires and the job settles on its own. Returns false
   * when the id is unknown or already terminal.
   */
  abort(id: string): boolean {
    const handle = this.#handles.get(id);
    if (!handle) return false;
    if (handle.state === 'queued') {
      const index = this.#pending.findIndex((entry) => entry.job.id === id);
      if (index >= 0) this.#pending.splice(index, 1);
      handle.state = 'stopped';
      handle.finishedAt = new Date().toISOString();
      this.#emit(handle);
      this.#notifyIdleIfDrained();
      return true;
    }
    if (handle.state === 'retrying') {
      const timer = this.#retryTimers.get(id);
      if (timer) {
        clearTimeout(timer);
        this.#retryTimers.delete(id);
      }
      handle.state = 'stopped';
      handle.finishedAt = new Date().toISOString();
      this.#emit(handle);
      this.#notifyIdleIfDrained();
      return true;
    }
    if (handle.state === 'running') {
      this.#controllers.get(id)?.abort();
      return true;
    }
    return false;
  }

  /** Abort everything: queued/retrying jobs stop immediately, running ones receive their abort signal. */
  stopAll(): void {
    for (const entry of [...this.#pending]) this.abort(entry.job.id);
    for (const controller of [...this.#controllers.values()]) controller.abort();
  }

  /** Snapshot of every known job handle (copies — safe to mutate). */
  states(): JobHandle[] {
    return Array.from(this.#handles.values(), (handle) => ({ ...handle }));
  }

  /** Jobs waiting to run, including those sleeping between retries. */
  get pending(): number {
    let count = this.#pending.length;
    for (const handle of this.#handles.values()) {
      if (handle.state === 'retrying') count += 1;
    }
    return count;
  }

  /** Currently running jobs. */
  get active(): number {
    return this.#active;
  }

  /** Resolves once nothing is queued, retrying or running. */
  waitIdle(): Promise<void> {
    if (this.#isDrained()) return Promise.resolve();
    return new Promise((resolve) => {
      this.#idleWaiters.push(resolve);
    });
  }

  // ------------------------------------------------------------------ internals

  #isDrained(): boolean {
    return this.pending === 0 && this.active === 0;
  }

  #notifyIdleIfDrained(): void {
    if (!this.#isDrained()) return;
    for (const resolve of this.#idleWaiters.splice(0)) resolve();
  }

  #emit(handle: JobHandle<unknown>): void {
    this.#onStateChange?.({ ...handle });
  }

  /** Index of the next job: highest priority, earliest insertion on ties. */
  #bestIndex(): number {
    let best = 0;
    for (let i = 1; i < this.#pending.length; i++) {
      const candidate = this.#pending[i];
      const current = this.#pending[best];
      const cp = candidate.job.priority ?? 0;
      const kp = current.job.priority ?? 0;
      if (cp > kp || (cp === kp && candidate.seq < current.seq)) best = i;
    }
    return best;
  }

  #pump(): void {
    while (this.#active < this.#concurrency && this.#pending.length > 0) {
      const entry = this.#pending.splice(this.#bestIndex(), 1)[0];
      if (!entry) break;
      this.#start(entry);
    }
    this.#notifyIdleIfDrained();
  }

  #start(entry: PendingEntry): void {
    const controller = new AbortController();
    this.#controllers.set(entry.job.id, controller);
    entry.handle.state = 'running';
    entry.handle.attempts += 1;
    if (!entry.handle.startedAt) entry.handle.startedAt = new Date().toISOString();
    this.#emit(entry.handle);
    this.#active += 1;
    void this.#runJob(entry, controller);
  }

  async #runJob(entry: PendingEntry, controller: AbortController): Promise<void> {
    const { job, handle } = entry;
    let willRetry = false;
    try {
      handle.result = await job.run(controller.signal);
      handle.state = 'finished';
      handle.finishedAt = new Date().toISOString();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const maxRetries = job.maxRetries ?? 0;
      if (controller.signal.aborted) {
        handle.state = 'stopped';
        handle.error = message;
        handle.finishedAt = new Date().toISOString();
      } else if (maxRetries > 0 && entry.retryCount < maxRetries) {
        willRetry = true;
        entry.retryCount += 1;
        handle.state = 'retrying';
        handle.error = message;
        this.#emit(handle);
        const delay = Math.min(MAX_BACKOFF_MS, (job.baseBackoffMs ?? 500) * 2 ** (entry.retryCount - 1));
        const timer = setTimeout(() => {
          this.#retryTimers.delete(job.id);
          // Re-queue only if the job was not aborted during backoff.
          if (this.#handles.get(job.id)?.state === 'retrying') {
            this.#pending.push(entry);
            this.#pump();
          } else {
            this.#notifyIdleIfDrained();
          }
        }, delay);
        this.#retryTimers.set(job.id, timer);
      } else {
        handle.state = 'failed';
        handle.error = message;
        handle.finishedAt = new Date().toISOString();
      }
    }
    this.#controllers.delete(job.id);
    this.#active -= 1;
    this.#emit(handle);
    this.#notifyIdleIfDrained();
    if (!willRetry) this.#pump();
  }
}
