use super::win_impl::{process_integrity_rid, OwnedHandle, TokenUserBuffer, MAX_TOKEN_USER_BYTES};
use super::{zeroize_bytes, PipeError};
use std::ffi::c_void;
use std::fs;
use std::io::Read;
use std::mem::size_of;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
use std::os::windows::io::AsRawHandle;
use std::path::Path;
use std::ptr::null_mut;
use windows_sys::Win32::Foundation::{GetLastError, ERROR_ACCESS_DENIED, ERROR_INSUFFICIENT_BUFFER, HANDLE};
use windows_sys::Win32::Security::{
    EqualSid, GetKernelObjectSecurity, GetLengthSid, GetSecurityDescriptorOwner, GetTokenInformation,
    IsValidSid, TokenOwner, OWNER_SECURITY_INFORMATION, TOKEN_OWNER, TOKEN_QUERY,
};
use windows_sys::Win32::Storage::FileSystem::{
    GetFileAttributesW, GetFileType, GetFinalPathNameByHandleW, GetLongPathNameW,
    FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_OPEN_REPARSE_POINT, FILE_NAME_NORMALIZED, FILE_SHARE_DELETE,
    FILE_SHARE_READ, FILE_SHARE_WRITE, FILE_TYPE_DISK, INVALID_FILE_ATTRIBUTES,
};
use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

const MAX_SECURITY_DESCRIPTOR_BYTES: usize = 64 * 1024;
const SECURITY_MANDATORY_HIGH_RID: u32 = 0x3000;

struct TokenOwnerBuffer {
    buf: Vec<usize>,
    byte_len: usize,
}

impl TokenOwnerBuffer {
    fn from_process(process_handle: HANDLE) -> Result<Self, u32> {
        let mut token_raw: HANDLE = null_mut();
        let ok = unsafe { OpenProcessToken(process_handle, TOKEN_QUERY, &mut token_raw) };
        if ok == 0 {
            return Err(unsafe { GetLastError() });
        }
        let token = OwnedHandle::new(token_raw).ok_or(0u32)?;

        let mut needed: u32 = 0;
        let probe_ok = unsafe { GetTokenInformation(token.0, TokenOwner, null_mut(), 0, &mut needed) };
        if probe_ok != 0 {
            return Err(0);
        }
        let err = unsafe { GetLastError() };
        if err != ERROR_INSUFFICIENT_BUFFER {
            return Err(err);
        }
        let needed_usize = needed as usize;
        if needed_usize < size_of::<TOKEN_OWNER>() || needed_usize > MAX_TOKEN_USER_BYTES {
            return Err(ERROR_INSUFFICIENT_BUFFER);
        }

        let words = needed_usize.div_ceil(size_of::<usize>());
        let mut buf = vec![0usize; words];
        let alloc_bytes = buf.len() * size_of::<usize>();
        let mut actual: u32 = 0;
        let read_ok = unsafe {
            GetTokenInformation(
                token.0,
                TokenOwner,
                buf.as_mut_ptr() as *mut c_void,
                alloc_bytes as u32,
                &mut actual,
            )
        };
        if read_ok == 0 {
            return Err(unsafe { GetLastError() });
        }
        let actual_usize = actual as usize;
        if actual_usize < size_of::<TOKEN_OWNER>() || actual_usize > alloc_bytes {
            return Err(ERROR_INSUFFICIENT_BUFFER);
        }
        Ok(Self {
            buf,
            byte_len: actual_usize,
        })
    }

    fn sid_ptr(&self) -> Option<*mut c_void> {
        if self.byte_len < size_of::<TOKEN_OWNER>() {
            return None;
        }
        let to = unsafe { &*(self.buf.as_ptr() as *const TOKEN_OWNER) };
        let sid = to.Owner;
        if sid.is_null() {
            return None;
        }
        let base = self.buf.as_ptr() as usize;
        let end = base.checked_add(self.byte_len)?;
        let p = sid as usize;
        if p < base || p.checked_add(8)? > end {
            return None;
        }
        if unsafe { IsValidSid(sid) } == 0 {
            return None;
        }
        let sid_len = unsafe { GetLengthSid(sid) } as usize;
        if sid_len < 8 || p.checked_add(sid_len)? > end {
            return None;
        }
        Some(sid)
    }
}

fn verify_file_handle_owned_by_current_user(handle: HANDLE) -> Result<bool, PipeError> {
    let mut needed: u32 = 0;
    let probe_ok =
        unsafe { GetKernelObjectSecurity(handle, OWNER_SECURITY_INFORMATION, null_mut(), 0, &mut needed) };
    if probe_ok != 0 {
        return Ok(false);
    }
    let probe_err = unsafe { GetLastError() };
    if probe_err != ERROR_INSUFFICIENT_BUFFER {
        if probe_err == ERROR_ACCESS_DENIED {
            return Ok(false);
        }
        return Err(PipeError {
            message: crate::i18n::tr_s(
                "无法验证本机服务会话文件属主，已拒绝连接",
                "Unable to verify local service session file owner; connection rejected",
            ),
            retryable: false,
        });
    }
    let needed_usize = needed as usize;
    if needed_usize == 0 || needed_usize > MAX_SECURITY_DESCRIPTOR_BYTES {
        return Ok(false);
    }

    let words = needed_usize.div_ceil(size_of::<usize>());
    let mut sd_buf = vec![0usize; words];
    let alloc_bytes = sd_buf.len() * size_of::<usize>();
    let mut actual: u32 = 0;
    let read_ok = unsafe {
        GetKernelObjectSecurity(
            handle,
            OWNER_SECURITY_INFORMATION,
            sd_buf.as_mut_ptr() as *mut c_void,
            alloc_bytes as u32,
            &mut actual,
        )
    };
    if read_ok == 0 {
        return Ok(false);
    }

    let mut owner_sid: *mut c_void = null_mut();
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

    let self_proc = unsafe { GetCurrentProcess() };
    let self_user = TokenUserBuffer::from_process(self_proc).map_err(|_| PipeError {
        message: crate::i18n::tr_s(
            "无法验证当前用户身份，已拒绝连接",
            "Unable to verify current user identity; connection rejected",
        ),
        retryable: false,
    })?;
    let Some(self_sid) = self_user.sid_ptr() else {
        return Ok(false);
    };
    if unsafe { EqualSid(self_sid, owner_sid) != 0 } {
        return Ok(true);
    }

    // Under elevated Windows sessions (High-IL / UAC admin), files created by the current process
    // receive the token's default `TokenOwner` SID (commonly BUILTIN\Administrators).
    if process_integrity_rid(self_proc).is_some_and(|rid| rid >= SECURITY_MANDATORY_HIGH_RID) {
        if let Ok(self_owner) = TokenOwnerBuffer::from_process(self_proc) {
            if let Some(token_owner_sid) = self_owner.sid_ptr() {
                if unsafe { EqualSid(token_owner_sid, owner_sid) != 0 } {
                    return Ok(true);
                }
            }
        }
    }

    Ok(false)
}

fn to_wide_null(path: &Path) -> Vec<u16> {
    path.as_os_str().encode_wide().chain(Some(0)).collect()
}

fn normalize_local_win_path_for_compare(raw: &str) -> String {
    let mut s = raw.trim().replace('/', "\\");
    if let Some(rest) = s.strip_prefix(r"\\?\") {
        s = rest.to_string();
    } else if let Some(rest) = s.strip_prefix(r"\\.\") {
        s = rest.to_string();
    }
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

fn expand_long_path_without_following_links(target: &Path) -> String {
    let target_w = to_wide_null(target);
    let needed = unsafe { GetLongPathNameW(target_w.as_ptr(), null_mut(), 0) };
    if needed == 0 || needed > 32_768 {
        return target.to_string_lossy().into_owned();
    }
    let mut buf = vec![0u16; needed as usize + 1];
    let written = unsafe { GetLongPathNameW(target_w.as_ptr(), buf.as_mut_ptr(), buf.len() as u32) };
    if written == 0 || written as usize >= buf.len() {
        return target.to_string_lossy().into_owned();
    }
    String::from_utf16_lossy(&buf[..written as usize])
}

fn verify_ancestors_not_reparse_points(session_path: &Path) -> Result<(), PipeError> {
    let mut cur = session_path.parent();
    while let Some(dir) = cur {
        let dir_str = dir.to_string_lossy();
        let trimmed = dir_str.trim_end_matches(['\\', '/']);
        if trimmed.is_empty() || (trimmed.len() == 2 && trimmed.as_bytes().get(1) == Some(&b':')) {
            break;
        }
        let wide = to_wide_null(dir);
        let attrs = unsafe { GetFileAttributesW(wide.as_ptr()) };
        if attrs != INVALID_FILE_ATTRIBUTES && (attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            return Err(PipeError {
                message: crate::i18n::tr_s(
                    "本机服务会话文件目录包含不安全链接，已拒绝连接",
                    "Local service session file directory contains an unsafe link; connection rejected",
                ),
                retryable: false,
            });
        }
        cur = dir.parent();
    }
    Ok(())
}

fn verify_handle_final_path_matches(raw_handle: HANDLE, expected_path: &Path) -> Result<(), PipeError> {
    let needed = unsafe { GetFinalPathNameByHandleW(raw_handle, null_mut(), 0, FILE_NAME_NORMALIZED) };
    if needed == 0 || needed > 32_768 {
        return Err(PipeError {
            message: crate::i18n::tr_s(
                "无法验证本机服务会话文件路径，已拒绝连接",
                "Unable to verify local service session file path; connection rejected",
            ),
            retryable: false,
        });
    }
    let mut buf = vec![0u16; needed as usize + 1];
    let written = unsafe {
        GetFinalPathNameByHandleW(
            raw_handle,
            buf.as_mut_ptr(),
            buf.len() as u32,
            FILE_NAME_NORMALIZED,
        )
    };
    if written == 0 || written as usize >= buf.len() {
        return Err(PipeError {
            message: crate::i18n::tr_s(
                "无法验证本机服务会话文件路径，已拒绝连接",
                "Unable to verify local service session file path; connection rejected",
            ),
            retryable: false,
        });
    }
    let final_raw = String::from_utf16_lossy(&buf[..written as usize]);
    let final_norm = normalize_local_win_path_for_compare(&final_raw);
    let expected_norm = normalize_local_win_path_for_compare(&expected_path.to_string_lossy());
    if final_norm == expected_norm {
        return Ok(());
    }
    let expanded_expected = expand_long_path_without_following_links(expected_path);
    let expanded_norm = normalize_local_win_path_for_compare(&expanded_expected);
    if final_norm == expanded_norm {
        return Ok(());
    }
    Err(PipeError {
        message: crate::i18n::tr_s(
            "本机服务会话文件路径校验不匹配，已拒绝连接",
            "Local service session file path mismatch; connection rejected",
        ),
        retryable: false,
    })
}

/// Single-handle defense-in-depth read for `<stateDir>/ipc-session.json` on Windows:
/// rejects ancestor reparse points, opens with `FILE_FLAG_OPEN_REPARSE_POINT`, verifies the
/// opened handle's normalized final path via `GetFinalPathNameByHandleW`, rejects reparse points /
/// non-disk handles / oversized files / foreign NTFS Owner SIDs, and reads bounded bytes from the same handle.
pub(super) fn read_session_file_checked(
    session_path: &Path,
    max_bytes: u64,
) -> Result<Option<String>, PipeError> {
    verify_ancestors_not_reparse_points(session_path)?;

    let file = match fs::OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(session_path)
    {
        Ok(f) => f,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) if err.kind() == std::io::ErrorKind::PermissionDenied => {
            return Err(PipeError {
                message: crate::i18n::tr_s(
                    "本机服务会话文件权限异常，已拒绝连接",
                    "Local service session file permission error; connection rejected",
                ),
                retryable: false,
            });
        }
        Err(_) => {
            return Err(PipeError {
                message: crate::i18n::tr_s(
                    "无法读取本机服务会话文件",
                    "Unable to read local service session file",
                ),
                retryable: true,
            });
        }
    };

    let raw_handle = file.as_raw_handle() as HANDLE;
    if unsafe { GetFileType(raw_handle) } != FILE_TYPE_DISK {
        return Err(PipeError {
            message: crate::i18n::tr_s(
                "本机服务会话文件异常，已拒绝连接",
                "Invalid local service session file; connection rejected",
            ),
            retryable: false,
        });
    }

    let meta = file.metadata().map_err(|_| PipeError {
        message: crate::i18n::tr_s(
            "无法读取本机服务会话文件",
            "Unable to read local service session file",
        ),
        retryable: true,
    })?;
    if !meta.is_file() || (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
        return Err(PipeError {
            message: crate::i18n::tr_s(
                "本机服务会话文件异常，已拒绝连接",
                "Invalid local service session file; connection rejected",
            ),
            retryable: false,
        });
    }
    verify_handle_final_path_matches(raw_handle, session_path)?;
    if meta.len() > max_bytes {
        return Err(PipeError {
            message: crate::i18n::tr_s(
                "本机服务会话文件超出大小限制，已拒绝连接",
                "Local service session file exceeds size limit; connection rejected",
            ),
            retryable: false,
        });
    }

    if !verify_file_handle_owned_by_current_user(raw_handle)? {
        return Err(PipeError {
            message: crate::i18n::tr_s(
                "本机服务会话文件属主校验失败，已拒绝连接",
                "Local service session file owner verification failed; connection rejected",
            ),
            retryable: false,
        });
    }

    let mut bytes = Vec::with_capacity((meta.len() as usize).min(max_bytes as usize));
    if file
        .take(max_bytes.saturating_add(1))
        .read_to_end(&mut bytes)
        .is_err()
    {
        zeroize_bytes(&mut bytes);
        return Ok(None);
    }
    if bytes.len() as u64 > max_bytes {
        zeroize_bytes(&mut bytes);
        return Err(PipeError {
            message: crate::i18n::tr_s(
                "本机服务会话文件超出大小限制，已拒绝连接",
                "Local service session file exceeds size limit; connection rejected",
            ),
            retryable: false,
        });
    }
    match String::from_utf8(bytes) {
        Ok(s) => Ok(Some(s)),
        Err(err) => {
            let mut bad = err.into_bytes();
            zeroize_bytes(&mut bad);
            Ok(None)
        }
    }
}
