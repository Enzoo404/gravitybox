use crate::ipc_pipe::strip_verbatim_prefix;
use serde::Serialize;
use serde_json::Value;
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
            #[cfg(debug_assertions)]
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

const MAX_WIN_HELPER_STDOUT_BYTES: u64 = 8 * 1024 * 1024;
const MAX_WIN_HELPER_STDERR_BYTES: u64 = 256 * 1024;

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
        .map_err(|e| crate::i18n::tr_err("无法执行 win-helper", "Unable to launch win-helper", e))?;
    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let out_reader = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(r) = stdout_pipe {
            let _ = r.take(MAX_WIN_HELPER_STDOUT_BYTES + 1).read_to_end(&mut buf);
        }
        buf
    });
    let err_reader = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(r) = stderr_pipe {
            let _ = r.take(MAX_WIN_HELPER_STDERR_BYTES).read_to_end(&mut buf);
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
                    return Err(crate::i18n::tr_s(
                        "win-helper 执行超时",
                        "win-helper execution timed out",
                    ));
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = out_reader.join();
                let _ = err_reader.join();
                return Err(crate::i18n::tr_err(
                    "等待 win-helper 失败",
                    "Failed waiting for win-helper",
                    e,
                ));
            }
        }
    }

    let stdout_bytes = out_reader.join().unwrap_or_default();
    let _stderr_bytes = err_reader.join().unwrap_or_default();
    if stdout_bytes.len() as u64 > MAX_WIN_HELPER_STDOUT_BYTES {
        return Err(crate::i18n::tr_s(
            "win-helper 输出超出大小限制",
            "win-helper output exceeded size limit",
        ));
    }
    let stdout = String::from_utf8_lossy(&stdout_bytes);
    let first_line = stdout.lines().next().unwrap_or("").trim();
    if first_line.is_empty() {
        return Err(crate::i18n::tr_s(
            "win-helper 未返回有效响应",
            "win-helper returned no valid response",
        ));
    }
    let val: Value = serde_json::from_str(first_line)
        .map_err(|e| crate::i18n::tr_err("win-helper JSON 解析失败", "Failed to parse win-helper JSON", e))?;
    if val.get("ok").and_then(|v| v.as_bool()) == Some(false) {
        let code = val.get("code").and_then(|v| v.as_str()).unwrap_or("");
        let err = val
            .get("error")
            .and_then(|v| v.as_str())
            .unwrap_or(crate::i18n::tr(
                "win-helper 执行失败",
                "win-helper execution failed",
            ));
        if code.eq_ignore_ascii_case("ACCESS_DENIED") && !err.to_ascii_lowercase().contains("access denied") {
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
    let exe = item.get("exePath").and_then(|v| v.as_str()).unwrap_or("").trim();
    let exe_name = exe.rsplit(['\\', '/']).next().unwrap_or("").to_ascii_lowercase();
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
        .rsplit(['\\', '/'])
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

mod proxy_inspect;
mod proxy_plan;
pub use proxy_inspect::inspect_running_antigravity_proxy;
#[cfg(test)]
use proxy_inspect::{classify_running_proxy_processes, redact_proxy_url_for_compare};
pub use proxy_plan::RunningProxyInspection;
use proxy_plan::{build_chromium_proxy_args, proxy_plan_to_env_pairs};
#[cfg(test)]
use proxy_plan::{
    normalize_and_validate_http_proxy_url, parse_env_proxy_from, parse_windows_proxy_server_value,
    InspectedProxyProcess,
};
pub(crate) use proxy_plan::{read_windows_system_proxy_plan, resolve_launch_proxy_plan, LaunchProxyPlan};

pub fn launch_antigravity(state_dir: Option<&Path>) -> Result<(), String> {
    let exe = resolve_antigravity_exe();
    if !exe.is_file() {
        return Err(crate::i18n::tr_err(
            "未找到 Antigravity 可执行文件",
            "Antigravity executable not found",
            exe.to_string_lossy(),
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
        .map_err(|e| crate::i18n::tr_err("无法启动 Antigravity", "Unable to launch Antigravity", e))?;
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
        crate::i18n::tr_s(
            "检测到 Antigravity 当前以更高权限（如管理员）运行，受 Windows 安全边界限制无法从普通权限发送关闭消息。请先手动关闭 Antigravity，再重新打开或重试。",
            "Antigravity is running with elevated privileges (Administrator). Windows security blocks sending close requests from standard user level. Please quit Antigravity manually and try again.",
        )
    } else if reason == "visible_window_open" {
        crate::i18n::tr_s(
            "检测到 Antigravity 仍有未关闭的可见窗口（例如未保存更改确认框），已停止关闭且未强制终止。请先在 Antigravity 中完成保存或确认关闭，再重试安全重启。",
            "Antigravity still has open visible windows (e.g. an unsaved changes prompt). Safe relaunch paused without force-killing. Save or close those windows in Antigravity and retry.",
        )
    } else if reason == "background_resident" {
        crate::i18n::tr_s(
            "Antigravity 的可见窗口已全部关闭，但仍有无界面后台/托盘进程驻留。是否确认结束这些无界面后台进程并带调试端口重启？（也可点「取消」自行从系统托盘退出）",
            "All visible Antigravity windows are closed, but headless background/tray processes remain. Terminate these background processes and relaunch with the debug port? (Or click Cancel and quit from the system tray.)",
        )
    } else {
        let secs = (timeout_ms / 1000).max(1);
        if crate::i18n::is_english() {
            format!(
                "Antigravity did not exit within {}s. Visible windows were not force-terminated. Save your work, quit Antigravity manually, then reopen it via \"Open Antigravity\".",
                secs
            )
        } else {
            format!(
                "Antigravity 在 {} 秒内未能完全退出，未强制终止可见工作窗口。请先保存工作并手动退出 Antigravity，再通过「打开 Antigravity」重新启动。",
                secs
            )
        }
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
    let helper = resolve_win_helper_exe(resource_dir).ok_or_else(|| {
        crate::i18n::tr_s(
            "未找到 gravitybox-win-helper.exe，无法安全关闭 Antigravity",
            "gravitybox-win-helper.exe not found; unable to safely close Antigravity",
        )
    })?;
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
        Duration::from_millis(
            timeout_ms
                .saturating_add(SAFE_CLOSE_GRACE_MS)
                .saturating_add(8000),
        ),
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
        AntigravityProbeState::Unknown => Err(crate::i18n::tr_s(
            "无法确认 Antigravity 运行状态，已中止安全重启以避免冲突",
            "Unable to verify whether Antigravity is running; safe relaunch aborted to avoid conflicts",
        )),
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
        return Err(crate::i18n::tr_s(
            "安全重启正在进行中，请稍候",
            "Safe relaunch is already in progress. Please wait.",
        ));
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
                    message: crate::i18n::tr_s(
                        "Antigravity 已带调试端口重启并就绪",
                        "Antigravity relaunched with debug port ready",
                    ),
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
                message: crate::i18n::tr_s(
                    "Antigravity 已重新启动，等待调试连接就绪",
                    "Antigravity relaunched; waiting for debug connection",
                ),
            });
        }
    }

    Err(last_err.unwrap_or_else(|| {
        crate::i18n::tr_s(
            "未能自动重新打开 Antigravity，请手动打开",
            "Unable to reopen Antigravity automatically; please launch it manually",
        )
    }))
}

#[cfg(test)]
mod tests;
