use crate::error::HelperError;
use crate::process::inspect::classify_app_process_role;
use crate::util::{
    has_absolute_local_drive_prefix, has_parent_dir_segment, is_verbatim_unc_path,
    normalize_win_path, path_file_name_lower, path_matches_prefix,
};
use std::collections::HashMap;

pub(super) fn is_drive_root_normalized(norm: &str) -> bool {
    let bytes = norm.as_bytes();
    bytes.len() <= 3 && bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

/// Strictly validate a `--prefix` passed to `app-graceful-close`:
/// - Rejects empty/whitespace, NUL, wildcards (`*`/`?`), relative paths, `..` traversal segments,
///   UNC/device paths (including case-insensitive `\\?\UNC\`), drive roots (`C:\`), and
///   `%SystemRoot%` / `WINDIR` / `C:\Windows` and all of their subdirectories.
pub(crate) fn validate_close_prefix(prefix: &str) -> Result<String, HelperError> {
    if prefix.trim().is_empty() {
        return Err(HelperError::invalid_args(
            "app-graceful-close --prefix must be non-empty",
        ));
    }
    if prefix.contains('\0') {
        return Err(HelperError::invalid_args(
            "app-graceful-close --prefix must not contain NUL characters",
        ));
    }
    if is_verbatim_unc_path(prefix) {
        return Err(HelperError::invalid_args(
            "app-graceful-close --prefix must not be a UNC path",
        ));
    }

    let cleaned = prefix.strip_prefix(r"\\?\").unwrap_or(prefix);
    if cleaned.contains('*') || cleaned.contains('?') {
        return Err(HelperError::invalid_args(
            "app-graceful-close --prefix must not contain wildcard characters ('*' or '?')",
        ));
    }
    if cleaned.starts_with(r"\\") || cleaned.starts_with("//") {
        return Err(HelperError::invalid_args(
            "app-graceful-close --prefix must not be a UNC or device path",
        ));
    }
    if !has_absolute_local_drive_prefix(cleaned) {
        return Err(HelperError::invalid_args(
            "app-graceful-close --prefix must be an absolute local drive path (e.g. C:\\...)",
        ));
    }
    if has_parent_dir_segment(cleaned) {
        return Err(HelperError::invalid_args(
            "app-graceful-close --prefix must not contain '..' parent directory segments",
        ));
    }

    let normalized = normalize_win_path(cleaned);
    if normalized.is_empty() || is_drive_root_normalized(&normalized) {
        return Err(HelperError::invalid_args(
            "app-graceful-close --prefix must not target a drive root",
        ));
    }

    let protected_roots = [
        std::env::var("SystemRoot").ok(),
        std::env::var("WINDIR").ok(),
        Some(r"C:\Windows".to_string()),
    ];
    for root in protected_roots.into_iter().flatten() {
        let trimmed = root.trim();
        if !trimmed.is_empty() && path_matches_prefix(&normalized, trimmed) {
            return Err(HelperError::invalid_args(
                "app-graceful-close --prefix must not target the Windows system directory",
            ));
        }
    }

    Ok(normalized)
}

pub(super) fn is_terminable_antigravity_role(role: &str, include_detached_daemons: bool) -> bool {
    role == "ui" || (include_detached_daemons && role == "detached_daemon")
}

pub(super) fn should_include_process_for_close(
    pid: u32,
    exe_path: &str,
    cmd_line: &str,
    has_vm_read: bool,
    parent_map: &HashMap<u32, u32>,
    exe_name_map: &HashMap<u32, String>,
    include_detached_daemons: bool,
) -> bool {
    let exe_lower = path_file_name_lower(exe_path);
    if exe_lower == "chrome_crashpad_handler.exe" {
        return false;
    }
    if !has_vm_read
        && !exe_lower.starts_with("antigravity")
        && !(include_detached_daemons && exe_lower.starts_with("language_server"))
    {
        // Without VM_READ we cannot verify whether a non-Antigravity executable (e.g., sidecar/node)
        // belongs to the UI process tree or is a detached daemon; conservatively exclude it unless
        // it is an explicitly confirmed language_server daemon.
        return false;
    }
    let role = classify_app_process_role(pid, exe_path, cmd_line, parent_map, exe_name_map);
    is_terminable_antigravity_role(&role, include_detached_daemons)
}
