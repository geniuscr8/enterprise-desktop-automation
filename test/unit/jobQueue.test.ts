import { describe, expect, it } from 'vitest';
import { JobQueue } from '../../src/orchestrator/jobQueue';
import type { JobHandle, JobState } from '../../src/orchestrator/jobQueue';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const TERMINAL: JobState[] = ['finished', 'failed', 'stopped'];
async function untilTerminal(handle: JobHandle): Promise<JobHandle> {
  for (let i = 0; i < 500 && !TERMINAL.includes(handle.state); i++) await sleep(2);
  return handle;
}

describe('JobQueue', () => {
  it('caps concurrent jobs at the configured concurrency', async () => {
    const queue = new JobQueue({ concurrency: 2 });
    let active = 0;
    let maxActive = 0;
    const handles = [0, 1, 2, 3].map((i) =>
      queue.enqueue({
        id: `job-${i}`,
        run: async () => {
          active++;
          maxActive = Math.max(maxActive, active);
          await sleep(20);
          active--;
          return i;
        },
      }),
    );
    for (const handle of handles) await untilTerminal(handle);
    await queue.waitIdle();
    expect(maxActive).toBe(2);
    expect(handles.every((h) => h.state === 'finished')).toBe(true);
  });

  it('higher priority runs first (concurrency 1)', async () => {
    const queue = new JobQueue({ concurrency: 1 });
    const order: string[] = [];

    queue.enqueue({
      id: 'blocker',
      run: async () => {
        await sleep(30);
      },
    });
    queue.enqueue({ id: 'low', priority: 0, run: async () => void order.push('low') });
    queue.enqueue({ id: 'high', priority: 10, run: async () => void order.push('high') });

    await queue.waitIdle();
    expect(order[0]).toBe('high');
    expect(order).toContain('low');
  });

  it('retries a failing job and succeeds on the third attempt', async () => {
    const queue = new JobQueue({ concurrency: 1 });
    let attempts = 0;
    const handle = queue.enqueue({
      id: 'flaky',
      maxRetries: 2,
      baseBackoffMs: 1,
      run: async () => {
        attempts++;
        if (attempts < 3) throw new Error(`boom ${attempts}`);
        return 'ok';
      },
    });

    await untilTerminal(handle);
    await queue.waitIdle();
    expect(handle.state).toBe('finished');
    expect(handle.result).toBe('ok');
    expect(attempts).toBe(3);
    expect(handle.attempts).toBe(3);
  });

  it('marks a job failed once retries are exhausted', async () => {
    const queue = new JobQueue({ concurrency: 1 });
    const handle = queue.enqueue({
      id: 'doomed',
      maxRetries: 1,
      baseBackoffMs: 1,
      run: async () => {
        throw new Error('always');
      },
    });
    await untilTerminal(handle);
    await queue.waitIdle();
    expect(handle.state).toBe('failed');
    expect(handle.error).toContain('always');
    expect(handle.attempts).toBe(2);
  });

  it('aborting a queued job stops it before it ever runs', async () => {
    const queue = new JobQueue({ concurrency: 1 });
    let ran = false;
    const blocker = queue.enqueue({ id: 'blocker', run: async () => void (await sleep(40)) });
    const queued = queue.enqueue({
      id: 'queued-victim',
      run: async () => void (ran = true),
    });

    expect(queue.abort('queued-victim')).toBe(true);
    await untilTerminal(blocker);
    await queue.waitIdle();

    expect(ran).toBe(false);
    expect(queued.state).toBe('stopped');
  });

  it('stopAll stops queued jobs and signals running ones, then drains', async () => {
    const queue = new JobQueue({ concurrency: 1 });
    const running = queue.enqueue({
      id: 'running',
      run: (signal) =>
        new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          setTimeout(() => resolve('late'), 500);
        }),
    });
    const queued = queue.enqueue({ id: 'queued', run: async () => 'never' });

    await sleep(10); // let the first job start
    queue.stopAll();
    await queue.waitIdle();

    expect(running.state).toBe('stopped');
    expect(queued.state).toBe('stopped');
  });

  it('waitIdle resolves on an empty queue and after all jobs finish', async () => {
    const queue = new JobQueue({ concurrency: 2 });
    await queue.waitIdle(); // nothing pending
    const handle = queue.enqueue({ id: 'quick', run: async () => 'done' });
    await untilTerminal(handle);
    await queue.waitIdle();
    expect(handle.state).toBe('finished');
  });

  it('onStateChange reports every lifecycle transition', async () => {
    const events: JobHandle[] = [];
    const queue = new JobQueue({ concurrency: 1, onStateChange: (h) => events.push({ ...h }) });
    const handle = queue.enqueue({ id: 'watched', run: async () => 'x' });
    await untilTerminal(handle);
    await queue.waitIdle();

    const states = events.map((e) => e.state);
    expect(states[0]).toBe('queued');
    expect(states).toContain('running');
    expect(states[states.length - 1]).toBe('finished');
    expect(states.every((s) => events.find((e) => e.state === s)?.id === 'watched')).toBe(true);
  });

  it('rejects a duplicate id while the original job is still active', async () => {
    const queue = new JobQueue({ concurrency: 1 });
    const blocker = queue.enqueue({ id: 'dup', run: async () => void (await sleep(30)) });
    await sleep(5);
    expect(() => queue.enqueue({ id: 'dup', run: async () => 'x' })).toThrow(/dup/);
    await untilTerminal(blocker);
    await queue.waitIdle();
    // Re-enqueueing a terminal id is allowed.
    expect(() => queue.enqueue({ id: 'dup', run: async () => 'again' })).not.toThrow();
    await queue.waitIdle();
  });
});
