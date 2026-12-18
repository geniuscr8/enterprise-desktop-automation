import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { LicenseClient, signLicenseToken } from '../../src/platform/licenseClient';

const BASE_MS = 1737000000000; // fixed epoch for deterministic time travel
const DAY_S = 86_400;
const DAY_MS = 86_400_000;
const HS_SECRET = 'license-shared-secret-123';

function hsToken(payload: Record<string, unknown>): string {
  return signLicenseToken(payload, HS_SECRET, 'HS256');
}

describe('signLicenseToken + LicenseClient (HS256)', () => {
  it('roundtrips a valid, far-from-expiry license', () => {
    const client = new LicenseClient({ sharedSecret: HS_SECRET });
    const token = hsToken({ sub: 'acme-corp', exp: Math.floor(BASE_MS / 1000) + 30 * DAY_S });
    const status = client.validate(token, new Date(BASE_MS));
    expect(status.state).toBe('valid');
    expect(status.licensee).toBe('acme-corp');
    expect(status.expiresAt).toBe(new Date((Math.floor(BASE_MS / 1000) + 30 * DAY_S) * 1000).toISOString());
  });

  it('flags a license inside the 14-day window as expiring', () => {
    const client = new LicenseClient({ sharedSecret: HS_SECRET });
    const token = hsToken({ sub: 'acme', exp: Math.floor(BASE_MS / 1000) + 7 * DAY_S });
    expect(client.validate(token, new Date(BASE_MS)).state).toBe('expiring');
  });

  it('expired within the grace window keeps graceDaysLeft', () => {
    const client = new LicenseClient({ sharedSecret: HS_SECRET }); // graceDays default 14
    const token = hsToken({ sub: 'acme', exp: Math.floor(BASE_MS / 1000) - 3 * DAY_S });
    const status = client.validate(token, new Date(BASE_MS));
    expect(status.state).toBe('expired');
    // ceil((14 - 3) days) = 11 days of grace left.
    expect(status.graceDaysLeft).toBe(11);
  });

  it('expired past the grace window drops graceDaysLeft entirely', () => {
    const client = new LicenseClient({ sharedSecret: HS_SECRET });
    const token = hsToken({ sub: 'acme', exp: Math.floor(BASE_MS / 1000) - 20 * DAY_S });
    const status = client.validate(token, new Date(BASE_MS));
    expect(status.state).toBe('expired');
    expect(status.graceDaysLeft).toBeUndefined();
  });

  it('honors a custom grace window', () => {
    const client = new LicenseClient({ sharedSecret: HS_SECRET, graceDays: 30 });
    const token = hsToken({ sub: 'acme', exp: Math.floor(BASE_MS / 1000) - 20 * DAY_S });
    const status = client.validate(token, new Date(BASE_MS));
    expect(status.state).toBe('expired');
    expect(status.graceDaysLeft).toBe(10); // 30 - 20
  });

  it('a license without exp is treated as perpetual', () => {
    const client = new LicenseClient({ sharedSecret: HS_SECRET });
    const token = hsToken({ sub: 'forever-co' });
    expect(client.validate(token, new Date(BASE_MS)).state).toBe('valid');
  });
});

describe('LicenseClient fail-closed states', () => {
  const client = new LicenseClient({ sharedSecret: HS_SECRET });

  it('garbage, malformed and null tokens are unlicensed', () => {
    expect(client.validate('garbage-token').state).toBe('unlicensed');
    expect(client.validate('a.b').state).toBe('unlicensed');
    expect(client.validate('').state).toBe('unlicensed');
    expect(client.validate(null).state).toBe('unlicensed');
  });

  it('a tampered payload fails the signature check', () => {
    const token = hsToken({ sub: 'acme', exp: Math.floor(BASE_MS / 1000) + 30 * DAY_S });
    const [head, , sig] = token.split('.');
    const forgedPayload = Buffer.from(JSON.stringify({ sub: 'mallory', exp: 9999999999 })).toString('base64url');
    expect(client.validate(`${head}.${forgedPayload}.${sig}`, new Date(BASE_MS)).state).toBe('unlicensed');
  });

  it('a signature made with the wrong secret is unlicensed', () => {
    const wrongKeyToken = signLicenseToken({ sub: 'acme', exp: Math.floor(BASE_MS / 1000) + 30 * DAY_S }, 'other-secret', 'HS256');
    expect(client.validate(wrongKeyToken, new Date(BASE_MS)).state).toBe('unlicensed');
  });

  it('an HS256 token is rejected when the client has no shared secret', () => {
    const hsOnly = new LicenseClient({}); // no sharedSecret, no public key
    const token = hsToken({ sub: 'acme' });
    expect(hsOnly.validate(token).state).toBe('unlicensed');
  });
});

describe('LicenseClient (RS256)', () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();

  it('a private-key-signed token verifies against the public key', () => {
    const client = new LicenseClient({ publicKeyPem: publicPem });
    const token = signLicenseToken(
      { licensee: 'rs256-co', exp: Math.floor(BASE_MS / 1000) + 30 * DAY_S },
      privatePem,
      'RS256',
    );
    const status = client.validate(token, new Date(BASE_MS));
    expect(status.state).toBe('valid');
    expect(status.licensee).toBe('rs256-co');
  });

  it('an RS256 token signed by the wrong key is unlicensed', () => {
    const client = new LicenseClient({ publicKeyPem: publicPem });
    const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const otherPem = other.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const token = signLicenseToken({ sub: 'evil', exp: Math.floor(BASE_MS / 1000) + 30 * DAY_S }, otherPem, 'RS256');
    expect(client.validate(token, new Date(BASE_MS)).state).toBe('unlicensed');
  });

  it('an RS256 token is rejected by an HS256-only client', () => {
    const hsOnly = new LicenseClient({ sharedSecret: HS_SECRET });
    const token = signLicenseToken({ sub: 'acme' }, privatePem, 'RS256');
    expect(hsOnly.validate(token).state).toBe('unlicensed');
  });
});
