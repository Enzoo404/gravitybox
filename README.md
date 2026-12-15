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
  <sub><em>macOS native 6-page console &amp; menu bar panel (Swift 6 / AppKit, Light &amp; Dark) — Windows x64 (Preview) ships a Tauri 2 / React console &amp; tray panel covering shared core workflows (plus optional browser OAuth sign-in when configured)</em><br /><a href="#install--platforms">Install: Homebrew · Scoop · Releases ↓</a></sub>
</div>

---

## Features

> **100% local · Zero telemetry · Zero binary patches · No API proxy · Open source (MIT)**

**GravityBox** brings real-time observability, quota clarity, API cost analytics, insights, and multi-account control to the official stable release of **Google Antigravity**. Across three surfaces—an **In-IDE HUD** beneath each chat composer, a **Menu Bar / System Tray Panel** (`⌘1/2/3`), and a **6-Page Desktop Console** (Overview, Accounts, Usage, Insights, Settings, About)—everything runs locally over loopback CDP and read-only usage analytics without ever touching the official Antigravity application bundle (official login records are written only when you explicitly confirm an account switch).

### Why Zero-Patch?

| Dimension | Typical Workarounds | GravityBox |
| :--- | :--- | :--- |
| **Official Bundle** | Unpack or patch `app.asar` (breaks on every Antigravity update) | **Loopback CDP isolated world** — official bundle untouched |
| **Quota &amp; Risk** | Cloud API polling or reverse proxies carry account risk | **Reads local/SSH `language_server` only** + Manual-Only zero-polling mode |
| **Footprint** | Juggling separate tools for HUD telemetry, quota tracking, account switching &amp; proxy forwarding | **One native app** (macOS Swift 6 / Windows Tauri 2) covering all four |

| Feature | What It Gives You |
| :--- | :--- |
| **In-IDE Telemetry HUD** | Embeds a native-themed 3-capsule toolbar below every chat composer (including BTW side panes) displaying turn duration, `tok/s`, total tokens, KV cache hit rate, compactions, and live context fill—with upward breakdown popovers. |
| **5h &amp; Weekly Quota Clarity** | Reads real-time **5-Hour**, **Weekly**, and standalone high-tier pools directly from local or SSH `language_server` processes (zero cloud API polling), with **Manual Only** zero-background mode and **Standby Advisor**. |
| **API Cost, Speed &amp; Effort Analytics** | Read-only SQLite ledger (covering both Antigravity desktop &amp; same-origin `agy` CLI sessions, `#49`) tracks **Est. API Cost** (plus optional live pricing sync), weighted **Output Speed** (`tok/s`), **By Model \| By Effort** breakdowns, official **5h / Weekly Quota Cycle** filters, **100% Quota Value** estimates, natural calendar presets, and JSON/CSV exportable **Request Logs** (`#35`). |
| **Local Coding Insights &amp; Annual Replay** | Dedicated **Insights** page with 8 Bento cards (**Developer Profile**, **Model Mix**, **Compute Value**, **Cache Hit**, **Quota Value**, **Coding Rhythm**, **Session Depth &amp; Turn Duration**, **Token Velocity**), interactive detail sheets with unified **Share** menu (offline PNG export &amp; clipboard copy), and the **Annual Replay** 3:4 vertical poster gallery powered by the local Orbit SVG engine (6 chapters + panoramic year scroll)—all computed locally with Zero-PII. |
| **Safe Account Switching &amp; Masking** | Capture live sessions, batch-import/export JSON or auto-scan local third-party Antigravity tool credentials (`#51`; Windows also offers optional browser OAuth sign-in when configured), sync `agy` CLI tokens, redact names, emails, and SSH host labels with one hotkey (`⇧⌘M` / `Ctrl+Shift+M`), and switch cleanly via a 4-phase atomic transaction with rollback safeguards. |
| **Proxy Forwarding (No TUN) &amp; Storage Trim** | Inject system or manual `http(s)://` proxies into Antigravity without TUN mode (plus shell-override alerts), and move allowlisted runtime caches safely to macOS Trash or Windows Recycle Bin (restorable from OS Trash/Recycle Bin; Windows falls back to an in-app `maintenance-trash` folder with in-app undo only if Recycle Bin is unavailable). |
| **SSH Remote &amp; Unified Ledger** | Extends the live HUD, read-only per-host quotas, and incremental usage sync to Antigravity `2.33.0+` SSH remote windows over local CDP—without spawning external `ssh` processes. |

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

| Capsule | Example Readout | What It Shows |
| :--- | :--- | :--- |
| **1. Session & Speed** | `Gray` / `Solid Blue` / `Breathing Blue` dot + `3T · Turn 18s · 90 tok/s · 2` | Foreground state (**Gray** idle/background-only, **Solid Blue** thinking/streaming, **Breathing Blue** tool call), user turns, turn elapsed time, output speed, and active subagents. |
| **2. Tokens & Cache** | `58.6M tok · CacheHit 97%` | Cumulative session + subagent token volume and prompt cache reuse ratio. |
| **3. Context Meter** | Badge (`1` / `2` / `3+`) + `Hydrogen` + Meter (`66%`) | Optional compaction count badge (appears once compacted), active model tag, and live context fill (`~` marks an estimate when capacity is omitted). |

Hover or click any capsule to inspect its upward breakdown (`Esc` or click outside to dismiss):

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

- **Session Stats**: Splits Model vs. Tool duration (concurrent tool intervals deduplicated), overall Avg TTFT/TPS, latest step TTFT/TPS, and subagent step counts.
- **Token Usage**: Breaks down Uncached Input, Cached Read, Cache Write, and Output (`Reasoning / Reply` split when available), plus step-locked API dollar spend (`≥ $X` when an unpriced model is present) and Cache Saved.
- **Current Context**: Single-line header with role pill (`Exec` / `Plan`), two-color fill bar (Cached vs. Uncached Input), step cache reuse, compactions, latest step output, model peak context, and a unified **Prior Model Context** list preserving historical Orchestrator roles across truncation.

</details>

---

## Console Previews

> *Screenshots show the verified macOS Swift 6 / AppKit primary edition. Windows x64 (Preview) ships a Tauri 2 / React 19 6-page console (`Overview · Accounts · Usage · Insights · Settings · About`) and system tray panel covering shared core workflows (see [`CHANGELOG.md`](./CHANGELOG.md) for per-release verification status).*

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
<summary>More previews: Menu Bar Floating Panel, Storage Maintenance, and About</summary>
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
    <td colspan="2" align="center">
      <b>Storage &amp; Maintenance (Trash + Undo)</b><br /><br />
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/macos/en-dark-maintenance.png" />
        <img src="assets/screenshots/macos/en-maintenance.png" alt="Storage Maintenance" width="90%" />
      </picture>
    </td>
    <td align="center">
      <b>About &amp; Updates</b><br /><br />
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/macos/en-dark-about.png" />
        <img src="assets/screenshots/macos/en-about.png" alt="About GravityBox" width="100%" />
      </picture>
    </td>
  </tr>
</table>
</details>

---

## Install & Platforms

Requires the official stable **Antigravity** app (verified on `2.23.0`–`2.41.1`, with automatic compatibility fallback for newer builds; see [`CHANGELOG.md`](./CHANGELOG.md) for per-release Windows verification status).

**macOS 14+ (Apple Silicon)** — Homebrew Cask (or `arm64.dmg` on [Releases](https://github.com/Enzoo404/gravitybox/releases/latest); run `xattr -cr` once to clear Gatekeeper):
```bash
brew install --cask enzoo404/tap/gravitybox
xattr -cr /Applications/GravityBox.app
```

**Windows 10/11 (x64 · Preview)** — Scoop (or `-setup.exe` / `.zip` on [Releases](https://github.com/Enzoo404/gravitybox/releases/latest); requires WebView2):
```powershell
scoop bucket add enzoo404 https://github.com/Enzoo404/scoop-bucket
scoop install gravitybox
```

<details>
<summary>Alternative: PowerShell installer &amp; SmartScreen note</summary>

Prefer inspecting before running? Download [`tools/install-win.ps1`](https://github.com/Enzoo404/gravitybox/blob/main/tools/install-win.ps1) first or grab a pinned `.zip` / `-setup.exe` with `.sha256` directly from [Releases](https://github.com/Enzoo404/gravitybox/releases/latest). To run the helper script directly:

```powershell
irm https://raw.githubusercontent.com/Enzoo404/gravitybox/main/tools/install-win.ps1 | iex
```

Open-source Windows builds are unsigned—if Windows Defender SmartScreen shows *"Windows protected your PC"*, click **More info → Run anyway**.

</details>

- **macOS (Intel `x86_64`)**: Local source build only — requires Node 22 & Xcode CLT (run `node tools/setup-test-browser.mjs` first if Chrome is missing), then `npm ci && npm run package:mac`.
- **Connect, Upgrade & Uninstall**: Launch Antigravity from **GravityBox** (or click **Safe Relaunch to Connect** if already running without a debug port). Upgrades keep your local data (`~/Library/Application Support/GravityBox` · `%APPDATA%\GravityBox`); uninstalling never touches official Antigravity files.

---

## Security & Privacy

| Guarantee | Mechanism |
| :--- | :--- |
| **Zero Telemetry & Opt-In Outbound** | No analytics SDKs, cloud quota polling, or protocol bridges. **Remote pricing sync** and **update checks** default to **Off**: pricing sync is pure-data read-only and never fetches executable code; update checks fetch Release metadata only, and SHA-256-verified `.dmg` / `-setup.exe` downloads occur only when you initiate or enable updates. **Manual Only** quota mode performs zero background polling. |
| **Untouched Official Bundle** | Operates strictly via loopback (`127.0.0.1`) CDP isolated worlds and read-only usage analytics against official sources; never unpacks, patches, or re-signs Antigravity. Official `state.vscdb` login rows and system credentials are modified only during an explicitly confirmed account switch. |
| **Local Data & Credential Isolation** | Conversations and workspaces are never modified. Both macOS and Windows persist GravityBox's local account pool (`accounts/<id>.json`) under the user profile directory (`0600` on macOS; user-profile ACLs on Windows — filesystem permissions are not encryption), while macOS Keychain and Windows Credential Manager (`2560`-byte guard + zeroization) read/write the official Antigravity login state. Windows IPC uses a client-verified (PID/SID/integrity) Named Pipe with a 256-bit `authToken` validated by Node, plus a strict Tauri CSP. |
| **Privacy Masking & Safe Cleanup** | One-click masking (`⇧⌘M` / `Ctrl+Shift+M`) redacts UI, alerts, SSH host labels, accessibility labels, and request-log exports (JSON/CSV); deleting an account scrubs completed matching recovery snapshots (and queues a retryable pending cleanup with a UI notice if blocked or failed); cache cleanup moves allowlisted caches to macOS Trash / Windows Recycle Bin (`IFileOperation`, with in-app fallback restore only if Recycle Bin is unavailable). See [`SECURITY.md`](./SECURITY.md). |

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

Requires **Node.js `>=22.15.0 <23`**, **Xcode Command Line Tools** on macOS (plus **Google Chrome** or `node tools/setup-test-browser.mjs` for `verify` / `package:mac` browser E2E), or **Rust + MSVC + WebView2** (plus NSIS for `-setup.exe`) on Windows. See [`CONTRIBUTING.md`](./CONTRIBUTING.md) and [`PROJECT.md`](./PROJECT.md) for full developer docs.

```bash
git clone https://github.com/Enzoo404/gravitybox.git && cd gravitybox && npm ci
npm test                # Build TS, verify pricing parity, and run unit/integration suites
npm run check:arch      # Architecture ratchet gate (0 cycles, 0 explicit any, <=800 lines, runtime checkJs)
npm run verify          # Full gate: privacy, arch, TS, tests, headless Chromium E2E, Swift -O (macOS)
npm run package:mac     # Build .app and .dmg for local macOS architecture (arm64 / x86_64)
npm run test:win        # Backend fast tests + Win32 helper & Tauri Rust tests (Windows)
npm run package:win     # Self-contained Windows .zip (pass --installer for NSIS .exe)
```

```text
gravitybox/
├── native/       # Swift 6 / AppKit 6-page console, MenuFloatingPanel, Annual Replay & updater (macOS)
├── src/          # Modular Node 22 / TypeScript core (accounts/, controller/, hud/, insights/, ipc/, poster/, usage/, platform/, upstream/)
├── windows/      # Co-located Windows x64 client (win-helper Rust Win32 helper + Tauri 2 / React app)
├── runtime/      # CDP isolated-world scripts (In-IDE Telemetry HUD & theme sync, checkJs verified)
├── assets/       # Icons, model catalog, pricing feed, Retina screenshots
├── test/         # Domain-consolidated unit/integration, headless Chromium E2E, cross-platform & Swift UI tests
└── tools/        # Integrity, architecture/privacy/docs/poster gates, packaging, smoke tests & release tooling
```

</details>

---

## FAQ

<details>
<summary><b>Why must Antigravity be closed before switching accounts?</b></summary>

Antigravity holds live `state.vscdb` SQLite and credential locks while running. GravityBox verifies a graceful exit first (never force-killing active windows in the background; on Windows, terminating an isolated windowless background process requires explicit user confirmation), then writes official login rows (`state.vscdb`), system credentials, and matching `agy` CLI config inside a 4-phase snapshot transaction. Clear pre-commit failures roll back automatically; if a commit outcome is ambiguous or external state changed, GravityBox halts and keeps the pending recovery record for manual inspection in the Accounts page rather than blindly overwriting.

</details>

<details>
<summary><b>How does GravityBox survive Antigravity 2.0 updates without patching <code>app.asar</code>?</b></summary>

GravityBox attaches at runtime via a loopback (`127.0.0.1`) CDP isolated world and read-only SQLite, leaving official binaries and `app.asar` completely untouched—so Antigravity updates never require re-patching or re-signing.

</details>

<details>
<summary><b>Antigravity <code>2.33.0+</code> shows "Debug Port Missing" (<code>--remote-debugging-port=0</code>) — how do I fix it?</b></summary>

Newer Antigravity releases no longer enable the local debug port when launched externally. Open Antigravity directly from **GravityBox** (or enable **Settings → Auto-Open Antigravity on Launch**), or click **Safe Relaunch to Connect** on the Overview banner for a graceful restart (never silently force-killing active windows; on Windows, ending a leftover windowless background process happens only if you explicitly confirm).

</details>

<details>
<summary><b>How do I configure an HTTP/HTTPS proxy for Antigravity without TUN mode?</b></summary>

Under **Settings → Proxy Forwarding (No TUN)**, choose **Follow System Proxy** or **Manual** (`http(s)://host:port`). GravityBox passes proxy environment variables directly to Antigravity and detects conflicting shell overrides—no system-wide TUN mode required.

</details>

<details>
<summary><b>Does multi-account switching sync <code>agy</code> CLI tokens or poll cloud quota APIs?</b></summary>

Yes for existing same-origin `agy` CLI OAuth files (while keeping `@google/gemini-cli` credentials strictly isolated). Direct `cloudcode-pa` cloud quota polling is completely retired—all quotas are read exclusively from running local or SSH `language_server` processes, with a true zero-background **Manual Only** mode.

</details>

<details>
<summary><b>Why do macOS Gatekeeper (<code>xattr -cr</code>) or Windows Defender SmartScreen warn on first launch?</b></summary>

Open-source builds are ad-hoc signed / unsigned rather than commercially notarized. On macOS, run `xattr -cr /Applications/GravityBox.app` once after installation; on Windows, click **More info → Run anyway** in SmartScreen. Every release ships matching `.sha256` checksum files for verification.

</details>

---

## Contributing, Acknowledgements & License

See [`CONTRIBUTING.md`](./CONTRIBUTING.md), [`CODE_OF_CONDUCT.md`](./CODE_OF_CONDUCT.md), [`SECURITY.md`](./SECURITY.md), and [`CHANGELOG.md`](./CHANGELOG.md). Feedback is welcome via [GitHub Issues](https://github.com/Enzoo404/gravitybox/issues).

**Acknowledgements**: Contributors `@Agonie0v0`, `@lvyandev`, `@dysonkai`, `@Allenbayern`, `@willingning-coder`, `@YangFuting`, `@MongoRolls`, `@CodingOX`, `@wjf2016`, `@huaxu0098`, and everyone in [`CHANGELOG.md`](./CHANGELOG.md) · Community support from [LINUX DO](https://linux.do/).

<p align="center">
  <sub>Released under the <a href="./LICENSE">MIT License</a> · Third-party notices in <a href="./THIRD_PARTY_NOTICES.md">THIRD_PARTY_NOTICES.md</a> · Not affiliated with or endorsed by Google, Apple, or Microsoft.</sub>
</p>
