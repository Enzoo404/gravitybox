use crate::config::load_config;
use serde::Serialize;
use std::collections::HashSet;
use std::path::Path;

pub(super) fn has_control_char(s: &str) -> bool {
    s.chars().any(|c| (c as u32) < 0x20 || (c as u32) == 0x7f)
}

pub(super) fn has_control_or_whitespace(s: &str) -> bool {
    s.chars()
        .any(|c| c.is_whitespace() || (c as u32) < 0x20 || (c as u32) == 0x7f)
}

fn percent_decode_lossy(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hi = (bytes[i + 1] as char).to_digit(16);
            let lo = (bytes[i + 2] as char).to_digit(16);
            if let (Some(h), Some(l)) = (hi, lo) {
                out.push(((h << 4) | l) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn contains_redacted_proxy_credentials(userinfo: &str) -> bool {
    let lower_raw = userinfo.to_ascii_lowercase();
    if lower_raw.contains("[redacted]") || lower_raw.contains("%5bredacted%5d") {
        return true;
    }
    let decoded_lower = percent_decode_lossy(userinfo).to_ascii_lowercase();
    decoded_lower.contains("[redacted]")
}

pub(super) fn is_valid_proxy_host(host: &str) -> bool {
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
        // Reject bare disallowed schemes matching Node src/proxy/url.ts DISALLOWED_BARE_SCHEMES
        let lower = trimmed.to_ascii_lowercase();
        if [
            "javascript:",
            "vbscript:",
            "data:",
            "file:",
            "ftp:",
            "mailto:",
            "socks:",
            "socks4:",
            "socks4a:",
            "socks5:",
            "socks5h:",
            "ws:",
            "wss:",
            "about:",
            "blob:",
            "http:",
            "https:",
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
    if remainder.is_empty() || remainder.contains('/') || remainder.contains('?') || remainder.contains('#') {
        return None;
    }

    let (userinfo_prefix, host_port) = if let Some(at_idx) = remainder.rfind('@') {
        let userinfo = &remainder[..at_idx];
        if userinfo.is_empty()
            || has_control_or_whitespace(userinfo)
            || contains_redacted_proxy_credentials(userinfo)
        {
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

pub(crate) fn redact_proxy_url_for_display(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let (scheme_prefix, rest) = super::proxy_inspect::split_proxy_url_scheme(trimmed);
    let (authority, at_idx) = super::proxy_inspect::split_proxy_authority(rest);
    if let Some(at) = at_idx {
        let host = &authority[at + 1..];
        if host.is_empty() {
            return "[REDACTED]".to_string();
        }
        return format!("{scheme_prefix}[REDACTED]@{host}");
    }
    if !super::proxy_inspect::is_likely_proxy_host_port(&authority)
        && !super::proxy_inspect::is_bracketed_host(&authority)
        && !super::proxy_inspect::is_likely_proxy_host(&authority)
        && rest.get(authority.len()..).is_some_and(|tail| tail.contains('@'))
    {
        return "[REDACTED]".to_string();
    }
    format!("{scheme_prefix}{authority}")
}

#[derive(Clone, PartialEq, Eq)]
pub(crate) struct LaunchProxyPlan {
    pub http_url: String,
    pub https_url: String,
    pub no_proxy: String,
}

impl std::fmt::Debug for LaunchProxyPlan {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LaunchProxyPlan")
            .field("http_url", &redact_proxy_url_for_display(&self.http_url))
            .field("https_url", &redact_proxy_url_for_display(&self.https_url))
            .field("no_proxy", &self.no_proxy)
            .finish()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunningProxyInspection {
    pub running_state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub actual_url: Option<String>,
}

#[derive(Clone, PartialEq, Eq)]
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

impl std::fmt::Debug for InspectedProxyProcess {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("InspectedProxyProcess")
            .field("kind", &self.kind)
            .field("env_readable", &self.env_readable)
            .field(
                "https_proxy",
                &self.https_proxy.as_deref().map(redact_proxy_url_for_display),
            )
            .field(
                "http_proxy",
                &self.http_proxy.as_deref().map(redact_proxy_url_for_display),
            )
            .field(
                "all_proxy",
                &self.all_proxy.as_deref().map(redact_proxy_url_for_display),
            )
            .field(
                "cli_proxy_server",
                &self.cli_proxy_server.as_deref().map(redact_proxy_url_for_display),
            )
            .field("cli_proxy_server_rejected", &self.cli_proxy_server_rejected)
            .finish()
    }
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
    let final_https = https_url.or(http_url)?;
    Some((final_http, final_https, sanitize_no_proxy_list(raw_override)))
}

#[cfg(windows)]
pub(super) fn read_windows_system_proxy_env() -> Option<(String, String, String)> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr::null_mut;
    use windows_sys::Win32::Foundation::ERROR_SUCCESS;
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER, KEY_QUERY_VALUE, REG_DWORD,
        REG_EXPAND_SZ, REG_SZ,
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
    let open_res =
        unsafe { RegOpenKeyExW(HKEY_CURRENT_USER, subkey.as_ptr(), 0, KEY_QUERY_VALUE, &mut hkey) };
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
            || !(2..=32_768).contains(&len)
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
        if let Some(ep) = raw_all.as_deref().and_then(normalize_and_validate_http_proxy_url) {
            http_url = Some(ep.clone());
            https_url = Some(ep);
        }
    }

    let final_http = http_url.clone().or_else(|| https_url.clone())?;
    let final_https = https_url.or(http_url)?;
    Some(LaunchProxyPlan {
        http_url: final_http,
        https_url: final_https,
        no_proxy: sanitize_env_no_proxy_list(&raw_no_proxy),
    })
}

#[cfg(windows)]
pub(crate) fn read_windows_system_proxy_plan() -> Option<LaunchProxyPlan> {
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
pub(crate) fn read_windows_system_proxy_plan() -> Option<LaunchProxyPlan> {
    None
}

pub(crate) fn resolve_launch_proxy_plan(state_dir: Option<&Path>) -> Option<LaunchProxyPlan> {
    let dir = state_dir?;
    let cfg = load_config(dir);
    match cfg.antigravity_proxy_mode.as_str() {
        "manual" => normalize_and_validate_http_proxy_url(&cfg.antigravity_proxy_manual_url).map(|url| {
            LaunchProxyPlan {
                http_url: url.clone(),
                https_url: url,
                no_proxy: "127.0.0.1,localhost,::1".to_string(),
            }
        }),
        "system" => read_windows_system_proxy_plan(),
        _ => None,
    }
}

pub(super) fn proxy_url_has_userinfo(url: &str) -> bool {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return false;
    }
    let (_scheme_prefix, rest) = super::proxy_inspect::split_proxy_url_scheme(trimmed);
    let (authority, at_idx) = super::proxy_inspect::split_proxy_authority(rest);
    if at_idx.is_some() {
        return true;
    }
    !super::proxy_inspect::is_likely_proxy_host_port(&authority)
        && !super::proxy_inspect::is_bracketed_host(&authority)
        && !super::proxy_inspect::is_likely_proxy_host(&authority)
        && rest.get(authority.len()..).is_some_and(|tail| tail.contains('@'))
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

pub(super) fn proxy_plan_to_env_pairs(plan: &LaunchProxyPlan) -> Vec<(&'static str, String)> {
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
