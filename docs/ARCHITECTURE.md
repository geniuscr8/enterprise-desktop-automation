# Architecture

Enterprise-Grade Desktop Automation Platform is an Electron desktop app that
drives Playwright to capture screenshots, record walkthrough videos, and run
API CRUD smoke tests. It is organized as a hexagon: a pure domain core wrapped
by effectful adapters, with security and orchestration layers around it.

```
┌────────────────────────────── Renderer (sandboxed) ──────────────────────────────┐
│ src/ui (React 18 + Tailwind)  ──window.automationAPI──►  src/desktop/preload.ts  │
└──────────────────────────────────────────────────────────────────────────────────┘
                                        │ contextBridge / typed IPC (src/shared/ipc.ts)
┌───────────────────────────────────────▼──────────────────────────────────────────┐
│ src/desktop/main.ts        Electron main process, windows, protocol, menus        │
│ src/desktop/runnerController.ts   IPC handlers, tenant config, secrets, RBAC     │
├──────────────────────────────────────────────────────────────────────────────────┤
│ src/orchestrator   JobQueue (priority/FIFO, retries, abort) · WorkerPool · RBAC   │
│ src/security       SecretsStore · PolicyEngine · hash-chained AuditLogger         │
│ src/platform       Logger · Telemetry · Updater · CrashReporter                   │
├──────────────────────────────────────────────────────────────────────────────────┤
│ src/adapters/playwright   PW browser/tab/capture/video · fs storage · node HTTP   │
├──────────────────────────────────────────────────────────────────────────────────┤
│ src/core (pure, dependency-free)                                                  │
│   drivers.ts       ports: BrowserManager, TabDriver, CaptureDriver, HttpDriver,  │
│                    StorageDriver, VideoDriver, LogSink, RunnerContext …          │
│   configSchema.ts  JSON schema + normalizeConfig + validateConfig                │
│   util.ts          joinRel, getByPath, applyTemplate, retryWithBackoff …          │
│   pageScripts.ts   in-page DOM scripts (fill, submit, harvest links, blur …)      │
│   screenshotRunner.ts · videoRecorder.ts · apiCrudRunner.ts · gallery.ts         │
└──────────────────────────────────────────────────────────────────────────────────┘
```

## The hexagonal rule

`src/core` is the domain: it may not import Node builtins, Electron,
Playwright, or any outer layer, and it may not touch `process`, `Buffer`,
`require`, or `__dirname`. Every effect (navigation, capture, file writes,
HTTP, video finalize, clocks, sleeps) goes through a port declared in
`src/core/drivers.ts` and supplied on `RunnerContext.drivers`. This is
enforced mechanically by `eslint.config.mjs` (`no-restricted-imports`,
`no-restricted-globals`), so a violation fails `npm run lint`.

Because of that rule the runners are fully unit-testable with in-memory
fakes (`test/unit/helpers/fakes.ts`) and the same core code runs unchanged
in the Electron main process and in tests.

## Run lifecycle

1. Renderer calls `automationAPI.runStart(spec)` through the preload bridge.
2. `RunnerController` validates permissions (RBAC), loads the tenant config,
   resolves secrets, and submits a `RunSpec` to the `WorkerPool`.
3. `JobQueue` schedules the job (priority, concurrency), tracking retries,
   `abort()` and `stopAll()` with per-job `AbortController`s.
4. The worker builds a `RunnerContext` (normalized config, secret resolver,
   drivers, signal, logger) and invokes the mode's core runner:
   `runScreenshots`, `runVideos`, or `runApiCrud`.
5. Progress is streamed back as `run:status` / `log:line` IPC events; the
   result is persisted (gallery, API report) under the configured output dir.
6. `finally` guarantees browser teardown and `RunResourceTracker.cleanupAll()`
   even on abort or failure.

## Security model

- **Sandboxed renderer**: `contextIsolation`, no `nodeIntegration`, a strict
  CSP, and only the typed surface exposed by `preload.ts`. The renderer never
  sees secrets.
- **Secrets**: `SafeStorageSecretsStore` encrypts via Electron `safeStorage`
  (no plaintext fallback) under `<userData>/config`; core only receives a
  `SecretResolver` function.
- **Policy**: `PolicyEngine` is fail-closed: with a policy loaded (or strict
  mode) unknown hosts are denied, deny rules win, wildcards do not match the
  bare domain. Policies can require an ed25519/RSA detached signature.
- **Audit**: `AuditLogger` writes SHA-256 hash-chained JSONL entries with
  rotation; `verify()` detects tampering.
- **RBAC**: Admin / Operator / Viewer roles gate every IPC operation.
- **Least privilege**: no `shell` execution in the renderer; navigation is
  confined to the policy allow-list.

## Configuration & data

The app is multi-tenant in layout: configuration lives under
`<appRoot>/config/tenants/<tenantId>/` with an append-only version history
(`versions/vN.json` + `meta.json`) so saves can be diffed and reverted.
Artifacts go to the configured output directory (screenshots, `videos/`,
`gallery.html`, API reports under `test-results/logs/`).

## Testing strategy

| Layer | Where | What it proves |
| --- | --- | --- |
| Unit | `test/unit` | runners, schema, util, gallery, security, queue/pool with fakes |
| Security | `test/security` | no plaintext secrets, renderer hardening |
| Chaos | `test/chaos` | abort cleanup, disk-full, video-finalize failure |
| Integration | `test/integration` | real Chromium adapters, API e2e with fixture server, file storage, screenshot e2e |

`npm test` runs all four suites. Browser-dependent tests skip gracefully when
Chromium/Playwright browsers are unavailable.
