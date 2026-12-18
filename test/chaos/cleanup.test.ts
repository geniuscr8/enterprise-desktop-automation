import { describe, expect, it } from 'vitest';
import { AbortError } from '../../src/core/drivers';
import { runScreenshots } from '../../src/core/screenshotRunner';
import { JobQueue } from '../../src/orchestrator/jobQueue';
import { cloneConfig, makeCtx, type TestContext } from '../unit/helpers/fakes';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('cleanup under chaos', () => {
  it('abort during the group walk closes every session/tab and propagates AbortError', async () => {
    const controller = new AbortController();
    const ctx: TestContext = makeCtx({ config: cloneConfig(), signal: controller.signal });
    const origCapture = ctx.fakes.capture.capture.bind(ctx.fakes.capture);
    // Abort after the SECOND capture (mid admin-group walk, after the login).
    let captures = 0;
    ctx.fakes.capture.capture = async (opts) => {
      const bytes = await origCapture(opts);
      captures++;
      if (captures === 2) controller.abort();
      return bytes;
    };

    let err: unknown;
    try {
      await runScreenshots(ctx);
    } catch (e) {
      err = e;
    }

    expect(err).toBeInstanceOf(AbortError);
    expect(captures).toBe(2);
    expect(ctx.fakes.browser.closed).toBe(true);
    for (const session of ctx.fakes.browser.sessions) expect(session.closed).toBe(true);
    for (const tab of ctx.fakes.browser.sessions.flatMap((s) => s.tabs)) expect(tab.closed).toBe(true);
    // Storage holds only fully-written artifacts from before the abort.
    for (const [key, value] of ctx.fakes.storage.files) {
      expect(key.length).toBeGreaterThan(0);
      expect(value).toBeTruthy();
    }
  });

  it('storage failure (disk full) on one image: run completes, failure captured per-route', async () => {
    const ctx = makeCtx({ config: cloneConfig() });
    const storage = ctx.fakes.storage;
    const origWrite = storage.writeFile.bind(storage);
    let writes = 0;
    storage.writeFile = async (p, data) => {
      writes++;
      if (writes === 2) throw new Error('ENOSPC: no space left on device');
      return origWrite(p, data);
    };

    let res;
    let threw = false;
    try {
      res = await runScreenshots(ctx);
    } catch {
      threw = true;
    }

    expect(threw).toBe(false); // per-route errors never escape the runner
    expect(res!.failCount).toBeGreaterThanOrEqual(1);
    expect(res!.okCount).toBe(3); // 4 routes, exactly one write failed
    const failed = Object.values(res!.resultsByGroup).flat().filter((r) => !r.ok);
    expect(failed.some((r) => String(r.error).includes('ENOSPC'))).toBe(true);
    expect(ctx.fakes.browser.closed).toBe(true);
  });

  it('failing jobs free their slot: every task completes failed and the queue drains', async () => {
    const queue = new JobQueue({ concurrency: 1 });
    const handles = [1, 2, 3].map((i) =>
      queue.enqueue({
        id: `failing-${i}`,
        run: async () => {
          throw new Error(`fail ${i}`);
        },
      }),
    );

    for (const handle of handles) {
      for (let i = 0; i < 500 && !['finished', 'failed', 'stopped'].includes(handle.state); i++) {
        await sleep(2);
      }
    }
    await queue.waitIdle();

    expect(handles.every((h) => h.state === 'failed')).toBe(true);
    expect(handles.map((h) => h.error)).toEqual(['fail 1', 'fail 2', 'fail 3']);
  });

  it('video finalize failure: groups still complete, video list empty, run finishes', async () => {
    const cfg = cloneConfig();
    cfg.video = { enabled: true, size: { width: 1280, height: 720 } };
    const ctx = makeCtx({ config: cfg });
    ctx.fakes.video.fail = true;

    const res = await runScreenshots(ctx);

    expect(res.videos).toEqual([]);
    expect(ctx.fakes.video.finalized.length).toBe(0);
    // Captures were unaffected by the video flush failure.
    expect(res.okCount).toBe(4);
    expect(res.failCount).toBe(0);
    expect(ctx.fakes.storage.files.has('gallery.html')).toBe(true);
    expect(ctx.fakes.browser.closed).toBe(true);
  });
});
