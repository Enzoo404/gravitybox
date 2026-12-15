# Contributing Guide

Thank you for your interest in contributing to **GravityBox**!

GravityBox is centered on a native macOS experience (`native/`), with a co-located, community-supported Windows x64 client isolated under `src/platform/` and `windows/`. Whether you are reporting bugs, suggesting improvements, refining localization assets, or contributing macOS or Windows code, we welcome your participation and acknowledge external contributors in `CHANGELOG.md` and release notes.

By participating in this project, you agree to abide by our [Code of Conduct](./CODE_OF_CONDUCT.md). If you discover a security or privacy vulnerability, **do not** open a public issue—please report it privately following our [Security Policy](./SECURITY.md).

---

## Table of Contents

1. [Development Requirements](#1-development-requirements)
2. [Quick Start](#2-quick-start)
3. [Core Engineering Principles](#3-core-engineering-principles)
4. [Testing & Verification Gates](#4-testing--verification-gates)
5. [Branching & Commit Conventions](#5-branching--commit-conventions)
6. [Pull Request Workflow](#6-pull-request-workflow)
7. [Maintenance & Release Process](#7-maintenance--release-process)

---

## 1. Development Requirements

- **OS**: macOS 14 (Sonoma) or later. Both Apple Silicon (`arm64`) and Intel (`x86_64`) can build from source locally (official prebuilt macOS releases target Apple Silicon). Windows client development requires Windows 10/11 x64.
- **Node.js**: `>=22.15.0 <23` (managed via `nvm` or `fnm` recommended). On macOS, use a Node.js binary matching your build architecture.
- **Swift / Xcode CLI Tools** (macOS): System `swiftc` via Xcode Command Line Tools.
- **Rust / Tauri 2 / NSIS** (Windows, optional): `cargo`/`rustc`, WebView2, and MSVC Build Tools (NSIS is required only for building `-setup.exe`).
- **Test Browser** (required for full macOS `verify` / `package:mac`): Installed **Google Chrome** (`/Applications/Google Chrome.app`), or run `node tools/setup-test-browser.mjs` to download the pinned Chrome Headless Shell (can also be overridden via `CHROME_BIN`).

Run the built-in environment check to verify your setup:

```bash
npm run doctor
```

---

## 2. Quick Start

```bash
# 1. Clone the repository
git clone https://github.com/Enzoo404/gravitybox.git
cd gravitybox

# 2. Install dependencies and initialize local dev environment (enables .githooks)
npm ci
npm run setup:dev

# 3. Fast daily iteration (macOS sandboxed incremental app, lint & impacted tests)
npm run dev:mac         # Optional: -- --watch for auto-rebuild, -- --live for real user state
npm run lint
npm run test:changed

# 4. Run full unit/integration tests or the full release gate
npm test
npm run verify
```

---

## 3. Core Engineering Principles

Please uphold these security and architectural boundaries in all contributions:

1. **Privacy & Low-Risk Safeguards**:
   - Never add telemetry, analytics, or unsolicited outbound requests. Only opt-in, default-off read-only outbound syncs are permitted (GitHub Releases update checks, remote model pricing sync, and pure-data dictionary/fingerprint sync; never download or execute remote code).
   - Direct cloud quota polling (`src/account-cloud.ts`) is permanently retired. Do not add cloud quota API polling, external ACP bridges, or CLI `-p` keep-alive scripts. **Manual Only** quota mode must perform zero background polling.
   - Local account credentials and atomic temporary files must remain restricted to the current user (`0600` on macOS). Keychain and Windows Credential Manager access is scoped strictly to official login-state synchronization. Archived switch histories must redact sensitive tokens, and account deletion must scrub matching recovery snapshots and legacy `accounts-removed/` records.
2. **Non-Destructive Cleanup & Atomic Transactions**:
   - Cache maintenance and account switching must never permanently hard-delete user files. Use the 4-phase atomic rollback engine and OS Trash / Recycle Bin (`IFileOperation` on Windows) with undo snapshots.
3. **Upstream Copyright Isolation**:
   - Never commit official or third-party binaries (such as upstream `vendor/` bundles or `app.asar` files) to Git.
   - Extracted UI string metadata lives in `ui-strings/`, verified against official release SHA-256 fingerprints and layered localization dictionaries in `dict/`.
4. **Zero-Patch Runtime Attachment**:
   - Runtime HUD and UI enhancements operate strictly via loopback (`127.0.0.1`) CDP isolated worlds and DOM observers. Never modify, unpack, or re-sign the official Antigravity application bundle.
5. **Process Safety & Zero External `ssh`**:
   - Never force-kill Antigravity in the background; guide the user through graceful relaunch instead. Refuse cache cleanup when process state is `unknown`.
   - SSH remote window support operates exclusively through loopback CDP and same-origin RPC—never spawn external `ssh` processes.
6. **Cross-Platform Co-Location Boundaries**:
   - macOS native (`native/`) remains the primary line. Platform abstractions belong in `src/platform/`, and Windows-specific code stays strictly inside `windows/`, with zero intrusion into `native/`, `runtime/`, `dict/`, `ui-strings/`, or `assets/`.
   - Windows release manifests and CI pipelines must stay decoupled from macOS `sourceDigest` and macOS release gates. Break large cross-platform changes into focused, reviewable PRs (backend abstraction → helper security boundary → desktop client & CI) without introducing a third desktop stack.

---

## 4. Testing & Verification Gates

Run the relevant test suites locally before opening a pull request:

### Unit & Integration Tests

```bash
npm run test:unit
```

Covers concurrent account transactions, 5-hour/weekly quota fusion, Protobuf/SQLite decoding, usage & cost calculations, and lightweight native behavior checks. Use `npm run test:fast` to run non-native tests only, or `npm run test:native` for lightweight native tests only (partial runs do not emit a release verification stamp).

Contract tests are consolidated by domain under `*-contracts.test.mjs` with isolated scopes, clocks, and filesystem fixtures, scheduled via LPT (largest/heaviest suites first) in `tools/run-tests.mjs`. Full synthetic native UI fixtures (`npm run test:native-ui`, split into 6 parallel Swift suites under `test/native-ui/*.swift`) are excluded from default CI and release gates; run them on demand when changing native UI, and always validate real appearance and interaction manually on an installed build.

Git hooks configured by `npm run setup:dev` (`.githooks/`):
- `pre-commit`: runs staged privacy scanning (`tools/check-privacy.mjs --staged`) and read-only staged Biome lint.
- `pre-push`: runs `npm run test:changed` (`tools/pre-push-gate.mjs` + `tools/change-scope.mjs`) on topic branches, mapping focused edits via the static dependency graph to impacted tests and falling back to full `test:fast` for foundation/high-fanout changes.

CI (`.github/workflows/ci.yml`) shares `tools/change-scope.mjs --ci` for path routing, running platform-independent `unit-and-dict` and `browser-e2e` on `ubuntu-latest` while keeping `native-swift` (Swift `-O`, `test:native`, and Darwin-specific unit tests) on `macos-15`.

### Headless Browser Regression

```bash
node tools/setup-test-browser.mjs
npm run test:browser
```

Launches headless Chromium via CDP to verify runtime injection, Shadow DOM traversal, live toggling, HUD rendering, and protected-element guards.

macOS dev and CI environments (as well as Linux x64 CI runners) use an architecture-matched pinned Chrome Headless Shell (`mac-arm64`, `mac-x64`, or `linux64`) cached under `.cache/` with archive and binary SHA-256 verification (maintained in `tools/setup-test-browser.mjs`). You may override the binary with `CHROME_BIN`; test browsers are never bundled into the application. Use `--suite <core|settings|hud|modern>` or `--filter <name>` with `node test/browser.mjs` to run a focused subset.

### Full Release Gate

```bash
npm run verify
```

Runs privacy checks (`npm run check:privacy`), architecture ratchet checks (`npm run check:arch`: `<= 800` lines per file, `0` circular dependencies, `0` explicit `any`, and `runtime/` `checkJs` via `tsconfig.runtime.json`), orphan build cleanup, TypeScript compilation, runtime bundling, pricing-asset validation, unit/integration & native tests, headless browser regression (`npm run test:browser`), optimized Swift compilation (`-O`), and dictionary coverage gates across all supported Antigravity versions.

Additional commands:

- `npm run dev:mac` — build and launch an incremental `-Onone` `.cache/GravityBox-dev.app` (symlinks `dist/`, `dict/`, `assets/`, defaults to sandboxed `.cache/dev-mac-state`; pass `-- --live` for real user state, `-- --watch` for auto-rebuild, or `-- --build-only`)
- `npm run lint` / `npm run format` — Biome fast static lint (including unused imports/variables across `src/`, `runtime/`, `tools/`, `test/`, and `windows/app/`) and formatting (`biome.json`); `.githooks/pre-commit` also runs staged Biome lint
- `npm run test:changed` — dependency-graph-aware local gate (`tools/change-scope.mjs` + `tools/pre-push-gate.mjs`) that runs only impacted tests for focused changes and falls back to `test:fast` on foundation/high-fanout edits (pass `-- --all` to force full `test:fast`)
- `GRAVITYBOX_UI_SUITE=<suite> npm run test:native-ui` — run a single native AppKit UI suite (`core`, `accounts`, `ssh-usage`, `ssh-privacy`, `usage-quota`, `insights-annual`) in seconds; default runs all 6 suites in parallel
- `npm run verify:strict` — strict release gate
- `npm run check:arch` — zero-debt architecture ratchet gate (`tools/arch-ratchet.json`)
- `npm run audit:poster` — render annual posters with headless Chrome (Orbit engine by default) and fail on G1 horizontal empty bands, G2 2D empty rectangles, or G3 SVG text collisions/overflows (after `npm run build`)
- `node tools/check-docs.mjs --source-only` — verify documentation, audience isolation, and cross-platform manifest version consistency
- `node tools/verify.mjs --target-app-version <x.y.z>` — targeted verification for a single Antigravity version
- `npm run clean:artifacts` — preview cleanable local build/DMG/Rust caches (pass `-- --apply` to delete)
- `npm run screenshots` (or `screenshots:mac` / `screenshots:win` / `screenshots:hud`) — regenerate macOS (44), Windows (44), and HUD (20) 2x Retina screenshots under `assets/screenshots/` (`npm run test:native-ui` runs fast assertions only without writing PNGs unless `GRAVITYBOX_CAPTURE_SCREENSHOTS=1`)
- `npm run release:bump -- <X.Y.Z> [--seal] [--dry-run]` — atomically sync all dual-platform manifests and own Rust crates (without touching third-party `Cargo.lock` entries)
- `npm run package:mac` / `npm run smoke:mac` / `npm run package:mac:full` — build `.app`/`.dmg` and verify DMG hash, bundle layout/signature, bundled Node 22, and UDS IPC loop

### Windows x64 Testing & Packaging

```bash
npm run test:win        # Build backend and run fast tests + Win32 helper & Tauri Rust tests
npm run package:win     # Build self-contained Windows .zip (pass --installer for user-level NSIS .exe)
npm run smoke:win       # Smoke-test packaged Windows bundle/installer and Named Pipe IPC loop
```

Windows CI and packaging run independently in `.github/workflows/ci-windows.yml` and `.github/workflows/package-windows.yml` (`windows-latest`), without blocking day-to-day macOS PRs or draft DMG builds. Public dual-platform releases require green CI on both platforms for the same commit plus Windows installer smoke tests (see Section 7).

---

## 5. Branching & Commit Conventions

Development uses `main` with short-lived topic branches. Push changes after local verification, open a PR, and merge once checks pass.

- `main` is the only long-lived branch and must stay releasable. Name topic branches `feat/…`, `fix/…`, `docs/…`, or `chore/…`, and keep them short-lived; unfinished work stays on its own branch until it is ready.
- CI runs on every PR targeting `main` and again on `main` after merge. Pushes to topic branches do not trigger CI, so open a PR early (a draft PR is fine) to get feedback. The `CI Gate` check must pass before merging.
- Releases are cut from `main`: bump the version and seal `CHANGELOG.md` in a dedicated PR, then tag `vX.Y.Z` on the merged commit. A temporary `release/x.y.x` branch is only needed to patch an older release while `main` holds unreleased work.

We follow [Conventional Commits](https://www.conventionalcommits.org/):

- `feat(scope): describe new feature`
- `fix(scope): describe bug fix`
- `style(native-ui): UI layout or visual polish`
- `refactor(scope): code refactoring or architecture adjustment`
- `test(scope): add or update tests`
- `docs(scope): documentation updates`

---

## 6. Pull Request Workflow

1. Fork the repository to your GitHub account (maintainers may use topic branches directly).
2. Create a branch from `main` (e.g., `feat/your-feature-name`).
3. Implement your changes with matching unit, integration, or browser tests.
4. Run `npm run lint` and `npm run test:changed` (plus `npm test` / `npm run verify` for runtime, dictionary, native, or release-impacting changes; `npm run test:win` on Windows for `src/platform/` or `windows/` changes).
5. Push your branch and open a Pull Request against `Enzoo404/gravitybox:main`.
6. Maintainers will review and merge once CI passes.

---

## 7. Maintenance & Release Process

Test development builds under a separate macOS user account. Renaming the `.app` bundle alone does not isolate production accounts, Keychain entries, or app data—never overwrite your daily production installation with an unverified build.

1. **Version Bump & Pre-Release Checks**: Run `npm run release:bump -- X.Y.Z --seal` to sync all dual-platform manifests (`package*.json`, `windows/app/package*.json`, `tauri.conf.json`, own Rust `Cargo.toml`/`Cargo.lock`, fallback constants, `CHANGELOG.md`, `PROJECT.md`, `SECURITY.md`, `AGENTS.md`, and `.github/ISSUE_TEMPLATE/bug_report.yml`), and verify with `node tools/check-docs.mjs --source-only`, `npm run lint`, and `npm run check:privacy`. (`README.md` and `README_ZH.md` are intentionally decoupled from GravityBox version numbers via `releases/latest` links.) Credit all external contributors whose PRs or issue reports drove changes in `CHANGELOG.md` and release notes. Confirm both `ci.yml` and `ci-windows.yml` pass on `main` before tagging.
2. **Tag & Dual-Platform Draft Assembly**: Push an annotated tag `vX.Y.Z` to trigger **Release** (`release.yml`), which runs macOS (`macos-15`) and Windows (`windows-latest` via reusable `package-windows.yml`) verification, packaging, and smoke tests in parallel, then automatically assembles all 8 dual-platform artifacts (DMG, `.zip`, `-setup.exe`, checksums, and both provenance manifests) into a single **draft Release** without auto-publishing or overwriting existing assets. Numeric stable versions only (`minor` and `patch` ≤ 99).
3. **Draft Notes & Inspection**: Write the bilingual draft Release Notes and lint them with `node tools/release-prepare.mjs lint` (or use `tools/release-prepare.mjs` if an independent Windows re-run needs manual re-attachment without `--clobber`), then verify the complete draft via `node tools/release-control.mjs inspect --require-all-platforms`.
4. **Manual Acceptance, Publish & Auto-Sync**: Download the draft artifacts, verify SHA-256 digests, and test fresh installation, upgrade from the prior stable release, and account/settings retention. Run **Publish Accepted Release** (`publish-release.yml`) from `main` with the verified SHA-256 digests and acceptance confirmation. The workflow re-verifies dual-platform CI, clean-tree source digests, all 8 attachments, and installer smoke records, publishes the exact accepted draft **without rebuilding**, and automatically chains `sync-homebrew-tap.yml` and `sync-scoop-bucket.yml`.
5. **Post-Publish Policy**: Never move published tags or replace published assets—ship fixes under a new version number. Sync Homebrew Tap and Scoop Bucket after publication.

CI and draft verification logs are retained as Actions artifacts for 7 days. To inspect a dual-platform draft without publishing, dispatch **Release** from `main` with `inspect_only` enabled (GitHub requires `contents: write` scoped to that job solely to list drafts via API; the inspection script performs GET requests only). In-app updates target published stable releases only.
