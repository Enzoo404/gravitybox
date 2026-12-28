use serde_json::Value;
use sha2::{Digest, Sha256};
use std::fmt;
#[cfg(any(not(windows), test))]
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::time::Duration;
#[cfg(windows)]
use std::time::Instant;

#[cfg(windows)]
const MAX_REPLY_BYTES: usize = 4_000_000;
const IPC_SESSION_FILENAME: &str = "ipc-session.json";
const MAX_SESSION_FILE_BYTES: u64 = 64 * 1024;

#[derive(Debug, Clone)]
pub struct PipeError {
    pub message: String,
    pub retryable: bool,
}

impl fmt::Display for PipeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.message)
    }
}

impl std::error::Error for PipeError {}

/// Per-startup Windows IPC session written by GravityBox Node backend to `<stateDir>/ipc-session.json`.
/// `Debug` intentionally redacts `auth_token` so it can never leak into logs or error reports.
#[derive(Clone, PartialEq, Eq)]
pub struct WindowsIpcSession {
    pub schema: u32,
    pub pipe_name: String,
    pub auth_token: String,
    pub pid: u32,
    pub created_at: String,
}

impl Drop for WindowsIpcSession {
    fn drop(&mut self) {
        let mut bytes = std::mem::take(&mut self.auth_token).into_bytes();
        zeroize_bytes(&mut bytes);
    }
}

impl fmt::Debug for WindowsIpcSession {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("WindowsIpcSession")
            .field("schema", &self.schema)
            .field("pipe_name", &self.pipe_name)
            .field("auth_token", &"[REDACTED]")
            .field("pid", &self.pid)
            .field("created_at", &self.created_at)
            .finish()
    }
}

fn zeroize_bytes(buf: &mut [u8]) {
    for b in buf.iter_mut() {
        unsafe {
            std::ptr::write_volatile(b, 0);
        }
    }
    std::sync::atomic::compiler_fence(std::sync::atomic::Ordering::SeqCst);
}

struct ZeroizingString(String);

impl ZeroizingString {
    fn as_str(&self) -> &str {
        self.0.as_str()
    }

    fn into_inner(mut self) -> String {
        std::mem::take(&mut self.0)
    }
}

impl Drop for ZeroizingString {
    fn drop(&mut self) {
        if !self.0.is_empty() {
            let mut bytes = std::mem::take(&mut self.0).into_bytes();
            zeroize_bytes(&mut bytes);
        }
    }
}

/// Strip Win32 extended-length verbatim prefixes (`\\?\` and `\\?\UNC\`) so external
/// processes (Node.js v22, `explorer.exe`, Win32 helper, Windows Run registry) never receive
/// `\\?\D:\...` paths that break Node's internal `realpathSync`/`lstat`.
pub fn strip_verbatim_prefix(path: &Path) -> PathBuf {
    let raw = path.to_string_lossy();
    let bytes = raw.as_bytes();
    if bytes.len() >= 8
        && &bytes[..4] == br"\\?\"
        && bytes[4..7].eq_ignore_ascii_case(b"UNC")
        && bytes[7] == b'\\'
    {
        PathBuf::from(format!(r"\\{}", &raw[8..]))
    } else if let Some(stripped) = raw.strip_prefix(r"\\?\") {
        PathBuf::from(stripped)
    } else {
        path.to_path_buf()
    }
}

/// Extract an explicit `--state-dir <path>` or `--state-dir=<path>` CLI override.
pub fn parse_cli_state_dir(args: &[String]) -> Option<PathBuf> {
    let mut iter = args.iter().skip(1);
    while let Some(arg) = iter.next() {
        if let Some(val) = arg.strip_prefix("--state-dir=") {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return Some(strip_verbatim_prefix(Path::new(trimmed)));
            }
        } else if arg == "--state-dir" {
            if let Some(next) = iter.next() {
                let trimmed = next.trim();
                if !trimmed.is_empty() {
                    return Some(strip_verbatim_prefix(Path::new(trimmed)));
                }
            }
        }
    }
    None
}

/// Resolve an explicit state-dir override from CLI `--state-dir` or `GRAVITYBOX_STATE_DIR` env.
pub fn resolve_explicit_state_dir(args: &[String]) -> Option<PathBuf> {
    if let Some(cli) = parse_cli_state_dir(args) {
        return Some(cli);
    }
    if let Ok(override_dir) = std::env::var("GRAVITYBOX_STATE_DIR") {
        let trimmed = override_dir.trim();
        if !trimmed.is_empty() {
            return Some(strip_verbatim_prefix(Path::new(trimmed)));
        }
    }
    None
}

/// Default GravityBox state directory on Windows: `%APPDATA%\GravityBox`.
/// Respects `GRAVITYBOX_STATE_DIR` override when set.
pub fn resolve_state_dir() -> PathBuf {
    if let Ok(override_dir) = std::env::var("GRAVITYBOX_STATE_DIR") {
        let trimmed = override_dir.trim();
        if !trimmed.is_empty() {
            return strip_verbatim_prefix(Path::new(trimmed));
        }
    }
    if let Ok(appdata) = std::env::var("APPDATA") {
        let trimmed = appdata.trim();
        if !trimmed.is_empty() {
            return strip_verbatim_prefix(&PathBuf::from(trimmed).join("GravityBox"));
        }
    }
    if let Ok(profile) = std::env::var("USERPROFILE") {
        return strip_verbatim_prefix(
            &PathBuf::from(profile)
                .join("AppData")
                .join("Roaming")
                .join("GravityBox"),
        );
    }
    PathBuf::from(".").join("GravityBox")
}

/// Default GravityBox log directory on Windows: `%LOCALAPPDATA%\GravityBox\Logs`.
pub fn resolve_log_dir() -> PathBuf {
    if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
        let trimmed = local_app_data.trim();
        if !trimmed.is_empty() {
            return strip_verbatim_prefix(&PathBuf::from(trimmed).join("GravityBox").join("Logs"));
        }
    }
    resolve_state_dir().join("Logs")
}

/// Match Node.js `path.resolve(stateDir).replace(/^\\\\\?\\/, '')` on Windows:
/// - Make absolute against `current_dir` if relative
/// - Normalize `.` and `..` components
/// - Use backslash separators
/// - Strip verbatim `\\?\` prefix
/// - Strip trailing backslash unless drive root (`C:\`)
pub fn normalize_windows_path(path: &Path) -> String {
    let stripped_input = strip_verbatim_prefix(path);
    let abs = if stripped_input.is_absolute() {
        stripped_input
    } else {
        strip_verbatim_prefix(&std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")))
            .join(stripped_input)
    };

    let mut normalized = PathBuf::new();
    for comp in abs.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                normalized.pop();
            }
            other => normalized.push(other.as_os_str()),
        }
    }

    let mut raw = strip_verbatim_prefix(&normalized)
        .to_string_lossy()
        .replace('/', "\\");
    // Trim trailing backslash unless it is a drive root like "C:\"
    while raw.ends_with('\\') && raw.len() > 3 {
        raw.pop();
    }
    raw
}

fn sha256_hex_state_dir(state_dir: &Path) -> String {
    let resolved = normalize_windows_path(state_dir);
    let lower = resolved.to_lowercase();
    let mut hasher = Sha256::new();
    hasher.update(lower.as_bytes());
    let digest = hasher.finalize();
    digest.iter().map(|b| format!("{:02x}", b)).collect()
}

/// 16-char state hash matching `src/platform/ipc.ts` `computeWindowsStateHash16(stateDir)`.
pub fn compute_windows_state_hash16(state_dir: &Path) -> String {
    sha256_hex_state_dir(state_dir)[..16].to_string()
}

/// Deterministic fallback pipe name matching `src/platform/ipc.ts` `resolveIpcEndpoint`.
#[cfg(test)]
pub fn resolve_ipc_pipe_name(state_dir: &Path) -> String {
    let hex_full = sha256_hex_state_dir(state_dir);
    format!(r"\\.\pipe\gravitybox-{}", &hex_full[..24])
}

fn is_ascii_hex_lower_or_upper(s: &str) -> bool {
    s.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Strictly validate `authToken` matches `/^[0-9a-f]{64}$/` (`src/platform/ipc.ts`).
pub fn is_valid_auth_token(token: &str) -> bool {
    token.len() == 64 && token.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// Strictly validate `pipeName` matches `\\.\pipe\gravitybox-<stateHash16>-<random16>` bound to `state_dir`.
pub fn is_valid_session_pipe_name(pipe_name: &str, state_dir: &Path) -> bool {
    if !pipe_name.is_ascii() || pipe_name.contains('\0') {
        return false;
    }
    let expected_prefix = format!(
        r"\\.\pipe\gravitybox-{}-",
        compute_windows_state_hash16(state_dir)
    );
    if pipe_name.len() != expected_prefix.len() + 16 {
        return false;
    }
    let prefix_part = &pipe_name[..expected_prefix.len()];
    let random_part = &pipe_name[expected_prefix.len()..];
    prefix_part.eq_ignore_ascii_case(&expected_prefix) && is_ascii_hex_lower_or_upper(random_part)
}

#[cfg_attr(not(windows), allow(dead_code))]
const SECURITY_MANDATORY_MEDIUM_RID: u32 = 0x2000;

#[cfg_attr(not(windows), allow(dead_code))]
fn is_compatible_integrity_rid(server_rid: u32, current_rid: u32) -> bool {
    server_rid >= SECURITY_MANDATORY_MEDIUM_RID && server_rid >= current_rid
}

#[cfg_attr(not(windows), allow(dead_code))]
fn exe_file_name_matches(exe_path: &str, expected_exe: &str) -> bool {
    let trimmed_path = exe_path.trim();
    let trimmed_exp = expected_exe.trim();
    if trimmed_path.is_empty() || trimmed_exp.is_empty() {
        return false;
    }
    let file_name = trimmed_path.rsplit(['\\', '/']).next().unwrap_or(trimmed_path);
    file_name.eq_ignore_ascii_case(trimmed_exp)
}

#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn parse_ndjson_reply_line(raw: &[u8]) -> Result<Value, PipeError> {
    let line = match raw.iter().position(|&b| b == b'\n') {
        Some(pos) => &raw[..pos],
        None => raw,
    };
    let value: Value = serde_json::from_slice(line).map_err(|_| PipeError {
        message: crate::i18n::tr_s(
            "后台响应无效或连接已中断",
            "Invalid backend reply or connection lost",
        ),
        retryable: false,
    })?;
    if !value.is_object() {
        return Err(PipeError {
            message: crate::i18n::tr_s(
                "后台响应无效或连接已中断",
                "Invalid backend reply or connection lost",
            ),
            retryable: false,
        });
    }
    Ok(value)
}

#[cfg(not(windows))]
fn read_session_file_checked(session_path: &Path, max_bytes: u64) -> Result<Option<String>, PipeError> {
    use std::io::Read;
    let meta = match fs::symlink_metadata(session_path) {
        Ok(m) => m,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => {
            return Err(PipeError {
                message: crate::i18n::tr_s(
                    "无法读取本机服务会话文件",
                    "Unable to read local service session file",
                ),
                retryable: true,
            });
        }
    };
    if meta.file_type().is_symlink() || !meta.file_type().is_file() {
        return Err(PipeError {
            message: crate::i18n::tr_s(
                "本机服务会话文件异常，已拒绝连接",
                "Invalid local service session file; connection rejected",
            ),
            retryable: false,
        });
    }
    if meta.len() > max_bytes {
        return Err(PipeError {
            message: crate::i18n::tr_s(
                "本机服务会话文件超出大小限制，已拒绝连接",
                "Local service session file exceeds size limit; connection rejected",
            ),
            retryable: false,
        });
    }
    let file = match fs::File::open(session_path) {
        Ok(f) => f,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Ok(None),
    };
    let mut bytes = Vec::new();
    if file
        .take(max_bytes.saturating_add(1))
        .read_to_end(&mut bytes)
        .is_err()
    {
        zeroize_bytes(&mut bytes);
        return Ok(None);
    }
    if bytes.len() as u64 > max_bytes {
        zeroize_bytes(&mut bytes);
        return Err(PipeError {
            message: crate::i18n::tr_s(
                "本机服务会话文件超出大小限制，已拒绝连接",
                "Local service session file exceeds size limit; connection rejected",
            ),
            retryable: false,
        });
    }
    match String::from_utf8(bytes) {
        Ok(s) => Ok(Some(s)),
        Err(err) => {
            let mut bad = err.into_bytes();
            zeroize_bytes(&mut bad);
            Ok(None)
        }
    }
}

/// Read and strictly validate `<stateDir>/ipc-session.json` against `state_dir`.
/// - Returns `Ok(None)` when the session file is absent or transiently incomplete during startup.
/// - Returns `Err(non-retryable)` if the session path is a symlink/reparse point, non-regular file,
///   oversized, or (on Windows) not owned by the current user SID.
pub fn read_ipc_session(state_dir: &Path) -> Result<Option<WindowsIpcSession>, PipeError> {
    let session_path = state_dir.join(IPC_SESSION_FILENAME);
    #[cfg(windows)]
    let raw = match win_session_file::read_session_file_checked(&session_path, MAX_SESSION_FILE_BYTES)? {
        Some(s) => s,
        None => return Ok(None),
    };
    #[cfg(not(windows))]
    let raw = match read_session_file_checked(&session_path, MAX_SESSION_FILE_BYTES)? {
        Some(s) => s,
        None => return Ok(None),
    };
    let parsed_res = serde_json::from_str::<Value>(&raw);
    let mut raw_bytes = raw.into_bytes();
    zeroize_bytes(&mut raw_bytes);
    let mut parsed: Value = match parsed_res {
        Ok(v) => v,
        Err(_) => return Ok(None),
    };
    let Some(obj) = parsed.as_object_mut() else {
        return Ok(None);
    };

    // Move `authToken` out of the intermediate JSON tree immediately into a zeroizing guard so
    // no plaintext copy lingers in `parsed` on either success or early validation failure.
    let auth_token = match obj.remove("authToken") {
        Some(Value::String(s)) => ZeroizingString(s),
        _ => return Ok(None),
    };
    if !is_valid_auth_token(auth_token.as_str()) {
        return Ok(None);
    }

    let schema = obj.get("schema").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
    if schema != 1 {
        return Ok(None);
    }

    let pipe_name = obj
        .get("pipeName")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("");
    if !is_valid_session_pipe_name(pipe_name, state_dir) {
        return Ok(None);
    }

    let pid_u64 = obj.get("pid").and_then(|v| v.as_u64()).unwrap_or(0);
    let Ok(pid) = u32::try_from(pid_u64) else {
        return Ok(None);
    };
    if pid == 0 {
        return Ok(None);
    }

    let created_at = obj
        .get("createdAt")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    Ok(Some(WindowsIpcSession {
        schema,
        pipe_name: pipe_name.to_string(),
        auth_token: auth_token.into_inner(),
        pid,
        created_at,
    }))
}

#[cfg(windows)]
mod win_impl;
#[cfg(windows)]
mod win_session_file;

/// Read `<stateDir>/ipc-session.json`, verify the pipe server's PID & same-user SID,
/// inject `authToken`, and send a single NDJSON request over the verified Windows Named Pipe.
#[cfg(windows)]
pub fn send_session_ndjson_request(
    state_dir: &Path,
    payload: &Value,
    timeout: Duration,
) -> Result<Value, PipeError> {
    let Some(session) = read_ipc_session(state_dir)? else {
        return Err(PipeError {
            message: crate::i18n::tr_s(
                "后台尚未连接。请稍候，或点击重新连接。",
                "Backend not connected yet. Wait a moment or click Reconnect.",
            ),
            retryable: true,
        });
    };
    win_impl::send_authenticated_request(&session, payload, timeout)
}

#[cfg(not(windows))]
pub fn send_session_ndjson_request(
    _state_dir: &Path,
    _payload: &Value,
    _timeout: Duration,
) -> Result<Value, PipeError> {
    Err(PipeError {
        message: "Windows Named Pipe IPC is only supported on Windows".to_string(),
        retryable: false,
    })
}

#[cfg(test)]
mod tests;
