/**
 * Tenant config store integration tests — test/integration/fileStorage.test.ts
 *
 * Real TenantConfigStore on a temp dir: save/load roundtrip, append-only
 * version snapshots, isCurrent flags, structural diff and revert-as-new-
 * version semantics (history is never rewritten).
 */

import { mkdtemp, rm } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TenantConfigStore } from '../../src/adapters/playwright/fileStorageDriver';

describe('TenantConfigStore (real filesystem)', () => {
  let root: string;
  let store: TenantConfigStore;

  const v1 = {
    tenantId: 'acme',
    projectName: 'Acme Captures',
    baseUrl: 'http://localhost:3000',
    imageType: 'jpeg',
    imageQuality: 92,
  };
  const v2 = { ...v1, imageType: 'png', imageQuality: 100 };

  beforeAll(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'automation-tenants-'));
    store = new TenantConfigStore({ rootDir: root });
  }, 30_000);

  afterAll(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('saves the first version and loads it back unchanged', async () => {
    const saved = await store.save('acme', v1, 'integration-test');
    expect(saved.version).toBe(1);
    expect(saved.previousRaw).toBeNull();

    expect(await store.load('acme')).toEqual(v1);
    expect(await store.readVersion('acme', 1)).toEqual(v1);
    expect(await store.load('no-such-tenant')).toBeNull();
  });

  it('appends v2 without rewriting v1 (append-only history)', async () => {
    const saved = await store.save('acme', v2, 'integration-test');
    expect(saved.version).toBe(2);
    expect(saved.previousRaw).toEqual(v1);

    // Current config and the historical snapshot are both intact.
    expect(await store.load('acme')).toEqual(v2);
    expect(await store.readVersion('acme', 1)).toEqual(v1);
    expect(await store.readVersion('acme', 2)).toEqual(v2);
  });

  it('lists versions with isCurrent only on the latest', async () => {
    const versions = await store.listVersions('acme');
    expect(versions.map((v) => v.version)).toEqual([1, 2]);
    expect(versions.map((v) => v.actor)).toEqual(['integration-test', 'integration-test']);
    expect(versions.map((v) => v.isCurrent)).toEqual([false, true]);
  });

  it('diffs an old version against current with +/- lines', async () => {
    const diff = await store.diff('acme', 1);
    expect(diff).toContain('- imageType: "jpeg"');
    expect(diff).toContain('+ imageType: "png"');
    expect(diff).toContain('- imageQuality: 92');
    expect(diff).toContain('+ imageQuality: 100');

    // Unchanged fields are not part of the diff.
    expect(diff).not.toContain('baseUrl');

    // Unknown versions fail loudly.
    await expect(store.diff('acme', 99)).rejects.toThrow(/Version 99 not found/);
  });

  it('revert re-saves the old content as a NEW version (append-only)', async () => {
    const reverted = await store.revert('acme', 1, 'integration-test');
    expect(reverted.version).toBe(3);

    // The current config now equals v1's content…
    expect(await store.load('acme')).toEqual(v1);
    // …but v2's snapshot still exists — history was never rewritten.
    expect(await store.readVersion('acme', 2)).toEqual(v2);
    expect(await store.readVersion('acme', 3)).toEqual(v1);

    const versions = await store.listVersions('acme');
    expect(versions.map((v) => v.version)).toEqual([1, 2, 3]);
    expect(versions.map((v) => v.isCurrent)).toEqual([false, false, true]);

    // Diffing v2 against the (reverted) current flips the field back.
    const diff = await store.diff('acme', 2);
    expect(diff).toContain('- imageType: "png"');
    expect(diff).toContain('+ imageType: "jpeg"');
  });

  it('sanitizes tenant ids and keeps tenants isolated', async () => {
    await expect(store.save('', v1, 'integration-test')).rejects.toThrow(/Invalid tenant id/);

    await store.save('other.tenant-01', { hello: 'world' }, 'integration-test');
    expect(await store.load('other.tenant-01')).toEqual({ hello: 'world' });
    expect(await store.load('acme')).toEqual(v1);
    expect(await store.listVersions('other.tenant-01')).toHaveLength(1);
  });
});
