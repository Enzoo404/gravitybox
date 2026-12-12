use crate::antigravity::{
    get_antigravity_info, inspect_running_antigravity_proxy, is_antigravity_running,
    launch_antigravity, quit_antigravity_detailed, resolve_launch_proxy_plan,
    safe_relaunch_antigravity, AntigravityInfo, GracefulCloseOutcome, RunningProxyInspection,
    SafeRelaunchResult,
};
use crate::autostart;
use crate::backend::BackendManager;
use crate::config::{atomic_replace_file, load_config, save_config_patch, UiConfig};
use crate::ipc_pipe::{normalize_windows_path, strip_verbatim_prefix};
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
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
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
            | "account_import_cockpit"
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

    if is_mutating { Some(cmd) } else { None }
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
    let mode = proxy_obj
        .get("mode")
        .and_then(|v| v.as_str())
        .unwrap_or("off");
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
    proxy_obj.insert(
        "runningState".to_string(),
        Value::String(inspected.running_state),
    );
    match inspected.actual_url {
        Some(url) if !url.is_empty() => {
            proxy_obj.insert("runningActualUrl".to_string(), Value::String(url));
        }
        _ => {
            proxy_obj.remove("runningActualUrl");
        }
    }
}

fn enrich_proxy_reply_with_running_state(
    reply: &mut Value,
    resource_dir: Option<&Path>,
    state_dir: &Path,
) {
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
            enrich_proxy_reply_with_running_state(
                &mut reply,
                mgr.resource_dir(),
                mgr.state_dir.as_path(),
            );
        }
        Ok::<Value, String>(reply)
    })
    .await
    .map_err(|e| format!("后台任务调度失败: {}", e))??;
    if let Some(cmd) = mutating_cmd {
        if res.get("ok").and_then(|v| v.as_bool()) != Some(false) {
            let _ = app.emit(
                "backend-data-changed",
                serde_json::json!({ "command": cmd }),
            );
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
        let dl_ver = state_obj.get("version").and_then(|v| v.as_str()).unwrap_or("").trim();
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
        write_pending_receipt(&state_dir, env!("CARGO_PKG_VERSION"), &clean_version, &install_dir)?;
        // 先优雅停止随附 Node 后端，避免 NSIS 遇到 resources\runtime\node.exe 文件锁。
        mgr.graceful_stop();
        if let Err(err) = launch_detached_nsis_upgrade(&installer_path, std::process::id(), &install_dir) {
            clear_pending_receipt(&state_dir);
            mgr.resume_after_aborted_shutdown();
            return Err(err);
        }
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
pub async fn launch_antigravity_cmd(
    backend: State<'_, Arc<BackendManager>>,
) -> Result<(), String> {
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
pub async fn get_antigravity_running(
    backend: State<'_, Arc<BackendManager>>,
) -> Result<bool, String> {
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

fn resolve_explorer_exe() -> PathBuf {
    let win_dir = std::env::var("SystemRoot")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| std::env::var("WINDIR").ok().filter(|s| !s.trim().is_empty()))
        .unwrap_or_else(|| r"C:\Windows".to_string());
    strip_verbatim_prefix(Path::new(win_dir.trim())).join("explorer.exe")
}

fn normalized_path_is_within(candidate_norm: &str, base_norm: &str) -> bool {
    let cand = candidate_norm.to_lowercase();
    let base = base_norm.to_lowercase();
    if base.is_empty() {
        return false;
    }
    if cand == base {
        return true;
    }
    let prefix = if base.ends_with('\\') {
        base
    } else {
        format!("{}\\", base)
    };
    cand.starts_with(&prefix)
}

fn canonicalize_with_missing_tail(path: &Path) -> Option<PathBuf> {
    let mut trailing: Vec<std::ffi::OsString> = Vec::new();
    let mut cursor = Some(path);
    while let Some(cur) = cursor {
        if let Ok(canon_anc) = std::fs::canonicalize(cur) {
            let mut rebuilt = canon_anc;
            for seg in trailing.iter().rev() {
                rebuilt.push(seg);
            }
            return Some(rebuilt);
        }
        if let Some(name) = cur.file_name() {
            trailing.push(name.to_os_string());
        } else {
            break;
        }
        cursor = cur.parent();
    }
    None
}

fn is_path_within_state_dir(target: &Path, state_dir: &Path) -> bool {
    let target_norm = normalize_windows_path(target);
    let state_norm = normalize_windows_path(state_dir);
    if normalized_path_is_within(&target_norm, &state_norm) {
        return true;
    }
    // Also walk existing ancestors on both state_dir and target to defeat junctions/symlinks/8.3 short paths,
    // even when state_dir or trailing subdirectories of target do not exist yet.
    let canon_state = canonicalize_with_missing_tail(state_dir);
    let canon_state_norm = canon_state.as_deref().map(normalize_windows_path);
    if let Some(ref csn) = canon_state_norm {
        if normalized_path_is_within(&target_norm, csn) {
            return true;
        }
    }
    if let Some(canon_target) = canonicalize_with_missing_tail(target) {
        let canon_target_norm = normalize_windows_path(&canon_target);
        if normalized_path_is_within(&canon_target_norm, &state_norm) {
            return true;
        }
        if let Some(ref csn) = canon_state_norm {
            if normalized_path_is_within(&canon_target_norm, csn) {
                return true;
            }
        }
    }
    false
}

fn is_safe_local_windows_path(raw: &str) -> Option<PathBuf> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return None;
    }
    // Reject UNC/device prefixes (including case-insensitive `\\?\UNC\`) to avoid SMB NTLM leaks
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with(r"\\?\unc\") || lower.starts_with(r"\\.\") || lower.starts_with("//") {
        return None;
    }
    let stripped = strip_verbatim_prefix(std::path::Path::new(trimmed));
    let s = stripped.to_string_lossy();
    if s.starts_with(r"\\") || s.starts_with('/') {
        return None;
    }
    // Require explicit local drive root `X:\` or `X:/`, reject NTFS Alternate Data Streams (`:`), and reject `..`
    let bytes = s.as_bytes();
    if bytes.len() < 3
        || !bytes[0].is_ascii_alphabetic()
        || bytes[1] != b':'
        || (bytes[2] != b'\\' && bytes[2] != b'/')
    {
        return None;
    }
    if s[2..].contains(':') {
        return None;
    }
    if stripped
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return None;
    }
    Some(stripped)
}

fn validate_dir_path(raw: &str) -> Result<PathBuf, String> {
    let p = is_safe_local_windows_path(raw).ok_or_else(|| "无效的目录路径".to_string())?;
    if !p.is_dir() {
        return Err(format!("目标不是有效目录: {}", p.display()));
    }
    Ok(p)
}

fn validate_export_save_path(raw: &str, state_dir: &Path, expected_ext: &str) -> Result<PathBuf, String> {
    let p = is_safe_local_windows_path(raw).ok_or_else(|| "保存路径无效".to_string())?;
    if is_path_within_state_dir(&p, state_dir) {
        return Err("不允许将导出文件覆盖写入 GravityBox 数据目录内部".to_string());
    }
    let ext_ok = p
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.eq_ignore_ascii_case(expected_ext))
        .unwrap_or(false);
    if !ext_ok {
        return Err(format!("仅允许保存为 .{} 文件", expected_ext));
    }
    if let Ok(meta) = std::fs::symlink_metadata(&p) {
        if meta.file_type().is_symlink() || meta.is_dir() {
            return Err("目标路径不允许覆盖目录或符号链接".to_string());
        }
    }
    Ok(p)
}

fn validate_json_save_path(raw: &str, state_dir: &Path) -> Result<PathBuf, String> {
    validate_export_save_path(raw, state_dir, "json")
}

fn open_folder_sync(path: &str) -> Result<(), String> {
    let p = validate_dir_path(path)?;
    #[cfg(windows)]
    {
        Command::new(resolve_explorer_exe())
            .arg(&p)
            .spawn()
            .map_err(|e| format!("无法打开资源管理器: {}", e))?;
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = p;
        Err("Unsupported platform".to_string())
    }
}

fn reveal_in_explorer_sync(path: &str) -> Result<(), String> {
    let p = is_safe_local_windows_path(path).ok_or_else(|| "无效的文件或目录路径".to_string())?;
    if !p.exists() {
        if let Some(parent) = p.parent() {
            if parent.is_dir() {
                return open_folder_sync(&parent.to_string_lossy());
            }
        }
        return Err(format!("路径不存在: {}", p.display()));
    }
    #[cfg(windows)]
    {
        let explorer = resolve_explorer_exe();
        if p.is_file() {
            Command::new(&explorer)
                .arg("/select,")
                .arg(&p)
                .spawn()
                .map_err(|e| format!("无法在资源管理器中定位文件: {}", e))?;
            Ok(())
        } else if p.is_dir() {
            Command::new(&explorer)
                .arg(&p)
                .spawn()
                .map_err(|e| format!("无法打开目录: {}", e))?;
            Ok(())
        } else {
            Err(format!("路径不是有效文件或目录: {}", p.display()))
        }
    }
    #[cfg(not(windows))]
    {
        Err("Unsupported platform".to_string())
    }
}

fn open_recycle_bin_sync() -> Result<(), String> {
    #[cfg(windows)]
    {
        Command::new(resolve_explorer_exe())
            .arg("shell:RecycleBinFolder")
            .spawn()
            .map_err(|e| format!("无法打开回收站: {}", e))?;
        Ok(())
    }
    #[cfg(not(windows))]
    {
        Err("Unsupported platform".to_string())
    }
}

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
pub fn set_tray_autohide_suppressed(
    app: AppHandle,
    suppressed: bool,
    ensure_visible: Option<bool>,
) {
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

fn sanitize_query_token(raw: &str, max_len: usize) -> String {
    raw.trim()
        .chars()
        .filter(|c| !c.is_control())
        .take(max_len)
        .collect()
}

fn percent_encode_query_component(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for b in raw.as_bytes() {
        match *b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(*b as char);
            }
            _ => {
                out.push_str(&format!("%{:02X}", b));
            }
        }
    }
    out
}

fn compute_annual_window_logical_size(screen_logical_h: f64) -> (f64, f64) {
    let target_h = (screen_logical_h * 0.86).clamp(640.0, 840.0).floor();
    // Top bar (42) + progress bar (14) + bottom inset (14) = 70px chrome overhead
    let poster_h = (target_h - 70.0).max(540.0);
    let poster_w = (poster_h * (3.0 / 4.0)).floor();
    // Reserve outer left/right nav gutters (34px + 8px gap each side) + 14px window padding so arrows never cover poster text
    let target_w = (poster_w + 112.0).max(540.0);
    (target_w, target_h)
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
        if v.is_empty() { "all".to_string() } else { v }
    };
    let safe_env = {
        let v = sanitize_query_token(environment_id.as_deref().unwrap_or("all"), 96);
        if v.is_empty() { "all".to_string() } else { v }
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
        let joined = years
            .iter()
            .map(|y| y.to_string())
            .collect::<Vec<_>>()
            .join(",");
        qs_parts.push(format!("years={}", joined));
    }
    qs_parts.push(format!("accountId={}", percent_encode_query_component(&safe_account)));
    qs_parts.push(format!("environmentId={}", percent_encode_query_component(&safe_env)));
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

fn save_json_file_checked(path: &str, content: Value, state_dir: &Path) -> Result<(), String> {
    use std::io::Write;
    let target = validate_json_save_path(path, state_dir)?;
    let parent = target
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| "保存路径缺少有效父目录".to_string())?;
    std::fs::create_dir_all(parent).map_err(|e| format!("无法创建目标目录: {}", e))?;

    let mut pretty = serde_json::to_string_pretty(&content)
        .map_err(|e| format!("JSON 序列化失败: {}", e))?;
    pretty.push('\n');
    if pretty.len() > MAX_SINGLE_SAVE_BYTES {
        return Err(format!("导出内容超出单次保存上限（{} MiB）", MAX_SINGLE_SAVE_BYTES / (1024 * 1024)));
    }

    let seq = EXPORT_STREAM_SEQ.fetch_add(1, Ordering::Relaxed);
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let file_name = target
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("export.json");
    let tmp = parent.join(format!(".{}.tmp.{}.{}.{}", file_name, std::process::id(), stamp, seq));

    let write_res = (|| -> std::io::Result<()> {
        let mut f = std::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&tmp)?;
        f.write_all(pretty.as_bytes())?;
        f.sync_all()?;
        Ok(())
    })();
    if let Err(err) = write_res {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("文件写入失败: {}", err));
    }

    let verified_target = match validate_json_save_path(path, state_dir) {
        Ok(v) => v,
        Err(err) => {
            let _ = std::fs::remove_file(&tmp);
            return Err(err);
        }
    };
    if let Err(err) = atomic_replace_file(&tmp, &verified_target) {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("文件保存失败: {}", err));
    }
    Ok(())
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

fn save_csv_file_checked(path: &str, content: &str, state_dir: &Path) -> Result<(), String> {
    use std::io::Write;
    if content.len() > MAX_SINGLE_SAVE_BYTES {
        return Err(format!("导出内容超出单次保存上限（{} MiB）", MAX_SINGLE_SAVE_BYTES / (1024 * 1024)));
    }
    let target = validate_export_save_path(path, state_dir, "csv")?;
    let parent = target
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| "保存路径缺少有效父目录".to_string())?;
    std::fs::create_dir_all(parent).map_err(|e| format!("无法创建目标目录: {}", e))?;

    let seq = EXPORT_STREAM_SEQ.fetch_add(1, Ordering::Relaxed);
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let file_name = target
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("export.csv");
    let tmp = parent.join(format!(".{}.tmp.{}.{}.{}", file_name, std::process::id(), stamp, seq));

    let write_res = (|| -> std::io::Result<()> {
        let mut f = std::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&tmp)?;
        f.write_all(content.as_bytes())?;
        f.sync_all()?;
        Ok(())
    })();
    if let Err(err) = write_res {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("文件写入失败: {}", err));
    }

    let verified_target = match validate_export_save_path(path, state_dir, "csv") {
        Ok(v) => v,
        Err(err) => {
            let _ = std::fs::remove_file(&tmp);
            return Err(err);
        }
    };
    if let Err(err) = atomic_replace_file(&tmp, &verified_target) {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("文件保存失败: {}", err));
    }
    Ok(())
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

fn save_binary_file_checked(path: &str, bytes: &[u8], format: &str, state_dir: &Path) -> Result<(), String> {
    use std::io::Write;
    let normalized_ext = format.trim().to_ascii_lowercase();
    if normalized_ext != "png" && normalized_ext != "pdf" {
        return Err("仅允许导出 PNG 或 PDF 文件".to_string());
    }
    if bytes.is_empty() {
        return Err("导出内容为空".to_string());
    }
    if bytes.len() > MAX_SINGLE_SAVE_BYTES {
        return Err(format!("导出内容超出单次保存上限（{} MiB）", MAX_SINGLE_SAVE_BYTES / (1024 * 1024)));
    }
    let target = validate_export_save_path(path, state_dir, &normalized_ext)?;
    let parent = target
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| "保存路径缺少有效父目录".to_string())?;
    std::fs::create_dir_all(parent).map_err(|e| format!("无法创建目标目录: {}", e))?;

    let seq = EXPORT_STREAM_SEQ.fetch_add(1, Ordering::Relaxed);
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let file_name = target
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("export.bin");
    let tmp = parent.join(format!(".{}.tmp.{}.{}.{}", file_name, std::process::id(), stamp, seq));

    let write_res = (|| -> std::io::Result<()> {
        let mut f = std::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        Ok(())
    })();
    if let Err(err) = write_res {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("文件写入失败: {}", err));
    }

    let verified_target = match validate_export_save_path(path, state_dir, &normalized_ext) {
        Ok(v) => v,
        Err(err) => {
            let _ = std::fs::remove_file(&tmp);
            return Err(err);
        }
    };
    if let Err(err) = atomic_replace_file(&tmp, &verified_target) {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("文件保存失败: {}", err));
    }
    Ok(())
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

struct ExportStreamSession {
    io: Arc<Mutex<Option<std::fs::File>>>,
    temp_path: PathBuf,
    target_path: PathBuf,
    format: String,
    state_dir: PathBuf,
    expires_at: std::time::Instant,
    cancelled: Arc<AtomicBool>,
    committing: bool,
    written_bytes: u64,
}

const MAX_SINGLE_SAVE_BYTES: usize = 64 * 1024 * 1024;
const MAX_EXPORT_CHUNK_BYTES: usize = 8 * 1024 * 1024;
const MAX_EXPORT_STREAM_BYTES: u64 = 256 * 1024 * 1024;
const MAX_TOTAL_EXPORT_BYTES: u64 = 512 * 1024 * 1024;
const MAX_ACTIVE_EXPORT_STREAMS: usize = 8;
const EXPORT_STREAM_IDLE_TTL_SECS: u64 = 1800;
static EXPORT_STREAM_SEQ: AtomicU64 = AtomicU64::new(1);
static EXPORT_STREAMS: OnceLock<Mutex<HashMap<String, ExportStreamSession>>> = OnceLock::new();

fn export_stream_registry() -> &'static Mutex<HashMap<String, ExportStreamSession>> {
    EXPORT_STREAMS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn remove_export_temp(path: &Path) {
    if !path.as_os_str().is_empty() {
        let _ = std::fs::remove_file(path);
    }
}

struct DroppedExportCleanup {
    io: Arc<Mutex<Option<std::fs::File>>>,
    temp_path: PathBuf,
}

impl DroppedExportCleanup {
    fn cleanup(self) {
        if let Ok(mut guard) = self.io.lock() {
            drop(guard.take());
        }
        remove_export_temp(&self.temp_path);
    }
}

fn collect_cancel_export_session(
    map: &mut HashMap<String, ExportStreamSession>,
    id: &str,
) -> Option<DroppedExportCleanup> {
    if let Some(session) = map.get(id) {
        session.cancelled.store(true, Ordering::Release);
        // A commit owns the open handle until sync finishes. It also owns cleanup on Windows.
        if session.committing {
            return None;
        }
    }
    map.remove(id).map(|session| DroppedExportCleanup {
        io: session.io,
        temp_path: session.temp_path,
    })
}

pub fn cleanup_all_export_streams() {
    let cleanups: Vec<DroppedExportCleanup> = {
        let Ok(mut map) = export_stream_registry().lock() else {
            return;
        };
        let ids: Vec<_> = map.keys().cloned().collect();
        ids.into_iter()
            .filter_map(|id| collect_cancel_export_session(&mut map, &id))
            .collect()
    };
    for item in cleanups {
        item.cleanup();
    }
}

fn export_stream_deadline() -> std::time::Instant {
    std::time::Instant::now() + std::time::Duration::from_secs(EXPORT_STREAM_IDLE_TTL_SECS)
}

fn collect_stale_export_streams(map: &mut HashMap<String, ExportStreamSession>) -> Vec<DroppedExportCleanup> {
    let now = std::time::Instant::now();
    let stale_ids: Vec<String> = map
        .iter()
        .filter(|(_, sess)| !sess.committing && sess.expires_at <= now)
        .map(|(id, _)| id.clone())
        .collect();
    stale_ids
        .into_iter()
        .filter_map(|id| collect_cancel_export_session(map, &id))
        .collect()
}

fn open_export_stream_checked(path: &str, format: &str, state_dir: &Path) -> Result<String, String> {
    let ext = match format.trim().to_ascii_lowercase().as_str() {
        "csv" => "csv",
        "json" => "json",
        _ => return Err("不支持的导出格式".to_string()),
    };
    let target = validate_export_save_path(path, state_dir, ext)?;
    let parent = target
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| "保存路径缺少有效父目录".to_string())?;
    std::fs::create_dir_all(parent).map_err(|e| format!("无法创建目标目录: {}", e))?;

    let seq = EXPORT_STREAM_SEQ.fetch_add(1, Ordering::Relaxed);
    let session_id = format!("exp-{}-{}", std::process::id(), seq);

    // Atomically evict stale sessions, verify capacity, and reserve slot under a single short lock acquisition.
    let stale_cleanups = {
        let mut map = export_stream_registry()
            .lock()
            .map_err(|_| "导出会话锁异常".to_string())?;
        let cleanups = collect_stale_export_streams(&mut map);
        if map.len() >= MAX_ACTIVE_EXPORT_STREAMS {
            drop(map);
            for item in cleanups {
                item.cleanup();
            }
            return Err("同时进行的导出任务过多，请稍后重试".to_string());
        }
        map.insert(
            session_id.clone(),
            ExportStreamSession {
                io: Arc::new(Mutex::new(None)),
                temp_path: PathBuf::new(),
                target_path: target.clone(),
                format: ext.to_string(),
                state_dir: state_dir.to_path_buf(),
                expires_at: export_stream_deadline(),
                cancelled: Arc::new(AtomicBool::new(false)),
                committing: false,
                written_bytes: 0,
            },
        );
        cleanups
    };
    for item in stale_cleanups {
        item.cleanup();
    }

    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let file_name = target
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("export.tmp");
    let tmp = parent.join(format!(".{}.tmp.{}.{}.{}", file_name, std::process::id(), stamp, seq));
    let file = match std::fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&tmp)
    {
        Ok(f) => f,
        Err(e) => {
            if let Ok(mut map) = export_stream_registry().lock() {
                map.remove(&session_id);
            }
            return Err(format!("无法创建导出临时文件: {}", e));
        }
    };

    let io_arc = {
        let mut map = match export_stream_registry().lock() {
            Ok(guard) => guard,
            Err(_) => {
                drop(file);
                let _ = std::fs::remove_file(&tmp);
                return Err("导出会话锁异常".to_string());
            }
        };
        if let Some(slot) = map.get_mut(&session_id) {
            if slot.cancelled.load(Ordering::Acquire) {
                map.remove(&session_id);
                drop(map);
                drop(file);
                let _ = std::fs::remove_file(&tmp);
                return Err("导出会话已被取消".to_string());
            }
            slot.temp_path = tmp.clone();
            slot.expires_at = export_stream_deadline();
            Arc::clone(&slot.io)
        } else {
            drop(map);
            drop(file);
            let _ = std::fs::remove_file(&tmp);
            return Err("导出会话已被取消".to_string());
        }
    };
    if let Ok(mut guard) = io_arc.lock() {
        *guard = Some(file);
    } else {
        abort_export_stream_checked(&session_id);
        let _ = std::fs::remove_file(&tmp);
        return Err("导出文件句柄锁异常".to_string());
    }
    Ok(session_id)
}

fn write_export_stream_chunk(session_id: &str, chunk: &str) -> Result<(), String> {
    use std::io::Write;
    let chunk_bytes = chunk.len();
    let mut deferred_cleanups: Vec<DroppedExportCleanup> = Vec::new();
    let (io_arc, cancelled) = {
        let mut map = export_stream_registry()
            .lock()
            .map_err(|_| "导出会话锁异常".to_string())?;
        deferred_cleanups.extend(collect_stale_export_streams(&mut map));
        if chunk_bytes > MAX_EXPORT_CHUNK_BYTES {
            if let Some(c) = collect_cancel_export_session(&mut map, session_id) {
                deferred_cleanups.push(c);
            }
            drop(map);
            for item in deferred_cleanups {
                item.cleanup();
            }
            return Err(format!("单次导出分片超出上限（{} MiB）", MAX_EXPORT_CHUNK_BYTES / (1024 * 1024)));
        }
        let total_active_bytes: u64 = map.values().map(|s| s.written_bytes).sum();
        let next_total_bytes = total_active_bytes.saturating_add(chunk_bytes as u64);
        let session = match map.get_mut(session_id) {
            Some(s) => s,
            None => {
                drop(map);
                for item in deferred_cleanups {
                    item.cleanup();
                }
                return Err("导出会话不存在或已关闭".to_string());
            }
        };
        if session.cancelled.load(Ordering::Acquire) {
            if let Some(c) = collect_cancel_export_session(&mut map, session_id) {
                deferred_cleanups.push(c);
            }
            drop(map);
            for item in deferred_cleanups {
                item.cleanup();
            }
            return Err("导出会话已被取消".to_string());
        }
        if session.committing {
            drop(map);
            for item in deferred_cleanups {
                item.cleanup();
            }
            return Err("导出流正在提交，请勿继续写入分片".to_string());
        }
        let next_stream_bytes = session.written_bytes.saturating_add(chunk_bytes as u64);
        if next_stream_bytes > MAX_EXPORT_STREAM_BYTES || next_total_bytes > MAX_TOTAL_EXPORT_BYTES {
            if let Some(c) = collect_cancel_export_session(&mut map, session_id) {
                deferred_cleanups.push(c);
            }
            drop(map);
            for item in deferred_cleanups {
                item.cleanup();
            }
            return Err("导出体积超出安全上限，已中止导出".to_string());
        }
        session.written_bytes = next_stream_bytes;
        session.expires_at = export_stream_deadline();
        (Arc::clone(&session.io), Arc::clone(&session.cancelled))
    };
    for item in deferred_cleanups {
        item.cleanup();
    }

    let write_res = (|| -> Result<(), String> {
        let mut guard = io_arc.lock().map_err(|_| "导出文件句柄锁异常".to_string())?;
        if cancelled.load(Ordering::Acquire) {
            return Err("导出会话已被取消".to_string());
        }
        let file = guard
            .as_mut()
            .ok_or_else(|| "导出文件句柄尚未就绪".to_string())?;
        file.write_all(chunk.as_bytes())
            .map_err(|err| format!("文件写入失败: {}", err))
    })();
    if let Err(err) = write_res {
        abort_export_stream_if_not_committing(session_id);
        return Err(err);
    }
    Ok(())
}

fn commit_export_stream_checked(session_id: &str) -> Result<(), String> {
    commit_export_stream_with_sync(session_id, std::fs::File::sync_all)
}

fn commit_export_stream_with_sync(
    session_id: &str,
    sync: impl FnOnce(&std::fs::File) -> std::io::Result<()>,
) -> Result<(), String> {
    let mut stale_cleanups = Vec::new();
    let (io_arc, cancelled, temp_path, target_path, format, state_dir) = {
        let mut map = export_stream_registry()
            .lock()
            .map_err(|_| "导出会话锁异常".to_string())?;
        stale_cleanups.extend(collect_stale_export_streams(&mut map));
        let Some(session) = map.get_mut(session_id) else {
            drop(map);
            for item in stale_cleanups {
                item.cleanup();
            }
            return Err("导出会话不存在或已关闭".to_string());
        };
        if session.committing {
            drop(map);
            for item in stale_cleanups {
                item.cleanup();
            }
            return Err("导出流正在提交，请勿重复提交".to_string());
        }
        session.committing = true;
        (
            Arc::clone(&session.io),
            Arc::clone(&session.cancelled),
            session.temp_path.clone(),
            session.target_path.clone(),
            session.format.clone(),
            session.state_dir.clone(),
        )
    };
    for item in stale_cleanups {
        item.cleanup();
    }

    let sync_result = (|| -> Result<(), String> {
        let mut guard = io_arc.lock().map_err(|_| "导出文件句柄锁异常".to_string())?;
        let file = guard.take().ok_or_else(|| "导出文件句柄无效".to_string())?;
        if cancelled.load(Ordering::Acquire) {
            drop(file);
            return Err("导出会话已被取消".to_string());
        }
        let res = sync(&file);
        drop(file);
        res.map_err(|err| format!("文件落盘失败: {}", err))
    })();

    let result = (|| -> Result<(), String> {
        sync_result?;
        if cancelled.load(Ordering::Acquire) {
            return Err("导出会话已被取消".to_string());
        }
        let target = validate_export_save_path(
            &target_path.to_string_lossy(),
            &state_dir,
            &format,
        )?;
        // Hold per-session io lock across replacement while keeping the global registry lock free.
        let _io_guard = io_arc.lock().map_err(|_| "导出文件句柄锁异常".to_string())?;
        if cancelled.load(Ordering::Acquire) {
            return Err("导出会话已被取消".to_string());
        }
        atomic_replace_file(&temp_path, &target)
            .map_err(|err| format!("文件保存失败: {}", err))
    })();

    if let Ok(mut map) = export_stream_registry().lock() {
        map.remove(session_id);
    }
    if result.is_err() {
        remove_export_temp(&temp_path);
    }
    result
}

fn abort_export_stream_checked(session_id: &str) {
    let cleanup = {
        let Ok(mut map) = export_stream_registry().lock() else {
            return;
        };
        collect_cancel_export_session(&mut map, session_id)
    };
    if let Some(item) = cleanup {
        item.cleanup();
    }
}

fn abort_export_stream_if_not_committing(session_id: &str) {
    let cleanup = {
        let Ok(mut map) = export_stream_registry().lock() else {
            return;
        };
        if map.get(session_id).is_some_and(|s| s.committing) {
            return;
        }
        collect_cancel_export_session(&mut map, session_id)
    };
    if let Some(item) = cleanup {
        item.cleanup();
    }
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
mod tests {
    use super::*;

    #[test]
    fn external_url_whitelist_enforces_https_and_rejects_spoofing() {
        // Allowed HTTPS whitelist domains
        assert!(validate_external_url("https://github.com/Enzoo404/gravitybox/releases").is_ok());
        assert!(validate_external_url("https://GITHUB.COM/Enzoo404/gravitybox").is_ok());
        assert!(
            validate_external_url("https://raw.githubusercontent.com/Enzoo404/gravitybox/main/pricing.json").is_ok()
        );
        assert!(validate_external_url("https://cdn.jsdelivr.net/gh/Enzoo404/gravitybox/pricing.json").is_ok());
        assert!(
            validate_external_url("https://accounts.google.com/o/oauth2/v2/auth?client_id=abc&scope=openid").is_ok()
        );
        assert!(validate_external_url("https://aistudio.google.com/pricing").is_ok());
        assert!(validate_external_url("https://cloud.google.com/vertex-ai/pricing").is_ok());
        assert!(validate_external_url("https://platform.claude.com/docs/en/about-claude/pricing").is_ok());
        assert!(validate_external_url("https://developers.openai.com/api/docs/pricing").is_ok());

        // Must reject HTTP, non-whitelisted hosts, prefix/suffix tricks, userinfo, quotes, spaces, control chars, ports
        assert!(validate_external_url("http://github.com/Enzoo404/gravitybox").is_err());
        assert!(validate_external_url("https://attacker.example.invalid/phish").is_err());
        assert!(validate_external_url("https://github.com.example.invalid/phish").is_err());
        assert!(validate_external_url("https://evil-github.com/phish").is_err());
        assert!(validate_external_url("https://github.com@example.invalid/phish").is_err());
        assert!(validate_external_url("https://github.com:8443/Enzoo404").is_err());
        assert!(validate_external_url("https://github.com/Enzoo404 \"--evil\"").is_err());
        assert!(validate_external_url("https://github.com/Enzoo404'bad").is_err());
        assert!(validate_external_url("https://github.com/Enzoo404\r\n").is_err());
        assert!(validate_external_url("https://github.com/Enzoo404\r\nX-Inject:1").is_err());
        assert!(validate_external_url("https://github.com/Enzoo404\0").is_err());
        assert!(validate_external_url(r"https://github.com\example.invalid").is_err());
        assert!(validate_external_url("javascript:alert(1)").is_err());
    }

    #[test]
    fn explorer_exe_resolves_absolute_system_path() {
        let exe = resolve_explorer_exe();
        let s = exe.to_string_lossy();
        assert!(!s.starts_with(r"\\?\"), "must not have verbatim prefix: {}", s);
        assert!(
            s.to_ascii_lowercase().ends_with(r"\explorer.exe"),
            "must resolve to explorer.exe: {}",
            s
        );
        assert!(exe.is_absolute(), "must be absolute: {}", s);
    }

    #[test]
    fn dir_and_json_path_validation_enforces_security_boundaries() {
        let root_tmp = strip_verbatim_prefix(&std::env::temp_dir())
            .join(format!("gb-cmd-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root_tmp);
        let state_dir = root_tmp.join("GravityBox");
        let export_dir = root_tmp.join("GravityBoxBackup");
        std::fs::create_dir_all(state_dir.join("sub")).unwrap();
        std::fs::create_dir_all(&export_dir).unwrap();

        let fake_exe = export_dir.join("calc.exe");
        std::fs::write(&fake_exe, b"stub").unwrap();

        // open_folder validator accepts local directories and rejects files, UNC, traversal, leading '/', and control chars
        assert!(validate_dir_path(&export_dir.to_string_lossy()).is_ok());
        assert!(validate_dir_path(&fake_exe.to_string_lossy()).is_err());
        assert!(validate_dir_path("/select,C:\\Windows").is_err());
        assert!(validate_dir_path("C:\\Temp\0evil").is_err());
        assert!(validate_dir_path(r"\\attacker\share").is_err());
        assert!(validate_dir_path(r"\\?\UNC\attacker\share").is_err());
        assert!(validate_dir_path(r"C:\Temp\..\Windows").is_err());

        // save_json_file validator accepts external sibling .json/.JSON and rejects state_dir + subdirs + bad paths
        let ok_json = export_dir.join("backup.JSON");
        assert!(validate_json_save_path(&ok_json.to_string_lossy(), &state_dir).is_ok());
        assert!(validate_json_save_path(&fake_exe.to_string_lossy(), &state_dir).is_err());
        assert!(validate_json_save_path(&export_dir.join("run.bat").to_string_lossy(), &state_dir).is_err());
        assert!(validate_json_save_path("C:\\Temp\\bad\0.json", &state_dir).is_err());
        assert!(validate_json_save_path("/weird.json", &state_dir).is_err());
        assert!(validate_json_save_path(r"\\attacker\share\leak.json", &state_dir).is_err());
        assert!(validate_json_save_path(r"C:\Temp\..\leak.json", &state_dir).is_err());
        assert!(validate_json_save_path(r"C:\Temp\leak.json:evil_stream", &state_dir).is_err());

        // Must refuse overwriting files inside state_dir or any subdirectory (case-insensitive & verbatim)
        assert!(validate_json_save_path(&state_dir.join("config.json").to_string_lossy(), &state_dir).is_err());
        assert!(validate_json_save_path(&state_dir.join("accounts.json").to_string_lossy(), &state_dir).is_err());
        assert!(validate_json_save_path(&state_dir.join("ipc-session.json").to_string_lossy(), &state_dir).is_err());
        assert!(validate_json_save_path(&state_dir.join("sub").join("nested.json").to_string_lossy(), &state_dir).is_err());
        let upper_inside = state_dir
            .join("CONFIG.JSON")
            .to_string_lossy()
            .to_ascii_uppercase();
        assert!(validate_json_save_path(&upper_inside, &state_dir).is_err());

        // Atomic JSON save roundtrip outside state_dir succeeds; inside state_dir fails
        let out_file = export_dir.join("accounts-export.json");
        save_json_file_checked(
            &out_file.to_string_lossy(),
            serde_json::json!({ "version": 1, "accounts": [] }),
            &state_dir,
        )
        .unwrap();
        let saved = std::fs::read_to_string(&out_file).unwrap();
        assert!(saved.contains("\"version\": 1"));

        assert!(save_json_file_checked(
            &state_dir.join("config.json").to_string_lossy(),
            serde_json::json!({ "pwn": true }),
            &state_dir,
        )
        .is_err());

        let _ = std::fs::remove_dir_all(&root_tmp);
    }

    #[test]
    fn backend_mutating_command_classification_excludes_reads_and_includes_writes() {
        for read_cmd in [
            "ping",
            "status",
            "task_list",
            "dashboard_summary",
            "account_list",
            "account_get",
            "account_switch_preflight",
            "account_recovery_info",
            "account_export_backup",
            "proxy_get",
            "auto_switch_get",
            "maintenance_scan",
            "maintenance_history",
            "usage_summary",
            "usage_events",
            "pricing_sync_status",
            "dictionary_sync_status",
            "api_pricing_revalue_preview",
            "release_update_check",
            "release_update_download_start",
            "release_update_download_status",
            "release_update_download_cancel",
        ] {
            assert_eq!(
                is_backend_mutating_command(&serde_json::json!({ "command": read_cmd })),
                None,
                "read command must not emit backend-data-changed: {read_cmd}"
            );
        }
        assert_eq!(
            is_backend_mutating_command(&serde_json::json!({ "command": "auto_switch_best", "execute": false })),
            None
        );
        assert_eq!(
            is_backend_mutating_command(&serde_json::json!({ "command": "auto_switch_best", "execute": true })),
            Some("auto_switch_best")
        );

        for write_cmd in [
            "account_switch",
            "account_delete",
            "account_rename",
            "account_import_json",
            "proxy_set",
            "auto_switch_set",
            "auto_switch_execute",
            "maintenance_clear",
            "maintenance_smart_clear",
            "maintenance_restore",
            "config_set",
            "language_set",
            "hud_set",
            "pricing_sync_check",
            "pricing_sync_set",
            "dictionary_sync_set",
            "dictionary_sync_check",
            "dictionary_sync_clear",
            "api_pricing_revalue",
            "usage_revalue",
        ] {
            assert_eq!(
                is_backend_mutating_command(&serde_json::json!({ "command": write_cmd })),
                Some(write_cmd),
                "write command must emit backend-data-changed: {write_cmd}"
            );
        }
    }

    #[test]
    fn save_csv_file_enforces_extension_and_state_dir_boundary() {
        let base = std::env::temp_dir().join(format!("gb-csv-test-{}", std::process::id()));
        let state_dir = base.join("state");
        let export_dir = base.join("exports");
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&state_dir).unwrap();
        std::fs::create_dir_all(&export_dir).unwrap();

        let inside_state = state_dir.join("leak.csv");
        assert!(save_csv_file_checked(&inside_state.to_string_lossy(), "a,b\n", &state_dir).is_err());

        let wrong_ext = export_dir.join("usage.txt");
        assert!(save_csv_file_checked(&wrong_ext.to_string_lossy(), "a,b\n", &state_dir).is_err());

        let valid_csv = export_dir.join("usage.csv");
        save_csv_file_checked(&valid_csv.to_string_lossy(), "\u{FEFF}a,b\r\n1,2\r\n", &state_dir).unwrap();
        assert_eq!(std::fs::read_to_string(&valid_csv).unwrap(), "\u{FEFF}a,b\r\n1,2\r\n");

        let _ = std::fs::remove_dir_all(&base);
    }

    static EXPORT_TEST_LOCK: Mutex<()> = Mutex::new(());

    #[test]
    fn export_stream_writes_atomically_and_cleans_up_on_abort() {
        let _test = EXPORT_TEST_LOCK.lock().unwrap();
        let base = std::env::temp_dir().join(format!("gb-stream-export-test-{}", std::process::id()));
        let state_dir = base.join("state");
        let export_dir = base.join("exports");
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&state_dir).unwrap();
        std::fs::create_dir_all(&export_dir).unwrap();

        assert!(open_export_stream_checked(&state_dir.join("leak.csv").to_string_lossy(), "csv", &state_dir).is_err());
        assert!(open_export_stream_checked(&export_dir.join("bad.txt").to_string_lossy(), "txt", &state_dir).is_err());

        let committed_path = export_dir.join("events.csv");
        let sid = open_export_stream_checked(&committed_path.to_string_lossy(), "csv", &state_dir).unwrap();
        write_export_stream_chunk(&sid, "\u{FEFF}a,b\r\n").unwrap();
        write_export_stream_chunk(&sid, "1,2\r\n").unwrap();
        assert!(!committed_path.exists());
        commit_export_stream_checked(&sid).unwrap();
        assert_eq!(std::fs::read_to_string(&committed_path).unwrap(), "\u{FEFF}a,b\r\n1,2\r\n");

        let aborted_path = export_dir.join("aborted.json");
        let abort_sid = open_export_stream_checked(&aborted_path.to_string_lossy(), "json", &state_dir).unwrap();
        write_export_stream_chunk(&abort_sid, "{\"rows\":[").unwrap();
        abort_export_stream_checked(&abort_sid);
        assert!(!aborted_path.exists());
        let leftover_tmps: Vec<_> = std::fs::read_dir(&export_dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().contains(".tmp."))
            .collect();
        assert!(leftover_tmps.is_empty(), "aborted stream must remove temp file");

        // Capacity limit: max 8 concurrent sessions, 9th must fail cleanly
        let mut sids = Vec::new();
        for i in 0..MAX_ACTIVE_EXPORT_STREAMS {
            let p = export_dir.join(format!("cap-{i}.csv"));
            sids.push(open_export_stream_checked(&p.to_string_lossy(), "csv", &state_dir).unwrap());
        }
        let overflow = open_export_stream_checked(&export_dir.join("overflow.csv").to_string_lossy(), "csv", &state_dir);
        assert!(overflow.is_err(), "9th concurrent stream must be rejected");
        for sid_item in sids {
            abort_export_stream_checked(&sid_item);
        }

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn export_stream_cancels_while_sync_is_pending_and_evicts_idle_sessions() {
        let _test = EXPORT_TEST_LOCK.lock().unwrap();
        let base = std::env::temp_dir().join(format!("gb-stream-race-{}", std::process::id()));
        let state = base.join("state");
        std::fs::create_dir_all(&state).unwrap();
        let target = base.join("target.csv");
        std::fs::write(&target, "original").unwrap();
        let target_string = target.to_string_lossy();
        let session = open_export_stream_checked(&target_string, "csv", &state).unwrap();
        write_export_stream_chunk(&session, "replacement").unwrap();
        let (started_tx, started_rx) = std::sync::mpsc::channel();
        let (continue_tx, continue_rx) = std::sync::mpsc::channel();
        let id = session.clone();
        let commit = std::thread::spawn(move || commit_export_stream_with_sync(&id, |_| {
            started_tx.send(()).unwrap();
            continue_rx.recv_timeout(std::time::Duration::from_secs(5)).unwrap();
            Ok(())
        }));
        started_rx.recv_timeout(std::time::Duration::from_secs(5)).unwrap();
        cleanup_all_export_streams();
        continue_tx.send(()).unwrap();
        assert!(commit.join().unwrap().is_err());
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "original");

        for operation in [write_export_stream_chunk as fn(&str, &str) -> Result<(), String>,
            |session, _| commit_export_stream_checked(session)] {
            let id = open_export_stream_checked(&target_string, "csv", &state).unwrap();
            {
                let mut map = export_stream_registry().lock().unwrap();
                map.get_mut(&id).unwrap().expires_at = std::time::Instant::now();
            }
            assert!(operation(&id, "must not be written").is_err());
            assert!(!export_stream_registry().lock().unwrap().contains_key(&id));
        }
        assert!(!std::fs::read_dir(&base).unwrap().filter_map(Result::ok)
            .any(|item| item.file_name().to_string_lossy().contains(".tmp.")));
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn export_stream_rejects_oversized_chunk_and_cleans_up_session() {
        let _test = EXPORT_TEST_LOCK.lock().unwrap();
        let base = std::env::temp_dir().join(format!("gb-stream-limit-{}", std::process::id()));
        let state = base.join("state");
        let export_dir = base.join("exports");
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&state).unwrap();
        std::fs::create_dir_all(&export_dir).unwrap();

        let target = export_dir.join("oversized.csv");
        let sid = open_export_stream_checked(&target.to_string_lossy(), "csv", &state).unwrap();
        let oversized = "x".repeat(MAX_EXPORT_CHUNK_BYTES + 1);
        assert!(write_export_stream_chunk(&sid, &oversized).is_err());
        assert!(!export_stream_registry().lock().unwrap().contains_key(&sid));
        assert!(!target.exists());
        assert!(!std::fs::read_dir(&export_dir).unwrap().filter_map(Result::ok)
            .any(|item| item.file_name().to_string_lossy().contains(".tmp.")));

        let uncreated_state = base.join("missing-state");
        let inside_uncreated = uncreated_state.join("nested").join("leak.csv");
        assert!(is_path_within_state_dir(&inside_uncreated, &uncreated_state));

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn export_stream_rejects_duplicate_concurrent_commit_without_removing_active_temp() {
        let _test = EXPORT_TEST_LOCK.lock().unwrap();
        let base = std::env::temp_dir().join(format!("gb-stream-dup-commit-{}", std::process::id()));
        let state = base.join("state");
        std::fs::create_dir_all(&state).unwrap();
        let target = base.join("dup.csv");
        let sid = open_export_stream_checked(&target.to_string_lossy(), "csv", &state).unwrap();
        write_export_stream_chunk(&sid, "\u{FEFF}a,b\r\n1,2\r\n").unwrap();

        let (started_tx, started_rx) = std::sync::mpsc::channel();
        let (continue_tx, continue_rx) = std::sync::mpsc::channel();
        let id1 = sid.clone();
        let first_commit = std::thread::spawn(move || {
            commit_export_stream_with_sync(&id1, |_| {
                started_tx.send(()).unwrap();
                continue_rx.recv_timeout(std::time::Duration::from_secs(5)).unwrap();
                Ok(())
            })
        });

        started_rx.recv_timeout(std::time::Duration::from_secs(5)).unwrap();
        let second_res = commit_export_stream_checked(&sid);
        assert!(second_res.is_err(), "duplicate concurrent commit must be rejected");
        continue_tx.send(()).unwrap();

        first_commit.join().unwrap().unwrap();
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "\u{FEFF}a,b\r\n1,2\r\n");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn export_stream_rejects_write_during_concurrent_commit_without_cancelling() {
        let _test = EXPORT_TEST_LOCK.lock().unwrap();
        let base = std::env::temp_dir().join(format!("gb-stream-write-during-commit-{}", std::process::id()));
        let state = base.join("state");
        std::fs::create_dir_all(&state).unwrap();
        let target = base.join("concurrent-write.csv");
        let sid = open_export_stream_checked(&target.to_string_lossy(), "csv", &state).unwrap();
        write_export_stream_chunk(&sid, "\u{FEFF}a,b\r\n1,2\r\n").unwrap();

        let (started_tx, started_rx) = std::sync::mpsc::channel();
        let (continue_tx, continue_rx) = std::sync::mpsc::channel();
        let id1 = sid.clone();
        let commit_handle = std::thread::spawn(move || {
            commit_export_stream_with_sync(&id1, |_| {
                started_tx.send(()).unwrap();
                continue_rx.recv_timeout(std::time::Duration::from_secs(5)).unwrap();
                Ok(())
            })
        });

        started_rx.recv_timeout(std::time::Duration::from_secs(5)).unwrap();
        let write_err = write_export_stream_chunk(&sid, "3,4\r\n").unwrap_err();
        assert!(write_err.contains("正在提交"), "unexpected write error: {write_err}");
        continue_tx.send(()).unwrap();

        commit_handle.join().unwrap().unwrap();
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "\u{FEFF}a,b\r\n1,2\r\n");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn proxy_reply_enrichment_injects_running_state_and_actual_url() {
        let dir = std::env::temp_dir();
        let mut reply = serde_json::json!({
            "ok": true,
            "proxy": {
                "mode": "manual",
                "manualUrl": "http://127.0.0.1:7890",
                "effectiveUrl": "http://127.0.0.1:7890",
                "source": "manual"
            }
        });
        enrich_proxy_reply_with(&mut reply, &dir, |http, https| {
            assert_eq!(http, "http://127.0.0.1:7890");
            assert_eq!(https, "http://127.0.0.1:7890");
            RunningProxyInspection {
                running_state: "mismatch".to_string(),
                actual_url: Some("http://127.0.0.1:10808".to_string()),
            }
        });
        assert_eq!(reply["proxy"]["runningState"], "mismatch");
        assert_eq!(reply["proxy"]["runningActualUrl"], "http://127.0.0.1:10808");

        let mut off_reply = serde_json::json!({
            "ok": true,
            "proxy": {
                "mode": "off",
                "manualUrl": "",
                "effectiveUrl": null,
                "source": "off",
                "runningState": "stale"
            }
        });
        enrich_proxy_reply_with(&mut off_reply, &dir, |_, _| {
            panic!("off mode must not invoke proxy inspector");
        });
        assert!(off_reply["proxy"].get("runningState").is_none());
    }

    #[test]
    fn save_binary_file_allows_png_and_pdf_and_blocks_state_dir_and_bad_ext() {
        let base = strip_verbatim_prefix(&std::env::temp_dir())
            .join(format!("gb-bin-save-test-{}", std::process::id()));
        let state_dir = base.join("state");
        let export_dir = base.join("exports");
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&state_dir).unwrap();
        std::fs::create_dir_all(&export_dir).unwrap();

        let png_path = export_dir.join("poster.png");
        let pdf_path = export_dir.join("report.pdf");
        let bad_state_path = state_dir.join("poster.png");
        let bad_ext_path = export_dir.join("payload.exe");

        assert!(save_binary_file_checked(&png_path.to_string_lossy(), &[137, 80, 78, 71], "png", &state_dir).is_ok());
        assert_eq!(std::fs::read(&png_path).unwrap(), vec![137, 80, 78, 71]);
        assert!(save_binary_file_checked(&pdf_path.to_string_lossy(), b"%PDF-1.4\n", "pdf", &state_dir).is_ok());
        assert!(save_binary_file_checked(&bad_state_path.to_string_lossy(), &[1, 2], "png", &state_dir).is_err());
        assert!(save_binary_file_checked(&bad_ext_path.to_string_lossy(), &[1, 2], "exe", &state_dir).is_err());
        assert!(save_binary_file_checked(&png_path.to_string_lossy(), &[], "png", &state_dir).is_err());

        let _ = std::fs::remove_dir_all(&base);
    }

}
