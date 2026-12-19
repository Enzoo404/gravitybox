# GravityBox (`v1.4.3`)

Repository instructions for local contributors and coding agents to maintain CI parity.

## 1. Formatting & Linting Policy (Diff-Scoped Biome)

- **Managed paths** (configured in `biome.json`): `src/**/*.ts`, `runtime/**/*.js`, `tools/**/*.mjs`, `test/**/*.mjs`, `windows/app/src/**/*.{ts,tsx}`, `windows/app/scripts/**/*.mjs`, and `windows/tools/**/*.mjs`.
- **Diff-scoped enforcement**: Biome formatting is enforced on all **modified and added** managed TS/JS files across `.githooks/pre-commit`, `.githooks/pre-push`, `npm run gate`, and Pull Request CI (`docs-check` in `.github/workflows/ci.yml`).
- **Do not reformat untouched legacy files**: Avoid running `npm run format` across the whole repository; format only the files you add or modify.

### Local Verification & Auto-Fix Commands

```bash
# Check staged modified/added files (matches .githooks/pre-commit)
npm run gate -- commit

# Auto-format all modified & added managed TS/JS files (including windows/tools),
# changed Rust crates, tighten arch ratchets, and prune stale gate cache
npm run gate -- --fix

# Read-only Biome format check (pass specific paths to check only your diff)
npm run format:check -- <path/to/file.ts>

# Static Biome lint across managed paths
npm run lint
```

## 2. CI Parity & Pre-Push Verification

Before opening or updating a pull request, run the same gates that CI runs:

```bash
# Fast change-aware gate (AST-impacted unit tests + static gates)
npm run gate -- push

# Static CI parity gates (docs, privacy, arch, biome, invariants, workflow-sec, dep-audit, release-contracts)
node tools/gate.mjs pr --only docs-source,privacy,arch,biome,invariants,workflow-sec,dep-audit,release-contracts --no-cache --strict

# Build & fast non-native unit tests
npm run test:fast

# Doc consistency & privacy checks
node tools/check-docs.mjs --source-only
node tools/check-privacy.mjs
```

In CI, `tools/gate/scope.mjs` resolves changed files from `BASE_SHA` and `GITHUB_EVENT_NAME` (requiring `actions/checkout` with `fetch-depth: 0`) and fails loudly if base commit resolution fails.

## 3. Core Engineering Guardrails

1. **Zero Telemetry & Opt-In Outbound Only**: Never add analytics, telemetry SDKs, or unsolicited outbound requests. Cloud quota polling (`src/account-cloud.ts`) is permanently retired.
2. **Privacy & Credentials**: Never commit real emails, OAuth tokens, local user paths, or upstream binaries (`vendor/`, `app.asar`).
3. **Cross-Platform Isolation**: Keep shared abstractions in `src/platform/` and Windows-specific code in `windows/` without intruding into `native/`, `runtime/`, `dict/`, `ui-strings/`, or `assets/`.
4. **No External `ssh` Spawn**: SSH remote features use loopback CDP and same-origin RPC only.
