import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import {
  PolicyEngine,
  PolicyViolationError,
  hostMatches,
  loadPolicy,
  verifyPolicySignature,
} from '../../src/security/policyEngine';
import type { PolicyDocument } from '../../src/security/policyEngine';

const tmpDirs: string[] = [];
function freshDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'policy-'));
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

const doc = (allow: string[], deny?: string[]): PolicyDocument => ({
  version: 1,
  domains: deny ? { allow, deny } : { allow },
});

describe('hostMatches', () => {
  it('matches exact hosts', () => {
    expect(hostMatches('example.com', 'example.com')).toBe(true);
    expect(hostMatches('example.com', 'other.com')).toBe(false);
  });

  it('wildcard covers subdomains but not the bare domain', () => {
    expect(hostMatches('sub.example.com', '*.example.com')).toBe(true);
    expect(hostMatches('deep.sub.example.com', '*.example.com')).toBe(true);
    expect(hostMatches('example.com', '*.example.com')).toBe(false);
  });

  it('ignores the host-side port suffix', () => {
    expect(hostMatches('localhost:3000', 'localhost')).toBe(true);
    expect(hostMatches('sub.example.com:8443', '*.example.com')).toBe(true);
    expect(hostMatches('sub.example.com:8443', 'sub.example.com')).toBe(true);
  });

  it('is case-insensitive', () => {
    expect(hostMatches('EXAMPLE.com', 'example.com')).toBe(true);
  });
});

describe('PolicyEngine.urlAllowed', () => {
  const engine = new PolicyEngine(doc(['localhost', '*.corp.example.com']));

  it('allows hosts on the allow list', () => {
    expect(engine.urlAllowed('http://localhost:3000/x').allowed).toBe(true);
    expect(engine.urlAllowed('https://api.corp.example.com/v').allowed).toBe(true);
  });

  it('denies unknown and bare-wildcard hosts (fail closed)', () => {
    expect(engine.urlAllowed('https://evil.com').allowed).toBe(false);
    expect(engine.urlAllowed('https://corp.example.com').allowed).toBe(false);
  });

  it('deny list overrides the allow list', () => {
    const denyEngine = new PolicyEngine(doc(['evil.com'], ['evil.com']));
    expect(denyEngine.urlAllowed('https://evil.com/path').allowed).toBe(false);
  });
});

describe('PolicyEngine fail-closed semantics', () => {
  it('assertNavigationAllowed throws PolicyViolationError with the domain', () => {
    const engine = new PolicyEngine(doc(['localhost']));
    let err: unknown;
    try {
      engine.assertNavigationAllowed('https://evil.com/x');
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(PolicyViolationError);
    expect((err as PolicyViolationError).domain).toBe('evil.com');
    expect((err as Error).message.length).toBeGreaterThan(0);
    // Allowed URL does not throw.
    expect(() => engine.assertNavigationAllowed('http://localhost/y')).not.toThrow();
  });

  it('null policy, non-strict (dev) allows any URL', () => {
    const engine = new PolicyEngine(null);
    expect(engine.urlAllowed('https://anything.example').allowed).toBe(true);
    expect(() => engine.assertNavigationAllowed('https://anything.example')).not.toThrow();
  });

  it('null policy, strict denies everything', () => {
    const engine = new PolicyEngine(null, { strict: true });
    expect(engine.urlAllowed('https://anything.example').allowed).toBe(false);
    expect(() => engine.assertNavigationAllowed('https://anything.example')).toThrow(PolicyViolationError);
  });
});

describe('loadPolicy', () => {
  it('missing file without requireSignature -> null-policy (dev) engine', () => {
    const engine = loadPolicy(join(tmpdir(), 'definitely-missing-policy.json'));
    expect(engine.policy).toBeNull();
    expect(engine.urlAllowed('https://anything.example').allowed).toBe(true);
  });

  it('missing file with requireSignature throws', () => {
    expect(() =>
      loadPolicy(join(tmpdir(), 'definitely-missing-policy.json'), { requireSignature: true }),
    ).toThrow();
  });

  it('loads a valid policy document', () => {
    const dir = freshDir();
    const file = join(dir, 'policy.json');
    writeFileSync(file, JSON.stringify(doc(['localhost'])));
    const engine = loadPolicy(file);
    expect(engine.policy?.domains.allow).toEqual(['localhost']);
    expect(engine.urlAllowed('http://localhost:1').allowed).toBe(true);
    expect(engine.urlAllowed('https://evil.com').allowed).toBe(false);
  });
});

describe('verifyPolicySignature', () => {
  it('validates a detached ed25519 signature over the file bytes', () => {
    const dir = freshDir();
    const file = join(dir, 'policy.json');
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();

    writeFileSync(file, '{"allow":["localhost"]}');
    const sig = cryptoSign(null, readAll(file), privateKey);
    writeFileSync(`${file}.sig`, sig.toString('base64'));

    expect(verifyPolicySignature(file, pubPem)).toEqual({ signed: true, valid: true });
  });

  it('fails for a tampered policy file', () => {
    const dir = freshDir();
    const file = join(dir, 'policy.json');
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();

    writeFileSync(file, '{"allow":["localhost"]}');
    writeFileSync(`${file}.sig`, cryptoSign(null, readAll(file), privateKey).toString('base64'));

    writeFileSync(file, '{"allow":["evil.com"]}'); // tampered after signing
    const result = verifyPolicySignature(file, pubPem);
    expect(result.signed).toBe(true);
    expect(result.valid).toBe(false);
  });

  it('reports unsigned when the .sig file is absent or no key is given', () => {
    const dir = freshDir();
    const file = join(dir, 'policy.json');
    writeFileSync(file, '{"allow":["localhost"]}');
    expect(verifyPolicySignature(file, null).signed).toBe(false);
    const { publicKey } = generateKeyPairSync('ed25519');
    expect(verifyPolicySignature(file, publicKey.export({ type: 'spki', format: 'pem' }).toString()).signed).toBe(
      false,
    );
  });
});

function readAll(file: string): Buffer {
  return readFileSync(file);
}
