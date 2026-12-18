import { describe, expect, it } from 'vitest';
import {
  applyTemplate,
  getByPath,
  joinRel,
  retryWithBackoff,
  singularize,
  sleep,
} from '../../src/core/util';

describe('joinRel', () => {
  it('collapses and normalizes segments', () => {
    expect(joinRel('a', 'b', 'c')).toBe('a/b/c');
    expect(joinRel('a/', '/b/', 'c')).toBe('a/b/c');
    expect(joinRel('a\\b', 'c')).toBe('a/b/c');
    // Leading/trailing slashes (and backslashes) are stripped per segment;
    // interior duplicate slashes are collapsed so the result is normalized.
    expect(joinRel('/lead/', 'mid//dbl', 'trail/')).toBe('lead/mid/dbl/trail');
  });

  it('drops empty, undefined and null segments', () => {
    expect(joinRel('a', '', undefined, null, 'b')).toBe('a/b');
    expect(joinRel('', undefined, null)).toBe('');
    expect(joinRel('/', '/')).toBe('');
    expect(joinRel()).toBe('');
  });
});

describe('getByPath', () => {
  it('reads deep dotted paths', () => {
    const obj = { a: { b: { c: 7 } }, list: [{ id: 5 }] };
    expect(getByPath(obj, 'a.b.c')).toBe(7);
    expect(getByPath(obj, 'list.0.id')).toBe(5);
  });

  it('returns undefined for missing paths / nullish inputs', () => {
    expect(getByPath({ a: 1 }, 'x.y')).toBeUndefined();
    expect(getByPath({ a: { b: 1 } }, 'a.z.b')).toBeUndefined();
    expect(getByPath(null, 'a')).toBeUndefined();
    expect(getByPath({ a: 1 }, undefined)).toBeUndefined();
    expect(getByPath(undefined, undefined)).toBeUndefined();
  });
});

describe('applyTemplate', () => {
  it('replaces {{ts}}, {{rand}} and {{iso}} on nested objects and arrays', () => {
    const ts = 1737000000000;
    const out = applyTemplate(
      { name: 'x-{{ts}}', nested: { when: '{{iso}}', tags: ['{{rand}}'] }, keep: 5 },
      ts,
    );
    expect(out.name).toBe(`x-${ts}`);
    expect((out as any).nested.when).toBe(new Date(ts).toISOString());
    expect((out as any).nested.tags[0]).toMatch(/^\d{6}$/);
    expect((out as any).keep).toBe(5);
  });

  it('leaves non-template strings untouched', () => {
    expect(applyTemplate({ s: 'plain value' }, 1)).toEqual({ s: 'plain value' });
  });

  it('produces different output for different ts values', () => {
    const a = applyTemplate({ name: 'Test Cat {{ts}}' }, 1000);
    const b = applyTemplate({ name: 'Test Cat {{ts}}' }, 2000);
    expect((a as any).name).not.toBe((b as any).name);
  });
});

describe('singularize', () => {
  it('singularizes common plural resource names', () => {
    expect(singularize('categories')).toBe('category');
    expect(singularize('users')).toBe('user');
    expect(singularize('items')).toBe('item');
    expect(singularize('user')).toBe('user');
    expect(singularize('')).toBe('');
  });
});

describe('retryWithBackoff', () => {
  it('succeeds after transient failures and counts attempts', async () => {
    let attempts = 0;
    const onRetry: Array<{ attempt: number; delayMs: number }> = [];
    const result = await retryWithBackoff(
      async () => {
        attempts++;
        if (attempts < 3) throw new Error(`boom ${attempts}`);
        return 'ok';
      },
      { retries: 3, baseMs: 1, maxMs: 8, onRetry: (attempt, _err, delayMs) => onRetry.push({ attempt, delayMs }) },
    );
    expect(result).toBe('ok');
    expect(attempts).toBe(3);
    expect(onRetry.map((r) => r.attempt)).toEqual([1, 2]);
  });

  it('throws the last error after retries are exhausted', async () => {
    let attempts = 0;
    await expect(
      retryWithBackoff(
        async () => {
          attempts++;
          throw new Error('always fails');
        },
        { retries: 2, baseMs: 1, maxMs: 8 },
      ),
    ).rejects.toThrow('always fails');
    expect(attempts).toBe(3); // initial attempt + 2 retries
  });

  it('respects maxMs for the computed backoff delays', async () => {
    const delays: number[] = [];
    let attempts = 0;
    await expect(
      retryWithBackoff(
        async () => {
          attempts++;
          throw new Error('nope');
        },
        {
          retries: 5,
          baseMs: 1000, // would explode past maxMs without clamping
          maxMs: 12,
          onRetry: (_a, _e, d) => delays.push(d),
        },
      ),
    ).rejects.toThrow('nope');
    expect(attempts).toBe(6);
    expect(delays.length).toBe(5);
    for (const d of delays) expect(d).toBeLessThanOrEqual(12);
  });

  it('returns immediately when the first attempt succeeds', async () => {
    const onRetryCalls: number[] = [];
    const result = await retryWithBackoff(async () => 'first-try', {
      retries: 3,
      onRetry: () => onRetryCalls.push(1),
    });
    expect(result).toBe('first-try');
    expect(onRetryCalls.length).toBe(0);
  });
});

describe('sleep', () => {
  it('resolves after roughly the requested delay', async () => {
    const start = Date.now();
    await sleep(30);
    const elapsed = Date.now() - start;
    expect(elapsed).toBeGreaterThanOrEqual(20);
    expect(elapsed).toBeLessThan(2000);
  });
});
