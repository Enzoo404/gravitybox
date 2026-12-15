use std::ffi::c_void;
use std::path::Path;
use std::ptr;

use serde::Serialize;
use windows_sys::Win32::Foundation::{
    ERROR_ACCESS_DENIED, ERROR_FILE_NOT_FOUND, ERROR_INSUFFICIENT_BUFFER, ERROR_PATH_NOT_FOUND,
    GetLastError,
};
use windows_sys::Win32::Security::{
    EqualSid, GetKernelObjectSecurity, GetSecurityDescriptorOwner, IsValidSid,
    OWNER_SECURITY_INFORMATION,
};
use windows_sys::Win32::Storage::FileSystem::{
    BY_HANDLE_FILE_INFORMATION, CreateFileW, FILE_ATTRIBUTE_DIRECTORY,
    FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
    FILE_NAME_NORMALIZED, FILE_READ_ATTRIBUTES, FILE_READ_DATA, FILE_SHARE_DELETE,
    FILE_SHARE_READ, FILE_SHARE_WRITE, FILE_TYPE_DISK, GetFileAttributesW,
    GetFileInformationByHandle, GetFileType, GetFinalPathNameByHandleW, GetLongPathNameW,
    INVALID_FILE_ATTRIBUTES, OPEN_EXISTING, READ_CONTROL, ReadFile,
};

use crate::error::HelperError;
use crate::util::{OwnedHandle, TokenOwnerBuffer, TokenUserBuffer, to_wide_null, zeroize_bytes};

const MAX_SECURITY_DESCRIPTOR_BYTES: usize = 64 * 1024;
const MAX_SAFE_READ_BYTES: usize = 16 * 1024 * 1024;

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CheckFileOwnerResponse {
    pub ok: bool,
    pub owned_by_current_user: bool,
    pub is_reparse_point: bool,
    pub reason: Option<String>,
}

/// Sensitive response for `read-safe-file`: omits `Debug` and zeroizes `content_base64` on Drop.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadSafeFileResponse {
    pub ok: bool,
    pub content_base64: String,
    pub byte_length: usize,
}

impl Drop for ReadSafeFileResponse {
    fn drop(&mut self) {
        if !self.content_base64.is_empty() {
            let mut bytes = std::mem::take(&mut self.content_base64).into_bytes();
            zeroize_bytes(&mut bytes);
        }
    }
}

fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3F) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((n >> 6) & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(n & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

/// Walk every ancestor directory above `target` (stopping at drive root) and reject any reparse point
/// (symlink or junction) so an attacker cannot redirect a directory segment.
fn verify_ancestors_no_reparse_point(target: &str) -> Result<(), HelperError> {
    let mut cur = Path::new(target).parent();
    while let Some(dir) = cur {
        let dir_str = dir.to_string_lossy();
        // Stop at drive root like `C:\` or empty
        if dir_str.is_empty() || (dir_str.len() <= 3 && dir_str.as_bytes().get(1) == Some(&b':')) {
            break;
        }
        let dir_w = to_wide_null(&dir_str);
        let attrs = unsafe { GetFileAttributesW(dir_w.as_ptr()) };
        if attrs == INVALID_FILE_ATTRIBUTES {
            return Err(HelperError::new(
                "UNSAFE_FILE",
                "failed to inspect ancestor directory attributes",
            ));
        }
        if (attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            return Err(HelperError::new(
                "UNSAFE_FILE",
                "ancestor directory is a reparse point",
            ));
        }
        if (attrs & FILE_ATTRIBUTE_DIRECTORY) == 0 {
            return Err(HelperError::new(
                "UNSAFE_FILE",
                "ancestor path segment is not a directory",
            ));
        }
        cur = dir.parent();
    }
    Ok(())
}

fn normalize_local_win_path_for_compare(raw: &str) -> String {
    let mut s = raw.trim().replace('/', "\\");
    if let Some(stripped) = s.strip_prefix("\\\\?\\") {
        s = stripped.to_string();
    }
    // Collapse redundant backslashes while preserving drive prefix like `C:\`
    let mut out = String::with_capacity(s.len());
    let mut prev_slash = false;
    for ch in s.chars() {
        if ch == '\\' {
            if !prev_slash {
                out.push('\\');
                prev_slash = true;
            }
        } else {
            out.push(ch);
            prev_slash = false;
        }
    }
    // Drop standalone `.` segments (e.g. `C:\a\.\b` -> `C:\a\b`)
    let mut parts: Vec<&str> = Vec::new();
    for (idx, seg) in out.split('\\').enumerate() {
        if idx > 0 && seg == "." {
            continue;
        }
        parts.push(seg);
    }
    let mut normalized = parts.join("\\");
    while normalized.len() > 3 && normalized.ends_with('\\') {
        normalized.pop();
    }
    if normalized.len() == 2 && normalized.as_bytes().get(1) == Some(&b':') {
        normalized.push('\\');
    }
    normalized.to_lowercase()
}

fn expand_long_path_without_following_links(target: &str) -> String {
    let target_w = to_wide_null(target);
    let needed = unsafe { GetLongPathNameW(target_w.as_ptr(), ptr::null_mut(), 0) };
    if needed == 0 || needed > 32_768 {
        return target.to_string();
    }
    let mut buf = vec![0u16; needed as usize + 1];
    let written = unsafe { GetLongPathNameW(target_w.as_ptr(), buf.as_mut_ptr(), buf.len() as u32) };
    if written == 0 || written as usize >= buf.len() {
        return target.to_string();
    }
    String::from_utf16_lossy(&buf[..written as usize])
}

/// Post-open verification: resolve the exact opened handle's normalized path via `GetFinalPathNameByHandleW`
/// and assert it matches the requested local path (with 8.3 short-name expansion only), closing any TOCTOU
/// window where an ancestor directory was swapped for a junction/symlink before `CreateFileW`.
fn verify_handle_final_path_matches(handle: &OwnedHandle, expected_path: &str) -> Result<(), HelperError> {
    let needed = unsafe {
        GetFinalPathNameByHandleW(handle.as_raw(), ptr::null_mut(), 0, FILE_NAME_NORMALIZED)
    };
    if needed == 0 || needed > 32_768 {
        let err = unsafe { GetLastError() };
        return Err(HelperError::win32("GetFinalPathNameByHandleW", err));
    }
    let mut buf = vec![0u16; needed as usize + 1];
    let written = unsafe {
        GetFinalPathNameByHandleW(
            handle.as_raw(),
            buf.as_mut_ptr(),
            buf.len() as u32,
            FILE_NAME_NORMALIZED,
        )
    };
    if written == 0 || written as usize >= buf.len() {
        let err = unsafe { GetLastError() };
        return Err(HelperError::win32("GetFinalPathNameByHandleW", err));
    }
    let final_raw = String::from_utf16_lossy(&buf[..written as usize]);
    let final_norm = normalize_local_win_path_for_compare(&final_raw);
    let expected_norm = normalize_local_win_path_for_compare(expected_path);
    if final_norm == expected_norm {
        return Ok(());
    }
    let expanded_expected = expand_long_path_without_following_links(expected_path);
    let expanded_norm = normalize_local_win_path_for_compare(&expanded_expected);
    if final_norm == expanded_norm {
        return Ok(());
    }
    Err(HelperError::new(
        "UNSAFE_FILE",
        "resolved handle path diverges from target path (possible ancestor reparse point)",
    ))
}

fn verify_handle_owned_by_current_user(handle: &OwnedHandle) -> Result<bool, HelperError> {
    let mut needed: u32 = 0;
    let probe_ok = unsafe {
        GetKernelObjectSecurity(
            handle.as_raw(),
            OWNER_SECURITY_INFORMATION,
            ptr::null_mut(),
            0,
            &mut needed,
        )
    };
    if probe_ok != 0 {
        return Err(HelperError::new(
            "WIN32_ERROR",
            "GetKernelObjectSecurity unexpectedly succeeded with zero-length buffer",
        ));
    }
    let probe_err = unsafe { GetLastError() };
    if probe_err != ERROR_INSUFFICIENT_BUFFER {
        if probe_err == ERROR_ACCESS_DENIED {
            return Ok(false);
        }
        return Err(HelperError::win32("GetKernelObjectSecurity(probe)", probe_err));
    }

    let needed_usize = needed as usize;
    if needed_usize == 0 || needed_usize > MAX_SECURITY_DESCRIPTOR_BYTES {
        return Err(HelperError::new(
            "WIN32_ERROR",
            "security descriptor size out of allowed bounds",
        ));
    }

    let words = needed_usize.div_ceil(std::mem::size_of::<usize>());
    let mut sd_buf = vec![0usize; words];
    let alloc_bytes = sd_buf.len() * std::mem::size_of::<usize>();
    let mut actual: u32 = 0;
    let read_ok = unsafe {
        GetKernelObjectSecurity(
            handle.as_raw(),
            OWNER_SECURITY_INFORMATION,
            sd_buf.as_mut_ptr() as *mut c_void,
            alloc_bytes as u32,
            &mut actual,
        )
    };
    if read_ok == 0 {
        let err = unsafe { GetLastError() };
        return Err(HelperError::win32("GetKernelObjectSecurity", err));
    }

    let mut owner_sid: *mut c_void = ptr::null_mut();
    let mut owner_defaulted: i32 = 0;
    let owner_ok = unsafe {
        GetSecurityDescriptorOwner(
            sd_buf.as_mut_ptr() as *mut c_void,
            &mut owner_sid,
            &mut owner_defaulted,
        )
    };
    if owner_ok == 0 || owner_sid.is_null() || unsafe { IsValidSid(owner_sid) } == 0 {
        return Ok(false);
    }

    let self_user = TokenUserBuffer::from_current_process()
        .map_err(|err| HelperError::win32("GetTokenInformation(self)", err))?;
    let self_sid = self_user
        .sid_ptr()
        .ok_or_else(|| HelperError::new("WIN32_ERROR", "failed to resolve current user SID"))?;

    if unsafe { EqualSid(self_sid, owner_sid) != 0 } {
        return Ok(true);
    }

    // In elevated Windows sessions (e.g. UAC admin), files created by the current process are
    // stamped with the process token's default `TokenOwner` SID (commonly BUILTIN\Administrators)
    // instead of `TokenUser`. For standard non-elevated users, `TokenOwner == TokenUser`.
    if let Ok(self_owner) = TokenOwnerBuffer::from_current_process() {
        if let Some(token_owner_sid) = self_owner.sid_ptr() {
            if unsafe { EqualSid(token_owner_sid, owner_sid) != 0 } {
                return Ok(true);
            }
        }
    }

    Ok(false)
}

/// Validate that `target` is a canonical-form local drive absolute path (e.g. `C:\dir\file.json`),
/// rejecting relative paths, drive-relative paths (`C:foo`), UNC/device paths (`\\...`), `..` segments,
/// and NTFS Alternate Data Streams (`:` after drive prefix).
fn validate_local_drive_file_path(target: &str) -> Result<(), HelperError> {
    let bytes = target.as_bytes();
    if bytes.len() < 4
        || !bytes[0].is_ascii_alphabetic()
        || bytes[1] != b':'
        || (bytes[2] != b'\\' && bytes[2] != b'/')
    {
        return Err(HelperError::new(
            "UNSAFE_FILE",
            "path must be a local drive absolute path",
        ));
    }
    if target[2..].contains(':') {
        return Err(HelperError::new(
            "UNSAFE_FILE",
            "path must not reference an alternate data stream",
        ));
    }
    for segment in target[3..].split(['\\', '/']) {
        if segment == ".." {
            return Err(HelperError::new(
                "UNSAFE_FILE",
                "path must not contain parent traversal segments",
            ));
        }
    }
    Ok(())
}

/// P1-02: Verify ancestors have no reparse points, open the leaf file with `FILE_FLAG_OPEN_REPARSE_POINT`,
/// verify regular file + current-user Owner SID + size limit on that exact handle, and read its bytes
/// from that exact handle (eliminating Windows two-handle TOCTOU).
pub fn read_safe_file(path: &str, max_bytes: usize) -> Result<ReadSafeFileResponse, HelperError> {
    let trimmed = path.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err(HelperError::invalid_args(
            "path must be non-empty and contain no NUL characters",
        ));
    }
    validate_local_drive_file_path(trimmed)?;
    verify_ancestors_no_reparse_point(trimmed)?;
    if max_bytes == 0 || max_bytes > MAX_SAFE_READ_BYTES {
        return Err(HelperError::invalid_args(
            "max-bytes must be between 1 and 16777216",
        ));
    }

    let path_w = to_wide_null(trimmed);
    let raw = unsafe {
        CreateFileW(
            path_w.as_ptr(),
            FILE_READ_DATA | READ_CONTROL | FILE_READ_ATTRIBUTES,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            ptr::null(),
            OPEN_EXISTING,
            FILE_FLAG_OPEN_REPARSE_POINT,
            ptr::null_mut(),
        )
    };
    let Some(handle) = OwnedHandle::new(raw) else {
        let err = unsafe { GetLastError() };
        if err == ERROR_FILE_NOT_FOUND || err == ERROR_PATH_NOT_FOUND {
            return Err(HelperError::new("NOT_FOUND", "file not found"));
        }
        if err == ERROR_ACCESS_DENIED {
            return Err(HelperError::new("UNSAFE_FILE", "access denied opening file"));
        }
        return Err(HelperError::win32("CreateFileW", err));
    };

    if unsafe { GetFileType(handle.as_raw()) } != FILE_TYPE_DISK {
        return Err(HelperError::new(
            "UNSAFE_FILE",
            "target handle is not a regular disk file",
        ));
    }

    let mut file_info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    if unsafe { GetFileInformationByHandle(handle.as_raw(), &mut file_info) } == 0 {
        let err = unsafe { GetLastError() };
        return Err(HelperError::win32("GetFileInformationByHandle", err));
    }
    if (file_info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0
        || (file_info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0
    {
        return Err(HelperError::new(
            "UNSAFE_FILE",
            "target is a reparse point or directory",
        ));
    }
    verify_handle_final_path_matches(&handle, trimmed)?;
    let file_size = ((file_info.nFileSizeHigh as u64) << 32) | (file_info.nFileSizeLow as u64);
    if file_size > max_bytes as u64 {
        return Err(HelperError::new("FILE_TOO_LARGE", "file exceeds maxBytes limit"));
    }

    if !verify_handle_owned_by_current_user(&handle)? {
        return Err(HelperError::new(
            "UNSAFE_FILE",
            "file is not owned by the current Windows user",
        ));
    }

    let mut content = Vec::with_capacity((file_size as usize).min(max_bytes));
    let mut chunk = vec![0u8; 65_536];
    loop {
        let remaining_allowance = max_bytes.saturating_add(1).saturating_sub(content.len());
        let to_read = chunk.len().min(remaining_allowance) as u32;
        let mut bytes_read: u32 = 0;
        let ok = unsafe {
            ReadFile(
                handle.as_raw(),
                chunk.as_mut_ptr(),
                to_read,
                &mut bytes_read,
                ptr::null_mut(),
            )
        };
        if ok == 0 {
            let err = unsafe { GetLastError() };
            zeroize_bytes(&mut chunk);
            zeroize_bytes(&mut content);
            return Err(HelperError::win32("ReadFile", err));
        }
        if bytes_read == 0 {
            break;
        }
        let n = (bytes_read as usize).min(chunk.len());
        content.extend_from_slice(&chunk[..n]);
        if content.len() > max_bytes {
            zeroize_bytes(&mut chunk);
            zeroize_bytes(&mut content);
            return Err(HelperError::new("FILE_TOO_LARGE", "file exceeds maxBytes limit"));
        }
    }
    zeroize_bytes(&mut chunk);

    let byte_length = content.len();
    let content_base64 = base64_encode(&content);
    zeroize_bytes(&mut content);
    Ok(ReadSafeFileResponse {
        ok: true,
        content_base64,
        byte_length,
    })
}

/// Inspect a local file or directory handle without following reparse points (symlinks/junctions)
/// and verify that its NTFS Owner SID matches the current process user SID.
pub fn check_file_owner(path: &str) -> Result<CheckFileOwnerResponse, HelperError> {
    let trimmed = path.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err(HelperError::invalid_args(
            "path must be non-empty and contain no NUL characters",
        ));
    }
    validate_local_drive_file_path(trimmed)?;
    verify_ancestors_no_reparse_point(trimmed)?;

    let path_w = to_wide_null(trimmed);
    let flags = FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS;
    let raw = unsafe {
        CreateFileW(
            path_w.as_ptr(),
            READ_CONTROL | FILE_READ_ATTRIBUTES,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            ptr::null(),
            OPEN_EXISTING,
            flags,
            ptr::null_mut(),
        )
    };
    let Some(handle) = OwnedHandle::new(raw) else {
        let err = unsafe { GetLastError() };
        if err == ERROR_FILE_NOT_FOUND || err == ERROR_PATH_NOT_FOUND {
            return Ok(CheckFileOwnerResponse {
                ok: true,
                owned_by_current_user: false,
                is_reparse_point: false,
                reason: Some("not_found".to_string()),
            });
        }
        if err == ERROR_ACCESS_DENIED {
            return Ok(CheckFileOwnerResponse {
                ok: true,
                owned_by_current_user: false,
                is_reparse_point: false,
                reason: Some("access_denied".to_string()),
            });
        }
        return Err(HelperError::win32("CreateFileW", err));
    };

    if unsafe { GetFileType(handle.as_raw()) } != FILE_TYPE_DISK {
        return Err(HelperError::new(
            "UNSAFE_FILE",
            "target handle is not a regular disk file",
        ));
    }

    let mut file_info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    let info_ok = unsafe { GetFileInformationByHandle(handle.as_raw(), &mut file_info) };
    if info_ok == 0 {
        let err = unsafe { GetLastError() };
        return Err(HelperError::win32("GetFileInformationByHandle", err));
    }
    if (file_info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
        return Ok(CheckFileOwnerResponse {
            ok: true,
            owned_by_current_user: false,
            is_reparse_point: true,
            reason: Some("reparse_point".to_string()),
        });
    }
    verify_handle_final_path_matches(&handle, trimmed)?;

    let same_owner = verify_handle_owned_by_current_user(&handle)?;
    Ok(CheckFileOwnerResponse {
        ok: true,
        owned_by_current_user: same_owner,
        is_reparse_point: false,
        reason: if same_owner {
            None
        } else {
            Some("owner_mismatch".to_string())
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn rejects_empty_and_nul_paths() {
        assert_eq!(check_file_owner("").unwrap_err().code, "INVALID_ARGS");
        assert_eq!(check_file_owner("   ").unwrap_err().code, "INVALID_ARGS");
        assert_eq!(
            check_file_owner("C:\\foo\0bar").unwrap_err().code,
            "INVALID_ARGS"
        );
    }

    #[test]
    fn verifies_newly_created_temp_file_owned_by_current_user() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().join(format!(
            "gb-owner-test-{}-{nanos}.json",
            std::process::id()
        ));
        std::fs::write(&path, b"{}").expect("write temp file");
        let res = check_file_owner(&path.to_string_lossy()).expect("check_file_owner");
        let _ = std::fs::remove_file(&path);
        assert!(res.ok);
        assert!(res.owned_by_current_user);
        assert!(!res.is_reparse_point);
        assert!(res.reason.is_none());
    }

    #[test]
    fn read_safe_file_reads_newly_created_temp_file() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().join(format!(
            "gb-safe-read-test-{}-{nanos}.json",
            std::process::id()
        ));
        let payload = br#"{"hello":"world"}"#;
        std::fs::write(&path, payload).expect("write temp file");
        let res = read_safe_file(&path.to_string_lossy(), 1024).expect("read_safe_file");
        let _ = std::fs::remove_file(&path);
        assert!(res.ok);
        assert_eq!(res.byte_length, payload.len());
        assert_eq!(res.content_base64, base64_encode(payload));
    }
}
