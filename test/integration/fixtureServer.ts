/**
 * Integration fixture server — test/integration/fixtureServer.ts
 *
 * A self-contained node:http app that mirrors the pages/APIs the
 * playwright-automations templates expect (login form + cookie session,
 * register form, listing/discovery pages, JSON API with bearer auth) plus
 * a /flaky endpoint for retry & circuit-breaker tests. Runs on 127.0.0.1
 * with an ephemeral port by default.
 *
 * Request tracking for assertions:
 * - `hits`    — request PATHS in order (e.g. "/login", "/items/1")
 * - `methods` — "METHOD /path" entries in order
 * - `lastAuth()` — the most recent Authorization header value seen
 */

import { existsSync } from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { LogSink } from '../../src/core/drivers';

export interface FixtureServer {
  /** Base URL, e.g. "http://127.0.0.1:41234". */
  url: string;
  /** Request paths in arrival order. */
  hits: string[];
  /** "METHOD /path" entries in arrival order. */
  methods: string[];
  /** Most recent Authorization header (undefined when none was sent). */
  lastAuth(): string | undefined;
  /** How many times /flaky has been hit. */
  flakyHits(): number;
  close(): Promise<void>;
}

export const FIXTURE_EMAIL = 'admin@example.test';
export const FIXTURE_PASSWORD = 'secret123';
export const FIXTURE_TOKEN = 'test-token';

// ---------------------------------------------------------------------------
// Browser availability guard (real-browser e2e suites self-skip without one)
// ---------------------------------------------------------------------------

/** Candidate Chromium executables probed when no env override points at one. */
const CHROMIUM_CANDIDATES: readonly string[] = [
  '/data/user/0/com.oc.ide/files/runtime/bin/chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
  '/snap/bin/chromium',
];

/**
 * Resolve a usable Chromium executable for Playwright: PW_EXECUTABLE_PATH or
 * CHROME_PATH when they exist, else the first candidate path that exists.
 * Returns null when no browser is available — e2e suites describe.skip then.
 */
export async function findChromiumExecutable(): Promise<string | null> {
  const fromEnv = process.env.PW_EXECUTABLE_PATH || process.env.CHROME_PATH;
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  for (const candidate of CHROMIUM_CANDIDATES) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Console-backed LogSink that also records every line, so tests can assert
 * on runner output if needed.
 */
export function makeLogSink(prefix = '[test]'): { log: LogSink; lines: string[] } {
  const lines: string[] = [];
  const push = (level: string, msg: string, meta?: Record<string, unknown>): void => {
    const line = `${prefix} ${level}: ${msg}${meta ? ` ${JSON.stringify(meta)}` : ''}`;
    lines.push(line);
    if (level === 'error') console.error(line);
    else if (level === 'warn') console.warn(line);
    else console.log(line);
  };
  return {
    lines,
    log: {
      debug: (msg, meta) => push('debug', msg, meta),
      info: (msg, meta) => push('info', msg, meta),
      warn: (msg, meta) => push('warn', msg, meta),
      error: (msg, meta) => push('error', msg, meta),
    },
  };
}

/** URL- or JSON-encoded POST body → plain object (best effort). */
function parseBody(raw: Buffer, contentType: string | undefined): Record<string, string> {
  const text = raw.toString('utf8');
  if (!text) return {};
  if ((contentType ?? '').includes('application/json')) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          out[k] = v == null ? '' : String(v);
        }
        return out;
      }
    } catch {
      /* fall through to urlencoded */
    }
  }
  const out: Record<string, string> = {};
  for (const [k, v] of new URLSearchParams(text).entries()) out[k] = v;
  return out;
}

const page = (title: string, body: string): string =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`;

/** Build the home page: h1, 20 lazy paragraphs and 3 discovery links. */
function homePage(): string {
  const paragraphs = Array.from({ length: 20 }, (_, i) => `<p class="lazy">Lazy paragraph ${i + 1}</p>`).join('\n');
  const links = [1, 2, 3].map((n) => `<a class="item" href="/items/${n}">Item ${n}</a>`).join('\n');
  return page(
    'Home',
    `<h1>Home</h1>\n${paragraphs}\n<nav>${links}</nav>`
  );
}

const LOGIN_FORM = page(
  'Login',
  `<h1>Sign in</h1>
<form action="/login" method="POST">
  <input id="email" name="email" type="email">
  <input id="password" name="password" type="password">
  <button type="submit">Sign in</button>
</form>`
);

const REGISTER_FORM = page(
  'Register',
  `<h1>Create account</h1>
<form action="/register" method="POST">
  <input id="name" name="name">
  <input id="email" name="email" type="email">
  <input id="password" name="password" type="password">
  <input id="password_confirmation" name="password_confirmation" type="password">
  <button type="submit">Register</button>
</form>`
);

const LISTING_PAGE = page(
  'Listing',
  `<h1>Listing</h1>
${[1, 2, 3].map((n) => `<a class="item" href="/items/${n}">Item ${n}</a>`).join('\n')}`
);

const itemPage = (n: number): string => page(`Item ${n}`, `<h1>Item ${n}</h1><p>Details for item ${n}.</p>`);

/**
 * Start the fixture server. Pass `port = 0` (default) for an ephemeral port.
 */
export function startFixtureServer(port = 0): Promise<FixtureServer> {
  const hits: string[] = [];
  const methods: string[] = [];
  let lastAuthHeader: string | undefined;
  let flakyCount = 0;

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathName = url.pathname;
    hits.push(pathName);
    methods.push(`${req.method ?? 'GET'} ${pathName}`);
    const auth = req.headers.authorization;
    if (auth) lastAuthHeader = auth;

    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('error', () => {
      try { res.destroy(); } catch { /* socket already gone */ }
    });
    req.on('end', () => {
      const body = parseBody(Buffer.concat(chunks), req.headers['content-type']);
      const method = (req.method ?? 'GET').toUpperCase();
      const json = (status: number, payload: unknown, headers: Record<string, string> = {}): void => {
        res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
        res.end(JSON.stringify(payload));
      };
      const html = (status: number, markup: string, headers: Record<string, string> = {}): void => {
        res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', ...headers });
        res.end(markup);
      };
      const redirect = (location: string, headers: Record<string, string> = {}): void => {
        res.writeHead(302, { Location: location, ...headers });
        res.end();
      };

      // ---- Browser pages -------------------------------------------------
      if (method === 'GET' && pathName === '/') return html(200, homePage());
      if (method === 'GET' && pathName === '/login') return html(200, LOGIN_FORM);
      if (method === 'POST' && pathName === '/login') {
        if (body.email === FIXTURE_EMAIL && body.password === FIXTURE_PASSWORD) {
          return redirect('/account', { 'Set-Cookie': 'session=xyz; Path=/' });
        }
        return html(200, page('Login', '<h1>Invalid credentials</h1><p>Please try again.</p>'));
      }
      if (method === 'GET' && pathName === '/register') return html(200, REGISTER_FORM);
      if (method === 'POST' && pathName === '/register') return redirect('/login');
      if (method === 'GET' && pathName === '/account') {
        if ((req.headers.cookie ?? '').includes('session=xyz')) {
          return html(200, page('Account', '<h1>Account</h1><p>Welcome back, admin.</p>'));
        }
        return redirect('/login');
      }
      if (method === 'GET' && pathName === '/admin') {
        return html(200, page('Admin', '<h1>Admin Dashboard</h1><p>Only for authenticated users.</p>'));
      }
      if (method === 'GET' && pathName === '/listing') return html(200, LISTING_PAGE);
      if (method === 'GET' && /^\/items\/\d+$/.test(pathName)) {
        return html(200, itemPage(Number(pathName.split('/')[2])));
      }

      // ---- JSON API -------------------------------------------------------
      if (pathName === '/api/v1/login' && method === 'POST') {
        if (body.email === FIXTURE_EMAIL && body.password === FIXTURE_PASSWORD) {
          return json(200, { token: FIXTURE_TOKEN, user: { role: 'admin' } });
        }
        return json(401, { error: 'invalid credentials' });
      }
      if (pathName === '/api/v1/admin/categories') {
        if (method === 'GET') {
          if (auth === `Bearer ${FIXTURE_TOKEN}`) return json(200, { data: [{ id: 'c1' }] });
          return json(401, { error: 'unauthorized' });
        }
        if (method === 'POST') return json(201, { id: 'c2' });
      }
      if (pathName === '/api/v1/admin/categories/c2' && (method === 'PUT' || method === 'DELETE')) {
        return json(200, { ok: true });
      }
      if (pathName === '/api/v1/health' && method === 'GET') return json(200, { status: 'ok' });

      // ---- Retry / circuit-breaker endpoint --------------------------------
      if (pathName === '/flaky' && method === 'GET') {
        flakyCount += 1;
        if (flakyCount <= 2) return json(500, { error: 'flaky failure' });
        return json(200, { ok: true });
      }

      return json(404, { error: `not found: ${method} ${pathName}` });
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const address = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${address.port}`,
        hits,
        methods,
        lastAuth: () => lastAuthHeader,
        flakyHits: () => flakyCount,
        close: () =>
          new Promise((done) => {
            // Close idle keep-alive sockets so close() resolves promptly.
            server.closeIdleConnections?.();
            server.close(() => done());
          }),
      });
    });
  });
}
