# AGENTS.md — GravityBox (`v1.4.3`)

Repository guide for coding agents and contributors working on **GravityBox** (macOS native primary line in `native/`, shared Node 22 / TypeScript backend in `src/` and `runtime/`, and co-located Windows x64 client in `src/platform/` and `windows/`). Supported Antigravity bundle range: `2.23.0`–`2.42.0`.

## 1. Core Engineering Boundaries

Follow the non-negotiable engineering boundaries defined in `CONTRIBUTING.md`:

1. **Zero Telemetry & Opt-In Outbound Only**: No analytics or unsolicited outbound network traffic. Only default-off, read-only outbound syncs are allowed (GitHub Releases, model pricing, pure-data dictionaries—never download or execute remote code). Cloud quota polling (`src/account-cloud.ts`) is permanently retired; no `cloudcode-pa`, ACP bridges, or CLI `-p` keep-alive. **Manual Only** quota mode must perform zero background polling.
2. **Credential Isolation & Atomic Rollback**: Restrict local credentials and temporary files to the current user (`0600` on macOS; Windows Credential Manager scoped to official login sync). Redact archived switch histories; account deletion must scrub matching recovery snapshots and legacy `accounts-removed/` records. Never hard-delete user files—use 4-phase atomic rollback and OS Trash / Recycle Bin (`IFileOperation`).
3. **Copyright Isolation & Zero-Patch Attachment**: Never commit upstream binaries (`vendor/`, `app.asar`). `ui-strings/` holds extracted keys and SHA-256 fingerprints; `dict/` holds layered dictionaries. Runtime HUD/UI attach strictly via `127.0.0.1` CDP isolated worlds—never patch, unpack, or re-sign official Antigravity bundles.
4. **Process Safety & Zero External `ssh`**: Never force-kill Antigravity in the background; refuse cache cleanup when process state is `unknown`. SSH remote support uses loopback CDP + same-origin RPC only—never spawn external `ssh`.
5. **Cross-Platform Co-Location**: Keep shared platform abstractions in `src/platform/` and Windows-specific code strictly under `windows/` (zero intrusion into `native/`, `runtime/`, `dict/`, `ui-strings/`, or `assets/`; excluded from macOS `sourceDigest`). Do not introduce a third desktop stack.

## 2. CI Parity — Local Verification Commands

Run the local equivalents of `.github/workflows/ci.yml` and `.github/workflows/ci-windows.yml` before pushing or opening a PR.

### 2.1 Node & Biome Static Gates (`ci.yml` `docs-check`)

```bash
npm ci --ignore-scripts --no-audit --no-fund
npm run lint
npm run format
node tools/gate.mjs pr --only docs-source,privacy,arch,biome,invariants,workflow-sec,dep-audit,release-contracts --no-cache --strict --sarif
```

- `tools/check-docs.mjs --source-only` (run via `docs-source`) enforces that root `AGENTS.md` exists, matches the version in `package.json`, stays aligned with `SUPPORTED_BUNDLES`, and only cites valid root `package.json` scripts for `npm run <script>`.
- Always write `npm --prefix windows/app run <script>` (never bare `npm run <script>`) when referencing `windows/app` scripts so root script validation stays accurate.

### 2.2 Unit, Dictionary, Coverage & Browser E2E (`ci.yml` `unit-and-dict`, `browser-e2e`)

```bash
node tools/doctor.mjs --skip-native
npm run build
GRAVITYBOX_SKIP_REPO_PRIVACY_TEST=1 node tools/run-tests.mjs --fast
node tools/gate.mjs pr --only dict-gates --no-vendor --skip-build --no-cache
node tools/gate/coverage-gate.mjs
```

Headless Chromium CDP E2E and annual poster layout audit:

```bash
node tools/setup-test-browser.mjs
node test/browser.mjs
node tools/poster-void-audit.mjs
```

### 2.3 macOS Swift Checks (`ci.yml` `native-swift`)

Run on macOS (`macos-15` / Xcode CLI Tools):

```bash
node tools/doctor.mjs
node tools/native-build.mjs --typecheck --ui-test
node tools/gate.mjs release --only swift-release-opt
node tools/run-tests.mjs --native
npm run build
node tools/run-tests.mjs test/release-arch.test.mjs test/i18n-foundation.test.mjs test/fix-accounts-infra.test.mjs test/account-lifecycle.test.mjs
```

### 2.4 Windows Frontend, Tauri & Rust Checks (`ci-windows.yml` `tauri-and-ui`, `helper-and-unit`)

Frontend and Tauri checks (`windows/app` & `windows/app/src-tauri`):

```bash
npm ci --ignore-scripts --no-audit --no-fund
npm --prefix windows/app ci --ignore-scripts --no-audit --no-fund
npm --prefix windows/app run build
npm --prefix windows/app run smoke:ui

# Inside windows/app/src-tauri:
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test
```

Backend parity and Win32 helper checks (`windows/win-helper`):

```bash
npm run build
node tools/sync-pricing-feed.mjs
node tools/check-privacy.mjs
node tools/check-arch.mjs

# Inside windows/win-helper:
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test
cargo build --release --target x86_64-pc-windows-msvc

# Full unit & integration suite:
GRAVITYBOX_SKIP_REPO_PRIVACY_TEST=1 node tools/run-tests.mjs
```

## 3. Release & Doc Sync Rules

- Use `npm run release:bump -- <X.Y.Z> [--seal] [--dry-run]` to atomically update version manifests, including this file's `GravityBox (\`vX.Y.Z\`)` header.
- Keep `AGENTS.md` free of personal email addresses, local home directory paths, and local build artifact paths.
- Use Conventional Commits (`feat(scope): ...`, `fix(scope): ...`, `docs(scope): ...`, `test(scope): ...`, `chore(scope): ...`).
