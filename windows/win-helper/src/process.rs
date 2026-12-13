#[cfg(not(target_pointer_width = "64"))]
compile_error!("gravitybox-win-helper requires a 64-bit Windows target");

use std::collections::{HashMap, HashSet, VecDeque};
use std::ffi::c_void;
use std::mem::{MaybeUninit, size_of};
use std::thread;
use std::time::{Duration, Instant};

use serde::Serialize;
use windows_sys::Wdk::System::Threading::{NtQueryInformationProcess, ProcessBasicInformation};
use windows_sys::Win32::Foundation::{
    BOOL, ERROR_ACCESS_DENIED, ERROR_INSUFFICIENT_BUFFER, ERROR_NO_MORE_FILES, GetLastError, HANDLE,
    HWND, LPARAM,
};
use windows_sys::Win32::System::Diagnostics::Debug::ReadProcessMemory;
use windows_sys::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW, TH32CS_SNAPPROCESS,
};
use windows_sys::Win32::System::Memory::{
    MEM_COMMIT, MEMORY_BASIC_INFORMATION, PAGE_GUARD, PAGE_NOACCESS, VirtualQueryEx,
};
use windows_sys::Win32::System::Threading::{
    OpenProcess, PEB, PROCESS_BASIC_INFORMATION, PROCESS_QUERY_LIMITED_INFORMATION,
    PROCESS_TERMINATE, PROCESS_VM_READ, QueryFullProcessImageNameW, TerminateProcess,
};
use windows_sys::Win32::System::WindowsProgramming::SYSTEM_PROCESS_INFORMATION;
use windows_sys::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GW_OWNER, GetWindow, GetWindowThreadProcessId, IsWindowVisible, PostMessageW,
    WM_CLOSE,
};

const SYSTEM_PROCESS_INFORMATION_CLASS: i32 = 5;
const STATUS_INFO_LENGTH_MISMATCH_NT: i32 = 0xC000_0004u32 as i32;

#[link(name = "ntdll")]
extern "system" {
    fn NtQuerySystemInformation(
        system_information_class: i32,
        system_information: *mut c_void,
        system_information_length: u32,
        return_length: *mut u32,
    ) -> i32;
}

use crate::error::HelperError;
use crate::util::{
    OwnedHandle, TokenUserBuffer, from_wide_null, has_absolute_local_drive_prefix,
    has_parent_dir_segment, is_verbatim_unc_path, normalize_win_path, path_file_name_lower,
    path_matches_prefix, process_has_same_user_sid, query_process_creation_time, zeroize_bytes,
    zeroize_u16,
};

/// Upper bound when reading remote process CommandLine (64 KiB).
const MAX_CMDLINE_BYTES: usize = 64 * 1024;

/// Upper bound when reading remote process Environment block (256 KiB).
const MAX_ENV_BYTES: usize = 256 * 1024;

/// Chunk size when streaming remote Environment memory.
const ENV_CHUNK_BYTES: usize = 8192;

/// Offset of `EnvironmentSize` inside 64-bit `RTL_USER_PROCESS_PARAMETERS` (Vista SP1+ / Win10 / Win11).
const RTL_PARAMS_ENV_SIZE_OFFSET: u64 = 0x3F0;

const SERVER_CSRF_ENV_KEY: &str = "ANTIGRAVITY_SERVER_CSRF_TOKEN";
const SIDECAR_CSRF_ENV_KEY: &str = "ANTIGRAVITY_CSRF_TOKEN";
const LS_ADDRESS_ENV_KEY: &str = "ANTIGRAVITY_LS_ADDRESS";
const HTTP_PROXY_ENV_KEY: &str = "HTTP_PROXY";
const HTTPS_PROXY_ENV_KEY: &str = "HTTPS_PROXY";
const ALL_PROXY_ENV_KEY: &str = "ALL_PROXY";
const NO_PROXY_ENV_KEY: &str = "NO_PROXY";
const NODE_USE_ENV_PROXY_KEY: &str = "NODE_USE_ENV_PROXY";

#[derive(Debug, Clone)]
pub struct ProcessSnapshotEntry {
    pub pid: u32,
    pub parent_pid: u32,
    pub exe_name: String,
}

#[derive(Clone, Default, PartialEq, Eq)]
pub struct EnvCsrfScan {
    pub csrf_token: Option<String>,
    pub ls_port: Option<u16>,
}

impl std::fmt::Debug for EnvCsrfScan {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("EnvCsrfScan")
            .field("csrf_token", &self.csrf_token.as_ref().map(|_| "[REDACTED]"))
            .field("ls_port", &self.ls_port)
            .finish()
    }
}

impl Drop for EnvCsrfScan {
    fn drop(&mut self) {
        if let Some(tok) = self.csrf_token.take() {
            let mut tok_bytes = tok.into_bytes();
            crate::util::zeroize_bytes(&mut tok_bytes);
        }
    }
}

#[repr(C)]
#[derive(Clone, Copy)]
struct UnicodeString64 {
    length: u16,
    maximum_length: u16,
    _pad: u32,
    buffer: u64,
}

/// Prefix of 64-bit `RTL_USER_PROCESS_PARAMETERS` through `Environment` (offset 0x80).
#[repr(C)]
#[derive(Clone, Copy)]
struct RtlUserProcessParametersHead {
    maximum_length: u32,               // 0x00
    length: u32,                       // 0x04
    flags: u32,                        // 0x08
    debug_flags: u32,                  // 0x0C
    console_handle: u64,               // 0x10
    console_flags: u32,                // 0x18
    _pad0: u32,                        // 0x1C
    standard_input: u64,               // 0x20
    standard_output: u64,              // 0x28
    standard_error: u64,               // 0x30
    current_dir_path: UnicodeString64, // 0x38
    current_dir_handle: u64,           // 0x48
    dll_path: UnicodeString64,         // 0x50
    image_path_name: UnicodeString64,  // 0x60
    command_line: UnicodeString64,     // 0x70
    environment: u64,                  // 0x80
}

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct AppProcessInfo {
    pub pid: u32,
    pub ppid: u32,
    pub exe_path: String,
    pub cmd_line: String,
    pub role: String,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct AppProcessesResponse {
    pub ok: bool,
    pub processes: Vec<AppProcessInfo>,
}

/// Redacted proxy environment variables extracted from a process's PEB environment block.
/// Any `user:pass@` authority credentials are stripped immediately before storing here.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct EnvProxyScan {
    pub https_proxy: Option<String>,
    pub http_proxy: Option<String>,
    pub all_proxy: Option<String>,
    pub no_proxy: Option<String>,
    pub node_use_env_proxy: Option<String>,
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProxyProcessInfo {
    pub pid: u32,
    pub ppid: u32,
    pub kind: String,
    pub exe_path: String,
    pub env_readable: bool,
    pub https_proxy: Option<String>,
    pub http_proxy: Option<String>,
    pub all_proxy: Option<String>,
    pub no_proxy: Option<String>,
    pub node_use_env_proxy: Option<String>,
    pub cli_proxy_server: Option<String>,
    /// `true` when a `--proxy-server` flag was present but its value was rejected (ambiguous
    /// rule list, control chars, oversize, ...). Distinguishes "no CLI rule" from "CLI rule
    /// exists but cannot be trusted" so the consumer can fail closed to `unknown`.
    pub cli_proxy_server_rejected: bool,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ProxyInspectResponse {
    pub ok: bool,
    pub processes: Vec<ProxyProcessInfo>,
}

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ProcessTreeEntry {
    pub pid: u32,
    pub ppid: u32,
    pub exe_name: String,
    pub exe_path: String,
    pub cmd_line: String,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ProcessTreeResponse {
    pub ok: bool,
    pub processes: Vec<ProcessTreeEntry>,
}

#[derive(Debug, Clone, Copy)]
pub struct GracefulCloseOptions {
    pub timeout_ms: u64,
    pub confirm_background_exit: bool,
    pub grace_ms: u64,
    pub include_detached_daemons: bool,
}

impl Default for GracefulCloseOptions {
    fn default() -> Self {
        Self {
            timeout_ms: 8000,
            confirm_background_exit: false,
            grace_ms: 2500,
            include_detached_daemons: false,
        }
    }
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct GracefulCloseResponse {
    pub ok: bool,
    pub closed: bool,
    pub remaining_pids: Vec<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// Enumerate all running processes as `ProcessSnapshotEntry`.
pub fn snapshot_processes() -> Result<Vec<ProcessSnapshotEntry>, HelperError> {
    let snap = OwnedHandle::new(unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) })
        .ok_or_else(|| HelperError::win32("CreateToolhelp32Snapshot", unsafe { GetLastError() }))?;

    let mut entry: PROCESSENTRY32W = unsafe { std::mem::zeroed() };
    entry.dwSize = size_of::<PROCESSENTRY32W>() as u32;

    let mut result = Vec::new();
    let mut ok = unsafe { Process32FirstW(snap.as_raw(), &mut entry) };
    if ok == 0 {
        let err = unsafe { GetLastError() };
        if err != ERROR_NO_MORE_FILES {
            return Err(HelperError::win32("Process32FirstW", err));
        }
        return Ok(result);
    }
    while ok != 0 {
        result.push(ProcessSnapshotEntry {
            pid: entry.th32ProcessID,
            parent_pid: entry.th32ParentProcessID,
            exe_name: from_wide_null(&entry.szExeFile),
        });
        ok = unsafe { Process32NextW(snap.as_raw(), &mut entry) };
    }
    Ok(result)
}

/// Query full Win32 executable image path from an open process handle.
pub fn query_process_exe_path(handle: HANDLE) -> Option<String> {
    let mut cap: usize = 1024;
    loop {
        let mut buf = vec![0u16; cap];
        let mut len = buf.len() as u32;
        let ok = unsafe { QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut len) };
        if ok != 0 {
            return Some(String::from_utf16_lossy(&buf[..len as usize]));
        }
        let err = unsafe { GetLastError() };
        if err == ERROR_INSUFFICIENT_BUFFER && cap < 32_768 {
            cap = (cap * 2).min(32_768);
            continue;
        }
        return None;
    }
}

/// Query full executable path by PID (best-effort; returns `None` if process exited or access denied).
pub fn query_pid_exe_path(pid: u32) -> Option<String> {
    if pid == 0 {
        return None;
    }
    let handle = OwnedHandle::new(unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) })?;
    query_process_exe_path(handle.as_raw())
}

/// Open process with `PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ`, falling back to query-only,
/// and returning `Err(last_error)` on failure.
pub fn open_process_for_inspect_checked(pid: u32) -> Result<(OwnedHandle, bool), u32> {
    if pid == 0 {
        return Err(0);
    }
    if let Some(h) = OwnedHandle::new(unsafe {
        OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ, 0, pid)
    }) {
        return Ok((h, true));
    }
    if let Some(h) = OwnedHandle::new(unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) }) {
        return Ok((h, false));
    }
    Err(unsafe { GetLastError() })
}

/// Open process with `PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ`, falling back to query-only.
pub fn open_process_for_inspect(pid: u32) -> Option<(OwnedHandle, bool)> {
    open_process_for_inspect_checked(pid).ok()
}

fn read_remote_bytes(handle: HANDLE, addr: u64, dst: &mut [u8]) -> Option<usize> {
    if addr == 0 || dst.is_empty() {
        return None;
    }
    let mut read_len: usize = 0;
    let ok = unsafe {
        ReadProcessMemory(
            handle,
            addr as *const c_void,
            dst.as_mut_ptr() as *mut c_void,
            dst.len(),
            &mut read_len,
        )
    };
    if ok == 0 || read_len == 0 {
        None
    } else {
        Some(read_len.min(dst.len()))
    }
}

unsafe fn read_remote_struct<T: Copy>(handle: HANDLE, addr: u64) -> Option<T> {
    if addr == 0 {
        return None;
    }
    let mut uninit = MaybeUninit::<T>::uninit();
    let mut read_len: usize = 0;
    let ok = unsafe {
        ReadProcessMemory(
            handle,
            addr as *const c_void,
            uninit.as_mut_ptr() as *mut c_void,
            size_of::<T>(),
            &mut read_len,
        )
    };
    if ok != 0 && read_len == size_of::<T>() {
        Some(unsafe { uninit.assume_init() })
    } else {
        None
    }
}

/// RAII container that zeroizes sensitive string bytes on drop (including early returns/panics).
pub struct ZeroizingString(String);

impl ZeroizingString {
    pub fn new(value: String) -> Self {
        Self(value)
    }

    pub fn as_str(&self) -> &str {
        self.0.as_str()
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

/// Redact sensitive secrets (`--csrf_token`, `--csrf-token`, `--proxy-server` credentials,
/// embedded URL `user:pass@` authorities, and common token/secret flags) from a process command
/// line before returning it in JSON responses.
/// Uses byte-level ASCII prefix matching so arbitrary UTF-8 / non-ASCII paths can never panic.
pub fn redact_sensitive_cmd_line(cmd: &str) -> String {
    if cmd.is_empty() {
        return String::new();
    }
    const SECRET_FLAGS: &[&str] = &[
        "--csrf_token",
        "--csrf-token",
        "--auth-token",
        "--auth_token",
        "--access-token",
        "--access_token",
        "--refresh-token",
        "--refresh_token",
        "--api-key",
        "--api_key",
        "--token",
        "--password",
        "--secret",
        "--bearer",
    ];
    let mut out = String::with_capacity(cmd.len());
    let bytes = cmd.as_bytes();
    let mut i = 0usize;

    while i < bytes.len() {
        let at_boundary = i == 0
            || bytes[i - 1].is_ascii_whitespace()
            || bytes[i - 1] == b'"'
            || bytes[i - 1] == b'\'';

        if at_boundary && bytes[i] == b'-' {
            let rest_bytes = &bytes[i..];

            // 1. `--proxy-server` -> preserve redacted endpoint, redact credentials or unsafe values
            let proxy_flag = b"--proxy-server";
            if rest_bytes
                .get(..proxy_flag.len())
                .is_some_and(|head| head.eq_ignore_ascii_case(proxy_flag))
            {
                let rest = &cmd[i..];
                let after = &rest[proxy_flag.len()..];
                let is_equals = after.starts_with('=');
                if let Some((sep_len, val_slice, raw_val, consumed_val_len)) =
                    parse_flag_value_span(after)
                {
                    let is_quoted = val_slice.starts_with('"') || val_slice.starts_with('\'');
                    // Do not swallow a subsequent `--flag` when `--proxy-server` was passed without a value.
                    if is_equals || is_quoted || !raw_val.starts_with("--") {
                        out.push_str(&rest[..proxy_flag.len() + sep_len]);
                        let clean = redact_proxy_entry_or_rules(raw_val)
                            .unwrap_or_else(|| "[REDACTED]".to_string());
                        if val_slice.starts_with('"') {
                            out.push('"');
                            out.push_str(&clean);
                            out.push('"');
                        } else if val_slice.starts_with('\'') {
                            out.push('\'');
                            out.push_str(&clean);
                            out.push('\'');
                        } else {
                            out.push_str(&clean);
                        }
                        i += proxy_flag.len() + sep_len + consumed_val_len;
                        continue;
                    }
                }
            }

            // 2. Secret flags (`--csrf_token`, `--token`, etc.) -> replace value with `[REDACTED]`
            let mut matched_secret: Option<&str> = None;
            for &flag in SECRET_FLAGS {
                let flag_bytes = flag.as_bytes();
                if rest_bytes
                    .get(..flag_bytes.len())
                    .is_some_and(|head| head.eq_ignore_ascii_case(flag_bytes))
                {
                    matched_secret = Some(flag);
                    break;
                }
            }
            if let Some(flag) = matched_secret {
                let rest = &cmd[i..];
                let after = &rest[flag.len()..];
                let is_equals = after.starts_with('=');
                if let Some((sep_len, val_slice, raw_val, consumed_val_len)) =
                    parse_flag_value_span(after)
                {
                    let is_quoted = val_slice.starts_with('"') || val_slice.starts_with('\'');
                    if !raw_val.is_empty() && (is_equals || is_quoted || !raw_val.starts_with("--"))
                    {
                        out.push_str(&rest[..flag.len() + sep_len]);
                        if val_slice.starts_with('"') {
                            out.push_str("\"[REDACTED]\"");
                        } else if val_slice.starts_with('\'') {
                            out.push_str("'[REDACTED]'");
                        } else {
                            out.push_str("[REDACTED]");
                        }
                        i += flag.len() + sep_len + consumed_val_len;
                        continue;
                    }
                }
            }
        }

        // 3. Inline URL credentials (`scheme://user:pass@host`) anywhere in command line
        if let Some((prefix_len, skip_len)) = match_inline_url_credentials(&cmd[i..]) {
            out.push_str(&cmd[i..i + prefix_len]);
            out.push_str("[REDACTED]@");
            i += prefix_len + skip_len;
            continue;
        }

        let Some(ch) = cmd[i..].chars().next() else {
            break;
        };
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

/// Find the byte offset of the closing unescaped quote inside `after_q` (Windows `\"` rule:
/// a quote preceded by an odd number of backslashes is escaped).
fn find_closing_quote(after_q: &str, quote_byte: u8) -> Option<usize> {
    let bytes = after_q.as_bytes();
    let mut idx = 0usize;
    while idx < bytes.len() {
        if bytes[idx] == quote_byte {
            let mut backslashes = 0usize;
            let mut back = idx;
            while back > 0 && bytes[back - 1] == b'\\' {
                backslashes += 1;
                back -= 1;
            }
            if backslashes % 2 == 0 {
                return Some(idx);
            }
        }
        idx += 1;
    }
    None
}

/// Given the slice immediately after a `--flag` name, return `(sep_len, val_slice, raw_val, consumed_val_len)`
/// if the flag is followed by `=` or ASCII whitespace and a value token.
fn parse_flag_value_span(after: &str) -> Option<(usize, &str, &str, usize)> {
    let sep_len = if after.starts_with('=') {
        1
    } else if after.starts_with(char::is_whitespace) {
        after.len() - after.trim_start().len()
    } else {
        return None;
    };
    let val_slice = &after[sep_len..];
    if val_slice.is_empty() {
        return None;
    }
    if let Some(after_q) = val_slice.strip_prefix('"') {
        if let Some(end) = find_closing_quote(after_q, b'"') {
            Some((sep_len, val_slice, &after_q[..end], end + 2))
        } else {
            Some((sep_len, val_slice, after_q, val_slice.len()))
        }
    } else if let Some(after_q) = val_slice.strip_prefix('\'') {
        if let Some(end) = find_closing_quote(after_q, b'\'') {
            Some((sep_len, val_slice, &after_q[..end], end + 2))
        } else {
            Some((sep_len, val_slice, after_q, val_slice.len()))
        }
    } else {
        let end = val_slice
            .find(|c: char| c.is_whitespace() || c == '"' || c == '\'')
            .unwrap_or(val_slice.len());
        Some((sep_len, val_slice, &val_slice[..end], end))
    }
}

/// Match `scheme://userinfo@` at the start of `s`, returning `(len("scheme://"), len("userinfo@"))`.
fn match_inline_url_credentials(s: &str) -> Option<(usize, usize)> {
    const SCHEMES: &[&[u8]] = &[
        b"https://",
        b"http://",
        b"socks5h://",
        b"socks5://",
        b"socks4a://",
        b"socks4://",
        b"socks://",
        b"wss://",
        b"ws://",
    ];
    let sb = s.as_bytes();
    let prefix_len = SCHEMES
        .iter()
        .find(|&&p| sb.len() > p.len() && sb[..p.len()].eq_ignore_ascii_case(p))?
        .len();
    let rest = &s[prefix_len..];
    let authority_end = rest
        .find(|c: char| c.is_whitespace() || matches!(c, '/' | '?' | '#' | '"' | '\''))
        .unwrap_or(rest.len());
    let authority = &rest[..authority_end];
    let at_pos = authority.rfind('@')?;
    Some((prefix_len, at_pos + 1))
}

/// Extract `--csrf_token` from a command line string (`--csrf_token=VAL`, `--csrf_token VAL`, quoted or unquoted).
pub fn extract_csrf_token_from_cmdline(cmd: &str) -> Option<String> {
    let bytes = cmd.as_bytes();
    let needle = b"--csrf_token";
    let mut search_from = 0usize;

    while search_from < bytes.len() {
        let rel = cmd[search_from..].find("--csrf_token")?;
        let idx = search_from + rel;
        search_from = idx + needle.len();

        // Must start at beginning or after whitespace/quote
        if idx > 0 {
            let prev = bytes[idx - 1];
            if !prev.is_ascii_whitespace() && prev != b'"' && prev != b'\'' {
                continue;
            }
        }

        let rest = &cmd[idx + needle.len()..];
        let val_start = if let Some(after_eq) = rest.strip_prefix('=') {
            after_eq
        } else if rest.starts_with(char::is_whitespace) {
            rest.trim_start()
        } else {
            // e.g. `--csrf_token_other` -> not a match
            continue;
        };

        if val_start.is_empty() {
            continue;
        }

        let token = if let Some(after_q) = val_start.strip_prefix('"') {
            let end = after_q.find('"').unwrap_or(after_q.len());
            &after_q[..end]
        } else if let Some(after_q) = val_start.strip_prefix('\'') {
            let end = after_q.find('\'').unwrap_or(after_q.len());
            &after_q[..end]
        } else {
            let end = val_start
                .find(|c: char| c.is_whitespace() || c == '"' || c == '\'')
                .unwrap_or(val_start.len());
            &val_start[..end]
        };

        if !token.is_empty() && !token.starts_with("--") {
            return Some(token.to_string());
        }
    }
    None
}

fn utf16_key_eq_ascii_ignore_case(slice: &[u16], expected: &str) -> bool {
    slice.len() == expected.len()
        && slice
            .iter()
            .zip(expected.as_bytes().iter())
            .all(|(&w, &b)| w <= 0x7F && (w as u8).eq_ignore_ascii_case(&b))
}

fn parse_port_from_ls_address(raw: &str) -> Option<u16> {
    let trimmed = raw.trim().trim_end_matches('/');
    let (_, port_part) = trimmed.rsplit_once(':')?;
    let port: u16 = port_part.parse().ok()?;
    if port > 0 { Some(port) } else { None }
}

/// Scan a UTF-16LE Windows environment block (`KEY=VAL\0KEY2=VAL2\0\0`) for:
/// - `ANTIGRAVITY_SERVER_CSRF_TOKEN` (highest priority)
/// - `ANTIGRAVITY_CSRF_TOKEN` (Antigravity 2.34+ sidecar/child process env var)
/// - `ANTIGRAVITY_LS_ADDRESS` (optional `host:port` binding check)
pub fn scan_env_utf16_for_csrf(words: &[u16]) -> EnvCsrfScan {
    let mut server_csrf: Option<String> = None;
    let mut sidecar_csrf: Option<String> = None;
    let mut ls_port: Option<u16> = None;

    let mut pos = 0usize;
    while pos < words.len() {
        if words[pos] == 0 {
            // Double-NUL end of environment block
            break;
        }
        let end = words[pos..]
            .iter()
            .position(|&w| w == 0)
            .map(|off| pos + off)
            .unwrap_or(words.len());

        let entry = &words[pos..end];
        if let Some(eq_idx) = entry.iter().position(|&w| w == b'=' as u16) {
            let key = &entry[..eq_idx];
            let val_slice = &entry[eq_idx + 1..];
            if !val_slice.is_empty() {
                if utf16_key_eq_ascii_ignore_case(key, SERVER_CSRF_ENV_KEY) {
                    let val = String::from_utf16_lossy(val_slice).trim().to_string();
                    if !val.is_empty() {
                        server_csrf = Some(val);
                    }
                } else if utf16_key_eq_ascii_ignore_case(key, SIDECAR_CSRF_ENV_KEY) {
                    let val = String::from_utf16_lossy(val_slice).trim().to_string();
                    if !val.is_empty() {
                        sidecar_csrf = Some(val);
                    }
                } else if utf16_key_eq_ascii_ignore_case(key, LS_ADDRESS_ENV_KEY) {
                    let val = String::from_utf16_lossy(val_slice);
                    ls_port = parse_port_from_ls_address(&val);
                }
            }
        }

        if end >= words.len() {
            break;
        }
        pos = end + 1;
    }

    EnvCsrfScan {
        csrf_token: server_csrf.or(sidecar_csrf),
        ls_port,
    }
}

/// Split `scheme://rest` only when the text before the FIRST `://` is a syntactically valid
/// RFC 3986 scheme (`ALPHA *( ALPHA / DIGIT / "+" / "-" / "." )`). A `://` that only appears
/// inside a query/path of a scheme-less authority (e.g. `user:tok@h:1/?next=http://x`) must NOT
/// be treated as the outer scheme separator, otherwise the userinfo would leak into the prefix.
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

/// Strip `user:pass@` authority credentials from a proxy URL before storing or serializing.
pub fn redact_proxy_url_credentials(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 2048
        || trimmed.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return None;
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
    if host_port.is_empty() {
        return None;
    }
    Some(format!("{scheme_prefix}{host_port}"))
}

fn is_chromium_proxy_rule_scheme(proto: &str) -> bool {
    matches!(
        proto.trim().to_ascii_lowercase().as_str(),
        "http" | "https" | "socks" | "socks4" | "socks5" | "ftp"
    )
}

fn redact_proxy_entry_or_rules(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 2048
        || trimmed.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return None;
    }
    let non_empty_segments: Vec<&str> = trimmed
        .split(';')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    // P1-8: Distinguish a Chromium per-protocol rule list (`http=...;https=...`) from a single URL
    // whose query string may contain `;https=...`. Only treat as a rule list when EVERY non-empty
    // segment begins with a known Chromium proxy scheme followed by `=`.
    let is_protocol_rule_list = !non_empty_segments.is_empty()
        && non_empty_segments.iter().all(|seg| {
            seg.split_once('=')
                .map(|(proto, target)| {
                    is_chromium_proxy_rule_scheme(proto) && !target.trim().is_empty()
                })
                .unwrap_or(false)
        });
    if is_protocol_rule_list {
        let mut parts = Vec::new();
        let total_segments = non_empty_segments.len();
        for (idx, seg) in non_empty_segments.iter().enumerate() {
            if let Some((proto, target)) = seg.split_once('=') {
                let p = proto.trim();
                let target_trimmed = target.trim();
                let (_, target_rest) = split_proxy_url_scheme(target_trimmed);
                // Pure trailing `/` on an endpoint (e.g. `http=http://127.0.0.1:7890/;https=...`) is benign.
                // Any non-empty path, query, or fragment followed by more semicolon segments is ambiguous
                // (e.g. `/p;https=secret` or `?a=1;https=secret`): fail closed (`None`) so downstream
                // never leaks query/path secrets and never misclassifies a truncated rule list as `Matched`.
                let has_ambiguous_suffix = target_rest
                    .trim_end_matches('/')
                    .contains(|c| matches!(c, '/' | '?' | '#'));
                if has_ambiguous_suffix && idx + 1 < total_segments {
                    return None;
                }
                let clean_target = redact_proxy_url_credentials(target_trimmed)?;
                parts.push(format!("{p}={clean_target}"));
            }
        }
        if parts.is_empty() {
            None
        } else {
            Some(parts.join(";"))
        }
    } else {
        redact_proxy_url_credentials(trimmed)
    }
}

/// Result of scanning a command line for `--proxy-server`.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct CliProxyServerScan {
    /// First successfully redacted `--proxy-server` value.
    pub value: Option<String>,
    /// At least one `--proxy-server` occurrence carried a value that was rejected (fail closed).
    pub rejected: bool,
}

/// Extract and redact `--proxy-server` value from a process command line (if present).
pub fn extract_cli_proxy_server(cmd_line: &str) -> Option<String> {
    scan_cli_proxy_server(cmd_line).value
}

/// Scan a process command line for `--proxy-server`, reporting both the redacted value and
/// whether any present value had to be rejected as ambiguous/unsafe.
pub fn scan_cli_proxy_server(cmd_line: &str) -> CliProxyServerScan {
    let mut result = CliProxyServerScan::default();
    if cmd_line.is_empty() {
        return result;
    }
    let lower = cmd_line.to_ascii_lowercase();
    let flag = "--proxy-server";
    let mut search_from = 0usize;
    while let Some(rel) = lower[search_from..].find(flag) {
        let pos = search_from + rel;
        search_from = pos + flag.len();
        if pos > 0 {
            let prev = cmd_line.as_bytes()[pos - 1];
            if !prev.is_ascii_whitespace() && prev != b'"' && prev != b'\'' {
                continue;
            }
        }
        let after = &cmd_line[pos + flag.len()..];
        let val_start = if let Some(rest) = after.strip_prefix('=') {
            rest
        } else if after.starts_with(char::is_whitespace) {
            after.trim_start()
        } else {
            continue;
        };
        if val_start.is_empty() {
            continue;
        }
        let raw_val = if let Some(after_q) = val_start.strip_prefix('"') {
            let end = after_q.find('"').unwrap_or(after_q.len());
            &after_q[..end]
        } else if let Some(after_q) = val_start.strip_prefix('\'') {
            let end = after_q.find('\'').unwrap_or(after_q.len());
            &after_q[..end]
        } else {
            let end = val_start
                .find(|c: char| c.is_whitespace() || c == '"' || c == '\'')
                .unwrap_or(val_start.len());
            &val_start[..end]
        };
        match redact_proxy_entry_or_rules(raw_val) {
            Some(redacted) => {
                if result.value.is_none() {
                    result.value = Some(redacted);
                }
            }
            None => {
                if !raw_val.trim().is_empty() {
                    result.rejected = true;
                }
            }
        }
    }
    result
}

/// Scan a UTF-16LE Windows environment block (`KEY=VAL\0KEY2=VAL2\0\0`) for proxy settings only.
/// Any credentials inside proxy URLs are redacted immediately and raw buffers are zeroized.
pub fn scan_env_utf16_for_proxy(words: &[u16]) -> EnvProxyScan {
    let mut scan = EnvProxyScan::default();
    let mut pos = 0usize;
    while pos < words.len() {
        if words[pos] == 0 {
            break;
        }
        let end = words[pos..]
            .iter()
            .position(|&w| w == 0)
            .map(|off| pos + off)
            .unwrap_or(words.len());

        let entry = &words[pos..end];
        if let Some(eq_idx) = entry.iter().position(|&w| w == b'=' as u16) {
            let key = &entry[..eq_idx];
            let val_slice = &entry[eq_idx + 1..];
            if !val_slice.is_empty() {
                if utf16_key_eq_ascii_ignore_case(key, HTTPS_PROXY_ENV_KEY) {
                    let raw = String::from_utf16_lossy(val_slice);
                    if let Some(redacted) = redact_proxy_url_credentials(&raw) {
                        scan.https_proxy = Some(redacted);
                    }
                    let mut bytes = raw.into_bytes();
                    zeroize_bytes(&mut bytes);
                } else if utf16_key_eq_ascii_ignore_case(key, HTTP_PROXY_ENV_KEY) {
                    let raw = String::from_utf16_lossy(val_slice);
                    if let Some(redacted) = redact_proxy_url_credentials(&raw) {
                        scan.http_proxy = Some(redacted);
                    }
                    let mut bytes = raw.into_bytes();
                    zeroize_bytes(&mut bytes);
                } else if utf16_key_eq_ascii_ignore_case(key, ALL_PROXY_ENV_KEY) {
                    let raw = String::from_utf16_lossy(val_slice);
                    if let Some(redacted) = redact_proxy_url_credentials(&raw) {
                        scan.all_proxy = Some(redacted);
                    }
                    let mut bytes = raw.into_bytes();
                    zeroize_bytes(&mut bytes);
                } else if utf16_key_eq_ascii_ignore_case(key, NO_PROXY_ENV_KEY) {
                    let val = String::from_utf16_lossy(val_slice).trim().to_string();
                    if !val.is_empty() && val.len() <= 4096 && !val.bytes().any(|b| b < 0x20 || b == 0x7f) {
                        scan.no_proxy = Some(val);
                    }
                } else if utf16_key_eq_ascii_ignore_case(key, NODE_USE_ENV_PROXY_KEY) {
                    let val = String::from_utf16_lossy(val_slice).trim().to_string();
                    if !val.is_empty() && val.len() <= 32 && !val.bytes().any(|b| b < 0x20 || b == 0x7f) {
                        scan.node_use_env_proxy = Some(val);
                    }
                }
            }
        }

        if end >= words.len() {
            break;
        }
        pos = end + 1;
    }
    scan
}

fn read_remote_env_utf16_with<F, R>(
    handle: HANDLE,
    env_addr: u64,
    hint_env_size: Option<usize>,
    scanner: F,
) -> Option<R>
where
    F: FnOnce(&[u16]) -> R,
{
    if env_addr == 0 {
        return None;
    }

    let mut mbi: MEMORY_BASIC_INFORMATION = unsafe { std::mem::zeroed() };
    let queried = unsafe {
        VirtualQueryEx(
            handle,
            env_addr as *const c_void,
            &mut mbi,
            size_of::<MEMORY_BASIC_INFORMATION>(),
        )
    };
    if queried == 0 {
        return None;
    }
    if mbi.State != MEM_COMMIT || (mbi.Protect & (PAGE_NOACCESS | PAGE_GUARD)) != 0 {
        return None;
    }

    let region_end = (mbi.BaseAddress as usize).saturating_add(mbi.RegionSize);
    let avail = region_end.saturating_sub(env_addr as usize);
    let mut max_bytes = avail.min(MAX_ENV_BYTES);
    if let Some(sz) = hint_env_size {
        if sz > 0 && sz < max_bytes {
            max_bytes = sz;
        }
    }
    // UTF-16 alignment: round down to even number of bytes
    max_bytes &= !1;
    if max_bytes < 2 {
        return None;
    }

    let mut words: Vec<u16> = Vec::with_capacity(max_bytes / 2);
    let mut chunk = vec![0u8; ENV_CHUNK_BYTES];
    let mut offset: usize = 0;
    let mut prev_was_zero = false;
    let mut hit_double_nul = false;
    let mut did_read = false;

    while offset < max_bytes && !hit_double_nul {
        let to_read = (max_bytes - offset).min(chunk.len()) & !1;
        if to_read < 2 {
            break;
        }
        let Some(n) = read_remote_bytes(
            handle,
            env_addr.saturating_add(offset as u64),
            &mut chunk[..to_read],
        ) else {
            break;
        };
        let even_n = n & !1;
        if even_n == 0 {
            break;
        }
        did_read = true;
        for pair in chunk[..even_n].chunks_exact(2) {
            let w = u16::from_le_bytes([pair[0], pair[1]]);
            words.push(w);
            if w == 0 {
                if words.len() == 1 || prev_was_zero {
                    hit_double_nul = true;
                    break;
                }
                prev_was_zero = true;
            } else {
                prev_was_zero = false;
            }
        }
        offset = offset.saturating_add(even_n);
        if n < to_read {
            break;
        }
    }

    let result = if did_read { Some(scanner(&words)) } else { None };
    zeroize_bytes(&mut chunk);
    zeroize_u16(&mut words);
    result
}

fn read_remote_env_csrf(
    handle: HANDLE,
    env_addr: u64,
    hint_env_size: Option<usize>,
) -> EnvCsrfScan {
    read_remote_env_utf16_with(handle, env_addr, hint_env_size, scan_env_utf16_for_csrf)
        .unwrap_or_default()
}

fn read_peb_process_params(handle: HANDLE) -> Option<(u64, RtlUserProcessParametersHead)> {
    let mut pbi: PROCESS_BASIC_INFORMATION = unsafe { std::mem::zeroed() };
    let mut ret_len: u32 = 0;
    let status = unsafe {
        NtQueryInformationProcess(
            handle,
            ProcessBasicInformation,
            &mut pbi as *mut _ as *mut c_void,
            size_of::<PROCESS_BASIC_INFORMATION>() as u32,
            &mut ret_len,
        )
    };
    if status < 0 || pbi.PebBaseAddress.is_null() {
        return None;
    }

    let peb = unsafe { read_remote_struct::<PEB>(handle, pbi.PebBaseAddress as u64) }?;
    let params_addr = peb.ProcessParameters as u64;
    if params_addr == 0 {
        return None;
    }
    let head = unsafe { read_remote_struct::<RtlUserProcessParametersHead>(handle, params_addr) }?;
    Some((params_addr, head))
}

fn read_hint_env_size(
    handle: HANDLE,
    params_addr: u64,
    head: &RtlUserProcessParametersHead,
) -> Option<usize> {
    if (head.length as u64) >= RTL_PARAMS_ENV_SIZE_OFFSET + 8 {
        unsafe {
            read_remote_struct::<u64>(
                handle,
                params_addr.saturating_add(RTL_PARAMS_ENV_SIZE_OFFSET),
            )
        }
        .and_then(|v| usize::try_from(v).ok())
    } else {
        None
    }
}

fn read_peb_command_line(handle: HANDLE, head: &RtlUserProcessParametersHead) -> String {
    let len_bytes = head.command_line.length as usize;
    if len_bytes > 0
        && len_bytes % 2 == 0
        && len_bytes <= MAX_CMDLINE_BYTES
        && head.command_line.buffer != 0
    {
        let mut raw = vec![0u8; len_bytes];
        if let Some(read_n) = read_remote_bytes(handle, head.command_line.buffer, &mut raw) {
            let mut units: Vec<u16> = raw[..(read_n & !1)]
                .chunks_exact(2)
                .map(|c| u16::from_le_bytes([c[0], c[1]]))
                .collect();
            let end = units.iter().position(|&w| w == 0).unwrap_or(units.len());
            let text = String::from_utf16_lossy(&units[..end]);
            zeroize_u16(&mut units);
            zeroize_bytes(&mut raw);
            text
        } else {
            zeroize_bytes(&mut raw);
            String::new()
        }
    } else {
        String::new()
    }
}

/// Read `(cmd_line, csrf_token)` from a 64-bit target process's PEB -> `RTL_USER_PROCESS_PARAMETERS`.
pub fn read_peb_cmdline_and_csrf(handle: HANDLE, scan_env_for_csrf: bool) -> (String, Option<String>) {
    let Some((params_addr, head)) = read_peb_process_params(handle) else {
        return (String::new(), None);
    };

    let cmd_line = read_peb_command_line(handle, &head);

    let mut csrf = extract_csrf_token_from_cmdline(&cmd_line);
    if csrf.is_none() && scan_env_for_csrf && head.environment != 0 {
        let hint_env_size = read_hint_env_size(handle, params_addr, &head);
        let mut scan = read_remote_env_csrf(handle, head.environment, hint_env_size);
        csrf = scan.csrf_token.take();
    }

    (cmd_line, csrf)
}

/// On Windows Antigravity >= 2.34, `language_server.exe` unsets `ANTIGRAVITY_SERVER_CSRF_TOKEN`
/// from its own mutable PEB environment after startup, while passing `ANTIGRAVITY_CSRF_TOKEN` and
/// `ANTIGRAVITY_LS_ADDRESS` to its descendant sidecar processes. Walk up to 4 hops of descendants
/// strictly rooted at `ls_pid` to recover the CSRF token safely.
pub fn resolve_descendant_csrf_token(
    ls_pid: u32,
    ls_ports: &[u16],
    snapshot: &[ProcessSnapshotEntry],
    self_sid: *mut c_void,
    ls_creation_time: Option<u64>,
) -> Option<String> {
    let mut children_map: HashMap<u32, Vec<u32>> = HashMap::new();
    for entry in snapshot {
        if entry.pid != 0 && entry.parent_pid != 0 && entry.pid != entry.parent_pid {
            children_map.entry(entry.parent_pid).or_default().push(entry.pid);
        }
    }

    let mut visited: HashSet<u32> = HashSet::new();
    visited.insert(ls_pid);
    let mut queue: VecDeque<(u32, u8)> = VecDeque::new();
    if let Some(children) = children_map.get(&ls_pid) {
        for &child in children {
            if visited.insert(child) {
                queue.push_back((child, 1));
            }
        }
    }

    let mut inspected: usize = 0;
    const MAX_DESCENDANTS: usize = 64;
    const MAX_DEPTH: u8 = 4;

    while let Some((pid, depth)) = queue.pop_front() {
        if inspected >= MAX_DESCENDANTS {
            break;
        }
        inspected += 1;

        let Some((handle, has_vm_read)) = open_process_for_inspect(pid) else {
            continue;
        };
        if !process_has_same_user_sid(handle.as_raw(), self_sid) {
            continue;
        }
        if let Some(ls_ct) = ls_creation_time {
            let child_ct = query_process_creation_time(handle.as_raw());
            if !child_ct.is_some_and(|ct| ct >= ls_ct) {
                continue;
            }
        }
        if has_vm_read {
            if let Some((params_addr, head)) = read_peb_process_params(handle.as_raw()) {
                if head.environment != 0 {
                    let hint = read_hint_env_size(handle.as_raw(), params_addr, &head);
                    let mut scan = read_remote_env_csrf(handle.as_raw(), head.environment, hint);
                    let port_ok = match (scan.ls_port, ls_ports.is_empty()) {
                        (Some(p), false) => ls_ports.contains(&p),
                        _ => true,
                    };
                    if port_ok {
                        if let Some(token) = scan.csrf_token.take() {
                            return Some(token);
                        }
                    }
                }
            }
        }

        if depth < MAX_DEPTH {
            if let Some(children) = children_map.get(&pid) {
                for &child in children {
                    if visited.insert(child) {
                        queue.push_back((child, depth + 1));
                    }
                }
            }
        }
    }

    None
}

fn is_antigravity_core_exe_name(exe_name: &str) -> bool {
    let lower = exe_name.trim().to_ascii_lowercase();
    lower == "antigravity.exe" || lower.starts_with("language_server")
}

fn is_antigravity_related_exe_name(exe_name: &str) -> bool {
    let lower = exe_name.trim().to_ascii_lowercase();
    is_antigravity_core_exe_name(&lower)
        || lower == "agy.exe"
        || lower == "agy-tunnel.exe"
}

fn should_fail_on_access_denied(prefixes: &[String], err: u32, exe_name: &str) -> bool {
    if err != ERROR_ACCESS_DENIED {
        return false;
    }
    let blocked_core = is_antigravity_core_exe_name(exe_name);
    let blocked_scoped = !prefixes.is_empty() && is_antigravity_related_exe_name(exe_name);
    blocked_core || blocked_scoped
}

fn snapshot_process_sessions() -> HashMap<u32, u32> {
    let mut map = HashMap::new();
    let mut cap_words = (64 * 1024usize).div_ceil(size_of::<usize>());
    let max_words = (16 * 1024 * 1024usize).div_ceil(size_of::<usize>());

    for _ in 0..8 {
        let mut buf: Vec<usize> = vec![0; cap_words];
        let byte_cap = (buf.len() * size_of::<usize>()).min(u32::MAX as usize) as u32;
        let mut return_length: u32 = 0;
        let status = unsafe {
            NtQuerySystemInformation(
                SYSTEM_PROCESS_INFORMATION_CLASS,
                buf.as_mut_ptr() as *mut c_void,
                byte_cap,
                &mut return_length,
            )
        };
        if status == STATUS_INFO_LENGTH_MISMATCH_NT {
            let needed = (return_length as usize)
                .max(buf.len() * size_of::<usize>() * 2)
                .saturating_add(16 * 1024);
            let next_words = needed.div_ceil(size_of::<usize>()).min(max_words);
            if next_words <= cap_words {
                break;
            }
            cap_words = next_words;
            continue;
        }
        if status < 0 {
            return map;
        }

        let valid_bytes = if return_length > 0 && (return_length as usize) <= byte_cap as usize {
            return_length as usize
        } else {
            byte_cap as usize
        };
        let base_ptr = buf.as_ptr() as *const u8;
        let mut offset = 0usize;
        while offset.saturating_add(size_of::<SYSTEM_PROCESS_INFORMATION>()) <= valid_bytes {
            let info = unsafe {
                std::ptr::read_unaligned(
                    base_ptr.add(offset) as *const SYSTEM_PROCESS_INFORMATION,
                )
            };
            let pid_raw = info.UniqueProcessId as usize;
            if let Ok(pid) = u32::try_from(pid_raw) {
                if pid != 0 {
                    map.insert(pid, info.SessionId);
                }
            }
            if info.NextEntryOffset == 0 {
                break;
            }
            let step = info.NextEntryOffset as usize;
            if step < size_of::<SYSTEM_PROCESS_INFORMATION>()
                || offset.saturating_add(step) > valid_bytes
            {
                break;
            }
            offset += step;
        }
        return map;
    }

    map
}

fn is_other_session(
    process_sessions: &HashMap<u32, u32>,
    current_session_id: Option<u32>,
    pid: u32,
) -> bool {
    match (current_session_id, process_sessions.get(&pid).copied()) {
        (Some(self_session), Some(proc_session)) => proc_session != self_session,
        _ => false,
    }
}

fn should_fail_on_access_denied_for_session(
    prefixes: &[String],
    err: u32,
    exe_name: &str,
    other_session: bool,
) -> bool {
    if other_session {
        return false;
    }
    should_fail_on_access_denied(prefixes, err, exe_name)
}

fn cmd_line_exe_name_lower(cmd_line: &str) -> String {
    let trimmed = cmd_line.trim_start();
    if trimmed.is_empty() {
        return String::new();
    }
    let token = if let Some(rest) = trimmed.strip_prefix('"') {
        rest.split('"').next().unwrap_or("")
    } else if let Some(pos) = trimmed.to_ascii_lowercase().find(".exe") {
        let end = pos + 4;
        if trimmed.len() == end || trimmed.as_bytes()[end].is_ascii_whitespace() {
            &trimmed[..end]
        } else {
            trimmed.split_whitespace().next().unwrap_or("")
        }
    } else {
        trimmed.split_whitespace().next().unwrap_or("")
    };
    path_file_name_lower(token)
}

fn classify_app_process_role(
    pid: u32,
    exe_path: &str,
    cmd_line: &str,
    parent_map: &HashMap<u32, u32>,
    exe_name_map: &HashMap<u32, String>,
) -> String {
    let exe_lower = path_file_name_lower(exe_path);
    let effective_exe = if exe_lower.is_empty() {
        cmd_line_exe_name_lower(cmd_line)
    } else {
        exe_lower.clone()
    };
    let cmd_lower = cmd_line.to_ascii_lowercase();
    if effective_exe == "chrome_crashpad_handler.exe" || effective_exe == "chrome_crashpad_handler" {
        return "crashpad".to_string();
    }
    let is_chromium_helper = [
        "--type=renderer",
        "--type=gpu-process",
        "--type=utility",
        "--type=zygote",
        "--type=broker",
        "--type=ppapi",
    ]
    .iter()
    .any(|flag| cmd_lower.contains(flag));
    let is_daemon_candidate = exe_lower.starts_with("language_server")
        || (cmd_lower.contains("sidecar_sdk") && !is_chromium_helper);
    if is_daemon_candidate {
        let mut cur = parent_map.get(&pid).copied().unwrap_or(0);
        let mut visited = HashSet::from([pid]);
        for _ in 0..16 {
            if cur == 0 || !visited.insert(cur) {
                break;
            }
            if let Some(pname) = exe_name_map.get(&cur) {
                if pname.eq_ignore_ascii_case("antigravity.exe") {
                    return "ui".to_string();
                }
            }
            cur = parent_map.get(&cur).copied().unwrap_or(0);
        }
        return "detached_daemon".to_string();
    }
    if exe_lower == "antigravity.exe" || exe_lower.starts_with("antigravity") || is_chromium_helper {
        return "ui".to_string();
    }
    "other".to_string()
}

pub fn app_processes(prefixes: &[String]) -> Result<AppProcessesResponse, HelperError> {
    let entries = snapshot_processes()?;
    let process_sessions = snapshot_process_sessions();
    let current_session_id = process_sessions.get(&std::process::id()).copied();
    let self_user = TokenUserBuffer::from_current_process().ok();
    let self_sid = self_user.as_ref().and_then(|user| user.sid_ptr());
    let mut parent_map: HashMap<u32, u32> = HashMap::with_capacity(entries.len());
    let mut exe_name_map: HashMap<u32, String> = HashMap::with_capacity(entries.len());
    for entry in &entries {
        if entry.pid != 0 {
            parent_map.insert(entry.pid, entry.parent_pid);
            exe_name_map.insert(entry.pid, entry.exe_name.clone());
        }
    }
    let mut processes = Vec::new();

    for entry in entries {
        let pid = entry.pid;
        if pid == 0 {
            continue;
        }
        let other_session = is_other_session(&process_sessions, current_session_id, pid);
        if other_session {
            continue;
        }
        let (handle, has_vm_read) = match open_process_for_inspect_checked(pid) {
            Ok(pair) => pair,
            Err(err) => {
                if should_fail_on_access_denied_for_session(
                    prefixes,
                    err,
                    &entry.exe_name,
                    other_session,
                ) {
                    return Err(HelperError::new(
                        "ACCESS_DENIED",
                        format!("access denied opening matching process pid {pid} ({})", entry.exe_name),
                    ));
                }
                continue;
            }
        };
        if let Some(sid_ptr) = self_sid {
            if !process_has_same_user_sid(handle.as_raw(), sid_ptr) {
                continue;
            }
        }
        let Some(exe_path) = query_process_exe_path(handle.as_raw()) else {
            continue;
        };
        if !prefixes.is_empty() && !prefixes.iter().any(|p| path_matches_prefix(&exe_path, p)) {
            continue;
        }
        let raw_cmd_line = ZeroizingString::new(if has_vm_read {
            read_peb_process_params(handle.as_raw())
                .map(|(_, head)| read_peb_command_line(handle.as_raw(), &head))
                .unwrap_or_default()
        } else {
            String::new()
        });
        let role = classify_app_process_role(
            pid,
            &exe_path,
            raw_cmd_line.as_str(),
            &parent_map,
            &exe_name_map,
        );
        let cmd_line = redact_sensitive_cmd_line(raw_cmd_line.as_str());
        drop(raw_cmd_line);
        processes.push(AppProcessInfo {
            pid,
            ppid: entry.parent_pid,
            exe_path,
            cmd_line,
            role,
        });
    }

    processes.sort_by_key(|p| p.pid);
    Ok(AppProcessesResponse {
        ok: true,
        processes,
    })
}

fn classify_proxy_inspect_kind(
    pid: u32,
    exe_path: &str,
    cmd_line: &str,
    parent_map: &HashMap<u32, u32>,
    exe_name_map: &HashMap<u32, String>,
) -> Option<&'static str> {
    let exe_lower = path_file_name_lower(exe_path);
    if exe_lower == "chrome_crashpad_handler.exe" {
        return None;
    }
    if exe_lower.starts_with("language_server") {
        return Some("language_server");
    }
    if exe_lower == "antigravity.exe" {
        if !cmd_line.is_empty() {
            if cmd_line.to_ascii_lowercase().contains("--type=") {
                return None;
            }
            return Some("main");
        }
        let parent_is_ag = parent_map
            .get(&pid)
            .and_then(|ppid| exe_name_map.get(ppid))
            .is_some_and(|pname| pname.eq_ignore_ascii_case("antigravity.exe"));
        return if parent_is_ag { None } else { Some("main") };
    }
    None
}

/// Inspect redacted proxy environment variables and `--proxy-server` flags on running
/// Antigravity main and `language_server` processes owned by the current Windows user & session.
pub fn proxy_inspect(prefixes: &[String]) -> Result<ProxyInspectResponse, HelperError> {
    if prefixes.is_empty() {
        return Err(HelperError::invalid_args(
            "proxy-inspect requires at least one non-empty --prefix",
        ));
    }
    let validated_prefixes: Vec<String> = prefixes
        .iter()
        .map(|p| validate_close_prefix(p))
        .collect::<Result<Vec<_>, _>>()?;

    let self_user = TokenUserBuffer::from_current_process()
        .map_err(|err| HelperError::win32("GetTokenInformation(self)", err))?;
    let self_sid = self_user
        .sid_ptr()
        .ok_or_else(|| HelperError::new("WIN32_ERROR", "failed to resolve current user SID"))?;

    let entries = snapshot_processes()?;
    let process_sessions = snapshot_process_sessions();
    let current_session_id = process_sessions.get(&std::process::id()).copied();
    let mut parent_map: HashMap<u32, u32> = HashMap::with_capacity(entries.len());
    let mut exe_name_map: HashMap<u32, String> = HashMap::with_capacity(entries.len());
    for entry in &entries {
        if entry.pid != 0 {
            parent_map.insert(entry.pid, entry.parent_pid);
            exe_name_map.insert(entry.pid, entry.exe_name.clone());
        }
    }

    let mut processes = Vec::new();
    for entry in entries {
        let pid = entry.pid;
        if pid == 0 {
            continue;
        }
        let other_session = is_other_session(&process_sessions, current_session_id, pid);
        if other_session {
            continue;
        }
        let (handle, has_vm_read) = match open_process_for_inspect_checked(pid) {
            Ok(pair) => pair,
            Err(err) => {
                if should_fail_on_access_denied_for_session(
                    &validated_prefixes,
                    err,
                    &entry.exe_name,
                    other_session,
                ) {
                    return Err(HelperError::new(
                        "ACCESS_DENIED",
                        format!(
                            "access denied opening matching process pid {pid} ({})",
                            entry.exe_name
                        ),
                    ));
                }
                continue;
            }
        };
        if !process_has_same_user_sid(handle.as_raw(), self_sid) {
            continue;
        }
        let Some(exe_path) = query_process_exe_path(handle.as_raw()) else {
            continue;
        };
        if !validated_prefixes
            .iter()
            .any(|p| path_matches_prefix(&exe_path, p))
        {
            continue;
        }
        let exe_lower = path_file_name_lower(&exe_path);
        if exe_lower != "antigravity.exe" && !exe_lower.starts_with("language_server") {
            continue;
        }

        let peb_params = if has_vm_read {
            read_peb_process_params(handle.as_raw())
        } else {
            None
        };
        let cmd_line = ZeroizingString::new(
            peb_params
                .as_ref()
                .map(|(_, head)| read_peb_command_line(handle.as_raw(), head))
                .unwrap_or_default(),
        );

        let Some(kind) = classify_proxy_inspect_kind(
            pid,
            &exe_path,
            cmd_line.as_str(),
            &parent_map,
            &exe_name_map,
        ) else {
            continue;
        };

        let cli_scan = scan_cli_proxy_server(cmd_line.as_str());
        let env_scan = peb_params.and_then(|(params_addr, head)| {
            if head.environment == 0 {
                return None;
            }
            let hint_env_size = read_hint_env_size(handle.as_raw(), params_addr, &head);
            read_remote_env_utf16_with(
                handle.as_raw(),
                head.environment,
                hint_env_size,
                scan_env_utf16_for_proxy,
            )
        });

        let (env_readable, scan) = match env_scan {
            Some(s) => (true, s),
            None => (false, EnvProxyScan::default()),
        };

        processes.push(ProxyProcessInfo {
            pid,
            ppid: entry.parent_pid,
            kind: kind.to_string(),
            exe_path,
            env_readable,
            https_proxy: scan.https_proxy,
            http_proxy: scan.http_proxy,
            all_proxy: scan.all_proxy,
            no_proxy: scan.no_proxy,
            node_use_env_proxy: scan.node_use_env_proxy,
            cli_proxy_server: cli_scan.value,
            cli_proxy_server_rejected: cli_scan.rejected,
        });
    }

    processes.sort_by_key(|p| p.pid);
    Ok(ProxyInspectResponse {
        ok: true,
        processes,
    })
}

/// Enumerate current-user running processes (`pid`, `ppid`, `exeName`, `exePath`, `cmdLine`) for tunnel/tree inspection.
pub fn process_tree() -> Result<ProcessTreeResponse, HelperError> {
    const MAX_TREE_ENTRIES: usize = 4096;
    let self_user = TokenUserBuffer::from_current_process()
        .map_err(|err| HelperError::win32("GetTokenInformation(self)", err))?;
    let self_sid = self_user
        .sid_ptr()
        .ok_or_else(|| HelperError::new("WIN32_ERROR", "failed to resolve current user SID"))?;

    let entries = snapshot_processes()?;
    let mut processes = Vec::new();
    for entry in entries {
        if entry.pid == 0 {
            continue;
        }
        if processes.len() >= MAX_TREE_ENTRIES {
            break;
        }
        let Ok((handle, has_vm_read)) = open_process_for_inspect_checked(entry.pid) else {
            continue;
        };
        if !process_has_same_user_sid(handle.as_raw(), self_sid) {
            continue;
        }
        let exe_path = query_process_exe_path(handle.as_raw()).unwrap_or_default();
        let raw_cmd_line = ZeroizingString::new(if has_vm_read {
            read_peb_process_params(handle.as_raw())
                .map(|(_, head)| read_peb_command_line(handle.as_raw(), &head))
                .unwrap_or_default()
        } else {
            String::new()
        });
        let cmd_line = redact_sensitive_cmd_line(raw_cmd_line.as_str());
        drop(raw_cmd_line);
        processes.push(ProcessTreeEntry {
            pid: entry.pid,
            ppid: entry.parent_pid,
            exe_name: entry.exe_name,
            exe_path,
            cmd_line,
        });
    }
    processes.sort_by_key(|p| p.pid);
    Ok(ProcessTreeResponse {
        ok: true,
        processes,
    })
}

const CLOSE_POLL_INTERVAL: Duration = Duration::from_millis(100);
const VISIBLE_RETRY_INTERVAL: Duration = Duration::from_millis(1500);
const ZERO_VISIBLE_STABLE_DURATION: Duration = Duration::from_millis(1200);
const STAGE3_ROOT_WAIT_DURATION: Duration = Duration::from_millis(2000);
const STAGE3_REMAINING_WAIT_DURATION: Duration = Duration::from_millis(3000);
const MAX_CLOSE_TIMEOUT_MS: u64 = 600_000;
const MAX_CLOSE_GRACE_MS: u64 = 120_000;

fn compute_close_timing(opts: GracefulCloseOptions) -> (Duration, Duration, Duration) {
    let clamped_timeout_ms = opts.timeout_ms.min(MAX_CLOSE_TIMEOUT_MS);
    let clamped_grace_ms = opts.grace_ms.min(MAX_CLOSE_GRACE_MS);
    let stage1_timeout = Duration::from_millis(clamped_timeout_ms);
    let stage2_grace = Duration::from_millis(clamped_grace_ms);
    let stable_duration =
        ZERO_VISIBLE_STABLE_DURATION.min(Duration::from_millis(clamped_timeout_ms / 2));
    (stage1_timeout, stage2_grace, stable_duration)
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct MatchedProcess {
    pid: u32,
    parent_pid: u32,
    creation_time: Option<u64>,
}

fn is_drive_root_normalized(norm: &str) -> bool {
    let bytes = norm.as_bytes();
    bytes.len() <= 3 && bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

/// Strictly validate a `--prefix` passed to `app-graceful-close`:
/// - Rejects empty/whitespace, NUL, wildcards (`*`/`?`), relative paths, `..` traversal segments,
///   UNC/device paths (including case-insensitive `\\?\UNC\`), drive roots (`C:\`), and
///   `%SystemRoot%` / `WINDIR` / `C:\Windows` and all of their subdirectories.
pub(crate) fn validate_close_prefix(prefix: &str) -> Result<String, HelperError> {
    if prefix.trim().is_empty() {
        return Err(HelperError::invalid_args(
            "app-graceful-close --prefix must be non-empty",
        ));
    }
    if prefix.contains('\0') {
        return Err(HelperError::invalid_args(
            "app-graceful-close --prefix must not contain NUL characters",
        ));
    }
    if is_verbatim_unc_path(prefix) {
        return Err(HelperError::invalid_args(
            "app-graceful-close --prefix must not be a UNC path",
        ));
    }

    let cleaned = prefix.strip_prefix(r"\\?\").unwrap_or(prefix);
    if cleaned.contains('*') || cleaned.contains('?') {
        return Err(HelperError::invalid_args(
            "app-graceful-close --prefix must not contain wildcard characters ('*' or '?')",
        ));
    }
    if cleaned.starts_with(r"\\") || cleaned.starts_with("//") {
        return Err(HelperError::invalid_args(
            "app-graceful-close --prefix must not be a UNC or device path",
        ));
    }
    if !has_absolute_local_drive_prefix(cleaned) {
        return Err(HelperError::invalid_args(
            "app-graceful-close --prefix must be an absolute local drive path (e.g. C:\\...)",
        ));
    }
    if has_parent_dir_segment(cleaned) {
        return Err(HelperError::invalid_args(
            "app-graceful-close --prefix must not contain '..' parent directory segments",
        ));
    }

    let normalized = normalize_win_path(cleaned);
    if normalized.is_empty() || is_drive_root_normalized(&normalized) {
        return Err(HelperError::invalid_args(
            "app-graceful-close --prefix must not target a drive root",
        ));
    }

    let protected_roots = [
        std::env::var("SystemRoot").ok(),
        std::env::var("WINDIR").ok(),
        Some(r"C:\Windows".to_string()),
    ];
    for root in protected_roots.into_iter().flatten() {
        let trimmed = root.trim();
        if !trimmed.is_empty() && path_matches_prefix(&normalized, trimmed) {
            return Err(HelperError::invalid_args(
                "app-graceful-close --prefix must not target the Windows system directory",
            ));
        }
    }

    Ok(normalized)
}

fn is_terminable_antigravity_role(role: &str, include_detached_daemons: bool) -> bool {
    role == "ui" || (include_detached_daemons && role == "detached_daemon")
}

fn should_include_process_for_close(
    pid: u32,
    exe_path: &str,
    cmd_line: &str,
    has_vm_read: bool,
    parent_map: &HashMap<u32, u32>,
    exe_name_map: &HashMap<u32, String>,
    include_detached_daemons: bool,
) -> bool {
    let exe_lower = path_file_name_lower(exe_path);
    if exe_lower == "chrome_crashpad_handler.exe" {
        return false;
    }
    if !has_vm_read
        && !exe_lower.starts_with("antigravity")
        && !(include_detached_daemons && exe_lower.starts_with("language_server"))
    {
        // Without VM_READ we cannot verify whether a non-Antigravity executable (e.g., sidecar/node)
        // belongs to the UI process tree or is a detached daemon; conservatively exclude it unless
        // it is an explicitly confirmed language_server daemon.
        return false;
    }
    let role = classify_app_process_role(pid, exe_path, cmd_line, parent_map, exe_name_map);
    is_terminable_antigravity_role(&role, include_detached_daemons)
}

fn find_matching_processes(
    prefixes: &[String],
    self_sid: *mut c_void,
    include_detached_daemons: bool,
) -> Result<Vec<MatchedProcess>, HelperError> {
    let self_pid = std::process::id();
    let entries = snapshot_processes()?;
    let process_sessions = snapshot_process_sessions();
    let current_session_id = process_sessions.get(&self_pid).copied();
    let mut parent_map: HashMap<u32, u32> = HashMap::with_capacity(entries.len());
    let mut exe_name_map: HashMap<u32, String> = HashMap::with_capacity(entries.len());
    for entry in &entries {
        if entry.pid != 0 {
            parent_map.insert(entry.pid, entry.parent_pid);
            exe_name_map.insert(entry.pid, entry.exe_name.clone());
        }
    }
    let mut matched = Vec::new();
    let mut seen = HashSet::new();

    for entry in entries {
        let pid = entry.pid;
        if pid == 0 || pid == self_pid || !seen.insert(pid) {
            continue;
        }
        let other_session = is_other_session(&process_sessions, current_session_id, pid);
        if other_session {
            continue;
        }
        let (handle, has_vm_read) = match open_process_for_inspect_checked(pid) {
            Ok(pair) => pair,
            Err(err) => {
                if !other_session
                    && err == ERROR_ACCESS_DENIED
                    && is_antigravity_related_exe_name(&entry.exe_name)
                {
                    return Err(HelperError::new(
                        "ACCESS_DENIED",
                        format!("access denied opening matching process pid {pid} ({})", entry.exe_name),
                    ));
                }
                continue;
            }
        };
        // Strictly restrict graceful close to processes owned by the current Windows user SID.
        if !process_has_same_user_sid(handle.as_raw(), self_sid) {
            continue;
        }
        let Some(exe_path) = query_process_exe_path(handle.as_raw()) else {
            continue;
        };
        if !prefixes.iter().any(|p| path_matches_prefix(&exe_path, p)) {
            continue;
        }
        let cmd_line = ZeroizingString::new(if has_vm_read {
            read_peb_cmdline_and_csrf(handle.as_raw(), false).0
        } else {
            String::new()
        });
        if !should_include_process_for_close(
            pid,
            &exe_path,
            cmd_line.as_str(),
            has_vm_read,
            &parent_map,
            &exe_name_map,
            include_detached_daemons,
        ) {
            continue;
        }
        matched.push(MatchedProcess {
            pid,
            parent_pid: entry.parent_pid,
            creation_time: query_process_creation_time(handle.as_raw()),
        });
    }

    matched.sort_by_key(|m| m.pid);
    Ok(matched)
}

fn sorted_pids(matched: &[MatchedProcess]) -> Vec<u32> {
    matched.iter().map(|m| m.pid).collect()
}

fn pid_set(matched: &[MatchedProcess]) -> HashSet<u32> {
    matched.iter().map(|m| m.pid).collect()
}

/// Select root processes within the matched set (those whose `parent_pid` is not in the matched set).
/// Falls back to all matched PIDs only if a degenerate cycle leaves no root.
fn select_root_pids(matched: &[MatchedProcess]) -> Vec<u32> {
    let set = pid_set(matched);
    let roots: Vec<u32> = matched
        .iter()
        .filter(|m| !set.contains(&m.parent_pid))
        .map(|m| m.pid)
        .collect();
    if roots.is_empty() {
        sorted_pids(matched)
    } else {
        roots
    }
}

#[derive(Default)]
struct WindowSnapshot {
    visible_unowned: Vec<HWND>,
    visible_owned: Vec<HWND>,
    hidden_unowned: Vec<HWND>,
    hidden_owned: Vec<HWND>,
}

impl WindowSnapshot {
    fn has_visible(&self) -> bool {
        !self.visible_unowned.is_empty() || !self.visible_owned.is_empty()
    }

    fn visible_close_targets(&self) -> &[HWND] {
        if !self.visible_unowned.is_empty() {
            &self.visible_unowned
        } else {
            &self.visible_owned
        }
    }

    fn hidden_close_targets(&self) -> &[HWND] {
        if !self.hidden_unowned.is_empty() {
            &self.hidden_unowned
        } else {
            &self.hidden_owned
        }
    }
}

struct EnumWindowsState {
    target_pids: HashSet<u32>,
    snapshot: WindowSnapshot,
}

unsafe extern "system" fn enum_windows_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
    let state = unsafe { &mut *(lparam as *mut EnumWindowsState) };
    let mut win_pid: u32 = 0;
    unsafe {
        GetWindowThreadProcessId(hwnd, &mut win_pid);
    }
    if state.target_pids.contains(&win_pid) {
        let is_visible = unsafe { IsWindowVisible(hwnd) } != 0;
        let has_owner = !unsafe { GetWindow(hwnd, GW_OWNER) }.is_null();
        match (is_visible, has_owner) {
            (true, false) => state.snapshot.visible_unowned.push(hwnd),
            (true, true) => state.snapshot.visible_owned.push(hwnd),
            (false, false) => state.snapshot.hidden_unowned.push(hwnd),
            (false, true) => state.snapshot.hidden_owned.push(hwnd),
        }
    }
    1
}

fn collect_windows_for_pids(target_pids: &HashSet<u32>) -> Result<WindowSnapshot, HelperError> {
    if target_pids.is_empty() {
        return Ok(WindowSnapshot::default());
    }
    let mut state = EnumWindowsState {
        target_pids: target_pids.clone(),
        snapshot: WindowSnapshot::default(),
    };
    let ok = unsafe {
        EnumWindows(
            Some(enum_windows_proc),
            &mut state as *mut EnumWindowsState as LPARAM,
        )
    };
    if ok == 0 {
        let err = unsafe { GetLastError() };
        return Err(HelperError::win32("EnumWindows", err));
    }
    Ok(state.snapshot)
}

fn post_wm_close_all(targets: &[HWND]) -> Result<(), u32> {
    if targets.is_empty() {
        return Ok(());
    }
    let mut posted = 0usize;
    let mut saw_access_denied = false;
    for &hwnd in targets {
        let ok = unsafe { PostMessageW(hwnd, WM_CLOSE, 0, 0) };
        if ok != 0 {
            posted += 1;
        } else if unsafe { GetLastError() } == ERROR_ACCESS_DENIED {
            saw_access_denied = true;
        }
    }
    if posted == 0 && saw_access_denied {
        Err(ERROR_ACCESS_DENIED)
    } else {
        Ok(())
    }
}

/// Terminate a single PID after re-verifying user SID, process creation timestamp, and live executable
/// image path against `prefixes`. Prevents PID-reuse TOCTOU races, cross-user termination, and
/// self-termination.
fn terminate_matching_pid(
    pid: u32,
    expected_creation_time: Option<u64>,
    prefixes: &[String],
    self_sid: *mut c_void,
    include_detached_daemons: bool,
) {
    let self_pid = std::process::id();
    if pid == 0 || pid == self_pid {
        return;
    }
    let (handle, has_vm_read) = match OwnedHandle::new(unsafe {
        OpenProcess(
            PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ,
            0,
            pid,
        )
    }) {
        Some(h) => (h, true),
        None => match OwnedHandle::new(unsafe {
            OpenProcess(PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION, 0, pid)
        }) {
            Some(h) => (h, false),
            None => return,
        },
    };
    if !process_has_same_user_sid(handle.as_raw(), self_sid) {
        return;
    }
    if let Some(expected_ct) = expected_creation_time {
        if query_process_creation_time(handle.as_raw()) != Some(expected_ct) {
            return;
        }
    }
    let Some(exe_path) = query_process_exe_path(handle.as_raw()) else {
        return;
    };
    if !prefixes.iter().any(|p| path_matches_prefix(&exe_path, p)) {
        return;
    }
    let Ok(entries) = snapshot_processes() else {
        return;
    };
    let mut parent_map: HashMap<u32, u32> = HashMap::with_capacity(entries.len());
    let mut exe_name_map: HashMap<u32, String> = HashMap::with_capacity(entries.len());
    for entry in &entries {
        if entry.pid != 0 {
            parent_map.insert(entry.pid, entry.parent_pid);
            exe_name_map.insert(entry.pid, entry.exe_name.clone());
        }
    }
    let cmd_line = ZeroizingString::new(if has_vm_read {
        read_peb_cmdline_and_csrf(handle.as_raw(), false).0
    } else {
        String::new()
    });
    if !should_include_process_for_close(
        pid,
        &exe_path,
        cmd_line.as_str(),
        has_vm_read,
        &parent_map,
        &exe_name_map,
        include_detached_daemons,
    ) {
        return;
    }
    unsafe {
        TerminateProcess(handle.as_raw(), 1);
    }
}

fn wait_without_force_kill(
    prefixes: &[String],
    self_sid: *mut c_void,
    include_detached_daemons: bool,
    deadline: Instant,
    non_visible_reason: &str,
) -> Result<GracefulCloseResponse, HelperError> {
    loop {
        let matched = find_matching_processes(prefixes, self_sid, include_detached_daemons)?;
        if matched.is_empty() {
            return Ok(GracefulCloseResponse {
                ok: true,
                closed: true,
                remaining_pids: Vec::new(),
                reason: Some("clean_exit".to_string()),
            });
        }
        let now = Instant::now();
        if now >= deadline {
            let windows = collect_windows_for_pids(&pid_set(&matched))?;
            let reason = if windows.has_visible() {
                "visible_window_open"
            } else {
                non_visible_reason
            };
            return Ok(GracefulCloseResponse {
                ok: true,
                closed: false,
                remaining_pids: sorted_pids(&matched),
                reason: Some(reason.to_string()),
            });
        }
        let sleep_for = CLOSE_POLL_INTERVAL.min(deadline.saturating_duration_since(now));
        thread::sleep(sleep_for);
    }
}

/// Progressive 3-stage safe shutdown for processes under `prefixes` (strictly scoped to the
/// current Windows user SID and validated non-system local prefixes):
/// - Stage 1: Send `WM_CLOSE` to visible top-level windows (retrying once after 1.5s if no owned
///   modal dialog is open). NEVER force-kills while any visible top-level window remains open.
/// - Stage 2: Once 0 visible top-level windows are continuously confirmed for 1200ms, send
///   `WM_CLOSE` to hidden/tray top-level windows and wait `opts.grace_ms`.
///   In default mode (`opts.confirm_background_exit == false`), `TerminateProcess` is NEVER called;
///   any remaining windowless/tray processes are reported as `closed: false, reason: "background_resident"`.
/// - Stage 3 (only when `opts.confirm_background_exit == true` AND 0 visible top-level windows are
///   re-confirmed): terminate root matching processes first (wait up to 2000ms), then terminate
///   any remaining windowless matching processes (wait up to 3000ms).
pub fn app_graceful_close(
    prefixes: &[String],
    opts: GracefulCloseOptions,
) -> Result<GracefulCloseResponse, HelperError> {
    if prefixes.is_empty() {
        return Err(HelperError::invalid_args(
            "app-graceful-close requires at least one non-empty --prefix",
        ));
    }
    let validated_prefixes: Vec<String> = prefixes
        .iter()
        .map(|p| validate_close_prefix(p))
        .collect::<Result<Vec<_>, _>>()?;

    let self_user = TokenUserBuffer::from_current_process()
        .map_err(|err| HelperError::win32("GetTokenInformation(self)", err))?;
    let self_sid = self_user
        .sid_ptr()
        .ok_or_else(|| HelperError::new("WIN32_ERROR", "failed to resolve current user SID"))?;

    let include_detached = opts.include_detached_daemons && opts.confirm_background_exit;
    let initial = find_matching_processes(&validated_prefixes, self_sid, include_detached)?;
    if initial.is_empty() {
        return Ok(GracefulCloseResponse {
            ok: true,
            closed: true,
            remaining_pids: Vec::new(),
            reason: Some("clean_exit".to_string()),
        });
    }

    let (stage1_timeout, stage2_grace, stable_duration) = compute_close_timing(opts);
    let stage1_deadline = Instant::now() + stage1_timeout;

    // Stage 1: Gracefully close visible top-level windows and wait for 1200ms continuous 0-visible state.
    let initial_windows = collect_windows_for_pids(&pid_set(&initial))?;
    let mut sent_visible_close_at: Option<Instant> = None;
    let mut retried_visible_close = false;
    let mut zero_visible_since: Option<Instant> = if initial_windows.has_visible() {
        if post_wm_close_all(initial_windows.visible_close_targets()).is_err() {
            return Ok(GracefulCloseResponse {
                ok: true,
                closed: false,
                remaining_pids: sorted_pids(&initial),
                reason: Some("uipi_access_denied".to_string()),
            });
        }
        sent_visible_close_at = Some(Instant::now());
        None
    } else {
        Some(Instant::now())
    };

    loop {
        let matched = find_matching_processes(&validated_prefixes, self_sid, include_detached)?;
        if matched.is_empty() {
            return Ok(GracefulCloseResponse {
                ok: true,
                closed: true,
                remaining_pids: Vec::new(),
                reason: Some("clean_exit".to_string()),
            });
        }

        let windows = collect_windows_for_pids(&pid_set(&matched))?;
        let now = Instant::now();

        if windows.has_visible() {
            // Hard safety guard: reset stability timer whenever any visible window exists.
            zero_visible_since = None;

            if sent_visible_close_at.is_none() {
                if post_wm_close_all(windows.visible_close_targets()).is_err() {
                    return Ok(GracefulCloseResponse {
                        ok: true,
                        closed: false,
                        remaining_pids: sorted_pids(&matched),
                        reason: Some("uipi_access_denied".to_string()),
                    });
                }
                sent_visible_close_at = Some(now);
            } else if !retried_visible_close
                && sent_visible_close_at
                    .is_some_and(|sent_at| now.duration_since(sent_at) >= VISIBLE_RETRY_INTERVAL)
            {
                retried_visible_close = true;
                // Only retry on unowned main windows when no owned modal dialog (e.g. Save prompt) is visible.
                if !windows.visible_unowned.is_empty() && windows.visible_owned.is_empty() {
                    if post_wm_close_all(&windows.visible_unowned).is_err() {
                        return Ok(GracefulCloseResponse {
                            ok: true,
                            closed: false,
                            remaining_pids: sorted_pids(&matched),
                            reason: Some("uipi_access_denied".to_string()),
                        });
                    }
                }
            }

            if now >= stage1_deadline {
                return Ok(GracefulCloseResponse {
                    ok: true,
                    closed: false,
                    remaining_pids: sorted_pids(&matched),
                    reason: Some("visible_window_open".to_string()),
                });
            }

            let sleep_for = CLOSE_POLL_INTERVAL.min(stage1_deadline.saturating_duration_since(now));
            if !sleep_for.is_zero() {
                thread::sleep(sleep_for);
            }
        } else {
            let since = *zero_visible_since.get_or_insert(now);
            let stable_elapsed = now.duration_since(since);
            if stable_elapsed >= stable_duration {
                break;
            }
            if now >= stage1_deadline {
                let reason = if opts.confirm_background_exit {
                    "timeout"
                } else if post_wm_close_all(windows.hidden_close_targets()).is_err() {
                    "uipi_access_denied"
                } else {
                    "background_resident"
                };
                return Ok(GracefulCloseResponse {
                    ok: true,
                    closed: false,
                    remaining_pids: sorted_pids(&matched),
                    reason: Some(reason.to_string()),
                });
            }
            let until_stable = stable_duration.saturating_sub(stable_elapsed);
            let sleep_for = CLOSE_POLL_INTERVAL
                .min(until_stable)
                .min(stage1_deadline.saturating_duration_since(now));
            if !sleep_for.is_zero() {
                thread::sleep(sleep_for);
            }
        }
    }

    // Stage 2: 0 visible top-level windows confirmed for 1200ms -> send WM_CLOSE to hidden/tray windows.
    let stage2_matched = find_matching_processes(&validated_prefixes, self_sid, include_detached)?;
    if stage2_matched.is_empty() {
        return Ok(GracefulCloseResponse {
            ok: true,
            closed: true,
            remaining_pids: Vec::new(),
            reason: Some("clean_exit".to_string()),
        });
    }
    let stage2_windows = collect_windows_for_pids(&pid_set(&stage2_matched))?;
    if stage2_windows.has_visible() {
        let non_visible = if opts.confirm_background_exit {
            "timeout"
        } else {
            "background_resident"
        };
        return wait_without_force_kill(
            &validated_prefixes,
            self_sid,
            include_detached,
            stage1_deadline,
            non_visible,
        );
    }
    if post_wm_close_all(stage2_windows.hidden_close_targets()).is_err() {
        return Ok(GracefulCloseResponse {
            ok: true,
            closed: false,
            remaining_pids: sorted_pids(&stage2_matched),
            reason: Some("uipi_access_denied".to_string()),
        });
    }

    let raw_stage2_deadline = Instant::now() + stage2_grace;
    let stage2_deadline = if opts.confirm_background_exit {
        raw_stage2_deadline
    } else {
        raw_stage2_deadline.min(stage1_deadline)
    };

    loop {
        let matched = find_matching_processes(&validated_prefixes, self_sid, include_detached)?;
        if matched.is_empty() {
            return Ok(GracefulCloseResponse {
                ok: true,
                closed: true,
                remaining_pids: Vec::new(),
                reason: Some("clean_exit".to_string()),
            });
        }
        let windows = collect_windows_for_pids(&pid_set(&matched))?;
        if windows.has_visible() {
            // A visible window appeared (e.g. confirmation dialog) -> never force-kill.
            let non_visible = if opts.confirm_background_exit {
                "timeout"
            } else {
                "background_resident"
            };
            return wait_without_force_kill(
                &validated_prefixes,
                self_sid,
                include_detached,
                stage1_deadline,
                non_visible,
            );
        }
        let now = Instant::now();
        if now >= stage2_deadline {
            break;
        }
        let sleep_for = CLOSE_POLL_INTERVAL.min(stage2_deadline.saturating_duration_since(now));
        if !sleep_for.is_zero() {
            thread::sleep(sleep_for);
        }
    }

    // Default mode hard guard: NEVER call TerminateProcess without explicit user confirmation.
    // Report remaining windowless/tray processes as `background_resident` so the caller/UI can prompt.
    if !opts.confirm_background_exit {
        let matched = find_matching_processes(&validated_prefixes, self_sid, include_detached)?;
        if matched.is_empty() {
            return Ok(GracefulCloseResponse {
                ok: true,
                closed: true,
                remaining_pids: Vec::new(),
                reason: Some("clean_exit".to_string()),
            });
        }
        let windows = collect_windows_for_pids(&pid_set(&matched))?;
        let reason = if windows.has_visible() {
            "visible_window_open"
        } else {
            "background_resident"
        };
        return Ok(GracefulCloseResponse {
            ok: true,
            closed: false,
            remaining_pids: sorted_pids(&matched),
            reason: Some(reason.to_string()),
        });
    }

    // Stage 3a: Re-confirm 0 visible top-level windows, then terminate root processes first.
    let stage3_matched = find_matching_processes(&validated_prefixes, self_sid, include_detached)?;
    if stage3_matched.is_empty() {
        return Ok(GracefulCloseResponse {
            ok: true,
            closed: true,
            remaining_pids: Vec::new(),
            reason: Some("clean_exit".to_string()),
        });
    }
    let stage3_windows = collect_windows_for_pids(&pid_set(&stage3_matched))?;
    if stage3_windows.has_visible() {
        return Ok(GracefulCloseResponse {
            ok: true,
            closed: false,
            remaining_pids: sorted_pids(&stage3_matched),
            reason: Some("visible_window_open".to_string()),
        });
    }

    let stage3_ct: HashMap<u32, Option<u64>> = stage3_matched
        .iter()
        .map(|m| (m.pid, m.creation_time))
        .collect();
    for root_pid in select_root_pids(&stage3_matched) {
        let ct = stage3_ct.get(&root_pid).copied().flatten();
        terminate_matching_pid(root_pid, ct, &validated_prefixes, self_sid, include_detached);
    }

    let root_wait_deadline = Instant::now() + STAGE3_ROOT_WAIT_DURATION;
    loop {
        let remaining = find_matching_processes(&validated_prefixes, self_sid, include_detached)?;
        if remaining.is_empty() {
            return Ok(GracefulCloseResponse {
                ok: true,
                closed: true,
                remaining_pids: Vec::new(),
                reason: Some("background_terminated".to_string()),
            });
        }
        let windows = collect_windows_for_pids(&pid_set(&remaining))?;
        if windows.has_visible() {
            return Ok(GracefulCloseResponse {
                ok: true,
                closed: false,
                remaining_pids: sorted_pids(&remaining),
                reason: Some("visible_window_open".to_string()),
            });
        }
        let now = Instant::now();
        if now >= root_wait_deadline {
            break;
        }
        let sleep_for = CLOSE_POLL_INTERVAL.min(root_wait_deadline.saturating_duration_since(now));
        if !sleep_for.is_zero() {
            thread::sleep(sleep_for);
        }
    }

    // Stage 3b: Re-confirm 0 visible top-level windows, then terminate any remaining windowless processes.
    let remaining = find_matching_processes(&validated_prefixes, self_sid, include_detached)?;
    if remaining.is_empty() {
        return Ok(GracefulCloseResponse {
            ok: true,
            closed: true,
            remaining_pids: Vec::new(),
            reason: Some("background_terminated".to_string()),
        });
    }
    let remaining_windows = collect_windows_for_pids(&pid_set(&remaining))?;
    if remaining_windows.has_visible() {
        return Ok(GracefulCloseResponse {
            ok: true,
            closed: false,
            remaining_pids: sorted_pids(&remaining),
            reason: Some("visible_window_open".to_string()),
        });
    }

    for proc_item in &remaining {
        terminate_matching_pid(
            proc_item.pid,
            proc_item.creation_time,
            &validated_prefixes,
            self_sid,
            include_detached,
        );
    }

    let rem_wait_deadline = Instant::now() + STAGE3_REMAINING_WAIT_DURATION;
    loop {
        let still = find_matching_processes(&validated_prefixes, self_sid, include_detached)?;
        if still.is_empty() {
            return Ok(GracefulCloseResponse {
                ok: true,
                closed: true,
                remaining_pids: Vec::new(),
                reason: Some("background_terminated".to_string()),
            });
        }
        let now = Instant::now();
        if now >= rem_wait_deadline {
            return Ok(GracefulCloseResponse {
                ok: true,
                closed: false,
                remaining_pids: sorted_pids(&still),
                reason: Some("timeout".to_string()),
            });
        }
        let sleep_for = CLOSE_POLL_INTERVAL.min(rem_wait_deadline.saturating_duration_since(now));
        if !sleep_for.is_zero() {
            thread::sleep(sleep_for);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::mem::offset_of;

    #[test]
    fn x64_peb_and_rtl_params_offsets_match_windows_abi() {
        #[cfg(target_pointer_width = "64")]
        {
            assert_eq!(offset_of!(PEB, ProcessParameters), 0x20);
            assert_eq!(offset_of!(RtlUserProcessParametersHead, command_line), 0x70);
            assert_eq!(offset_of!(RtlUserProcessParametersHead, environment), 0x80);
            assert_eq!(size_of::<RtlUserProcessParametersHead>(), 0x88);
        }
    }

    #[test]
    fn validate_close_prefix_rejects_dangerous_inputs() {
        for bad in [
            "",
            "   ",
            "C:\\Apps\\bad\0dir",
            r"C:\Apps\*",
            r"C:\Apps\App?",
            "Antigravity",
            r".\Antigravity",
            r"..\Antigravity",
            r"C:Antigravity",
            r"\Program Files\Antigravity",
            r"C:\Program Files\..\Windows\System32",
            r"C:\Apps\a\..\b",
            r"C:\Apps\..",
            r"\\server\share\Antigravity",
            r"\\?\UNC\server\share\Antigravity",
            r"\\?\uNc\server\share\Antigravity",
            r"\\.\pipe\gravitybox-test",
            r"C:\",
            r"C:/",
            r"D:\\\",
            r"C:\Windows",
            r"C:\Windows\",
            r"c:/windows/system32",
            r"C:\Windows\System32\cmd.exe",
        ] {
            let err = validate_close_prefix(bad).unwrap_err();
            assert_eq!(err.code, "INVALID_ARGS", "expected INVALID_ARGS for {bad}");
            let close_err = app_graceful_close(&[bad.to_string()], GracefulCloseOptions::default())
                .unwrap_err();
            assert_eq!(close_err.code, "INVALID_ARGS");
        }

        if let Ok(sys_root) = std::env::var("SystemRoot") {
            assert_eq!(
                validate_close_prefix(&sys_root).unwrap_err().code,
                "INVALID_ARGS"
            );
            assert_eq!(
                validate_close_prefix(&format!(r"{sys_root}\System32"))
                    .unwrap_err()
                    .code,
                "INVALID_ARGS"
            );
        }

        // Valid local application directories must pass
        assert!(validate_close_prefix(r"C:\Program Files\Antigravity").is_ok());
        assert!(
            validate_close_prefix(r"C:\Users\demo\AppData\Local\Programs\Antigravity").is_ok()
        );
    }

    #[test]
    fn same_user_sid_matches_current_process() {
        let self_user = TokenUserBuffer::from_current_process().expect("current user SID");
        let self_sid = self_user.sid_ptr().expect("sid_ptr");
        let self_handle = OwnedHandle::new(unsafe {
            OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, std::process::id())
        })
        .expect("OpenProcess self");
        assert!(process_has_same_user_sid(self_handle.as_raw(), self_sid));
    }

    #[test]
    fn parses_csrf_token_from_cmdline() {
        assert_eq!(
            extract_csrf_token_from_cmdline(r#""C:\app\ls.exe" --csrf_token=tok_123 --port 8080"#),
            Some("tok_123".to_string())
        );
        assert_eq!(
            extract_csrf_token_from_cmdline(r#"ls.exe --csrf_token tok_456 --other"#),
            Some("tok_456".to_string())
        );
        assert_eq!(
            extract_csrf_token_from_cmdline(r#"ls.exe --csrf_token="tok_789""#),
            Some("tok_789".to_string())
        );
        assert_eq!(
            extract_csrf_token_from_cmdline(r#"ls.exe --csrf_token_other=bad --foo bar"#),
            None
        );
        assert_eq!(
            extract_csrf_token_from_cmdline(r#"ls.exe --csrf_token --next-flag"#),
            None
        );
    }

    #[test]
    fn parses_csrf_token_from_utf16_env_block() {
        let mut block: Vec<u16> = Vec::new();
        for entry in [
            "PATH=C:\\Windows\\System32",
            "ANTIGRAVITY_SERVER_CSRF_TOKEN=unit-csrf-sample-value",
            "ANTIGRAVITY_CSRF_TOKEN=fallback-value",
            "ANTIGRAVITY_LS_ADDRESS=localhost:54398",
            "TEMP=C:\\Temp",
        ] {
            block.extend(entry.encode_utf16());
            block.push(0);
        }
        block.push(0);

        let scan = scan_env_utf16_for_csrf(&block);
        assert_eq!(scan.csrf_token.as_deref(), Some("unit-csrf-sample-value"));
        assert_eq!(scan.ls_port, Some(54398));

        // Sidecar fallback when ANTIGRAVITY_SERVER_CSRF_TOKEN is absent
        let mut sidecar_block: Vec<u16> = Vec::new();
        for entry in [
            "ANTIGRAVITY_CSRF_TOKEN=sidecar-unit-token",
            "ANTIGRAVITY_LS_ADDRESS=127.0.0.1:50409",
        ] {
            sidecar_block.extend(entry.encode_utf16());
            sidecar_block.push(0);
        }
        sidecar_block.push(0);
        let sidecar_scan = scan_env_utf16_for_csrf(&sidecar_block);
        assert_eq!(sidecar_scan.csrf_token.as_deref(), Some("sidecar-unit-token"));
        assert_eq!(sidecar_scan.ls_port, Some(50409));

        let empty: Vec<u16> = vec![0, 0];
        assert_eq!(scan_env_utf16_for_csrf(&empty), EnvCsrfScan::default());
    }

    #[test]
    fn app_processes_finds_current_test_process() {
        let exe = std::env::current_exe().expect("current_exe");
        let dir = exe.parent().expect("parent").to_string_lossy().to_string();
        let res = app_processes(&[dir]).expect("app_processes");
        assert!(res.ok);
        let self_pid = std::process::id();
        assert!(res.processes.iter().any(|p| p.pid == self_pid));
    }

    #[test]
    fn select_root_pids_identifies_tree_roots() {
        let tree = vec![
            MatchedProcess { pid: 100, parent_pid: 1, creation_time: None },
            MatchedProcess { pid: 101, parent_pid: 100, creation_time: None },
            MatchedProcess { pid: 102, parent_pid: 101, creation_time: None },
            MatchedProcess { pid: 200, parent_pid: 55, creation_time: None },
        ];
        assert_eq!(select_root_pids(&tree), vec![100, 200]);

        // Degenerate cycle fallback returns all matched PIDs
        let cycle = vec![
            MatchedProcess { pid: 10, parent_pid: 20, creation_time: None },
            MatchedProcess { pid: 20, parent_pid: 10, creation_time: None },
        ];
        assert_eq!(select_root_pids(&cycle), vec![10, 20]);
    }

    #[test]
    fn window_snapshot_visible_guard_and_target_priority() {
        let mut snap = WindowSnapshot::default();
        assert!(!snap.has_visible());
        assert!(snap.visible_close_targets().is_empty());
        assert!(snap.hidden_close_targets().is_empty());

        let h_hidden = 1usize as HWND;
        let h_owned_vis = 2usize as HWND;
        let h_unowned_vis = 3usize as HWND;

        snap.hidden_unowned.push(h_hidden);
        assert!(!snap.has_visible());
        assert_eq!(snap.hidden_close_targets(), &[h_hidden]);

        // Even an owned visible dialog (e.g. Save changes prompt) triggers has_visible()
        snap.visible_owned.push(h_owned_vis);
        assert!(snap.has_visible());
        assert_eq!(snap.visible_close_targets(), &[h_owned_vis]);

        // When unowned visible window also exists, visible_close_targets prioritizes unowned main window
        snap.visible_unowned.push(h_unowned_vis);
        assert!(snap.has_visible());
        assert_eq!(snap.visible_close_targets(), &[h_unowned_vis]);
    }

    #[test]
    fn app_graceful_close_returns_closed_when_no_matching_process() {
        let res = app_graceful_close(
            &[r"C:\__gravitybox_nonexistent_app_dir__".to_string()],
            GracefulCloseOptions {
                timeout_ms: 200,
                confirm_background_exit: false,
                grace_ms: 100,
                include_detached_daemons: false,
            },
        )
        .expect("app_graceful_close");
        assert!(res.ok);
        assert!(res.closed);
        assert!(res.remaining_pids.is_empty());
        assert_eq!(res.reason.as_deref(), Some("clean_exit"));
    }

    struct TempDummyHarness {
        dir: std::path::PathBuf,
        children: Vec<std::process::Child>,
    }

    impl TempDummyHarness {
        fn new(tag: &str) -> Self {
            use std::time::{SystemTime, UNIX_EPOCH};
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let dir = std::env::temp_dir().join(format!(
                "gravitybox-close-test-{tag}-{}-{nanos}",
                std::process::id()
            ));
            std::fs::create_dir_all(&dir).expect("create temp test dir");
            Self {
                dir,
                children: Vec::new(),
            }
        }

        fn spawn_dummy(&mut self, exe_name: &str, ping_count: &str) -> u32 {
            use std::os::windows::process::CommandExt;
            use std::process::{Command, Stdio};
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;

            let sys_root = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".to_string());
            let src_ping = std::path::PathBuf::from(sys_root)
                .join("System32")
                .join("PING.EXE");
            let dst = self.dir.join(exe_name);
            if !dst.exists() {
                std::fs::copy(&src_ping, &dst).expect("copy ping.exe to temp dir");
            }
            let child = Command::new(&dst)
                .args(["127.0.0.1", "-n", ping_count])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .creation_flags(CREATE_NO_WINDOW)
                .spawn()
                .expect("spawn dummy process");
            let pid = child.id();
            self.children.push(child);
            pid
        }

        fn dir_str(&self) -> String {
            self.dir.to_string_lossy().to_string()
        }
    }

    impl Drop for TempDummyHarness {
        fn drop(&mut self) {
            for child in &mut self.children {
                let _ = child.kill();
                let _ = child.wait();
            }
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    #[test]
    fn app_graceful_close_default_mode_reports_background_resident_and_never_kills() {
        let mut harness = TempDummyHarness::new("default");
        let pid = harness.spawn_dummy("Antigravity_bg.exe", "30");

        let res = app_graceful_close(
            &[harness.dir_str()],
            GracefulCloseOptions {
                timeout_ms: 5000,
                confirm_background_exit: false,
                grace_ms: 200,
                include_detached_daemons: false,
            },
        )
        .expect("app_graceful_close default");

        assert!(res.ok);
        assert!(!res.closed);
        assert_eq!(res.reason.as_deref(), Some("background_resident"));
        assert!(res.remaining_pids.contains(&pid));
        assert!(
            harness.children[0].try_wait().unwrap().is_none(),
            "default mode must never force-kill headless background process"
        );
    }

    #[test]
    fn app_graceful_close_confirm_background_exit_cleans_up_windowless_processes() {
        let mut harness = TempDummyHarness::new("confirm-bg");
        let _pid1 = harness.spawn_dummy("Antigravity_main.exe", "30");
        let _pid2 = harness.spawn_dummy("Antigravity_sidecar.exe", "30");

        let res = app_graceful_close(
            &[harness.dir_str()],
            GracefulCloseOptions {
                timeout_ms: 5000,
                confirm_background_exit: true,
                grace_ms: 250,
                include_detached_daemons: false,
            },
        )
        .expect("app_graceful_close confirm_background_exit");

        assert!(res.ok);
        assert!(res.closed);
        assert!(res.remaining_pids.is_empty());
        assert_eq!(res.reason.as_deref(), Some("background_terminated"));

        for child in &mut harness.children {
            let status = child.wait().expect("wait terminated dummy");
            assert!(!status.success());
        }
    }

    #[test]
    fn app_graceful_close_reports_clean_exit_when_process_exits_naturally() {
        let mut harness = TempDummyHarness::new("clean");
        let _pid = harness.spawn_dummy("Antigravity_short.exe", "2");

        let res = app_graceful_close(
            &[harness.dir_str()],
            GracefulCloseOptions {
                timeout_ms: 5000,
                confirm_background_exit: true,
                grace_ms: 800,
                include_detached_daemons: false,
            },
        )
        .expect("app_graceful_close clean exit");

        assert!(res.ok);
        assert!(res.closed);
        assert!(res.remaining_pids.is_empty());
        assert_eq!(res.reason.as_deref(), Some("clean_exit"));
    }

    #[test]
    fn app_processes_access_denied_policy_enforces_core_exes_even_without_prefixes() {
        let empty: Vec<String> = Vec::new();
        let scoped = vec![r"C:\Program Files\Antigravity".to_string()];

        assert!(should_fail_on_access_denied(&empty, ERROR_ACCESS_DENIED, "Antigravity.exe"));
        assert!(should_fail_on_access_denied(&empty, ERROR_ACCESS_DENIED, "antigravity.exe"));
        assert!(should_fail_on_access_denied(
            &empty,
            ERROR_ACCESS_DENIED,
            "language_server_windows_x64.exe"
        ));
        assert!(!should_fail_on_access_denied(&empty, ERROR_ACCESS_DENIED, "agy.exe"));
        assert!(should_fail_on_access_denied(&scoped, ERROR_ACCESS_DENIED, "agy.exe"));
        assert!(!should_fail_on_access_denied(&scoped, ERROR_ACCESS_DENIED, "svchost.exe"));
        assert!(!should_fail_on_access_denied(&empty, 0, "Antigravity.exe"));
    }

    #[test]
    fn close_timing_clamps_extreme_timeouts_and_adapts_short_stable_duration() {
        let (t_max, g_max, s_max) = compute_close_timing(GracefulCloseOptions {
            timeout_ms: u64::MAX,
            confirm_background_exit: false,
            grace_ms: u64::MAX,
            include_detached_daemons: false,
        });
        assert_eq!(t_max, Duration::from_millis(MAX_CLOSE_TIMEOUT_MS));
        assert_eq!(g_max, Duration::from_millis(MAX_CLOSE_GRACE_MS));
        assert_eq!(s_max, ZERO_VISIBLE_STABLE_DURATION);
        let _ = Instant::now() + t_max;
        let _ = Instant::now() + g_max;

        let (t_short, g_short, s_short) = compute_close_timing(GracefulCloseOptions {
            timeout_ms: 1000,
            confirm_background_exit: true,
            grace_ms: 250,
            include_detached_daemons: false,
        });
        assert_eq!(t_short, Duration::from_millis(1000));
        assert_eq!(g_short, Duration::from_millis(250));
        assert_eq!(s_short, Duration::from_millis(500));

        let (t_normal, _, s_normal) = compute_close_timing(GracefulCloseOptions {
            timeout_ms: 18_000,
            confirm_background_exit: false,
            grace_ms: 2500,
            include_detached_daemons: false,
        });
        assert_eq!(t_normal, Duration::from_millis(18_000));
        assert_eq!(s_normal, ZERO_VISIBLE_STABLE_DURATION);
    }

    #[test]
    fn app_graceful_close_handles_extreme_timeout_and_short_timeout_bounds() {
        let res_max = app_graceful_close(
            &[r"C:\__gravitybox_nonexistent_app_dir__".to_string()],
            GracefulCloseOptions {
                timeout_ms: u64::MAX,
                confirm_background_exit: false,
                grace_ms: u64::MAX,
                include_detached_daemons: false,
            },
        )
        .expect("u64::MAX timeout must not panic");
        assert!(res_max.ok && res_max.closed);

        let mut harness = TempDummyHarness::new("short-timeout");
        let _pid = harness.spawn_dummy("Antigravity_short_bound.exe", "30");
        let res_short = app_graceful_close(
            &[harness.dir_str()],
            GracefulCloseOptions {
                timeout_ms: 1000,
                confirm_background_exit: true,
                grace_ms: 150,
                include_detached_daemons: false,
            },
        )
        .expect("1000ms timeout must reach stage 2/3");
        assert!(res_short.ok && res_short.closed);
        assert_eq!(res_short.reason.as_deref(), Some("background_terminated"));
    }

    #[test]
    fn session_filter_skips_other_sessions_but_fails_closed_for_same_or_unknown_session() {
        let mut sessions = HashMap::new();
        sessions.insert(100, 1);
        sessions.insert(200, 1);
        sessions.insert(300, 2);

        assert!(!is_other_session(&sessions, Some(1), 200));
        assert!(is_other_session(&sessions, Some(1), 300));
        assert!(!is_other_session(&sessions, Some(1), 999));
        assert!(!is_other_session(&sessions, None, 300));

        assert!(!should_fail_on_access_denied_for_session(
            &[],
            ERROR_ACCESS_DENIED,
            "Antigravity.exe",
            true
        ));
        assert!(should_fail_on_access_denied_for_session(
            &[],
            ERROR_ACCESS_DENIED,
            "Antigravity.exe",
            false
        ));
        assert!(should_fail_on_access_denied_for_session(
            &[],
            ERROR_ACCESS_DENIED,
            "language_server_windows_x64.exe",
            false
        ));
    }

    #[test]
    fn snapshot_process_sessions_records_current_process() {
        let sessions = snapshot_process_sessions();
        assert!(
            sessions.contains_key(&std::process::id()),
            "expected NtQuerySystemInformation to include current test pid"
        );
    }

    #[test]
    fn proxy_env_scanner_redacts_credentials_and_ignores_unrelated_vars() {
        let block = "SECRET_TOKEN=topsecret\0https_proxy=http://alice:s3cr3t@127.0.0.1:10808/\0HTTP_PROXY=http://127.0.0.1:7890\0ALL_PROXY=socks5://bob:pw@127.0.0.1:10808\0NO_PROXY=127.0.0.1,localhost,::1\0NODE_USE_ENV_PROXY=1\0\0";
        let words: Vec<u16> = block.encode_utf16().collect();
        let scan = scan_env_utf16_for_proxy(&words);
        assert_eq!(scan.https_proxy.as_deref(), Some("http://127.0.0.1:10808"));
        assert_eq!(scan.http_proxy.as_deref(), Some("http://127.0.0.1:7890"));
        assert_eq!(scan.all_proxy.as_deref(), Some("socks5://127.0.0.1:10808"));
        assert_eq!(scan.no_proxy.as_deref(), Some("127.0.0.1,localhost,::1"));
        assert_eq!(scan.node_use_env_proxy.as_deref(), Some("1"));
        let serialized = serde_json::to_string(&ProxyProcessInfo {
            pid: 42,
            ppid: 1,
            kind: "main".to_string(),
            exe_path: r"C:\Programs\Antigravity\Antigravity.exe".to_string(),
            env_readable: true,
            https_proxy: scan.https_proxy,
            http_proxy: scan.http_proxy,
            all_proxy: scan.all_proxy,
            no_proxy: scan.no_proxy,
            node_use_env_proxy: scan.node_use_env_proxy,
            cli_proxy_server: extract_cli_proxy_server(
                r#""C:\Antigravity.exe" --remote-debugging-port=0 --proxy-server=http://alice:s3cr3t@127.0.0.1:7890"#,
            ),
            cli_proxy_server_rejected: false,
        })
        .unwrap();
        assert!(!serialized.contains("s3cr3t"));
        assert!(!serialized.contains("alice"));
        assert!(!serialized.contains("topsecret"));
        assert!(serialized.contains(r#""cliProxyServer":"http://127.0.0.1:7890""#));
    }

    #[test]
    fn extract_cli_proxy_server_handles_rules_quotes_and_redaction() {
        assert_eq!(
            extract_cli_proxy_server(
                r#"Antigravity.exe --proxy-server="http=u:p@127.0.0.1:7890;https=u:p@127.0.0.1:7891""#
            )
            .as_deref(),
            Some("http=127.0.0.1:7890;https=127.0.0.1:7891")
        );
        assert_eq!(
            extract_cli_proxy_server("Antigravity.exe --remote-debugging-port=0"),
            None
        );
    }

    #[test]
    fn redact_proxy_url_ignores_nested_scheme_inside_query_of_bare_authority() {
        // Scheme-less authority with userinfo whose query embeds another URL.
        for raw in [
            "synthuser:SYNTH_SECRET@127.0.0.1:7890/?next=http://example.invalid/",
            "synthuser:SYNTH_SECRET@127.0.0.1:7890?next=https://example.invalid",
            "synthuser:SYNTH_SECRET@127.0.0.1:7890#frag://x",
        ] {
            let out = redact_proxy_url_credentials(raw).unwrap();
            assert_eq!(out, "127.0.0.1:7890", "{raw}");
        }
        // Valid schemes keep working.
        assert_eq!(
            redact_proxy_url_credentials("socks5h://u:SYNTH_SECRET@127.0.0.1:1080/?n=http://x")
                .as_deref(),
            Some("socks5h://127.0.0.1:1080")
        );
        // Rule-list target with nested `://` in its query is still ambiguous -> rejected.
        let scan = scan_cli_proxy_server(
            r#"Antigravity.exe --proxy-server="http=synthuser:SYNTH_SECRET@127.0.0.1:7890/?n=http://x;https=http://127.0.0.1:7891""#,
        );
        assert_eq!(scan.value, None);
        assert!(scan.rejected);
        // Serialized helper payload carries no identity markers.
        let cmd = "Antigravity.exe --proxy-server=synthuser:SYNTH_SECRET@127.0.0.1:7890/?next=http://example.invalid/";
        let scan = scan_cli_proxy_server(cmd);
        assert_eq!(scan.value.as_deref(), Some("127.0.0.1:7890"));
        let serialized = serde_json::to_string(&ProxyProcessInfo {
            pid: 1,
            ppid: 0,
            kind: "main".to_string(),
            exe_path: r"C:\Antigravity\Antigravity.exe".to_string(),
            env_readable: true,
            https_proxy: redact_proxy_url_credentials(
                "synthuser:SYNTH_SECRET@127.0.0.1:7890/?next=http://example.invalid/",
            ),
            http_proxy: None,
            all_proxy: None,
            no_proxy: None,
            node_use_env_proxy: None,
            cli_proxy_server: scan.value,
            cli_proxy_server_rejected: scan.rejected,
        })
        .unwrap();
        assert!(!serialized.contains("SYNTH_SECRET"));
        assert!(!serialized.contains("synthuser"));
    }

    #[test]
    fn scan_cli_proxy_server_flags_ambiguous_rules_as_rejected() {
        // No flag at all: not rejected.
        assert_eq!(
            scan_cli_proxy_server("Antigravity.exe --remote-debugging-port=0"),
            CliProxyServerScan::default()
        );
        // Trailing `/` rule list stays a two-rule list and is not rejected.
        let trailing = scan_cli_proxy_server(
            r#"Antigravity.exe --proxy-server="http=http://127.0.0.1:7890/;https=http://127.0.0.1:7891/""#,
        );
        assert!(!trailing.rejected);
        assert_eq!(
            trailing.value.as_deref(),
            Some("http=http://127.0.0.1:7890;https=http://127.0.0.1:7891")
        );
        // Path / query ambiguity: value withheld AND rejected flagged.
        for cmd in [
            r#"Antigravity.exe --proxy-server="http=http://127.0.0.1:7890/p;https=http://u:secret@127.0.0.1:7891""#,
            r#"Antigravity.exe --proxy-server="http=http://127.0.0.1:7890?a=1;https=http://u:secret@127.0.0.1:7891""#,
        ] {
            let scan = scan_cli_proxy_server(cmd);
            assert_eq!(scan.value, None, "{cmd}");
            assert!(scan.rejected, "{cmd}");
        }
        let serialized = serde_json::to_string(&ProxyProcessInfo {
            pid: 1,
            ppid: 0,
            kind: "main".to_string(),
            exe_path: r"C:\Antigravity\Antigravity.exe".to_string(),
            env_readable: true,
            https_proxy: None,
            http_proxy: None,
            all_proxy: None,
            no_proxy: None,
            node_use_env_proxy: None,
            cli_proxy_server: None,
            cli_proxy_server_rejected: true,
        })
        .unwrap();
        assert!(serialized.contains(r#""cliProxyServerRejected":true"#));
        assert!(!serialized.contains("secret"));
    }

    #[test]
    fn classify_proxy_inspect_kind_selects_main_and_language_server_only() {
        let mut parents = HashMap::new();
        let mut names = HashMap::new();
        parents.insert(10, 1);
        parents.insert(11, 10);
        parents.insert(12, 10);
        names.insert(1, "explorer.exe".to_string());
        names.insert(10, "Antigravity.exe".to_string());
        names.insert(11, "Antigravity.exe".to_string());
        names.insert(12, "language_server_windows_x64.exe".to_string());

        assert_eq!(
            classify_proxy_inspect_kind(
                10,
                r"C:\Antigravity\Antigravity.exe",
                r#""C:\Antigravity\Antigravity.exe" --remote-debugging-port=0"#,
                &parents,
                &names
            ),
            Some("main")
        );
        assert_eq!(
            classify_proxy_inspect_kind(
                11,
                r"C:\Antigravity\Antigravity.exe",
                r#""C:\Antigravity\Antigravity.exe" --type=renderer"#,
                &parents,
                &names
            ),
            None
        );
        assert_eq!(
            classify_proxy_inspect_kind(
                11,
                r"C:\Antigravity\Antigravity.exe",
                "",
                &parents,
                &names
            ),
            None
        );
        assert_eq!(
            classify_proxy_inspect_kind(
                10,
                r"C:\Antigravity\Antigravity.exe",
                "",
                &parents,
                &names
            ),
            Some("main")
        );
        assert_eq!(
            classify_proxy_inspect_kind(
                12,
                r"C:\Antigravity\resources\language_server_windows_x64.exe",
                "",
                &parents,
                &names
            ),
            Some("language_server")
        );
        assert_eq!(
            classify_proxy_inspect_kind(
                13,
                r"C:\Antigravity\chrome_crashpad_handler.exe",
                "",
                &parents,
                &names
            ),
            None
        );
    }

    #[test]
    fn classify_app_process_role_ignores_crashpad_substring_in_ordinary_args() {
        let parents = HashMap::new();
        let names = HashMap::new();
        assert_eq!(
            classify_app_process_role(
                100,
                r"C:\Antigravity\Antigravity.exe",
                r#""C:\Antigravity\Antigravity.exe" C:\workspace\chrome_crashpad_handler.rs"#,
                &parents,
                &names
            ),
            "ui"
        );
        assert_eq!(
            classify_app_process_role(
                101,
                r"C:\Antigravity\chrome_crashpad_handler.exe",
                r#""C:\Antigravity\chrome_crashpad_handler.exe" --monitor-self"#,
                &parents,
                &names
            ),
            "crashpad"
        );
        assert_eq!(
            classify_app_process_role(
                102,
                "",
                r#""C:\Antigravity\chrome_crashpad_handler.exe" --monitor-self"#,
                &parents,
                &names
            ),
            "crashpad"
        );
    }

    #[test]
    fn close_candidate_filter_excludes_detached_daemon_crashpad_and_unverifiable_non_ui() {
        let mut parents = HashMap::new();
        let mut names = HashMap::new();
        parents.insert(10, 1);
        parents.insert(11, 10);
        parents.insert(12, 10);
        parents.insert(20, 1);
        parents.insert(21, 1);
        parents.insert(22, 10);
        names.insert(1, "explorer.exe".to_string());
        names.insert(10, "Antigravity.exe".to_string());
        names.insert(11, "Antigravity.exe".to_string());
        names.insert(12, "language_server_windows_x64.exe".to_string());
        names.insert(20, "language_server_windows_x64.exe".to_string());
        names.insert(21, "node.exe".to_string());
        names.insert(22, "node.exe".to_string());

        // Main UI & attached Chromium child are closable.
        assert!(should_include_process_for_close(
            10,
            r"C:\Antigravity\Antigravity.exe",
            "",
            false,
            &parents,
            &names,
            false
        ));
        assert!(should_include_process_for_close(
            11,
            r"C:\Antigravity\Antigravity.exe",
            "--type=renderer",
            true,
            &parents,
            &names,
            false
        ));
        // Attached language_server under Antigravity.exe tree with readable VM is UI-owned.
        assert!(should_include_process_for_close(
            12,
            r"C:\Antigravity\resources\language_server_windows_x64.exe",
            "",
            true,
            &parents,
            &names,
            false
        ));
        // Detached language_server & detached sidecar must NEVER be included by default.
        assert!(!should_include_process_for_close(
            20,
            r"C:\Antigravity\resources\language_server_windows_x64.exe",
            "",
            true,
            &parents,
            &names,
            false
        ));
        assert!(!should_include_process_for_close(
            21,
            r"C:\Antigravity\resources\node.exe",
            "node.exe sidecar_sdk/index.js",
            true,
            &parents,
            &names,
            false
        ));
        // Only when explicitly requested via include_detached_daemons are detached daemons included,
        // while crashpad & other processes remain excluded.
        assert!(should_include_process_for_close(
            20,
            r"C:\Antigravity\resources\language_server_windows_x64.exe",
            "",
            true,
            &parents,
            &names,
            true
        ));
        assert!(should_include_process_for_close(
            21,
            r"C:\Antigravity\resources\node.exe",
            "node.exe sidecar_sdk/index.js",
            true,
            &parents,
            &names,
            true
        ));
        assert!(should_include_process_for_close(
            20,
            r"C:\Antigravity\resources\language_server_windows_x64.exe",
            "",
            false,
            &parents,
            &names,
            true
        ));
        // Without VM_READ, unverifiable non-antigravity executables must remain excluded.
        assert!(!should_include_process_for_close(
            22,
            r"C:\Antigravity\resources\node.exe",
            "",
            false,
            &parents,
            &names,
            false
        ));
        assert!(!should_include_process_for_close(
            22,
            r"C:\Antigravity\resources\node.exe",
            "",
            false,
            &parents,
            &names,
            true
        ));
        // Crashpad is always excluded.
        assert!(!should_include_process_for_close(
            30,
            r"C:\Antigravity\chrome_crashpad_handler.exe",
            "",
            true,
            &parents,
            &names,
            false
        ));
        assert!(!should_include_process_for_close(
            30,
            r"C:\Antigravity\chrome_crashpad_handler.exe",
            "",
            true,
            &parents,
            &names,
            true
        ));
        assert!(is_terminable_antigravity_role("ui", false));
        assert!(!is_terminable_antigravity_role("detached_daemon", false));
        assert!(is_terminable_antigravity_role("detached_daemon", true));
        assert!(!is_terminable_antigravity_role("crashpad", true));
        assert!(!is_terminable_antigravity_role("other", true));
    }

    #[test]
    fn redact_proxy_entry_or_rules_rejects_rule_list_with_invalid_segment() {
        assert_eq!(
            redact_proxy_entry_or_rules("http=http://127.0.0.1:7890;https=http://user:SYNTH_SECRET@"),
            None
        );
        assert_eq!(
            redact_proxy_entry_or_rules("http=http://;https=http://127.0.0.1:7891"),
            None
        );
        let scan = scan_cli_proxy_server(
            r#"Antigravity.exe --proxy-server="http=http://127.0.0.1:7890;https=http://user:SYNTH_SECRET@""#,
        );
        assert_eq!(scan.value, None);
        assert!(scan.rejected);
    }

    #[test]
    fn read_remote_env_utf16_reads_over_32kib_without_reallocation() {
        let mut env_str = format!("PAD={}\0", "A".repeat(18_000));
        env_str.push_str("ANTIGRAVITY_SERVER_CSRF_TOKEN=tok_over_32k\0\0");
        let env_words: Vec<u16> = env_str.encode_utf16().collect();
        let env_bytes = env_words.len() * size_of::<u16>();
        assert!(env_bytes > 32 * 1024);

        let self_handle = OwnedHandle::new(unsafe {
            OpenProcess(
                windows_sys::Win32::System::Threading::PROCESS_QUERY_INFORMATION | PROCESS_VM_READ,
                0,
                std::process::id(),
            )
        })
        .expect("OpenProcess self VM_READ");

        let scan = read_remote_env_utf16_with(
            self_handle.as_raw(),
            env_words.as_ptr() as u64,
            Some(env_bytes),
            |words| {
                assert!(words.len() > 16_384);
                scan_env_utf16_for_csrf(words)
            },
        )
        .expect("read_remote_env_utf16_with over 32 KiB");
        assert_eq!(scan.csrf_token.as_deref(), Some("tok_over_32k"));
    }

    #[test]
    fn env_csrf_scan_allows_port_check_before_take_and_drop() {
        let env_words: Vec<u16> = "ANTIGRAVITY_SERVER_CSRF_TOKEN=tok_drop_check\0\0"
            .encode_utf16()
            .collect();
        let mut scan = scan_env_utf16_for_csrf(&env_words);
        assert_eq!(scan.ls_port, None);
        assert_eq!(scan.csrf_token.take().as_deref(), Some("tok_drop_check"));
        assert!(scan.csrf_token.is_none());
        drop(scan);
    }

    #[test]
    fn redact_sensitive_cmd_line_strips_tokens_and_proxy_credentials() {
        let raw = r#"language_server.exe --app_data_dir antigravity --csrf_token=tok_secret_123 --csrf-token "tok_quoted_456" --proxy-server="http://alice:hunter2@127.0.0.1:7890" --token tok_plain_789 https://bob:pw99@example.invalid:8443/path"#;
        let clean = redact_sensitive_cmd_line(raw);
        assert!(clean.contains("--app_data_dir antigravity"));
        assert!(!clean.contains("tok_secret_123"));
        assert!(!clean.contains("tok_quoted_456"));
        assert!(!clean.contains("tok_plain_789"));
        assert!(!clean.contains("hunter2"));
        assert!(!clean.contains("pw99"));
        assert!(clean.contains("--csrf_token=[REDACTED]"));
        assert!(clean.contains("--csrf-token \"[REDACTED]\""));
        assert!(clean.contains("127.0.0.1:7890"));
        assert!(clean.contains("https://[REDACTED]@example.invalid:8443/path"));

        // R2-P1-02: Non-ASCII / Chinese path and escaped quotes must never panic and must still redact
        let unicode_cmd = r#""C:\Users\中文用户\桌面\Antigravity.exe" --flag-中文值 --csrf_token="ab\"cd_secret" --token --next-flag"#;
        let unicode_clean = redact_sensitive_cmd_line(unicode_cmd);
        assert!(unicode_clean.contains("中文用户"));
        assert!(!unicode_clean.contains("cd_secret"));
        assert!(unicode_clean.contains("--csrf_token=\"[REDACTED]\""));
        assert!(unicode_clean.contains("--next-flag"));
    }
}
