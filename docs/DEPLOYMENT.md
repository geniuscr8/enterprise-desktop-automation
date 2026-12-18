# Deployment

## Prerequisites

- Node.js 20+ (22 LTS recommended) and npm
- A Chromium/Chrome build for Playwright (the app can also use a bundled one)
- Platform tooling for packaging: NSIS on Windows, Xcode command line tools for
  signing/notarizing on macOS, `fakeroot`/`dpkg` for Linux `.deb`

## Install & verify

```bash
npm install
npm run typecheck   # tsc for the node/main project and the web/renderer project
npm run lint        # includes the hexagonal-purity rules for src/core
npm test            # unit + integration + security + chaos
```

Playwright's browser download is optional: if it is skipped
(`PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1`) the app can still use a system browser
via `PW_EXECUTABLE_PATH` / `CHROME_PATH`, and browser-dependent integration
tests skip gracefully.

## Build

```bash
npm run build       # electron-vite: out/main, out/preload, out/renderer
```

## Package

```bash
npm run package:win     # NSIS + portable
npm run package:mac     # DMG (entitlements: build/entitlements.mac.plist)
npm run package:linux   # AppImage + deb
```

`electron-builder.yml` holds the targets. The app icon comes from
`build/icon.png` (512×512, auto-converted) and `build/icon.ico` for Windows;
regenerate both with `node scripts/gen-icons.cjs`. macOS builds should be
signed and notarized with a Developer ID certificate (`CSC_*` env vars) before
distribution.

## Runtime environment variables

| Variable | Used by | Purpose |
| --- | --- | --- |
| `PW_EXECUTABLE_PATH` / `CHROME_PATH` | browser adapter | Explicit browser executable |
| `PW_EXPECTED_BROWSER_SHA256` | browser adapter | Optional checksum pin for the browser binary |
| `PW_RECORD_VIDEO` | browser adapter | Force video recording |
| `BASE_URL` | config normalization | Override the configured base URL |
| `LICENSE_PUBLIC_KEY_PEM` | license client | Public key used to verify license tokens |
| `AUTOMATION_TELEMETRY_ENDPOINT` | telemetry | Opt-in telemetry endpoint |

Credentials (`ADMIN_EMAIL`, `ADMIN_PASSWORD`, …) are **not** read from the
environment by the core: the config names the keys (`emailEnv`,
`passwordEnv`) and the desktop layer resolves them from the encrypted
`SecretsStore` (configure them in the app's Secrets panel).

## Data locations

Everything lives under Electron's per-user application data directory
(`app.getPath('userData')` and its parent as the app root):

- `config/tenants/<tenantId>/config.json` — active configuration
- `config/tenants/<tenantId>/versions/vN.json` + `meta.json` — version history
- `logs/` — rotating application logs
- The configured output directory — screenshots, `videos/`, `gallery.html`,
  `test-results/logs/api-crud-test.{json,md}`

Uninstall leaves these behind; remove the userData directory to reset.

## Release checklist

1. Bump `version` in `package.json`.
2. `npm ci && npm run typecheck && npm run lint && npm test`
3. `npm run build` and smoke-test each packaged artifact.
4. Sign/notarize (macOS) and sign the Windows installer.
5. Publish artifacts and, if auto-update is enabled, the `latest*.yml`
   metadata produced by electron-builder.
