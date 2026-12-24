use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

static CONFIG_WRITE_LOCK: Mutex<()> = Mutex::new(());
const CONFIG_LOCK_TIMEOUT: Duration = Duration::from_secs(5);
const CONFIG_LOCK_DEAD_GRACE: Duration = Duration::from_millis(500);
const CONFIG_LOCK_CORRUPT_STALE_AGE: Duration = Duration::from_secs(15);

/// Check whether `pid` is still alive; fails closed (`true`) when access is denied so a live
/// lock held by another process is never reclaimed.
fn is_process_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    if pid == std::process::id() {
        return true;
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::{
            CloseHandle, GetLastError, ERROR_INVALID_PARAMETER, INVALID_HANDLE_VALUE,
        };
        use windows_sys::Win32::System::Threading::{
            GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
        };
        const STILL_ACTIVE_CODE: u32 = 259;
        let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if handle.is_null() || handle == INVALID_HANDLE_VALUE {
            let err = unsafe { GetLastError() };
            if err == ERROR_INVALID_PARAMETER {
                return false;
            }
            // Conservatively treat ERROR_ACCESS_DENIED and any unknown OpenProcess error as alive
            // so we never reclaim a live process lock on transient permission/OS errors.
            return true;
        }
        let mut exit_code: u32 = 0;
        let ok = unsafe { GetExitCodeProcess(handle, &mut exit_code) };
        unsafe {
            CloseHandle(handle);
        }
        if ok == 0 {
            return true;
        }
        exit_code == STILL_ACTIVE_CODE
    }
    #[cfg(not(windows))]
    {
        extern "C" {
            fn kill(pid: i32, sig: i32) -> i32;
        }
        let rc = unsafe { kill(pid as i32, 0) };
        if rc == 0 {
            return true;
        }
        let errno = std::io::Error::last_os_error().raw_os_error().unwrap_or(0);
        // ESRCH (3 on macOS/Linux) means no such process; EPERM means alive.
        errno != 3
    }
}

/// Cross-process lock guard using `<stateDir>/config.json.lock` with `{ pid, nonce }` JSON
/// matching `src/process-lock.ts` (`withProcessLease`).
struct ConfigFileLockGuard {
    lock_path: PathBuf,
    nonce: String,
}

impl ConfigFileLockGuard {
    fn acquire(state_dir: &Path) -> Result<Self, String> {
        use std::io::Write;

        let lock_path = state_dir.join("config.json.lock");
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let nonce = format!("{}-{}", std::process::id(), stamp);
        let payload = format!(r#"{{"pid":{},"nonce":"{}"}}"#, std::process::id(), nonce);
        let deadline = Instant::now() + CONFIG_LOCK_TIMEOUT;

        loop {
            match fs::OpenOptions::new()
                .create_new(true)
                .write(true)
                .open(&lock_path)
            {
                Ok(mut f) => {
                    if let Err(err) = f.write_all(payload.as_bytes()).and_then(|_| f.sync_all()) {
                        drop(f);
                        let _ = fs::remove_file(&lock_path);
                        return Err(crate::i18n::tr_err(
                            "无法写入配置锁文件",
                            "Unable to write config lock file",
                            err,
                        ));
                    }
                    return Ok(Self { lock_path, nonce });
                }
                Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
                    if let Ok(meta) = fs::symlink_metadata(&lock_path) {
                        if meta.file_type().is_symlink() || !meta.file_type().is_file() {
                            return Err(crate::i18n::tr_s(
                                "配置锁文件路径异常，已拒绝写入",
                                "Unsafe config lock path; write rejected",
                            ));
                        }
                        let age = meta
                            .modified()
                            .ok()
                            .and_then(|m| SystemTime::now().duration_since(m).ok())
                            .unwrap_or_default();
                        let raw_lock = fs::read_to_string(&lock_path).unwrap_or_default();
                        let owner_pid = serde_json::from_str::<Value>(&raw_lock)
                            .ok()
                            .and_then(|v| v.get("pid").and_then(|p| p.as_u64()))
                            .and_then(|p| u32::try_from(p).ok())
                            .filter(|&p| p > 0);
                        let owner_nonce = serde_json::from_str::<Value>(&raw_lock)
                            .ok()
                            .and_then(|v| v.get("nonce").and_then(|n| n.as_str()).map(|s| s.to_string()));
                        // R2-P1-03: Never reclaim a lock whose PID is still alive.
                        // Reclaim only provably dead owners (after grace) or corrupt/empty locks (>15s).
                        let can_reclaim = match owner_pid {
                            Some(pid) => !is_process_alive(pid) && age >= CONFIG_LOCK_DEAD_GRACE,
                            None => age >= CONFIG_LOCK_CORRUPT_STALE_AGE,
                        };
                        if can_reclaim {
                            // P1-05: Coordinate stale lock reclaim through the shared atomic `.reclaim` lock
                            // (matching Node & macOS Swift) so concurrent reclaimers cannot unlink a new owner's lock.
                            let reclaim_path = PathBuf::from(format!("{}.reclaim", lock_path.display()));
                            match fs::OpenOptions::new()
                                .write(true)
                                .create_new(true)
                                .open(&reclaim_path)
                            {
                                Ok(mut rf) => {
                                    let rpayload = format!(
                                        "{{\"pid\":{},\"nonce\":\"{}\"}}\n",
                                        std::process::id(),
                                        nonce
                                    );
                                    let _ = rf.write_all(rpayload.as_bytes());
                                    let _ = rf.sync_all();
                                    drop(rf);
                                    let _reclaim_guard = ConfigFileLockGuard {
                                        lock_path: reclaim_path.clone(),
                                        nonce: nonce.clone(),
                                    };
                                    let latest_raw = fs::read_to_string(&lock_path).unwrap_or_default();
                                    let same_content = match &owner_nonce {
                                        Some(n) => serde_json::from_str::<Value>(&latest_raw)
                                            .ok()
                                            .and_then(|v| {
                                                v.get("nonce").and_then(|x| x.as_str()).map(|s| s == n)
                                            })
                                            .unwrap_or(false),
                                        None => latest_raw == raw_lock,
                                    };
                                    if same_content
                                        && fs::remove_file(&lock_path).is_ok()
                                        && Instant::now() < deadline
                                    {
                                        continue;
                                    }
                                }
                                Err(rerr) if rerr.kind() == std::io::ErrorKind::AlreadyExists => {
                                    if let Ok(rmeta) = fs::symlink_metadata(&reclaim_path) {
                                        if rmeta.file_type().is_file() && !rmeta.file_type().is_symlink() {
                                            let rage = rmeta
                                                .modified()
                                                .ok()
                                                .and_then(|m| SystemTime::now().duration_since(m).ok())
                                                .unwrap_or_default();
                                            let rraw = fs::read_to_string(&reclaim_path).unwrap_or_default();
                                            let rpid = serde_json::from_str::<Value>(&rraw)
                                                .ok()
                                                .and_then(|v| v.get("pid").and_then(|p| p.as_u64()))
                                                .and_then(|p| u32::try_from(p).ok())
                                                .filter(|&p| p > 0);
                                            let rnonce =
                                                serde_json::from_str::<Value>(&rraw).ok().and_then(|v| {
                                                    v.get("nonce")
                                                        .and_then(|n| n.as_str())
                                                        .map(|s| s.to_string())
                                                });
                                            let rdead = match rpid {
                                                Some(pid) => {
                                                    !is_process_alive(pid) && rage >= CONFIG_LOCK_DEAD_GRACE
                                                }
                                                None => rage >= CONFIG_LOCK_CORRUPT_STALE_AGE,
                                            };
                                            if rdead {
                                                let rlatest =
                                                    fs::read_to_string(&reclaim_path).unwrap_or_default();
                                                let rsame = match &rnonce {
                                                    Some(n) => serde_json::from_str::<Value>(&rlatest)
                                                        .ok()
                                                        .and_then(|v| {
                                                            v.get("nonce")
                                                                .and_then(|x| x.as_str())
                                                                .map(|s| s == n)
                                                        })
                                                        .unwrap_or(false),
                                                    None => rlatest == rraw,
                                                };
                                                if rsame {
                                                    let _ = fs::remove_file(&reclaim_path);
                                                }
                                            }
                                        }
                                    }
                                }
                                Err(_) => {}
                            }
                        }
                    }
                    if Instant::now() >= deadline {
                        return Err(crate::i18n::tr_s(
                            "等待配置文件锁超时，请稍后重试",
                            "Timed out waiting for config lock; please retry",
                        ));
                    }
                    std::thread::sleep(Duration::from_millis(20));
                }
                Err(err) => {
                    return Err(crate::i18n::tr_err(
                        "无法获取配置文件锁",
                        "Unable to acquire config lock",
                        err,
                    ));
                }
            }
        }
    }
}

impl Drop for ConfigFileLockGuard {
    fn drop(&mut self) {
        if let Ok(raw) = fs::read_to_string(&self.lock_path) {
            if let Ok(v) = serde_json::from_str::<Value>(&raw) {
                if v.get("nonce").and_then(|n| n.as_str()) == Some(self.nonce.as_str()) {
                    let _ = fs::remove_file(&self.lock_path);
                }
            }
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiConfig {
    #[serde(default = "default_schema")]
    pub schema: u32,
    #[serde(default)]
    pub last_page: u32,
    #[serde(default)]
    pub last_page_key: Option<String>,
    #[serde(default)]
    pub navigation_version: Option<u32>,
    #[serde(default)]
    pub quota_refresh_minutes: u32,
    #[serde(default = "default_true")]
    pub hud_enabled: bool,
    #[serde(default)]
    pub translation_enabled: Option<bool>,
    #[serde(default)]
    pub auto_pricing_sync_enabled: bool,
    #[serde(default)]
    pub auto_dictionary_sync_enabled: bool,
    #[serde(default)]
    pub launch_antigravity_on_start: bool,
    #[serde(default)]
    pub sync_antigravity_lifecycle: bool,
    #[serde(default)]
    pub auto_update_enabled: bool,
    #[serde(default)]
    pub accounts_collapsed: bool,
    #[serde(default)]
    pub menu_selected_tab: u32,
    #[serde(default)]
    pub menu_usage_period: u32,
    #[serde(default = "default_env_all")]
    pub menu_usage_environment_id: String,
    #[serde(default = "default_trend_metric")]
    pub menu_trend_metric: String,
    #[serde(default = "default_channel")]
    pub application_channel: String,
    #[serde(default)]
    pub app_language: Option<String>,
    #[serde(default = "default_theme_mode")]
    pub theme_mode: String,
    #[serde(default = "default_proxy_mode")]
    pub antigravity_proxy_mode: String,
    #[serde(default)]
    pub antigravity_proxy_manual_url: String,
    #[serde(default)]
    pub privacy_mask_accounts: bool,
}

impl std::fmt::Debug for UiConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("UiConfig")
            .field("schema", &self.schema)
            .field("last_page", &self.last_page)
            .field("last_page_key", &self.last_page_key)
            .field("navigation_version", &self.navigation_version)
            .field("quota_refresh_minutes", &self.quota_refresh_minutes)
            .field("hud_enabled", &self.hud_enabled)
            .field("translation_enabled", &self.translation_enabled)
            .field("auto_pricing_sync_enabled", &self.auto_pricing_sync_enabled)
            .field("auto_dictionary_sync_enabled", &self.auto_dictionary_sync_enabled)
            .field("launch_antigravity_on_start", &self.launch_antigravity_on_start)
            .field("sync_antigravity_lifecycle", &self.sync_antigravity_lifecycle)
            .field("auto_update_enabled", &self.auto_update_enabled)
            .field("app_language", &self.app_language)
            .field("theme_mode", &self.theme_mode)
            .field("antigravity_proxy_mode", &self.antigravity_proxy_mode)
            .field(
                "antigravity_proxy_manual_url",
                &if self.antigravity_proxy_manual_url.is_empty() {
                    ""
                } else {
                    "[REDACTED]"
                },
            )
            .field("privacy_mask_accounts", &self.privacy_mask_accounts)
            .finish()
    }
}

fn default_schema() -> u32 {
    2
}
fn default_true() -> bool {
    true
}
fn default_env_all() -> String {
    "all".to_string()
}
fn default_trend_metric() -> String {
    "tokens".to_string()
}
fn default_channel() -> String {
    "stable".to_string()
}
fn default_theme_mode() -> String {
    "system".to_string()
}
fn default_proxy_mode() -> String {
    "off".to_string()
}

impl Default for UiConfig {
    fn default() -> Self {
        Self {
            schema: 2,
            last_page: 0,
            last_page_key: Some("overview".to_string()),
            navigation_version: Some(CURRENT_NAVIGATION_VERSION),
            quota_refresh_minutes: 0,
            hud_enabled: true,
            translation_enabled: None,
            auto_pricing_sync_enabled: false,
            auto_dictionary_sync_enabled: false,
            launch_antigravity_on_start: false,
            sync_antigravity_lifecycle: false,
            auto_update_enabled: false,
            accounts_collapsed: false,
            menu_selected_tab: 0,
            menu_usage_period: 0,
            menu_usage_environment_id: "all".to_string(),
            menu_trend_metric: "tokens".to_string(),
            application_channel: "stable".to_string(),
            app_language: None,
            theme_mode: "system".to_string(),
            antigravity_proxy_mode: "off".to_string(),
            antigravity_proxy_manual_url: String::new(),
            privacy_mask_accounts: false,
        }
    }
}

const MAX_CONFIG_BYTES: u64 = 1_048_576;
const CURRENT_NAVIGATION_VERSION: u32 = 6;
const VALID_PAGE_KEYS: [&str; 6] = ["overview", "accounts", "usage", "insights", "settings", "about"];

fn page_key_to_index(key: &str) -> Option<u32> {
    VALID_PAGE_KEYS.iter().position(|k| *k == key).map(|i| i as u32)
}

fn index_to_page_key(idx: u32) -> &'static str {
    VALID_PAGE_KEYS.get(idx as usize).copied().unwrap_or("overview")
}

fn migrate_navigation(cfg: &mut UiConfig) {
    let valid_key = cfg
        .last_page_key
        .as_deref()
        .map(str::trim)
        .and_then(|k| page_key_to_index(k).map(|idx| (idx, k.to_string())));

    if cfg.navigation_version == Some(CURRENT_NAVIGATION_VERSION) {
        if let Some((idx, key)) = valid_key {
            cfg.last_page = idx;
            cfg.last_page_key = Some(key);
        } else {
            let clamped = if (cfg.last_page as usize) < VALID_PAGE_KEYS.len() {
                cfg.last_page
            } else {
                0
            };
            cfg.last_page = clamped;
            cfg.last_page_key = Some(index_to_page_key(clamped).to_string());
        }
        return;
    }

    if let Some((idx, key)) = valid_key {
        cfg.last_page = idx;
        cfg.last_page_key = Some(key);
        cfg.navigation_version = Some(CURRENT_NAVIGATION_VERSION);
        return;
    }

    // 1.4.0 preview builds could already store lastPage = 5 (About), which never existed in 1.3.2 (0..4)
    let migrated_idx = match cfg.last_page {
        0 => 0,
        1 => 1,
        2 => 2,
        3 => 4, // 1.3.2 Settings -> 1.4.0 Settings
        4 => 5, // 1.3.2 About -> 1.4.0 About
        5 => 5, // 1.4.0 preview About -> About
        _ => 0,
    };
    cfg.last_page = migrated_idx;
    cfg.last_page_key = Some(index_to_page_key(migrated_idx).to_string());
    cfg.navigation_version = Some(CURRENT_NAVIGATION_VERSION);
}

fn normalize_ui_config(mut cfg: UiConfig) -> UiConfig {
    cfg.schema = 2;
    migrate_navigation(&mut cfg);
    cfg.application_channel = "stable".to_string();
    if !matches!(cfg.quota_refresh_minutes, 0 | 5 | 10 | 15 | 30 | 60) {
        cfg.quota_refresh_minutes = 0;
    }
    cfg.menu_selected_tab = cfg.menu_selected_tab.min(2);
    cfg.menu_usage_period = cfg.menu_usage_period.min(3);
    if cfg.menu_usage_environment_id.trim().is_empty() {
        cfg.menu_usage_environment_id = "all".to_string();
    }
    if cfg.menu_trend_metric != "requests" {
        cfg.menu_trend_metric = "tokens".to_string();
    }
    if !matches!(cfg.theme_mode.as_str(), "system" | "light" | "dark") {
        cfg.theme_mode = "system".to_string();
    }
    if !matches!(cfg.antigravity_proxy_mode.as_str(), "off" | "system" | "manual") {
        cfg.antigravity_proxy_mode = "off".to_string();
    }
    cfg.antigravity_proxy_manual_url = cfg.antigravity_proxy_manual_url.trim().to_string();
    cfg
}

pub fn load_config(state_dir: &Path) -> UiConfig {
    let config_path = state_dir.join("config.json");
    let meta = match fs::symlink_metadata(&config_path) {
        Ok(m) => m,
        Err(_) => return UiConfig::default(),
    };
    if meta.file_type().is_symlink() || !meta.file_type().is_file() || meta.len() > MAX_CONFIG_BYTES {
        return UiConfig::default();
    }
    let raw = match fs::read_to_string(&config_path) {
        Ok(s) => s,
        Err(_) => return UiConfig::default(),
    };
    let cfg: UiConfig = serde_json::from_str(&raw).unwrap_or_default();
    normalize_ui_config(cfg)
}

pub(crate) fn atomic_replace_file(tmp: &Path, dest: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::{
            MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
        };
        let src_w: Vec<u16> = tmp.as_os_str().encode_wide().chain(Some(0)).collect();
        let dst_w: Vec<u16> = dest.as_os_str().encode_wide().chain(Some(0)).collect();
        let mut last_err = std::io::Error::other("MoveFileExW failed");
        for attempt in 0..8u64 {
            let ok = unsafe {
                MoveFileExW(
                    src_w.as_ptr(),
                    dst_w.as_ptr(),
                    MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
                )
            };
            if ok != 0 {
                return Ok(());
            }
            last_err = std::io::Error::last_os_error();
            let raw = last_err.raw_os_error().unwrap_or(0);
            if matches!(raw, 5 | 32 | 33) {
                std::thread::sleep(Duration::from_millis((20 * (1u64 << attempt.min(3))).min(200)));
                continue;
            }
            return Err(last_err);
        }
        Err(last_err)
    }
    #[cfg(not(windows))]
    {
        fs::rename(tmp, dest)
    }
}

fn read_disk_config_map(config_path: &Path) -> Result<Map<String, Value>, String> {
    if let Ok(meta) = fs::symlink_metadata(config_path) {
        if meta.file_type().is_symlink() || !meta.file_type().is_file() {
            return Err(crate::i18n::tr_s(
                "配置文件路径异常（符号链接或目录），已拒绝写入",
                "Invalid config file path (symlink or directory); write rejected",
            ));
        }
        if meta.len() <= MAX_CONFIG_BYTES {
            if let Some(obj) = fs::read_to_string(config_path)
                .ok()
                .and_then(|s| serde_json::from_str::<Value>(&s).ok())
                .and_then(|v| v.as_object().cloned())
            {
                return Ok(obj);
            }
        }
    }
    Ok(Map::new())
}

fn write_config_locked(
    state_dir: &Path,
    config_path: &Path,
    mut merged: Map<String, Value>,
    clean: UiConfig,
) -> Result<UiConfig, String> {
    use std::io::Write;

    let known = serde_json::to_value(&clean)
        .map_err(|e| crate::i18n::tr_err("配置序列化失败", "Failed to serialize config", e))?;
    if let Some(obj) = known.as_object() {
        for (k, v) in obj {
            if v.is_null() {
                merged.remove(k);
            } else {
                merged.insert(k.clone(), v.clone());
            }
        }
    }

    let payload = serde_json::to_string_pretty(&Value::Object(merged))
        .map_err(|e| crate::i18n::tr_err("配置格式化失败", "Failed to format config", e))?;

    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp_path = state_dir.join(format!("config-{}-{}.tmp", std::process::id(), stamp));
    let write_res = (|| -> std::io::Result<()> {
        let mut f = fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&tmp_path)?;
        f.write_all(payload.as_bytes())?;
        f.sync_all()?;
        Ok(())
    })();
    if let Err(e) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(crate::i18n::tr_err(
            "无法写入临时配置",
            "Unable to write temporary config",
            e,
        ));
    }

    if let Err(err) = atomic_replace_file(&tmp_path, config_path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(crate::i18n::tr_err("配置保存失败", "Failed to save config", err));
    }
    Ok(clean)
}

/// Atomically merge a partial (`Partial<UiConfig>`) or full `UiConfig` JSON object into
/// `<stateDir>/config.json` under `CONFIG_WRITE_LOCK`, preserving both untouched known UI fields
/// and arbitrary external fields, and return the merged canonical `UiConfig`.
pub fn save_config_patch(state_dir: &Path, patch: Value) -> Result<UiConfig, String> {
    let patch_obj = patch
        .as_object()
        .ok_or_else(|| crate::i18n::tr_s("配置补丁必须为 JSON 对象", "Config patch must be a JSON object"))?;

    let _guard = CONFIG_WRITE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    fs::create_dir_all(state_dir)
        .map_err(|e| crate::i18n::tr_err("无法创建数据目录", "Unable to create data directory", e))?;
    let _file_lock = ConfigFileLockGuard::acquire(state_dir)?;
    let config_path = state_dir.join("config.json");
    let disk_map = read_disk_config_map(&config_path)?;

    let current_cfg = normalize_ui_config(
        serde_json::from_value::<UiConfig>(Value::Object(disk_map.clone())).unwrap_or_default(),
    );
    let mut known_map = serde_json::to_value(&current_cfg)
        .map_err(|e| crate::i18n::tr_err("配置序列化失败", "Failed to serialize config", e))?
        .as_object()
        .cloned()
        .unwrap_or_default();

    for (k, v) in patch_obj {
        if known_map.contains_key(k) {
            known_map.insert(k.clone(), v.clone());
        }
    }
    if patch_obj.contains_key("lastPage") && !patch_obj.contains_key("lastPageKey") {
        if let Some(idx) = patch_obj.get("lastPage").and_then(|v| v.as_u64()) {
            let clamped = if (idx as usize) < VALID_PAGE_KEYS.len() {
                idx as u32
            } else {
                0
            };
            known_map.insert(
                "lastPageKey".to_string(),
                Value::String(index_to_page_key(clamped).to_string()),
            );
        }
    } else if patch_obj.contains_key("lastPageKey") && !patch_obj.contains_key("lastPage") {
        if let Some(key) = patch_obj.get("lastPageKey").and_then(|v| v.as_str()) {
            if let Some(idx) = page_key_to_index(key.trim()) {
                known_map.insert("lastPage".to_string(), Value::from(idx));
            }
        }
    }

    let merged_cfg: UiConfig = serde_json::from_value(Value::Object(known_map))
        .map_err(|e| crate::i18n::tr_err("配置字段格式无效", "Invalid config field format", e))?;
    let clean = normalize_ui_config(merged_cfg);
    write_config_locked(state_dir, &config_path, disk_map, clean)
}

/// Atomically save `UiConfig` while preserving any external fields in `config.json`
/// (matching macOS `ConfigurationStore.save()`).
#[allow(dead_code)]
pub fn save_config(state_dir: &Path, cfg: &UiConfig) -> Result<(), String> {
    let _guard = CONFIG_WRITE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    fs::create_dir_all(state_dir)
        .map_err(|e| crate::i18n::tr_err("无法创建数据目录", "Unable to create data directory", e))?;
    let _file_lock = ConfigFileLockGuard::acquire(state_dir)?;
    let config_path = state_dir.join("config.json");
    let disk_map = read_disk_config_map(&config_path)?;
    let clean = normalize_ui_config(cfg.clone());
    let _ = write_config_locked(state_dir, &config_path, disk_map, clean)?;
    Ok(())
}

#[cfg(test)]
mod tests;
