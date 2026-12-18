/**
 * Worker pool: ties the job queue to browser runs (src/orchestrator/workerPool.ts)
 *
 * Responsibilities per submitted run:
 *  1. Audit `run.start` / `run.finish` / `run.fail`.
 *  2. Tag every log line with { runId, mode }.
 *  3. Wire a per-run AbortController linked to the queue's signal AND the
 *     pool-level stopAll signal.
 *  4. GUARANTEED CLEANUP: a per-run RunResourceTracker closes every tracked
 *     BrowserSession, then removes tracked temp dirs, even on throw.
 *
 * Concurrency note: the JobQueue is the single concurrency gate. If the
 * policy's `maxConcurrentBrowsers` is lower than the queue's concurrency the
 * runs still execute (the queue schedules them), so operators must size the
 * queue at construction time; the policy value is surfaced for callers that
 * want to construct a matching JobQueue concurrency.
 *
 * No electron / playwright imports here: drivers are built by the injected
 * ctxFactory (desktop layer) and only the core contracts are referenced.
 */

import { rmSync } from 'node:fs';
import type { LogSink, RunnerContext } from '../core/drivers';
import type { AuditLogger } from '../security/auditLog';
import type { PolicyEngine } from '../security/policyEngine';
import type { SecretsStore } from '../security/secretsStore';
import type { Job, JobHandle, JobQueue } from './jobQueue';

/** Declarative description of one automation run. */
export interface RunSpec {
  runId: string;
  mode: 'screenshots' | 'videos' | 'api';
  headless: boolean;
  /** Group filter; undefined = all groups. */
  groups?: string[];
  allowMutation: boolean;
  tenantId: string;
  actor: string;
  executablePath?: string;
}

/** Collaborators injected by the desktop layer. */
export interface WorkerPoolDeps {
  policy: PolicyEngine;
  audit: AuditLogger;
  /** Secrets backend; the desktop layer binds it to a tenant via createSecretResolver. */
  secrets: SecretsStore;
  log: LogSink;
  baseUrlHealthProbe?: (url: string) => Promise<boolean>;
  /** Artifact root handed to ctxFactory (default './output'). */
  outputDirRoot?: string;
  /** Config root handed to ctxFactory (default './config'). */
  configDirRoot?: string;
}

/** Options the pool passes to the desktop layer's context factory. */
export interface CtxFactoryOptions {
  outputDirRoot: string;
  configDirRoot: string;
  signal: AbortSignal;
  log: LogSink;
  tracker: RunResourceTracker;
}

/**
 * Per-run resource registry implementing the cleanup contract: the
 * ctxFactory-returned RunnerContext owns its drivers, and every
 * BrowserSession / temp dir it creates during the run is registered here so
 * the pool can close and delete them in finally — sessions FIRST, then dirs
 * (dirs may hold videos that only exist once sessions are closed).
 */
export class RunResourceTracker {
  #contexts: Array<{ close(): Promise<void> }> = [];
  #dirs: string[] = [];
  #cleaned = false;

  /** Register a BrowserSession-like object for closing on cleanup. */
  trackContext(c: { close(): Promise<void> }): void {
    if (!this.#cleaned) this.#contexts.push(c);
  }

  /** Register a temp directory for recursive removal on cleanup. */
  trackDir(p: string): void {
    if (!this.#cleaned) this.#dirs.push(p);
  }

  /** Close all tracked contexts, then remove all tracked dirs. Idempotent. */
  async cleanupAll(): Promise<void> {
    if (this.#cleaned) return;
    this.#cleaned = true;
    for (const context of this.#contexts) {
      try {
        await context.close();
      } catch {
        // Best-effort: keep closing the rest.
      }
    }
    for (const dir of this.#dirs) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Best-effort: never mask the run's own outcome.
      }
    }
  }
}

/** Wrap a LogSink so every write is additionally tagged (tags win). */
function tagLog(log: LogSink, tags: Record<string, unknown>): LogSink {
  return {
    debug: (msg, meta) => log.debug(msg, { ...meta, ...tags }),
    info: (msg, meta) => log.info(msg, { ...meta, ...tags }),
    warn: (msg, meta) => log.warn(msg, { ...meta, ...tags }),
    error: (msg, meta) => log.error(msg, { ...meta, ...tags }),
  };
}

/**
 * Owns the queue wiring and per-run lifecycle. One pool per process;
 * concurrency is whatever the injected JobQueue was built with.
 */
export class WorkerPool {
  #deps: WorkerPoolDeps;
  #queue: JobQueue;
  /** Pool-level stop signal; aborting it aborts every in-flight run. */
  #master = new AbortController();
  #runs = new Map<string, AbortController>();

  constructor(deps: WorkerPoolDeps, queue: JobQueue) {
    this.#deps = deps;
    this.#queue = queue;
  }

  /**
   * Wrap a run into a queue job and enqueue it. The job:
   *  - audits start/finish/fail,
   *  - builds the RunnerContext through `ctxFactory` (passing a fresh
   *    RunResourceTracker as `tracker` that the factory must wire),
   *  - forces ctx.signal to the per-run abort signal,
   *  - tags ctx.log writes with { runId, mode },
   *  - closes the browser manager and runs tracker.cleanupAll() in finally.
   */
  submit(
    spec: RunSpec,
    ctxFactory: (opts: CtxFactoryOptions) => Promise<RunnerContext>,
    runFn: (ctx: RunnerContext) => Promise<unknown>
  ): JobHandle {
    const runController = new AbortController();
    this.#runs.set(spec.runId, runController);
    const onMasterAbort = (): void => runController.abort();
    this.#master.signal.addEventListener('abort', onMasterAbort, { once: true });

    const job: Job<unknown> = {
      id: spec.runId,
      run: async (queueSignal: AbortSignal): Promise<undefined> => {
        // Link queue-level aborts (queue.abort / queue.stopAll) into the run.
        const onQueueAbort = (): void => runController.abort();
        if (queueSignal.aborted) runController.abort();
        else queueSignal.addEventListener('abort', onQueueAbort, { once: true });

        const tracker = new RunResourceTracker();
        let ctx: RunnerContext | undefined;
        this.#deps.audit.append('run.start', spec.runId, {
          mode: spec.mode,
          tenantId: spec.tenantId,
          actor: spec.actor,
        });
        try {
          ctx = await ctxFactory({
            outputDirRoot: this.#deps.outputDirRoot ?? './output',
            configDirRoot: this.#deps.configDirRoot ?? './config',
            signal: runController.signal,
            log: this.#deps.log,
            tracker,
          });
          // Guarantee cancellation + tagged logging regardless of factory wiring.
          ctx.signal = runController.signal;
          ctx.log = tagLog(ctx.log, { runId: spec.runId, mode: spec.mode });
          await runFn(ctx);
          this.#deps.audit.append('run.finish', spec.runId, { ok: true });
          return undefined;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          this.#deps.audit.append('run.fail', spec.runId, { error: message });
          throw err;
        } finally {
          queueSignal.removeEventListener('abort', onQueueAbort);
          this.#master.signal.removeEventListener('abort', onMasterAbort);
          this.#runs.delete(spec.runId);
          // GUARANTEED CLEANUP — even when ctxFactory itself threw (ctx stays
          // undefined then, and only tracker cleanup applies).
          if (ctx) {
            try {
              await ctx.drivers.browser.close();
            } catch {
              // Best-effort shutdown of the browser process.
            }
          }
          await tracker.cleanupAll();
        }
      },
    };
    return this.#queue.enqueue(job);
  }

  /** Abort one run: fires its signal and stops it in the queue. */
  abort(runId: string): void {
    this.#runs.get(runId)?.abort();
    this.#queue.abort(runId);
  }

  /** Abort every run (pool-level signal) and drain-stop the queue. */
  stopAll(): void {
    this.#master.abort();
    this.#queue.stopAll();
  }

  /** All run handles known to the queue. */
  status(): JobHandle[] {
    return this.#queue.states();
  }
}
