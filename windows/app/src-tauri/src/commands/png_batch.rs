use super::export_streams::{EXPORT_STREAM_SEQ, MAX_EXPORT_STREAM_BYTES, MAX_SINGLE_SAVE_BYTES};
use super::path_and_shell::{
    is_path_within_state_dir, is_safe_local_windows_path, validate_dir_path,
};
use crate::backend::BackendManager;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::State;

const MAX_PNG_BATCH_FILES: usize = 24;
const MAX_ACTIVE_PNG_BATCHES: usize = 8;
const PNG_BATCH_IDLE_TTL_SECS: u64 = 1800;

struct PngBatchSession {
    parent_dir: PathBuf,
    folder_base_name: String,
    staging_dir: PathBuf,
    state_dir: PathBuf,
    seen_names: HashSet<String>,
    file_count: usize,
    total_bytes: u64,
    expires_at: Instant,
}

static PNG_BATCHES: OnceLock<Mutex<HashMap<String, PngBatchSession>>> = OnceLock::new();

fn png_batch_registry() -> &'static Mutex<HashMap<String, PngBatchSession>> {
    PNG_BATCHES.get_or_init(|| Mutex::new(HashMap::new()))
}

fn png_batch_deadline() -> Instant {
    Instant::now() + Duration::from_secs(PNG_BATCH_IDLE_TTL_SECS)
}

fn is_windows_reserved_device_name(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or(name).trim_end_matches(' ');
    let upper = stem.to_ascii_uppercase();
    matches!(
        upper.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "CONIN$"
            | "CONOUT$"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

pub(super) fn is_safe_single_segment_name(raw: &str, required_ext: Option<&str>) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 128
        || trimmed.starts_with('.')
        || trimmed.ends_with('.')
        || is_windows_reserved_device_name(trimmed)
    {
        return false;
    }
    if trimmed.bytes().any(|b| {
        b < 0x20
            || b == 0x7f
            || matches!(
                b,
                b'/' | b'\\' | b':' | b'*' | b'?' | b'"' | b'<' | b'>' | b'|'
            )
    }) {
        return false;
    }
    if let Some(ext) = required_ext {
        let suffix = format!(".{}", ext.to_ascii_lowercase());
        let lower = trimmed.to_ascii_lowercase();
        return lower.ends_with(&suffix) && trimmed.len() > suffix.len();
    }
    true
}

fn remove_dir_all_with_retry(path: &Path) {
    if path.as_os_str().is_empty() {
        return;
    }
    for attempt in 0..6u64 {
        match std::fs::remove_dir_all(path) {
            Ok(()) => return,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return,
            Err(err) => {
                let raw = err.raw_os_error().unwrap_or(0);
                if matches!(raw, 5 | 32 | 33) && attempt < 5 {
                    std::thread::sleep(Duration::from_millis((20 * (1u64 << attempt.min(3))).min(160)));
                    continue;
                }
                return;
            }
        }
    }
}

fn rename_dir_no_overwrite_with_retry(src: &Path, dst: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        #[link(name = "kernel32")]
        extern "system" {
            fn MoveFileExW(lp_existing: *const u16, lp_new: *const u16, dw_flags: u32) -> i32;
        }
        let src_w: Vec<u16> = src.as_os_str().encode_wide().chain(Some(0)).collect();
        let dst_w: Vec<u16> = dst.as_os_str().encode_wide().chain(Some(0)).collect();
        let mut last_err = std::io::Error::new(std::io::ErrorKind::Other, "MoveFileExW failed");
        for attempt in 0..8u64 {
            // dwFlags = 0: strict non-overwriting atomic rename on the same NTFS volume
            let ok = unsafe { MoveFileExW(src_w.as_ptr(), dst_w.as_ptr(), 0) };
            if ok != 0 {
                return Ok(());
            }
            last_err = std::io::Error::last_os_error();
            let raw = last_err.raw_os_error().unwrap_or(0);
            if raw == 183 {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::AlreadyExists,
                    last_err,
                ));
            }
            if matches!(raw, 5 | 32 | 33) {
                if std::fs::symlink_metadata(dst).is_ok() {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::AlreadyExists,
                        last_err,
                    ));
                }
                std::thread::sleep(Duration::from_millis((20 * (1u64 << attempt.min(3))).min(200)));
                continue;
            }
            return Err(last_err);
        }
        Err(last_err)
    }
    #[cfg(not(windows))]
    {
        if std::fs::symlink_metadata(dst).is_ok() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::AlreadyExists,
                "target exists",
            ));
        }
        std::fs::rename(src, dst)
    }
}

fn validate_batch_parent_dir(parent_dir: &str, state_dir: &Path) -> Result<PathBuf, String> {
    let parent = validate_dir_path(parent_dir)?;
    if is_path_within_state_dir(&parent, state_dir) {
        return Err("不允许将导出文件写入 GravityBox 数据目录内部".to_string());
    }
    if let Ok(canon) = std::fs::canonicalize(&parent) {
        let canon_str = canon.to_string_lossy();
        if is_safe_local_windows_path(&canon_str).is_none() {
            return Err("目标目录指向非本地路径，已拒绝导出".to_string());
        }
        if is_path_within_state_dir(&canon, state_dir) {
            return Err("不允许将导出文件写入 GravityBox 数据目录内部".to_string());
        }
    }
    Ok(parent)
}

fn collect_stale_png_batches(map: &mut HashMap<String, PngBatchSession>) -> Vec<PathBuf> {
    let now = Instant::now();
    let stale_ids: Vec<String> = map
        .iter()
        .filter(|(_, s)| s.expires_at <= now)
        .map(|(k, _)| k.clone())
        .collect();
    stale_ids
        .into_iter()
        .filter_map(|id| map.remove(&id).map(|s| s.staging_dir))
        .collect()
}

pub fn cleanup_all_png_batches() {
    let dirs: Vec<PathBuf> = {
        let Ok(mut map) = png_batch_registry().lock() else {
            return;
        };
        map.drain().map(|(_, s)| s.staging_dir).collect()
    };
    for dir in dirs {
        remove_dir_all_with_retry(&dir);
    }
}

pub(super) fn open_png_batch_checked(
    parent_dir: &str,
    folder_base_name: &str,
    state_dir: &Path,
) -> Result<String, String> {
    let clean_base = folder_base_name.trim();
    if !is_safe_single_segment_name(clean_base, None) {
        return Err("批量导出子目录名无效".to_string());
    }
    let parent = validate_batch_parent_dir(parent_dir, state_dir)?;

    let stale_dirs = {
        let mut map = png_batch_registry()
            .lock()
            .map_err(|_| "批量导出状态锁定失败".to_string())?;
        let stale = collect_stale_png_batches(&mut map);
        if map.len() >= MAX_ACTIVE_PNG_BATCHES {
            return Err("当前同时进行的批量导出任务过多，请稍后再试".to_string());
        }
        stale
    };
    for dir in stale_dirs {
        remove_dir_all_with_retry(&dir);
    }

    // Keep staging directory name compact to minimize MAX_PATH pressure on Windows
    let mut staging_dir: Option<PathBuf> = None;
    let mut chosen_seq = 0u64;
    for _ in 0..32 {
        let seq = EXPORT_STREAM_SEQ.fetch_add(1, Ordering::Relaxed);
        let candidate = parent.join(format!(".gb-exp-{}", seq));
        if is_path_within_state_dir(&candidate, state_dir) {
            return Err("不允许将导出文件写入 GravityBox 数据目录内部".to_string());
        }
        match std::fs::create_dir(&candidate) {
            Ok(()) => {
                staging_dir = Some(candidate);
                chosen_seq = seq;
                break;
            }
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(format!("无法创建临时导出目录: {}", err)),
        }
    }
    let staging_dir = staging_dir.ok_or_else(|| "无法创建唯一临时导出目录".to_string())?;
    let session_id = format!("png-batch-{}-{}", std::process::id(), chosen_seq);

    let insert_res = {
        let mut map = png_batch_registry()
            .lock()
            .map_err(|_| "批量导出状态锁定失败".to_string())?;
        if map.len() >= MAX_ACTIVE_PNG_BATCHES {
            Err("当前同时进行的批量导出任务过多，请稍后再试".to_string())
        } else {
            map.insert(
                session_id.clone(),
                PngBatchSession {
                    parent_dir: parent,
                    folder_base_name: clean_base.to_string(),
                    staging_dir: staging_dir.clone(),
                    state_dir: state_dir.to_path_buf(),
                    seen_names: HashSet::new(),
                    file_count: 0,
                    total_bytes: 0,
                    expires_at: png_batch_deadline(),
                },
            );
            Ok(())
        }
    };
    if let Err(err) = insert_res {
        remove_dir_all_with_retry(&staging_dir);
        return Err(err);
    }
    Ok(session_id)
}

pub(super) fn write_png_batch_file_checked(
    session_id: &str,
    file_name: &str,
    bytes: &[u8],
) -> Result<(), String> {
    use std::io::Write;
    let clean_name = file_name.trim();
    if !is_safe_single_segment_name(clean_name, Some("png")) {
        return Err(format!("批量导出文件名无效: {}", clean_name));
    }
    if bytes.is_empty() {
        return Err(format!("导出文件内容为空: {}", clean_name));
    }
    if bytes.len() > MAX_SINGLE_SAVE_BYTES {
        return Err(format!(
            "单张海报超出保存上限（{} MiB）",
            MAX_SINGLE_SAVE_BYTES / (1024 * 1024)
        ));
    }

    let file_path = {
        let mut map = png_batch_registry()
            .lock()
            .map_err(|_| "批量导出状态锁定失败".to_string())?;
        let session = map
            .get_mut(session_id)
            .ok_or_else(|| "批量导出会话不存在或已过期".to_string())?;
        if session.file_count >= MAX_PNG_BATCH_FILES {
            return Err(format!("批量导出文件数超出上限（最多 {} 张）", MAX_PNG_BATCH_FILES));
        }
        let next_total = session.total_bytes.saturating_add(bytes.len() as u64);
        if next_total > MAX_EXPORT_STREAM_BYTES {
            return Err(format!(
                "批量导出总大小超出上限（{} MiB）",
                MAX_EXPORT_STREAM_BYTES / (1024 * 1024)
            ));
        }
        let fold_key = clean_name.to_lowercase();
        if !session.seen_names.insert(fold_key) {
            return Err(format!("批量导出包含重复文件名: {}", clean_name));
        }
        session.file_count += 1;
        session.total_bytes = next_total;
        session.expires_at = png_batch_deadline();
        session.staging_dir.join(clean_name)
    };

    let write_res = (|| -> std::io::Result<()> {
        let mut f = std::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&file_path)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        Ok(())
    })();
    if let Err(err) = write_res {
        let _ = std::fs::remove_file(&file_path);
        return Err(format!("海报写入失败: {}", err));
    }
    Ok(())
}

pub(super) fn commit_png_batch_checked(session_id: &str) -> Result<String, String> {
    let session = {
        let mut map = png_batch_registry()
            .lock()
            .map_err(|_| "批量导出状态锁定失败".to_string())?;
        map.remove(session_id)
            .ok_or_else(|| "批量导出会话不存在或已过期".to_string())?
    };

    if session.file_count == 0 {
        remove_dir_all_with_retry(&session.staging_dir);
        return Err("批量导出内容为空".to_string());
    }
    if is_path_within_state_dir(&session.parent_dir, &session.state_dir) {
        remove_dir_all_with_retry(&session.staging_dir);
        return Err("不允许将导出文件写入 GravityBox 数据目录内部".to_string());
    }

    for suffix in 1..=999 {
        let folder_name = if suffix == 1 {
            session.folder_base_name.clone()
        } else {
            format!("{}-{}", session.folder_base_name, suffix)
        };
        let candidate = session.parent_dir.join(&folder_name);
        if is_path_within_state_dir(&candidate, &session.state_dir) {
            remove_dir_all_with_retry(&session.staging_dir);
            return Err("不允许将导出文件写入 GravityBox 数据目录内部".to_string());
        }
        if std::fs::symlink_metadata(&candidate).is_ok() {
            continue;
        }
        match rename_dir_no_overwrite_with_retry(&session.staging_dir, &candidate) {
            Ok(()) => return Ok(folder_name),
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(err) => {
                remove_dir_all_with_retry(&session.staging_dir);
                return Err(format!("无法提交批量导出目录: {}", err));
            }
        }
    }

    remove_dir_all_with_retry(&session.staging_dir);
    Err("无法创建不冲突的批量导出目录".to_string())
}

pub(super) fn abort_png_batch_checked(session_id: &str) {
    let staging = {
        let Ok(mut map) = png_batch_registry().lock() else {
            return;
        };
        map.remove(session_id).map(|s| s.staging_dir)
    };
    if let Some(dir) = staging {
        remove_dir_all_with_retry(&dir);
    }
}

#[tauri::command]
pub async fn png_batch_open(
    backend: State<'_, Arc<BackendManager>>,
    parent_dir: String,
    folder_base_name: String,
) -> Result<String, String> {
    let state_dir = backend.state_dir.clone();
    tokio::task::spawn_blocking(move || open_png_batch_checked(&parent_dir, &folder_base_name, &state_dir))
        .await
        .map_err(|e| format!("初始化批量导出失败: {}", e))?
}

#[tauri::command]
pub async fn png_batch_write(
    session_id: String,
    file_name: String,
    bytes: Vec<u8>,
) -> Result<(), String> {
    tokio::task::spawn_blocking(move || write_png_batch_file_checked(&session_id, &file_name, &bytes))
        .await
        .map_err(|e| format!("写入批量导出文件失败: {}", e))?
}

#[tauri::command]
pub async fn png_batch_commit(session_id: String) -> Result<String, String> {
    tokio::task::spawn_blocking(move || commit_png_batch_checked(&session_id))
        .await
        .map_err(|e| format!("提交批量导出目录失败: {}", e))?
}

#[tauri::command]
pub async fn png_batch_abort(session_id: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || abort_png_batch_checked(&session_id))
        .await
        .map_err(|e| format!("取消批量导出失败: {}", e))?;
    Ok(())
}
