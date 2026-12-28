use super::*;
use serde_json::json;

#[test]
fn pipe_name_and_state_hash16_match_node_algorithm() {
    let p = Path::new(r"C:\Users\demo\AppData\Roaming\GravityBox");
    let pipe = resolve_ipc_pipe_name(p);
    assert_eq!(pipe, r"\\.\pipe\gravitybox-3aef367f2e1750c7f96781fd");
    assert_eq!(compute_windows_state_hash16(p), "3aef367f2e1750c7");
    // Same path with trailing slash or different casing produces identical hash
    let p2 = Path::new(r"c:\users\demo\appdata\roaming\gravitybox\");
    assert_eq!(pipe, resolve_ipc_pipe_name(p2));
    assert_eq!(compute_windows_state_hash16(p2), "3aef367f2e1750c7");
    // Verbatim prefix is stripped before hashing
    let p3 = Path::new(r"\\?\C:\Users\demo\AppData\Roaming\GravityBox");
    assert_eq!(pipe, resolve_ipc_pipe_name(p3));
    assert_eq!(compute_windows_state_hash16(p3), "3aef367f2e1750c7");
}

#[test]
fn strip_verbatim_and_cli_state_dir_work() {
    assert_eq!(
        strip_verbatim_prefix(Path::new(r"\\?\D:\AI\GravityBox")),
        PathBuf::from(r"D:\AI\GravityBox")
    );
    assert_eq!(
        strip_verbatim_prefix(Path::new(r"\\?\UNC\fileserver\share\GravityBox")),
        PathBuf::from(r"\\fileserver\share\GravityBox")
    );
    assert_eq!(
        strip_verbatim_prefix(Path::new(r"\\?\unc\fileserver\share\GravityBox")),
        PathBuf::from(r"\\fileserver\share\GravityBox")
    );
    assert_eq!(
        strip_verbatim_prefix(Path::new(r"D:\AI\GravityBox")),
        PathBuf::from(r"D:\AI\GravityBox")
    );
    // VC-P0-01: Multi-byte UTF-8 paths where byte index 8 lands inside a CJK character must never panic
    assert_eq!(
        strip_verbatim_prefix(Path::new(r"D:\软件\GravityBox")),
        PathBuf::from(r"D:\软件\GravityBox")
    );
    assert_eq!(
        strip_verbatim_prefix(Path::new(r"C:\文档\export.json")),
        PathBuf::from(r"C:\文档\export.json")
    );
    assert_eq!(
        strip_verbatim_prefix(Path::new(r"\\?\D:\软件\GravityBox")),
        PathBuf::from(r"D:\软件\GravityBox")
    );
    assert_eq!(
        strip_verbatim_prefix(Path::new(r"\\?\UNC\服务器\共享\文档.json")),
        PathBuf::from(r"\\服务器\共享\文档.json")
    );

    // Non-ASCII 53-byte pipeName crossing byte boundary 37 must return false without panicking
    let non_ascii_53 = format!("{}中{}", "a".repeat(36), "b".repeat(14));
    assert_eq!(non_ascii_53.len(), 53);
    assert!(!is_valid_session_pipe_name(
        &non_ascii_53,
        Path::new(r"D:\软件\GravityBox")
    ));

    // VC-P1-22: Integrity level comparison & executable image name matching
    assert!(!is_compatible_integrity_rid(0x1000, 0x1000)); // Low-IL server is always rejected
    assert!(!is_compatible_integrity_rid(0x1000, 0x2000)); // Low < Medium
    assert!(is_compatible_integrity_rid(0x2000, 0x2000)); // Medium >= Medium
    assert!(is_compatible_integrity_rid(0x3000, 0x2000)); // High >= Medium
    assert!(exe_file_name_matches(
        r"C:\Program Files\nodejs\node.exe",
        "node.exe"
    ));
    assert!(exe_file_name_matches(r"C:\App\NODE.EXE", "node.exe"));
    assert!(!exe_file_name_matches(
        r"C:\evil\node.exe\malware.exe",
        "node.exe"
    ));
    assert!(!exe_file_name_matches(r"C:\App\fake-node.exe", "node.exe"));

    let args1 = vec![
        "GravityBox.exe".to_string(),
        "--state-dir".to_string(),
        r"\\?\C:\Temp\gb-state".to_string(),
    ];
    assert_eq!(
        parse_cli_state_dir(&args1),
        Some(PathBuf::from(r"C:\Temp\gb-state"))
    );

    let args2 = vec![
        "GravityBox.exe".to_string(),
        r"--state-dir=\\?\C:\Temp\gb-state-2".to_string(),
    ];
    assert_eq!(
        parse_cli_state_dir(&args2),
        Some(PathBuf::from(r"C:\Temp\gb-state-2"))
    );
}

#[test]
fn ipc_session_parsing_validates_fields_and_redacts_debug() {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let dir = strip_verbatim_prefix(&std::env::temp_dir()).join(format!(
        "gb-session-parse-{}-{}",
        std::process::id(),
        stamp
    ));
    fs::create_dir_all(&dir).unwrap();

    let hash16 = compute_windows_state_hash16(&dir);
    let good_pipe = format!(r"\\.\pipe\gravitybox-{}-0123456789abcdef", hash16);
    let good_token = "a".repeat(64);

    // 1. Valid session parses cleanly and redacts auth_token in Debug output
    fs::write(
        dir.join(IPC_SESSION_FILENAME),
        serde_json::to_string(&json!({
            "schema": 1,
            "pipeName": good_pipe,
            "authToken": good_token,
            "pid": std::process::id(),
            "createdAt": "2026-11-23T00:00:00.000Z"
        }))
        .unwrap(),
    )
    .unwrap();
    let parsed = read_ipc_session(&dir).unwrap().expect("valid session");
    assert_eq!(parsed.pipe_name, good_pipe);
    assert_eq!(parsed.pid, std::process::id());
    let dbg = format!("{:?}", parsed);
    assert!(dbg.contains("[REDACTED]"));
    assert!(!dbg.contains(&good_token));

    // 2. Mismatched stateHash16 in pipeName is rejected
    fs::write(
        dir.join(IPC_SESSION_FILENAME),
        serde_json::to_string(&json!({
            "schema": 1,
            "pipeName": r"\\.\pipe\gravitybox-0000000000000000-0123456789abcdef",
            "authToken": good_token,
            "pid": std::process::id()
        }))
        .unwrap(),
    )
    .unwrap();
    assert!(read_ipc_session(&dir).unwrap().is_none());

    // 3. Invalid authToken (wrong length or uppercase) is rejected
    fs::write(
        dir.join(IPC_SESSION_FILENAME),
        serde_json::to_string(&json!({
            "schema": 1,
            "pipeName": good_pipe,
            "authToken": "A".repeat(64),
            "pid": std::process::id()
        }))
        .unwrap(),
    )
    .unwrap();
    assert!(read_ipc_session(&dir).unwrap().is_none());

    // 4. pid == 0 or wrong schema is rejected
    fs::write(
        dir.join(IPC_SESSION_FILENAME),
        serde_json::to_string(&json!({
            "schema": 1,
            "pipeName": good_pipe,
            "authToken": good_token,
            "pid": 0
        }))
        .unwrap(),
    )
    .unwrap();
    assert!(read_ipc_session(&dir).unwrap().is_none());

    // 5. Oversized session file (> MAX_SESSION_FILE_BYTES) is rejected as non-retryable
    fs::write(
        dir.join(IPC_SESSION_FILENAME),
        vec![b' '; (MAX_SESSION_FILE_BYTES as usize) + 1],
    )
    .unwrap();
    let size_err = read_ipc_session(&dir).expect_err("oversized session file must fail closed");
    assert!(!size_err.retryable);

    #[cfg(unix)]
    {
        let _ = fs::remove_file(dir.join(IPC_SESSION_FILENAME));
        let target = dir.join("real-session.json");
        fs::write(&target, "{}").unwrap();
        std::os::unix::fs::symlink(&target, dir.join(IPC_SESSION_FILENAME)).unwrap();
        let sym_err = read_ipc_session(&dir).expect_err("symlink session file must fail closed");
        assert!(!sym_err.retryable);
    }

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn parse_ndjson_reply_line_preserves_structured_ok_false_and_rejects_malformed_protocol() {
    // 1. Standard ok: true response
    let ok_val = parse_ndjson_reply_line(b"{\"ok\":true,\"pid\":42}\n").unwrap();
    assert_eq!(ok_val["ok"], json!(true));
    assert_eq!(ok_val["pid"], json!(42));

    // 2. XCORE-01: rate_limited with retryAt preserved verbatim
    let rate_limited = parse_ndjson_reply_line(
        b"{\"ok\":false,\"error\":\"GitHub API rate limit\",\"errorCode\":\"rate_limited\",\"retryAt\":1735100000000}\n",
    )
    .expect("structured ok:false must return Ok(Value)");
    assert_eq!(rate_limited["ok"], json!(false));
    assert_eq!(rate_limited["errorCode"], json!("rate_limited"));
    assert_eq!(rate_limited["retryAt"], json!(1735100000000i64));

    // 3. XCORE-01: access_denied & snapshot_expired preserved verbatim
    let expired = parse_ndjson_reply_line(
        b"{\"ok\":false,\"error\":\"Snapshot expired\",\"errorCode\":\"snapshot_expired\"}\n",
    )
    .expect("snapshot_expired must return Ok(Value)");
    assert_eq!(expired["errorCode"], json!("snapshot_expired"));

    let denied =
        parse_ndjson_reply_line(b"{\"ok\":false,\"error\":\"Forbidden\",\"errorCode\":\"access_denied\"}\n")
            .expect("access_denied must return Ok(Value)");
    assert_eq!(denied["errorCode"], json!("access_denied"));

    // 4. XCORE-01: quota_refresh_all partial failure payload preserved verbatim
    let partial = parse_ndjson_reply_line(
        b"{\"ok\":false,\"partial\":true,\"failures\":[{\"id\":\"acc-1\",\"error\":\"timeout\"}]}\n",
    )
    .expect("partial failure payload must return Ok(Value)");
    assert_eq!(partial["ok"], json!(false));
    assert_eq!(partial["partial"], json!(true));
    assert_eq!(partial["failures"][0]["id"], json!("acc-1"));
    assert_eq!(partial["failures"][0]["error"], json!("timeout"));

    // 5. Invalid JSON or non-object JSON rejected as protocol error
    for bad in [
        b"" as &[u8],
        b"not json\n",
        b"[1,2,3]\n",
        b"\"plain-string\"\n",
        b"123\n",
    ] {
        let err = parse_ndjson_reply_line(bad).expect_err("malformed reply must return Err(PipeError)");
        assert!(!err.retryable);
    }
}

#[cfg(windows)]
#[test]
fn verified_pipe_passes_same_user_and_rejects_pid_mismatch_before_sending_token() {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;
    use windows_sys::Win32::Foundation::{GetLastError, ERROR_PIPE_CONNECTED};
    use windows_sys::Win32::Storage::FileSystem::{
        FlushFileBuffers, ReadFile, WriteFile, FILE_FLAG_FIRST_PIPE_INSTANCE, PIPE_ACCESS_DUPLEX,
    };
    use windows_sys::Win32::System::Pipes::{
        ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, PIPE_READMODE_BYTE, PIPE_TYPE_BYTE,
        PIPE_WAIT,
    };

    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let dir = strip_verbatim_prefix(&std::env::temp_dir()).join(format!(
        "gb-pipe-auth-{}-{}",
        std::process::id(),
        stamp
    ));
    fs::create_dir_all(&dir).unwrap();

    let hash16 = compute_windows_state_hash16(&dir);
    let self_pid = std::process::id();
    let token = format!("{:064x}", stamp);

    // Case 1: Matching server PID & same user SID succeeds and receives injected authToken
    let ok_rand = format!("{:016x}", (stamp & 0xffff_ffff_ffff_ffff) as u64);
    let ok_pipe_name = format!(r"\\.\pipe\gravitybox-{}-{}", hash16, ok_rand);
    let ok_pipe_w = win_impl::to_wide_null(&ok_pipe_name);
    let raw_ok_srv = unsafe {
        CreateNamedPipeW(
            ok_pipe_w.as_ptr(),
            PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE,
            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT,
            1,
            4096,
            4096,
            0,
            std::ptr::null(),
        )
    };
    let ok_srv = win_impl::OwnedHandle::new(raw_ok_srv).expect("create ok test pipe");
    let ok_srv_raw = ok_srv.0 as usize;
    let expected_token = token.clone();
    let srv_thread = std::thread::spawn(move || {
        let h = ok_srv_raw as windows_sys::Win32::Foundation::HANDLE;
        let connected = unsafe { ConnectNamedPipe(h, std::ptr::null_mut()) };
        assert!(connected != 0 || unsafe { GetLastError() } == ERROR_PIPE_CONNECTED);
        let mut buf = [0u8; 2048];
        let mut n: u32 = 0;
        assert!(
            unsafe {
                ReadFile(
                    h,
                    buf.as_mut_ptr(),
                    buf.len() as u32,
                    &mut n,
                    std::ptr::null_mut(),
                )
            } != 0
        );
        let req: Value = serde_json::from_slice(&buf[..n as usize]).unwrap();
        assert_eq!(req.get("command").and_then(|v| v.as_str()), Some("ping"));
        assert_eq!(
            req.get("authToken").and_then(|v| v.as_str()),
            Some(expected_token.as_str())
        );
        let reply = b"{\"ok\":true,\"verified\":true}\n";
        let mut wn: u32 = 0;
        unsafe {
            WriteFile(
                h,
                reply.as_ptr(),
                reply.len() as u32,
                &mut wn,
                std::ptr::null_mut(),
            );
            FlushFileBuffers(h);
            DisconnectNamedPipe(h);
        }
    });

    fs::write(
        dir.join(IPC_SESSION_FILENAME),
        serde_json::to_string(&json!({
            "schema": 1,
            "pipeName": ok_pipe_name,
            "authToken": token,
            "pid": self_pid,
            "createdAt": "2026-11-23T00:00:00.000Z"
        }))
        .unwrap(),
    )
    .unwrap();

    let resp = send_session_ndjson_request(&dir, &json!({ "command": "ping" }), Duration::from_secs(3))
        .expect("verified same-user pipe request must succeed");
    assert_eq!(resp.get("verified").and_then(|v| v.as_bool()), Some(true));
    srv_thread.join().unwrap();
    drop(ok_srv);

    // Case 2: Mismatched session PID must reject immediately BEFORE writing any bytes (zero token leak)
    let bad_rand = format!(
        "{:016x}",
        ((stamp ^ 0x55aa_55aa_55aa_55aa) & 0xffff_ffff_ffff_ffff) as u64
    );
    let bad_pipe_name = format!(r"\\.\pipe\gravitybox-{}-{}", hash16, bad_rand);
    let bad_pipe_w = win_impl::to_wide_null(&bad_pipe_name);
    let raw_bad_srv = unsafe {
        CreateNamedPipeW(
            bad_pipe_w.as_ptr(),
            PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE,
            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT,
            1,
            4096,
            4096,
            0,
            std::ptr::null(),
        )
    };
    let bad_srv = win_impl::OwnedHandle::new(raw_bad_srv).expect("create bad test pipe");
    let bad_srv_raw = bad_srv.0 as usize;
    let received_any_bytes = Arc::new(AtomicBool::new(false));
    let received_flag = Arc::clone(&received_any_bytes);
    let bad_thread = std::thread::spawn(move || {
        let h = bad_srv_raw as windows_sys::Win32::Foundation::HANDLE;
        let connected = unsafe { ConnectNamedPipe(h, std::ptr::null_mut()) };
        if connected != 0 || unsafe { GetLastError() } == ERROR_PIPE_CONNECTED {
            let mut buf = [0u8; 256];
            let mut n: u32 = 0;
            let ok = unsafe {
                ReadFile(
                    h,
                    buf.as_mut_ptr(),
                    buf.len() as u32,
                    &mut n,
                    std::ptr::null_mut(),
                )
            };
            if ok != 0 && n > 0 {
                received_flag.store(true, Ordering::SeqCst);
            }
            unsafe {
                DisconnectNamedPipe(h);
            }
        }
    });

    fs::write(
        dir.join(IPC_SESSION_FILENAME),
        serde_json::to_string(&json!({
            "schema": 1,
            "pipeName": bad_pipe_name,
            "authToken": token,
            "pid": self_pid.saturating_add(1),
            "createdAt": "2026-11-23T00:00:00.000Z"
        }))
        .unwrap(),
    )
    .unwrap();

    let err = send_session_ndjson_request(&dir, &json!({ "command": "ping" }), Duration::from_secs(3))
        .expect_err("mismatched PID must be rejected");
    assert!(!err.retryable);
    assert!(!err.message.contains(&token));
    bad_thread.join().unwrap();
    assert!(
        !received_any_bytes.load(Ordering::SeqCst),
        "client must NEVER write authToken or any byte when server PID mismatches"
    );
    drop(bad_srv);

    // Case 3 (VC-P1-22): Mismatched expected executable image must reject BEFORE sending authToken
    let exe_rand = format!(
        "{:016x}",
        ((stamp ^ 0xa55a_a55a_a55a_a55a) & 0xffff_ffff_ffff_ffff) as u64
    );
    let exe_pipe_name = format!(r"\\.\pipe\gravitybox-{}-{}", hash16, exe_rand);
    let exe_pipe_w = win_impl::to_wide_null(&exe_pipe_name);
    let raw_exe_srv = unsafe {
        CreateNamedPipeW(
            exe_pipe_w.as_ptr(),
            PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE,
            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT,
            1,
            4096,
            4096,
            0,
            std::ptr::null(),
        )
    };
    let exe_srv = win_impl::OwnedHandle::new(raw_exe_srv).expect("create exe test pipe");
    let exe_srv_raw = exe_srv.0 as usize;
    let exe_received = Arc::new(AtomicBool::new(false));
    let exe_received_flag = Arc::clone(&exe_received);
    let exe_thread = std::thread::spawn(move || {
        let h = exe_srv_raw as windows_sys::Win32::Foundation::HANDLE;
        let connected = unsafe { ConnectNamedPipe(h, std::ptr::null_mut()) };
        if connected != 0 || unsafe { GetLastError() } == ERROR_PIPE_CONNECTED {
            let mut buf = [0u8; 256];
            let mut n: u32 = 0;
            let ok = unsafe {
                ReadFile(
                    h,
                    buf.as_mut_ptr(),
                    buf.len() as u32,
                    &mut n,
                    std::ptr::null_mut(),
                )
            };
            if ok != 0 && n > 0 {
                exe_received_flag.store(true, Ordering::SeqCst);
            }
            unsafe {
                DisconnectNamedPipe(h);
            }
        }
    });
    let exe_session = WindowsIpcSession {
        schema: 1,
        pipe_name: exe_pipe_name,
        auth_token: token.clone(),
        pid: self_pid,
        created_at: "2026-11-23T00:00:00.000Z".to_string(),
    };
    let exe_err = win_impl::send_authenticated_request_with_exe(
        &exe_session,
        &json!({ "command": "ping" }),
        Duration::from_secs(3),
        Some("node.exe"),
    )
    .expect_err("mismatched expected_exe must be rejected");
    assert!(!exe_err.retryable);
    exe_thread.join().unwrap();
    assert!(
        !exe_received.load(Ordering::SeqCst),
        "client must NEVER write authToken when server executable mismatches"
    );
    drop(exe_srv);

    // Case 4 (XCORE-01): Structured `{ ok: false, errorCode, retryAt }` JSON reply is returned
    // verbatim as `Ok(Value)` rather than collapsed into a plain `Err(PipeError)` string.
    let err_rand = format!(
        "{:016x}",
        ((stamp ^ 0x33cc_33cc_33cc_33cc) & 0xffff_ffff_ffff_ffff) as u64
    );
    let err_pipe_name = format!(r"\\.\pipe\gravitybox-{}-{}", hash16, err_rand);
    let err_pipe_w = win_impl::to_wide_null(&err_pipe_name);
    let raw_err_srv = unsafe {
        CreateNamedPipeW(
            err_pipe_w.as_ptr(),
            PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE,
            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT,
            1,
            4096,
            4096,
            0,
            std::ptr::null(),
        )
    };
    let err_srv = win_impl::OwnedHandle::new(raw_err_srv).expect("create ok:false test pipe");
    let err_srv_raw = err_srv.0 as usize;
    let err_thread = std::thread::spawn(move || {
        let h = err_srv_raw as windows_sys::Win32::Foundation::HANDLE;
        let connected = unsafe { ConnectNamedPipe(h, std::ptr::null_mut()) };
        assert!(connected != 0 || unsafe { GetLastError() } == ERROR_PIPE_CONNECTED);
        let mut buf = [0u8; 2048];
        let mut n: u32 = 0;
        assert!(
            unsafe {
                ReadFile(
                    h,
                    buf.as_mut_ptr(),
                    buf.len() as u32,
                    &mut n,
                    std::ptr::null_mut(),
                )
            } != 0
        );
        let reply = b"{\"ok\":false,\"error\":\"rate limited\",\"errorCode\":\"rate_limited\",\"retryAt\":1735100000000}\n";
        let mut wn: u32 = 0;
        unsafe {
            WriteFile(
                h,
                reply.as_ptr(),
                reply.len() as u32,
                &mut wn,
                std::ptr::null_mut(),
            );
            FlushFileBuffers(h);
            DisconnectNamedPipe(h);
        }
    });
    fs::write(
        dir.join(IPC_SESSION_FILENAME),
        serde_json::to_string(&json!({
            "schema": 1,
            "pipeName": err_pipe_name,
            "authToken": token,
            "pid": self_pid,
            "createdAt": "2026-11-23T00:00:00.000Z"
        }))
        .unwrap(),
    )
    .unwrap();
    let structured_resp = send_session_ndjson_request(
        &dir,
        &json!({ "command": "release_update_check" }),
        Duration::from_secs(3),
    )
    .expect("structured ok:false JSON reply must return Ok(Value)");
    assert_eq!(structured_resp.get("ok").and_then(|v| v.as_bool()), Some(false));
    assert_eq!(
        structured_resp.get("errorCode").and_then(|v| v.as_str()),
        Some("rate_limited")
    );
    assert_eq!(
        structured_resp.get("retryAt").and_then(|v| v.as_i64()),
        Some(1735100000000)
    );
    err_thread.join().unwrap();
    drop(err_srv);

    let _ = fs::remove_dir_all(&dir);
}
