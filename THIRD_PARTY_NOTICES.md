# Third-Party Notices & Attributions

GravityBox's core logic, macOS AppKit UI, Windows Win32 helper, and runtime instrumentation are independently developed. Below are third-party components, upstream isolation boundaries, and trademark notices.

## 1. Upstream Copyright Isolation

- Official Google Antigravity bundles (JS / `app.asar`) remain the property of their copyright holders.
- **No Upstream Binaries Distributed**: `vendor/` is `.gitignore`d; neither this repository nor any release package ships official Antigravity binaries or copied code.
- `ui-strings/` stores only extracted key structures and official SHA-256 fingerprints for vendor-free verification (`tools/verify.mjs`, `tools/coverage-report.mjs`).

## 2. Bundled Runtime & Dependencies

- **macOS**: Bundles an arch-matched Node.js 22 runtime (`arm64` official; `x86_64` local builds) with its license covering Node.js, V8, and libuv (`licenses/NODE-LICENSE` and `Contents/Resources/runtime/LICENSE`). Source: [Node.js](https://nodejs.org/).
- **Windows x64**: Bundles `win-x64` Node.js 22 and its license. The desktop client uses Tauri 2, React 19, Lucide Icons, Rust crates (`windows-sys`, `tokio`, `serde`, etc.), and the system WebView2 runtime.

## 3. Trademark Disclaimer

- **Google**, **Antigravity**, **Gemini**, **Google Cloud Platform** — Google LLC.
- **Claude** — Anthropic PBC.
- **OpenAI**, **ChatGPT** — OpenAI Inc.
- **Apple**, **macOS**, **AppKit**, **SF Symbols** — Apple Inc.
- **Microsoft**, **Windows**, **WebView2** — Microsoft Corporation.

**Disclaimer**: GravityBox is an independent third-party open-source project unaffiliated with, unendorsed by, and unsponsored by Google LLC, Anthropic PBC, OpenAI Inc., Apple Inc., or Microsoft Corporation. All trademarks appear solely for nominative technical compatibility reference and belong to their respective owners.
