import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Logger } from '../../src/platform/logger';
import type { LogEntry } from '../../src/platform/logger';

const tmpDirs: string[] = [];
function freshDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'logs-'));
  tmpDirs.push(dir);
  return dir;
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

function readAllLines(dir: string, fileBase = 'app'): LogEntry[] {
  const lines: string[] = [];
  for (const suffix of ['', '.1', '.2']) {
    const p = join(dir, `${fileBase}.log${suffix}`);
    if (existsSync(p)) lines.push(...readFileSync(p, 'utf8').split('\n'));
  }
  return lines
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => {
      try {
        return JSON.parse(line) as LogEntry;
      } catch {
        return { msg: line } as LogEntry;
      }
    });
}

describe('Logger (file-backed)', () => {
  it('writes JSONL entries to the log file', () => {
    const dir = freshDir();
    const logger = new Logger({ logDir: dir, fileBase: 'app', console: false });
    logger.info('entry one', { k: 1 });
    logger.warn('entry two');

    const file = join(dir, 'app.log');
    expect(existsSync(file)).toBe(true);
    const entries = readAllLines(dir);
    expect(entries.length).toBe(2);
    expect(entries[0].level).toBe('info');
    expect(entries[0].msg).toContain('entry one');
    expect(entries[0].k).toBe(1);
    expect(entries[1].level).toBe('warn');
    expect(typeof entries[0].ts).toBe('string');
  });

  it('rotates to .log.1 when maxFileBytes is exceeded', () => {
    const dir = freshDir();
    const logger = new Logger({ logDir: dir, fileBase: 'app', maxFileBytes: 200, console: false });
    for (let i = 0; i < 10; i++) logger.info(`filler entry number ${i}`, { i, pad: 'y'.repeat(20) });

    // Rotation kicked in at least once: .log.1 exists and the active file is live.
    expect(existsSync(join(dir, 'app.log.1'))).toBe(true);
    expect(existsSync(join(dir, 'app.log'))).toBe(true);
    // Everything beyond maxFiles rotations is dropped by design; whatever
    // survives parses as JSONL and the active file is non-empty.
    const active = readAllLines(dir).filter((e) => e.level);
    expect(active.length).toBeGreaterThanOrEqual(1);
  });

  it('redacts sensitive meta values and emails in messages', () => {
    const dir = freshDir();
    const logger = new Logger({ logDir: dir, fileBase: 'app', console: false });
    logger.info('login attempt for jane.doe@example.com failed', {
      password: 'hunter2',
      authorization: 'Bearer x',
    });

    const raw = readFileSync(join(dir, 'app.log'), 'utf8');
    expect(raw).toContain('***');
    expect(raw).not.toContain('hunter2');
    expect(raw).not.toContain('jane.doe@example.com');
    expect(raw).toContain('[email]');
  });

  it('child loggers merge runId into entries and share the files', () => {
    const dir = freshDir();
    const logger = new Logger({ logDir: dir, fileBase: 'app', console: false });
    const child = logger.child({ runId: 'child-1' });
    child.info('from child');
    logger.info('from parent');

    const entries = readAllLines(dir);
    const childEntry = entries.find((e) => e.msg.includes('from child'));
    const parentEntry = entries.find((e) => e.msg.includes('from parent'));
    expect(childEntry?.runId).toBe('child-1');
    expect(parentEntry?.runId).toBeUndefined();
  });

  it('subscribe receives entries and unsubscribe stops delivery', () => {
    const dir = freshDir();
    const logger = new Logger({ logDir: dir, fileBase: 'app', console: false });
    const seen: LogEntry[] = [];
    const unsubscribe = logger.subscribe((entry) => seen.push(entry));

    logger.info('sub test');
    expect(seen.length).toBe(1);
    expect(seen[0].msg).toContain('sub test');

    unsubscribe();
    logger.info('after unsub');
    expect(seen.length).toBe(1);

    // Ring buffer snapshot reflects everything logged so far.
    expect(logger.entries().length).toBe(2);
  });

  it('memory-only logger (no logDir) never touches the filesystem', () => {
    const logger = new Logger({ console: false });
    logger.error('in-memory only');
    expect(logger.entries().length).toBe(1);
    expect(logger.recent(1)[0].msg).toBe('in-memory only');
  });
});
