import { describe, expect, it } from 'vitest';
import {
  normalizeConfig,
  parseAndValidateConfig,
  resolveAllowMutation,
  validateConfig,
} from '../../src/core/configSchema';
import type { AutomationConfig } from '../../src/core/configSchema';
import { cloneConfig, validConfig } from './helpers/fakes';

const MINIMAL: AutomationConfig = {
  projectName: 'T',
  baseUrl: 'http://x.local',
  groups: {
    public: { routes: [{ path: '/', name: '01-home' }] },
  },
};

describe('validateConfig', () => {
  it('accepts a valid minimal config', () => {
    const result = validateConfig(MINIMAL);
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
  });

  it('accepts the shared baseline config from the fakes helper', () => {
    expect(validateConfig(validConfig).ok).toBe(true);
  });

  it('rejects a route without a name', () => {
    const result = validateConfig({
      ...MINIMAL,
      groups: { public: { routes: [{ path: '/' }] } },
    });
    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toMatch(/name/i);
  });

  it('rejects a route that has neither path nor discoverFrom (anyOf)', () => {
    const result = validateConfig({
      ...MINIMAL,
      groups: { public: { routes: [{ name: '05-nothing' }] } },
    });
    expect(result.ok).toBe(false);
  });

  it('accepts a route that only has discoverFrom', () => {
    const result = validateConfig({
      ...MINIMAL,
      groups: { public: { routes: [{ name: '05-disc', discoverFrom: '/listing' }] } },
    });
    expect(result.ok).toBe(true);
  });

  it('rejects auth env names that violate the ENV_NAME pattern', () => {
    const result = validateConfig({
      ...MINIMAL,
      groups: {
        public: {
          auth: { loginPath: '/login', emailEnv: 'adminEmail', passwordEnv: 'ADMIN_PASSWORD' },
          routes: [{ path: '/', name: '01-home' }],
        },
      },
    });
    expect(result.ok).toBe(false);
  });

  it('rejects imageQuality below the allowed range (0 < minimum 1)', () => {
    const result = validateConfig({ ...MINIMAL, imageQuality: 0 });
    expect(result.ok).toBe(false);
  });

  it('rejects an unknown waitUntil value', () => {
    const result = validateConfig({ ...MINIMAL, waitUntil: 'network-idle' as never });
    expect(result.ok).toBe(false);
  });

  it('rejects unknown top-level keys (additionalProperties: false)', () => {
    const result = validateConfig({ ...MINIMAL, frobnicate: true } as never);
    expect(result.ok).toBe(false);
  });

  it('reports field-level issue paths', () => {
    const result = validateConfig({ ...MINIMAL, imageQuality: 0 });
    expect(result.ok).toBe(false);
    expect(result.issues.length).toBeGreaterThan(0);
    expect(result.issues[0].field).toContain('imageQuality');
  });
});

describe('parseAndValidateConfig', () => {
  it('returns an Invalid JSON error for unparseable text', () => {
    const { config, result } = parseAndValidateConfig('{ this is not json');
    expect(config).toBeUndefined();
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toMatch(/^Invalid JSON:/);
  });

  it('parses and validates a valid JSON document', () => {
    const { config, result } = parseAndValidateConfig(JSON.stringify(MINIMAL));
    expect(result.ok).toBe(true);
    expect(config).toEqual(MINIMAL);
  });

  it('returns no config when the JSON is valid but fails the schema', () => {
    const { config, result } = parseAndValidateConfig(JSON.stringify({ groups: {} }));
    expect(config).toBeUndefined();
    expect(result.ok).toBe(false);
  });
});

describe('normalizeConfig', () => {
  it('applies all defaults', () => {
    const cfg = normalizeConfig(MINIMAL);
    expect(cfg.viewport).toEqual({ width: 1440, height: 900 });
    expect(cfg.imageType).toBe('jpeg');
    expect(cfg.imageQuality).toBe(92);
    expect(cfg.pageDelayMs).toBe(600);
    expect(cfg.waitUntil).toBe('load');
    expect(cfg.health).toEqual({ retries: 10, retryMs: 3000, timeoutMs: 5000 });
    expect(cfg.video.enabled).toBe(false);
    expect(cfg.fullPage).toBe(true);
    expect(cfg.deviceScaleFactor).toBe(1);
    expect(cfg.tenantId).toBe('default');
  });

  it('flips video.enabled from the recordVideo override', () => {
    expect(normalizeConfig(MINIMAL, { recordVideo: true }).video.enabled).toBe(true);
    expect(normalizeConfig(MINIMAL, {}).video.enabled).toBe(false);
  });

  it('preserves group declaration order', () => {
    const cfg = normalizeConfig(cloneConfig());
    expect(cfg.groups.map((g) => g.name)).toEqual(['public', 'admin']);
    expect(cfg.groups[1].auth?.loginPath).toBe('/login');
  });

  it('ensures outputDir has a leading slash', () => {
    expect(normalizeConfig(cloneConfig()).outputDir).toBe('/shots');
    expect(normalizeConfig({ ...MINIMAL, outputDir: 'out/nested' }).outputDir).toBe('/out/nested');
    expect(normalizeConfig({ ...MINIMAL, outputDir: '/abs' }).outputDir).toBe('/abs');
  });

  it('strips a trailing slash from baseUrl', () => {
    const cfg = normalizeConfig({ ...MINIMAL, baseUrl: 'http://trailing.local/' });
    expect(cfg.baseUrl).toBe('http://trailing.local');
  });

  it('lets envOverrides.baseUrl win over the config baseUrl', () => {
    const cfg = normalizeConfig({ ...MINIMAL, baseUrl: 'http://from-config.local' }, { baseUrl: 'http://from-env.local' });
    expect(cfg.baseUrl).toBe('http://from-env.local');
  });

  it('keeps the raw config on .raw', () => {
    const cfg = normalizeConfig(MINIMAL);
    expect(cfg.raw).toEqual(MINIMAL);
  });
});

describe('resolveAllowMutation', () => {
  const withApi = (allowMutation: boolean | undefined) =>
    normalizeConfig({ ...cloneConfig(), api: { ...cloneConfig().api!, allowMutation } });

  it('is false when nothing enables it', () => {
    expect(resolveAllowMutation(withApi(false), { envAllowMutation: false, flagAllowMutation: false })).toBe(false);
    expect(resolveAllowMutation(withApi(undefined))).toBe(false);
  });

  it('honors config.allowMutation as the weakest signal', () => {
    expect(resolveAllowMutation(withApi(true))).toBe(true);
  });

  it('env override beats config=false', () => {
    expect(resolveAllowMutation(withApi(false), { envAllowMutation: true })).toBe(true);
  });

  it('CLI flag beats everything', () => {
    expect(resolveAllowMutation(withApi(false), { flagAllowMutation: true })).toBe(true);
    expect(resolveAllowMutation(withApi(false), { envAllowMutation: false, flagAllowMutation: true })).toBe(true);
    expect(resolveAllowMutation(withApi(true), { envAllowMutation: false, flagAllowMutation: false })).toBe(true);
  });
});
