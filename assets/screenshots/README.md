# GravityBox Screenshot Assets

This directory contains all **108 high-DPI (2x Retina) screenshots** organized by platform and surface, with complete English / Simplified Chinese and Light / Dark appearance pairs:

```text
assets/screenshots/
├── macos/     # 44 PNGs — macOS Swift 6 / AppKit 6-page primary console, Menu Bar panel & Hero composites
├── windows/   # 44 PNGs — Windows x64 Tauri 2 / React 19 6-page console, System Tray panel & Hero composites
└── hud/       # 20 PNGs — Cross-platform In-IDE Telemetry HUD overview, capsules & breakdown popovers
```

## Privacy Sanitization

All accounts, emails, paths, quotas, and token metrics are generated from isolated synthetic test fixtures (`Alex` / `Bob` / `Charlie` on `@example.invalid` for macOS, `Alice Demo` / `Bob Standby` on `@example.test` with `C:\Users\demo\...` for Windows, plus synthetic HUD sessions). No personal credentials, local workspace names, or production account data are included.

## Generation Pipeline

Run `npm run screenshots` to regenerate all 108 Retina PNGs in one command, or run each surface independently:

- **macOS Native AppKit (`macos/`, 44 PNGs)**: run `npm run screenshots:mac` (sets `GRAVITYBOX_CAPTURE_SCREENSHOTS=1` for `npm run test:native-ui` to capture isolated offscreen layouts and composites macOS window framing and Studio Hero backdrops via `swift tools/generate-screenshots.swift`). Default `npm run test:native-ui` runs fast assertions only without writing PNGs.
- **Windows x64 Tauri / React (`windows/`, 44 PNGs)**: run `npm run screenshots:win` (builds `windows/app/dist`, renders with the isolated mock IPC bridge inside headless Chromium at `deviceScaleFactor: 2`, and composites Windows 11 window chrome and Studio Hero backdrops).
- **In-IDE Telemetry HUD (`hud/`, 20 PNGs)**: run `npm run screenshots:hud` (builds `dist/hud-runtime.js` and captures all 20 HUD PNGs inside headless Chromium at `deviceScaleFactor: 2` via `node tools/capture-hud-screenshots.mjs`).

## Asset Index

### 1. macOS Native (`macos/`, 44 PNGs)

| Surface | English (Light / Dark) | Simplified Chinese (Light / Dark) | Resolution |
| :--- | :--- | :--- | :--- |
| **Hero Composite** | `macos/en-hero.png` / `macos/en-hero-dark.png` | `macos/hero.png` / `macos/hero-dark.png` | `2560×1440` |
| **Main · Overview** | `macos/en-overview.png` / `macos/en-dark-overview.png` | `macos/overview.png` / `macos/dark-overview.png` | `2200×1520` |
| **Main · Accounts** | `macos/en-accounts.png` / `macos/en-dark-accounts.png` | `macos/accounts.png` / `macos/dark-accounts.png` | `2200×1520` |
| **Main · Usage** | `macos/en-usage.png` / `macos/en-dark-usage.png` | `macos/usage.png` / `macos/dark-usage.png` | `2200×1520` |
| **Main · Insights** (with Annual Replay entry) | `macos/en-insights.png` / `macos/en-dark-insights.png` | `macos/insights.png` / `macos/dark-insights.png` | `2200×1520` |
| **Main · Settings** | `macos/en-settings.png` / `macos/en-dark-settings.png` | `macos/settings.png` / `macos/dark-settings.png` | `2200×1520` |
| **Main · About** (`about.png`, `v1.4.0`) | `macos/en-about.png` / `macos/en-dark-about.png` | `macos/about.png` / `macos/dark-about.png` | `2200×1520` |
| **Menu Bar · Usage** | `macos/en-menubar.png` / `macos/en-dark-menubar.png` | `macos/menubar.png` / `macos/dark-menubar.png` | `848×1284` |
| **Menu Bar · Quota** | `macos/en-menubar-quota.png` / `macos/en-dark-menubar-quota.png` | `macos/menubar-quota.png` / `macos/dark-menubar-quota.png` | `848×1000` |
| **Menu Bar · Accounts** | `macos/en-menubar-accounts.png` / `macos/en-dark-menubar-accounts.png` | `macos/menubar-accounts.png` / `macos/dark-menubar-accounts.png` | `848×700` |
| **Storage & Maintenance** | `macos/en-maintenance.png` / `macos/en-dark-maintenance.png` | `macos/maintenance.png` / `macos/dark-maintenance.png` | `1240×928` |

### 2. Windows x64 (`windows/`, 44 PNGs)

| Surface | English (Light / Dark) | Simplified Chinese (Light / Dark) | Resolution |
| :--- | :--- | :--- | :--- |
| **Hero Composite** | `windows/en-hero.png` / `windows/en-hero-dark.png` | `windows/hero.png` / `windows/hero-dark.png` | `2560×1440` |
| **Main · Overview** | `windows/en-overview.png` / `windows/en-dark-overview.png` | `windows/overview.png` / `windows/dark-overview.png` | `2200×1520` |
| **Main · Accounts** | `windows/en-accounts.png` / `windows/en-dark-accounts.png` | `windows/accounts.png` / `windows/dark-accounts.png` | `2200×1520` |
| **Main · Usage** | `windows/en-usage.png` / `windows/en-dark-usage.png` | `windows/usage.png` / `windows/dark-usage.png` | `2200×1520` |
| **Main · Insights** (with Annual Replay entry) | `windows/en-insights.png` / `windows/en-dark-insights.png` | `windows/insights.png` / `windows/dark-insights.png` | `2200×1520` |
| **Main · Settings** | `windows/en-settings.png` / `windows/en-dark-settings.png` | `windows/settings.png` / `windows/dark-settings.png` | `2200×1520` |
| **Main · About** (`v1.4.0`) | `windows/en-about.png` / `windows/en-dark-about.png` | `windows/about.png` / `windows/dark-about.png` | `2200×1520` |
| **System Tray · Usage** | `windows/en-tray.png` / `windows/en-dark-tray.png` | `windows/tray.png` / `windows/dark-tray.png` | `848×1080` |
| **System Tray · Quota** | `windows/en-tray-quota.png` / `windows/en-dark-tray-quota.png` | `windows/tray-quota.png` / `windows/dark-tray-quota.png` | `848×1080` |
| **System Tray · Accounts** | `windows/en-tray-accounts.png` / `windows/en-dark-tray-accounts.png` | `windows/tray-accounts.png` / `windows/dark-tray-accounts.png` | `848×1080` |
| **Storage & Maintenance** | `windows/en-maintenance.png` / `windows/en-dark-maintenance.png` | `windows/maintenance.png` / `windows/dark-maintenance.png` | `1260×1161` / `1260×1104` |

### 3. In-IDE Telemetry HUD (`hud/`, 20 PNGs)

| Surface | English (Light / Dark) | Simplified Chinese (Light / Dark) | Resolution |
| :--- | :--- | :--- | :--- |
| **Telemetry HUD Overview** | `hud/en-hud.png` / `hud/en-hud-dark.png` | `hud/hud.png` / `hud/hud-dark.png` | `2160×1080` |
| **HUD Capsules Close-Up** | `hud/en-hud-capsules.png` / `hud/en-hud-capsules-dark.png` | `hud/hud-capsules.png` / `hud/hud-capsules-dark.png` | `1600×352` |
| **HUD · Session Stats** | `hud/en-hud-card-session.png` / `hud/en-hud-card-session-dark.png` | `hud/hud-card-session.png` / `hud/hud-card-session-dark.png` | `1760×840` |
| **HUD · Token Usage** | `hud/en-hud-card-tokens.png` / `hud/en-hud-card-tokens-dark.png` | `hud/hud-card-tokens.png` / `hud/hud-card-tokens-dark.png` | `1760×840` |
| **HUD · Current Context** | `hud/en-hud-card-context.png` / `hud/en-hud-card-context-dark.png` | `hud/hud-card-context.png` / `hud/hud-card-context-dark.png` | `1760×880` |
