import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  InMemorySecretsStore,
  SafeStorageSecretsStore,
  createSecretResolver,
} from '../../src/security/secretsStore';
import type { SafeStorageAdapter } from '../../src/security/secretsStore';

function makeAdapter(available = true): SafeStorageAdapter {
  // Fake crypto that actually transforms: 'enc:<base64(plain)>' — so the
  // "no plaintext on disk" assertion below is meaningful.
  return {
    isEncryptionAvailable: () => available,
    encryptString: (plain: string) =>
      Buffer.from(`enc:${Buffer.from(plain, 'utf8').toString('base64')}`, 'utf8'),
    decryptString: (blob: Buffer) => {
      const text = Buffer.from(blob).toString('utf8');
      if (!text.startsWith('enc:')) throw new Error('corrupt blob');
      return Buffer.from(text.slice(4), 'base64').toString('utf8');
    },
  };
}

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(p));
    else out.push(p);
  }
  return out;
}

const tmpDirs: string[] = [];
function freshDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'secrets-'));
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

describe('InMemorySecretsStore', () => {
  it('set / resolve / delete roundtrip per tenant', () => {
    const store = new InMemorySecretsStore();
    store.setSecret('tenant-a', 'API_KEY', 'value-1');
    store.setSecret('tenant-b', 'API_KEY', 'value-2');
    expect(store.resolveSecret('tenant-a', 'API_KEY')).toBe('value-1');
    expect(store.resolveSecret('tenant-b', 'API_KEY')).toBe('value-2');

    store.deleteSecret('tenant-a', 'API_KEY');
    expect(store.resolveSecret('tenant-a', 'API_KEY')).toBeNull();
    expect(store.resolveSecret('tenant-b', 'API_KEY')).toBe('value-2');
  });

  it('missing secrets resolve to null (never throw)', () => {
    const store = new InMemorySecretsStore();
    expect(store.resolveSecret('nope', 'NOPE')).toBeNull();
  });

  it('status reports configured vs missing keys', () => {
    const store = new InMemorySecretsStore();
    store.setSecret('tenant-a', 'ADMIN_EMAIL', 'a@b.c');
    store.setSecret('tenant-a', 'ADMIN_PASSWORD', 'pw');
    const status = store.status('tenant-a', ['ADMIN_EMAIL', 'ADMIN_PASSWORD', 'MISSING_TOKEN']);
    expect(status.configured.sort()).toEqual(['ADMIN_EMAIL', 'ADMIN_PASSWORD']);
    expect(status.missing).toEqual(['MISSING_TOKEN']);
  });

  it('createSecretResolver binds a store to one tenant', () => {
    const store = new InMemorySecretsStore();
    store.setSecret('t1', 'K', 'v');
    const resolver = createSecretResolver(store, 't1');
    expect(resolver('K')).toBe('v');
    expect(resolver('unknown')).toBeNull();
  });
});

describe('SafeStorageSecretsStore', () => {
  it('roundtrips through the injected crypto and keeps plaintext off disk', () => {
    const dir = freshDir();
    const store = new SafeStorageSecretsStore({ baseDir: dir, ...makeAdapter() });

    store.setSecret('tenant-a', 'TOKEN', 's3cret-value');
    expect(store.resolveSecret('tenant-a', 'TOKEN')).toBe('s3cret-value');

    // Blob on disk is encrypted: prefix from the fake crypto, no plaintext.
    const blobPath = join(dir, 'tenant-a', 'TOKEN.bin');
    const blob = readFileSync(blobPath, 'utf8');
    expect(blob.startsWith('enc:')).toBe(true);
    expect(blob).not.toContain('s3cret-value');
  });

  it('setSecret throws when encryption is unavailable and writes no plaintext file', () => {
    const dir = freshDir();
    const store = new SafeStorageSecretsStore({ baseDir: dir, ...makeAdapter(false) });

    expect(() => store.setSecret('tenant-a', 'TOKEN', 'plain-danger')).toThrow(/not available/i);
    const written = walkFiles(dir);
    expect(written.length).toBe(0);
    expect(store.resolveSecret('tenant-a', 'TOKEN')).toBeNull();
  });

  it('corrupted blob -> resolve throws the generic decryption error', () => {
    const dir = freshDir();
    const store = new SafeStorageSecretsStore({ baseDir: dir, ...makeAdapter() });
    store.setSecret('tenant-a', 'TOKEN', 's3cret-value');

    // Tamper with the encrypted blob directly on disk.
    writeFileSync(join(dir, 'tenant-a', 'TOKEN.bin'), Buffer.from('not-a-valid-blob'));

    expect(() => store.resolveSecret('tenant-a', 'TOKEN')).toThrow('Failed to decrypt secret');
  });

  it('rejects path traversal in tenant and key identifiers', () => {
    const dir = freshDir();
    const store = new SafeStorageSecretsStore({ baseDir: dir, ...makeAdapter() });

    expect(() => store.setSecret('../x', 'TOKEN', 'v')).toThrow();
    expect(() => store.resolveSecret('../x', 'TOKEN')).toThrow();
    expect(() => store.setSecret('tenant-a', 'sub/key', 'v')).toThrow();
    expect(() => store.setSecret('..', 'TOKEN', 'v')).toThrow();
    // Nothing escaped the baseDir.
    expect(walkFiles(dir).filter((f) => !f.startsWith(dir)).length).toBe(0);
  });

  it('deleteSecret removes the blob; status reflects presence', () => {
    const dir = freshDir();
    const store = new SafeStorageSecretsStore({ baseDir: dir, ...makeAdapter() });
    store.setSecret('tenant-a', 'TOKEN', 's3cret-value');

    expect(store.status('tenant-a', ['TOKEN']).configured).toEqual(['TOKEN']);
    store.deleteSecret('tenant-a', 'TOKEN');
    expect(store.resolveSecret('tenant-a', 'TOKEN')).toBeNull();
    expect(store.status('tenant-a', ['TOKEN']).missing).toEqual(['TOKEN']);
  });
});
