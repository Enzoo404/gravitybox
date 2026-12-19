# Contributing Guide

Thank you for contributing to **GravityBox**! macOS native (`native/`) is the primary line, paired with a co-located, community-supported Windows x64 client isolated under `src/platform/` and `windows/`. External contributors are credited in `CHANGELOG.md` and release notes.

Participation is governed by our [Code of Conduct](./CODE_OF_CONDUCT.md). **Never** report security or privacy vulnerabilities via public issues—use [SECURITY.md](./SECURITY.md).

## 1. Requirements & Quick Start

- **OS**: macOS 14+ (`arm64` official prebuilt; `x86_64` local source build) or Windows 10/11 x64.
- **Toolchains**: Node.js `>=22.15.0 <23` (arch-matched on macOS); Xcode CLI Tools (`swiftc`) on macOS; Rust (`cargo`/`rustc`), WebView2, MSVC Build Tools (plus NSIS for `-setup.exe`) on Windows.
- **Test Browser** (for `test:browser` / `gate`): Google Chrome (`/Applications/Google Chrome.app`), or run `node tools/setup-test-browser.mjs` (or set `CHROME_BIN`).

```bash
git clone https://github.com/Enzoo404/gravitybox.git && cd gravitybox
npm ci
npm run doctor          # Verify local toolchain
npm run setup:dev       # Enable .githooks (pre-commit: gate commit; pre-push: gate push / release)

# Fast daily loop (macOS sandboxed incremental app & unified gate)
npm run dev:mac         # Flags: -- --watch | -- --live | -- --build-only
npm run gate -- commit  # Staged pre-commit check (privacy + Biome lint & diff-scoped format + staged JSON)
npm run gate -- push    # Change-aware parallel gate (AST impacted tests + incremental Swift; pass --all for full fast)
npm run gate -- --fix   # Auto-format modified & added TS/JS (incl. windows/tools) + changed Rust, tighten ratchets, prune stale cache
npm run format:check    # Read-only Biome format check (pass file paths to verify specific files)
```

## 2. Core Engineering Boundaries

1. **Zero Telemetry & Opt-In Outbound Only**: No analytics or unsolicited traffic. Only default-off, read-only outbound syncs are allowed (GitHub Releases, model pricing, pure-data dictionaries—never download/run remote code). Cloud quota polling (`src/account-cloud.ts`) is permanently retired; no `cloudcode-pa`, ACP bridges, or CLI `-p` keep-alive. **Manual Only** quota mode performs zero background polling.
2. **Credential Isolation & Atomic Rollback**: Restrict local credentials/temp files to current user (`0600` on macOS; Windows Credential Manager scoped to official login sync). Redact archived switch histories; account deletion scrubs matching recovery snapshots and legacy `accounts-removed/` records. Never hard-delete user files—use 4-phase atomic rollback and OS Trash / Recycle Bin (`IFileOperation`).
3. **Copyright Isolation & Zero-Patch Attachment**: Never commit upstream binaries (`vendor/`, `app.asar`). `ui-strings/` holds extracted keys/SHA-256 fingerprints; `dict/` holds layered dictionaries. Runtime HUD/UI attach strictly via `127.0.0.1` CDP isolated worlds—never patch, unpack, or re-sign official Antigravity bundles.
4. **Process Safety & Zero External `ssh`**: Never force-kill Antigravity in the background; refuse cache cleanup on `unknown` state. SSH remote support uses loopback CDP + same-origin RPC only—never spawn external `ssh`.
5. **Cross-Platform Co-Location**: Keep shared abstractions in `src/platform/` and Windows code strictly in `windows/` (zero intrusion into `native/`, `runtime/`, `dict/`, `ui-strings/`, `assets/`; excluded from macOS `sourceDigest`). No third desktop stack; split large cross-platform PRs into focused stages.

## 3. Testing, Hooks & Commands

| Command | Scope |
| :--- | :--- |
| `npm run gate -- commit` | Staged pre-commit gate (`<0.5s`: privacy + Biome lint & diff-scoped format on staged modified/added files + staged JSON syntax) |
| `npm run gate -- push` | Change-aware parallel DAG gate (`tools/gate/scope.mjs` AST dependency graph + incremental Swift + Rust/frontend checks) |
| `npm run gate` (`pr`) | Full PR gate with `.cache/gate/` content-addressed cache: privacy v2 (high-entropy), Biome, arch-ratchet v2, three-stack IPC & security invariants, workflow & dependency audits, docs/contracts, LPT unit tests, SQLite persistence migration, core coverage ratchet, dictionary gates, headless browser E2E, poster visual audit, incremental native Swift tests |
| `npm run gate -- release` | Zero-cache (`--no-cache`) full release gate + Swift `-O -whole-module-optimization` + strict consistency check + `.cache/gate/verified-release.json` stamp (single version via `--target-app-version <x.y.z>`) |
| `npm run gate -- --explain` / `--fix` / `--failed-first` / `--sarif` | Dry-run DAG & cache preview / auto-fix formats & ratchets / prioritize last-failed suites / export SARIF 2.1.0 |
| `npm run dev:mac` | Incremental `-Onone` `.cache/GravityBox-dev.app` (symlinks `dist/`/`dict/`/`assets/`, sandbox `.cache/dev-mac-state`) |
| `npm run lint` / `format` / `format:check` | Biome static lint (correctness, security, React 19 hooks), write-mode formatting, and read-only format verification (`biome format`) |
| `npm run test:unit` / `test:fast` / `test:native` | Full unit+native, non-native fast, or lightweight native tests (historical-timing LPT-scheduled in `tools/run-tests.mjs`) |
| `npm run test:native-ui` | 6 parallel AppKit UI suites (`test/native-ui/*.swift`); single suite via `GRAVITYBOX_UI_SUITE=<core\|accounts\|ssh-usage\|ssh-privacy\|usage-quota\|insights-annual>` |
| `npm run test:browser` | 4-way parallel headless Chromium CDP regression (`node tools/setup-test-browser.mjs` pins `mac-arm64`/`mac-x64`/`linux64` with archive+binary SHA-256; filter via `--suite <core\|settings\|hud\|modern>` or `--filter <name>`) |
| `npm run audit:poster` | Headless Chrome audit for Orbit annual posters (fails on G1/G2 empty regions or G3 text overlaps; integrated into `browser-e2e` CI) |
| `node tools/check-docs.mjs --source-only` | Doc sync, audience isolation (`README.md` EN-only), and cross-platform manifest version check |
| `npm run screenshots` | Regenerate 2x Retina assets (`screenshots:mac` 44 / `screenshots:win` 44 / `screenshots:hud` 20); `test:native-ui` only writes PNGs with `GRAVITYBOX_CAPTURE_SCREENSHOTS=1` |
| `npm run package:mac` / `smoke:mac` / `package:mac:full` | Build `.app`/`.dmg`, run artifact forensics (`tools/gate/artifact-forensics.mjs`), and verify hash, signature, bundled Node 22, and UDS IPC loop |
| `npm run test:win` / `package:win` / `smoke:win` | Windows backend+Rust tests (`cargo fmt --check` + `cargo clippy --all-targets -- -D warnings`), `.zip`/`-setup.exe`, and Named Pipe IPC smoke test |
| `npm run release:bump -- <X.Y.Z> [--seal] [--dry-run]` | Atomically sync all dual-platform manifests & own Rust crates (untouched third-party `Cargo.lock`) |
| `npm run clean:artifacts` | Preview cleanable local build/DMG/Rust caches (pass `-- --apply` to delete) |

**Git Hooks & CI**: `.githooks/pre-commit` runs `gate commit`; `pre-push` runs `gate push` on topic branches and `gate release` on `main`/`release/*`/tags. Both `.github/workflows/ci.yml` and `.github/workflows/ci-windows.yml` share the single routing source of truth `tools/gate/scope.mjs --ci`, running static/security/SARIF gates, `unit-and-dict`, `browser-e2e` (+ `poster-audit`), `native-swift` (+ core coverage ratchet), and Windows `fmt`/`clippy -D warnings`/Tauri checks. Weekly security & dependency audits run via `.github/workflows/security-audit.yml`; `release.yml` attests SLSA Build Provenance for macOS DMG and Windows ZIP/EXE artifacts.

## 4. Branching, Commits & PR Workflow

- **Trunk-Based**: `main` is the sole releasable branch (`CI Gate` required). Use short-lived topic branches (`feat/`, `fix/`, `docs/`, `chore/`); unfinished work stays off `main`. CI triggers on PRs and `main`/`release/**` pushes (open a draft PR for early CI). Cut releases from `main`; create temporary `release/x.y.x` only to patch older releases while `main` has unreleased commits.
- **Conventional Commits**: `feat(scope): ...`, `fix(scope): ...`, `style(native-ui): ...`, `refactor(scope): ...`, `test(scope): ...`, `docs(scope): ...`.
- **PR Steps**: Fork (or branch from `main`) → implement with tests → run `npm run gate -- push` (or `npm run gate -- pr` for runtime, dict, native, or release changes; `npm run test:win` on Windows for `src/platform/` or `windows/`) → open PR against `Enzoo404/gravitybox:main`.

## 5. Maintenance & Release Process

Test dev builds under a separate macOS user account—renaming `.app` does not isolate production accounts, Keychain, or app data.

1. **Bump & Pre-Release PR**: Run `npm run release:bump -- X.Y.Z --seal` to sync all manifests (`package*.json`, `windows/app/package*.json`, `tauri.conf.json`, own Rust `Cargo.toml`/`Cargo.lock`, fallbacks, `CHANGELOG.md`, `PROJECT.md`, `SECURITY.md`, `AGENTS.md`, `assets/screenshots/README.md`, `bug_report.yml`), verify with `node tools/check-docs.mjs --source-only`, `npm run lint`, and `node tools/check-privacy.mjs` (`README*.md` stays version-decoupled via `releases/latest`), credit contributors, merge to `main`, and ensure both `ci.yml` and `ci-windows.yml` pass.
2. **Tag & Dual-Platform Draft**: Push annotated tag `vX.Y.Z` (numeric semver, `minor`/`patch <= 99`) to trigger `release.yml`, which builds/smokes macOS (`macos-15`) and Windows (`windows-latest` via `package-windows.yml`) in parallel and assembles all 8 artifacts (DMG, `.zip`, `-setup.exe`, checksums, provenance manifests) into a single **draft Release** without auto-publishing or clobbering.
3. **Notes & Inspection**: Write bilingual draft notes, lint via `node tools/release-prepare.mjs lint` (use `release-prepare.mjs` without `--clobber` if manually re-attaching a Windows re-run), and verify via `node tools/release-control.mjs inspect --require-all-platforms`.
4. **Acceptance, Publish & Sync**: Verify downloaded SHA-256 digests, fresh install, upgrade, and data retention. Run `publish-release.yml` from `main` with verified hashes—it re-verifies dual-platform CI, source digests, all 8 assets, and smoke records, publishes the exact draft **without rebuilding**, and chains `sync-homebrew-tap.yml` + `sync-scoop-bucket.yml`.
5. **Immutability**: Never move published tags or overwrite assets—ship a new version. In-app updates target published stable releases only. CI/draft logs retain 7 days; inspect drafts via `release.yml` with `inspect_only` (GET-only despite GitHub's `contents: write` draft-listing requirement).
