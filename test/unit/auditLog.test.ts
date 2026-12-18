import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AuditLogger, computeEntryHash } from '../../src/security/auditLog';
import type { AuditEntry } from '../../src/security/auditLog';

const tmpDirs: string[] = [];
function freshFile(name = 'audit.jsonl'): string {
  const dir = mkdtempSync(join(tmpdir(), 'audit-'));
  tmpDirs.push(dir);
  return join(dir, name);
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('AuditLogger', () => {
  it('appends entries with incrementing seq and a prevHash chain; verify() passes', () => {
    const file = freshFile();
    const log = new AuditLogger({ file });

    const e0 = log.append('run.start', 'run-1', { mode: 'screenshots' });
    const e1 = log.append('run.finish', 'run-1', { ok: true });
    const e2 = log.append('config.save', 'tenant-a');

    expect([e0.seq, e1.seq, e2.seq]).toEqual([0, 1, 2]);
    expect(e0.prevHash).toBe('GENESIS');
    expect(e1.prevHash).toBe(e0.hash);
    expect(e2.prevHash).toBe(e1.hash);
    for (const e of [e0, e1, e2]) {
      expect(e.hash).toMatch(/^[0-9a-f]{64}$/);
      expect(e.ts).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    }

    const verification = log.verify();
    expect(verification.ok).toBe(true);
    expect(verification.entries).toBe(3);
    expect(verification.brokenAtSeq).toBeUndefined();

    // entries() reads back the same chain.
    const entries = log.entries();
    expect(entries.length).toBe(3);
    expect(entries.map((e) => e.action)).toEqual(['run.start', 'run.finish', 'config.save']);
  });

  it('detects a tampered line: verify() fails at the modified seq', async () => {
    const file = freshFile();
    const log = new AuditLogger({ file });
    log.append('one', 't', { value: 1 });
    const second = log.append('two', 't', { value: 2 });
    log.append('three', 't', { value: 3 });

    // Rewrite line 2 (index 1) with different details.
    const lines = readFileSync(file, 'utf8').trim().split('\n');
    const tampered = JSON.parse(lines[1]) as AuditEntry;
    tampered.details = { value: 999 };
    lines[1] = JSON.stringify(tampered);
    writeFileSync(file, `${lines.join('\n')}\n`);

    const verification = log.verify();
    expect(verification.ok).toBe(false);
    expect(verification.brokenAtSeq).toBe(second.seq);
  });

  it('entries(sinceIso) filters on the timestamp', async () => {
    const file = freshFile();
    const log = new AuditLogger({ file });
    const before = new Date().toISOString();

    log.append('early', 't');
    await sleep(15);
    const mid = new Date();
    await sleep(15);
    log.append('late', 't');

    // Strictly after the first entry (and its possible same-millisecond ts).
    const afterFirst = new Date(mid.getTime() + 1).toISOString();
    expect(log.entries(before).length).toBe(2);
    expect(log.entries(afterFirst).map((e) => e.action)).toEqual(['late']);
    expect(log.entries('2999-12-31T23:59:59.999Z').length).toBe(0);
  });

  it('exportTo writes the filtered subset as JSONL', async () => {
    const file = freshFile();
    const log = new AuditLogger({ file });
    log.append('keep-1', 't');
    await sleep(15);
    // Cutoff strictly between the first entry and the later two.
    const cutoff = new Date(Date.now() + 5).toISOString();
    await sleep(20); // guarantees the next stamps land after the cutoff
    log.append('drop-me', 't');
    log.append('keep-2', 't');

    const dest = join(tmpDirs[0], 'export.jsonl');
    const result = log.exportTo(dest, cutoff);
    expect(result.entries).toBe(2);
    expect(result.jsonlPath).toBe(dest);

    const exported = readFileSync(dest, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as AuditEntry);
    expect(exported.map((e) => e.action)).toEqual(['drop-me', 'keep-2']);
  });

  it('rotates to <file>.1 when maxFileBytes is exceeded; each file verifies standalone', () => {
    const file = freshFile();
    const log = new AuditLogger({ file, maxFileBytes: 200 });

    for (let i = 0; i < 10; i++) log.append(`action-${i}`, 't', { i, pad: 'x'.repeat(30) });

    expect(existsSync(`${file}.1`)).toBe(true);

    // The chain restarts per file, so a fresh logger on the active file verifies.
    const rotatedView = new AuditLogger({ file });
    expect(rotatedView.verify().ok).toBe(true);
  });

  it('computeEntryHash is deterministic and input-sensitive', () => {
    const base = {
      seq: 3,
      ts: '2026-01-01T00:00:00.000Z',
      actor: 'system',
      action: 'run.start',
      target: 'run-9',
      details: { mode: 'screenshots' },
      prevHash: 'GENESIS',
    };
    const h1 = computeEntryHash(base);
    const h2 = computeEntryHash({ ...base });
    expect(h1).toBe(h2);
    expect(h1).toMatch(/^[0-9a-f]{64}$/);
    expect(h1).not.toBe(computeEntryHash({ ...base, action: 'run.stop' }));
    expect(h1).not.toBe(computeEntryHash({ ...base, details: { mode: 'videos' } }));
  });
});
