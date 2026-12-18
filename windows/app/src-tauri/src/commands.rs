use crate::antigravity::{
    get_antigravity_info, inspect_running_antigravity_proxy, is_antigravity_running, launch_antigravity,
    quit_antigravity_detailed, resolve_launch_proxy_plan, safe_relaunch_antigravity, AntigravityInfo,
    GracefulCloseOutcome, RunningProxyInspection, SafeRelaunchResult,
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
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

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
            | "translation_set"
            | "hud_set"
            | "set_application_channel"
            | "pause"
            | "restore"
            | "resume"
            | "reapply"
            | "toggle"
            | "reload"
            | "shortcut_set"
            | "pricing_sync_set"
            | "pricing_sync_check"
            | "dictionary_sync_set"
            | "dictionary_sync_check"
            | "dictionary_sync_clear"
            | "api_pricing_revalue"
            | "api_pricing_revalue_rollback"
            | "usage_revalue"
            | "usage_revalue_rollback"
    ) || cmd.starts_with("config_")
        || cmd.starts_with("language_")
        || cmd.starts_with("hud_")
        || (cmd.starts_with("pricing_sync_") && cmd != "pricing_sync_status")
        || (cmd.starts_with("dictionary_sync_") && cmd != "dictionary_sync_status")
        || (cmd.starts_with("usage_revalue") && !cmd.ends_with("_preview"));

    if is_mutating {
        Some(cmd)
    } else {
        None
    }
}

fn enrich_proxy_reply_with<F>(reply: &mut Value, state_dir: &Path, inspect_fn: F)
where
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

    // Prefer separate HTTP/HTTPS endpoints from Windows registry/env when system mode matches,
    // otherwise use the authoritative `effectiveUrl` returned by `proxy_get`/`proxy_set`
    // (critical right after `proxy_set` before `config.json` is patched by the UI).
    let (expected_http, expected_https) = if mode == "system" {
        if let Some(plan) = resolve_launch_proxy_plan(Some(state_dir)) {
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

fn enrich_proxy_reply_with_running_state(reply: &mut Value, resource_dir: Option<&Path>, state_dir: &Path) {
    enrich_proxy_reply_with(reply, state_dir, |expected_http, expected_https| {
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
    let res = tokio::task::spawn_blocking(move || {
        let mut reply = mgr.request(payload)?;
        if matches!(cmd_name.as_deref(), Some("proxy_get" | "proxy_set")) {
            enrich_proxy_reply_with_running_state(&mut reply, mgr.resource_dir(), mgr.state_dir.as_path());
        }
        Ok::<Value, String>(reply)
    })
    .await
    .map_err(|e| format!("后台任务调度失败: {}", e))??;
    if let Some(cmd) = mutating_cmd {
        if res.get("ok").and_then(|v| v.as_bool()) != Some(false) {
            let _ = app.emit("backend-data-changed", serde_json::json!({ "command": cmd }));
        }
    }
    Ok(res)
}

#[tauri::command]
pub async fn restart_backend(backend: State<'_, Arc<BackendManager>>) -> Result<(), String> {
    let mgr = Arc::clone(backend.inner());
    tokio::task::spawn_blocking(move || mgr.restart())
        .await
        .map_err(|e| format!("重启后端任务失败: {}", e))?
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
    .map_err(|e| format!("读取环境信息失败: {}", e))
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
            return Err("当前安装方式不支持应用内静默覆盖，请通过 Scoop 或 GitHub 下载页更新。".to_string());
        }
        let Some(install_dir) = env.install_dir else {
            return Err("未能定位 GravityBox 安装目录。".to_string());
        };
        // B05-02: Query the running Node backend in-memory download state before stopping it,
        // binding installation strictly to the authenticated expectedSha256 (never trust disk sidecar alone).
        let dl_reply = mgr
            .request(serde_json::json!({ "command": "release_update_download_status" }))
            .map_err(|e| format!("无法核验下载状态与预期摘要：{}", e))?;
        let state_obj = dl_reply
            .get("state")
            .and_then(|v| v.as_object())
            .ok_or_else(|| "下载状态缺失，请先重新下载并校验更新包。".to_string())?;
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
            return Err("尚未完成更新包下载或版本摘要未就绪，请先重新校验后再安装。".to_string());
        }
        if let Some(ref c_exp) = caller_expected {
            if c_exp != &backend_expected {
                return Err("安装请求摘要与后端已验证下载摘要不一致，已停止安装。".to_string());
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
                .map_err(|e| format!("无法锁定已校验安装包以防篡改：{}", e))?;
            let meta = lock_file
                .metadata()
                .map_err(|e| format!("无法读取已锁定安装包属性：{}", e))?;
            if !meta.is_file() || (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
                return Err("安装包路径无效或为符号链接，已停止更新。".to_string());
            }
            let (locked_sha, _) = compute_reader_sha256(&mut lock_file)?;
            if locked_sha != backend_expected {
                return Err("安装包持锁复核摘要不一致，已停止安装。".to_string());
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
    .map_err(|e| format!("安装任务执行异常：{}", e))??;

    let _ = (installer_path, install_dir);
    cleanup_all_export_streams();
    app.exit(0);
    Ok(())
}

#[tauri::command]
pub async fn launch_antigravity_cmd(backend: State<'_, Arc<BackendManager>>) -> Result<(), String> {
    let state_dir = backend.state_dir.clone();
    tokio::task::spawn_blocking(move || launch_antigravity(Some(state_dir.as_path())))
        .await
        .map_err(|e| format!("启动失败: {}", e))?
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
    .map_err(|e| format!("安全重启失败: {}", e))?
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
    .map_err(|e| format!("等待 Antigravity 退出失败: {}", e))?
}

#[tauri::command]
pub async fn get_antigravity_running(backend: State<'_, Arc<BackendManager>>) -> Result<bool, String> {
    let res_dir = backend.resource_dir().map(|p| p.to_path_buf());
    tokio::task::spawn_blocking(move || is_antigravity_running(res_dir.as_deref()))
        .await
        .map_err(|e| format!("检测运行状态失败: {}", e))
}

const ALLOWED_EXTERNAL_HOSTS: &[&str] = &[
    "github.com",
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
        return Err("链接格式无效或包含非法字符".to_string());
    }
    let rest = raw
        .strip_prefix("https://")
        .ok_or_else(|| "仅允许打开白名单内的 https:// 链接".to_string())?;
    if rest.is_empty() {
        return Err("链接格式无效".to_string());
    }
    let auth_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..auth_end];
    if authority.is_empty() || authority.contains('@') || authority.contains(':') {
        return Err("链接主机格式无效".to_string());
    }
    let host = authority.to_ascii_lowercase();
    if !ALLOWED_EXTERNAL_HOSTS.contains(&host.as_str()) {
        return Err(format!("目标域名不在安全白名单中: {}", host));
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
            return Err("无法打开默认浏览器".to_string());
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
        .map_err(|e| format!("打开外部链接任务失败: {}", e))?
}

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
use path_and_shell::{
    compute_annual_window_logical_size, open_folder_sync, open_recycle_bin_sync,
    percent_encode_query_component, reveal_in_explorer_sync, sanitize_query_token,
};
#[cfg(test)]
use path_and_shell::{
    is_path_within_state_dir, resolve_explorer_exe, validate_dir_path, validate_json_save_path,
};
pub use png_batch::cleanup_all_png_batches;

#[tauri::command]
pub async fn open_folder(path: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || open_folder_sync(&path))
        .await
        .map_err(|e| format!("打开目录任务失败: {}", e))?
}

#[tauri::command]
pub async fn reveal_in_explorer(path: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || reveal_in_explorer_sync(&path))
        .await
        .map_err(|e| format!("定位文件任务失败: {}", e))?
}

#[tauri::command]
pub async fn open_recycle_bin() -> Result<(), String> {
    tokio::task::spawn_blocking(open_recycle_bin_sync)
        .await
        .map_err(|e| format!("打开回收站任务失败: {}", e))?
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
        .map_err(|e| format!("保存配置任务失败: {}", e))??;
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

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct AnnualWindowParamsEvent {
    year: Option<i32>,
    available_years: Vec<i32>,
    account_id: String,
    environment_id: String,
    scope_label: Option<String>,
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
    let safe_account = {
        let v = sanitize_query_token(account_id.as_deref().unwrap_or("all"), 96);
        if v.is_empty() {
            "all".to_string()
        } else {
            v
        }
    };
    let safe_env = {
        let v = sanitize_query_token(environment_id.as_deref().unwrap_or("all"), 96);
        if v.is_empty() {
            "all".to_string()
        } else {
            v
        }
    };
    let safe_scope = scope_label
        .as_deref()
        .map(|s| sanitize_query_token(s, 48))
        .filter(|s| !s.is_empty());
    let years: Vec<i32> = available_years
        .unwrap_or_default()
        .into_iter()
        .filter(|y| *y >= 2020 && *y <= 2100)
        .take(12)
        .collect();
    let safe_year = year.filter(|y| *y >= 2020 && *y <= 2100);
    let dark = is_dark.unwrap_or(false);

    if let Some(existing) = app.get_webview_window("annual") {
        let payload = AnnualWindowParamsEvent {
            year: safe_year,
            available_years: years,
            account_id: safe_account,
            environment_id: safe_env,
            scope_label: safe_scope,
        };
        let _ = app.emit_to("annual", "gb:annual-report-params", payload);
        let _ = crate::apply_window_theme_and_backdrop(&existing, false, dark);
        let _ = existing.unminimize();
        let _ = existing.show();
        let _ = existing.set_focus();
        return Ok(true);
    }

    let screen_logical_h = app
        .get_webview_window("main")
        .and_then(|w| w.current_monitor().ok().flatten())
        .or_else(|| app.primary_monitor().ok().flatten())
        .map(|m| {
            let scale = m.scale_factor().max(1.0);
            (m.size().height as f64) / scale
        })
        .unwrap_or(900.0);
    let (target_w, target_h) = compute_annual_window_logical_size(screen_logical_h);

    let mut qs_parts: Vec<String> = Vec::new();
    if let Some(y) = safe_year {
        qs_parts.push(format!("year={}", y));
    }
    if !years.is_empty() {
        let joined = years.iter().map(|y| y.to_string()).collect::<Vec<_>>().join(",");
        qs_parts.push(format!("years={}", joined));
    }
    qs_parts.push(format!(
        "accountId={}",
        percent_encode_query_component(&safe_account)
    ));
    qs_parts.push(format!(
        "environmentId={}",
        percent_encode_query_component(&safe_env)
    ));
    if let Some(scope) = safe_scope {
        qs_parts.push(format!("scope={}", percent_encode_query_component(&scope)));
    }
    let url = format!("index.html?{}#annual", qs_parts.join("&"));

    let win = WebviewWindowBuilder::new(&app, "annual", WebviewUrl::App(url.into()))
        .title("Antigravity Replay")
        .inner_size(target_w, target_h)
        .resizable(false)
        .decorations(false)
        .shadow(true)
        .center()
        .visible(false)
        .build()
        .map_err(|e| format!("无法创建年度回顾窗口: {}", e))?;

    #[cfg(windows)]
    {
        crate::apply_windows_rounded_corners(&win);
    }
    let _ = crate::apply_window_theme_and_backdrop(&win, false, dark);
    let _ = win.show();
    let _ = win.set_focus();
    Ok(true)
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
        .map_err(|e| format!("保存 JSON 文件任务失败: {}", e))?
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
        .map_err(|e| format!("保存 CSV 文件任务失败: {}", e))?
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
        .map_err(|e| format!("保存导出文件任务失败: {}", e))?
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
        .map_err(|e| format!("初始化流式导出失败: {}", e))?
}

#[tauri::command]
pub async fn export_stream_write(session_id: String, chunk: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || write_export_stream_chunk(&session_id, &chunk))
        .await
        .map_err(|e| format!("写入流式导出失败: {}", e))?
}

#[tauri::command]
pub async fn export_stream_commit(session_id: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || commit_export_stream_checked(&session_id))
        .await
        .map_err(|e| format!("提交流式导出失败: {}", e))?
}

#[tauri::command]
pub async fn export_stream_abort(session_id: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || abort_export_stream_checked(&session_id))
        .await
        .map_err(|e| format!("取消流式导出失败: {}", e))
}

#[tauri::command]
pub fn quit_app(app: AppHandle, backend: State<'_, Arc<BackendManager>>) {
    let mgr = Arc::clone(backend.inner());
    std::thread::spawn(move || {
        mgr.graceful_stop();
        app.exit(0);
    });
}

#[cfg(test)]
mod tests;
