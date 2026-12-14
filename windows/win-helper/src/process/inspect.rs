use std::collections::{HashMap, HashSet};
use std::ffi::c_void;
use std::mem::size_of;

use serde::Serialize;
use windows_sys::Win32::Foundation::ERROR_ACCESS_DENIED;
use windows_sys::Win32::System::WindowsProgramming::SYSTEM_PROCESS_INFORMATION;

use crate::error::HelperError;
use crate::util::{
    TokenUserBuffer, path_file_name_lower, path_matches_prefix, process_has_same_user_sid,
};

use super::env_scan::{EnvProxyScan, scan_env_utf16_for_proxy};
use super::graceful::validate_close_prefix;
use super::peb::{
    ZeroizingString, read_hint_env_size, read_peb_command_line, read_peb_process_params,
    read_remote_env_utf16_with,
};
use super::redact::{redact_sensitive_cmd_line, scan_cli_proxy_server};
use super::{open_process_for_inspect_checked, query_process_exe_path, snapshot_processes};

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

fn is_antigravity_core_exe_name(exe_name: &str) -> bool {
    let lower = exe_name.trim().to_ascii_lowercase();
    lower == "antigravity.exe" || lower.starts_with("language_server")
}

pub(super) fn is_antigravity_related_exe_name(exe_name: &str) -> bool {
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

pub(super) fn snapshot_process_sessions() -> HashMap<u32, u32> {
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

pub(super) fn is_other_session(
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

pub(super) fn classify_app_process_role(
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

#[cfg(test)]
mod tests {
    use super::*;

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
}
