# Enterprise-Grade Desktop Automation Platform

A unified **standalone & enterprise** desktop automation platform: the battle-tested
Playwright capture engine (screenshots, video walkthroughs, API CRUD smoke tests)
packaged in a hardened Electron shell with a React UI, secrets vault, signed policy
enforcement, hash-chained audit trail, bounded orchestration, OpenTelemetry and
signed multi-OS installers.

## Overview

Hexagonal architecture — the pure core never imports Electron, Playwright, fs or
crypto; every effect is injected through driver ports:

```
┌────────────────────────────────────────────────────────────────────┐
│                        Electron Desktop Shell                      │
│  ┌──────────────┐   ┌───────────────────────────┐   ┌───────────┐  │
│  │  React UI    │◄─►│  Orchestrator / Desktop   │◄─►│ Platform  │  │
│  │  (renderer)  │IPC│  (main process, job queue)│   │ services  │  │
│  └──────────────┘   └─────────────┬─────────────┘   └───────────┘  │
│                                   │ ports (drivers, secrets, policy)│
│  ┌────────────────────────────────▼───────────────────────────────┐ │
│  │                PURE CORE (src/core, src/security)              │ │
│  │   configSchema · screenshotRunner · apiCrudRunner ·            │ │
│  │   videoRecorder · policyEngine · auditLog · secretsStore       │ │
│  └────────────────────────────────▲───────────────────────────────┘ │
│  ┌────────────────────────────────┴───────────────────────────────┐ │
│  │                  ADAPTERS (src/adapters)                       │ │
│  │   Playwright (browser/tab/capture/video) · fs storage ·        │ │
│  │   node:http · tenant config store                              │ │
│  └────────────────────────────────────────────────────────────────┘ │
└────────────────────────────────────────────────────────────────────┘
```

## Features

**Standalone**
- Screenshot runs per group with form login (+auto-register fallback), route
  discovery from listing pages, lazy-load scrolling and a dark-theme gallery.
- Video walkthroughs: one `.webm` per group, finalized from session recordings.
- API CRUD smoke tests: bearer login, create/list/update/delete with cleanup,
  read-only mode, JSON + Markdown reports.
- Versioned per-tenant configs (append-only history, diff, revert).
- Retention policies, HTTP retry + circuit breaker, cooperative run aborts.

**Enterprise**
- Secrets vault (Electron safeStorage encrypted at rest; in-memory for tests).
- Signed policy document — **fail-closed**: unsigned/invalid policy disables runs.
- Hash-chained, tamper-evident audit log; RBAC roles & permissions.
- Bounded job queue, run telemetry, staged auto-updates with rollback.
- Signed installers for Windows (NSIS/portable), macOS (DMG) and Linux
  (AppImage/deb); SBOM generation and dependency audit in CI.

## Getting started

```bash
npm install          # (optionally: PLAYWRIGHT_BROWSERS_PATH=0 to bundle browsers)
npm run dev          # electron-vite dev (main + preload + renderer HMR)
npm test             # unit + integration + security + chaos
```

Build installers:

```bash
npm run package:win    # NSIS + portable .exe
npm run package:mac    # DMG
npm run package:linux  # AppImage + .deb
```

Notes:
- **`PLAYWRIGHT_BROWSERS_PATH=0`** installs Chromium *inside* `node_modules`, so
  packaged apps ship a working browser (the "full profile"). Without it, users
  need a Chromium/Chrome binary on the machine (or set `CHROME_PATH`).
- **`BUILD_SLIM=true`** skips bundling browsers for much smaller installers.
- Code signing activates automatically when `CSC_LINK` / `APPLE_ID` secrets are
  present in the CI environment; otherwise unsigned artifacts are produced.

## Architecture

| Directory            | Responsibility                                        | Purity rule                          |
| -------------------- | ----------------------------------------------------- | ------------------------------------ |
| `src/core/`          | Config schema/validation, runners, page scripts, util | No electron/playwright/fs/crypto/env |
| `src/security/`      | Secrets store ports, policy engine, audit log         | No electron (adapters inject it)     |
| `src/adapters/`      | Playwright, fs, node:http, tenant config store        | Implements core ports only           |
| `src/orchestrator/`  | Job queue, worker pool, RBAC                          | Pure scheduling logic                |
| `src/desktop/`       | Main process: windows, IPC, runner wiring             | The only electron-aware layer        |
| `src/shared/`        | IPC contract types                                    | Types only                           |
| `src/ui/`            | React renderer (schema-driven forms, reports)         | Talks only over the IPC contract     |
| `test/`              | unit / integration / security / chaos suites          | —                                    |

## Configuration guide

Tenant configs live in `config/tenants/<id>/config.json` and validate against
`src/core/configSchema.ts` (`AUTOMATION_CONFIG_SCHEMA`). See
`config/tenants/default/config.example.json`.

| Field | Purpose |
| --- | --- |
| `baseUrl`, `outputDir`, `projectName`, `tenantId` | Target site and artifact root |
| `viewport`, `deviceScaleFactor`, `fullPage` | Capture geometry |
| `imageType` (`jpeg`/`png`), `imageQuality` | Screenshot format |
| `pageDelayMs`, `scrollPauseMs`, `navTimeoutMs`, `waitUntil` | Navigation timing |
| `health` | `{ retries, retryMs, timeoutMs }` startup probe |
| `video` | `{ enabled, size }`; `videoFileNames` maps group → `.webm` |
| `groups` | Named route bundles (see below) |
| `api` | API CRUD section (see below) |

**Groups** — each group has optional `auth` and a `routes` array:

- `auth`: `loginPath`, `emailEnv`/`passwordEnv` (env **names**, never literals),
  optional `registerPath`, `successUrlContains`, `autoRegister`.
- Routes: `{ path, name }` for direct pages, `{ discoverFrom, linkSelector,
  limit, name }` to harvest links from a listing page, `captureBeforeLogin`
  for pre-auth captures (login/register screens).

**API section** — `basePath` (e.g. `/api/v1`), `login` (`path`, env names,
`tokenField`), `resources[]` (`path`, `payload`/`updatePayload` with `{{ts}}`
templates, `updateMethod`, `expectListArray`, `cleanup`), extra `checks[]`,
`logoutPath` + `checkAfterLogoutPath`, `allowMutation` (read-only when false),
`reportDir`.

## Security model

- **Secrets vault** — values are encrypted at rest via Electron `safeStorage`;
  runners resolve credentials only through env *names* at run time.
- **Signed policy, fail-closed** — `config/policy.schema.json` defines the
  policy document (domain allow/deny, concurrency and capture limits, roles,
  runtime caps). A policy that is missing, unsigned, tampered or invalid
  disables automation entirely; deny always beats allow.
- **Hash-chained audit** — every security-relevant event extends a hash chain,
  making silent tampering detectable.
- **Zero raw secrets in the renderer** — the UI sees only configured/missing
  status; secret values never cross the IPC boundary.

## Operations

- **Job queue** bounded to `min(4, cpus - 1)` workers; queue depth and job
  states are observable, Stop aborts cooperatively via `AbortSignal`.
- **Telemetry** — OTLP export of run/job metrics (opt-in endpoint config).
- **Crash reporter** — strictly opt-in.
- **License** — 14-day grace period when validation cannot reach the server.
- **Updates** — staged rollout channels with automatic rollback on failure.

## Testing

| Suite | Command | Covers |
| --- | --- | --- |
| Unit | `npm run test:unit` | Pure core logic, no I/O |
| Integration | `npm run test:integration` | Real adapters: fixture server, HTTP retry/breaker, storage, versioned configs; full-browser e2e |
| Security | `npm run test:security` | Policy fail-closed, vault, audit chain |
| Chaos | `npm run test:chaos` | Fault injection, aborts, breaker behavior |

Browser-dependent e2e suites (real Chromium + fixture web server) **self-skip
cleanly** when no browser executable is found (`CHROME_PATH`, `PW_EXECUTABLE_PATH`
or a well-known system path) — so browser-less environments stay green.

## CI/CD

`.github/workflows/build-desktop.yml`: test job (lint, typecheck, all four
suites with a Playwright Chromium, Syft SBOM + `npm audit`), build matrix
(Windows/macOS/Linux installers, signing when secrets exist, `BUILD_SLIM`
option), and a tag-gated `release` job (manual-approval environment) that
publishes installers plus the SBOM via GitHub Releases.

## License

[MIT](LICENSE)
