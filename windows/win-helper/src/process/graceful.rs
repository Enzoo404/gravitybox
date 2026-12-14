use std::collections::{HashMap, HashSet};
use std::ffi::c_void;
use std::thread;
use std::time::{Duration, Instant};

use serde::Serialize;
use windows_sys::Win32::Foundation::{BOOL, ERROR_ACCESS_DENIED, GetLastError, HWND, LPARAM};
use windows_sys::Win32::System::Threading::{
    OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_TERMINATE, PROCESS_VM_READ,
    TerminateProcess,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GW_OWNER, GetWindow, GetWindowThreadProcessId, IsWindowVisible, PostMessageW,
    WM_CLOSE,
};

use crate::error::HelperError;
use crate::util::{
    OwnedHandle, TokenUserBuffer, has_absolute_local_drive_prefix, has_parent_dir_segment,
    is_verbatim_unc_path, normalize_win_path, path_file_name_lower, path_matches_prefix,
    process_has_same_user_sid, query_process_creation_time,
};

use super::inspect::{
    classify_app_process_role, is_antigravity_related_exe_name, is_other_session,
    snapshot_process_sessions,
};
use super::peb::{ZeroizingString, read_peb_cmdline_and_csrf};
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
}
