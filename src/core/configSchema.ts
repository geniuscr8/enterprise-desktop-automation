/**
 * Config schema, validation and normalization — src/core/configSchema.ts
 *
 * Ported from the playwright-automations skill (references/config-schema.md)
 * into a typed, validated contract. Pure logic only: no fs, no path, no env
 * access here (env override of BASE_URL / PW_RECORD_VIDEO happens at the
 * call site / desktop layer before normalization).
 */
import Ajv from 'ajv';
import type { WaitUntil } from './drivers';
import { ensureLeadingSlash, stripTrailingSlash } from './util.js';

// ---------------------------------------------------------------------------
// Public config types (what a playwright.config.json / tenant config holds)
// ---------------------------------------------------------------------------

export interface ViewportSize {
  width: number;
  height: number;
}

export interface AuthConfig {
  loginPath: string;
  registerPath?: string;
  successUrlContains?: string;
  /** Env var NAMES — never literal credentials (schema rejects literals). */
  emailEnv: string;
  passwordEnv: string;
  nameEnv?: string;
  testUserName?: string;
  autoRegister?: boolean;
  registerFields?: { name?: boolean };
}

export interface RouteConfig {
  path?: string;
  name: string;
  label?: string;
  captureBeforeLogin?: boolean;
  discoverFrom?: string;
  linkSelector?: string;
  limit?: number;
}

export interface GroupConfig {
  auth?: AuthConfig;
  video?: boolean;
  routes: RouteConfig[];
}

export interface HealthConfig {
  retries: number;
  retryMs: number;
  timeoutMs: number;
}

export interface VideoSettings {
  enabled: boolean;
  size: ViewportSize;
}

export interface ApiLoginConfig {
  path?: string;
  emailEnv: string;
  passwordEnv: string;
  tokenField?: string;
  extra?: Record<string, unknown>;
}

export type ApiUpdateMethod = 'PUT' | 'PATCH' | 'POST';

export interface ApiResourceConfig {
  name: string;
  path: string;
  expectListArray?: boolean;
  idPath?: string;
  idFromListFirst?: boolean;
  payload?: Record<string, unknown>;
  updatePayload?: Record<string, unknown>;
  updateMethod?: ApiUpdateMethod;
  cleanup?: boolean;
}

export interface ApiCheckConfig {
  name?: string;
  method?: string;
  path: string;
  expectStatus?: number[];
}

export interface ApiConfig {
  title?: string;
  basePath: string;
  allowMutation?: boolean;
  reportDir?: string;
  login?: ApiLoginConfig;
  logoutPath?: string;
  checkAfterLogoutPath?: string;
  checks?: ApiCheckConfig[];
  resources?: ApiResourceConfig[];
}

export interface AutomationConfig {
  tenantId?: string;
  projectName?: string;
  baseUrl?: string;
  outputDir?: string;
  viewport?: ViewportSize;
  deviceScaleFactor?: number;
  fullPage?: boolean;
  imageType?: 'jpeg' | 'png';
  imageQuality?: number;
  pageDelayMs?: number;
  scrollPauseMs?: number;
  navTimeoutMs?: number;
  waitUntil?: WaitUntil;
  health?: Partial<HealthConfig>;
  video?: Partial<VideoSettings>;
  videoFileNames?: Record<string, string>;
  groups?: Record<string, GroupConfig>;
  api?: ApiConfig;
}

// ---------------------------------------------------------------------------
// Normalized config (all defaults applied — runners consume this shape)
// ---------------------------------------------------------------------------

export interface NormalizedGroup {
  name: string;
  auth?: AuthConfig;
  video?: boolean;
  routes: RouteConfig[];
}

export interface NormalizedConfig {
  raw: AutomationConfig;
  tenantId: string;
  projectName: string;
  baseUrl: string;
  /** Logical artifact root (relative to the resolved output dir). */
  outputDir: string;
  viewport: ViewportSize;
  deviceScaleFactor: number;
  fullPage: boolean;
  imageType: 'jpeg' | 'png';
  imageQuality: number;
  pageDelayMs: number;
  scrollPauseMs: number;
  navTimeoutMs: number;
  waitUntil: WaitUntil;
  health: HealthConfig;
  video: VideoSettings;
  videoFileNames: Record<string, string>;
  groups: NormalizedGroup[];
  api?: ApiConfig;
}

// ---------------------------------------------------------------------------
// JSON Schema (draft-07) — also drives the UI's schema-driven config form
// ---------------------------------------------------------------------------

const ENV_NAME_PATTERN = '^[A-Z][A-Z0-9_]*$';

export const AUTOMATION_CONFIG_SCHEMA = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  $id: 'https://automation.local/schemas/automation-config.json',
  title: 'Automation Config',
  type: 'object',
  additionalProperties: false,
  properties: {
    tenantId: { type: 'string', minLength: 1, maxLength: 64, pattern: '^[a-zA-Z0-9._-]+$' },
    projectName: { type: 'string', minLength: 1, maxLength: 120 },
    baseUrl: { type: 'string', format: 'uri' },
    outputDir: { type: 'string', minLength: 1 },
    viewport: {
      type: 'object',
      additionalProperties: false,
      properties: { width: { type: 'integer', minimum: 240, maximum: 7680 }, height: { type: 'integer', minimum: 240, maximum: 4320 } },
      required: ['width', 'height'],
    },
    deviceScaleFactor: { type: 'number', minimum: 0.5, maximum: 4 },
    fullPage: { type: 'boolean' },
    imageType: { enum: ['jpeg', 'png'] },
    imageQuality: { type: 'integer', minimum: 1, maximum: 100 },
    pageDelayMs: { type: 'integer', minimum: 0, maximum: 60000 },
    scrollPauseMs: { type: 'integer', minimum: 10, maximum: 5000 },
    navTimeoutMs: { type: 'integer', minimum: 1000, maximum: 600000 },
    waitUntil: { enum: ['load', 'domcontentloaded', 'networkidle', 'commit'] },
    health: {
      type: 'object',
      additionalProperties: false,
      properties: {
        retries: { type: 'integer', minimum: 0, maximum: 100 },
        retryMs: { type: 'integer', minimum: 100, maximum: 60000 },
        timeoutMs: { type: 'integer', minimum: 100, maximum: 60000 },
      },
    },
    video: {
      type: 'object',
      additionalProperties: false,
      properties: {
        enabled: { type: 'boolean' },
        size: {
          type: 'object',
          additionalProperties: false,
          properties: { width: { type: 'integer', minimum: 240, maximum: 7680 }, height: { type: 'integer', minimum: 240, maximum: 4320 } },
          required: ['width', 'height'],
        },
      },
    },
    videoFileNames: {
      type: 'object',
      additionalProperties: { type: 'string', pattern: '^[A-Za-z0-9._ -]+\\.webm$' },
    },
    groups: {
      type: 'object',
      minProperties: 1,
      additionalProperties: { $ref: '#/$defs/group' },
    },
    api: { $ref: '#/$defs/api' },
  },
  $defs: {
    group: {
      type: 'object',
      additionalProperties: false,
      properties: {
        auth: { $ref: '#/$defs/auth' },
        video: { type: 'boolean' },
        routes: { type: 'array', minItems: 1, maxItems: 500, items: { $ref: '#/$defs/route' } },
      },
      required: ['routes'],
    },
    auth: {
      type: 'object',
      additionalProperties: false,
      properties: {
        loginPath: { type: 'string', minLength: 1 },
        registerPath: { type: 'string', minLength: 1 },
        successUrlContains: { type: 'string', minLength: 1 },
        emailEnv: { type: 'string', pattern: ENV_NAME_PATTERN },
        passwordEnv: { type: 'string', pattern: ENV_NAME_PATTERN },
        nameEnv: { type: 'string', pattern: ENV_NAME_PATTERN },
        testUserName: { type: 'string', maxLength: 120 },
        autoRegister: { type: 'boolean' },
        registerFields: {
          type: 'object',
          additionalProperties: false,
          properties: { name: { type: 'boolean' } },
        },
      },
      required: ['loginPath', 'emailEnv', 'passwordEnv'],
    },
    route: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string' },
        name: { type: 'string', minLength: 1, maxLength: 120, pattern: '^[A-Za-z0-9._ -]+$' },
        label: { type: 'string', maxLength: 200 },
        captureBeforeLogin: { type: 'boolean' },
        discoverFrom: { type: 'string', minLength: 1 },
        linkSelector: { type: 'string', minLength: 1, maxLength: 300 },
        limit: { type: 'integer', minimum: 1, maximum: 200 },
      },
      required: ['name'],
      anyOf: [{ required: ['path'] }, { required: ['discoverFrom'] }],
    },
    api: {
      type: 'object',
      additionalProperties: false,
      properties: {
        title: { type: 'string', maxLength: 160 },
        basePath: { type: 'string' },
        allowMutation: { type: 'boolean' },
        reportDir: { type: 'string' },
        login: { $ref: '#/$defs/apiLogin' },
        logoutPath: { type: 'string' },
        checkAfterLogoutPath: { type: 'string' },
        checks: { type: 'array', maxItems: 100, items: { $ref: '#/$defs/apiCheck' } },
        resources: { type: 'array', maxItems: 100, items: { $ref: '#/$defs/apiResource' } },
      },
      required: ['basePath'],
    },
    apiLogin: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', minLength: 1 },
        emailEnv: { type: 'string', pattern: ENV_NAME_PATTERN },
        passwordEnv: { type: 'string', pattern: ENV_NAME_PATTERN },
        tokenField: { type: 'string', maxLength: 80 },
        extra: { type: 'object' },
      },
      required: ['emailEnv', 'passwordEnv'],
    },
    apiCheck: {
      type: 'object',
      additionalProperties: false,
      properties: {
        name: { type: 'string', maxLength: 160 },
        method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] },
        path: { type: 'string', minLength: 1 },
        expectStatus: { type: 'array', minItems: 1, maxItems: 8, items: { type: 'integer', minimum: 100, maximum: 599 } },
      },
      required: ['path'],
    },
    apiResource: {
      type: 'object',
      additionalProperties: false,
      properties: {
        name: { type: 'string', minLength: 1, maxLength: 80, pattern: '^[A-Za-z0-9_-]+$' },
        path: { type: 'string', minLength: 1 },
        expectListArray: { type: 'boolean' },
        idPath: { type: 'string', maxLength: 120 },
        idFromListFirst: { type: 'boolean' },
        payload: { type: 'object' },
        updatePayload: { type: 'object' },
        updateMethod: { enum: ['PUT', 'PATCH', 'POST'] },
        cleanup: { type: 'boolean' },
      },
      required: ['name', 'path'],
    },
  },
} as const;

// ---------------------------------------------------------------------------
// Validation (AJV, field-level messages)
// ---------------------------------------------------------------------------

export interface ValidationIssue {
  field: string;
  message: string;
}

export interface ValidationResult {
  ok: boolean;
  errors: string[];
  issues: ValidationIssue[];
}

const ajv = new Ajv({ allErrors: true, allowUnionTypes: true, strict: false });
const compiled = ajv.compile<AutomationConfig>(AUTOMATION_CONFIG_SCHEMA as unknown as Record<string, unknown>);

/**
 * Validate a raw config object against the schema with field-level errors.
 * Pure — throws nothing, returns everything the caller needs.
 */
export function validateConfig(raw: unknown): ValidationResult {
  const valid = compiled(raw);
  if (valid) return { ok: true, errors: [], issues: [] };
  const issues: ValidationIssue[] = (compiled.errors ?? []).map((e) => ({
    field: e.instancePath ? e.instancePath.replace(/^\//, '').replace(/\//g, '.') : '(root)',
    message: e.message ?? 'invalid value',
  }));
  const errors = issues.map((i) => `${i.field}: ${i.message}`);
  return { ok: false, errors, issues };
}

/** Parse strict JSON (no comments / trailing commas) and validate. */
export function parseAndValidateConfig(text: string): { config?: AutomationConfig; result: ValidationResult } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { result: { ok: false, errors: [`Invalid JSON: ${msg}`], issues: [{ field: '(root)', message: `Invalid JSON: ${msg}` }] } };
  }
  const result = validateConfig(parsed);
  return { config: result.ok ? (parsed as AutomationConfig) : undefined, result };
}

// ---------------------------------------------------------------------------
// Normalization (defaults; BASE_URL/PW_RECORD_VIDEO applied by the caller)
// ---------------------------------------------------------------------------

const DEFAULT_VIEWPORT: ViewportSize = { width: 1440, height: 900 };

/**
 * Merge raw config with defaults into the NormalizedConfig shape used by
 * runners. `envOverrides` lets the desktop layer apply BASE_URL /
 * PW_RECORD_VIDEO style overrides; the core itself never reads process.env.
 */
export function normalizeConfig(
  raw: AutomationConfig,
  envOverrides: { baseUrl?: string; recordVideo?: boolean } = {}
): NormalizedConfig {
  const viewport = raw.viewport ?? DEFAULT_VIEWPORT;
  const baseUrl = stripTrailingSlash(
    (envOverrides.baseUrl || raw.baseUrl || 'http://localhost:3000').trim()
  );
  const videoEnabled = envOverrides.recordVideo === true || raw.video?.enabled === true;

  return {
    raw,
    tenantId: raw.tenantId || 'default',
    projectName: raw.projectName || 'Playwright Captures',
    baseUrl,
    outputDir: ensureLeadingSlash((raw.outputDir || 'screenshots').replace(/\\/g, '/')),
    viewport,
    deviceScaleFactor: raw.deviceScaleFactor ?? 1,
    fullPage: raw.fullPage !== false,
    imageType: raw.imageType === 'png' ? 'png' : 'jpeg',
    imageQuality: raw.imageQuality ?? 92,
    pageDelayMs: raw.pageDelayMs ?? 600,
    scrollPauseMs: raw.scrollPauseMs ?? 120,
    navTimeoutMs: raw.navTimeoutMs ?? 60000,
    waitUntil: raw.waitUntil ?? 'load',
    health: {
      retries: raw.health?.retries ?? 10,
      retryMs: raw.health?.retryMs ?? 3000,
      timeoutMs: raw.health?.timeoutMs ?? 5000,
    },
    video: {
      enabled: videoEnabled,
      size: raw.video?.size ?? viewport,
    },
    videoFileNames: raw.videoFileNames ?? {},
    groups: Object.entries(raw.groups ?? {}).map(([name, g]) => ({
      name,
      auth: g.auth,
      video: g.video,
      routes: g.routes ?? [],
    })),
    api: raw.api,
  };
}

/** Convenience: is mutation mode enabled for the API runner? */
export function resolveAllowMutation(
  cfg: NormalizedConfig,
  opts: { envAllowMutation?: boolean; flagAllowMutation?: boolean } = {}
): boolean {
  return opts.flagAllowMutation === true || opts.envAllowMutation === true || cfg.api?.allowMutation === true;
}
