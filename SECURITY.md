# Security Policy

GravityBox takes user data security and privacy seriously. As a local companion tool that manages account credentials and system-level integrations, GravityBox is designed with layered isolation and non-destructive safeguards.

---

## 1. Supported Versions

Security updates and patches are provided for the latest stable minor release series only:

| Version | Supported |
| :--- | :--- |
| `1.4.x` | :construction: Pre-release (upcoming supported release series; not yet publicly released) |
| `1.3.x` | :white_check_mark: Supported (current public stable release series) |
| `1.2.x` | :warning: Upgrade to the latest public stable release recommended |
| `1.1.x` | :warning: Upgrade to the latest public stable release recommended |
| `1.0.x` | :warning: Upgrade to the latest public stable release recommended |
| `< 1.0.0` | :x: Unsupported (please upgrade to the latest public stable release) |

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

- **Zero Telemetry & Opt-In Outbound Requests**: GravityBox never sends unsolicited telemetry, analytics, or tracking data. **Remote model pricing sync** and **update checks** are both **Off by default**:
  - **Pure-data sync**: Remote model pricing sync (and, on Chinese builds, optional dictionary sync) makes read-only requests strictly to public repository feeds (`raw.githubusercontent.com`, `cdn.jsdelivr.net`) and **never fetches or runs executable code**.
  - **Release updates**: Update checks query GitHub Releases metadata (`api.github.com` / `github.com`) read-only. Downloading a macOS `.dmg` or Windows `-setup.exe` installer occurs only when explicitly initiated (or when automatic update download is enabled by the user), is verified against release SHA-256 digests, and never uploads user or device identifiers.
  - **Quota reads**: Cloud quota polling (`cloudcode-pa`) is retired; quotas are read solely from running local or SSH `language_server` processes, and **Manual Only** mode performs zero background polling.
- **Local Credential Storage & Platform Boundaries**:
  - GravityBox separates four distinct credential boundaries: **(1) official Antigravity login state** (`state.vscdb`, system credential store, and matching `agy` CLI OAuth files — modified only during user-confirmed account switches), **(2) GravityBox's local account pool** (`accounts/<id>.json` plus transient atomic commit journals), **(3) active switch recovery journals** (`account-switch-journal-stable.json`), and **(4) user-exported plaintext JSON backups**.
  - **macOS (Primary)**: Account data resides in `~/Library/Application Support/GravityBox`. Account files (`accounts/<id>.json`) and transient atomic write files store raw OAuth credentials (including Access Token and Refresh Token) with `0600` permissions so only the current user can read or write them. macOS Keychain is used to read and write the official Antigravity login state as well as manual proxy authentication credentials (`com.gravitybox.antigravity.proxy`, while `config.json` stores only the sanitized proxy endpoint and an opaque reference), and is not the sole credential store for the local account pool. Note that filesystem permissions are not encryption and cannot prevent other processes running as the same user or an administrator from reading local files.
  - **Windows x64 (Community)**: Persistent state resides in `%APPDATA%\GravityBox` (caches in `%LOCALAPPDATA%\GravityBox\Cache`, logs in `%LOCALAPPDATA%\GravityBox\Logs`). Just like macOS, GravityBox's local account pool (`%APPDATA%\GravityBox\accounts\<id>.json`) and transient paired commit journals persist raw OAuth credentials under the current user's profile directory (filesystem ACLs are not encryption and do not stop other same-user or administrator processes from reading them). Windows Credential Manager (via `gravitybox-win-helper.exe`, enforcing a `2560`-byte payload boundary and buffer zeroization) is used to read and write the official Antigravity login state rather than replacing the local account pool files. Local JSON imports use single-handle, no-follow file reads (`read-safe-file`) that verify every ancestor is not a reparse point, reject UNC/device paths and NTFS ADS, validate `FILE_TYPE_DISK` and current-user `TokenUser`/`TokenOwner` SIDs, and zeroize sensitive buffers on `Drop`. Cache cleanup moves allowlisted items to the Recycle Bin via COM `IFileOperation` (restored via the OS Recycle Bin), falling back to an in-app `maintenance-trash` directory (with in-app undo) only when Recycle Bin is unavailable, while blocking drive roots, system directories, wildcards, and UNC paths. The NSIS installer validates local absolute drive paths, rejects reparse points and non-empty foreign directories, and checks a GravityBox payload sentinel before replacing files. Graceful exit respects UIPI and same-user SID boundaries, protects visible windows, and never force-kills Antigravity in the background; on Windows, terminating an isolated windowless background Antigravity process happens only after explicit user confirmation and re-verification that no visible top-level window exists.
- **IPC Redaction, Cross-Process Locking & Update Integrity**: Communication between desktop frontends (macOS Native / Windows Tauri) and the Node 22 backend strictly scrubs sensitive fields and enforces access controls. macOS uses a local Unix Domain Socket; Windows uses a per-launch randomized Named Pipe where the client helper (`gravitybox-win-helper.exe`) verifies the pipe server's PID, same-user SID, and integrity level over a single handle (`open_duplex_pipe_verified`) before transmitting the 256-bit `authToken`, and the Node backend validates that `authToken` on each request (command-line inspection redacts credentials safely on UTF-8 boundaries while zeroizing raw buffers). Node, Swift, and Rust share a `config.json.lock` (`{ pid, nonce }`) cross-process write lock with liveness checks to prevent reclaiming live locks. The macOS updater separates API and download/CDN host allowlists, rejects non-443 ports, and binds release `tagName`, asset name, and remote SHA-256 digests. The Windows Tauri shell enforces least-privilege `capabilities`, a strict CSP, `withGlobalTauri: false`, blocks exporting user files into `state_dir`, and restricts external links to `https://` on allowlisted official domains (`github.com`, `raw.githubusercontent.com`, `cdn.jsdelivr.net`, `accounts.google.com`, `aistudio.google.com`, `cloud.google.com`, `platform.claude.com`, `developers.openai.com`).
- **Recovery Journals, Account Deletion Cleanup & Privacy Masking**: Active switch-recovery records may retain credentials required for rollback, while archived switch histories irreversibly redact OAuth tokens, keychain payloads, and account files. When a switch commit outcome is ambiguous or external state changed after a switch, GravityBox halts instead of blindly overwriting and preserves recovery material for user inspection. Deleting an account scrubs matching entries and snapshots from completed `account-switch-journal-stable.json` records (covering index references, macOS `go-keyring-base64:` keychain payloads, and double-Base64 Protobuf rows in `state.vscdb`, while preserving interrupted transactions awaiting recovery), stops writing new `accounts-removed/` archives, and cleans up legacy removal archives for that account. If recovery cleanup is deferred or encounters an error (for example an interrupted switch, lock contention, or write failure), GravityBox persists a retryable pending-cleanup entry (`pending-recovery-purges.json`), surfaces a pending-cleanup warning in the UI instead of claiming clean completion, and automatically retries on restart or after recovery completes. One-click privacy masking (`⇧⌘M` / `Ctrl+Shift+M`) redacts nicknames, emails, SSH host labels, confirmation dialogs, error/toast messages, accessibility labels, and request-log JSON/CSV exports. Never include user data directories or credential backups in source commits, packages, or public issues; treat exported backups as sensitive secrets.
