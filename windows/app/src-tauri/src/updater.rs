use crate::config::atomic_replace_file;
use crate::ipc_pipe::{normalize_windows_path, strip_verbatim_prefix};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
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
    Some((major_s.parse().ok()?, minor_s.parse().ok()?, patch_s.parse().ok()?))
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
    let lines: Vec<&str> = raw
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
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

pub fn compute_file_sha256(path: &Path) -> Result<(String, u64), String> {
    let meta = fs::symlink_metadata(path)
        .map_err(|e| format!("无法读取安装包文件信息：{}", e))?;
    if !meta.file_type().is_file() || is_reparse_point(path) {
        return Err("安装包路径无效或为符号链接，已停止更新。".to_string());
    }
    let mut file = File::open(path).map_err(|e| format!("无法打开安装包：{}", e))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    let mut total: u64 = 0;
    loop {
        let n = file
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

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PeInstallerMetadata {
    pub version: Option<(u16, u16, u16, u16)>,
    pub has_product_identity: bool,
}

fn encode_utf16le_bytes(text: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(text.len() * 2);
    for unit in text.encode_utf16() {
        out.extend_from_slice(&unit.to_le_bytes());
    }
    out
}

fn contains_bytes_subslice(haystack: &[u8], needle: &[u8]) -> bool {
    !needle.is_empty() && haystack.len() >= needle.len() && haystack.windows(needle.len()).any(|w| w == needle)
}

/// 轻量纯 Rust PE 魔数、`VS_FIXEDFILEINFO` 版本及 `ProductName=GravityBox` 资源扫描：
/// 1) 强校验 DOS `MZ` 头与 `PE\0\0` 签名；
/// 2) 解析 `.rsrc` 节中的 `VS_FIXEDFILEINFO` `(major, minor, patch, build)` 与 UTF-16LE `ProductName`/`GravityBox` 标识。
pub fn inspect_pe_installer_metadata(path: &Path) -> Result<PeInstallerMetadata, String> {
    let mut file = File::open(path).map_err(|e| format!("无法打开安装包进行 PE 校验：{}", e))?;
    let file_len = file
        .metadata()
        .map_err(|e| format!("无法读取安装包元数据：{}", e))?
        .len();
    if file_len < 128 {
        return Err("安装包不是有效的 Windows 可执行文件。".to_string());
    }
    let mut dos = [0u8; 64];
    file.read_exact(&mut dos)
        .map_err(|_| "安装包 DOS 头读取失败。".to_string())?;
    if &dos[0..2] != b"MZ" {
        return Err("安装包缺少有效的 MZ 头，已停止更新。".to_string());
    }
    let pe_offset = u32::from_le_bytes([dos[60], dos[61], dos[62], dos[63]]) as u64;
    if pe_offset < 64 || pe_offset.saturating_add(24) > file_len {
        return Err("安装包 PE 偏移无效，已停止更新。".to_string());
    }
    file.seek(SeekFrom::Start(pe_offset))
        .map_err(|_| "安装包 PE 头定位失败。".to_string())?;
    let mut pe_hdr = [0u8; 24];
    file.read_exact(&mut pe_hdr)
        .map_err(|_| "安装包 PE 头读取失败。".to_string())?;
    if &pe_hdr[0..4] != b"PE\0\0" {
        return Err("安装包缺少有效的 PE 签名，已停止更新。".to_string());
    }

    let num_sections = u16::from_le_bytes([pe_hdr[6], pe_hdr[7]]) as usize;
    let opt_hdr_size = u16::from_le_bytes([pe_hdr[20], pe_hdr[21]]) as u64;
    let sec_table_offset = pe_offset
        .saturating_add(24)
        .saturating_add(opt_hdr_size);
    if num_sections == 0 || num_sections > 96 {
        return Ok(PeInstallerMetadata {
            version: None,
            has_product_identity: false,
        });
    }
    if sec_table_offset.saturating_add((num_sections as u64) * 40) > file_len {
        return Ok(PeInstallerMetadata {
            version: None,
            has_product_identity: false,
        });
    }
    file.seek(SeekFrom::Start(sec_table_offset))
        .map_err(|_| "PE 节表定位失败。".to_string())?;
    let mut sec_buf = vec![0u8; num_sections * 40];
    if file.read_exact(&mut sec_buf).is_err() {
        return Ok(PeInstallerMetadata {
            version: None,
            has_product_identity: false,
        });
    }

    // 查找 `.rsrc` 节并扫描 VS_FIXEDFILEINFO (0xFEEF04BD, struct version 0x00010000) 及 ProductName="GravityBox"
    const MAX_RSRC_SCAN: usize = 2 * 1024 * 1024;
    let product_name_utf16 = encode_utf16le_bytes("ProductName");
    let gravitybox_utf16 = encode_utf16le_bytes("GravityBox");
    let mut found_version: Option<(u16, u16, u16, u16)> = None;
    let mut has_product_name = false;
    let mut has_gravitybox = false;

    for chunk in sec_buf.chunks_exact(40) {
        if !chunk[0..5].eq(b".rsrc") {
            continue;
        }
        let raw_size = u32::from_le_bytes([chunk[16], chunk[17], chunk[18], chunk[19]]) as u64;
        let raw_ptr = u32::from_le_bytes([chunk[20], chunk[21], chunk[22], chunk[23]]) as u64;
        if raw_size < 52 || raw_ptr.saturating_add(raw_size) > file_len {
            continue;
        }
        let scan_len = (raw_size as usize).min(MAX_RSRC_SCAN);
        if file.seek(SeekFrom::Start(raw_ptr)).is_err() {
            continue;
        }
        let mut rsrc = vec![0u8; scan_len];
        if file.read_exact(&mut rsrc).is_err() {
            continue;
        }
        if contains_bytes_subslice(&rsrc, &product_name_utf16) {
            has_product_name = true;
        }
        if contains_bytes_subslice(&rsrc, &gravitybox_utf16) {
            has_gravitybox = true;
        }
        if found_version.is_none() {
            let sig = [0xBDu8, 0x04, 0xEF, 0xFE];
            let mut i = 0;
            while i + 52 <= rsrc.len() {
                if rsrc[i..i + 4] == sig {
                    let struc_ver = u32::from_le_bytes([rsrc[i + 4], rsrc[i + 5], rsrc[i + 6], rsrc[i + 7]]);
                    if struc_ver == 0x0001_0000 {
                        let ms = u32::from_le_bytes([rsrc[i + 8], rsrc[i + 9], rsrc[i + 10], rsrc[i + 11]]);
                        let ls = u32::from_le_bytes([rsrc[i + 12], rsrc[i + 13], rsrc[i + 14], rsrc[i + 15]]);
                        let major = (ms >> 16) as u16;
                        let minor = (ms & 0xFFFF) as u16;
                        let patch = (ls >> 16) as u16;
                        let build = (ls & 0xFFFF) as u16;
                        found_version = Some((major, minor, patch, build));
                        break;
                    }
                }
                i += 1;
            }
        }
    }

    Ok(PeInstallerMetadata {
        version: found_version,
        has_product_identity: has_product_name && has_gravitybox,
    })
}

#[allow(dead_code)]
pub fn inspect_pe_header_and_version(path: &Path) -> Result<Option<(u16, u16, u16, u16)>, String> {
    inspect_pe_installer_metadata(path).map(|m| m.version)
}

#[cfg(windows)]
fn read_nsis_registry_install_dir() -> Option<PathBuf> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use std::ptr::null_mut;
    use windows_sys::Win32::Foundation::ERROR_SUCCESS;
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER, KEY_QUERY_VALUE,
        REG_SZ,
    };

    let subkey: Vec<u16> = OsStr::new(r"Software\GravityBox")
        .encode_wide()
        .chain(Some(0))
        .collect();
    let val_name: Vec<u16> = OsStr::new("InstallDir")
        .encode_wide()
        .chain(Some(0))
        .collect();

    unsafe {
        let mut hkey: HKEY = null_mut();
        if RegOpenKeyExW(HKEY_CURRENT_USER, subkey.as_ptr(), 0, KEY_QUERY_VALUE, &mut hkey)
            != ERROR_SUCCESS
        {
            return None;
        }
        let mut reg_type: u32 = 0;
        let mut byte_len: u32 = 0;
        let status = RegQueryValueExW(
            hkey,
            val_name.as_ptr(),
            null_mut(),
            &mut reg_type,
            null_mut(),
            &mut byte_len,
        );
        if status != ERROR_SUCCESS || reg_type != REG_SZ || byte_len < 2 || byte_len > 65536 {
            RegCloseKey(hkey);
            return None;
        }
        let mut buf = vec![0u16; (byte_len as usize + 1) / 2];
        let mut read_bytes = byte_len;
        let ok = RegQueryValueExW(
            hkey,
            val_name.as_ptr(),
            null_mut(),
            &mut reg_type,
            buf.as_mut_ptr() as *mut u8,
            &mut read_bytes,
        );
        RegCloseKey(hkey);
        if ok != ERROR_SUCCESS {
            return None;
        }
        let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        let s = std::ffi::OsString::from_wide(&buf[..end])
            .to_string_lossy()
            .trim()
            .to_string();
        if s.is_empty() {
            None
        } else {
            Some(strip_verbatim_prefix(&PathBuf::from(s)))
        }
    }
}

#[cfg(not(windows))]
fn read_nsis_registry_install_dir() -> Option<PathBuf> {
    None
}

fn is_dir_writable(dir: &Path) -> bool {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let probe = dir.join(format!(".gb-write-probe-{}-{}", std::process::id(), stamp));
    match File::create(&probe) {
        Ok(f) => {
            drop(f);
            let _ = fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

pub fn detect_install_environment_in(
    exe_dir: &Path,
    is_isolated: bool,
    registry_install_dir: Option<&Path>,
) -> InstallEnvironment {
    let clean_dir = strip_verbatim_prefix(exe_dir);
    let portable = InstallEnvironment {
        install_mode: "portable".to_string(),
        install_dir: None,
    };

    if is_isolated {
        return portable;
    }

    // 必须具备打包态核心哨兵，排除 cargo/dev 运行目录
    if !clean_dir.join("resources").join("core").join("dist").join("main.js").is_file() {
        return portable;
    }

    // Scoop 特征：路径位于 \scoop\apps\gravitybox\ 下或同级存在 manifest.json + install.json
    let lowered_path = clean_dir.to_string_lossy().replace('/', "\\").to_ascii_lowercase();
    let is_scoop_path = lowered_path.contains("\\scoop\\apps\\gravitybox\\")
        || lowered_path.ends_with("\\scoop\\apps\\gravitybox");
    let has_scoop_meta = clean_dir.join("manifest.json").is_file() && clean_dir.join("install.json").is_file();
    if is_scoop_path || has_scoop_meta {
        return InstallEnvironment {
            install_mode: "scoop".to_string(),
            install_dir: None,
        };
    }

    // NSIS 用户级安装特征：Uninstall.exe + .gb-install-manifest.txt (含 product=GravityBox) + 非重解析点 + 可写
    let has_uninstaller = clean_dir.join("Uninstall.exe").is_file();
    let manifest_path = clean_dir.join(".gb-install-manifest.txt");
    let manifest_ok = fs::read_to_string(&manifest_path)
        .map(|s| s.lines().any(|l| l.trim() == "product=GravityBox"))
        .unwrap_or(false);
    if !has_uninstaller || !manifest_ok || is_reparse_point(&clean_dir) {
        return portable;
    }

    if let Some(reg_dir) = registry_install_dir {
        let reg_norm = normalize_windows_path(&strip_verbatim_prefix(reg_dir));
        let exe_norm = normalize_windows_path(&clean_dir);
        if !reg_norm.is_empty() && reg_norm != exe_norm {
            return portable;
        }
    }

    if !is_dir_writable(&clean_dir) {
        return portable;
    }

    InstallEnvironment {
        install_mode: "nsis".to_string(),
        install_dir: Some(clean_dir.to_string_lossy().to_string()),
    }
}

pub fn detect_current_install_environment(is_isolated: bool) -> InstallEnvironment {
    let Ok(exe) = std::env::current_exe() else {
        return InstallEnvironment {
            install_mode: "portable".to_string(),
            install_dir: None,
        };
    };
    let clean_exe = strip_verbatim_prefix(&exe);
    let Some(exe_dir) = clean_exe.parent() else {
        return InstallEnvironment {
            install_mode: "portable".to_string(),
            install_dir: None,
        };
    };
    let reg_dir = read_nsis_registry_install_dir();
    detect_install_environment_in(exe_dir, is_isolated, reg_dir.as_deref())
}

/// 构造 NSIS 静默升级命令行（使用 `CommandExt::raw_arg` 传入）：
/// NSIS 规范要求 `/D=` 必须位于命令行最末尾且绝对不可带双引号（即便路径包含空格）。
pub fn build_nsis_silent_upgrade_raw_args(wait_pid: u32, install_dir: &str) -> Result<String, String> {
    if wait_pid == 0 {
        return Err("无效的进程 ID，无法启动静默更新。".to_string());
    }
    let dir = install_dir.trim_end_matches(['\\', '/']);
    let bytes = dir.as_bytes();
    if bytes.len() <= 3
        || !bytes[0].is_ascii_alphabetic()
        || bytes[1] != b':'
        || bytes[2] != b'\\'
    {
        return Err("安装目录格式无效，已停止静默更新。".to_string());
    }
    if dir.chars().any(|c| {
        c.is_control() || matches!(c, '"' | '%' | '&' | '|' | '<' | '>' | '^' | '\0')
    }) {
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

fn verify_pe_installer_strict(path: &Path, target_ver: (u64, u64, u64), clean_ver: &str) -> Result<(), String> {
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
    let target_ver = parse_strict_semver(version)
        .ok_or_else(|| "更新版本号无效，已停止更新。".to_string())?;
    let clean_ver = format!("{}.{}.{}", target_ver.0, target_ver.1, target_ver.2);
    if !is_newer_semver(&clean_ver, current_version) {
        return Err("目标版本不高于当前版本，已停止更新。".to_string());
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
    let sha_raw = fs::read_to_string(&sha_path)
        .map_err(|e| format!("无法读取安装包哈希文件：{}", e))?;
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
    let tx_dir = cache_dir
        .join("transactions")
        .join(format!("install-{}-{}", std::process::id(), stamp));
    fs::create_dir_all(&tx_dir)
        .map_err(|e| format!("无法创建安装事务暂存目录：{}", e))?;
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
    verify_cached_installer_with_expected(
        cache_dir,
        version,
        current_version,
        min_bytes,
        require_pe,
        None,
    )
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
    let bytes = serde_json::to_vec_pretty(&receipt)
        .map_err(|e| format!("序列化更新事务失败：{}", e))?;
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
        || !root_path.join("resources").join("core").join("dist").join("main.js").is_file()
    {
        return;
    }
    let backup = root_path.join(".gb-upgrade-backup");
    if backup.exists() && !is_reparse_point(&backup) && backup.is_dir() {
        let _ = fs::remove_dir_all(&backup);
    }
}

/// 启动时核销 `update-pending.json` 与 `update-last-result.json`，并清理已过期缓存安装包。
/// 对于 `staged_relaunch` 状态（新版尚未完成 Node 后端 IPC 握手），保留收据与 `.gb-upgrade-backup` 待就绪后提交。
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
    let last_result: Option<SilentUpdateResultFile> = fs::read_to_string(&result_path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok());

    let cur_sem = parse_strict_semver(current_version);
    let now_secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);

    // 1) 优先处理 NSIS 写入的明确结果回执
    if let Some(res) = last_result {
        if res.status == "staged_relaunch" {
            // B05-06: 保留 pending 收据、result 文件及 .gb-upgrade-backup，等待 Node 后端 IPC 就绪握手后再提交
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
        if res.status == "ok" {
            if let (Some(c), Some(t)) = (cur_sem, parse_strict_semver(&target_ver)) {
                if c >= t {
                    if let Some(ref p) = pending {
                        cleanup_verified_upgrade_backup_dir(&p.install_dir);
                    }
                    return Some(PostUpdateNotice {
                        status: "succeeded".to_string(),
                        version: current_version.to_string(),
                    });
                }
            }
            return None;
        }
        if matches!(
            res.status.as_str(),
            "locked" | "rolled_back" | "rollback_failed" | "downgrade_blocked"
        ) {
            return Some(PostUpdateNotice {
                status: res.status,
                version: target_ver,
            });
        }
        return None;
    }

    // 2) 无 last-result 但有 pending：检查当前版本是否已升至目标版本
    if let Some(p) = pending {
        if let (Some(c), Some(t)) = (cur_sem, parse_strict_semver(&p.to_version)) {
            if c >= t {
                let _ = fs::remove_file(&pending_path);
                cleanup_verified_upgrade_backup_dir(&p.install_dir);
                return Some(PostUpdateNotice {
                    status: "succeeded".to_string(),
                    version: current_version.to_string(),
                });
            }
        }
        if now_secs.saturating_sub(p.started_at_secs) > PENDING_RECEIPT_TTL_SECS {
            let _ = fs::remove_file(&pending_path);
        }
    }
    None
}

/// B05-06: 新版 Node 后端启动并完成 IPC 握手后正式提交更新成功，随后安全清理 `.gb-upgrade-backup`。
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
    let last_result: Option<SilentUpdateResultFile> = fs::read_to_string(&result_path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok());

    let Some(res) = last_result else {
        return None;
    };
    if res.status != "staged_relaunch" && res.status != "ok" {
        return None;
    }

    let cur_sem = parse_strict_semver(current_version)?;
    let target_ver = if !res.target_version.trim().is_empty() {
        res.target_version.trim().to_string()
    } else {
        pending
            .as_ref()
            .map(|p| p.to_version.clone())
            .unwrap_or_else(|| current_version.to_string())
    };
    let target_sem = parse_strict_semver(&target_ver)?;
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

/// B05-06: 若新版 Node 后端就绪失败，保留 `.gb-upgrade-backup` 完整并在其中留下恢复说明。
pub fn mark_post_update_backend_failed(state_dir: &Path, current_version: &str) {
    let pending_path = state_dir.join("update-pending.json");
    let result_path = state_dir.join("update-last-result.json");
    let pending: Option<UpdatePendingReceipt> = fs::read_to_string(&pending_path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok());
    let last_result: Option<SilentUpdateResultFile> = fs::read_to_string(&result_path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok());

    let Some(res) = last_result else {
        return;
    };
    if res.status != "staged_relaunch" {
        return;
    }
    if let Some(ref p) = pending {
        let backup = Path::new(p.install_dir.trim()).join(".gb-upgrade-backup");
        if backup.is_dir() && !is_reparse_point(&backup) {
            let marker = backup.join("recovery-required.txt");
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
    let spawn_with_flags = |flags: u32| {
        let mut cmd = Command::new(installer_path);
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
mod tests {
    use super::*;

    fn temp_test_dir(tag: &str) -> PathBuf {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = strip_verbatim_prefix(&std::env::temp_dir())
            .join(format!("gb-updater-test-{}-{}-{}", tag, std::process::id(), stamp));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn build_minimal_pe_with_version_and_identity(
        major: u16,
        minor: u16,
        patch: u16,
        include_version_info: bool,
        include_identity: bool,
    ) -> Vec<u8> {
        let mut data = vec![0u8; 2048];
        // DOS header
        data[0] = b'M';
        data[1] = b'Z';
        let pe_off: u32 = 0x80;
        data[60..64].copy_from_slice(&pe_off.to_le_bytes());
        // PE header
        let p = pe_off as usize;
        data[p..p + 4].copy_from_slice(b"PE\0\0");
        // NumberOfSections = 1
        data[p + 6..p + 8].copy_from_slice(&1u16.to_le_bytes());
        // SizeOfOptionalHeader = 0
        data[p + 20..p + 22].copy_from_slice(&0u16.to_le_bytes());
        // Section header `.rsrc` at p + 24
        let s = p + 24;
        data[s..s + 5].copy_from_slice(b".rsrc");
        let rsrc_ptr: u32 = 512;
        let rsrc_size: u32 = 512;
        data[s + 16..s + 20].copy_from_slice(&rsrc_size.to_le_bytes());
        data[s + 20..s + 24].copy_from_slice(&rsrc_ptr.to_le_bytes());
        if include_version_info {
            let v = (rsrc_ptr as usize) + 64;
            data[v..v + 4].copy_from_slice(&0xFEEF_04BDu32.to_le_bytes());
            data[v + 4..v + 8].copy_from_slice(&0x0001_0000u32.to_le_bytes());
            let ms: u32 = ((major as u32) << 16) | (minor as u32);
            let ls: u32 = (patch as u32) << 16;
            data[v + 8..v + 12].copy_from_slice(&ms.to_le_bytes());
            data[v + 12..v + 16].copy_from_slice(&ls.to_le_bytes());
        }
        if include_identity {
            let id_bytes = [encode_utf16le_bytes("ProductName"), encode_utf16le_bytes("GravityBox")].concat();
            let dst = (rsrc_ptr as usize) + 200;
            data[dst..dst + id_bytes.len()].copy_from_slice(&id_bytes);
        }
        data
    }

    fn build_minimal_pe_with_version(major: u16, minor: u16, patch: u16) -> Vec<u8> {
        build_minimal_pe_with_version_and_identity(major, minor, patch, true, true)
    }

    #[test]
    fn raw_args_preserve_spaces_without_quoting_d_flag_and_reject_unsafe_paths() {
        let ok = build_nsis_silent_upgrade_raw_args(4321, r"C:\Apps Dir\GravityBox Preview\")
            .expect("path with spaces must succeed");
        assert_eq!(
            ok,
            r"/S /WAITPID=4321 /LAUNCH /D=C:\Apps Dir\GravityBox Preview"
        );
        assert!(build_nsis_silent_upgrade_raw_args(0, r"C:\GravityBox").is_err());
        assert!(build_nsis_silent_upgrade_raw_args(123, r"C:\").is_err());
        assert!(build_nsis_silent_upgrade_raw_args(123, r"\\server\share\GravityBox").is_err());
        assert!(build_nsis_silent_upgrade_raw_args(123, r#"C:\App" /evil"#).is_err());
        assert!(build_nsis_silent_upgrade_raw_args(123, r"C:\App\..\Other").is_err());
    }

    #[test]
    fn install_mode_detection_distinguishes_nsis_scoop_and_portable() {
        let root = temp_test_dir("modes");
        let core_main = |d: &Path| {
            fs::create_dir_all(d.join("resources").join("core").join("dist")).unwrap();
            fs::write(d.join("resources").join("core").join("dist").join("main.js"), b"//").unwrap();
        };

        // 1. NSIS
        let nsis_dir = root.join("nsis-app");
        core_main(&nsis_dir);
        fs::write(nsis_dir.join("Uninstall.exe"), b"uninst").unwrap();
        fs::write(nsis_dir.join(".gb-install-manifest.txt"), "product=GravityBox\nversion=1.4.0\n").unwrap();
        let env_nsis = detect_install_environment_in(&nsis_dir, false, Some(&nsis_dir));
        assert_eq!(env_nsis.install_mode, "nsis");
        assert!(env_nsis.install_dir.is_some());

        // Isolated instance must never report nsis
        let env_iso = detect_install_environment_in(&nsis_dir, true, Some(&nsis_dir));
        assert_eq!(env_iso.install_mode, "portable");

        // 2. Scoop (by metadata files)
        let scoop_dir = root.join("scoop-app");
        core_main(&scoop_dir);
        fs::write(scoop_dir.join("manifest.json"), b"{}").unwrap();
        fs::write(scoop_dir.join("install.json"), b"{}").unwrap();
        let env_scoop = detect_install_environment_in(&scoop_dir, false, None);
        assert_eq!(env_scoop.install_mode, "scoop");

        // 3. Portable ZIP (no Uninstall.exe)
        let zip_dir = root.join("zip-app");
        core_main(&zip_dir);
        let env_zip = detect_install_environment_in(&zip_dir, false, None);
        assert_eq!(env_zip.install_mode, "portable");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn verify_cached_installer_checks_semver_sha256_and_pe_version() {
        let dir = temp_test_dir("verify");
        let ver = "1.5.0";
        let exe_name = installer_file_name(ver);
        let exe_path = dir.join(&exe_name);
        let sha_path = dir.join(format!("{}.sha256", exe_name));

        let pe_bytes = build_minimal_pe_with_version(1, 5, 0);
        fs::write(&exe_path, &pe_bytes).unwrap();
        let (digest, _) = compute_file_sha256(&exe_path).unwrap();
        fs::write(&sha_path, format!("{}  {}\n", digest, exe_name)).unwrap();

        let verified = verify_cached_installer(&dir, ver, "1.4.0", 512, true).expect("valid installer must pass");
        assert!(verified.starts_with(dir.join("transactions")), "must verify and return private transaction copy");
        assert_ne!(verified, exe_path);

        // Downgrade / same version rejected
        assert!(verify_cached_installer(&dir, ver, "1.5.0", 512, true).is_err());

        // Mismatched authoritative expected_sha256 rejected (even if sidecar matches file)
        assert!(
            verify_cached_installer_with_expected(&dir, ver, "1.4.0", 512, true, Some(&"f".repeat(64)))
                .is_err()
        );
        assert!(
            verify_cached_installer_with_expected(&dir, ver, "1.4.0", 512, true, Some(&digest))
                .is_ok()
        );

        // Tampered hash rejected
        fs::write(&sha_path, format!("{}  {}\n", "0".repeat(64), exe_name)).unwrap();
        assert!(verify_cached_installer(&dir, ver, "1.4.0", 512, true).is_err());

        // B05-02: Missing VS_FIXEDFILEINFO must fail when require_pe = true
        let no_ver_pe = build_minimal_pe_with_version_and_identity(1, 5, 0, false, true);
        fs::write(&exe_path, &no_ver_pe).unwrap();
        let (no_ver_digest, _) = compute_file_sha256(&exe_path).unwrap();
        fs::write(&sha_path, format!("{}  {}\n", no_ver_digest, exe_name)).unwrap();
        assert!(
            verify_cached_installer_with_expected(&dir, ver, "1.4.0", 512, true, Some(&no_ver_digest))
                .is_err()
        );

        // B05-02: Missing GravityBox ProductName identity must fail when require_pe = true
        let no_id_pe = build_minimal_pe_with_version_and_identity(1, 5, 0, true, false);
        fs::write(&exe_path, &no_id_pe).unwrap();
        let (no_id_digest, _) = compute_file_sha256(&exe_path).unwrap();
        fs::write(&sha_path, format!("{}  {}\n", no_id_digest, exe_name)).unwrap();
        assert!(
            verify_cached_installer_with_expected(&dir, ver, "1.4.0", 512, true, Some(&no_id_digest))
                .is_err()
        );

        // Mismatched PE version rejected
        let wrong_pe = build_minimal_pe_with_version(1, 4, 9);
        fs::write(&exe_path, &wrong_pe).unwrap();
        let (wrong_digest, _) = compute_file_sha256(&exe_path).unwrap();
        fs::write(&sha_path, format!("{}  {}\n", wrong_digest, exe_name)).unwrap();
        assert!(verify_cached_installer(&dir, ver, "1.4.0", 512, true).is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn reconcile_post_update_reports_success_and_rollback_and_cleans_obsolete_cache() {
        let root = temp_test_dir("reconcile");
        let state = root.join("state");
        let cache = root.join("cache");
        let install_dir = root.join("app");
        let backup_dir = install_dir.join(".gb-upgrade-backup");
        fs::create_dir_all(&state).unwrap();
        fs::create_dir_all(&cache).unwrap();
        fs::create_dir_all(install_dir.join("resources").join("core").join("dist")).unwrap();
        fs::create_dir_all(&backup_dir).unwrap();
        fs::write(install_dir.join("GravityBox.exe"), b"exe").unwrap();
        fs::write(install_dir.join("resources").join("core").join("dist").join("main.js"), b"//").unwrap();
        fs::write(backup_dir.join("GravityBox.exe"), b"old-exe").unwrap();

        // Obsolete 1.4.0 cached installer should be cleaned; future 1.5.0 preserved
        let old_exe = cache.join(installer_file_name("1.4.0"));
        let new_exe = cache.join(installer_file_name("1.5.0"));
        fs::write(&old_exe, b"old").unwrap();
        fs::write(&new_exe, b"new").unwrap();

        // B05-06: staged_relaunch keeps backup & pending receipts until backend handshake commits
        write_pending_receipt(&state, "1.4.0", "1.5.0", &install_dir.to_string_lossy()).unwrap();
        fs::write(
            state.join("update-last-result.json"),
            r#"{"status":"staged_relaunch","targetVersion":"1.5.0"}"#,
        )
        .unwrap();
        assert!(reconcile_post_update(&state, &cache, "1.5.0").is_none());
        assert!(backup_dir.exists(), "backup must stay intact before backend handshake");
        let committed = commit_post_update_after_backend_ready(&state, &cache, "1.5.0")
            .expect("commit after backend ready should return succeeded notice");
        assert_eq!(committed.status, "succeeded");
        assert!(!backup_dir.exists(), "backup should be removed after backend ready commit");
        assert!(!new_exe.exists(), "installed 1.5.0 cache should be cleaned after commit");

        // Rolled back result notice
        fs::write(&new_exe, b"new").unwrap();
        fs::write(
            state.join("update-last-result.json"),
            r#"{"status":"rolled_back","targetVersion":"1.5.0"}"#,
        )
        .unwrap();
        let notice = reconcile_post_update(&state, &cache, "1.4.0").expect("should report rollback");
        assert_eq!(notice.status, "rolled_back");
        assert_eq!(notice.version, "1.5.0");
        assert!(!old_exe.exists(), "obsolete <= current installer must be removed");
        assert!(new_exe.exists(), "newer installer must remain cached for retry");

        // Success reconciliation once running 1.5.0 with direct pending receipt
        write_pending_receipt(&state, "1.4.0", "1.5.0", &install_dir.to_string_lossy()).unwrap();
        let ok_notice = reconcile_post_update(&state, &cache, "1.5.0").expect("should report success");
        assert_eq!(ok_notice.status, "succeeded");
        assert_eq!(ok_notice.version, "1.5.0");
        assert!(!new_exe.exists(), "installed 1.5.0 cache should be cleaned after upgrade");

        let _ = fs::remove_dir_all(&root);
    }
}
