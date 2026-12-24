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
        return Err(crate::i18n::tr_s(
            "SHA-256 校验文件格式无效，已停止更新。",
            "Invalid SHA-256 checksum file format; update halted.",
        ));
    }
    let line = lines[0];
    if line.len() < 66 {
        return Err(crate::i18n::tr_s(
            "SHA-256 校验文件格式无效，已停止更新。",
            "Invalid SHA-256 checksum file format; update halted.",
        ));
    }
    let hash_part = &line[..64];
    if !hash_part.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(crate::i18n::tr_s(
            "SHA-256 校验文件格式无效，已停止更新。",
            "Invalid SHA-256 checksum file format; update halted.",
        ));
    }
    let rest = &line[64..];
    if !rest.starts_with(' ') && !rest.starts_with('\t') {
        return Err(crate::i18n::tr_s(
            "SHA-256 校验文件格式无效，已停止更新。",
            "Invalid SHA-256 checksum file format; update halted.",
        ));
    }
    let mut name = rest.trim_start_matches([' ', '\t']);
    if let Some(stripped) = name.strip_prefix('*') {
        name = stripped;
    }
    if name != expected_file_name {
        return Err(crate::i18n::tr_s(
            "SHA-256 校验文件与安装包名称不匹配，已停止更新。",
            "SHA-256 checksum file does not match installer name; update halted.",
        ));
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
            .map_err(|e| crate::i18n::tr_err("读取安装包失败", "Failed to read installer", e))?;
        if n == 0 {
            break;
        }
        total = total.saturating_add(n as u64);
        if total > MAX_INSTALLER_BYTES {
            return Err(crate::i18n::tr_s(
                "安装包体积超出安全上限，已停止更新。",
                "Installer size exceeded safety limit; update halted.",
            ));
        }
        hasher.update(&buf[..n]);
    }
    Ok((format!("{:x}", hasher.finalize()), total))
}

pub fn compute_file_sha256(path: &Path) -> Result<(String, u64), String> {
    let meta = fs::symlink_metadata(path).map_err(|e| {
        crate::i18n::tr_err("无法读取安装包文件信息", "Unable to read installer file info", e)
    })?;
    if !meta.file_type().is_file() || is_reparse_point(path) {
        return Err(crate::i18n::tr_s(
            "安装包路径无效或为符号链接，已停止更新。",
            "Installer path is invalid or a symbolic link; update halted.",
        ));
    }
    let mut file =
        File::open(path).map_err(|e| crate::i18n::tr_err("无法打开安装包", "Unable to open installer", e))?;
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
        return Err(crate::i18n::tr_s(
            "无效的进程 ID，无法启动静默更新。",
            "Invalid process ID; unable to start silent update.",
        ));
    }
    let dir = install_dir.trim_end_matches(['\\', '/']);
    let bytes = dir.as_bytes();
    if bytes.len() <= 3 || !bytes[0].is_ascii_alphabetic() || bytes[1] != b':' || bytes[2] != b'\\' {
        return Err(crate::i18n::tr_s(
            "安装目录格式无效，已停止静默更新。",
            "Invalid installation directory format; silent update halted.",
        ));
    }
    if dir
        .chars()
        .any(|c| c.is_control() || matches!(c, '"' | '%' | '&' | '|' | '<' | '>' | '^' | '\0'))
    {
        return Err(crate::i18n::tr_s(
            "安装目录包含不安全字符，已停止静默更新。",
            "Installation directory contains unsafe characters; silent update halted.",
        ));
    }
    if dir.split('\\').any(|seg| seg == ".." || seg == ".") {
        return Err(crate::i18n::tr_s(
            "安装目录包含非法相对段，已停止静默更新。",
            "Installation directory contains illegal relative path segments; silent update halted.",
        ));
    }
    Ok(format!("/S /WAITPID={} /LAUNCH /D={}", wait_pid, dir))
}

fn normalize_expected_sha256(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().to_ascii_lowercase();
    if trimmed.len() != 64 || !trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(crate::i18n::tr_s(
            "更新交接缺少有效的远端 SHA-256 摘要，已停止安装。",
            "Update handoff missing valid remote SHA-256 digest; installation halted.",
        ));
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
        return Err(crate::i18n::tr_s(
            "安装包缺少有效的 PE 版本资源（VS_FIXEDFILEINFO），已停止安装。",
            "Installer missing valid PE version resource (VS_FIXEDFILEINFO); installation halted.",
        ));
    };
    if (maj as u64, min as u64, pat as u64) != target_ver {
        return Err(if crate::i18n::is_english() {
            format!(
                "Installer version mismatch (file {}.{}.{} != target {}); installation halted.",
                maj, min, pat, clean_ver
            )
        } else {
            format!(
                "安装包版本信息不匹配（文件版本 {}.{}.{} ≠ 目标版本 {}），已停止安装。",
                maj, min, pat, clean_ver
            )
        });
    }
    if !pe_meta.has_product_identity {
        return Err(crate::i18n::tr_s(
            "安装包缺少有效的 GravityBox 产品身份资源，已停止安装。",
            "Installer missing valid GravityBox product identity resource; installation halted.",
        ));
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
    let target_ver = parse_strict_semver(version).ok_or_else(|| {
        crate::i18n::tr_s(
            "更新版本号无效，已停止更新。",
            "Invalid update version number; update halted.",
        )
    })?;
    let clean_ver = format!("{}.{}.{}", target_ver.0, target_ver.1, target_ver.2);
    if !is_newer_semver(&clean_ver, current_version) {
        return Err(crate::i18n::tr_s(
            "目标版本不高于当前版本，已停止更新。",
            "Target version is not newer than current version; update halted.",
        ));
    }

    let cache_meta = fs::symlink_metadata(cache_dir).map_err(|_| {
        crate::i18n::tr_s(
            "更新缓存目录不可访问，请重新下载更新。",
            "Update cache directory is inaccessible; please re-download the update.",
        )
    })?;
    if !cache_meta.file_type().is_dir() || is_reparse_point(cache_dir) {
        return Err(crate::i18n::tr_s(
            "更新缓存目录无效（重解析点或非目录），已停止安装。",
            "Update cache directory is invalid (reparse point or not a directory); installation halted.",
        ));
    }

    let exe_name = installer_file_name(&clean_ver);
    let sha_name = format!("{}.sha256", exe_name);
    let exe_path = cache_dir.join(&exe_name);
    let sha_path = cache_dir.join(&sha_name);

    let sha_meta = fs::symlink_metadata(&sha_path).map_err(|_| {
        crate::i18n::tr_s(
            "未找到已校验的安装包哈希文件，请重新下载更新。",
            "Verified installer checksum file not found; please re-download the update.",
        )
    })?;
    if !sha_meta.file_type().is_file() || is_reparse_point(&sha_path) || sha_meta.len() > MAX_SIDECAR_BYTES {
        return Err(crate::i18n::tr_s(
            "安装包哈希文件无效，请重新下载更新。",
            "Invalid installer checksum file; please re-download the update.",
        ));
    }
    let sha_raw = fs::read_to_string(&sha_path).map_err(|e| {
        crate::i18n::tr_err(
            "无法读取安装包哈希文件",
            "Unable to read installer checksum file",
            e,
        )
    })?;
    let sidecar_sha = parse_sha256_sidecar(&sha_raw, &exe_name)?;

    let authoritative_sha = if let Some(exp) = expected_sha256 {
        let normalized = normalize_expected_sha256(exp)?;
        if normalized != sidecar_sha {
            return Err(crate::i18n::tr_s(
                "缓存哈希文件与下载阶段确认的远端摘要不一致，已停止安装。",
                "Cached checksum does not match verified remote digest; installation halted.",
            ));
        }
        normalized
    } else {
        sidecar_sha
    };

    let (actual_sha, size) = compute_file_sha256(&exe_path)?;
    if size < min_bytes || size > MAX_INSTALLER_BYTES {
        return Err(crate::i18n::tr_s(
            "安装包文件大小异常，请重新下载更新。",
            "Installer file size is invalid; please re-download the update.",
        ));
    }
    if actual_sha != authoritative_sha {
        return Err(crate::i18n::tr_s(
            "安装包 SHA-256 二次校验未通过，已停止安装。",
            "Installer SHA-256 re-verification failed; installation halted.",
        ));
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
                return Err(crate::i18n::tr_s(
                    "安装事务暂存目录无效（重解析点），已停止安装。",
                    "Installer staging directory is invalid (reparse point); installation halted.",
                ));
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => {
            return Err(crate::i18n::tr_err(
                "无法检查安装事务暂存目录",
                "Unable to inspect installer staging directory",
                e,
            ));
        }
    }
    let tx_dir = tx_root.join(format!("install-{}-{}", std::process::id(), stamp));
    fs::create_dir_all(&tx_dir).map_err(|e| {
        crate::i18n::tr_err(
            "无法创建安装事务暂存目录",
            "Unable to create installer staging directory",
            e,
        )
    })?;
    if is_reparse_point(&tx_root) || is_reparse_point(&tx_dir) {
        let _ = fs::remove_dir_all(&tx_dir);
        return Err(crate::i18n::tr_s(
            "安装事务暂存目录无效（重解析点），已停止安装。",
            "Installer staging directory is invalid (reparse point); installation halted.",
        ));
    }
    if is_reparse_point(&exe_path) {
        let _ = fs::remove_dir_all(&tx_dir);
        return Err(crate::i18n::tr_s(
            "缓存安装包文件无效（重解析点），已停止安装。",
            "Cached installer file is invalid (reparse point); installation halted.",
        ));
    }
    let staged_exe = tx_dir.join(&exe_name);
    if let Err(e) = fs::copy(&exe_path, &staged_exe) {
        let _ = fs::remove_dir_all(&tx_dir);
        return Err(crate::i18n::tr_err(
            "无法准备安装事务私有副本",
            "Unable to stage private installer copy",
            e,
        ));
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
        return Err(crate::i18n::tr_s(
            "安装事务私有副本完整性校验未通过，已停止安装。",
            "Staged installer copy integrity check failed; installation halted.",
        ));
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
    let bytes = serde_json::to_vec_pretty(&receipt).map_err(|e| {
        crate::i18n::tr_err("序列化更新事务失败", "Failed to serialize update transaction", e)
    })?;
    let dest = state_dir.join("update-pending.json");
    let tmp = state_dir.join(format!("update-pending.{}.tmp", std::process::id()));
    fs::write(&tmp, &bytes).map_err(|e| {
        crate::i18n::tr_err(
            "写入更新事务临时文件失败",
            "Failed to write update transaction temp file",
            e,
        )
    })?;
    if let Err(e) = atomic_replace_file(&tmp, &dest) {
        let _ = fs::remove_file(&tmp);
        return Err(crate::i18n::tr_err(
            "保存更新事务失败",
            "Failed to save update transaction",
            e,
        ));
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

mod reconcile;
pub use reconcile::{
    commit_post_update_after_backend_ready, mark_post_update_backend_failed, reconcile_post_update,
};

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
            .map_err(|e| crate::i18n::tr_err("无法启动静默安装程序", "Unable to launch silent installer", e)),
        Err(err) => Err(crate::i18n::tr_err(
            "无法启动静默安装程序",
            "Unable to launch silent installer",
            err,
        )),
    }
}

#[cfg(not(windows))]
pub fn launch_detached_nsis_upgrade(
    _installer_path: &Path,
    wait_pid: u32,
    install_dir: &str,
) -> Result<(), String> {
    let _ = build_nsis_silent_upgrade_raw_args(wait_pid, install_dir)?;
    Err(crate::i18n::tr_s(
        "仅支持在 Windows 环境下启动静默安装包。",
        "Silent installer launch is only supported on Windows.",
    ))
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
