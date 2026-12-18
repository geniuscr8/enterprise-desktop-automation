/**
 * Signed organization-level policy engine (src/security/policyEngine.ts)
 *
 * A PolicyDocument constrains navigation domains, capture, concurrency and
 * RBAC role→permission mappings. Loading supports an ed25519 / rsa-sha256
 * detached signature (`<policyPath>.sig`, base64) over the exact file bytes;
 * `requireSignature` makes unsigned or tampered policies refuse to load.
 *
 * Fail-closed semantics: with a policy loaded, any host not explicitly
 * allowed is blocked (deny list wins). With no policy, navigation is allowed
 * only in non-strict (dev) mode.
 */

import { existsSync, readFileSync } from 'node:fs';
import { createPublicKey, verify as cryptoVerify } from 'node:crypto';
import type { KeyObject } from 'node:crypto';

/** Role name → permission strings (consumed by src/orchestrator/rbac.ts). */
export interface PolicyDocument {
  version: number;
  domains: { allow: string[]; deny?: string[] };
  maxConcurrentBrowsers?: number;
  capture?: { video?: boolean; screenshots?: boolean };
  roles?: Record<string, string[]>;
  maxRuntimeMinutes?: number;
}

/** Thrown by assertNavigationAllowed when a URL is blocked by policy. */
export class PolicyViolationError extends Error {
  /** Host (or raw URL when unparseable) that was denied. */
  constructor(message: string, public domain: string) {
    super(message);
    this.name = 'PolicyViolationError';
  }
}

export interface UrlDecision {
  allowed: boolean;
  reason?: string;
}

export interface CapturePolicy {
  video: boolean;
  screenshots: boolean;
}

/**
 * Host rule matcher: exact host match, or leading wildcard `*.example.com`
 * which matches subdomains only (NOT the bare `example.com`). Ports are
 * ignored. Comparison is case-insensitive.
 */
/** Drop an explicit `:port` suffix, preserving bare IPv6 literals. */
function stripPort(value: string): string {
  if (value.startsWith('[')) {
    // Bracketed IPv6: [::1] or [::1]:8080
    return value.replace(/^(\[[^\]]+\])(?::\d+)?$/, '$1');
  }
  const idx = value.lastIndexOf(':');
  if (idx > 0 && /^\d+$/.test(value.slice(idx + 1)) && !value.slice(0, idx).includes(':')) {
    return value.slice(0, idx);
  }
  return value;
}

export function hostMatches(host: string, rule: string): boolean {
  // Ports are irrelevant to host matching and may appear on either side.
  const h = stripPort(host.toLowerCase().trim());
  const r = stripPort(rule.toLowerCase().trim());
  if (!h || !r) return false;
  if (h === r) return true;
  if (r.startsWith('*.')) {
    const suffix = r.slice(1); // '.example.com'
    return h.endsWith(suffix) && h.length > suffix.length;
  }
  return false;
}

/**
 * Evaluates URLs against a PolicyDocument. Fail-closed whenever a policy is
 * loaded (or `strict` is set without one).
 */
export class PolicyEngine {
  #policy: PolicyDocument | null;
  #strict: boolean;

  constructor(policy: PolicyDocument | null, opts: { strict?: boolean } = {}) {
    this.#policy = policy;
    this.#strict = opts.strict ?? false;
  }

  /** The loaded document, or null in dev mode. */
  get policy(): PolicyDocument | null {
    return this.#policy;
  }

  /** Policy concurrency ceiling, or null when unspecified. */
  get maxConcurrentBrowsers(): number | null {
    return this.#policy?.maxConcurrentBrowsers ?? null;
  }

  /** Capture toggles; capture is permitted when unspecified. */
  get capturePolicy(): CapturePolicy {
    const capture = this.#policy?.capture;
    return { video: capture?.video ?? true, screenshots: capture?.screenshots ?? true };
  }

  /** Decide whether navigation to `url` is permitted (never throws). */
  urlAllowed(url: string): UrlDecision {
    if (!this.#policy) {
      if (this.#strict) return { allowed: false, reason: 'No policy loaded' };
      return { allowed: true };
    }
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return { allowed: false, reason: 'Invalid URL' };
    }
    const host = parsed.hostname.toLowerCase();
    const deny = this.#policy.domains.deny ?? [];
    for (const rule of deny) {
      if (hostMatches(host, rule)) {
        return { allowed: false, reason: `Host denied by policy: ${rule}` };
      }
    }
    for (const rule of this.#policy.domains.allow) {
      if (hostMatches(host, rule)) return { allowed: true };
    }
    // Fail closed: policy present but host not explicitly allowed.
    return { allowed: false, reason: `Host not allowed by policy: ${host}` };
  }

  /** Throws PolicyViolationError when navigation to `url` is blocked. */
  assertNavigationAllowed(url: string): void {
    const decision = this.urlAllowed(url);
    if (decision.allowed) return;
    let domain = url;
    try {
      domain = new URL(url).host;
    } catch {
      // Keep the raw string as the domain for unparseable input.
    }
    throw new PolicyViolationError(decision.reason ?? `Blocked by policy: ${url}`, domain);
  }
}

/**
 * Verify the detached signature at `<policyPath>.sig` (base64) over the exact
 * policy file bytes. ed25519 keys are verified raw; RSA keys use sha256.
 *  - no `.sig` file or no key  → { signed: false, valid: false }
 *  - signature present + valid → { signed: true, valid: true }
 *  - signature present + bad   → { signed: true, valid: false } (refuse load)
 */
export function verifyPolicySignature(
  policyPath: string,
  publicKeyPem: string | null
): { signed: boolean; valid: boolean } {
  const sigPath = `${policyPath}.sig`;
  if (!publicKeyPem || !existsSync(sigPath)) return { signed: false, valid: false };

  let signature: Buffer;
  let data: Buffer;
  try {
    signature = Buffer.from(readFileSync(sigPath, 'utf8').trim(), 'base64');
    data = readFileSync(policyPath);
  } catch {
    return { signed: false, valid: false };
  }

  let key: KeyObject;
  try {
    key = createPublicKey(publicKeyPem);
  } catch {
    // A supplied key we cannot parse must never validate a signature.
    return { signed: true, valid: false };
  }

  try {
    const ok =
      key.asymmetricKeyType === 'ed25519'
        ? cryptoVerify(null, data, key, signature)
        : cryptoVerify('sha256', data, key, signature);
    return { signed: true, valid: ok };
  } catch {
    return { signed: true, valid: false };
  }
}

/**
 * Load a policy JSON file into a PolicyEngine. Missing file without
 * `requireSignature` → PolicyEngine(null) (dev mode). With
 * `requireSignature`, a missing/invalid signature refuses to load.
 * Never logs anything (policies may be sensitive).
 */
export function loadPolicy(
  policyPath: string,
  opts: { publicKeyPem?: string | null; requireSignature?: boolean } = {}
): PolicyEngine {
  let raw: string;
  try {
    raw = readFileSync(policyPath, 'utf8');
  } catch {
    if (opts.requireSignature) throw new Error('Policy signature missing or invalid');
    return new PolicyEngine(null);
  }

  if (opts.requireSignature) {
    const { signed, valid } = verifyPolicySignature(policyPath, opts.publicKeyPem ?? null);
    if (!signed || !valid) throw new Error('Policy signature missing or invalid');
  }

  let doc: PolicyDocument;
  try {
    doc = JSON.parse(raw) as PolicyDocument;
  } catch {
    throw new Error('Failed to parse policy file');
  }
  return new PolicyEngine(doc);
}
