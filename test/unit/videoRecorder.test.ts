import { describe, expect, it } from 'vitest';
import { runVideos } from '../../src/core/videoRecorder';
import { cloneConfig, makeCtx } from './helpers/fakes';

describe('runVideos', () => {
  it('records every group unless group.video === false; no images, no gallery', async () => {
    const cfg = cloneConfig();
    cfg.groups!.admin!.video = false; // admin opts out of recording
    const ctx = makeCtx({ config: cfg, envOverrides: { recordVideo: true } });

    const res = await runVideos(ctx);

    // Only public recorded; admin visited without recording.
    expect(res.videos.length).toBe(1);
    expect(res.videos[0].endsWith('public-session.webm')).toBe(true);
    expect(ctx.fakes.video.finalized.length).toBe(1);
    expect(ctx.fakes.video.finalized[0].targetPath.endsWith('public-session.webm')).toBe(true);
    expect(ctx.fakes.video.finalized[0].videoDir).toContain('videos');

    // No image files and no gallery were written.
    const keys = [...ctx.fakes.storage.files.keys()];
    expect(keys.some((k) => /\.(jpg|jpeg|png)$/.test(k))).toBe(false);
    expect(keys.some((k) => k.endsWith('gallery.html'))).toBe(false);
    expect(res.galleryPath).toBeUndefined();

    // Routes were visited (ok with a status) in both groups.
    expect(res.resultsByGroup.public.every((r) => r.ok)).toBe(true);
    expect(res.resultsByGroup.public[0].status).toBe(200);
    expect(res.resultsByGroup.admin.every((r) => r.ok)).toBe(true);
    expect(res.okCount).toBe(4);
    expect(res.failCount).toBe(0);

    // The opted-out group still got a session (without recordVideo).
    expect(ctx.fakes.browser.sessions.length).toBe(2);
    expect(ctx.fakes.browser.sessions[0].opts?.recordVideo).toBeTruthy();
    expect(ctx.fakes.browser.sessions[1].opts?.recordVideo).toBeUndefined();
  });

  it('default: all groups record when video is enabled globally', async () => {
    const cfg = cloneConfig();
    cfg.video = { enabled: true, size: { width: 1280, height: 720 } };
    const ctx = makeCtx({ config: cfg });

    const res = await runVideos(ctx);

    expect(res.videos.length).toBe(2);
    expect(ctx.fakes.video.finalized.length).toBe(2);
    const targets = ctx.fakes.video.finalized.map((f) => f.targetPath);
    expect(targets.some((t) => t.endsWith('public-session.webm'))).toBe(true);
    expect(targets.some((t) => t.endsWith('admin-session.webm'))).toBe(true);
    expect(ctx.fakes.storage.files.size).toBe(0);
  });
});
