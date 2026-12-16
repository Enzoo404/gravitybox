use super::path_and_shell::{validate_export_save_path, validate_json_save_path};
use crate::config::atomic_replace_file;
use serde_json::Value;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

pub(super) fn save_json_file_checked(path: &str, content: Value, state_dir: &Path) -> Result<(), String> {
    use std::io::Write;
    let target = validate_json_save_path(path, state_dir)?;
    let parent = target
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| "保存路径缺少有效父目录".to_string())?;
    std::fs::create_dir_all(parent).map_err(|e| format!("无法创建目标目录: {}", e))?;

    let mut pretty = serde_json::to_string_pretty(&content).map_err(|e| format!("JSON 序列化失败: {}", e))?;
    pretty.push('\n');
    if pretty.len() > MAX_SINGLE_SAVE_BYTES {
        return Err(format!(
            "导出内容超出单次保存上限（{} MiB）",
            MAX_SINGLE_SAVE_BYTES / (1024 * 1024)
        ));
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
    let tmp = parent.join(format!(
        ".{}.tmp.{}.{}.{}",
        file_name,
        std::process::id(),
        stamp,
        seq
    ));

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

pub(super) fn save_csv_file_checked(path: &str, content: &str, state_dir: &Path) -> Result<(), String> {
    use std::io::Write;
    if content.len() > MAX_SINGLE_SAVE_BYTES {
        return Err(format!(
            "导出内容超出单次保存上限（{} MiB）",
            MAX_SINGLE_SAVE_BYTES / (1024 * 1024)
        ));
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
    let tmp = parent.join(format!(
        ".{}.tmp.{}.{}.{}",
        file_name,
        std::process::id(),
        stamp,
        seq
    ));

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

pub(super) fn save_binary_file_checked(
    path: &str,
    bytes: &[u8],
    format: &str,
    state_dir: &Path,
) -> Result<(), String> {
    use std::io::Write;
    let normalized_ext = format.trim().to_ascii_lowercase();
    if normalized_ext != "png" {
        return Err("仅允许导出 PNG 文件".to_string());
    }
    if bytes.is_empty() {
        return Err("导出内容为空".to_string());
    }
    if bytes.len() > MAX_SINGLE_SAVE_BYTES {
        return Err(format!(
            "导出内容超出单次保存上限（{} MiB）",
            MAX_SINGLE_SAVE_BYTES / (1024 * 1024)
        ));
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
    let tmp = parent.join(format!(
        ".{}.tmp.{}.{}.{}",
        file_name,
        std::process::id(),
        stamp,
        seq
    ));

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

pub(super) struct ExportStreamSession {
    io: Arc<Mutex<Option<std::fs::File>>>,
    temp_path: PathBuf,
    target_path: PathBuf,
    format: String,
    state_dir: PathBuf,
    pub(super) expires_at: std::time::Instant,
    cancelled: Arc<AtomicBool>,
    committing: bool,
    written_bytes: u64,
}

pub(super) const MAX_SINGLE_SAVE_BYTES: usize = 64 * 1024 * 1024;
pub(super) const MAX_EXPORT_CHUNK_BYTES: usize = 8 * 1024 * 1024;
pub(super) const MAX_EXPORT_STREAM_BYTES: u64 = 256 * 1024 * 1024;
pub(super) const MAX_TOTAL_EXPORT_BYTES: u64 = 512 * 1024 * 1024;
pub(super) const MAX_ACTIVE_EXPORT_STREAMS: usize = 8;
pub(super) const EXPORT_STREAM_IDLE_TTL_SECS: u64 = 1800;
pub(super) static EXPORT_STREAM_SEQ: AtomicU64 = AtomicU64::new(1);
pub(super) static EXPORT_STREAMS: OnceLock<Mutex<HashMap<String, ExportStreamSession>>> = OnceLock::new();

pub(super) fn export_stream_registry() -> &'static Mutex<HashMap<String, ExportStreamSession>> {
    EXPORT_STREAMS.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(super) fn remove_export_temp(path: &Path) {
    if !path.as_os_str().is_empty() {
        let _ = std::fs::remove_file(path);
    }
}

pub(super) struct DroppedExportCleanup {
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

pub(super) fn collect_cancel_export_session(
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

pub(super) fn export_stream_deadline() -> std::time::Instant {
    std::time::Instant::now() + std::time::Duration::from_secs(EXPORT_STREAM_IDLE_TTL_SECS)
}

pub(super) fn collect_stale_export_streams(
    map: &mut HashMap<String, ExportStreamSession>,
) -> Vec<DroppedExportCleanup> {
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

pub(super) fn open_export_stream_checked(
    path: &str,
    format: &str,
    state_dir: &Path,
) -> Result<String, String> {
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
    let tmp = parent.join(format!(
        ".{}.tmp.{}.{}.{}",
        file_name,
        std::process::id(),
        stamp,
        seq
    ));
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

    {
        let mut map = match export_stream_registry().lock() {
            Ok(guard) => guard,
            Err(_) => {
                drop(file);
                let _ = std::fs::remove_file(&tmp);
                return Err("导出会话锁异常".to_string());
            }
        };
        let mut file_opt = Some(file);
        let mut lock_failed = false;
        let mut cancelled = false;
        let mut missing = false;
        if let Some(slot) = map.get_mut(&session_id) {
            if slot.cancelled.load(Ordering::Acquire) {
                cancelled = true;
            } else if let Ok(mut io_guard) = slot.io.lock() {
                *io_guard = file_opt.take();
                slot.temp_path = tmp.clone();
                slot.expires_at = export_stream_deadline();
            } else {
                lock_failed = true;
            }
        } else {
            missing = true;
        }
        if cancelled || lock_failed || missing {
            map.remove(&session_id);
            drop(map);
            drop(file_opt);
            let _ = std::fs::remove_file(&tmp);
            return Err(if lock_failed {
                "导出文件句柄锁异常".to_string()
            } else {
                "导出会话已被取消".to_string()
            });
        }
    }
    Ok(session_id)
}

pub(super) fn write_export_stream_chunk(session_id: &str, chunk: &str) -> Result<(), String> {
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
            return Err(format!(
                "单次导出分片超出上限（{} MiB）",
                MAX_EXPORT_CHUNK_BYTES / (1024 * 1024)
            ));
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
        let file = guard.as_mut().ok_or_else(|| "导出文件句柄尚未就绪".to_string())?;
        file.write_all(chunk.as_bytes())
            .map_err(|err| format!("文件写入失败: {}", err))
    })();
    if let Err(err) = write_res {
        abort_export_stream_if_not_committing(session_id);
        return Err(err);
    }
    Ok(())
}

pub(super) fn commit_export_stream_checked(session_id: &str) -> Result<(), String> {
    commit_export_stream_with_sync(session_id, std::fs::File::sync_all)
}

pub(super) fn commit_export_stream_with_sync(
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
        let target = validate_export_save_path(&target_path.to_string_lossy(), &state_dir, &format)?;
        // Hold per-session io lock across replacement while keeping the global registry lock free.
        let _io_guard = io_arc.lock().map_err(|_| "导出文件句柄锁异常".to_string())?;
        if cancelled.load(Ordering::Acquire) {
            return Err("导出会话已被取消".to_string());
        }
        atomic_replace_file(&temp_path, &target).map_err(|err| format!("文件保存失败: {}", err))
    })();

    if let Ok(mut map) = export_stream_registry().lock() {
        map.remove(session_id);
    }
    if result.is_err() {
        remove_export_temp(&temp_path);
    }
    result
}

pub(super) fn abort_export_stream_checked(session_id: &str) {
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

pub(super) fn abort_export_stream_if_not_committing(session_id: &str) {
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
