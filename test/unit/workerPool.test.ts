import { describe, expect, it } from 'vitest';
import { AbortError } from '../../src/core/drivers';
import type { RunnerContext } from '../../src/core/drivers';
import { runScreenshots } from '../../src/core/screenshotRunner';
import { JobQueue } from '../../src/orchestrator/jobQueue';
import { WorkerPool } from '../../src/orchestrator/workerPool';
import type { RunSpec, WorkerPoolDeps } from '../../src/orchestrator/workerPool';
import { makeCtx, collectingLog, type TestContext } from './helpers/fakes';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Minimal audit double matching the AuditLogger.append(action, target, details) shape. */
class FakeAudit {
  entries: Array<{ action: string; target?: string; details?: Record<string, unknown> }> = [];
  append(action: string, target?: string, details?: Record<string, unknown>): unknown {
    this.entries.push({ action, target, details });
    return { action, target, details };
  }
  text(): string {
    return JSON.stringify(this.entries);
  }
}

function makePool() {
  const audit = new FakeAudit();
  const deps = {
    policy: {
      urlAllowed: () => ({ allowed: true }),
      assertNavigationAllowed: () => {},
    },
    audit,
    secrets: {},
    log: collectingLog([]),
  } as unknown as WorkerPoolDeps;
  const queue = new JobQueue({ concurrency: 1 });
  return { pool: new WorkerPool(deps, queue), queue, audit };
}

function spec(runId: string, mode: RunSpec['mode'] = 'screenshots'): RunSpec {
  return {
    runId,
    mode,
    headless: true,
    allowMutation: false,
    tenantId: 'tenant-a',
    actor: 'tester',
  };
}

const TERMINAL = ['finished', 'failed', 'stopped'];
async function untilTerminal(handle: { state: string }): Promise<void> {
  for (let i = 0; i < 1000 && !TERMINAL.includes(handle.state); i++) await sleep(2);
}

describe('WorkerPool', () => {
  it('runs a screenshots spec: audits start/finish, closes the browser, tags logs', async () => {
    const { pool, queue, audit } = makePool();
    const ctx: TestContext = makeCtx();
    const handle = pool.submit(
      spec('r1'),
      async () => ctx,
      (c) => runScreenshots(c),
    );

    await untilTerminal(handle);
    await queue.waitIdle();

    expect(handle.state).toBe('finished');
    expect(audit.text()).toContain('run.start');
    expect(audit.text()).toContain('run.finish');
    expect(ctx.fakes.browser.closed).toBe(true);
    // Pool tags every ctx.log write with { runId, mode }.
    expect(ctx.logEntries.some((e) => (e.meta as Record<string, unknown> | undefined)?.runId === 'r1')).toBe(true);
    // The run itself actually captured the configured routes.
    expect(ctx.fakes.storage.files.has('public/01-home.jpg')).toBe(true);
  });

  it('audits run.fail and fails the handle when the run throws', async () => {
    const { pool, queue, audit } = makePool();
    const ctx = makeCtx();
    const handle = pool.submit(
      spec('r2', 'api'),
      async () => ctx,
      async () => {
        throw new Error('kaput');
      },
    );

    await untilTerminal(handle);
    await queue.waitIdle();

    expect(handle.state).toBe('failed');
    expect(handle.error).toContain('kaput');
    expect(audit.text()).toContain('run.fail');
    expect(ctx.fakes.browser.closed).toBe(true); // cleanup still ran
  });

  it('abort(runId) signals the hanging run and cleans up', async () => {
    const { pool, queue } = makePool();
    const ctx = makeCtx();
    const handle = pool.submit(
      spec('r3'),
      async () => ctx,
      (c: RunnerContext) =>
        new Promise((resolve, reject) => {
          c.signal.addEventListener('abort', () => reject(new AbortError()), { once: true });
        }),
    );

    await sleep(10); // let the run start
    pool.abort('r3');
    await untilTerminal(handle);
    await queue.waitIdle();

    expect(['stopped', 'failed']).toContain(handle.state);
    expect(ctx.fakes.browser.closed).toBe(true);
  });
});
