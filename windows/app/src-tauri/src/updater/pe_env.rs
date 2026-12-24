use super::{is_reparse_point, InstallEnvironment};
use crate::ipc_pipe::{normalize_windows_path, strip_verbatim_prefix};
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PeInstallerMetadata {
    pub version: Option<(u16, u16, u16, u16)>,
    pub has_product_identity: bool,
}

pub(super) fn encode_utf16le_bytes(text: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(text.len() * 2);
    for unit in text.encode_utf16() {
        out.extend_from_slice(&unit.to_le_bytes());
    }
    out
}

fn contains_bytes_subslice(haystack: &[u8], needle: &[u8]) -> bool {
    !needle.is_empty()
        && haystack.len() >= needle.len()
        && haystack.windows(needle.len()).any(|w| w == needle)
}

/// 轻量纯 Rust PE 魔数、`VS_FIXEDFILEINFO` 版本及 `ProductName=GravityBox` 资源扫描：
/// 1) 强校验 DOS `MZ` 头与 `PE\0\0` 签名；
/// 2) 解析 `.rsrc` 节中的 `VS_FIXEDFILEINFO` `(major, minor, patch, build)` 与 UTF-16LE `ProductName`/`GravityBox` 标识。
pub fn inspect_pe_installer_metadata(path: &Path) -> Result<PeInstallerMetadata, String> {
    let mut file = File::open(path).map_err(|e| {
        crate::i18n::tr_err(
            "无法打开安装包进行 PE 校验",
            "Unable to open installer for PE verification",
            e,
        )
    })?;
    let file_len = file
        .metadata()
        .map_err(|e| crate::i18n::tr_err("无法读取安装包元数据", "Unable to read installer metadata", e))?
        .len();
    if file_len < 128 {
        return Err(crate::i18n::tr_s(
            "安装包不是有效的 Windows 可执行文件。",
            "Installer is not a valid Windows executable.",
        ));
    }
    let mut dos = [0u8; 64];
    file.read_exact(&mut dos)
        .map_err(|_| crate::i18n::tr_s("安装包 DOS 头读取失败。", "Failed to read installer DOS header."))?;
    if &dos[0..2] != b"MZ" {
        return Err(crate::i18n::tr_s(
            "安装包缺少有效的 MZ 头，已停止更新。",
            "Installer is missing a valid MZ header; update halted.",
        ));
    }
    let pe_offset = u32::from_le_bytes([dos[60], dos[61], dos[62], dos[63]]) as u64;
    if pe_offset < 64 || pe_offset.saturating_add(24) > file_len {
        return Err(crate::i18n::tr_s(
            "安装包 PE 偏移无效，已停止更新。",
            "Invalid installer PE offset; update halted.",
        ));
    }
    file.seek(SeekFrom::Start(pe_offset))
        .map_err(|_| crate::i18n::tr_s("安装包 PE 头定位失败。", "Failed to seek to installer PE header."))?;
    let mut pe_hdr = [0u8; 24];
    file.read_exact(&mut pe_hdr)
        .map_err(|_| crate::i18n::tr_s("安装包 PE 头读取失败。", "Failed to read installer PE header."))?;
    if &pe_hdr[0..4] != b"PE\0\0" {
        return Err(crate::i18n::tr_s(
            "安装包缺少有效的 PE 签名，已停止更新。",
            "Installer is missing a valid PE signature; update halted.",
        ));
    }

    let num_sections = u16::from_le_bytes([pe_hdr[6], pe_hdr[7]]) as usize;
    let opt_hdr_size = u16::from_le_bytes([pe_hdr[20], pe_hdr[21]]) as u64;
    let sec_table_offset = pe_offset.saturating_add(24).saturating_add(opt_hdr_size);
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
        .map_err(|_| crate::i18n::tr_s("PE 节表定位失败。", "Failed to seek to PE section table."))?;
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

#[cfg(windows)]
fn read_nsis_registry_install_dir() -> Option<PathBuf> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use std::ptr::null_mut;
    use windows_sys::Win32::Foundation::ERROR_SUCCESS;
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER, KEY_QUERY_VALUE, REG_SZ,
    };

    let subkey: Vec<u16> = OsStr::new(r"Software\GravityBox")
        .encode_wide()
        .chain(Some(0))
        .collect();
    let val_name: Vec<u16> = OsStr::new("InstallDir").encode_wide().chain(Some(0)).collect();

    unsafe {
        let mut hkey: HKEY = null_mut();
        if RegOpenKeyExW(HKEY_CURRENT_USER, subkey.as_ptr(), 0, KEY_QUERY_VALUE, &mut hkey) != ERROR_SUCCESS {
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
        if status != ERROR_SUCCESS || reg_type != REG_SZ || !(2..=65536).contains(&byte_len) {
            RegCloseKey(hkey);
            return None;
        }
        let mut buf = vec![0u16; (byte_len as usize).div_ceil(2)];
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
    if !clean_dir
        .join("resources")
        .join("core")
        .join("dist")
        .join("main.js")
        .is_file()
    {
        return portable;
    }

    // Scoop 特征：路径位于 \scoop\apps\gravitybox\ 下或同级存在 manifest.json + install.json
    let lowered_path = clean_dir
        .to_string_lossy()
        .replace('/', "\\")
        .to_ascii_lowercase();
    let is_scoop_path = lowered_path.contains("\\scoop\\apps\\gravitybox\\")
        || lowered_path.ends_with("\\scoop\\apps\\gravitybox");
    let has_scoop_meta =
        clean_dir.join("manifest.json").is_file() && clean_dir.join("install.json").is_file();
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
        if !reg_norm.is_empty() && !reg_norm.eq_ignore_ascii_case(&exe_norm) {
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
