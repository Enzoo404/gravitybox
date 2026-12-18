use crate::config::atomic_replace_file;
use crate::ipc_pipe::strip_verbatim_prefix;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const MAX_INSTALLER_BYTES: u64 = 128 * 1024 * 1024;
const MIN_INSTALLER_BYTES: u64 = 64 * 1024;
const MAX_SIDECAR_BYTES: u64 = 64 * 1024;
const PENDING_RECEIPT_TTL_SECS: u64 = 24 * 60 * 60;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallEnvironment {
    pub install_mode: String,
    pub install_dir: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PostUpdateNotice {
    pub status: String,
    pub version: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdatePendingReceipt {
    schema: u32,
    from_version: String,
    to_version: String,
    install_dir: String,
    started_at_secs: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SilentUpdateResultFile {
    status: String,
    #[serde(default)]
    target_version: String,
}

static POST_UPDATE_NOTICE: Mutex<Option<PostUpdateNotice>> = Mutex::new(None);

pub fn store_post_update_notice(notice: Option<PostUpdateNotice>) {
    if let Ok(mut guard) = POST_UPDATE_NOTICE.lock() {
        *guard = notice;
    }
}

pub fn take_post_update_notice() -> Option<PostUpdateNotice> {
    POST_UPDATE_NOTICE.lock().ok().and_then(|mut g| g.take())
}

pub fn parse_strict_semver(raw: &str) -> Option<(u64, u64, u64)> {
    let trimmed = raw.trim();
    let trimmed = trimmed
        .strip_prefix('v')
        .or_else(|| trimmed.strip_prefix('V'))
        .unwrap_or(trimmed);
    let mut parts = trimmed.split('.');
    let major_s = parts.next()?;
    let minor_s = parts.next()?;
    let patch_s = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    for seg in [major_s, minor_s, patch_s] {
        if seg.is_empty() || !seg.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        if seg.len() > 1 && seg.starts_with('0') {
            return None;
        }
    }
    Some((
        major_s.parse().ok()?,
        minor_s.parse().ok()?,
        patch_s.parse().ok()?,
    ))
}

pub fn is_newer_semver(remote: &str, current: &str) -> bool {
    match (parse_strict_semver(remote), parse_strict_semver(current)) {
        (Some(r), Some(c)) => r > c,
        _ => false,
    }
}

pub fn resolve_update_cache_dir() -> PathBuf {
    if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
        let trimmed = local_app_data.trim();
        if !trimmed.is_empty() {
            return strip_verbatim_prefix(&PathBuf::from(trimmed))
                .join("GravityBox")
                .join("updates");
        }
    }
    if let Ok(profile) = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")) {
        let trimmed = profile.trim();
        if !trimmed.is_empty() {
            return strip_verbatim_prefix(&PathBuf::from(trimmed))
                .join("AppData")
                .join("Local")
                .join("GravityBox")
                .join("updates");
        }
    }
    std::env::temp_dir().join("GravityBox").join("updates")
}

pub fn installer_file_name(version: &str) -> String {
    format!("GravityBox-{}-win-x64-setup.exe", version)
}

pub fn parse_sha256_sidecar(raw: &str, expected_file_name: &str) -> Result<String, String> {
    let lines: Vec<&str> = raw.lines().map(str::trim).filter(|l| !l.is_empty()).collect();
    if lines.len() != 1 {
        return Err("SHA-256 校验文件格式无效，已停止更新。".to_string());
    }
    let line = lines[0];
    if line.len() < 66 {
        return Err("SHA-256 校验文件格式无效，已停止更新。".to_string());
    }
    let hash_part = &line[..64];
    if !hash_part.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("SHA-256 校验文件格式无效，已停止更新。".to_string());
    }
    let rest = &line[64..];
    if !rest.starts_with(' ') && !rest.starts_with('\t') {
        return Err("SHA-256 校验文件格式无效，已停止更新。".to_string());
    }
    let mut name = rest.trim_start_matches([' ', '\t']);
    if let Some(stripped) = name.strip_prefix('*') {
        name = stripped;
    }
    if name != expected_file_name {
        return Err("SHA-256 校验文件与安装包名称不匹配，已停止更新。".to_string());
    }
    Ok(hash_part.to_ascii_lowercase())
}

#[cfg(windows)]
fn is_reparse_point(path: &Path) -> bool {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
    fs::symlink_metadata(path)
        .map(|m| (m.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0)
        .unwrap_or(true)
}

#[cfg(not(windows))]
fn is_reparse_point(path: &Path) -> bool {
    fs::symlink_metadata(path)
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(true)
}

pub fn compute_reader_sha256<R: Read>(reader: &mut R) -> Result<(String, u64), String> {
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    let mut total: u64 = 0;
    loop {
        let n = reader
            .read(&mut buf)
            .map_err(|e| format!("读取安装包失败：{}", e))?;
        if n == 0 {
            break;
        }
        total = total.saturating_add(n as u64);
        if total > MAX_INSTALLER_BYTES {
            return Err("安装包体积超出安全上限，已停止更新。".to_string());
        }
        hasher.update(&buf[..n]);
    }
    Ok((format!("{:x}", hasher.finalize()), total))
}

pub fn compute_file_sha256(path: &Path) -> Result<(String, u64), String> {
    let meta = fs::symlink_metadata(path).map_err(|e| format!("无法读取安装包文件信息：{}", e))?;
    if !meta.file_type().is_file() || is_reparse_point(path) {
        return Err("安装包路径无效或为符号链接，已停止更新。".to_string());
    }
    let mut file = File::open(path).map_err(|e| format!("无法打开安装包：{}", e))?;
    compute_reader_sha256(&mut file)
}

mod pe_env;
pub use pe_env::{detect_current_install_environment, inspect_pe_installer_metadata};
#[cfg(test)]
use pe_env::{detect_install_environment_in, encode_utf16le_bytes};

/// 构造 NSIS 静默升级命令行（使用 `CommandExt::raw_arg` 传入）：
/// NSIS 规范要求 `/D=` 必须位于命令行最末尾且绝对不可带双引号（即便路径包含空格）。
pub fn build_nsis_silent_upgrade_raw_args(wait_pid: u32, install_dir: &str) -> Result<String, String> {
    if wait_pid == 0 {
        return Err("无效的进程 ID，无法启动静默更新。".to_string());
    }
    let dir = install_dir.trim_end_matches(['\\', '/']);
    let bytes = dir.as_bytes();
    if bytes.len() <= 3 || !bytes[0].is_ascii_alphabetic() || bytes[1] != b':' || bytes[2] != b'\\' {
        return Err("安装目录格式无效，已停止静默更新。".to_string());
    }
    if dir
        .chars()
        .any(|c| c.is_control() || matches!(c, '"' | '%' | '&' | '|' | '<' | '>' | '^' | '\0'))
    {
        return Err("安装目录包含不安全字符，已停止静默更新。".to_string());
    }
    if dir.split('\\').any(|seg| seg == ".." || seg == ".") {
        return Err("安装目录包含非法相对段，已停止静默更新。".to_string());
    }
    Ok(format!("/S /WAITPID={} /LAUNCH /D={}", wait_pid, dir))
}

fn normalize_expected_sha256(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().to_ascii_lowercase();
    if trimmed.len() != 64 || !trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("更新交接缺少有效的远端 SHA-256 摘要，已停止安装。".to_string());
    }
    Ok(trimmed)
}

fn verify_pe_installer_strict(
    path: &Path,
    target_ver: (u64, u64, u64),
    clean_ver: &str,
) -> Result<(), String> {
    let pe_meta = inspect_pe_installer_metadata(path)?;
    let Some((maj, min, pat, _)) = pe_meta.version else {
        return Err("安装包缺少有效的 PE 版本资源（VS_FIXEDFILEINFO），已停止安装。".to_string());
    };
    if (maj as u64, min as u64, pat as u64) != target_ver {
        return Err(format!(
            "安装包版本信息不匹配（文件版本 {}.{}.{} ≠ 目标版本 {}），已停止安装。",
            maj, min, pat, clean_ver
        ));
    }
    if !pe_meta.has_product_identity {
        return Err("安装包缺少有效的 GravityBox 产品身份资源，已停止安装。".to_string());
    }
    Ok(())
}

pub fn verify_cached_installer_with_expected(
    cache_dir: &Path,
    version: &str,
    current_version: &str,
    min_bytes: u64,
    require_pe: bool,
    expected_sha256: Option<&str>,
) -> Result<PathBuf, String> {
    let target_ver =
        parse_strict_semver(version).ok_or_else(|| "更新版本号无效，已停止更新。".to_string())?;
    let clean_ver = format!("{}.{}.{}", target_ver.0, target_ver.1, target_ver.2);
    if !is_newer_semver(&clean_ver, current_version) {
        return Err("目标版本不高于当前版本，已停止更新。".to_string());
    }

    let cache_meta =
        fs::symlink_metadata(cache_dir).map_err(|_| "更新缓存目录不可访问，请重新下载更新。".to_string())?;
    if !cache_meta.file_type().is_dir() || is_reparse_point(cache_dir) {
        return Err("更新缓存目录无效（重解析点或非目录），已停止安装。".to_string());
    }

    let exe_name = installer_file_name(&clean_ver);
    let sha_name = format!("{}.sha256", exe_name);
    let exe_path = cache_dir.join(&exe_name);
    let sha_path = cache_dir.join(&sha_name);

    let sha_meta = fs::symlink_metadata(&sha_path)
        .map_err(|_| "未找到已校验的安装包哈希文件，请重新下载更新。".to_string())?;
    if !sha_meta.file_type().is_file() || is_reparse_point(&sha_path) || sha_meta.len() > MAX_SIDECAR_BYTES {
        return Err("安装包哈希文件无效，请重新下载更新。".to_string());
    }
    let sha_raw = fs::read_to_string(&sha_path).map_err(|e| format!("无法读取安装包哈希文件：{}", e))?;
    let sidecar_sha = parse_sha256_sidecar(&sha_raw, &exe_name)?;

    let authoritative_sha = if let Some(exp) = expected_sha256 {
        let normalized = normalize_expected_sha256(exp)?;
        if normalized != sidecar_sha {
            return Err("缓存哈希文件与下载阶段确认的远端摘要不一致，已停止安装。".to_string());
        }
        normalized
    } else {
        sidecar_sha
    };

    let (actual_sha, size) = compute_file_sha256(&exe_path)?;
    if size < min_bytes || size > MAX_INSTALLER_BYTES {
        return Err("安装包文件大小异常，请重新下载更新。".to_string());
    }
    if actual_sha != authoritative_sha {
        return Err("安装包 SHA-256 二次校验未通过，已停止安装。".to_string());
    }

    if require_pe {
        verify_pe_installer_strict(&exe_path, target_ver, &clean_ver)?;
    }

    // 复制到事务私有暂存路径并针对同一待执行副本重新验证 SHA-256 与 PE 元数据，消除交接替换窗口
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tx_root = cache_dir.join("transactions");
    match fs::symlink_metadata(&tx_root) {
        Ok(meta) => {
            if !meta.file_type().is_dir() || is_reparse_point(&tx_root) {
                return Err("安装事务暂存目录无效（重解析点），已停止安装。".to_string());
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => {
            return Err(format!("无法检查安装事务暂存目录：{}", e));
        }
    }
    let tx_dir = tx_root.join(format!("install-{}-{}", std::process::id(), stamp));
    fs::create_dir_all(&tx_dir).map_err(|e| format!("无法创建安装事务暂存目录：{}", e))?;
    if is_reparse_point(&tx_root) || is_reparse_point(&tx_dir) {
        let _ = fs::remove_dir_all(&tx_dir);
        return Err("安装事务暂存目录无效（重解析点），已停止安装。".to_string());
    }
    if is_reparse_point(&exe_path) {
        let _ = fs::remove_dir_all(&tx_dir);
        return Err("缓存安装包文件无效（重解析点），已停止安装。".to_string());
    }
    let staged_exe = tx_dir.join(&exe_name);
    if let Err(e) = fs::copy(&exe_path, &staged_exe) {
        let _ = fs::remove_dir_all(&tx_dir);
        return Err(format!("无法准备安装事务私有副本：{}", e));
    }

    let (staged_sha, staged_size) = match compute_file_sha256(&staged_exe) {
        Ok(res) => res,
        Err(e) => {
            let _ = fs::remove_dir_all(&tx_dir);
            return Err(e);
        }
    };
    if staged_size < min_bytes || staged_size > MAX_INSTALLER_BYTES || staged_sha != authoritative_sha {
        let _ = fs::remove_dir_all(&tx_dir);
        return Err("安装事务私有副本完整性校验未通过，已停止安装。".to_string());
    }
    if require_pe {
        if let Err(e) = verify_pe_installer_strict(&staged_exe, target_ver, &clean_ver) {
            let _ = fs::remove_dir_all(&tx_dir);
            return Err(e);
        }
    }

    Ok(staged_exe)
}

#[allow(dead_code)]
pub fn verify_cached_installer(
    cache_dir: &Path,
    version: &str,
    current_version: &str,
    min_bytes: u64,
    require_pe: bool,
) -> Result<PathBuf, String> {
    verify_cached_installer_with_expected(cache_dir, version, current_version, min_bytes, require_pe, None)
}

pub fn write_pending_receipt(
    state_dir: &Path,
    from_version: &str,
    to_version: &str,
    install_dir: &str,
) -> Result<(), String> {
    let _ = fs::create_dir_all(state_dir);
    let _ = fs::remove_file(state_dir.join("update-last-result.json"));
    let now_secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let receipt = UpdatePendingReceipt {
        schema: 1,
        from_version: from_version.to_string(),
        to_version: to_version.to_string(),
        install_dir: install_dir.to_string(),
        started_at_secs: now_secs,
    };
    let bytes = serde_json::to_vec_pretty(&receipt).map_err(|e| format!("序列化更新事务失败：{}", e))?;
    let dest = state_dir.join("update-pending.json");
    let tmp = state_dir.join(format!("update-pending.{}.tmp", std::process::id()));
    fs::write(&tmp, &bytes).map_err(|e| format!("写入更新事务临时文件失败：{}", e))?;
    if let Err(e) = atomic_replace_file(&tmp, &dest) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("保存更新事务失败：{}", e));
    }
    Ok(())
}

pub fn clear_pending_receipt(state_dir: &Path) {
    let _ = fs::remove_file(state_dir.join("update-pending.json"));
}

fn extract_cached_installer_version(file_name: &str) -> Option<String> {
    let rest = file_name.strip_prefix("GravityBox-")?;
    let ver = rest
        .strip_suffix("-win-x64-setup.exe.sha256")
        .or_else(|| rest.strip_suffix("-win-x64-setup.exe"))?;
    parse_strict_semver(ver).map(|(a, b, c)| format!("{}.{}.{}", a, b, c))
}

pub fn cleanup_obsolete_cached_installers(cache_dir: &Path, current_version: &str) {
    let Some(cur) = parse_strict_semver(current_version) else {
        return;
    };
    let Ok(entries) = fs::read_dir(cache_dir) else {
        return;
    };
    let now = SystemTime::now();
    for entry in entries.flatten() {
        let path = entry.path();
        if is_reparse_point(&path) {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        if name.ends_with(".part") || name.ends_with(".tmp") {
            let stale = entry
                .metadata()
                .ok()
                .and_then(|m| m.modified().ok())
                .and_then(|t| now.duration_since(t).ok())
                .map(|age| age > Duration::from_secs(3600))
                .unwrap_or(false);
            if stale {
                let _ = fs::remove_file(&path);
            }
            continue;
        }
        if let Some(ver) = extract_cached_installer_version(&name) {
            if let Some(parsed) = parse_strict_semver(&ver) {
                if parsed <= cur {
                    let _ = fs::remove_file(&path);
                }
            }
        }
    }
    // 清理过期的事务私有副本目录
    let tx_root = cache_dir.join("transactions");
    if !is_reparse_point(&tx_root) {
        if let Ok(tx_entries) = fs::read_dir(&tx_root) {
            for entry in tx_entries.flatten() {
                let p = entry.path();
                if is_reparse_point(&p) {
                    continue;
                }
                let stale = entry
                    .metadata()
                    .ok()
                    .and_then(|m| m.modified().ok())
                    .and_then(|t| now.duration_since(t).ok())
                    .map(|age| age > Duration::from_secs(3600))
                    .unwrap_or(false);
                if stale {
                    let _ = fs::remove_dir_all(&p);
                }
            }
        }
    }
    // 若 verified-cache.json 记录的版本 <= 当前版本，同步清理
    let meta_path = cache_dir.join("verified-cache.json");
    if let Ok(raw) = fs::read_to_string(&meta_path) {
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
            if let Some(v) = val.get("version").and_then(|x| x.as_str()) {
                if let Some(parsed) = parse_strict_semver(v) {
                    if parsed <= cur {
                        let _ = fs::remove_file(&meta_path);
                    }
                }
            }
        }
    }
}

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

#[cfg(windows)]
pub fn launch_detached_nsis_upgrade(
    installer_path: &Path,
    wait_pid: u32,
    install_dir: &str,
) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const DETACHED_PROCESS: u32 = 0x0000_0008;
    const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
    const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;

    let raw_args = build_nsis_silent_upgrade_raw_args(wait_pid, install_dir)?;
    let safe_cwd =
        PathBuf::from(std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into())).join("System32");
    let spawn_with_flags = |flags: u32| {
        let mut cmd = Command::new(installer_path);
        if safe_cwd.is_dir() {
            cmd.current_dir(&safe_cwd);
        }
        cmd.raw_arg(&raw_args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(flags);
        cmd.spawn()
    };

    let base_flags = CREATE_NO_WINDOW | DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP;
    match spawn_with_flags(base_flags | CREATE_BREAKAWAY_FROM_JOB) {
        Ok(_) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::PermissionDenied => spawn_with_flags(base_flags)
            .map(|_| ())
            .map_err(|e| format!("无法启动静默安装程序：{}", e)),
        Err(err) => Err(format!("无法启动静默安装程序：{}", err)),
    }
}

#[cfg(not(windows))]
pub fn launch_detached_nsis_upgrade(
    _installer_path: &Path,
    wait_pid: u32,
    install_dir: &str,
) -> Result<(), String> {
    let _ = build_nsis_silent_upgrade_raw_args(wait_pid, install_dir)?;
    Err("仅支持在 Windows 环境下启动静默安装包。".to_string())
}

pub fn verify_cached_installer_production(
    cache_dir: &Path,
    version: &str,
    expected_sha256: &str,
) -> Result<PathBuf, String> {
    verify_cached_installer_with_expected(
        cache_dir,
        version,
        env!("CARGO_PKG_VERSION"),
        MIN_INSTALLER_BYTES,
        true,
        Some(expected_sha256),
    )
}

#[cfg(test)]
mod tests;
