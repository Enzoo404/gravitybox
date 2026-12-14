use std::collections::{HashMap, HashSet, VecDeque};
use std::ffi::c_void;
use std::mem::{MaybeUninit, size_of};

use windows_sys::Wdk::System::Threading::{NtQueryInformationProcess, ProcessBasicInformation};
use windows_sys::Win32::Foundation::HANDLE;
use windows_sys::Win32::System::Diagnostics::Debug::ReadProcessMemory;
use windows_sys::Win32::System::Memory::{
    MEM_COMMIT, MEMORY_BASIC_INFORMATION, PAGE_GUARD, PAGE_NOACCESS, VirtualQueryEx,
};
use windows_sys::Win32::System::Threading::{PEB, PROCESS_BASIC_INFORMATION};

use crate::util::{
    process_has_same_user_sid, query_process_creation_time, zeroize_bytes, zeroize_u16,
};

use super::env_scan::{EnvCsrfScan, scan_env_utf16_for_csrf};
use super::redact::extract_csrf_token_from_cmdline;
use super::{ProcessSnapshotEntry, open_process_for_inspect};

/// Upper bound when reading remote process CommandLine (64 KiB).
const MAX_CMDLINE_BYTES: usize = 64 * 1024;

/// Upper bound when reading remote process Environment block (256 KiB).
const MAX_ENV_BYTES: usize = 256 * 1024;

/// Chunk size when streaming remote Environment memory.
const ENV_CHUNK_BYTES: usize = 8192;

/// Offset of `EnvironmentSize` inside 64-bit `RTL_USER_PROCESS_PARAMETERS` (Vista SP1+ / Win10 / Win11).
const RTL_PARAMS_ENV_SIZE_OFFSET: u64 = 0x3F0;

#[repr(C)]
#[derive(Clone, Copy)]
struct UnicodeString64 {
    length: u16,
    maximum_length: u16,
    _pad: u32,
    buffer: u64,
}

/// Prefix of 64-bit `RTL_USER_PROCESS_PARAMETERS` through `Environment` (offset 0x80).
#[repr(C)]
#[derive(Clone, Copy)]
pub(super) struct RtlUserProcessParametersHead {
    maximum_length: u32,               // 0x00
    length: u32,                       // 0x04
    flags: u32,                        // 0x08
    debug_flags: u32,                  // 0x0C
    console_handle: u64,               // 0x10
    console_flags: u32,                // 0x18
    _pad0: u32,                        // 0x1C
    standard_input: u64,               // 0x20
    standard_output: u64,              // 0x28
    standard_error: u64,               // 0x30
    current_dir_path: UnicodeString64, // 0x38
    current_dir_handle: u64,           // 0x48
    dll_path: UnicodeString64,         // 0x50
    image_path_name: UnicodeString64,  // 0x60
    command_line: UnicodeString64,     // 0x70
    pub(super) environment: u64,       // 0x80
}

fn read_remote_bytes(handle: HANDLE, addr: u64, dst: &mut [u8]) -> Option<usize> {
    if addr == 0 || dst.is_empty() {
        return None;
    }
    let mut read_len: usize = 0;
    let ok = unsafe {
        ReadProcessMemory(
            handle,
            addr as *const c_void,
            dst.as_mut_ptr() as *mut c_void,
            dst.len(),
            &mut read_len,
        )
    };
    if ok == 0 || read_len == 0 {
        None
    } else {
        Some(read_len.min(dst.len()))
    }
}

unsafe fn read_remote_struct<T: Copy>(handle: HANDLE, addr: u64) -> Option<T> {
    if addr == 0 {
        return None;
    }
    let mut uninit = MaybeUninit::<T>::uninit();
    let mut read_len: usize = 0;
    let ok = unsafe {
        ReadProcessMemory(
            handle,
            addr as *const c_void,
            uninit.as_mut_ptr() as *mut c_void,
            size_of::<T>(),
            &mut read_len,
        )
    };
    if ok != 0 && read_len == size_of::<T>() {
        Some(unsafe { uninit.assume_init() })
    } else {
        None
    }
}

/// RAII container that zeroizes sensitive string bytes on drop (including early returns/panics).
pub struct ZeroizingString(String);

impl ZeroizingString {
    pub fn new(value: String) -> Self {
        Self(value)
    }

    pub fn as_str(&self) -> &str {
        self.0.as_str()
    }
}

impl Drop for ZeroizingString {
    fn drop(&mut self) {
        if !self.0.is_empty() {
            let mut bytes = std::mem::take(&mut self.0).into_bytes();
            zeroize_bytes(&mut bytes);
        }
    }
}

pub(super) fn read_remote_env_utf16_with<F, R>(
    handle: HANDLE,
    env_addr: u64,
    hint_env_size: Option<usize>,
    scanner: F,
) -> Option<R>
where
    F: FnOnce(&[u16]) -> R,
{
    if env_addr == 0 {
        return None;
    }

    let mut mbi: MEMORY_BASIC_INFORMATION = unsafe { std::mem::zeroed() };
    let queried = unsafe {
        VirtualQueryEx(
            handle,
            env_addr as *const c_void,
            &mut mbi,
            size_of::<MEMORY_BASIC_INFORMATION>(),
        )
    };
    if queried == 0 {
        return None;
    }
    if mbi.State != MEM_COMMIT || (mbi.Protect & (PAGE_NOACCESS | PAGE_GUARD)) != 0 {
        return None;
    }

    let region_end = (mbi.BaseAddress as usize).saturating_add(mbi.RegionSize);
    let avail = region_end.saturating_sub(env_addr as usize);
    let mut max_bytes = avail.min(MAX_ENV_BYTES);
    if let Some(sz) = hint_env_size {
        if sz > 0 && sz < max_bytes {
            max_bytes = sz;
        }
    }
    // UTF-16 alignment: round down to even number of bytes
    max_bytes &= !1;
    if max_bytes < 2 {
        return None;
    }

    let mut words: Vec<u16> = Vec::with_capacity(max_bytes / 2);
    let mut chunk = vec![0u8; ENV_CHUNK_BYTES];
    let mut offset: usize = 0;
    let mut prev_was_zero = false;
    let mut hit_double_nul = false;
    let mut did_read = false;

    while offset < max_bytes && !hit_double_nul {
        let to_read = (max_bytes - offset).min(chunk.len()) & !1;
        if to_read < 2 {
            break;
        }
        let Some(n) = read_remote_bytes(
            handle,
            env_addr.saturating_add(offset as u64),
            &mut chunk[..to_read],
        ) else {
            break;
        };
        let even_n = n & !1;
        if even_n == 0 {
            break;
        }
        did_read = true;
        for pair in chunk[..even_n].chunks_exact(2) {
            let w = u16::from_le_bytes([pair[0], pair[1]]);
            words.push(w);
            if w == 0 {
                if words.len() == 1 || prev_was_zero {
                    hit_double_nul = true;
                    break;
                }
                prev_was_zero = true;
            } else {
                prev_was_zero = false;
            }
        }
        offset = offset.saturating_add(even_n);
        if n < to_read {
            break;
        }
    }

    let result = if did_read { Some(scanner(&words)) } else { None };
    zeroize_bytes(&mut chunk);
    zeroize_u16(&mut words);
    result
}

fn read_remote_env_csrf(
    handle: HANDLE,
    env_addr: u64,
    hint_env_size: Option<usize>,
) -> EnvCsrfScan {
    read_remote_env_utf16_with(handle, env_addr, hint_env_size, scan_env_utf16_for_csrf)
        .unwrap_or_default()
}

pub(super) fn read_peb_process_params(handle: HANDLE) -> Option<(u64, RtlUserProcessParametersHead)> {
    let mut pbi: PROCESS_BASIC_INFORMATION = unsafe { std::mem::zeroed() };
    let mut ret_len: u32 = 0;
    let status = unsafe {
        NtQueryInformationProcess(
            handle,
            ProcessBasicInformation,
            &mut pbi as *mut _ as *mut c_void,
            size_of::<PROCESS_BASIC_INFORMATION>() as u32,
            &mut ret_len,
        )
    };
    if status < 0 || pbi.PebBaseAddress.is_null() {
        return None;
    }

    let peb = unsafe { read_remote_struct::<PEB>(handle, pbi.PebBaseAddress as u64) }?;
    let params_addr = peb.ProcessParameters as u64;
    if params_addr == 0 {
        return None;
    }
    let head = unsafe { read_remote_struct::<RtlUserProcessParametersHead>(handle, params_addr) }?;
    Some((params_addr, head))
}

pub(super) fn read_hint_env_size(
    handle: HANDLE,
    params_addr: u64,
    head: &RtlUserProcessParametersHead,
) -> Option<usize> {
    if (head.length as u64) >= RTL_PARAMS_ENV_SIZE_OFFSET + 8 {
        unsafe {
            read_remote_struct::<u64>(
                handle,
                params_addr.saturating_add(RTL_PARAMS_ENV_SIZE_OFFSET),
            )
        }
        .and_then(|v| usize::try_from(v).ok())
    } else {
        None
    }
}

pub(super) fn read_peb_command_line(handle: HANDLE, head: &RtlUserProcessParametersHead) -> String {
    let len_bytes = head.command_line.length as usize;
    if len_bytes > 0
        && len_bytes % 2 == 0
        && len_bytes <= MAX_CMDLINE_BYTES
        && head.command_line.buffer != 0
    {
        let mut raw = vec![0u8; len_bytes];
        if let Some(read_n) = read_remote_bytes(handle, head.command_line.buffer, &mut raw) {
            let mut units: Vec<u16> = raw[..(read_n & !1)]
                .chunks_exact(2)
                .map(|c| u16::from_le_bytes([c[0], c[1]]))
                .collect();
            let end = units.iter().position(|&w| w == 0).unwrap_or(units.len());
            let text = String::from_utf16_lossy(&units[..end]);
            zeroize_u16(&mut units);
            zeroize_bytes(&mut raw);
            text
        } else {
            zeroize_bytes(&mut raw);
            String::new()
        }
    } else {
        String::new()
    }
}

/// Read `(cmd_line, csrf_token)` from a 64-bit target process's PEB -> `RTL_USER_PROCESS_PARAMETERS`.
pub fn read_peb_cmdline_and_csrf(handle: HANDLE, scan_env_for_csrf: bool) -> (String, Option<String>) {
    let Some((params_addr, head)) = read_peb_process_params(handle) else {
        return (String::new(), None);
    };

    let cmd_line = read_peb_command_line(handle, &head);

    let mut csrf = extract_csrf_token_from_cmdline(&cmd_line);
    if csrf.is_none() && scan_env_for_csrf && head.environment != 0 {
        let hint_env_size = read_hint_env_size(handle, params_addr, &head);
        let mut scan = read_remote_env_csrf(handle, head.environment, hint_env_size);
        csrf = scan.csrf_token.take();
    }

    (cmd_line, csrf)
}

/// On Windows Antigravity >= 2.34, `language_server.exe` unsets `ANTIGRAVITY_SERVER_CSRF_TOKEN`
/// from its own mutable PEB environment after startup, while passing `ANTIGRAVITY_CSRF_TOKEN` and
/// `ANTIGRAVITY_LS_ADDRESS` to its descendant sidecar processes. Walk up to 4 hops of descendants
/// strictly rooted at `ls_pid` to recover the CSRF token safely.
pub fn resolve_descendant_csrf_token(
    ls_pid: u32,
    ls_ports: &[u16],
    snapshot: &[ProcessSnapshotEntry],
    self_sid: *mut c_void,
    ls_creation_time: Option<u64>,
) -> Option<String> {
    let mut children_map: HashMap<u32, Vec<u32>> = HashMap::new();
    for entry in snapshot {
        if entry.pid != 0 && entry.parent_pid != 0 && entry.pid != entry.parent_pid {
            children_map.entry(entry.parent_pid).or_default().push(entry.pid);
        }
    }

    let mut visited: HashSet<u32> = HashSet::new();
    visited.insert(ls_pid);
    let mut queue: VecDeque<(u32, u8)> = VecDeque::new();
    if let Some(children) = children_map.get(&ls_pid) {
        for &child in children {
            if visited.insert(child) {
                queue.push_back((child, 1));
            }
        }
    }

    let mut inspected: usize = 0;
    const MAX_DESCENDANTS: usize = 64;
    const MAX_DEPTH: u8 = 4;

    while let Some((pid, depth)) = queue.pop_front() {
        if inspected >= MAX_DESCENDANTS {
            break;
        }
        inspected += 1;

        let Some((handle, has_vm_read)) = open_process_for_inspect(pid) else {
            continue;
        };
        if !process_has_same_user_sid(handle.as_raw(), self_sid) {
            continue;
        }
        if let Some(ls_ct) = ls_creation_time {
            let child_ct = query_process_creation_time(handle.as_raw());
            if !child_ct.is_some_and(|ct| ct >= ls_ct) {
                continue;
            }
        }
        if has_vm_read {
            if let Some((params_addr, head)) = read_peb_process_params(handle.as_raw()) {
                if head.environment != 0 {
                    let hint = read_hint_env_size(handle.as_raw(), params_addr, &head);
                    let mut scan = read_remote_env_csrf(handle.as_raw(), head.environment, hint);
                    let port_ok = match (scan.ls_port, ls_ports.is_empty()) {
                        (Some(p), false) => ls_ports.contains(&p),
                        _ => true,
                    };
                    if port_ok {
                        if let Some(token) = scan.csrf_token.take() {
                            return Some(token);
                        }
                    }
                }
            }
        }

        if depth < MAX_DEPTH {
            if let Some(children) = children_map.get(&pid) {
                for &child in children {
                    if visited.insert(child) {
                        queue.push_back((child, depth + 1));
                    }
                }
            }
        }
    }

    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::mem::offset_of;
    use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_VM_READ};

    use crate::util::OwnedHandle;

    #[test]
    fn x64_peb_and_rtl_params_offsets_match_windows_abi() {
        #[cfg(target_pointer_width = "64")]
        {
            assert_eq!(offset_of!(PEB, ProcessParameters), 0x20);
            assert_eq!(offset_of!(RtlUserProcessParametersHead, command_line), 0x70);
            assert_eq!(offset_of!(RtlUserProcessParametersHead, environment), 0x80);
            assert_eq!(size_of::<RtlUserProcessParametersHead>(), 0x88);
        }
    }

    #[test]
    fn read_remote_env_utf16_reads_over_32kib_without_reallocation() {
        let mut env_str = format!("PAD={}\0", "A".repeat(18_000));
        env_str.push_str("ANTIGRAVITY_SERVER_CSRF_TOKEN=tok_over_32k\0\0");
        let env_words: Vec<u16> = env_str.encode_utf16().collect();
        let env_bytes = env_words.len() * size_of::<u16>();
        assert!(env_bytes > 32 * 1024);

        let self_handle = OwnedHandle::new(unsafe {
            OpenProcess(
                windows_sys::Win32::System::Threading::PROCESS_QUERY_INFORMATION | PROCESS_VM_READ,
                0,
                std::process::id(),
            )
        })
        .expect("OpenProcess self VM_READ");

        let scan = read_remote_env_utf16_with(
            self_handle.as_raw(),
            env_words.as_ptr() as u64,
            Some(env_bytes),
            |words| {
                assert!(words.len() > 16_384);
                scan_env_utf16_for_csrf(words)
            },
        )
        .expect("read_remote_env_utf16_with over 32 KiB");
        assert_eq!(scan.csrf_token.as_deref(), Some("tok_over_32k"));
    }
}
