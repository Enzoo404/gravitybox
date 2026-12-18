# Security Policy

GravityBox manages local account credentials and system integrations with layered isolation and non-destructive safeguards.

## 1. Supported Versions

Security patches target the latest stable minor series only:

| Version | Supported |
| :--- | :--- |
| `1.4.x` | :white_check_mark: Supported (current public stable release series) |
| `1.3.x` | :warning: Upgrade to the latest public stable release recommended |
| `1.2.x` | :warning: Upgrade to the latest public stable release recommended |
| `1.1.x` | :warning: Upgrade to the latest public stable release recommended |
| `1.0.x` | :warning: Upgrade to the latest public stable release recommended |
| `< 1.0.0` | :x: Unsupported (please upgrade to the latest public stable release) |

## 2. Reporting a Vulnerability

**Do not report vulnerabilities via public GitHub Issues.** Submit private reports via:
1. **GitHub Private Vulnerability Reporting** (only official encrypted channel): **Security → Advisories → Report a vulnerability**.

Include vulnerability class, reproduction/PoC/environment, impact assessment, and suggested fix if available.

## 3. Response & Disclosure

1. **Acknowledgement**: Target initial response and triage within **48 hours**.
2. **Fix & Verification**: Patched and regression-tested in a private branch before release.
3. **Release & Credit**: Published in a stable release with reporter credit in the Security Advisory (with consent).

## 4. Security Architecture

- **Zero Telemetry & Opt-In Outbound**: No analytics or unsolicited requests. Both **remote model pricing sync** and **update checks** are **Off by default**:
  - **Pure-data sync**: Pricing sync (and optional dictionary sync on Chinese builds) reads public feeds (`raw.githubusercontent.com`, `cdn.jsdelivr.net`) only and **never fetches or executes code**.
  - **Release updates**: Queries GitHub Releases (`api.github.com`/`github.com`) read-only. Downloading a macOS `.dmg` or Windows `-setup.exe` occurs only on explicit action (or opt-in auto-download), verifies SHA-256 digests, and uploads no user/device identifiers.
  - **Quota reads**: Cloud quota polling (`cloudcode-pa`) is retired; quotas read solely from running local/SSH `language_server` processes. **Manual Only** performs zero background polling.
- **Credential Boundaries & Platform Isolation**:
  - Four isolated boundaries: **(1) official login state** (`state.vscdb`, OS credential store, matching `agy` CLI OAuth—modified only during confirmed switches), **(2) local account pool** (`accounts/<id>.json` + transient commit journals), **(3) active switch recovery journals** (`account-switch-journal-stable.json`), and **(4) user-exported plaintext JSON backups**.
  - **macOS (Primary)**: Data lives in `~/Library/Application Support/GravityBox`; account and transient atomic files store raw OAuth tokens with `0600` permissions (note: filesystem permissions are not encryption against same-user or admin processes). Keychain stores official login state and manual proxy credentials (`com.gravitybox.antigravity.proxy`; `config.json` keeps only sanitized endpoint + opaque ref).
  - **Windows x64 (Community)**: State lives in `%APPDATA%\GravityBox` (caches/logs under `%LOCALAPPDATA%\GravityBox\`). Local pool files (`%APPDATA%\GravityBox\accounts\<id>.json`) and commit journals store raw OAuth under the user profile (filesystem ACLs are not encryption against same-user or admin processes). Credential Manager (via `gravitybox-win-helper.exe`, `2560`-byte cap, buffer zeroization) syncs official login state. Local JSON imports use single-handle, no-follow reads (`read-safe-file`) verifying non-reparse ancestors, rejecting UNC/device paths and NTFS ADS, checking `FILE_TYPE_DISK` and current-user `TokenUser`/`TokenOwner` SIDs, and zeroizing on `Drop`. Cache cleanup moves allowlisted paths to Recycle Bin via COM `IFileOperation`, falling back to in-app `maintenance-trash` (with undo) only when unavailable while blocking drive roots, system dirs, wildcards, and UNC paths. NSIS validates local drive paths, rejects reparse points and foreign non-empty dirs, and checks a payload sentinel. Graceful exit respects UIPI/same-user SIDs, protects visible windows, and never force-kills in the background; terminating an isolated windowless background Antigravity process happens only after explicit user confirmation and re-verification that no visible top-level window exists.
- **IPC, Locking & Update Integrity**: Desktop frontends and Node 22 scrub sensitive IPC fields. macOS uses a local UDS (with a parent `stdin` lifeline pipe to prevent orphaned backends) and isolates lightweight read commands from heavy analytics queries; Windows uses a per-launch randomized Named Pipe where the client helper (`gravitybox-win-helper.exe`) verifies the pipe server's PID, same-user SID, and integrity level over one handle (`open_duplex_pipe_verified`) before sending the 256-bit `authToken`, validated per request by Node (CLI inspection redacts on UTF-8 boundaries and zeroizes buffers). Node/Swift/Rust share a liveness-checked `config.json.lock` (`{ pid, nonce }`). The macOS updater isolates API/CDN host allowlists, rejects non-443 ports, and binds `tagName`, asset name, and SHA-256; Windows re-verifies installer SHA-256 under a single non-reparse read lock before execution. All dual-platform release artifacts ship `.sha256` checksums and **SLSA Build Provenance** attestations (built with SHA-256-pinned tooling). Windows Tauri enforces least-privilege `capabilities`, strict CSP, `withGlobalTauri: false`, blocks exports into `state_dir`, and limits external links to `https://` on `github.com`, `raw.githubusercontent.com`, `cdn.jsdelivr.net`, `accounts.google.com`, `aistudio.google.com`, `cloud.google.com`, `platform.claude.com`, `developers.openai.com`.
- **Recovery Cleanup & Privacy Masking**: Active rollback journals retain required credentials; archived switch histories irreversibly redact tokens, keychain payloads, and account files. Ambiguous commits or external drift halt without blind overwrite. Deleting an account scrubs completed `account-switch-journal-stable.json` entries (index refs, macOS `go-keyring-base64:` payloads, `state.vscdb` double-Base64 Protobuf rows; preserving interrupted recoveries), stops new `accounts-removed/` archives, and cleans legacy ones; deferred/failed purges queue in `pending-recovery-purges.json`, warn in UI, and auto-retry. Privacy masking (`⇧⌘M` / `Ctrl+Shift+M`) redacts nicknames, emails, SSH labels, dialogs, toasts, accessibility labels, and request-log JSON/CSV exports. Never commit user data or backups; treat exported JSON as secrets.
