/**
 * Signed JWT license validation with offline grace (src/platform/licenseClient.ts)
 *
 * PLATFORM LAYER RULE: never imports electron. Uses only `node:crypto`.
 * Supports RS256 (public key PEM) and HS256 (shared secret) tokens, plus a
 * signed-token helper for tests/dev license generation.
 *
 * Grace semantics: an expired license stays state 'expired' but reports
 * `graceDaysLeft` while `now <= exp + graceDays`.
 */
import { createHmac, createSign, createVerify, timingSafeEqual } from 'node:crypto';

export type LicenseState = 'valid' | 'expiring' | 'expired' | 'unlicensed';

export interface LicenseStatus {
  state: LicenseState;
  licensee?: string;
  expiresAt?: string;
  graceDaysLeft?: number;
}

export interface LicensePayload {
  lic?: string;
  sub?: string;
  licensee?: string;
  iat?: number;
  exp?: number;
  [k: string]: unknown;
}

export interface LicenseClientOptions {
  /** RSA public key PEM for RS256 verification. */
  publicKeyPem?: string;
  /** Shared secret for HS256 verification (fallback). */
  sharedSecret?: string;
  /** Offline grace window in days after expiry. Default 14. */
  graceDays?: number;
}

const MS_PER_DAY = 86_400_000;
/** An 'expiring' license has less than this remaining. */
const EXPIRING_WINDOW_MS = 14 * MS_PER_DAY;

function base64UrlToJson(segment: string): unknown {
  try {
    return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8')) as unknown;
  } catch {
    return undefined;
  }
}

function asRecord(v: unknown): Record<string, unknown> | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  return v as Record<string, unknown>;
}

/**
 * Offline license validator. Invalid signature, malformed token, unknown
 * algorithm or missing keys all fail closed to 'unlicensed'.
 */
export class LicenseClient {
  #publicKeyPem?: string;
  #sharedSecret?: string;
  #graceDays: number;

  constructor(opts: LicenseClientOptions = {}) {
    this.#publicKeyPem = opts.publicKeyPem?.trim() ? opts.publicKeyPem : undefined;
    this.#sharedSecret = opts.sharedSecret?.trim() ? opts.sharedSecret : undefined;
    this.#graceDays = opts.graceDays ?? 14;
  }

  /** Verify header/payload/signature; returns the payload when valid. */
  #verify(token: string): LicensePayload | null {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [headSeg, payloadSeg, sigSeg] = parts as [string, string, string];
    if (!headSeg || !payloadSeg || !sigSeg) return null;

    const header = asRecord(base64UrlToJson(headSeg));
    const alg = typeof header?.alg === 'string' ? header.alg : undefined;
    const data = `${headSeg}.${payloadSeg}`;

    let signatureOk = false;
    if (alg === 'RS256' && this.#publicKeyPem) {
      try {
        signatureOk = createVerify('RSA-SHA256').update(data).verify(this.#publicKeyPem, Buffer.from(sigSeg, 'base64url'));
      } catch {
        signatureOk = false;
      }
    } else if (alg === 'HS256' && this.#sharedSecret) {
      try {
        const expected = createHmac('sha256', this.#sharedSecret).update(data).digest();
        const given = Buffer.from(sigSeg, 'base64url');
        signatureOk = given.length === expected.length && timingSafeEqual(given, expected);
      } catch {
        signatureOk = false;
      }
    }
    if (!signatureOk) return null;

    const payload = asRecord(base64UrlToJson(payloadSeg));
    return payload ? (payload as LicensePayload) : null;
  }

  /** Validate a (possibly null) token at `now`; never throws. */
  validate(token: string | null, now: Date = new Date()): LicenseStatus {
    if (!token || token.trim().length === 0) return { state: 'unlicensed' };
    const payload = this.#verify(token.trim());
    if (!payload) return { state: 'unlicensed' };

    const licensee =
      typeof payload.licensee === 'string' && payload.licensee
        ? payload.licensee
        : typeof payload.sub === 'string' && payload.sub
          ? payload.sub
          : undefined;

    const exp = typeof payload.exp === 'number' && Number.isFinite(payload.exp) ? payload.exp : undefined;
    if (exp === undefined) {
      // No expiry claim: treat as a perpetual license for this licensee.
      return { state: 'valid', licensee };
    }

    const expMs = exp * 1000;
    const expiresAt = new Date(expMs).toISOString();
    const nowMs = now.getTime();

    if (nowMs > expMs) {
      const graceMs = this.#graceDays * MS_PER_DAY;
      if (nowMs <= expMs + graceMs) {
        const graceDaysLeft = Math.ceil((expMs + graceMs - nowMs) / MS_PER_DAY);
        return { state: 'expired', licensee, expiresAt, graceDaysLeft };
      }
      return { state: 'expired', licensee, expiresAt };
    }
    if (expMs - nowMs < EXPIRING_WINDOW_MS) {
      return { state: 'expiring', licensee, expiresAt };
    }
    return { state: 'valid', licensee, expiresAt };
  }
}

/** base64url-encode a JSON value without padding. */
function encodeSegment(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

/**
 * Sign a license payload — helper for tests and dev license generation.
 * RS256 signs with a private key PEM; HS256 with the shared secret.
 */
export function signLicenseToken(payload: object, secretOrPrivatePem: string, alg: 'HS256' | 'RS256'): string {
  const input = `${encodeSegment({ alg, typ: 'JWT' })}.${encodeSegment(payload)}`;
  const signature =
    alg === 'RS256'
      ? createSign('RSA-SHA256').update(input).sign(secretOrPrivatePem, 'base64url')
      : createHmac('sha256', secretOrPrivatePem).update(input).digest('base64url');
  return `${input}.${signature}`;
}
