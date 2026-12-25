<div align="center">
  <a href="https://github.com/Enzoo404/gravitybox">
    <img src="assets/master-1024.png" alt="GravityBox Logo" width="64" height="64" />
  </a>

  <h1>GravityBox — Google Antigravity 2.0 Companion</h1>

  <p>
    <strong>In-IDE Telemetry HUD, Quotas, Cost Analytics &amp; Multi-Account Companion for Google Antigravity</strong><br />
    100% Local · Zero Binary Patches · No-TUN Proxy · Safe Account Switching
  </p>

  <p>
    <b>English</b> &nbsp;|&nbsp; <a href="./README_ZH.md"><b>简体中文</b></a>
  </p>

  <p>
    <a href="https://github.com/Enzoo404/gravitybox/releases/latest"><img src="https://img.shields.io/github/v/release/Enzoo404/gravitybox?style=flat-square&color=2563EB" alt="Latest Release"></a>
    <a href="https://github.com/Enzoo404/gravitybox/releases"><img src="https://img.shields.io/github/downloads/Enzoo404/gravitybox/total?style=flat-square&color=0EA5E9&label=Downloads" alt="Total Downloads"></a>
    <a href="#install--platforms"><img src="https://img.shields.io/badge/platform-macOS%20%C2%B7%20Windows-111827?style=flat-square" alt="macOS and Windows"></a>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-10B981?style=flat-square" alt="MIT License"></a>
  </p>

  <p>
    <a href="#features">Features</a> ·
    <a href="#in-ide-telemetry-hud">Telemetry HUD</a> ·
    <a href="#console-previews">Console</a> ·
    <a href="#install--platforms">Install</a> ·
    <a href="#security--privacy">Security</a> ·
    <a href="#architecture--build">Build</a>
  </p>
</div>

<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/macos/en-hero-dark.png" />
    <img src="assets/screenshots/macos/en-hero.png" alt="GravityBox Native Console and Menu Bar Floating Panel" width="100%" />
  </picture>
  <sub><em>macOS native 6-page console &amp; menu bar panel (Swift 6 / AppKit, Light &amp; Dark) · Windows x64 (Preview) ships a Tauri 2 / React console &amp; tray panel for shared workflows (plus optional browser OAuth)</em><br /><a href="#install--platforms">Install: Homebrew · Scoop · Releases ↓</a></sub>
</div>

---

## Features

> **100% local · Zero telemetry · Zero binary patches · No API proxy · MIT**

**GravityBox** adds telemetry, quota visibility, API cost analytics, insights, and safe multi-account control to official **Google Antigravity** stable via three surfaces—an **In-IDE HUD**, a **Menu Bar / System Tray Panel** (`⌘1/2/3`), and a **6-Page Desktop Console** (Overview, Accounts, Usage, Insights, Settings, About)—over loopback CDP and read-only analytics without touching the official bundle.

### Why Zero-Patch?

| Dimension | Typical Workarounds | GravityBox |
| :--- | :--- | :--- |
| **Official Bundle** | Patch `app.asar` (breaks every Antigravity update) | **Loopback CDP isolated world** — official bundle untouched |
| **Quota &amp; Risk** | Cloud API polling or reverse proxies | **Local/SSH `language_server` only** + Manual-Only zero-polling |
| **Footprint** | Separate tools for HUD, quotas, accounts &amp; proxy | **One native app** (macOS Swift 6 / Windows Tauri 2) |

| Feature | Highlights |
| :--- | :--- |
| **In-IDE Telemetry HUD** | Native-themed 3-capsule toolbar under every chat composer (including BTW side panes): turn time, `tok/s`, total tokens, KV cache hit, compactions, and live context fill with upward breakdown popovers. |
| **5h &amp; Weekly Quotas** | Real-time **5-Hour**, **Weekly**, and high-tier pools from local/SSH `language_server` (zero cloud polling), **Manual Only** zero-background mode, and **Standby Advisor**. |
| **Cost, Speed &amp; Effort** | Unified single-table SQLite ledger (desktop + `agy` CLI, `#49`) with zero-worker unchanged-disk summary reuse, **Est. API Cost** (opt-in pricing sync), weighted `tok/s`, **By Model \| By Effort**, **5h / Weekly Quota Cycle** filters, **100% Quota Value**, calendar presets, and JSON/CSV **Request Logs** (`#35`). |
| **Insights &amp; Annual Replay** | 8 Zero-PII Bento cards (**Developer Profile**, **Model Mix**, **Compute Value**, **Cache Hit**, **Quota Value**, **Coding Rhythm**, **Session Depth &amp; Turn Duration**, **Token Velocity**), detail sheets with **Share** (offline PNG &amp; clipboard), and local Orbit SVG **Annual Replay** (3:4 gallery, 6 chapters + panoramic scroll). |
| **Accounts &amp; Masking** | Capture live sessions, JSON import/export, local third-party credential scan (`#51`; optional browser OAuth on Windows), `agy` CLI sync, 1-key privacy masking (`⇧⌘M` / `Ctrl+Shift+M`), and 4-phase atomic switching with rollback. |
| **No-TUN Proxy &amp; Trim** | System or manual `http(s)://` proxy injection (with shell-override alerts) and allowlisted cache trim to macOS Trash / Windows Recycle Bin (fallback to in-app `maintenance-trash` with undo only if Recycle Bin is unavailable). |
| **SSH Remote** | Extends HUD, per-host quotas, and unified ledger sync to Antigravity `2.33.0+` SSH windows over local CDP without spawning external `ssh`. |

---

## In-IDE Telemetry HUD

<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/hud/en-hud-dark.png" />
    <img src="assets/screenshots/hud/en-hud.png" alt="In-IDE Telemetry HUD and Token Usage Popover" width="94%" />
  </picture>
</div>

<br />

<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/hud/en-hud-capsules-dark.png" />
    <img src="assets/screenshots/hud/en-hud-capsules.png" alt="Close-up of the three always-on HUD capsules" width="82%" />
  </picture>
</div>

| Capsule | Example | Meaning |
| :--- | :--- | :--- |
| **1. Session &amp; Speed** | `Gray` / `Solid Blue` / `Breathing Blue` + `3T · Turn 18s · 90 tok/s · 2` | Foreground state (idle/background, thinking/streaming, tool call), turns, turn elapsed, output speed, active subagents. |
| **2. Tokens &amp; Cache** | `58.6M tok · CacheHit 97%` | Cumulative session + subagent tokens and prompt cache reuse ratio. |
| **3. Context Meter** | Badge (`1`/`2`/`3+`) + `Hydrogen` + Meter (`66%`) | Compaction badge (when `≥ 1`), active model, live context fill (`~` = estimated capacity). |

Hover or click any capsule for its upward popover (`Esc` or click outside to close):

<table>
  <tr>
    <td width="33.3%" align="center">
      <b>Session Stats</b><br /><br />
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/hud/en-hud-card-session-dark.png" />
        <img src="assets/screenshots/hud/en-hud-card-session.png" alt="Session Stats Popover" width="100%" />
      </picture>
    </td>
    <td width="33.3%" align="center">
      <b>Token Usage</b><br /><br />
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/hud/en-hud-card-tokens-dark.png" />
        <img src="assets/screenshots/hud/en-hud-card-tokens.png" alt="Token Usage Popover" width="100%" />
      </picture>
    </td>
    <td width="33.3%" align="center">
      <b>Current Context</b><br /><br />
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/hud/en-hud-card-context-dark.png" />
        <img src="assets/screenshots/hud/en-hud-card-context.png" alt="Current Context Popover with Prior Model Context" width="100%" />
      </picture>
    </td>
  </tr>
</table>

<details>
<summary>Popover breakdown &amp; Orchestrator context tracking</summary>

- **Session Stats**: Model vs. deduplicated Tool duration, overall &amp; latest TTFT/TPS, and subagent step counts.
- **Token Usage**: Uncached Input, Cached Read, Cache Write, Output (`Reasoning / Reply` when available), step-locked API cost (`≥ $X` if unpriced models exist), and Cache Saved.
- **Current Context**: Single-line header + role pill (`Exec` / `Plan`), two-color fill bar (Cached vs. Uncached), step cache reuse, compactions, latest output, model peak, and unified **Prior Model Context** preserving Orchestrator roles across truncation.

</details>

---

## Console Previews

> *Screenshots show verified macOS Swift 6 / AppKit. Windows x64 (Preview) ships a Tauri 2 / React 19 6-page console (`Overview · Accounts · Usage · Insights · Settings · About`) and tray panel (see [`CHANGELOG.md`](./CHANGELOG.md) for per-release verification).*

<table>
  <tr>
    <td width="50%" align="center">
      <b>Overview</b><br /><br />
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/macos/en-dark-overview.png" />
        <img src="assets/screenshots/macos/en-overview.png" alt="GravityBox Overview" width="100%" />
      </picture>
    </td>
    <td width="50%" align="center">
      <b>Accounts</b><br /><br />
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/macos/en-dark-accounts.png" />
        <img src="assets/screenshots/macos/en-accounts.png" alt="GravityBox Accounts" width="100%" />
      </picture>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <b>Usage &amp; API Cost</b><br /><br />
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/macos/en-dark-usage.png" />
        <img src="assets/screenshots/macos/en-usage.png" alt="GravityBox Usage" width="100%" />
      </picture>
    </td>
    <td width="50%" align="center">
      <b>Insights</b><br /><br />
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/macos/en-dark-insights.png" />
        <img src="assets/screenshots/macos/en-insights.png" alt="GravityBox Insights" width="100%" />
      </picture>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <b>Settings</b><br /><br />
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/macos/en-dark-settings.png" />
        <img src="assets/screenshots/macos/en-settings.png" alt="GravityBox Settings" width="100%" />
      </picture>
    </td>
    <td width="50%" align="center">
      <b>About &amp; Updates</b><br /><br />
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/macos/en-dark-about.png" />
        <img src="assets/screenshots/macos/en-about.png" alt="About GravityBox" width="100%" />
      </picture>
    </td>
  </tr>
</table>

<details>
<summary>More previews: Menu Bar Floating Panel and Storage Maintenance</summary>
<br />
<table>
  <tr>
    <td width="33.3%" align="center">
      <b>Menu Bar · Usage</b><br /><br />
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/macos/en-dark-menubar.png" />
        <img src="assets/screenshots/macos/en-menubar.png" alt="Menu Bar Usage" width="100%" />
      </picture>
    </td>
    <td width="33.3%" align="center">
      <b>Menu Bar · Quota</b><br /><br />
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/macos/en-dark-menubar-quota.png" />
        <img src="assets/screenshots/macos/en-menubar-quota.png" alt="Menu Bar Quota" width="100%" />
      </picture>
    </td>
    <td width="33.3%" align="center">
      <b>Menu Bar · Accounts</b><br /><br />
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/macos/en-dark-menubar-accounts.png" />
        <img src="assets/screenshots/macos/en-menubar-accounts.png" alt="Menu Bar Accounts" width="100%" />
      </picture>
    </td>
  </tr>
  <tr>
    <td colspan="3" align="center">
      <b>Storage &amp; Maintenance (Trash + Undo)</b><br /><br />
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/macos/en-dark-maintenance.png" />
        <img src="assets/screenshots/macos/en-maintenance.png" alt="Storage Maintenance" width="68%" />
      </picture>
    </td>
  </tr>
</table>
</details>

---

## Install & Platforms

Requires official stable **Antigravity** (verified `2.23.0`–`2.43.1`; newer builds may work via adaptive fallback but are not yet verified; see [`CHANGELOG.md`](./CHANGELOG.md) for Windows status).

**macOS 14+ (Apple Silicon)** — Homebrew (or `arm64.dmg` from [Releases](https://github.com/Enzoo404/gravitybox/releases/latest); clear Gatekeeper once):
```bash
brew install --cask enzoo404/tap/gravitybox
xattr -cr /Applications/GravityBox.app
```

**Windows 10/11 (x64 · Preview)** — Scoop (or `-setup.exe` / `.zip` from [Releases](https://github.com/Enzoo404/gravitybox/releases/latest); requires WebView2):
```powershell
scoop bucket add enzoo404 https://github.com/Enzoo404/scoop-bucket
scoop install gravitybox
```

<details>
<summary>Alternative: PowerShell installer &amp; SmartScreen note</summary>

Prefer inspecting before running? Review [`tools/install-win.ps1`](https://github.com/Enzoo404/gravitybox/blob/main/tools/install-win.ps1) or download `.zip` / `-setup.exe` with `.sha256` from [Releases](https://github.com/Enzoo404/gravitybox/releases/latest):

```powershell
irm https://raw.githubusercontent.com/Enzoo404/gravitybox/main/tools/install-win.ps1 | iex
```

Unsigned open-source builds trigger SmartScreen—click **More info → Run anyway**.

</details>

- **macOS Intel (`x86_64`)**: Local source build — Node 22 + Xcode CLT (`node tools/setup-test-browser.mjs` if Chrome is absent), then `npm ci && npm run package:mac`.
- **Connect, Upgrade &amp; Uninstall**: Launch Antigravity from **GravityBox** (or click **Safe Relaunch to Connect**). Upgrades preserve `~/Library/Application Support/GravityBox` and `%APPDATA%\GravityBox`; uninstalling never touches Antigravity files.

---

## Security & Privacy

| Guarantee | Mechanism |
| :--- | :--- |
| **Zero Telemetry &amp; Opt-In Outbound** | No analytics, cloud quota polling, or proxies. **Remote pricing sync** (pure-data read-only, never executes code) and **update checks** (Release metadata; SHA-256-verified `.dmg`/`-setup.exe` only when initiated or enabled) default to **Off**. **Manual Only** performs zero background polling. |
| **Untouched Official Bundle** | Loopback (`127.0.0.1`) CDP isolated worlds + read-only analytics only; official `state.vscdb` login rows and OS credentials are modified only during an explicitly confirmed account switch. |
| **Credential Isolation** | Conversations/workspaces stay untouched. Local pool (`accounts/<id>.json`) lives in user profile (`0600` macOS / profile ACLs Windows — not encryption); macOS Keychain &amp; Windows Credential Manager (`2560`-byte guard + zeroization) sync official login state. Windows IPC uses a client-verified (PID/SID/integrity) Named Pipe + 256-bit `authToken` and strict Tauri CSP. |
| **Masking &amp; Safe Cleanup** | `⇧⌘M` / `Ctrl+Shift+M` redacts UI, alerts, SSH labels, accessibility labels, and request-log exports (JSON/CSV). Account deletion scrubs completed recovery snapshots (queuing retry + UI notice if blocked). Cache cleanup uses OS Trash / Recycle Bin (`IFileOperation`, `maintenance-trash` fallback only if unavailable). See [`SECURITY.md`](./SECURITY.md). |

---

## Architecture & Build

<details>
<summary>Architecture overview diagram</summary>

```mermaid
flowchart LR
  UI["Desktop UI<br/>macOS: Swift 6 / AppKit · Win: Tauri 2 / React"] <-->|"macOS: UDS · Win: Client-Verified Named Pipe + authToken"| Core["Core Engine (Node 22 / TypeScript)<br/>4-Phase Switch · SQLite Ledger · Quota Fusion"]
  Core -->|"Loopback CDP (Zero Binary Mod)"| IDE["Official Antigravity Stable<br/>In-IDE Telemetry HUD"]
  Core -->|"Read-Only Analytics · Confirmed Switch Writes · Trash/Recycle Bin"| Local["Local App Data & Credentials<br/>macOS App Support / Keychain · Win %APPDATA% / CredMan"]
```

</details>

<details>
<summary>Building from source &amp; repository layout (macOS / Windows)</summary>

<p>
  <a href="https://github.com/Enzoo404/gravitybox/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/Enzoo404/gravitybox/ci.yml?branch=main&style=flat-square&logo=github&label=macOS%20CI" alt="macOS CI Status"></a>
  <a href="https://github.com/Enzoo404/gravitybox/actions/workflows/ci-windows.yml"><img src="https://img.shields.io/github/actions/workflow/status/Enzoo404/gravitybox/ci-windows.yml?branch=main&style=flat-square&logo=github&label=Windows%20CI" alt="Windows CI Status"></a>
</p>

Requires **Node.js `>=22.15.0 <23`**, **Xcode CLT** on macOS (+ Chrome or `node tools/setup-test-browser.mjs` for `gate`/`package:mac`), or **Rust + MSVC + WebView2** (+ NSIS for `.exe`) on Windows. See [`CONTRIBUTING.md`](./CONTRIBUTING.md) &amp; [`PROJECT.md`](./PROJECT.md).

```bash
git clone https://github.com/Enzoo404/gravitybox.git && cd gravitybox && npm ci # Installs dependencies and configures .githooks automatically
npm run setup:dev       # Verify toolchain and re-enable Git hooks manually if needed
npm run dev:mac         # Incremental sandboxed macOS dev app (-- --watch / -- --live)
npm run lint            # Fast Biome static lint
npm run gate -- push    # Change-aware parallel DAG gate (AST impacted tests + incremental Swift)
npm test                # Build TS, check pricing, run unit/integration tests
npm run gate -- pr      # Full PR gate: privacy, arch ratchet, invariants, tests, browser E2E, native Swift
npm run gate -- release # Zero-cache release gate + Swift -O + release verification stamp
npm run package:mac     # Build .app & .dmg for host macOS arch (arm64 / x86_64)
npm run test:win        # Fast backend + Win32 helper & Tauri Rust tests (Windows)
npm run package:win     # Self-contained Windows .zip (--installer for NSIS .exe)
```

```text
gravitybox/
├── native/       # Swift 6 / AppKit 6-page console, MenuFloatingPanel, Annual Replay & updater (macOS)
├── src/          # Node 22 / TS core (accounts/, controller/, hud/, insights/, ipc/, poster/, usage/, platform/, upstream/)
├── windows/      # Co-located Windows x64 client (win-helper Rust Win32 + Tauri 2 / React)
├── runtime/      # CDP isolated-world Telemetry HUD & theme sync (checkJs verified)
├── assets/       # Icons, model catalog, pricing feed, Retina screenshots
├── test/         # Domain unit/integration, parallel Chromium E2E (browser/), parallel Swift UI (native-ui/)
└── tools/        # Incremental Swift/dev, change-scope routing, gates, packaging & release automation
```

</details>

---

## FAQ

<details>
<summary><b>Why must Antigravity be closed before switching accounts?</b></summary>

Running Antigravity locks `state.vscdb` and credentials. GravityBox verifies a graceful exit first (never force-killing active windows; on Windows, terminating an isolated windowless background process requires explicit user confirmation), then writes `state.vscdb`, OS credentials, and `agy` CLI config in a 4-phase snapshot transaction. Pre-commit failures auto-rollback; ambiguous commits halt and keep recovery data for manual review.

</details>

<details>
<summary><b>How does GravityBox survive Antigravity 2.0 updates without patching <code>app.asar</code>?</b></summary>

It attaches at runtime via loopback (`127.0.0.1`) CDP isolated worlds and read-only SQLite, leaving official binaries and `app.asar` untouched.

</details>

<details>
<summary><b>Antigravity <code>2.33.0+</code> shows "Debug Port Missing" (<code>--remote-debugging-port=0</code>) — how do I fix it?</b></summary>

Launch Antigravity from **GravityBox** (or enable **Settings → Auto-Open Antigravity on Launch**), or click **Safe Relaunch to Connect** on Overview for a graceful restart (never silently force-killing active windows; ending a leftover windowless process on Windows requires confirmation).

</details>

<details>
<summary><b>How do I configure an HTTP/HTTPS proxy without TUN mode?</b></summary>

Go to **Settings → Proxy Forwarding (No TUN)** and pick **Follow System Proxy** or **Manual** (`http(s)://host:port`). GravityBox injects proxy env vars directly and warns on shell overrides.

</details>

<details>
<summary><b>Does account switching sync <code>agy</code> CLI tokens or poll cloud quota APIs?</b></summary>

Yes for existing same-origin `agy` CLI OAuth files (`@google/gemini-cli` stays isolated). Direct `cloudcode-pa` polling is retired—quotas read solely from running local/SSH `language_server` processes, with zero-background **Manual Only** mode.

</details>

<details>
<summary><b>Why do Gatekeeper (<code>xattr -cr</code>) or SmartScreen warn on first launch?</b></summary>

Open-source builds are not commercially notarized/signed: run `xattr -cr /Applications/GravityBox.app` once on macOS, or click **More info → Run anyway** on Windows. Releases ship `.sha256` checksums and **SLSA Build Provenance** attestations.

</details>

---

## Contributing, Acknowledgements & License

See [`CONTRIBUTING.md`](./CONTRIBUTING.md), [`CODE_OF_CONDUCT.md`](./CODE_OF_CONDUCT.md), [`SECURITY.md`](./SECURITY.md), and [`CHANGELOG.md`](./CHANGELOG.md). Report issues on [GitHub Issues](https://github.com/Enzoo404/gravitybox/issues).

**Acknowledgements**: `@Agonie0v0`, `@lvyandev`, `@dysonkai`, `@Allenbayern`, `@willingning-coder`, `@YangFuting`, `@MongoRolls`, `@CodingOX`, `@wjf2016`, `@huaxu0098`, everyone in [`CHANGELOG.md`](./CHANGELOG.md), and [LINUX DO](https://linux.do/).

<p align="center">
  <sub><a href="./LICENSE">MIT License</a> · Third-party notices: <a href="./THIRD_PARTY_NOTICES.md">THIRD_PARTY_NOTICES.md</a> · Not affiliated with or endorsed by Google, Apple, or Microsoft.</sub>
</p>
