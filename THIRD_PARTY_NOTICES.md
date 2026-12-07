# Third-Party Notices & Open-Source Attributions

GravityBox's core application logic, native macOS AppKit interface, Windows Win32 helper, and runtime instrumentation are independently developed as part of this project. For open-source compliance and clear intellectual-property boundaries, this document outlines third-party components, upstream isolation measures, and trademark notices.

## 1. Upstream Asset & Copyright Isolation

- Official Google Antigravity application bundles (JavaScript bundles / `app.asar`) remain the property of their respective copyright holders.
- **No Upstream Binaries Distributed**: The `vendor/` directory is excluded from Git version control and listed in `.gitignore`. Neither this repository nor any GravityBox release package contains or redistributes official Antigravity binaries or copied application code.
- Verification metadata under `ui-strings/` stores only extracted key structures and official release SHA-256 fingerprints so contributors can run vendor-free verification via `tools/verify.mjs` and `tools/coverage-report.mjs`.

## 2. Bundled Runtime & Open-Source Dependencies

- **macOS Builds**: Bundle a Node.js 22 runtime matching the host architecture (official prebuilt releases ship `arm64`; local Intel builds ship `x86_64`), distributed with its official license covering Node.js, V8, libuv, and bundled components (`licenses/NODE-LICENSE` in this repository and `Contents/Resources/runtime/LICENSE` inside the app bundle). Source: [Node.js](https://nodejs.org/).
- **Windows x64 Builds**: Self-contained packages bundle the `win-x64` Node.js 22 runtime and its license. The Windows desktop client is built on open-source components including Tauri 2, React 19, Lucide Icons, and Rust crates (`windows-sys`, `tokio`, `serde`, etc.), rendered via the system WebView2 runtime.

## 3. Trademark Disclaimer

- **Google**, **Antigravity**, **Gemini**, and **Google Cloud Platform** are trademarks or registered trademarks of Google LLC.
- **Claude** is a trademark or registered trademark of Anthropic PBC.
- **OpenAI** and **ChatGPT** are trademarks or registered trademarks of OpenAI Inc.
- **Apple**, **macOS**, **AppKit**, and **SF Symbols** are trademarks or registered trademarks of Apple Inc.
- **Microsoft**, **Windows**, and **WebView2** are trademarks or registered trademarks of Microsoft Corporation.

**Disclaimer**: GravityBox is an independent third-party open-source project and is not affiliated with, endorsed by, sponsored by, or officially connected to Google LLC, Anthropic PBC, OpenAI Inc., Apple Inc., or Microsoft Corporation. All trademarks, brand names, and model identifiers appear strictly for nominative technical reference and compatibility identification, and remain the property of their respective owners.
