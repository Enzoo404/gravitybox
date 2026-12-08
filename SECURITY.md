# Security Policy

GravityBox takes user data security and privacy seriously. As a local companion tool that manages account credentials and system-level integrations, GravityBox is designed with layered isolation and non-destructive safeguards.

---

## 1. Supported Versions

Security updates and patches are provided for the latest stable minor release series only:

| Version | Supported |
| :--- | :--- |
| `1.4.x` | :white_check_mark: Supported (current release series) |
| `1.3.x` | :warning: Upgrade to `1.4.x` recommended |
| `1.2.x` | :warning: Upgrade to `1.4.x` recommended |
| `1.1.x` | :warning: Upgrade to `1.4.x` recommended |
| `1.0.x` | :warning: Upgrade to `1.4.x` recommended |
| `< 1.0.0` | :x: Unsupported (please upgrade to the latest release) |

---

## 2. Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub Issues.**

If you discover a security vulnerability or potential credential exposure in GravityBox, please report it privately through one of the following channels:

1. **GitHub Private Vulnerability Reporting** (preferred):
   Go to the repository's **Security** → **Advisories** → **Report a vulnerability** page to submit an encrypted report.
2. **Private Email**:
   Send a detailed report to the maintainer at [enzoo404@users.noreply.github.com](mailto:enzoo404@users.noreply.github.com).

### Helpful Details to Include

- Vulnerability class and clear description (e.g., credential isolation bypass, unauthorized IPC execution, unredacted log exposure);
- Reproduction steps, proof of concept (PoC), or environment details;
- Impact assessment and potential exploitation scenarios;
- Suggested remediation or patch, if available.

---

## 3. Response & Disclosure Process

1. **Initial Acknowledgement**: We aim to acknowledge receipt and begin technical triage within **48 hours**.
2. **Fix & Verification**: Confirmed vulnerabilities are developed and regression-tested in a private branch before release.
3. **Release & Credit**: Once fixed, we publish a patched stable release and credit the reporter in the Security Advisory (with the reporter's consent).

---

## 4. Security Architecture

GravityBox enforces the following core security guarantees by design:

- **Zero Telemetry & Opt-In Outbound Requests**: GravityBox never sends unsolicited telemetry, analytics, or tracking data. Update checks and remote model pricing sync are both **Off by default**; when explicitly enabled or triggered manually, they make read-only requests strictly to GitHub Releases and public read-only repository feeds (`github.com`, `raw.githubusercontent.com`, `cdn.jsdelivr.net`, and `api.github.com`), never fetch executable code, and never upload user or device identifiers. Cloud quota polling (`cloudcode-pa`) is retired; quotas are read solely from running local or SSH `language_server` processes, and **Manual Only** mode performs zero background polling.
- **Local Credential Storage & Platform Boundaries**:
  - **macOS (Primary)**: Account data resides in `~/Library/Application Support/GravityBox`. Account files (`accounts/<id>.json`) store raw OAuth credentials (including Access Token and Refresh Token) and are created with `0600` permissions (along with atomic temporary files) so only the current user can read or write them. macOS Keychain is used to read and write the official Antigravity login state and is not the sole credential store. Note that filesystem permissions are not encryption and cannot prevent other processes running as the same user or an administrator from reading local files.
  - **Windows x64 (Community)**: Persistent state resides in `%APPDATA%\GravityBox` (caches in `%LOCALAPPDATA%\GravityBox\Cache`, logs in `%LOCALAPPDATA%\GravityBox\Logs`). OAuth credentials are accessed under the current user's context via Windows Credential Manager (enforcing a `2560`-byte payload boundary and buffer zeroization) and `gravitybox-win-helper.exe`. Local JSON imports use single-handle, no-follow file reads (`read-safe-file`) that verify every ancestor is not a reparse point, reject UNC/device paths and NTFS ADS, validate `FILE_TYPE_DISK` and current-user `TokenUser`/`TokenOwner` SIDs, and zeroize sensitive buffers on `Drop`. Cache cleanup moves files to the Recycle Bin via COM `IFileOperation` while blocking drive roots, system directories, wildcards, and UNC paths. The NSIS installer validates local absolute drive paths, rejects reparse points and non-empty foreign directories, and checks a GravityBox payload sentinel before replacing files. Graceful exit respects UIPI and same-user SID boundaries and never force-kills Antigravity.
- **IPC Redaction, Cross-Process Locking & Update Integrity**: Communication between desktop frontends (macOS Native / Windows Tauri) and the Node 22 backend strictly scrubs sensitive fields and enforces access controls. macOS uses a local Unix Domain Socket; Windows uses a per-launch randomized Named Pipe with a 256-bit `authToken` and server-side same-user SID / integrity-level verification (CLI calls authenticate and exchange payloads over a single `pipe-request` handle, and command-line inspection redacts credentials safely on UTF-8 boundaries while zeroizing raw buffers). Node, Swift, and Rust share a `config.json.lock` (`{ pid, nonce }`) cross-process write lock with liveness checks to prevent reclaiming live locks. The macOS updater separates API and download/CDN host allowlists, rejects non-443 ports, and binds release `tagName`, asset name, and remote SHA-256 digests. The Windows Tauri shell enforces least-privilege `capabilities`, a strict CSP, `withGlobalTauri: false`, blocks exporting user files into `state_dir`, and restricts external links to `https://` on allowlisted official domains (`github.com`, `raw.githubusercontent.com`, `cdn.jsdelivr.net`, `accounts.google.com`, `aistudio.google.com`, `cloud.google.com`, `platform.claude.com`, `developers.openai.com`).
- **Recovery Journals, Account Deletion Cleanup & Privacy Masking**: Active switch-recovery records may retain credentials required for rollback, while archived switch histories irreversibly redact OAuth tokens, keychain payloads, and account files. Deleting an account automatically scrubs matching entries and snapshots from `account-switch-journal-stable.json` (covering index references, macOS `go-keyring-base64:` keychain payloads, and double-Base64 Protobuf rows in `state.vscdb`, while preserving interrupted transactions awaiting recovery), stops writing new `accounts-removed/` archives, and cleans up legacy removal archives for that account. One-click privacy masking (`⇧⌘M` / `Ctrl+Shift+M`) redacts nicknames, emails, confirmation dialogs, error/toast messages, and accessibility labels. Never include user data directories or credential backups in source commits, packages, or public issues; treat exported backups as sensitive secrets.
