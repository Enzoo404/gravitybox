use crate::antigravity::{
    get_antigravity_info, inspect_running_antigravity_proxy, is_antigravity_running, launch_antigravity,
    quit_antigravity_detailed, read_windows_system_proxy_plan, safe_relaunch_antigravity, AntigravityInfo,
    GracefulCloseOutcome, LaunchProxyPlan, RunningProxyInspection, SafeRelaunchResult,
};
use crate::autostart;
use crate::backend::BackendManager;
use crate::config::{load_config, save_config_patch, UiConfig};
use crate::tray::{
    ensure_tray_visible_and_focused, hide_tray_window,
    set_tray_autohide_suppressed as set_tray_autohide_flag, show_main_window_and_focus,
    update_tray_menu_language,
};
use crate::updater::{
    clear_pending_receipt, detect_current_install_environment, launch_detached_nsis_upgrade,
    resolve_update_cache_dir, take_post_update_notice, verify_cached_installer_production,
    write_pending_receipt, PostUpdateNotice,
};
use serde::Serialize;
use serde_json::Value;
use std::path::Path;
use std::sync::Arc;
#[cfg(test)]
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    pub version: String,
    pub state_dir: String,
    pub pipe_name: String,
    pub os_label: String,
    pub install_mode: String,
    pub install_dir: Option<String>,
    pub antigravity: AntigravityInfo,
}

fn is_backend_mutating_command(payload: &Value) -> Option<&str> {
    let cmd = payload.get("command").and_then(|v| v.as_str())?.trim();
    if cmd.is_empty() {
        return None;
    }
    if cmd == "auto_switch_best" {
        return if payload.get("execute").and_then(|v| v.as_bool()) == Some(true) {
            Some(cmd)
        } else {
            None
        };
    }
    if cmd == "account_import_local_scan" {
        return if payload.get("dryRun").and_then(|v| v.as_bool()) == Some(true) {
            None
        } else {
            Some(cmd)
        };
    }
    let is_mutating = matches!(
        cmd,
        "account_save_current"
            | "account_import_json"
            | "account_upsert"
            | "account_rename"
            | "account_delete"
            | "account_reorder"
            | "account_switch"
            | "account_switch_rollback"
            | "account_recovery_clear"
            | "account_add_token_start"
            | "proxy_set"
            | "auto_switch_set"
            | "auto_switch_execute"
            | "quota_refresh"
            | "quota_refresh_all"
            | "quota_refresh_start"
            | "remote_quota_refresh"
            | "maintenance_clear"
            | "maintenance_smart_clear"
            | "maintenance_restore"
            | "language_set"
            | "hud_set"
            | "set_application_channel"
            | "pricing_sync_set"
            | "pricing_sync_check"
    ) || cmd.starts_with("config_")
        || cmd.starts_with("language_")
        || cmd.starts_with("hud_")
        || (cmd.starts_with("pricing_sync_") && cmd != "pricing_sync_status");

    if is_mutating {
        Some(cmd)
    } else {
        None
    }
}

fn should_emit_backend_data_changed(reply: &Value) -> bool {
    reply.get("ok").and_then(|v| v.as_bool()) == Some(true)
        || reply.get("partial").and_then(|v| v.as_bool()) == Some(true)
}

fn should_emit_oauth_succeeded(cmd_name: Option<&str>, reply: &Value) -> bool {
    cmd_name == Some("account_oauth_status")
        && reply.get("ok").and_then(|v| v.as_bool()) == Some(true)
        && reply.get("phase").and_then(|v| v.as_str()) == Some("succeeded")
}

fn enrich_proxy_reply_with_plan<F, P>(reply: &mut Value, read_system_plan: P, inspect_fn: F)
where
    P: FnOnce() -> Option<LaunchProxyPlan>,
    F: FnOnce(&str, &str) -> RunningProxyInspection,
{
    if reply.get("ok").and_then(|v| v.as_bool()) == Some(false) {
        return;
    }
    let Some(proxy_obj) = reply.get_mut("proxy").and_then(|v| v.as_object_mut()) else {
        return;
    };
    let mode = proxy_obj.get("mode").and_then(|v| v.as_str()).unwrap_or("off");
    let effective = proxy_obj
        .get("effectiveUrl")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    if !matches!(mode, "system" | "manual") {
        proxy_obj.remove("runningState");
        proxy_obj.remove("runningActualUrl");
        return;
    }
    let Some(effective_url) = effective else {
        proxy_obj.remove("runningState");
        proxy_obj.remove("runningActualUrl");
        return;
    };

    // Directly read live Windows system proxy plan (registry + env) when `mode == "system"`,
    // never reading stale `config.json` (which still holds the previous mode before UI persists it).
    let (expected_http, expected_https) = if mode == "system" {
        if let Some(plan) = read_system_plan() {
            (plan.http_url, plan.https_url)
        } else {
            (effective_url.clone(), effective_url.clone())
        }
    } else {
        (effective_url.clone(), effective_url.clone())
    };

    let inspected = inspect_fn(&expected_http, &expected_https);
    proxy_obj.insert("runningState".to_string(), Value::String(inspected.running_state));
    match inspected.actual_url {
        Some(url) if !url.is_empty() => {
            proxy_obj.insert("runningActualUrl".to_string(), Value::String(url));
        }
        _ => {
            proxy_obj.remove("runningActualUrl");
        }
    }
}

fn enrich_proxy_reply_with<F>(reply: &mut Value, inspect_fn: F)
where
    F: FnOnce(&str, &str) -> RunningProxyInspection,
{
    enrich_proxy_reply_with_plan(reply, read_windows_system_proxy_plan, inspect_fn);
}

fn enrich_proxy_reply_with_running_state(reply: &mut Value, resource_dir: Option<&Path>) {
    enrich_proxy_reply_with(reply, |expected_http, expected_https| {
        inspect_running_antigravity_proxy(resource_dir, expected_http, expected_https)
    });
}

#[tauri::command]
pub async fn backend_request(
    app: AppHandle,
    backend: State<'_, Arc<BackendManager>>,
    payload: Value,
) -> Result<Value, String> {
    let cmd_name = payload
        .get("command")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string());
    let mutating_cmd = is_backend_mutating_command(&payload).map(str::to_string);
    let mgr = Arc::clone(backend.inner());
    let cmd_name_for_task = cmd_name.clone();
    let res = tokio::task::spawn_blocking(move || {
        let mut reply = mgr.request(payload)?;
        if matches!(cmd_name_for_task.as_deref(), Some("proxy_get" | "proxy_set")) {
            enrich_proxy_reply_with_running_state(&mut reply, mgr.resource_dir());
        }
        Ok::<Value, String>(reply)
    })
    .await
    .map_err(|e| crate::i18n::tr_err("后台任务调度失败", "Background task scheduling failed", e))??;
    if let Some(cmd) = mutating_cmd {
        if should_emit_backend_data_changed(&res) {
            let _ = app.emit("backend-data-changed", serde_json::json!({ "command": cmd }));
        }
    } else if should_emit_oauth_succeeded(cmd_name.as_deref(), &res) {
        let _ = app.emit(
            "backend-data-changed",
            serde_json::json!({ "command": "account_oauth_status" }),
        );
    }
    Ok(res)
}

#[tauri::command]
pub async fn restart_backend(backend: State<'_, Arc<BackendManager>>) -> Result<(), String> {
    let mgr = Arc::clone(backend.inner());
    tokio::task::spawn_blocking(move || mgr.restart())
        .await
        .map_err(|e| crate::i18n::tr_err("重启后端任务失败", "Failed to restart backend task", e))?
}

#[tauri::command]
pub async fn get_app_info(backend: State<'_, Arc<BackendManager>>) -> Result<AppInfo, String> {
    let mgr = Arc::clone(backend.inner());
    tokio::task::spawn_blocking(move || {
        let ag = get_antigravity_info(mgr.resource_dir());
        let os_label = format!("Windows {}", std::env::consts::ARCH);
        let install_env = detect_current_install_environment(mgr.is_isolated());
        AppInfo {
            version: env!("CARGO_PKG_VERSION").to_string(),
            state_dir: mgr.state_dir.to_string_lossy().to_string(),
            pipe_name: mgr.current_pipe_name(),
            os_label,
            install_mode: install_env.install_mode,
            install_dir: install_env.install_dir,
            antigravity: ag,
        }
    })
    .await
    .map_err(|e| crate::i18n::tr_err("读取环境信息失败", "Failed to read environment info", e))
}

#[tauri::command]
pub fn consume_post_update_notice() -> Option<PostUpdateNotice> {
    take_post_update_notice()
}

/// Windows 全自动静默应用内更新交接：
/// 仅接受严格 semver 版本号；由 Rust 在固定缓存目录二次全量校验 SHA-256 + PE 版本，
/// 落盘待确认事务、优雅停止 Node 后端，再用 `raw_arg` 脱离托管拉起静默 NSIS 并退出自身。
#[tauri::command]
pub async fn install_windows_update(
    app: AppHandle,
    backend: State<'_, Arc<BackendManager>>,
    version: String,
    expected_sha256: Option<String>,
) -> Result<(), String> {
    let mgr = Arc::clone(backend.inner());
    let state_dir = mgr.state_dir.clone();
    let is_isolated = mgr.is_isolated();
    let clean_version = version.trim().trim_start_matches(['v', 'V']).to_string();
    let caller_expected = expected_sha256
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty());

    let (installer_path, install_dir) = tokio::task::spawn_blocking(move || {
        let env = detect_current_install_environment(is_isolated);
        if env.install_mode != "nsis" {
            return Err(crate::i18n::tr_s("当前安装方式不支持应用内静默覆盖，请通过 Scoop 或 GitHub 下载页更新。", "In-app silent update is not supported for this installation method. Please update via Scoop or GitHub Releases."));
        }
        let Some(install_dir) = env.install_dir else {
            return Err(crate::i18n::tr_s("未能定位 GravityBox 安装目录。", "Unable to locate the GravityBox installation directory."));
        };
        // B05-02: Query the running Node backend in-memory download state before stopping it,
        // binding installation strictly to the authenticated expectedSha256 (never trust disk sidecar alone).
        let dl_reply = mgr
            .request(serde_json::json!({ "command": "release_update_download_status" }))
            .map_err(|e| crate::i18n::tr_err("无法核验下载状态与预期摘要", "Unable to verify download status and expected digest", e))?;
        if dl_reply.get("ok").and_then(|v| v.as_bool()) != Some(true) {
            let err_msg = dl_reply
                .get("error")
                .and_then(|v| v.as_str())
                .or_else(|| dl_reply.get("message").and_then(|v| v.as_str()))
                .unwrap_or(crate::i18n::tr(
                    "下载状态核验失败",
                    "Failed to verify download status",
                ));
            return Err(crate::i18n::tr_err(
                "无法核验下载状态与预期摘要",
                "Unable to verify download status and expected digest",
                err_msg,
            ));
        }
        let state_obj = dl_reply
            .get("state")
            .and_then(|v| v.as_object())
            .ok_or_else(|| crate::i18n::tr_s("下载状态缺失，请先重新下载并校验更新包。", "Download state is missing. Please re-download and verify the update package."))?;
        let phase = state_obj.get("phase").and_then(|v| v.as_str()).unwrap_or("");
        let dl_ver = state_obj
            .get("version")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        let backend_expected = state_obj
            .get("expectedSha256")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_ascii_lowercase())
            .unwrap_or_default();
        if phase != "ready" || dl_ver != clean_version || backend_expected.len() != 64 {
            return Err(crate::i18n::tr_s("尚未完成更新包下载或版本摘要未就绪，请先重新校验后再安装。", "Update download or version digest is not ready. Please re-verify before installing."));
        }
        if let Some(ref c_exp) = caller_expected {
            if c_exp != &backend_expected {
                return Err(crate::i18n::tr_s("安装请求摘要与后端已验证下载摘要不一致，已停止安装。", "Install request digest does not match verified download digest; installation halted."));
            }
        }

        let cache_dir = resolve_update_cache_dir();
        let installer_path =
            verify_cached_installer_production(&cache_dir, &clean_version, &backend_expected)?;
        // Windows TOCTOU 防护：以 FILE_SHARE_READ | FILE_FLAG_OPEN_REPARSE_POINT 单句柄锁定 staged_exe，
        // 直接在已锁定句柄上校验非重解析点并流式复算 SHA-256，彻底关闭停止后端期间的替换窗口。
        #[cfg(windows)]
        let _staged_read_lock = {
            use crate::updater::compute_reader_sha256;
            use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
            const FILE_SHARE_READ: u32 = 0x0000_0001;
            const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
            const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
            let mut lock_file = std::fs::OpenOptions::new()
                .read(true)
                .share_mode(FILE_SHARE_READ)
                .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
                .open(&installer_path)
                .map_err(|e| crate::i18n::tr_err("无法锁定已校验安装包以防篡改", "Unable to lock verified installer against tampering", e))?;
            let meta = lock_file
                .metadata()
                .map_err(|e| crate::i18n::tr_err("无法读取已锁定安装包属性", "Unable to read locked installer attributes", e))?;
            if !meta.is_file() || (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
                return Err(crate::i18n::tr_s("安装包路径无效或为符号链接，已停止更新。", "Installer path is invalid or a symbolic link; update halted."));
            }
            let (locked_sha, _) = compute_reader_sha256(&mut lock_file)?;
            if locked_sha != backend_expected {
                return Err(crate::i18n::tr_s("安装包持锁复核摘要不一致，已停止安装。", "Locked installer digest re-verification failed; installation halted."));
            }
            lock_file
        };
        write_pending_receipt(
            &state_dir,
            env!("CARGO_PKG_VERSION"),
            &clean_version,
            &install_dir,
        )?;
        // 先优雅停止随附 Node 后端，避免 NSIS 遇到 resources\runtime\node.exe 文件锁。
        mgr.graceful_stop();
        if let Err(err) = launch_detached_nsis_upgrade(&installer_path, std::process::id(), &install_dir) {
            clear_pending_receipt(&state_dir);
            mgr.resume_after_aborted_shutdown();
            return Err(err);
        }
        #[cfg(windows)]
        drop(_staged_read_lock);
        Ok((installer_path, install_dir))
    })
    .await
    .map_err(|e| crate::i18n::tr_err("安装任务执行异常", "Installer task error", e))??;

    let _ = (installer_path, install_dir);
    cleanup_all_export_streams();
    cleanup_all_png_batches();
    app.exit(0);
    Ok(())
}

#[tauri::command]
pub async fn launch_antigravity_cmd(backend: State<'_, Arc<BackendManager>>) -> Result<(), String> {
    let state_dir = backend.state_dir.clone();
    tokio::task::spawn_blocking(move || launch_antigravity(Some(state_dir.as_path())))
        .await
        .map_err(|e| crate::i18n::tr_err("启动失败", "Launch failed", e))?
}

#[tauri::command]
pub async fn safe_relaunch_antigravity_cmd(
    backend: State<'_, Arc<BackendManager>>,
    confirm_background_exit: Option<bool>,
) -> Result<SafeRelaunchResult, String> {
    let res_dir = backend.resource_dir().map(|p| p.to_path_buf());
    let state_dir = backend.state_dir.clone();
    let confirmed = confirm_background_exit.unwrap_or(false);
    tokio::task::spawn_blocking(move || {
        safe_relaunch_antigravity(res_dir.as_deref(), Some(state_dir.as_path()), confirmed)
    })
    .await
    .map_err(|e| crate::i18n::tr_err("安全重启失败", "Safe relaunch failed", e))?
}

#[tauri::command]
pub async fn quit_antigravity_and_wait_cmd(
    backend: State<'_, Arc<BackendManager>>,
    timeout_ms: Option<u64>,
    confirm_background_exit: Option<bool>,
    include_detached_daemons: Option<bool>,
) -> Result<GracefulCloseOutcome, String> {
    let res_dir = backend.resource_dir().map(|p| p.to_path_buf());
    let timeout = timeout_ms.unwrap_or(18_000).clamp(1_000, 35_000);
    let confirmed = confirm_background_exit.unwrap_or(false);
    let include_detached = include_detached_daemons.unwrap_or(false);
    tokio::task::spawn_blocking(move || {
        quit_antigravity_detailed(res_dir.as_deref(), timeout, confirmed, include_detached)
    })
    .await
    .map_err(|e| {
        crate::i18n::tr_err(
            "等待 Antigravity 退出失败",
            "Failed waiting for Antigravity to exit",
            e,
        )
    })?
}

#[tauri::command]
pub async fn get_antigravity_running(backend: State<'_, Arc<BackendManager>>) -> Result<bool, String> {
    let res_dir = backend.resource_dir().map(|p| p.to_path_buf());
    tokio::task::spawn_blocking(move || is_antigravity_running(res_dir.as_deref()))
        .await
        .map_err(|e| crate::i18n::tr_err("检测运行状态失败", "Failed to detect running state", e))
}

const ALLOWED_EXTERNAL_HOSTS: &[&str] = &[
    "github.com",
    "gravitybox.zanenx.com",
    "raw.githubusercontent.com",
    "cdn.jsdelivr.net",
    "accounts.google.com",
    "aistudio.google.com",
    "cloud.google.com",
    "platform.claude.com",
    "developers.openai.com",
];

fn validate_external_url(raw: &str) -> Result<String, String> {
    if raw.is_empty()
        || raw.len() > 4096
        || raw.bytes().any(|b| b < 0x20 || b == 0x7f)
        || raw
            .chars()
            .any(|c| c.is_whitespace() || c == '"' || c == '\'' || c == '\\')
    {
        return Err(crate::i18n::tr_s(
            "链接格式无效或包含非法字符",
            "Invalid URL format or illegal characters",
        ));
    }
    let rest = raw.strip_prefix("https://").ok_or_else(|| {
        crate::i18n::tr_s(
            "仅允许打开白名单内的 https:// 链接",
            "Only allowlisted https:// URLs are allowed",
        )
    })?;
    if rest.is_empty() {
        return Err(crate::i18n::tr_s("链接格式无效", "Invalid URL format"));
    }
    let auth_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..auth_end];
    if authority.is_empty() || authority.contains('@') || authority.contains(':') {
        return Err(crate::i18n::tr_s("链接主机格式无效", "Invalid URL host format"));
    }
    let host = authority.to_ascii_lowercase();
    if !ALLOWED_EXTERNAL_HOSTS.contains(&host.as_str()) {
        return Err(crate::i18n::tr_err(
            "目标域名不在安全白名单中",
            "Target host is not in the allowed list",
            host,
        ));
    }
    Ok(raw.to_string())
}

fn open_external_url_sync(url: &str) -> Result<(), String> {
    let validated = validate_external_url(url)?;
    #[cfg(windows)]
    {
        use std::ffi::OsStr;
        use std::os::windows::ffi::OsStrExt;
        use std::ptr::null;
        use windows_sys::Win32::UI::Shell::ShellExecuteW;
        use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

        let verb: Vec<u16> = OsStr::new("open").encode_wide().chain(Some(0)).collect();
        let target: Vec<u16> = OsStr::new(&validated).encode_wide().chain(Some(0)).collect();
        let res = unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                verb.as_ptr(),
                target.as_ptr(),
                null(),
                null(),
                SW_SHOWNORMAL,
            )
        };
        if (res as isize) <= 32 {
            return Err(crate::i18n::tr_s(
                "无法打开默认浏览器",
                "Unable to open default browser",
            ));
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = validated;
        Err("Unsupported platform".to_string())
    }
}

#[tauri::command]
pub async fn open_external_url(url: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || open_external_url_sync(&url))
        .await
        .map_err(|e| crate::i18n::tr_err("打开外部链接任务失败", "Failed to open external link", e))?
}

mod annual_window;
mod export_streams;
mod path_and_shell;
pub mod png_batch;
pub use export_streams::cleanup_all_export_streams;
use export_streams::{
    abort_export_stream_checked, commit_export_stream_checked, open_export_stream_checked,
    save_binary_file_checked, save_csv_file_checked, save_json_file_checked, write_export_stream_chunk,
};
#[cfg(test)]
use export_streams::{
    commit_export_stream_with_sync, export_stream_registry, MAX_ACTIVE_EXPORT_STREAMS, MAX_EXPORT_CHUNK_BYTES,
};
#[cfg(test)]
use path_and_shell::{
    is_path_within_state_dir, resolve_explorer_exe, validate_dir_path, validate_json_save_path,
};
use path_and_shell::{open_folder_sync, open_recycle_bin_sync, reveal_in_explorer_sync};
pub use png_batch::{cleanup_all_png_batches, cleanup_png_batches_for_window};

#[tauri::command]
pub async fn open_folder(path: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || open_folder_sync(&path))
        .await
        .map_err(|e| crate::i18n::tr_err("打开目录任务失败", "Failed to open folder", e))?
}

#[tauri::command]
pub async fn reveal_in_explorer(path: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || reveal_in_explorer_sync(&path))
        .await
        .map_err(|e| crate::i18n::tr_err("定位文件任务失败", "Failed to reveal file", e))?
}

#[tauri::command]
pub async fn open_recycle_bin() -> Result<(), String> {
    tokio::task::spawn_blocking(open_recycle_bin_sync)
        .await
        .map_err(|e| crate::i18n::tr_err("打开回收站任务失败", "Failed to open Recycle Bin", e))?
}

#[tauri::command]
pub fn set_tray_autohide_suppressed(app: AppHandle, suppressed: bool, ensure_visible: Option<bool>) {
    set_tray_autohide_flag(suppressed);
    if suppressed && ensure_visible.unwrap_or(false) {
        ensure_tray_visible_and_focused(&app);
    }
}

#[tauri::command]
pub fn get_autostart() -> Result<bool, String> {
    autostart::get_autostart()
}

#[tauri::command]
pub fn set_autostart(enabled: bool) -> Result<(), String> {
    autostart::set_autostart(enabled)
}

#[tauri::command]
pub fn load_ui_config(backend: State<'_, Arc<BackendManager>>) -> UiConfig {
    load_config(&backend.state_dir)
}

#[tauri::command]
pub async fn save_ui_config(
    app: AppHandle,
    backend: State<'_, Arc<BackendManager>>,
    config: Value,
) -> Result<UiConfig, String> {
    let state_dir = backend.state_dir.clone();
    let merged = tokio::task::spawn_blocking(move || save_config_patch(&state_dir, config))
        .await
        .map_err(|e| crate::i18n::tr_err("保存配置任务失败", "Failed to save config", e))??;
    let _ = app.emit("ui-config-changed", &merged);
    Ok(merged)
}

#[tauri::command]
pub fn broadcast_privacy_mask(app: AppHandle, masked: bool) {
    let _ = app.emit(
        "ui-privacy-mask-session",
        serde_json::json!({ "privacyMaskAccounts": masked }),
    );
}

#[tauri::command]
pub fn show_main_window(app: AppHandle, page: Option<String>) {
    hide_tray_window(&app);
    show_main_window_and_focus(&app, page.as_deref());
}

#[tauri::command]
pub fn hide_tray_window_cmd(app: AppHandle) {
    hide_tray_window(&app);
}

#[tauri::command]
pub fn open_annual_report_window(
    app: AppHandle,
    year: Option<i32>,
    available_years: Option<Vec<i32>>,
    account_id: Option<String>,
    environment_id: Option<String>,
    scope_label: Option<String>,
    is_dark: Option<bool>,
) -> Result<bool, String> {
    annual_window::open_annual_report_window_impl(
        app,
        year,
        available_years,
        account_id,
        environment_id,
        scope_label,
        is_dark,
    )
}

#[tauri::command]
pub fn close_annual_report_window(app: AppHandle) {
    if let Some(win) = app.get_webview_window("annual") {
        let _ = win.close();
    }
}

#[tauri::command]
pub fn sync_tray_language(app: AppHandle, is_english: bool) {
    update_tray_menu_language(&app, is_english);
}

#[tauri::command]
pub fn set_window_dark_mode(app: AppHandle, window: WebviewWindow, is_dark: bool) -> String {
    let is_tray = window.label() == "tray";
    let res = crate::apply_window_theme_and_backdrop(&window, is_tray, is_dark).to_string();
    if window.label() == "main" {
        if let Some(annual_win) = app.get_webview_window("annual") {
            let _ = crate::apply_window_theme_and_backdrop(&annual_win, false, is_dark);
        }
    }
    res
}

#[tauri::command]
pub async fn save_json_file(
    backend: State<'_, Arc<BackendManager>>,
    path: String,
    content: Value,
) -> Result<(), String> {
    let state_dir = backend.state_dir.clone();
    tokio::task::spawn_blocking(move || save_json_file_checked(&path, content, &state_dir))
        .await
        .map_err(|e| crate::i18n::tr_err("保存 JSON 文件任务失败", "Failed to save JSON file", e))?
}

#[tauri::command]
pub async fn save_csv_file(
    backend: State<'_, Arc<BackendManager>>,
    path: String,
    content: String,
) -> Result<(), String> {
    let state_dir = backend.state_dir.clone();
    tokio::task::spawn_blocking(move || save_csv_file_checked(&path, &content, &state_dir))
        .await
        .map_err(|e| crate::i18n::tr_err("保存 CSV 文件任务失败", "Failed to save CSV file", e))?
}

#[tauri::command]
pub async fn save_binary_file(
    backend: State<'_, Arc<BackendManager>>,
    path: String,
    bytes: Vec<u8>,
    format: String,
) -> Result<(), String> {
    let state_dir = backend.state_dir.clone();
    tokio::task::spawn_blocking(move || save_binary_file_checked(&path, &bytes, &format, &state_dir))
        .await
        .map_err(|e| crate::i18n::tr_err("保存导出文件任务失败", "Failed to save export file", e))?
}

#[tauri::command]
pub async fn export_stream_open(
    backend: State<'_, Arc<BackendManager>>,
    path: String,
    format: String,
) -> Result<String, String> {
    let state_dir = backend.state_dir.clone();
    tokio::task::spawn_blocking(move || open_export_stream_checked(&path, &format, &state_dir))
        .await
        .map_err(|e| crate::i18n::tr_err("初始化流式导出失败", "Failed to initialize streaming export", e))?
}

#[tauri::command]
pub async fn export_stream_write(session_id: String, chunk: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || write_export_stream_chunk(&session_id, &chunk))
        .await
        .map_err(|e| crate::i18n::tr_err("写入流式导出失败", "Failed to write streaming export", e))?
}

#[tauri::command]
pub async fn export_stream_commit(session_id: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || commit_export_stream_checked(&session_id))
        .await
        .map_err(|e| crate::i18n::tr_err("提交流式导出失败", "Failed to commit streaming export", e))?
}

#[tauri::command]
pub async fn export_stream_abort(session_id: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || abort_export_stream_checked(&session_id))
        .await
        .map_err(|e| crate::i18n::tr_err("取消流式导出失败", "Failed to cancel streaming export", e))
}

#[tauri::command]
pub fn quit_app(app: AppHandle, backend: State<'_, Arc<BackendManager>>) {
    let mgr = Arc::clone(backend.inner());
    std::thread::spawn(move || {
        cleanup_all_export_streams();
        cleanup_all_png_batches();
        mgr.graceful_stop();
        app.exit(0);
    });
}

#[cfg(test)]
mod tests;
