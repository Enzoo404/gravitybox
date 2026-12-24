#[cfg(not(target_pointer_width = "64"))]
compile_error!("gravitybox-win-helper requires a 64-bit Windows target");

mod env_scan;
mod graceful;
mod inspect;
mod peb;
mod redact;

use std::mem::size_of;

use windows_sys::Win32::Foundation::{GetLastError, ERROR_INSUFFICIENT_BUFFER, ERROR_NO_MORE_FILES, HANDLE};
use windows_sys::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
use windows_sys::Win32::System::Threading::{
    OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_VM_READ,
};

use crate::error::HelperError;
use crate::util::{from_wide_null, OwnedHandle};

#[allow(unused_imports)]
pub use env_scan::{scan_env_utf16_for_csrf, scan_env_utf16_for_proxy, EnvCsrfScan, EnvProxyScan};
#[allow(unused_imports)]
pub(crate) use graceful::validate_close_prefix;
#[allow(unused_imports)]
pub use graceful::{app_graceful_close, GracefulCloseOptions, GracefulCloseResponse};
#[allow(unused_imports)]
pub use inspect::{
    app_processes, process_tree, proxy_inspect, AppProcessInfo, AppProcessesResponse, ProcessTreeEntry,
    ProcessTreeResponse, ProxyInspectResponse, ProxyProcessInfo,
};
#[allow(unused_imports)]
pub use peb::{read_peb_cmdline_and_csrf, resolve_descendant_csrf_token, ZeroizingString};
#[allow(unused_imports)]
pub use redact::{
    extract_cli_proxy_server, extract_csrf_token_from_cmdline, redact_proxy_url_credentials,
    redact_sensitive_cmd_line, scan_cli_proxy_server, CliProxyServerScan,
};

#[derive(Debug, Clone)]
pub struct ProcessSnapshotEntry {
    pub pid: u32,
    pub parent_pid: u32,
    pub exe_name: String,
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

/// Open process with `PROCESS_QUERY_LIMITED_INFORMATION` only (no `PROCESS_VM_READ`),
/// returning `Err(last_error)` on failure. Used to pre-filter processes by exe path before
/// requesting memory-read rights or inspecting process tokens.
pub fn open_process_query_only_checked(pid: u32) -> Result<OwnedHandle, u32> {
    if pid == 0 {
        return Err(0);
    }
    if let Some(h) = OwnedHandle::new(unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) }) {
        return Ok(h);
    }
    Err(unsafe { GetLastError() })
}

/// Open process with `PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ`, falling back to query-only,
/// and returning `Err(last_error)` on failure.
pub fn open_process_for_inspect_checked(pid: u32) -> Result<(OwnedHandle, bool), u32> {
    if pid == 0 {
        return Err(0);
    }
    if let Some(h) =
        OwnedHandle::new(unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ, 0, pid) })
    {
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::util::{process_has_same_user_sid, TokenUserBuffer};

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
}
