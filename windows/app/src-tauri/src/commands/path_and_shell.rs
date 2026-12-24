use crate::ipc_pipe::{normalize_windows_path, strip_verbatim_prefix};
use std::path::{Path, PathBuf};
#[cfg(windows)]
use std::process::Command;

pub(super) fn resolve_explorer_exe() -> PathBuf {
    let win_dir = std::env::var("SystemRoot")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| std::env::var("WINDIR").ok().filter(|s| !s.trim().is_empty()))
        .unwrap_or_else(|| r"C:\Windows".to_string());
    strip_verbatim_prefix(Path::new(win_dir.trim())).join("explorer.exe")
}

pub(super) fn normalized_path_is_within(candidate_norm: &str, base_norm: &str) -> bool {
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

pub(super) fn canonicalize_with_missing_tail(path: &Path) -> Option<PathBuf> {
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

pub(super) fn is_path_within_state_dir(target: &Path, state_dir: &Path) -> bool {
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

pub(super) fn is_safe_local_windows_path(raw: &str) -> Option<PathBuf> {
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

pub(super) fn validate_dir_path(raw: &str) -> Result<PathBuf, String> {
    let p = is_safe_local_windows_path(raw)
        .ok_or_else(|| crate::i18n::tr_s("无效的目录路径", "Invalid directory path"))?;
    if !p.is_dir() {
        return Err(crate::i18n::tr_err(
            "目标不是有效目录",
            "Target is not a valid directory",
            p.display(),
        ));
    }
    Ok(p)
}

pub(super) fn validate_export_save_path(
    raw: &str,
    state_dir: &Path,
    expected_ext: &str,
) -> Result<PathBuf, String> {
    let p = is_safe_local_windows_path(raw)
        .ok_or_else(|| crate::i18n::tr_s("保存路径无效", "Invalid save path"))?;
    if let Some(canon) = canonicalize_with_missing_tail(&p) {
        let canon_str = canon.to_string_lossy();
        if is_safe_local_windows_path(&canon_str).is_none() {
            return Err(crate::i18n::tr_s(
                "保存路径解析后非本地磁盘路径，已拒绝",
                "Save path resolves outside local disks and was rejected",
            ));
        }
    }
    if is_path_within_state_dir(&p, state_dir) {
        return Err(crate::i18n::tr_s(
            "不允许将导出文件覆盖写入 GravityBox 数据目录内部",
            "Exporting inside the GravityBox data directory is not allowed",
        ));
    }
    let ext_ok = p
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.eq_ignore_ascii_case(expected_ext))
        .unwrap_or(false);
    if !ext_ok {
        return Err(if crate::i18n::is_english() {
            format!("Only .{} files can be saved", expected_ext)
        } else {
            format!("仅允许保存为 .{} 文件", expected_ext)
        });
    }
    if let Ok(meta) = std::fs::symlink_metadata(&p) {
        if meta.file_type().is_symlink() || meta.is_dir() {
            return Err(crate::i18n::tr_s(
                "目标路径不允许覆盖目录或符号链接",
                "Target path cannot overwrite a directory or symbolic link",
            ));
        }
    }
    Ok(p)
}

pub(super) fn validate_json_save_path(raw: &str, state_dir: &Path) -> Result<PathBuf, String> {
    validate_export_save_path(raw, state_dir, "json")
}

pub(super) fn open_folder_sync(path: &str) -> Result<(), String> {
    let p = validate_dir_path(path)?;
    #[cfg(windows)]
    {
        Command::new(resolve_explorer_exe())
            .arg(&p)
            .spawn()
            .map_err(|e| crate::i18n::tr_err("无法打开资源管理器", "Unable to open File Explorer", e))?;
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = p;
        Err("Unsupported platform".to_string())
    }
}

pub(super) fn reveal_in_explorer_sync(path: &str) -> Result<(), String> {
    let p = is_safe_local_windows_path(path)
        .ok_or_else(|| crate::i18n::tr_s("无效的文件或目录路径", "Invalid file or directory path"))?;
    if !p.exists() {
        if let Some(parent) = p.parent() {
            if parent.is_dir() {
                return open_folder_sync(&parent.to_string_lossy());
            }
        }
        return Err(crate::i18n::tr_err(
            "路径不存在",
            "Path does not exist",
            p.display(),
        ));
    }
    #[cfg(windows)]
    {
        let explorer = resolve_explorer_exe();
        if p.is_file() {
            use std::os::windows::process::CommandExt;
            let raw = format!("/select,\"{}\"", p.display());
            Command::new(&explorer).raw_arg(raw).spawn().map_err(|e| {
                crate::i18n::tr_err(
                    "无法在资源管理器中定位文件",
                    "Unable to reveal file in File Explorer",
                    e,
                )
            })?;
            Ok(())
        } else if p.is_dir() {
            Command::new(&explorer)
                .arg(&p)
                .spawn()
                .map_err(|e| crate::i18n::tr_err("无法打开目录", "Unable to open folder", e))?;
            Ok(())
        } else {
            Err(crate::i18n::tr_err(
                "路径不是有效文件或目录",
                "Path is not a valid file or directory",
                p.display(),
            ))
        }
    }
    #[cfg(not(windows))]
    {
        Err("Unsupported platform".to_string())
    }
}

pub(super) fn open_recycle_bin_sync() -> Result<(), String> {
    #[cfg(windows)]
    {
        Command::new(resolve_explorer_exe())
            .arg("shell:RecycleBinFolder")
            .spawn()
            .map_err(|e| crate::i18n::tr_err("无法打开回收站", "Unable to open Recycle Bin", e))?;
        Ok(())
    }
    #[cfg(not(windows))]
    {
        Err("Unsupported platform".to_string())
    }
}

pub(super) fn sanitize_query_token(raw: &str, max_len: usize) -> String {
    raw.trim()
        .chars()
        .filter(|c| !c.is_control())
        .take(max_len)
        .collect()
}

pub(super) fn percent_encode_query_component(raw: &str) -> String {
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

pub(super) fn compute_annual_window_logical_size(screen_logical_h: f64) -> (f64, f64) {
    let target_h = (screen_logical_h * 0.86).clamp(640.0, 840.0).floor();
    // Top bar (42) + progress bar (14) + bottom inset (14) = 70px chrome overhead
    let poster_h = (target_h - 70.0).max(540.0);
    let poster_w = (poster_h * (3.0 / 4.0)).floor();
    // Reserve outer left/right nav gutters (34px + 8px gap each side) + 14px window padding so arrows never cover poster text
    let target_w = (poster_w + 112.0).max(540.0);
    (target_w, target_h)
}
