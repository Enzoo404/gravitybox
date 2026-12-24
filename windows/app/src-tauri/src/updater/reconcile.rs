use super::{
    cleanup_obsolete_cached_installers, is_reparse_point, parse_strict_semver, PostUpdateNotice,
    SilentUpdateResultFile, UpdatePendingReceipt, PENDING_RECEIPT_TTL_SECS,
};
use std::fs;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

fn cleanup_verified_upgrade_backup_dir(install_dir: &str) {
    let trimmed = install_dir.trim();
    if trimmed.len() <= 3 {
        return;
    }
    let root_path = Path::new(trimmed);
    if is_reparse_point(root_path) || !root_path.is_dir() {
        return;
    }
    if !root_path.join("GravityBox.exe").is_file()
        || !root_path
            .join("resources")
            .join("core")
            .join("dist")
            .join("main.js")
            .is_file()
    {
        return;
    }
    let backup = root_path.join(".gb-upgrade-backup");
    if backup.exists() && !is_reparse_point(&backup) && backup.is_dir() {
        let _ = fs::remove_dir_all(&backup);
    }
}

enum ResultFileState {
    Missing,
    CorruptOrUnreadable,
    Valid(SilentUpdateResultFile),
}

fn read_silent_update_result_file(result_path: &Path) -> ResultFileState {
    match fs::read_to_string(result_path) {
        Ok(raw) => match serde_json::from_str::<SilentUpdateResultFile>(&raw) {
            Ok(parsed) => ResultFileState::Valid(parsed),
            Err(_) => ResultFileState::CorruptOrUnreadable,
        },
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => ResultFileState::Missing,
        Err(_) => ResultFileState::CorruptOrUnreadable,
    }
}

fn pending_commit_matches_target(install_dir: &str, expected_target: &str) -> bool {
    let trimmed = install_dir.trim();
    if trimmed.is_empty() {
        return true;
    }
    let marker = Path::new(trimmed)
        .join(".gb-upgrade-backup")
        .join("pending-commit.json");
    let raw = match fs::read_to_string(&marker) {
        Ok(s) => s,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return true,
        Err(_) => return false,
    };
    let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) else {
        return false;
    };
    let target = val
        .get("targetVersion")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    target.is_empty() || target == expected_target.trim()
}

/// 启动时核销 `update-pending.json` 与 `update-last-result.json`，并清理已过期缓存安装包。
/// 成功态（`staged_relaunch` / `ok`）以及结果文件缺失或损坏的场景一律保留收据与 `.gb-upgrade-backup`，
/// 等待新版 Node 后端完成 IPC 握手（明确返回 `ok=true`）后再由 `commit_post_update_after_backend_ready` 核销。
pub fn reconcile_post_update(
    state_dir: &Path,
    cache_dir: &Path,
    current_version: &str,
) -> Option<PostUpdateNotice> {
    cleanup_obsolete_cached_installers(cache_dir, current_version);

    let pending_path = state_dir.join("update-pending.json");
    let result_path = state_dir.join("update-last-result.json");
    let pending: Option<UpdatePendingReceipt> = fs::read_to_string(&pending_path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok());
    let last_result_state = read_silent_update_result_file(&result_path);

    let cur_sem = parse_strict_semver(current_version);
    let now_secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);

    match last_result_state {
        ResultFileState::CorruptOrUnreadable => {
            // 结果文件存在但不可读/截断/JSON 损坏：进入待恢复保护态，绝不在启动期删备份或清收据
            None
        }
        ResultFileState::Valid(res) => {
            if res.status == "staged_relaunch" || res.status == "ok" {
                // B05-06 / Audit-#11: 成功态统一延后至 Node 后端 IPC 就绪握手返回 ok=true 后再提交与清理备份
                return None;
            }
            let _ = fs::remove_file(&result_path);
            let _ = fs::remove_file(&pending_path);
            let target_ver = if !res.target_version.trim().is_empty() {
                res.target_version.trim().to_string()
            } else {
                pending
                    .as_ref()
                    .map(|p| p.to_version.clone())
                    .unwrap_or_else(|| current_version.to_string())
            };
            if matches!(
                res.status.as_str(),
                "locked" | "rolled_back" | "rollback_failed" | "downgrade_blocked"
            ) {
                Some(PostUpdateNotice {
                    status: res.status,
                    version: target_ver,
                })
            } else {
                None
            }
        }
        ResultFileState::Missing => {
            // Audit-#11: 无 last-result 但有 pending 且版本已升至目标时，绝不提前删备份；
            // 仅在版本未升上去且超过 TTL 时回收陈旧 pending 收据。
            if let Some(p) = pending {
                let reached_target = match (cur_sem, parse_strict_semver(&p.to_version)) {
                    (Some(c), Some(t)) => c >= t,
                    _ => false,
                };
                if !reached_target && now_secs.saturating_sub(p.started_at_secs) > PENDING_RECEIPT_TTL_SECS {
                    let _ = fs::remove_file(&pending_path);
                }
            }
            None
        }
    }
}

/// B05-06 / Audit-#11: 仅在新版 Node 后端启动并完成 IPC 握手（明确返回 `ok=true`），
/// 且存在完整可读的 `update-last-result.json` 与目标版本一致时，正式提交更新成功并安全清理 `.gb-upgrade-backup`。
/// 若结果文件缺失、截断或版本不匹配，保留 `.gb-upgrade-backup` 与收据处于待恢复状态。
pub fn commit_post_update_after_backend_ready(
    state_dir: &Path,
    cache_dir: &Path,
    current_version: &str,
) -> Option<PostUpdateNotice> {
    cleanup_obsolete_cached_installers(cache_dir, current_version);

    let pending_path = state_dir.join("update-pending.json");
    let result_path = state_dir.join("update-last-result.json");
    let pending: Option<UpdatePendingReceipt> = fs::read_to_string(&pending_path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok());
    let cur_sem = parse_strict_semver(current_version)?;
    let res = match read_silent_update_result_file(&result_path) {
        ResultFileState::Valid(parsed) => parsed,
        ResultFileState::Missing | ResultFileState::CorruptOrUnreadable => {
            // 回执缺失/损坏但已达目标且后端握手成功，超 10 分钟宽限期后收敛，防 24h 停写与备份孤儿化
            let p = pending.as_ref()?;
            let now = SystemTime::now().duration_since(UNIX_EPOCH).ok()?.as_secs();
            if cur_sem >= parse_strict_semver(&p.to_version)? && now.saturating_sub(p.started_at_secs) >= 600
            {
                let _ = fs::remove_file(&result_path);
                let _ = fs::remove_file(&pending_path);
                cleanup_verified_upgrade_backup_dir(&p.install_dir);
                return Some(PostUpdateNotice {
                    status: "succeeded".into(),
                    version: current_version.into(),
                });
            }
            return None;
        }
    };

    if res.status != "staged_relaunch" && res.status != "ok" {
        return None;
    }

    let result_target = res.target_version.trim();
    if result_target.is_empty() {
        return None;
    }
    if let Some(ref p) = pending {
        if !p.to_version.trim().is_empty() && p.to_version.trim() != result_target {
            return None;
        }
        if !pending_commit_matches_target(&p.install_dir, result_target) {
            return None;
        }
    }
    let target_sem = parse_strict_semver(result_target)?;
    if cur_sem < target_sem {
        return None;
    }

    let _ = fs::remove_file(&result_path);
    let _ = fs::remove_file(&pending_path);
    if let Some(ref p) = pending {
        cleanup_verified_upgrade_backup_dir(&p.install_dir);
    }
    Some(PostUpdateNotice {
        status: "succeeded".to_string(),
        version: current_version.to_string(),
    })
}

/// B05-06 / Audit-#11: 若新版 Node 后端就绪失败，保留 `.gb-upgrade-backup` 完整并在其中留下恢复说明
/// （无论结果文件是 `staged_relaunch`、缺失还是损坏，只要存在对应升级上下文即加以保护）。
pub fn mark_post_update_backend_failed(state_dir: &Path, current_version: &str) {
    let pending_path = state_dir.join("update-pending.json");
    let result_path = state_dir.join("update-last-result.json");
    let pending: Option<UpdatePendingReceipt> = fs::read_to_string(&pending_path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok());
    let should_mark = match read_silent_update_result_file(&result_path) {
        ResultFileState::Valid(res) => res.status == "staged_relaunch" || res.status == "ok",
        ResultFileState::Missing | ResultFileState::CorruptOrUnreadable => pending.is_some(),
    };
    if !should_mark {
        return;
    }
    if let Some(ref p) = pending {
        let install_dir = Path::new(p.install_dir.trim());
        if !install_dir.is_dir() || is_reparse_point(install_dir) {
            return;
        }
        let backup = install_dir.join(".gb-upgrade-backup");
        if backup.is_dir() && !is_reparse_point(&backup) {
            let marker = backup.join("recovery-required.txt");
            match fs::symlink_metadata(&marker) {
                Ok(meta) => {
                    if !meta.file_type().is_file() || is_reparse_point(&marker) {
                        return;
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(_) => return,
            }
            let msg = format!(
                "GravityBox {} backend startup check failed during post-update handshake.\r\n\
                 Previous installation files remain preserved in .gb-upgrade-backup.\r\n",
                current_version
            );
            let _ = fs::write(marker, msg);
        }
    }
}
