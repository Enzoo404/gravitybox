use super::*;
use std::ffi::{c_void, OsStr};
use std::mem::size_of;
use std::os::windows::ffi::OsStrExt;
use std::ptr::{null, null_mut};
use windows_sys::Win32::Foundation::{
    CloseHandle, GetLastError, ERROR_ACCESS_DENIED, ERROR_BROKEN_PIPE, ERROR_FILE_NOT_FOUND,
    ERROR_INSUFFICIENT_BUFFER, ERROR_IO_PENDING, ERROR_MORE_DATA, ERROR_PATH_NOT_FOUND, ERROR_PIPE_BUSY,
    GENERIC_READ, GENERIC_WRITE, HANDLE, INVALID_HANDLE_VALUE, WAIT_OBJECT_0, WAIT_TIMEOUT,
};
use windows_sys::Win32::Security::{
    EqualSid, GetLengthSid, GetSidSubAuthority, GetSidSubAuthorityCount, GetTokenInformation, IsValidSid,
    TokenIntegrityLevel, TokenUser, TOKEN_MANDATORY_LABEL, TOKEN_QUERY, TOKEN_USER,
};
use windows_sys::Win32::Storage::FileSystem::{
    CreateFileW, ReadFile, WriteFile, FILE_FLAG_OVERLAPPED, OPEN_EXISTING, SECURITY_IDENTIFICATION,
    SECURITY_SQOS_PRESENT,
};
use windows_sys::Win32::System::Pipes::{GetNamedPipeServerProcessId, WaitNamedPipeW};
use windows_sys::Win32::System::Threading::{
    CreateEventW, GetCurrentProcess, OpenProcess, OpenProcessToken, QueryFullProcessImageNameW, ResetEvent,
    WaitForSingleObject, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows_sys::Win32::System::IO::{CancelIo, GetOverlappedResult, OVERLAPPED};

const MAX_TOKEN_USER_BYTES: usize = 64 * 1024;

pub(super) struct OwnedHandle(pub(super) HANDLE);

impl OwnedHandle {
    pub(super) fn new(raw: HANDLE) -> Option<Self> {
        if raw.is_null() || raw == INVALID_HANDLE_VALUE {
            None
        } else {
            Some(Self(raw))
        }
    }
}

impl Drop for OwnedHandle {
    fn drop(&mut self) {
        if !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE {
            unsafe {
                CloseHandle(self.0);
            }
        }
    }
}

struct TokenUserBuffer {
    buf: Vec<usize>,
    byte_len: usize,
}

impl TokenUserBuffer {
    fn from_process(process_handle: HANDLE) -> Result<Self, u32> {
        let mut token_raw: HANDLE = null_mut();
        let ok = unsafe { OpenProcessToken(process_handle, TOKEN_QUERY, &mut token_raw) };
        if ok == 0 {
            return Err(unsafe { GetLastError() });
        }
        let token = OwnedHandle::new(token_raw).ok_or(0u32)?;

        let mut needed: u32 = 0;
        let probe_ok = unsafe { GetTokenInformation(token.0, TokenUser, null_mut(), 0, &mut needed) };
        if probe_ok != 0 {
            return Err(0);
        }
        let err = unsafe { GetLastError() };
        if err != ERROR_INSUFFICIENT_BUFFER {
            return Err(err);
        }
        let needed_usize = needed as usize;
        if needed_usize < size_of::<TOKEN_USER>() || needed_usize > MAX_TOKEN_USER_BYTES {
            return Err(ERROR_INSUFFICIENT_BUFFER);
        }

        let words = needed_usize.div_ceil(size_of::<usize>());
        let mut buf = vec![0usize; words];
        let alloc_bytes = buf.len() * size_of::<usize>();
        let mut actual: u32 = 0;
        let read_ok = unsafe {
            GetTokenInformation(
                token.0,
                TokenUser,
                buf.as_mut_ptr() as *mut c_void,
                alloc_bytes as u32,
                &mut actual,
            )
        };
        if read_ok == 0 {
            return Err(unsafe { GetLastError() });
        }
        let actual_usize = actual as usize;
        if actual_usize < size_of::<TOKEN_USER>() || actual_usize > alloc_bytes {
            return Err(ERROR_INSUFFICIENT_BUFFER);
        }
        Ok(Self {
            buf,
            byte_len: actual_usize,
        })
    }

    fn sid_ptr(&self) -> Option<*mut c_void> {
        if self.byte_len < size_of::<TOKEN_USER>() {
            return None;
        }
        let tu = unsafe { &*(self.buf.as_ptr() as *const TOKEN_USER) };
        let sid = tu.User.Sid;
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

fn process_integrity_rid(process_handle: HANDLE) -> Option<u32> {
    let mut token_raw: HANDLE = null_mut();
    let ok = unsafe { OpenProcessToken(process_handle, TOKEN_QUERY, &mut token_raw) };
    if ok == 0 {
        return None;
    }
    let token = OwnedHandle::new(token_raw)?;

    let mut needed: u32 = 0;
    let probe_ok = unsafe { GetTokenInformation(token.0, TokenIntegrityLevel, null_mut(), 0, &mut needed) };
    if probe_ok != 0 || unsafe { GetLastError() } != ERROR_INSUFFICIENT_BUFFER {
        return None;
    }
    let needed_usize = needed as usize;
    if needed_usize < size_of::<TOKEN_MANDATORY_LABEL>() || needed_usize > MAX_TOKEN_USER_BYTES {
        return None;
    }

    let words = needed_usize.div_ceil(size_of::<usize>());
    let mut buf = vec![0usize; words];
    let alloc_bytes = buf.len() * size_of::<usize>();
    let mut actual: u32 = 0;
    let read_ok = unsafe {
        GetTokenInformation(
            token.0,
            TokenIntegrityLevel,
            buf.as_mut_ptr() as *mut c_void,
            alloc_bytes as u32,
            &mut actual,
        )
    };
    if read_ok == 0 {
        return None;
    }
    let actual_usize = actual as usize;
    if actual_usize < size_of::<TOKEN_MANDATORY_LABEL>() || actual_usize > alloc_bytes {
        return None;
    }
    let tml = unsafe { &*(buf.as_ptr() as *const TOKEN_MANDATORY_LABEL) };
    let sid = tml.Label.Sid;
    if sid.is_null() {
        return None;
    }
    let base = buf.as_ptr() as usize;
    let end = base.checked_add(actual_usize)?;
    let p = sid as usize;
    if p < base || p.checked_add(8)? > end || unsafe { IsValidSid(sid) } == 0 {
        return None;
    }
    let sid_len = unsafe { GetLengthSid(sid) } as usize;
    if sid_len < 8 || p.checked_add(sid_len)? > end {
        return None;
    }
    let count_ptr = unsafe { GetSidSubAuthorityCount(sid) };
    if count_ptr.is_null() {
        return None;
    }
    let count = unsafe { *count_ptr } as u32;
    if count == 0 {
        return None;
    }
    let rid_ptr = unsafe { GetSidSubAuthority(sid, count - 1) };
    if rid_ptr.is_null() {
        return None;
    }
    Some(unsafe { *rid_ptr })
}

fn query_process_exe_path(handle: HANDLE) -> Option<String> {
    let mut cap: usize = 1024;
    loop {
        let mut buf = vec![0u16; cap];
        let mut len = buf.len() as u32;
        let ok = unsafe { QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut len) };
        if ok != 0 {
            return Some(String::from_utf16_lossy(&buf[..len as usize]));
        }
        let err = unsafe { GetLastError() };
        if err == ERROR_INSUFFICIENT_BUFFER && cap < 32_768 {
            cap = (cap * 2).min(32_768);
            continue;
        }
        return None;
    }
}

fn verify_pipe_server_identity(server_pid: u32, expected_exe: Option<&str>) -> Result<(), &'static str> {
    let self_proc = unsafe { GetCurrentProcess() };
    let self_user = TokenUserBuffer::from_process(self_proc).map_err(|_| {
        crate::i18n::tr(
            "无法验证本机管道服务端用户身份，已拒绝连接",
            "Unable to verify local pipe server user identity; connection rejected",
        )
    })?;
    let Some(self_sid) = self_user.sid_ptr() else {
        return Err(crate::i18n::tr(
            "无法验证本机管道服务端用户身份，已拒绝连接",
            "Unable to verify local pipe server user identity; connection rejected",
        ));
    };
    let Some(server_proc) =
        OwnedHandle::new(unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, server_pid) })
    else {
        return Err(crate::i18n::tr(
            "无法验证本机管道服务端进程身份，已拒绝连接",
            "Unable to verify local pipe server process identity; connection rejected",
        ));
    };

    // 1. Same Windows user SID
    let server_user = TokenUserBuffer::from_process(server_proc.0).map_err(|_| {
        crate::i18n::tr(
            "本机管道服务端用户身份不匹配，已拒绝连接",
            "Local pipe server user identity mismatch; connection rejected",
        )
    })?;
    let Some(server_sid) = server_user.sid_ptr() else {
        return Err(crate::i18n::tr(
            "本机管道服务端用户身份不匹配，已拒绝连接",
            "Local pipe server user identity mismatch; connection rejected",
        ));
    };
    if unsafe { EqualSid(self_sid, server_sid) } == 0 {
        return Err(crate::i18n::tr(
            "本机管道服务端用户身份不匹配，已拒绝连接",
            "Local pipe server user identity mismatch; connection rejected",
        ));
    }

    // 2. Compatible integrity level (reject Low-IL / AppContainer squatters)
    let Some(self_rid) = process_integrity_rid(self_proc) else {
        return Err(crate::i18n::tr(
            "本机管道服务端完整性级别校验失败，已拒绝连接",
            "Local pipe server integrity check failed; connection rejected",
        ));
    };
    let Some(server_rid) = process_integrity_rid(server_proc.0) else {
        return Err(crate::i18n::tr(
            "本机管道服务端完整性级别校验失败，已拒绝连接",
            "Local pipe server integrity check failed; connection rejected",
        ));
    };
    if !is_compatible_integrity_rid(server_rid, self_rid) {
        return Err(crate::i18n::tr(
            "本机管道服务端完整性级别不匹配，已拒绝连接",
            "Local pipe server integrity mismatch; connection rejected",
        ));
    }

    // 3. Expected executable image filename (production requires `node.exe`)
    if let Some(exp_exe) = expected_exe {
        let Some(exe_path) = query_process_exe_path(server_proc.0) else {
            return Err(crate::i18n::tr(
                "本机管道服务端程序镜像校验失败，已拒绝连接",
                "Local pipe server image verification failed; connection rejected",
            ));
        };
        if !exe_file_name_matches(&exe_path, exp_exe) {
            return Err(crate::i18n::tr(
                "本机管道服务端程序镜像不匹配，已拒绝连接",
                "Local pipe server image mismatch; connection rejected",
            ));
        }
    }

    Ok(())
}

pub(super) fn to_wide_null(s: &str) -> Vec<u16> {
    OsStr::new(s).encode_wide().chain(std::iter::once(0)).collect()
}

fn remaining_ms(deadline: Instant) -> u32 {
    let now = Instant::now();
    if now >= deadline {
        0
    } else {
        deadline
            .saturating_duration_since(now)
            .as_millis()
            .min(u32::MAX as u128) as u32
    }
}

/// Connect to the Named Pipe with `SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION` and
/// immediately verify `GetNamedPipeServerProcessId == session.pid`, same Windows user SID
/// (`EqualSid`), compatible integrity level (`server_il >= current_il`), and expected
/// executable image name (`node.exe`) BEFORE sending any bytes (including `authToken`).
fn open_pipe_verified(
    session: &WindowsIpcSession,
    deadline: Instant,
    expected_exe: Option<&str>,
) -> Result<OwnedHandle, PipeError> {
    let wide = to_wide_null(&session.pipe_name);
    let flags = FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION;
    let pipe = loop {
        let handle = unsafe {
            CreateFileW(
                wide.as_ptr(),
                GENERIC_READ | GENERIC_WRITE,
                0,
                null(),
                OPEN_EXISTING,
                flags,
                null_mut(),
            )
        };
        if let Some(owned) = OwnedHandle::new(handle) {
            break owned;
        }
        let err = unsafe { GetLastError() };
        if err == ERROR_PIPE_BUSY {
            let rem = remaining_ms(deadline);
            if rem == 0 {
                return Err(PipeError {
                    message: crate::i18n::tr_s(
                        "后台响应超时，请稍后重试",
                        "Backend response timed out; please retry",
                    ),
                    retryable: true,
                });
            }
            let wait_ms = rem.min(1500);
            let waited = unsafe { WaitNamedPipeW(wide.as_ptr(), wait_ms) };
            if waited == 0 {
                let wait_err = unsafe { GetLastError() };
                if wait_err == ERROR_FILE_NOT_FOUND || wait_err == ERROR_PATH_NOT_FOUND {
                    return Err(PipeError {
                        message: crate::i18n::tr_s(
                            "后台尚未连接。请稍候，或点击重新连接。",
                            "Backend not connected yet. Wait a moment or click Reconnect.",
                        ),
                        retryable: true,
                    });
                }
                std::thread::sleep(Duration::from_millis(30u64.min(rem as u64)));
            }
            continue;
        }
        if err == ERROR_FILE_NOT_FOUND || err == ERROR_PATH_NOT_FOUND {
            return Err(PipeError {
                message: crate::i18n::tr_s(
                    "后台尚未连接。请稍候，或点击重新连接。",
                    "Backend not connected yet. Wait a moment or click Reconnect.",
                ),
                retryable: true,
            });
        }
        if err == ERROR_ACCESS_DENIED {
            return Err(PipeError {
                message: crate::i18n::tr_s(
                    "本机管道服务端权限校验失败，已拒绝连接",
                    "Local pipe server authorization failed; connection rejected",
                ),
                retryable: false,
            });
        }
        return Err(PipeError {
            message: crate::i18n::tr_err("无法建立本机管道连接", "Unable to connect to local pipe", err),
            retryable: true,
        });
    };

    // Mandatory peer identity verification before writing any payload or authToken.
    let mut server_pid: u32 = 0;
    let got_pid = unsafe { GetNamedPipeServerProcessId(pipe.0, &mut server_pid) };
    if got_pid == 0 || server_pid == 0 {
        drop(pipe);
        return Err(PipeError {
            message: crate::i18n::tr_s(
                "无法验证本机管道服务端进程身份，已拒绝连接",
                "Unable to verify local pipe server process identity; connection rejected",
            ),
            retryable: false,
        });
    }
    if server_pid != session.pid {
        drop(pipe);
        return Err(PipeError {
            message: crate::i18n::tr_s(
                "本机管道服务端进程与会话记录不匹配，已拒绝连接",
                "Local pipe server process does not match session record; connection rejected",
            ),
            retryable: false,
        });
    }
    if let Err(msg) = verify_pipe_server_identity(server_pid, expected_exe) {
        drop(pipe);
        return Err(PipeError {
            message: msg.to_string(),
            retryable: false,
        });
    }
    Ok(pipe)
}

fn cancel_and_drain_overlapped(pipe: &OwnedHandle, ov: &OVERLAPPED) {
    let mut dummy: u32 = 0;
    unsafe {
        CancelIo(pipe.0);
        // Synchronously wait for the kernel to finalize the cancelled IRP before `ov`
        // and the associated I/O buffer leave scope, preventing stack/heap use-after-free.
        GetOverlappedResult(pipe.0, ov, &mut dummy, 1);
    }
}

fn write_all_overlapped(
    pipe: &OwnedHandle,
    event: &OwnedHandle,
    data: &[u8],
    deadline: Instant,
) -> Result<(), PipeError> {
    let mut offset = 0usize;
    while offset < data.len() {
        let rem = remaining_ms(deadline);
        if rem == 0 {
            return Err(PipeError {
                message: crate::i18n::tr_s("本机请求发送超时", "Local IPC request send timed out"),
                retryable: false,
            });
        }
        let mut ov: OVERLAPPED = unsafe { std::mem::zeroed() };
        ov.hEvent = event.0;
        unsafe {
            ResetEvent(event.0);
        }
        let mut written: u32 = 0;
        let chunk = &data[offset..];
        let to_write = chunk.len().min(u32::MAX as usize) as u32;
        let ok = unsafe { WriteFile(pipe.0, chunk.as_ptr(), to_write, &mut written, &mut ov) };
        if ok != 0 {
            if written == 0 {
                return Err(PipeError {
                    message: crate::i18n::tr_s(
                        "本机请求未能完整发送",
                        "Failed to send full local IPC request",
                    ),
                    retryable: false,
                });
            }
            offset += written as usize;
            continue;
        }
        let err = unsafe { GetLastError() };
        if err == ERROR_IO_PENDING {
            let wait = unsafe { WaitForSingleObject(event.0, rem) };
            if wait == WAIT_TIMEOUT {
                cancel_and_drain_overlapped(pipe, &ov);
                return Err(PipeError {
                    message: crate::i18n::tr_s("本机请求发送超时", "Local IPC request send timed out"),
                    retryable: false,
                });
            }
            if wait != WAIT_OBJECT_0 {
                cancel_and_drain_overlapped(pipe, &ov);
                return Err(PipeError {
                    message: crate::i18n::tr_s(
                        "本机请求未能完整发送",
                        "Failed to send full local IPC request",
                    ),
                    retryable: false,
                });
            }
            let res = unsafe { GetOverlappedResult(pipe.0, &ov, &mut written, 1) };
            if res == 0 || written == 0 {
                return Err(PipeError {
                    message: crate::i18n::tr_s(
                        "本机请求未能完整发送",
                        "Failed to send full local IPC request",
                    ),
                    retryable: false,
                });
            }
            offset += written as usize;
            continue;
        }
        return Err(PipeError {
            message: crate::i18n::tr_err("本机请求写入失败", "Local IPC write failed", err),
            retryable: false,
        });
    }
    Ok(())
}

fn read_line_overlapped(
    pipe: &OwnedHandle,
    event: &OwnedHandle,
    deadline: Instant,
) -> Result<Vec<u8>, PipeError> {
    let mut reply = Vec::with_capacity(4096);
    let mut buf = vec![0u8; 65_536];
    let result: Result<(), PipeError> = (|| {
        loop {
            let rem = remaining_ms(deadline);
            if rem == 0 {
                return Err(PipeError {
                    message: crate::i18n::tr_s(
                        "后台响应超时，请稍后重试",
                        "Backend response timed out; please retry",
                    ),
                    retryable: false,
                });
            }
            let mut ov: OVERLAPPED = unsafe { std::mem::zeroed() };
            ov.hEvent = event.0;
            unsafe {
                ResetEvent(event.0);
            }
            let mut read_bytes: u32 = 0;
            let ok = unsafe {
                ReadFile(
                    pipe.0,
                    buf.as_mut_ptr(),
                    buf.len() as u32,
                    &mut read_bytes,
                    &mut ov,
                )
            };
            if ok != 0 {
                if read_bytes == 0 {
                    break;
                }
                let n = (read_bytes as usize).min(buf.len());
                let chunk = &buf[..n];
                let has_nl = chunk.contains(&b'\n');
                reply.extend_from_slice(chunk);
                if reply.len() > MAX_REPLY_BYTES {
                    return Err(PipeError {
                        message: crate::i18n::tr_s(
                            "后台响应超出大小限制",
                            "Backend response exceeded size limit",
                        ),
                        retryable: false,
                    });
                }
                if has_nl {
                    break;
                }
                continue;
            }
            let err = unsafe { GetLastError() };
            if err == ERROR_MORE_DATA {
                let mut has_nl = false;
                if read_bytes > 0 {
                    let n = (read_bytes as usize).min(buf.len());
                    let chunk = &buf[..n];
                    has_nl = chunk.contains(&b'\n');
                    reply.extend_from_slice(chunk);
                }
                if reply.len() > MAX_REPLY_BYTES {
                    return Err(PipeError {
                        message: crate::i18n::tr_s(
                            "后台响应超出大小限制",
                            "Backend response exceeded size limit",
                        ),
                        retryable: false,
                    });
                }
                if has_nl {
                    break;
                }
                continue;
            }
            if err == ERROR_IO_PENDING {
                let wait = unsafe { WaitForSingleObject(event.0, rem) };
                if wait == WAIT_TIMEOUT {
                    cancel_and_drain_overlapped(pipe, &ov);
                    return Err(PipeError {
                        message: crate::i18n::tr_s(
                            "后台响应超时，请稍后重试",
                            "Backend response timed out; please retry",
                        ),
                        retryable: false,
                    });
                }
                if wait != WAIT_OBJECT_0 {
                    cancel_and_drain_overlapped(pipe, &ov);
                    return Err(PipeError {
                        message: crate::i18n::tr_s(
                            "后台响应无效或连接已中断",
                            "Invalid backend reply or connection lost",
                        ),
                        retryable: false,
                    });
                }
                let res = unsafe { GetOverlappedResult(pipe.0, &ov, &mut read_bytes, 1) };
                if res == 0 {
                    let ov_err = unsafe { GetLastError() };
                    if ov_err == ERROR_MORE_DATA && read_bytes > 0 {
                        let n = (read_bytes as usize).min(buf.len());
                        let chunk = &buf[..n];
                        let has_nl = chunk.contains(&b'\n');
                        reply.extend_from_slice(chunk);
                        if reply.len() > MAX_REPLY_BYTES {
                            return Err(PipeError {
                                message: crate::i18n::tr_s(
                                    "后台响应超出大小限制",
                                    "Backend response exceeded size limit",
                                ),
                                retryable: false,
                            });
                        }
                        if has_nl {
                            break;
                        }
                        continue;
                    }
                    if ov_err == ERROR_BROKEN_PIPE && !reply.is_empty() {
                        break;
                    }
                    return Err(PipeError {
                        message: crate::i18n::tr_s(
                            "后台响应无效或连接已中断",
                            "Invalid backend reply or connection lost",
                        ),
                        retryable: false,
                    });
                }
                if read_bytes == 0 {
                    break;
                }
                let n = (read_bytes as usize).min(buf.len());
                let chunk = &buf[..n];
                let has_nl = chunk.contains(&b'\n');
                reply.extend_from_slice(chunk);
                if reply.len() > MAX_REPLY_BYTES {
                    return Err(PipeError {
                        message: crate::i18n::tr_s(
                            "后台响应超出大小限制",
                            "Backend response exceeded size limit",
                        ),
                        retryable: false,
                    });
                }
                if has_nl {
                    break;
                }
                continue;
            }
            if !reply.is_empty() {
                break;
            }
            return Err(PipeError {
                message: crate::i18n::tr_s(
                    "后台响应无效或连接已中断",
                    "Invalid backend reply or connection lost",
                ),
                retryable: false,
            });
        }
        Ok(())
    })();
    zeroize_bytes(&mut buf);
    match result {
        Ok(()) => Ok(reply),
        Err(err) => {
            zeroize_bytes(&mut reply);
            Err(err)
        }
    }
}

pub(super) fn send_authenticated_request_with_exe(
    session: &WindowsIpcSession,
    payload: &Value,
    timeout: Duration,
    expected_exe: Option<&str>,
) -> Result<Value, PipeError> {
    let deadline = Instant::now() + timeout;
    let pipe = open_pipe_verified(session, deadline, expected_exe)?;

    let event_handle = unsafe { CreateEventW(null_mut(), 1, 0, null_mut()) };
    let Some(event) = OwnedHandle::new(event_handle) else {
        return Err(PipeError {
            message: crate::i18n::tr_s(
                "无法创建异步 IPC 事件句柄",
                "Unable to create async IPC event handle",
            ),
            retryable: false,
        });
    };

    // Inject session `authToken` ONLY after peer PID and SID verification succeeded.
    let mut authed = payload.clone();
    let Some(map) = authed.as_object_mut() else {
        return Err(PipeError {
            message: crate::i18n::tr_s(
                "IPC 请求体必须为 JSON 对象",
                "IPC request body must be a JSON object",
            ),
            retryable: false,
        });
    };
    map.insert("authToken".to_string(), Value::String(session.auth_token.clone()));

    let encoded_res = serde_json::to_vec(&authed);
    if let Some(Value::String(tok)) = authed.as_object_mut().and_then(|m| m.remove("authToken")) {
        let mut tok_bytes = tok.into_bytes();
        zeroize_bytes(&mut tok_bytes);
    }
    let mut encoded = encoded_res.map_err(|_| PipeError {
        message: crate::i18n::tr_s("请求序列化失败", "Failed to serialize request"),
        retryable: false,
    })?;
    encoded.push(b'\n');

    let write_result = write_all_overlapped(&pipe, &event, &encoded, deadline);
    // Zeroize serialized request containing `authToken` immediately after writing.
    zeroize_bytes(&mut encoded);
    write_result?;

    let mut raw = read_line_overlapped(&pipe, &event, deadline)?;

    let line = match raw.iter().position(|&b| b == b'\n') {
        Some(pos) => &raw[..pos],
        None => raw.as_slice(),
    };
    let parsed = serde_json::from_slice::<Value>(line);
    zeroize_bytes(&mut raw);
    let value: Value = parsed.map_err(|_| PipeError {
        message: crate::i18n::tr_s(
            "后台响应无效或连接已中断",
            "Invalid backend reply or connection lost",
        ),
        retryable: false,
    })?;

    if value.get("ok").and_then(|v| v.as_bool()) == Some(false) {
        let msg = value
            .get("error")
            .and_then(|v| v.as_str())
            .or_else(|| value.get("message").and_then(|v| v.as_str()))
            .unwrap_or(crate::i18n::tr("操作未完成", "Action incomplete"))
            .to_string();
        return Err(PipeError {
            message: msg,
            retryable: false,
        });
    }

    Ok(value)
}

pub fn send_authenticated_request(
    session: &WindowsIpcSession,
    payload: &Value,
    timeout: Duration,
) -> Result<Value, PipeError> {
    #[cfg(not(test))]
    let expected_exe = Some("node.exe");
    #[cfg(test)]
    let expected_exe = None;
    send_authenticated_request_with_exe(session, payload, timeout, expected_exe)
}
