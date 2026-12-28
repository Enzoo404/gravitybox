use std::collections::{HashMap, HashSet};
use std::ffi::c_void;
use std::mem::size_of;

use serde::Serialize;
use windows_sys::Win32::Foundation::ERROR_ACCESS_DENIED;
use windows_sys::Win32::System::WindowsProgramming::SYSTEM_PROCESS_INFORMATION;

use crate::error::HelperError;
use crate::util::{
    path_file_name_lower, path_matches_prefix, process_has_same_user_sid, query_process_creation_time,
    TokenUserBuffer,
};

use super::env_scan::{scan_env_utf16_for_proxy, EnvProxyScan};
use super::graceful::validate_close_prefix;
use super::peb::{
    read_hint_env_size, read_peb_command_line, read_peb_process_params, read_remote_env_utf16_with,
    ZeroizingString,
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

#[derive(Serialize, Clone, PartialEq, Eq)]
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

impl std::fmt::Debug for ProxyProcessInfo {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ProxyProcessInfo")
            .field("pid", &self.pid)
            .field("ppid", &self.ppid)
            .field("kind", &self.kind)
            .field("exe_path", &self.exe_path)
            .field("env_readable", &self.env_readable)
            .field("https_proxy", &self.https_proxy.as_deref().map(|_| "[REDACTED]"))
            .field("http_proxy", &self.http_proxy.as_deref().map(|_| "[REDACTED]"))
            .field("all_proxy", &self.all_proxy.as_deref().map(|_| "[REDACTED]"))
            .field("no_proxy", &self.no_proxy)
            .field("node_use_env_proxy", &self.node_use_env_proxy)
            .field(
                "cli_proxy_server",
                &self.cli_proxy_server.as_deref().map(|_| "[REDACTED]"),
            )
            .field("cli_proxy_server_rejected", &self.cli_proxy_server_rejected)
            .finish()
    }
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
    is_antigravity_core_exe_name(&lower) || lower == "agy.exe" || lower == "agy-tunnel.exe"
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
                std::ptr::read_unaligned(base_ptr.add(offset) as *const SYSTEM_PROCESS_INFORMATION)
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
            if step < size_of::<SYSTEM_PROCESS_INFORMATION>() || offset.saturating_add(step) > valid_bytes {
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

fn resolve_current_user_sid_with<T, F, P>(
    fetch_token: F,
    extract_sid: P,
) -> Result<(T, *mut c_void), HelperError>
where
    F: FnOnce() -> Result<T, u32>,
    P: FnOnce(&T) -> Option<*mut c_void>,
{
    let self_user = fetch_token().map_err(|err| HelperError::win32("GetTokenInformation(self)", err))?;
    let sid_ptr = extract_sid(&self_user)
        .filter(|ptr| !ptr.is_null())
        .ok_or_else(|| HelperError::new("TOKEN_SID_FAILED", "failed to resolve current user SID"))?;
    Ok((self_user, sid_ptr))
}

fn resolve_current_user_sid() -> Result<(TokenUserBuffer, *mut c_void), HelperError> {
    resolve_current_user_sid_with(TokenUserBuffer::from_current_process, TokenUserBuffer::sid_ptr)
}

fn should_include_process_for_current_user(
    open_result: Result<(crate::util::OwnedHandle, bool), u32>,
    prefixes: &[String],
    exe_name: &str,
    other_session: bool,
    sid_ptr: *mut c_void,
) -> Result<Option<(crate::util::OwnedHandle, bool)>, HelperError> {
    let (handle, has_vm_read) = match open_result {
        Ok(pair) => pair,
        Err(err) => {
            if should_fail_on_access_denied_for_session(prefixes, err, exe_name, other_session) {
                return Err(HelperError::new(
                    "ACCESS_DENIED",
                    format!("access denied opening matching process ({exe_name})"),
                ));
            }
            return Ok(None);
        }
    };
    if !process_has_same_user_sid(handle.as_raw(), sid_ptr) {
        return Ok(None);
    }
    Ok(Some((handle, has_vm_read)))
}

fn is_proxy_inspect_candidate_exe(exe_name: &str) -> bool {
    let lower = exe_name.to_ascii_lowercase();
    lower == "antigravity.exe" || lower.starts_with("language_server")
}

pub fn app_processes(prefixes: &[String]) -> Result<AppProcessesResponse, HelperError> {
    let entries = snapshot_processes()?;
    let process_sessions = snapshot_process_sessions();
    let current_session_id = process_sessions.get(&std::process::id()).copied();
    let (self_user, sid_ptr) = resolve_current_user_sid()?;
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
        let (handle, has_vm_read, exe_path) = if !prefixes.is_empty() {
            // Two-phase inspection: open with query-only rights and check install prefix first so
            // unrelated session processes never incur PROCESS_VM_READ or token SID queries.
            let query_handle = match super::open_process_query_only_checked(pid) {
                Ok(h) => h,
                Err(err) => {
                    if should_fail_on_access_denied_for_session(prefixes, err, &entry.exe_name, other_session)
                    {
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
            let Some(path) = query_process_exe_path(query_handle.as_raw()) else {
                continue;
            };
            if !prefixes.iter().any(|p| path_matches_prefix(&path, p)) {
                continue;
            }
            if !process_has_same_user_sid(query_handle.as_raw(), sid_ptr) {
                continue;
            }
            let initial_creation_time = query_process_creation_time(query_handle.as_raw());
            match open_process_for_inspect_checked(pid) {
                Ok((upgraded, vm_read)) => {
                    if initial_creation_time.is_some()
                        && query_process_creation_time(upgraded.as_raw()) != initial_creation_time
                    {
                        continue;
                    }
                    if !process_has_same_user_sid(upgraded.as_raw(), sid_ptr) {
                        continue;
                    }
                    (upgraded, vm_read, path)
                }
                Err(_) => (query_handle, false, path),
            }
        } else {
            let Some((h, vm_read)) = should_include_process_for_current_user(
                open_process_for_inspect_checked(pid),
                prefixes,
                &entry.exe_name,
                other_session,
                sid_ptr,
            )
            .map_err(|err| {
                if err.code == "ACCESS_DENIED" {
                    HelperError::new(
                        "ACCESS_DENIED",
                        format!(
                            "access denied opening matching process pid {pid} ({})",
                            entry.exe_name
                        ),
                    )
                } else {
                    err
                }
            })?
            else {
                continue;
            };
            let Some(path) = query_process_exe_path(h.as_raw()) else {
                continue;
            };
            (h, vm_read, path)
        };
        let raw_cmd_line = ZeroizingString::new(if has_vm_read {
            read_peb_process_params(handle.as_raw())
                .map(|(_, head)| read_peb_command_line(handle.as_raw(), &head))
                .unwrap_or_default()
        } else {
            String::new()
        });
        let role =
            classify_app_process_role(pid, &exe_path, raw_cmd_line.as_str(), &parent_map, &exe_name_map);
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

    drop(self_user);
    processes.sort_by_key(|p| p.pid);
    Ok(AppProcessesResponse { ok: true, processes })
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

    let (self_user, sid_ptr) = resolve_current_user_sid()?;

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
        if !is_proxy_inspect_candidate_exe(&entry.exe_name) {
            continue;
        }
        let Some((handle, has_vm_read)) = should_include_process_for_current_user(
            open_process_for_inspect_checked(pid),
            &validated_prefixes,
            &entry.exe_name,
            other_session,
            sid_ptr,
        )
        .map_err(|err| {
            if err.code == "ACCESS_DENIED" {
                HelperError::new(
                    "ACCESS_DENIED",
                    format!(
                        "access denied opening matching process pid {pid} ({})",
                        entry.exe_name
                    ),
                )
            } else {
                err
            }
        })?
        else {
            continue;
        };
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

        let Some(kind) =
            classify_proxy_inspect_kind(pid, &exe_path, cmd_line.as_str(), &parent_map, &exe_name_map)
        else {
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

    drop(self_user);
    processes.sort_by_key(|p| p.pid);
    Ok(ProxyInspectResponse { ok: true, processes })
}

/// Enumerate current-user running processes (`pid`, `ppid`, `exeName`, `exePath`, `cmdLine`) for tunnel/tree inspection.
pub fn process_tree() -> Result<ProcessTreeResponse, HelperError> {
    const MAX_TREE_ENTRIES: usize = 4096;
    let (self_user, sid_ptr) = resolve_current_user_sid()?;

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
        if !process_has_same_user_sid(handle.as_raw(), sid_ptr) {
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
    drop(self_user);
    processes.sort_by_key(|p| p.pid);
    Ok(ProcessTreeResponse { ok: true, processes })
}

#[cfg(test)]
#[path = "inspect_tests.rs"]
mod tests;
