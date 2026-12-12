use crate::config::load_config;
use crate::ipc_pipe::strip_verbatim_prefix;
use serde::Serialize;
use serde_json::Value;
use std::collections::HashSet;
use std::io::Read;
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AntigravityInfo {
    pub install_dir: String,
    pub exe_path: String,
    pub installed: bool,
    pub version: String,
    pub running: bool,
    pub debug_port_ready: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SafeRelaunchResult {
    pub ok: bool,
    pub debug_port_ready: bool,
    pub needs_background_exit_confirmation: bool,
    pub reason: String,
    pub message: String,
}

pub fn resolve_antigravity_dir() -> PathBuf {
    if let Ok(explicit) = std::env::var("GRAVITYBOX_ANTIGRAVITY_DIR") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return strip_verbatim_prefix(Path::new(trimmed));
        }
    }
    let mut candidates = Vec::new();
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        if !local.trim().is_empty() {
            candidates.push(strip_verbatim_prefix(
                &PathBuf::from(local.trim()).join("Programs").join("Antigravity"),
            ));
        }
    }
    if let Ok(pf) = std::env::var("ProgramFiles") {
        if !pf.trim().is_empty() {
            candidates.push(strip_verbatim_prefix(
                &PathBuf::from(pf.trim()).join("Antigravity"),
            ));
        }
    }
    for c in &candidates {
        if c.join("Antigravity.exe").is_file() {
            return strip_verbatim_prefix(c);
        }
    }
    candidates
        .into_iter()
        .next()
        .map(|p| strip_verbatim_prefix(&p))
        .unwrap_or_else(|| PathBuf::from(r"C:\Program Files\Antigravity"))
}

pub fn resolve_antigravity_exe() -> PathBuf {
    strip_verbatim_prefix(&resolve_antigravity_dir().join("Antigravity.exe"))
}

pub fn resolve_devtools_active_port_path() -> PathBuf {
    if let Ok(appdata) = std::env::var("APPDATA") {
        if !appdata.trim().is_empty() {
            return strip_verbatim_prefix(
                &PathBuf::from(appdata.trim())
                    .join("Antigravity")
                    .join("DevToolsActivePort"),
            );
        }
    }
    if let Ok(profile) = std::env::var("USERPROFILE") {
        return strip_verbatim_prefix(
            &PathBuf::from(profile)
                .join("AppData")
                .join("Roaming")
                .join("Antigravity")
                .join("DevToolsActivePort"),
        );
    }
    PathBuf::from("DevToolsActivePort")
}

pub fn resolve_win_helper_exe(resource_dir: Option<&Path>) -> Option<PathBuf> {
    if let Ok(explicit) = std::env::var("GRAVITYBOX_WIN_HELPER_PATH") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            let p = strip_verbatim_prefix(Path::new(trimmed));
            if p.is_file() {
                return Some(p);
            }
        }
    }
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(res) = resource_dir {
        let clean_res = strip_verbatim_prefix(res);
        candidates.push(clean_res.join("gravitybox-win-helper.exe"));
        candidates.push(clean_res.join("resources").join("gravitybox-win-helper.exe"));
    }
    if let Ok(exe) = std::env::current_exe() {
        let clean_exe = strip_verbatim_prefix(&exe);
        if let Some(dir) = clean_exe.parent() {
            candidates.push(dir.join("gravitybox-win-helper.exe"));
            candidates.push(dir.join("resources").join("gravitybox-win-helper.exe"));
            // Dev mode: walk ancestors looking for repo `windows/win-helper/target/{release,debug}`
            for anc in dir.ancestors().take(8) {
                candidates.push(
                    anc.join("windows")
                        .join("win-helper")
                        .join("target")
                        .join("release")
                        .join("gravitybox-win-helper.exe"),
                );
                candidates.push(
                    anc.join("windows")
                        .join("win-helper")
                        .join("target")
                        .join("debug")
                        .join("gravitybox-win-helper.exe"),
                );
            }
        }
    }
    #[cfg(debug_assertions)]
    if let Ok(cwd) = std::env::current_dir() {
        let clean_cwd = strip_verbatim_prefix(&cwd);
        for anc in clean_cwd.ancestors().take(6) {
            candidates.push(
                anc.join("windows")
                    .join("win-helper")
                    .join("target")
                    .join("release")
                    .join("gravitybox-win-helper.exe"),
            );
            candidates.push(
                anc.join("windows")
                    .join("win-helper")
                    .join("target")
                    .join("debug")
                    .join("gravitybox-win-helper.exe"),
            );
        }
    }
    candidates
        .into_iter()
        .find(|p| p.is_file())
        .map(|p| strip_verbatim_prefix(&p))
}

fn run_win_helper_with_timeout(
    helper_path: &Path,
    args: &[&str],
    timeout: Duration,
) -> Result<Value, String> {
    let clean_helper = strip_verbatim_prefix(helper_path);
    let mut cmd = Command::new(&clean_helper);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("无法执行 win-helper: {}", e))?;
    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let out_reader = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut r) = stdout_pipe {
            let _ = r.read_to_end(&mut buf);
        }
        buf
    });
    let err_reader = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut r) = stderr_pipe {
            let _ = r.read_to_end(&mut buf);
        }
        buf
    });

    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(_status)) => break,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = out_reader.join();
                    let _ = err_reader.join();
                    return Err("win-helper 执行超时".to_string());
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = out_reader.join();
                let _ = err_reader.join();
                return Err(format!("等待 win-helper 失败: {}", e));
            }
        }
    }

    let stdout_bytes = out_reader.join().unwrap_or_default();
    let _stderr_bytes = err_reader.join().unwrap_or_default();
    let stdout = String::from_utf8_lossy(&stdout_bytes);
    let first_line = stdout.lines().next().unwrap_or("").trim();
    if first_line.is_empty() {
        return Err("win-helper 未返回有效响应".to_string());
    }
    let val: Value = serde_json::from_str(first_line)
        .map_err(|e| format!("win-helper JSON 解析失败: {}", e))?;
    if val.get("ok").and_then(|v| v.as_bool()) == Some(false) {
        let code = val.get("code").and_then(|v| v.as_str()).unwrap_or("");
        let err = val
            .get("error")
            .and_then(|v| v.as_str())
            .unwrap_or("win-helper 执行失败");
        if code.eq_ignore_ascii_case("ACCESS_DENIED")
            && !err.to_ascii_lowercase().contains("access denied")
        {
            return Err(format!("ACCESS_DENIED: {}", err));
        }
        return Err(err.to_string());
    }
    Ok(val)
}

fn run_win_helper(helper_path: &Path, args: &[&str]) -> Result<Value, String> {
    run_win_helper_with_timeout(helper_path, args, Duration::from_secs(15))
}

pub fn parse_devtools_active_port(contents: &str) -> Option<u16> {
    let first = contents.lines().next()?.trim();
    let port: u16 = first.parse().ok()?;
    if port > 0 {
        Some(port)
    } else {
        None
    }
}

pub fn is_local_tcp_port_listening(port: u16) -> bool {
    let addr: SocketAddr = ([127, 0, 0, 1], port).into();
    TcpStream::connect_timeout(&addr, Duration::from_millis(200)).is_ok()
}

pub fn has_live_devtools_port() -> bool {
    let path = resolve_devtools_active_port_path();
    let meta = match std::fs::symlink_metadata(&path) {
        Ok(m) => m,
        Err(_) => return false,
    };
    if meta.file_type().is_symlink() || !meta.file_type().is_file() || meta.len() > 4096 {
        return false;
    }
    let contents = match std::fs::read_to_string(&path) {
        Ok(s) => s,
        Err(_) => return false,
    };
    match parse_devtools_active_port(&contents) {
        Some(port) => is_local_tcp_port_listening(port),
        None => false,
    }
}

fn is_crashpad_entry(item: &Value) -> bool {
    if item.get("role").and_then(|v| v.as_str()) == Some("crashpad") {
        return true;
    }
    let exe = item
        .get("exePath")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    let exe_name = exe
        .rsplit(|c| c == '\\' || c == '/')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    if !exe_name.is_empty() {
        return exe_name == "chrome_crashpad_handler.exe" || exe_name == "chrome_crashpad_handler";
    }
    let cmd = item
        .get("cmdLine")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim_start();
    let first_tok = if let Some(rest) = cmd.strip_prefix('"') {
        rest.split('"').next().unwrap_or("")
    } else if let Some(pos) = cmd.to_ascii_lowercase().find(".exe") {
        let end = pos + 4;
        if cmd.len() == end || cmd.as_bytes()[end].is_ascii_whitespace() {
            &cmd[..end]
        } else {
            cmd.split_whitespace().next().unwrap_or("")
        }
    } else {
        cmd.split_whitespace().next().unwrap_or("")
    };
    let cmd_exe_name = first_tok
        .rsplit(|c| c == '\\' || c == '/')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    cmd_exe_name == "chrome_crashpad_handler.exe" || cmd_exe_name == "chrome_crashpad_handler"
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AntigravityProbeState {
    Running,
    Stopped,
    AccessDenied,
    Unknown,
}

fn classify_probe_helper_error(err: &str) -> AntigravityProbeState {
    let lower = err.to_ascii_lowercase();
    if lower.contains("access denied") || lower.contains("access_denied") {
        AntigravityProbeState::AccessDenied
    } else {
        AntigravityProbeState::Unknown
    }
}

pub fn probe_antigravity_running(resource_dir: Option<&Path>) -> AntigravityProbeState {
    let install_dir = resolve_antigravity_dir();
    let prefix = install_dir.to_string_lossy().to_string();
    let Some(helper) = resolve_win_helper_exe(resource_dir) else {
        return AntigravityProbeState::Unknown;
    };
    match run_win_helper(&helper, &["app-processes", "--prefix", &prefix]) {
        Ok(val) => {
            let running = val
                .get("processes")
                .and_then(|v| v.as_array())
                .map(|arr| arr.iter().any(|item| !is_crashpad_entry(item)))
                .unwrap_or(false);
            if running {
                AntigravityProbeState::Running
            } else {
                AntigravityProbeState::Stopped
            }
        }
        Err(err) => classify_probe_helper_error(&err),
    }
}

pub fn is_antigravity_running(resource_dir: Option<&Path>) -> bool {
    matches!(
        probe_antigravity_running(resource_dir),
        AntigravityProbeState::Running | AntigravityProbeState::AccessDenied
    )
}

fn has_ui_antigravity_running(resource_dir: Option<&Path>) -> bool {
    let install_dir = resolve_antigravity_dir();
    let prefix = install_dir.to_string_lossy().to_string();
    let Some(helper) = resolve_win_helper_exe(resource_dir) else {
        return false;
    };
    match run_win_helper(&helper, &["app-processes", "--prefix", &prefix]) {
        Ok(val) => val
            .get("processes")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter().any(|item| {
                    if is_crashpad_entry(item) {
                        return false;
                    }
                    if let Some(role) = item.get("role").and_then(|v| v.as_str()) {
                        return role == "ui";
                    }
                    item.get("exePath")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_ascii_lowercase()
                        .ends_with("antigravity.exe")
                })
            })
            .unwrap_or(false),
        Err(err) => classify_probe_helper_error(&err) == AntigravityProbeState::AccessDenied,
    }
}

pub fn read_antigravity_version(resource_dir: Option<&Path>) -> String {
    let exe = resolve_antigravity_exe();
    if !exe.is_file() {
        return String::new();
    }
    if let Some(helper) = resolve_win_helper_exe(resource_dir) {
        let exe_str = exe.to_string_lossy().to_string();
        if let Ok(val) = run_win_helper(&helper, &["pe-version", "--path", &exe_str]) {
            if let Some(ver) = val
                .get("fileVersion")
                .and_then(|v| v.as_str())
                .or_else(|| val.get("productVersion").and_then(|v| v.as_str()))
            {
                let trimmed = ver.trim();
                if !trimmed.is_empty() {
                    return trimmed.to_string();
                }
            }
        }
    }
    String::new()
}

pub fn get_antigravity_info(resource_dir: Option<&Path>) -> AntigravityInfo {
    let install_dir = resolve_antigravity_dir();
    let exe_path = install_dir.join("Antigravity.exe");
    let installed = exe_path.is_file();
    let version = if installed {
        read_antigravity_version(resource_dir)
    } else {
        String::new()
    };
    let running = is_antigravity_running(resource_dir);
    let debug_port_ready = running && has_live_devtools_port();
    AntigravityInfo {
        install_dir: install_dir.to_string_lossy().to_string(),
        exe_path: exe_path.to_string_lossy().to_string(),
        installed,
        version,
        running,
        debug_port_ready,
    }
}

fn has_control_char(s: &str) -> bool {
    s.chars().any(|c| (c as u32) < 0x20 || (c as u32) == 0x7f)
}

fn has_control_or_whitespace(s: &str) -> bool {
    s.chars()
        .any(|c| c.is_whitespace() || (c as u32) < 0x20 || (c as u32) == 0x7f)
}

fn is_valid_proxy_host(host: &str) -> bool {
    if host.is_empty() || host.len() > 255 || has_control_or_whitespace(host) {
        return false;
    }
    if host.starts_with('[') && host.ends_with(']') {
        let inner = &host[1..host.len() - 1];
        return !inner.is_empty()
            && inner
                .bytes()
                .all(|b| b.is_ascii_hexdigit() || b == b':' || b == b'.');
    }
    host.bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
}

/// Strictly validate and normalize an HTTP/HTTPS proxy URL (for both registry and manual config).
/// Rejects control chars (CRLF/NUL), whitespace, non-HTTP(S) schemes (e.g. socks/ftp/file),
/// path/query/fragment suffixes, and missing/out-of-range ports.
pub(crate) fn normalize_and_validate_http_proxy_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 2048 || has_control_or_whitespace(trimmed) {
        return None;
    }

    let (scheme, rest) = if let Some(idx) = trimmed.find("://") {
        let s = trimmed[..idx].to_ascii_lowercase();
        if s != "http" && s != "https" {
            return None;
        }
        (s, &trimmed[idx + 3..])
    } else {
        // Reject bare disallowed schemes like "socks5:...", "file:...", "javascript:..."
        let lower = trimmed.to_ascii_lowercase();
        if [
            "socks:",
            "socks4:",
            "socks4a:",
            "socks5:",
            "ftp:",
            "file:",
            "javascript:",
            "data:",
            "ws:",
            "wss:",
        ]
        .iter()
        .any(|p| lower.starts_with(p))
        {
            return None;
        }
        ("http".to_string(), trimmed)
    };

    let mut remainder = rest;
    if let Some(stripped) = remainder.strip_suffix('/') {
        remainder = stripped;
    }
    if remainder.is_empty()
        || remainder.contains('/')
        || remainder.contains('?')
        || remainder.contains('#')
    {
        return None;
    }

    let (userinfo_prefix, host_port) = if let Some(at_idx) = remainder.rfind('@') {
        let userinfo = &remainder[..at_idx];
        if userinfo.is_empty() || has_control_or_whitespace(userinfo) {
            return None;
        }
        (format!("{}@", userinfo), &remainder[at_idx + 1..])
    } else {
        (String::new(), remainder)
    };

    let (host, port_str) = if host_port.starts_with('[') {
        let close = host_port.find(']')?;
        let h = &host_port[..=close];
        let after = &host_port[close + 1..];
        let port = after.strip_prefix(':')?;
        (h, port)
    } else {
        let colon = host_port.rfind(':')?;
        let h = &host_port[..colon];
        if h.contains(':') {
            return None;
        }
        (h, &host_port[colon + 1..])
    };

    if !is_valid_proxy_host(host) {
        return None;
    }
    if port_str.is_empty() || !port_str.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let port: u16 = port_str.parse().ok()?;
    if port == 0 {
        return None;
    }

    Some(format!(
        "{}://{}{}:{}",
        scheme,
        userinfo_prefix,
        host.to_ascii_lowercase(),
        port
    ))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct LaunchProxyPlan {
    pub http_url: String,
    pub https_url: String,
    pub no_proxy: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunningProxyInspection {
    pub running_state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub actual_url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct InspectedProxyProcess {
    pub kind: String,
    pub env_readable: bool,
    pub https_proxy: Option<String>,
    pub http_proxy: Option<String>,
    pub all_proxy: Option<String>,
    pub cli_proxy_server: Option<String>,
    /// Helper saw a `--proxy-server` flag but rejected its value as ambiguous/unsafe.
    /// Distinct from `cli_proxy_server == None` (no CLI rule): must fail closed to `unknown`.
    pub cli_proxy_server_rejected: bool,
}

pub(crate) fn sanitize_no_proxy_list(raw_override: &str) -> String {
    let mut no_proxy_entries: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for entry in ["127.0.0.1", "localhost", "::1"]
        .into_iter()
        .chain(raw_override.split(';').map(str::trim))
    {
        if entry.is_empty()
            || entry.eq_ignore_ascii_case("<local>")
            || entry.contains(',')
            || has_control_or_whitespace(entry)
        {
            continue;
        }
        let key = entry.to_ascii_lowercase();
        if seen.insert(key) {
            no_proxy_entries.push(entry.to_string());
        }
    }
    no_proxy_entries.join(",")
}

pub(crate) fn sanitize_env_no_proxy_list(raw_no_proxy: &str) -> String {
    let mut no_proxy_entries: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for entry in ["127.0.0.1", "localhost", "::1"]
        .into_iter()
        .chain(raw_no_proxy.split(',').map(str::trim))
    {
        if entry.is_empty()
            || entry.eq_ignore_ascii_case("<local>")
            || entry.contains(';')
            || has_control_or_whitespace(entry)
        {
            continue;
        }
        let key = entry.to_ascii_lowercase();
        if seen.insert(key) {
            no_proxy_entries.push(entry.to_string());
        }
    }
    no_proxy_entries.join(",")
}

pub(crate) fn parse_windows_proxy_server_value(
    raw_server: &str,
    raw_override: &str,
) -> Option<(String, String, String)> {
    let trimmed = raw_server.trim();
    if trimmed.is_empty() || has_control_char(trimmed) {
        return None;
    }
    let mut http_url: Option<String> = None;
    let mut https_url: Option<String> = None;
    if trimmed.contains('=') {
        for part in trimmed.split(';') {
            if let Some((proto, target)) = part.split_once('=') {
                let p = proto.trim().to_ascii_lowercase();
                if p == "http" {
                    http_url = normalize_and_validate_http_proxy_url(target);
                } else if p == "https" {
                    https_url = normalize_and_validate_http_proxy_url(target);
                }
            }
        }
    } else if let Some(ep) = normalize_and_validate_http_proxy_url(trimmed) {
        http_url = Some(ep.clone());
        https_url = Some(ep);
    }

    let final_http = http_url.clone().or_else(|| https_url.clone())?;
    let final_https = https_url.or_else(|| http_url)?;
    Some((final_http, final_https, sanitize_no_proxy_list(raw_override)))
}

#[cfg(windows)]
fn read_windows_system_proxy_env() -> Option<(String, String, String)> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr::null_mut;
    use windows_sys::Win32::Foundation::ERROR_SUCCESS;
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER, KEY_QUERY_VALUE,
        REG_DWORD, REG_EXPAND_SZ, REG_SZ,
    };

    struct RegGuard(HKEY);
    impl Drop for RegGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    RegCloseKey(self.0);
                }
            }
        }
    }

    let subkey: Vec<u16> = OsStr::new(r"Software\Microsoft\Windows\CurrentVersion\Internet Settings")
        .encode_wide()
        .chain(Some(0))
        .collect();
    let mut hkey: HKEY = null_mut();
    let open_res = unsafe {
        RegOpenKeyExW(
            HKEY_CURRENT_USER,
            subkey.as_ptr(),
            0,
            KEY_QUERY_VALUE,
            &mut hkey,
        )
    };
    if open_res != ERROR_SUCCESS || hkey.is_null() {
        return None;
    }
    let guard = RegGuard(hkey);

    let read_dword = |name: &str| -> Option<u32> {
        let wn: Vec<u16> = OsStr::new(name).encode_wide().chain(Some(0)).collect();
        let mut reg_type: u32 = 0;
        let mut val: u32 = 0;
        let mut len: u32 = std::mem::size_of::<u32>() as u32;
        let res = unsafe {
            RegQueryValueExW(
                guard.0,
                wn.as_ptr(),
                null_mut(),
                &mut reg_type,
                &mut val as *mut u32 as *mut u8,
                &mut len,
            )
        };
        if res == ERROR_SUCCESS && reg_type == REG_DWORD {
            Some(val)
        } else {
            None
        }
    };

    let read_sz = |name: &str| -> Option<String> {
        let wn: Vec<u16> = OsStr::new(name).encode_wide().chain(Some(0)).collect();
        let mut reg_type: u32 = 0;
        let mut len: u32 = 0;
        let probe = unsafe {
            RegQueryValueExW(
                guard.0,
                wn.as_ptr(),
                null_mut(),
                &mut reg_type,
                null_mut(),
                &mut len,
            )
        };
        if probe != ERROR_SUCCESS
            || (reg_type != REG_SZ && reg_type != REG_EXPAND_SZ)
            || len < 2
            || len > 32_768
        {
            return None;
        }
        let mut buf = vec![0u16; (len as usize).div_ceil(2)];
        let mut actual_len: u32 = (buf.len() * 2) as u32;
        let res = unsafe {
            RegQueryValueExW(
                guard.0,
                wn.as_ptr(),
                null_mut(),
                &mut reg_type,
                buf.as_mut_ptr() as *mut u8,
                &mut actual_len,
            )
        };
        if res != ERROR_SUCCESS || (reg_type != REG_SZ && reg_type != REG_EXPAND_SZ) {
            return None;
        }
        let valid_u16s = ((actual_len as usize) / 2).min(buf.len());
        let slice = &buf[..valid_u16s];
        let end = slice.iter().position(|&c| c == 0).unwrap_or(slice.len());
        Some(String::from_utf16_lossy(&slice[..end]).trim().to_string())
    };

    if read_dword("ProxyEnable").unwrap_or(0) != 1 {
        return None;
    }
    let raw_server = read_sz("ProxyServer").unwrap_or_default();
    let raw_override = read_sz("ProxyOverride").unwrap_or_default();
    parse_windows_proxy_server_value(&raw_server, &raw_override)
}

pub(crate) fn parse_env_proxy_from<F>(get_env: F) -> Option<LaunchProxyPlan>
where
    F: Fn(&str) -> Option<String>,
{
    let first_non_empty = |keys: &[&str]| -> Option<String> {
        for &k in keys {
            if let Some(v) = get_env(k) {
                let t = v.trim();
                if !t.is_empty() {
                    return Some(t.to_string());
                }
            }
        }
        None
    };

    let raw_https = first_non_empty(&["HTTPS_PROXY", "https_proxy"]);
    let raw_http = first_non_empty(&["HTTP_PROXY", "http_proxy"]);
    let raw_all = first_non_empty(&["ALL_PROXY", "all_proxy"]);
    let raw_no_proxy = first_non_empty(&["NO_PROXY", "no_proxy"]).unwrap_or_default();

    let mut http_url = raw_http
        .as_deref()
        .and_then(normalize_and_validate_http_proxy_url);
    let mut https_url = raw_https
        .as_deref()
        .and_then(normalize_and_validate_http_proxy_url);

    if http_url.is_none() && https_url.is_none() {
        if let Some(ep) = raw_all
            .as_deref()
            .and_then(normalize_and_validate_http_proxy_url)
        {
            http_url = Some(ep.clone());
            https_url = Some(ep);
        }
    }

    let final_http = http_url.clone().or_else(|| https_url.clone())?;
    let final_https = https_url.or_else(|| http_url)?;
    Some(LaunchProxyPlan {
        http_url: final_http,
        https_url: final_https,
        no_proxy: sanitize_env_no_proxy_list(&raw_no_proxy),
    })
}

#[cfg(windows)]
fn read_windows_system_proxy_plan() -> Option<LaunchProxyPlan> {
    if let Some((http_url, https_url, no_proxy)) = read_windows_system_proxy_env() {
        return Some(LaunchProxyPlan {
            http_url,
            https_url,
            no_proxy,
        });
    }
    parse_env_proxy_from(|k| std::env::var(k).ok())
}

#[cfg(not(windows))]
fn read_windows_system_proxy_plan() -> Option<LaunchProxyPlan> {
    None
}

pub(crate) fn resolve_launch_proxy_plan(state_dir: Option<&Path>) -> Option<LaunchProxyPlan> {
    let dir = state_dir?;
    let cfg = load_config(dir);
    match cfg.antigravity_proxy_mode.as_str() {
        "manual" => {
            normalize_and_validate_http_proxy_url(&cfg.antigravity_proxy_manual_url).map(|url| {
                LaunchProxyPlan {
                    http_url: url.clone(),
                    https_url: url,
                    no_proxy: "127.0.0.1,localhost,::1".to_string(),
                }
            })
        }
        "system" => read_windows_system_proxy_plan(),
        _ => None,
    }
}

fn proxy_url_has_userinfo(url: &str) -> bool {
    let rest = match url.find("://") {
        Some(idx) => &url[idx + 3..],
        None => url,
    };
    let auth_end = rest
        .find(|c| matches!(c, '/' | '?' | '#'))
        .unwrap_or(rest.len());
    rest[..auth_end].contains('@')
}

/// Build Chromium `--proxy-server` and `--proxy-bypass-list` CLI flags so Electron's
/// network service (OAuth login, WebView, renderer fetches) respects manual/system proxies
/// on Windows even without TUN mode.
///
/// Security guard: never emit `--proxy-server` if the proxy URL contains `user:pass@`
/// credentials so passwords never appear in process command lines.
pub(crate) fn build_chromium_proxy_args(plan: &LaunchProxyPlan) -> Vec<String> {
    if proxy_url_has_userinfo(&plan.http_url) || proxy_url_has_userinfo(&plan.https_url) {
        return Vec::new();
    }

    let proxy_server_rule = if plan.http_url == plan.https_url {
        plan.https_url.clone()
    } else {
        format!("http={};https={}", plan.http_url, plan.https_url)
    };

    let mut bypass_entries: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for raw in ["127.0.0.1", "localhost", "[::1]"]
        .into_iter()
        .chain(plan.no_proxy.split(',').map(str::trim))
        .chain(std::iter::once("<local>"))
    {
        if raw.is_empty() || has_control_or_whitespace(raw) || raw.contains(';') {
            continue;
        }
        let normalized = if raw == "::1" { "[::1]" } else { raw };
        let key = normalized.to_ascii_lowercase();
        if seen.insert(key) {
            bypass_entries.push(normalized.to_string());
        }
    }

    vec![
        format!("--proxy-server={proxy_server_rule}"),
        format!("--proxy-bypass-list={}", bypass_entries.join(";")),
    ]
}

fn proxy_plan_to_env_pairs(plan: &LaunchProxyPlan) -> Vec<(&'static str, String)> {
    vec![
        ("HTTP_PROXY", plan.http_url.clone()),
        ("http_proxy", plan.http_url.clone()),
        ("HTTPS_PROXY", plan.https_url.clone()),
        ("https_proxy", plan.https_url.clone()),
        ("NO_PROXY", plan.no_proxy.clone()),
        ("no_proxy", plan.no_proxy.clone()),
        ("NODE_USE_ENV_PROXY", "1".to_string()),
    ]
}

/// Split `scheme://rest` only when the text before the FIRST `://` is a valid RFC 3986 scheme;
/// a `://` nested in the query/path of a scheme-less authority must not expose its userinfo.
fn split_proxy_url_scheme(s: &str) -> (&str, &str) {
    if let Some(idx) = s.find("://") {
        let scheme = &s[..idx];
        let mut chars = scheme.chars();
        let valid = chars.next().is_some_and(|c| c.is_ascii_alphabetic())
            && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'));
        if valid {
            return (&s[..idx + 3], &s[idx + 3..]);
        }
    }
    ("", s)
}

pub(crate) fn redact_proxy_url_for_compare(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let (scheme_prefix, rest) = split_proxy_url_scheme(trimmed);
    let auth_end = rest
        .find(|c| matches!(c, '/' | '?' | '#'))
        .unwrap_or(rest.len());
    let authority = &rest[..auth_end];
    let host_port = match authority.rfind('@') {
        Some(at_idx) => &authority[at_idx + 1..],
        None => authority,
    };
    format!("{scheme_prefix}{host_port}")
}

fn normalize_proxy_for_compare(raw: &str) -> String {
    let redacted = redact_proxy_url_for_compare(raw);
    if let Some(normalized) = normalize_and_validate_http_proxy_url(&redacted) {
        return normalized;
    }
    redacted.trim().trim_end_matches('/').to_ascii_lowercase()
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum ProcessProxyCheck {
    Matched(String),
    Mismatch(String),
    Missing,
    Unreadable,
}

fn parse_chromium_proxy_rule(raw: &str) -> (Option<String>, Option<String>) {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return (None, None);
    }
    if !trimmed.contains('=') {
        return (Some(trimmed.to_string()), Some(trimmed.to_string()));
    }
    let mut http_ep: Option<String> = None;
    let mut https_ep: Option<String> = None;
    for seg in trimmed.split(';') {
        let part = seg.trim();
        if let Some((scheme, val)) = part.split_once('=') {
            let s = scheme.trim().to_ascii_lowercase();
            let v = val.trim();
            if v.is_empty() {
                continue;
            }
            if s == "http" {
                http_ep = Some(v.to_string());
            } else if s == "https" {
                https_ep = Some(v.to_string());
            }
        }
    }
    (http_ep, https_ep)
}

fn evaluate_process_proxy(
    proc_info: &InspectedProxyProcess,
    expected_http: &str,
    expected_https: &str,
) -> ProcessProxyCheck {
    // P1-8: a `--proxy-server` flag exists but the helper rejected its value as ambiguous
    // (e.g. path/query `;https=` collision). The effective Chromium rule is unknowable, so
    // never let a matching env var upgrade this to `Matched`; fail closed to `unknown`.
    if proc_info.cli_proxy_server_rejected {
        return ProcessProxyCheck::Unreadable;
    }
    if !proc_info.env_readable {
        // Even if PEB env cannot be read, if an explicit --proxy-server CLI rule contradicts
        // the expected endpoints we can surface mismatch; otherwise fail safe to Unreadable.
        if let Some(cli_rule) = proc_info.cli_proxy_server.as_deref() {
            let (cli_http, cli_https) = parse_chromium_proxy_rule(cli_rule);
            let norm_exp_https = normalize_proxy_for_compare(expected_https);
            let norm_exp_http = normalize_proxy_for_compare(expected_http);
            if let Some(ch) = cli_https.as_deref() {
                if !norm_exp_https.is_empty() && normalize_proxy_for_compare(ch) != norm_exp_https {
                    return ProcessProxyCheck::Mismatch(redact_proxy_url_for_compare(ch));
                }
            }
            if let Some(ch) = cli_http.as_deref() {
                if !norm_exp_http.is_empty() && normalize_proxy_for_compare(ch) != norm_exp_http {
                    return ProcessProxyCheck::Mismatch(redact_proxy_url_for_compare(ch));
                }
            }
        }
        return ProcessProxyCheck::Unreadable;
    }

    let norm_exp_https = normalize_proxy_for_compare(expected_https);
    let norm_exp_http = normalize_proxy_for_compare(expected_http);
    let split_protocols =
        !norm_exp_http.is_empty() && !norm_exp_https.is_empty() && norm_exp_http != norm_exp_https;

    let env_https = proc_info
        .https_proxy
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            proc_info
                .all_proxy
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
        });
    let env_http = proc_info
        .http_proxy
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            proc_info
                .all_proxy
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
        });

    // Validate optional Chromium --proxy-server CLI rule on main process if present.
    if let Some(cli_rule) = proc_info.cli_proxy_server.as_deref() {
        let (cli_http, cli_https) = parse_chromium_proxy_rule(cli_rule);
        if split_protocols {
            if let Some(ch) = cli_https.as_deref() {
                if normalize_proxy_for_compare(ch) != norm_exp_https {
                    return ProcessProxyCheck::Mismatch(redact_proxy_url_for_compare(ch));
                }
            }
            if let Some(ch) = cli_http.as_deref() {
                if normalize_proxy_for_compare(ch) != norm_exp_http {
                    return ProcessProxyCheck::Mismatch(redact_proxy_url_for_compare(ch));
                }
            }
        } else {
            let target_norm = if !norm_exp_https.is_empty() {
                &norm_exp_https
            } else {
                &norm_exp_http
            };
            if let Some(ch) = cli_https.as_deref() {
                if !target_norm.is_empty() && normalize_proxy_for_compare(ch) != *target_norm {
                    return ProcessProxyCheck::Mismatch(redact_proxy_url_for_compare(ch));
                }
            }
            if let Some(ch) = cli_http.as_deref() {
                if !target_norm.is_empty() && normalize_proxy_for_compare(ch) != *target_norm {
                    return ProcessProxyCheck::Mismatch(redact_proxy_url_for_compare(ch));
                }
            }
        }
    }

    if env_https.is_none() && env_http.is_none() {
        return ProcessProxyCheck::Missing;
    }

    if split_protocols {
        if let Some(h) = env_https {
            if normalize_proxy_for_compare(h) != norm_exp_https {
                return ProcessProxyCheck::Mismatch(redact_proxy_url_for_compare(h));
            }
        } else {
            return ProcessProxyCheck::Missing;
        }
        if let Some(h) = env_http {
            if normalize_proxy_for_compare(h) != norm_exp_http {
                return ProcessProxyCheck::Mismatch(redact_proxy_url_for_compare(h));
            }
        } else {
            return ProcessProxyCheck::Missing;
        }
        return ProcessProxyCheck::Matched(redact_proxy_url_for_compare(env_https.unwrap()));
    }

    let target_norm = if !norm_exp_https.is_empty() {
        &norm_exp_https
    } else {
        &norm_exp_http
    };
    if let Some(h) = env_https {
        if normalize_proxy_for_compare(h) != *target_norm {
            return ProcessProxyCheck::Mismatch(redact_proxy_url_for_compare(h));
        }
    }
    if let Some(h) = env_http {
        if normalize_proxy_for_compare(h) != *target_norm {
            return ProcessProxyCheck::Mismatch(redact_proxy_url_for_compare(h));
        }
    }
    if let Some(observed) = env_https.or(env_http) {
        return ProcessProxyCheck::Matched(redact_proxy_url_for_compare(observed));
    }
    ProcessProxyCheck::Missing
}

/// Classify running Antigravity proxy state from inspected main & `language_server` processes,
/// comparing HTTP/HTTPS protocols separately, incorporating Chromium `--proxy-server`, and
/// failing safe to `"unknown"` whenever required process evidence cannot be read.
pub(crate) fn classify_running_proxy_processes(
    expected_http: &str,
    expected_https: &str,
    processes: &[InspectedProxyProcess],
) -> RunningProxyInspection {
    if processes.is_empty() {
        return RunningProxyInspection {
            running_state: "not_running".to_string(),
            actual_url: None,
        };
    }

    let main_procs: Vec<&InspectedProxyProcess> =
        processes.iter().filter(|p| p.kind == "main").collect();
    let ls_procs: Vec<&InspectedProxyProcess> = processes
        .iter()
        .filter(|p| p.kind == "language_server")
        .collect();

    let mut main_mismatch: Option<String> = None;
    let mut main_matched_url: Option<String> = None;
    let mut main_missing = false;
    let mut main_unreadable = false;

    for mp in &main_procs {
        match evaluate_process_proxy(mp, expected_http, expected_https) {
            ProcessProxyCheck::Matched(url) => {
                if main_matched_url.is_none() {
                    main_matched_url = Some(url);
                }
            }
            ProcessProxyCheck::Mismatch(url) => {
                if main_mismatch.is_none() {
                    main_mismatch = Some(url);
                }
            }
            ProcessProxyCheck::Missing => main_missing = true,
            ProcessProxyCheck::Unreadable => main_unreadable = true,
        }
    }

    let app_matches =
        !main_procs.is_empty() && main_mismatch.is_none() && !main_missing && !main_unreadable;

    if !ls_procs.is_empty() {
        let mut ls_mismatch: Option<String> = None;
        let mut ls_matched_url: Option<String> = None;
        let mut ls_missing = false;
        let mut ls_unreadable = false;

        for ls in &ls_procs {
            match evaluate_process_proxy(ls, expected_http, expected_https) {
                ProcessProxyCheck::Matched(url) => {
                    if ls_matched_url.is_none() {
                        ls_matched_url = Some(url);
                    }
                }
                ProcessProxyCheck::Mismatch(url) => {
                    if ls_mismatch.is_none() {
                        ls_mismatch = Some(url);
                    }
                }
                ProcessProxyCheck::Missing => ls_missing = true,
                ProcessProxyCheck::Unreadable => ls_unreadable = true,
            }
        }

        if let Some(mismatch_url) = ls_mismatch {
            return RunningProxyInspection {
                running_state: if app_matches {
                    "overridden".to_string()
                } else {
                    "mismatch".to_string()
                },
                actual_url: Some(mismatch_url),
            };
        }
        if let Some(mismatch_url) = main_mismatch {
            return RunningProxyInspection {
                running_state: "mismatch".to_string(),
                actual_url: Some(mismatch_url),
            };
        }
        if ls_missing || main_missing {
            return RunningProxyInspection {
                running_state: "missing".to_string(),
                actual_url: None,
            };
        }
        if ls_unreadable || main_unreadable {
            return RunningProxyInspection {
                running_state: "unknown".to_string(),
                actual_url: None,
            };
        }
        if let Some(observed) = ls_matched_url.or(main_matched_url) {
            return RunningProxyInspection {
                running_state: "matched".to_string(),
                actual_url: Some(observed),
            };
        }
        return RunningProxyInspection {
            running_state: "unknown".to_string(),
            actual_url: None,
        };
    }

    if let Some(mismatch_url) = main_mismatch {
        return RunningProxyInspection {
            running_state: "mismatch".to_string(),
            actual_url: Some(mismatch_url),
        };
    }
    if main_missing {
        return RunningProxyInspection {
            running_state: "missing".to_string(),
            actual_url: None,
        };
    }
    if main_unreadable || main_procs.is_empty() {
        return RunningProxyInspection {
            running_state: "unknown".to_string(),
            actual_url: None,
        };
    }

    RunningProxyInspection {
        running_state: "matched".to_string(),
        actual_url: main_matched_url,
    }
}

pub fn inspect_running_antigravity_proxy(
    resource_dir: Option<&Path>,
    expected_http: &str,
    expected_https: &str,
) -> RunningProxyInspection {
    let install_dir = resolve_antigravity_dir();
    let prefix = install_dir.to_string_lossy().to_string();
    let Some(helper) = resolve_win_helper_exe(resource_dir) else {
        return RunningProxyInspection {
            running_state: "unknown".to_string(),
            actual_url: None,
        };
    };

    match run_win_helper(&helper, &["proxy-inspect", "--prefix", &prefix]) {
        Ok(val) => {
            let procs: Vec<InspectedProxyProcess> = val
                .get("processes")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|item| {
                            let kind = item.get("kind").and_then(|v| v.as_str())?.to_string();
                            let env_readable = item
                                .get("envReadable")
                                .and_then(|v| v.as_bool())
                                .unwrap_or(false);
                            let read_opt = |k: &str| {
                                item.get(k)
                                    .and_then(|v| v.as_str())
                                    .map(|s| s.trim().to_string())
                                    .filter(|s| !s.is_empty())
                            };
                            Some(InspectedProxyProcess {
                                kind,
                                env_readable,
                                https_proxy: read_opt("httpsProxy"),
                                http_proxy: read_opt("httpProxy"),
                                all_proxy: read_opt("allProxy"),
                                cli_proxy_server: read_opt("cliProxyServer"),
                                cli_proxy_server_rejected: item
                                    .get("cliProxyServerRejected")
                                    .and_then(|v| v.as_bool())
                                    .unwrap_or(false),
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();
            classify_running_proxy_processes(expected_http, expected_https, &procs)
        }
        Err(_) => RunningProxyInspection {
            running_state: "unknown".to_string(),
            actual_url: None,
        },
    }
}

pub fn launch_antigravity(state_dir: Option<&Path>) -> Result<(), String> {
    let exe = resolve_antigravity_exe();
    if !exe.is_file() {
        return Err(format!(
            "未找到 Antigravity 可执行文件：{}",
            exe.to_string_lossy()
        ));
    }
    let mut cmd = Command::new(&exe);
    cmd.arg("--remote-debugging-port=0")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if let Some(plan) = resolve_launch_proxy_plan(state_dir) {
        // Clear inherited ALL_PROXY so conflicting system/user SOCKS env vars do not override our HTTP(S) proxy.
        cmd.env_remove("ALL_PROXY").env_remove("all_proxy");
        for (k, v) in proxy_plan_to_env_pairs(&plan) {
            cmd.env(k, v);
        }
        for arg in build_chromium_proxy_args(&plan) {
            cmd.arg(arg);
        }
    }
    cmd.spawn()
        .map_err(|e| format!("无法启动 Antigravity：{}", e))?;
    Ok(())
}

const SAFE_CLOSE_TIMEOUT_MS: u64 = 18_000;
const SAFE_CLOSE_GRACE_MS: u64 = 2_500;
const POST_CLOSE_SETTLE_MS: u64 = 400;
const DEVTOOLS_READY_TIMEOUT_SECS: u64 = 15;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GracefulCloseOutcome {
    pub closed: bool,
    pub reason: String,
}

/// Build CLI arguments for `gravitybox-win-helper.exe app-graceful-close`.
/// Default (`confirm_background_exit = false`) NEVER passes `--confirm-background-exit`
/// or `--terminate-background` — strictly pure graceful WM_CLOSE only.
fn build_graceful_close_args(
    prefix: &str,
    timeout_ms: u64,
    grace_ms: u64,
    confirm_background_exit: bool,
    include_detached_daemons: bool,
) -> Vec<String> {
    let mut args = vec![
        "app-graceful-close".to_string(),
        "--prefix".to_string(),
        prefix.to_string(),
        "--timeout-ms".to_string(),
        timeout_ms.to_string(),
        "--grace-ms".to_string(),
        grace_ms.to_string(),
    ];
    if confirm_background_exit {
        args.push("--confirm-background-exit".to_string());
        if include_detached_daemons {
            args.push("--include-detached-daemons".to_string());
        }
    }
    args
}

static RELAUNCH_IN_FLIGHT: AtomicBool = AtomicBool::new(false);

struct RelaunchFlightGuard;

impl Drop for RelaunchFlightGuard {
    fn drop(&mut self) {
        RELAUNCH_IN_FLIGHT.store(false, Ordering::SeqCst);
    }
}

fn format_close_failure_message(reason: &str, timeout_ms: u64) -> String {
    if reason == "uipi_access_denied" {
        "检测到 Antigravity 当前以更高权限（如管理员）运行，受 Windows 安全边界限制无法从普通权限发送关闭消息。请先手动关闭 Antigravity，再重新打开或重试。".to_string()
    } else if reason == "visible_window_open" {
        "检测到 Antigravity 仍有未关闭的可见窗口（例如未保存更改确认框），已停止关闭且未强制终止。请先在 Antigravity 中完成保存或确认关闭，再重试安全重启。".to_string()
    } else if reason == "background_resident" {
        "Antigravity 的可见窗口已全部关闭，但仍有无界面后台/托盘进程驻留。是否确认结束这些无界面后台进程并带调试端口重启？（也可点「取消」自行从系统托盘退出）".to_string()
    } else {
        let secs = (timeout_ms / 1000).max(1);
        format!(
            "Antigravity 在 {} 秒内未能完全退出，未强制终止可见工作窗口。请先保存工作并手动退出 Antigravity，再通过「打开 Antigravity」重新启动。",
            secs
        )
    }
}

/// Remove a stale `DevToolsActivePort` regular file once all Antigravity processes have exited,
/// preventing relaunch readiness checks from reading an obsolete port. Never follows symlinks.
fn remove_stale_devtools_active_port(path: &Path) {
    if let Ok(meta) = std::fs::symlink_metadata(path) {
        if meta.file_type().is_file() {
            let _ = std::fs::remove_file(path);
        }
    }
}

pub fn quit_antigravity_detailed(
    resource_dir: Option<&Path>,
    timeout_ms: u64,
    confirm_background_exit: bool,
    include_detached_daemons: bool,
) -> Result<GracefulCloseOutcome, String> {
    let install_dir = resolve_antigravity_dir();
    let prefix = install_dir.to_string_lossy().to_string();
    let helper = resolve_win_helper_exe(resource_dir)
        .ok_or_else(|| "未找到 gravitybox-win-helper.exe，无法安全关闭 Antigravity".to_string())?;
    let owned_args = build_graceful_close_args(
        &prefix,
        timeout_ms,
        SAFE_CLOSE_GRACE_MS,
        confirm_background_exit,
        include_detached_daemons,
    );
    let arg_refs: Vec<&str> = owned_args.iter().map(String::as_str).collect();
    let val = run_win_helper_with_timeout(
        &helper,
        &arg_refs,
        Duration::from_millis(timeout_ms.saturating_add(SAFE_CLOSE_GRACE_MS).saturating_add(8000)),
    )?;
    let closed = val.get("closed").and_then(|v| v.as_bool()).unwrap_or(false);
    let reason = val
        .get("reason")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if closed {
        std::thread::sleep(Duration::from_millis(POST_CLOSE_SETTLE_MS));
    }
    Ok(GracefulCloseOutcome { closed, reason })
}

/// Safe relaunch strictly enforcing zero silent background force-kill:
/// 1. When `confirm_background_exit == false` (default), calls `app-graceful-close` WITHOUT
///    `--confirm-background-exit`. If only windowless background/tray processes remain
///    (`reason == "background_resident"`), returns `needs_background_exit_confirmation: true`
///    so the UI asks for explicit user confirmation first.
/// 2. If any visible window remains open (`reason == "visible_window_open"`), NEVER offers
///    force-kill and returns an actionable error telling the user to save/close open windows.
/// 3. Once all processes exit, waits 400ms, removes stale regular-file `DevToolsActivePort`,
///    relaunches `Antigravity.exe --remote-debugging-port=0` (injecting configured proxy env if enabled),
///    and polls for up to 15s until the debugging port is ready.
fn check_probe_state_before_relaunch(state: AntigravityProbeState) -> Result<bool, String> {
    match state {
        AntigravityProbeState::AccessDenied => Err(format_close_failure_message(
            "uipi_access_denied",
            SAFE_CLOSE_TIMEOUT_MS,
        )),
        AntigravityProbeState::Running => Ok(true),
        AntigravityProbeState::Stopped => Ok(false),
        AntigravityProbeState::Unknown => {
            Err("无法确认 Antigravity 运行状态，已中止安全重启以避免冲突".to_string())
        }
    }
}

pub fn safe_relaunch_antigravity(
    resource_dir: Option<&Path>,
    state_dir: Option<&Path>,
    confirm_background_exit: bool,
) -> Result<SafeRelaunchResult, String> {
    if RELAUNCH_IN_FLIGHT
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Err("安全重启正在进行中，请稍候".to_string());
    }
    let _flight_guard = RelaunchFlightGuard;

    let needs_close = check_probe_state_before_relaunch(probe_antigravity_running(resource_dir))?;
    if needs_close {
        let outcome = quit_antigravity_detailed(
            resource_dir,
            SAFE_CLOSE_TIMEOUT_MS,
            confirm_background_exit,
            false,
        )?;
        if !outcome.closed {
            if outcome.reason == "background_resident" && !confirm_background_exit {
                return Ok(SafeRelaunchResult {
                    ok: false,
                    debug_port_ready: false,
                    needs_background_exit_confirmation: true,
                    reason: "background_resident".to_string(),
                    message: format_close_failure_message("background_resident", SAFE_CLOSE_TIMEOUT_MS),
                });
            }
            return Err(format_close_failure_message(
                &outcome.reason,
                SAFE_CLOSE_TIMEOUT_MS,
            ));
        }
    }

    // All Antigravity processes are confirmed exited; clear stale DevToolsActivePort before relaunching
    remove_stale_devtools_active_port(&resolve_devtools_active_port_path());

    let mut last_err: Option<String> = None;
    for attempt in 0..3 {
        if attempt > 0 {
            std::thread::sleep(Duration::from_millis(450));
        }
        if let Err(e) = launch_antigravity(state_dir) {
            last_err = Some(e);
            continue;
        }
        let deadline = Instant::now() + Duration::from_secs(DEVTOOLS_READY_TIMEOUT_SECS);
        while Instant::now() < deadline {
            if has_live_devtools_port() {
                return Ok(SafeRelaunchResult {
                    ok: true,
                    debug_port_ready: true,
                    needs_background_exit_confirmation: false,
                    reason: "ready".to_string(),
                    message: "Antigravity 已带调试端口重启并就绪".to_string(),
                });
            }
            std::thread::sleep(Duration::from_millis(250));
        }
        if has_ui_antigravity_running(resource_dir) {
            return Ok(SafeRelaunchResult {
                ok: true,
                debug_port_ready: has_live_devtools_port(),
                needs_background_exit_confirmation: false,
                reason: "launched".to_string(),
                message: "Antigravity 已重新启动，等待调试连接就绪".to_string(),
            });
        }
    }

    Err(last_err.unwrap_or_else(|| "未能自动重新打开 Antigravity，请手动打开".to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn graceful_close_args_never_force_kill_by_default_and_require_explicit_confirm() {
        let default_args = build_graceful_close_args(
            r"C:\Program Files\Antigravity",
            SAFE_CLOSE_TIMEOUT_MS,
            SAFE_CLOSE_GRACE_MS,
            false,
            false,
        );
        assert_eq!(
            default_args,
            vec![
                "app-graceful-close",
                "--prefix",
                r"C:\Program Files\Antigravity",
                "--timeout-ms",
                "18000",
                "--grace-ms",
                "2500",
            ]
        );
        assert!(!default_args.iter().any(|a| a.contains("confirm-background-exit") || a.contains("terminate-background")));

        let ignored_detached_without_confirm = build_graceful_close_args(
            r"C:\Program Files\Antigravity",
            SAFE_CLOSE_TIMEOUT_MS,
            SAFE_CLOSE_GRACE_MS,
            false,
            true,
        );
        assert!(!ignored_detached_without_confirm.contains(&"--include-detached-daemons".to_string()));

        let confirmed_args = build_graceful_close_args(
            r"C:\Program Files\Antigravity",
            SAFE_CLOSE_TIMEOUT_MS,
            SAFE_CLOSE_GRACE_MS,
            true,
            false,
        );
        assert!(confirmed_args.contains(&"--confirm-background-exit".to_string()));
        assert!(!confirmed_args.contains(&"--include-detached-daemons".to_string()));
        assert!(!confirmed_args.contains(&"--terminate-background".to_string()));

        let detached_args = build_graceful_close_args(
            r"C:\Program Files\Antigravity",
            SAFE_CLOSE_TIMEOUT_MS,
            SAFE_CLOSE_GRACE_MS,
            true,
            true,
        );
        assert!(detached_args.contains(&"--confirm-background-exit".to_string()));
        assert!(detached_args.contains(&"--include-detached-daemons".to_string()));

        let visible_msg = format_close_failure_message("visible_window_open", SAFE_CLOSE_TIMEOUT_MS);
        assert!(visible_msg.contains("可见窗口") && visible_msg.contains("保存"));

        let resident_msg = format_close_failure_message("background_resident", SAFE_CLOSE_TIMEOUT_MS);
        assert!(resident_msg.contains("后台") && resident_msg.contains("确认"));

        let timeout_msg = format_close_failure_message("timeout", SAFE_CLOSE_TIMEOUT_MS);
        assert!(timeout_msg.contains("18 秒"));
    }

    #[test]
    fn remove_stale_devtools_port_removes_regular_file_only() {
        let tmp = strip_verbatim_prefix(&std::env::temp_dir())
            .join(format!("gb-dtp-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();

        let port_file = tmp.join("DevToolsActivePort");
        std::fs::write(&port_file, "9222\n/devtools/browser/abc\n").unwrap();
        assert!(port_file.is_file());

        remove_stale_devtools_active_port(&port_file);
        assert!(!port_file.exists());

        // Calling again on missing file or directory must not fail or remove directory
        remove_stale_devtools_active_port(&port_file);
        remove_stale_devtools_active_port(&tmp);
        assert!(tmp.is_dir());

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn proxy_url_and_override_validation_rejects_injection_and_non_http_schemes() {
        assert_eq!(
            normalize_and_validate_http_proxy_url("127.0.0.1:7890").as_deref(),
            Some("http://127.0.0.1:7890")
        );
        assert_eq!(
            normalize_and_validate_http_proxy_url("HTTPS://Proxy.Local:8443/").as_deref(),
            Some("https://proxy.local:8443")
        );
        assert_eq!(
            normalize_and_validate_http_proxy_url("http://[::1]:7890").as_deref(),
            Some("http://[::1]:7890")
        );
        // Reject CRLF, NUL, whitespace, non-HTTP schemes, missing/invalid port, path/query
        assert!(normalize_and_validate_http_proxy_url("http://127.0.0.1:7890\r\nEVIL=1").is_none());
        assert!(normalize_and_validate_http_proxy_url("http://127.0.0.1:7890\0").is_none());
        assert!(normalize_and_validate_http_proxy_url("http://127.0.0.1:7890 extra").is_none());
        assert!(normalize_and_validate_http_proxy_url("socks5://127.0.0.1:7891").is_none());
        assert!(normalize_and_validate_http_proxy_url("ftp://127.0.0.1:21").is_none());
        assert!(normalize_and_validate_http_proxy_url("http://127.0.0.1:0").is_none());
        assert!(normalize_and_validate_http_proxy_url("http://127.0.0.1:70000").is_none());
        assert!(normalize_and_validate_http_proxy_url("http://127.0.0.1/path").is_none());

        // Windows ProxyServer parsing & NO_PROXY sanitization
        let (h, hs, np) = parse_windows_proxy_server_value(
            "http=127.0.0.1:7890;https=127.0.0.1:7891;socks=127.0.0.1:7892",
            "*.corp.local;<local>;bad\r\nline;a,b;10.*",
        )
        .expect("valid windows proxy server string");
        assert_eq!(h, "http://127.0.0.1:7890");
        assert_eq!(hs, "http://127.0.0.1:7891");
        assert_eq!(np, "127.0.0.1,localhost,::1,*.corp.local,10.*");

        // VC-P2-31: Semicolon-delimited ProxyServer strings with surrounding spaces must parse
        let (h2, hs2, _) = parse_windows_proxy_server_value(
            "http=127.0.0.1:7890; https=127.0.0.1:7891",
            "",
        )
        .expect("proxy server with spaces after semicolon must parse");
        assert_eq!(h2, "http://127.0.0.1:7890");
        assert_eq!(hs2, "http://127.0.0.1:7891");

        // Intra-value spaces and control characters must still be rejected
        assert!(parse_windows_proxy_server_value("http=127.0.0.1:7890 extra", "").is_none());
        assert!(parse_windows_proxy_server_value("socks=127.0.0.1:7892", "").is_none());
        assert!(parse_windows_proxy_server_value("127.0.0.1:7890\nINJECT=1", "").is_none());
    }

    #[test]
    fn probe_state_fails_closed_on_access_denied_and_unknown() {
        assert_eq!(
            classify_probe_helper_error("access denied opening matching process pid 123 (Antigravity.exe)"),
            AntigravityProbeState::AccessDenied
        );
        assert_eq!(
            classify_probe_helper_error("ACCESS_DENIED: elevated process"),
            AntigravityProbeState::AccessDenied
        );
        assert_eq!(
            classify_probe_helper_error("win-helper 执行超时"),
            AntigravityProbeState::Unknown
        );

        let uipi_err = check_probe_state_before_relaunch(AntigravityProbeState::AccessDenied)
            .expect_err("AccessDenied must abort before deleting DevToolsActivePort");
        assert!(uipi_err.contains("管理员"));

        let unk_err = check_probe_state_before_relaunch(AntigravityProbeState::Unknown)
            .expect_err("Unknown must abort before deleting DevToolsActivePort");
        assert!(unk_err.contains("中止安全重启"));

        assert!(check_probe_state_before_relaunch(AntigravityProbeState::Running).unwrap());
        assert!(!check_probe_state_before_relaunch(AntigravityProbeState::Stopped).unwrap());
    }

    #[test]
    fn env_proxy_fallback_and_chromium_proxy_args_handle_split_and_credentials() {
        let plan = parse_env_proxy_from(|k| match k {
            "HTTPS_PROXY" => Some("http://127.0.0.1:7891".to_string()),
            "HTTP_PROXY" => Some("http://127.0.0.1:7890".to_string()),
            "NO_PROXY" => Some("localhost,*.internal.test,bad;semi".to_string()),
            _ => None,
        })
        .expect("should parse HTTP/HTTPS env fallback");
        assert_eq!(plan.http_url, "http://127.0.0.1:7890");
        assert_eq!(plan.https_url, "http://127.0.0.1:7891");
        assert_eq!(plan.no_proxy, "127.0.0.1,localhost,::1,*.internal.test");

        let split_args = build_chromium_proxy_args(&plan);
        assert_eq!(
            split_args,
            vec![
                "--proxy-server=http=http://127.0.0.1:7890;https=http://127.0.0.1:7891",
                "--proxy-bypass-list=127.0.0.1;localhost;[::1];*.internal.test;<local>",
            ]
        );

        let same_plan = LaunchProxyPlan {
            http_url: "http://127.0.0.1:10808".to_string(),
            https_url: "http://127.0.0.1:10808".to_string(),
            no_proxy: "127.0.0.1,localhost,::1".to_string(),
        };
        assert_eq!(
            build_chromium_proxy_args(&same_plan),
            vec![
                "--proxy-server=http://127.0.0.1:10808",
                "--proxy-bypass-list=127.0.0.1;localhost;[::1];<local>",
            ]
        );

        // Authenticated proxy URL must NEVER be passed on CLI (prevents credential exposure)
        let auth_plan = LaunchProxyPlan {
            http_url: "http://user:secret@127.0.0.1:7890".to_string(),
            https_url: "http://user:secret@127.0.0.1:7890".to_string(),
            no_proxy: "127.0.0.1,localhost,::1".to_string(),
        };
        assert!(build_chromium_proxy_args(&auth_plan).is_empty());

        // SOCKS-only env var must be rejected
        assert!(parse_env_proxy_from(|k| match k {
            "ALL_PROXY" => Some("socks5://127.0.0.1:10808".to_string()),
            _ => None,
        })
        .is_none());
    }

    #[test]
    fn classify_running_proxy_processes_covers_all_runtime_states() {
        // 1. Not running
        assert_eq!(
            classify_running_proxy_processes("http://127.0.0.1:7890", "http://127.0.0.1:7890", &[]),
            RunningProxyInspection {
                running_state: "not_running".to_string(),
                actual_url: None,
            }
        );

        // 2. Matched (both main & language_server match, including redacted auth URLs)
        let matched = classify_running_proxy_processes(
            "http://user:pass@127.0.0.1:7890",
            "http://user:pass@127.0.0.1:7890",
            &[
                InspectedProxyProcess {
                    kind: "main".to_string(),
                    env_readable: true,
                    https_proxy: Some("http://127.0.0.1:7890/".to_string()),
                    http_proxy: Some("http://127.0.0.1:7890".to_string()),
                    all_proxy: None,
                    cli_proxy_server: Some("http://127.0.0.1:7890".to_string()),
                    cli_proxy_server_rejected: false,
                },
                InspectedProxyProcess {
                    kind: "language_server".to_string(),
                    env_readable: true,
                    https_proxy: Some("http://127.0.0.1:7890".to_string()),
                    http_proxy: None,
                    all_proxy: None,
                    cli_proxy_server: None,
                    cli_proxy_server_rejected: false,
                },
            ],
        );
        assert_eq!(matched.running_state, "matched");
        assert_eq!(matched.actual_url.as_deref(), Some("http://127.0.0.1:7890"));

        // 3. Missing (Antigravity running without proxy env)
        let missing = classify_running_proxy_processes(
            "http://127.0.0.1:10808",
            "http://127.0.0.1:10808",
            &[InspectedProxyProcess {
                kind: "main".to_string(),
                env_readable: true,
                https_proxy: None,
                http_proxy: None,
                all_proxy: None,
                cli_proxy_server: None,
                cli_proxy_server_rejected: false,
            }],
        );
        assert_eq!(missing.running_state, "missing");

        // 4. Mismatch (both main and LS have stale proxy)
        let mismatch = classify_running_proxy_processes(
            "http://127.0.0.1:7890",
            "http://127.0.0.1:7890",
            &[
                InspectedProxyProcess {
                    kind: "main".to_string(),
                    env_readable: true,
                    https_proxy: Some("http://127.0.0.1:10809".to_string()),
                    http_proxy: None,
                    all_proxy: None,
                    cli_proxy_server: None,
                    cli_proxy_server_rejected: false,
                },
                InspectedProxyProcess {
                    kind: "language_server".to_string(),
                    env_readable: true,
                    https_proxy: Some("http://127.0.0.1:10809".to_string()),
                    http_proxy: None,
                    all_proxy: None,
                    cli_proxy_server: None,
                    cli_proxy_server_rejected: false,
                },
            ],
        );
        assert_eq!(mismatch.running_state, "mismatch");
        assert_eq!(mismatch.actual_url.as_deref(), Some("http://127.0.0.1:10809"));

        // 5. Overridden (main matches expected, but LS has another proxy from external env)
        let overridden = classify_running_proxy_processes(
            "http://127.0.0.1:7890",
            "http://127.0.0.1:7890",
            &[
                InspectedProxyProcess {
                    kind: "main".to_string(),
                    env_readable: true,
                    https_proxy: Some("http://127.0.0.1:7890".to_string()),
                    http_proxy: None,
                    all_proxy: None,
                    cli_proxy_server: None,
                    cli_proxy_server_rejected: false,
                },
                InspectedProxyProcess {
                    kind: "language_server".to_string(),
                    env_readable: true,
                    https_proxy: Some("http://127.0.0.1:9999".to_string()),
                    http_proxy: None,
                    all_proxy: None,
                    cli_proxy_server: None,
                    cli_proxy_server_rejected: false,
                },
            ],
        );
        assert_eq!(overridden.running_state, "overridden");
        assert_eq!(overridden.actual_url.as_deref(), Some("http://127.0.0.1:9999"));

        // 6. Unknown (process env unreadable, never report fake matched or false missing)
        let unknown = classify_running_proxy_processes(
            "http://127.0.0.1:7890",
            "http://127.0.0.1:7890",
            &[InspectedProxyProcess {
                kind: "main".to_string(),
                env_readable: false,
                https_proxy: None,
                http_proxy: None,
                all_proxy: None,
                cli_proxy_server: None,
                cli_proxy_server_rejected: false,
            }],
        );
        assert_eq!(unknown.running_state, "unknown");

        // 7. 9-02 & 1-02: Split HTTP/HTTPS endpoints must match separately (swapped or partial mismatch rejected)
        let split_mismatch = classify_running_proxy_processes(
            "http://127.0.0.1:7890",
            "http://127.0.0.1:7891",
            &[InspectedProxyProcess {
                kind: "main".to_string(),
                env_readable: true,
                https_proxy: Some("http://127.0.0.1:7890".to_string()),
                http_proxy: Some("http://127.0.0.1:7890".to_string()),
                all_proxy: None,
                cli_proxy_server: None,
                cli_proxy_server_rejected: false,
            }],
        );
        assert_eq!(split_mismatch.running_state, "mismatch");

        // 8. 9-02: Unreadable language_server must return unknown even when main matches
        let ls_unreadable = classify_running_proxy_processes(
            "http://127.0.0.1:7890",
            "http://127.0.0.1:7890",
            &[
                InspectedProxyProcess {
                    kind: "main".to_string(),
                    env_readable: true,
                    https_proxy: Some("http://127.0.0.1:7890".to_string()),
                    http_proxy: Some("http://127.0.0.1:7890".to_string()),
                    all_proxy: None,
                    cli_proxy_server: None,
                    cli_proxy_server_rejected: false,
                },
                InspectedProxyProcess {
                    kind: "language_server".to_string(),
                    env_readable: false,
                    https_proxy: None,
                    http_proxy: None,
                    all_proxy: None,
                    cli_proxy_server: None,
                    cli_proxy_server_rejected: false,
                },
            ],
        );
        assert_eq!(ls_unreadable.running_state, "unknown");

        // 9. 9-02: Main mismatch must not be masked by matching language_server
        let main_mismatch_ls_match = classify_running_proxy_processes(
            "http://127.0.0.1:7890",
            "http://127.0.0.1:7890",
            &[
                InspectedProxyProcess {
                    kind: "main".to_string(),
                    env_readable: true,
                    https_proxy: Some("http://127.0.0.1:9999".to_string()),
                    http_proxy: None,
                    all_proxy: None,
                    cli_proxy_server: None,
                    cli_proxy_server_rejected: false,
                },
                InspectedProxyProcess {
                    kind: "language_server".to_string(),
                    env_readable: true,
                    https_proxy: Some("http://127.0.0.1:7890".to_string()),
                    http_proxy: None,
                    all_proxy: None,
                    cli_proxy_server: None,
                    cli_proxy_server_rejected: false,
                },
            ],
        );
        assert_eq!(main_mismatch_ls_match.running_state, "mismatch");
        assert_eq!(main_mismatch_ls_match.actual_url.as_deref(), Some("http://127.0.0.1:9999"));

        // 10. 9-02: Chromium --proxy-server mismatch detected even when env matches
        let cli_mismatch = classify_running_proxy_processes(
            "http://127.0.0.1:7890",
            "http://127.0.0.1:7890",
            &[InspectedProxyProcess {
                kind: "main".to_string(),
                env_readable: true,
                https_proxy: Some("http://127.0.0.1:7890".to_string()),
                http_proxy: Some("http://127.0.0.1:7890".to_string()),
                all_proxy: None,
                cli_proxy_server: Some("http://127.0.0.1:8888".to_string()),
                cli_proxy_server_rejected: false,
            }],
        );
        assert_eq!(cli_mismatch.running_state, "mismatch");
        assert_eq!(cli_mismatch.actual_url.as_deref(), Some("http://127.0.0.1:8888"));

        // 11. P1-8: helper rejected an ambiguous CLI rule -> unknown even when env matches,
        //     while a genuinely absent CLI rule with matching env still resolves to matched.
        let rejected_proc = |env_readable: bool, rejected: bool| InspectedProxyProcess {
            kind: "main".to_string(),
            env_readable,
            https_proxy: Some("http://127.0.0.1:7890".to_string()),
            http_proxy: Some("http://127.0.0.1:7890".to_string()),
            all_proxy: None,
            cli_proxy_server: None,
            cli_proxy_server_rejected: rejected,
        };
        for env_readable in [true, false] {
            let r = classify_running_proxy_processes(
                "http://127.0.0.1:7890",
                "http://127.0.0.1:7890",
                &[rejected_proc(env_readable, true)],
            );
            assert_eq!(r.running_state, "unknown", "env_readable={env_readable}");
            assert_eq!(r.actual_url, None);
        }
        let absent = classify_running_proxy_processes(
            "http://127.0.0.1:7890",
            "http://127.0.0.1:7890",
            &[rejected_proc(true, false)],
        );
        assert_eq!(absent.running_state, "matched");
    }

    #[test]
    fn redact_proxy_url_for_compare_ignores_nested_scheme_in_bare_authority_query() {
        for raw in [
            "synthuser:SYNTH_SECRET@127.0.0.1:7890/?next=http://example.invalid/",
            "synthuser:SYNTH_SECRET@127.0.0.1:7890?next=https://example.invalid",
        ] {
            let out = redact_proxy_url_for_compare(raw);
            assert_eq!(out, "127.0.0.1:7890", "{raw}");
        }
        assert_eq!(
            redact_proxy_url_for_compare("http://u:SYNTH_SECRET@127.0.0.1:7890/?n=http://x"),
            "http://127.0.0.1:7890"
        );
    }
}
