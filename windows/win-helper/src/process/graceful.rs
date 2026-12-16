use std::collections::{HashMap, HashSet};
use std::ffi::c_void;
use std::thread;
use std::time::{Duration, Instant};

use serde::Serialize;
use windows_sys::Win32::Foundation::{GetLastError, BOOL, ERROR_ACCESS_DENIED, HWND, LPARAM};
use windows_sys::Win32::System::Threading::{
    OpenProcess, TerminateProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_TERMINATE, PROCESS_VM_READ,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetWindow, GetWindowThreadProcessId, IsWindowVisible, PostMessageW, GW_OWNER, WM_CLOSE,
};

use crate::error::HelperError;
use crate::util::{
    normalize_win_path, path_file_name_lower, path_matches_prefix, process_has_same_user_sid,
    query_process_creation_time, OwnedHandle, TokenUserBuffer,
};

use super::inspect::{is_antigravity_related_exe_name, is_other_session, snapshot_process_sessions};
use super::peb::{read_peb_cmdline_and_csrf, ZeroizingString};
use super::{open_process_for_inspect_checked, query_process_exe_path, snapshot_processes};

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
    let stable_duration = ZERO_VISIBLE_STABLE_DURATION.min(Duration::from_millis(clamped_timeout_ms / 2));
    (stage1_timeout, stage2_grace, stable_duration)
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct MatchedProcess {
    pid: u32,
    parent_pid: u32,
    creation_time: Option<u64>,
}

mod policy;
#[cfg(test)]
use policy::is_terminable_antigravity_role;
use policy::should_include_process_for_close;
pub(crate) use policy::validate_close_prefix;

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
                        format!(
                            "access denied opening matching process pid {pid} ({})",
                            entry.exe_name
                        ),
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

    let stage3_ct: HashMap<u32, Option<u64>> =
        stage3_matched.iter().map(|m| (m.pid, m.creation_time)).collect();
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
mod tests;
