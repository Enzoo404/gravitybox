use super::*;
use std::time::{SystemTime, UNIX_EPOCH};
use windows_sys::Win32::Storage::FileSystem::{FILE_FLAG_FIRST_PIPE_INSTANCE, PIPE_ACCESS_DUPLEX};
use windows_sys::Win32::System::Pipes::{CreateNamedPipeW, PIPE_READMODE_BYTE, PIPE_TYPE_BYTE, PIPE_WAIT};

fn unique_test_pipe_name(tag: &str) -> String {
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    format!(r"\\.\pipe\gravitybox-unit-{tag}-{}-{nanos}", std::process::id())
}

fn create_test_pipe(pipe_name: &str) -> OwnedHandle {
    let pipe_w = to_wide_null(pipe_name);
    let raw = unsafe {
        CreateNamedPipeW(
            pipe_w.as_ptr(),
            PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE,
            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT,
            1,
            4096,
            4096,
            0,
            ptr::null(),
        )
    };
    OwnedHandle::new(raw).expect("CreateNamedPipeW with FILE_FLAG_FIRST_PIPE_INSTANCE")
}

#[test]
fn rejects_disallowed_pipe_prefixes_and_traversal() {
    for bad in [
        r"\\.\pipe\other-app",
        r"\\.\pipe\gravitybox-",
        r"\\?\pipe\gravitybox-abc",
        r"\\.\pipe\gravitybox-..\evil",
        r"\\.\pipe\gravitybox-foo\bar",
        r"\\.\pipe\gravitybox-foo/bar",
        r"\\.\pipe\gravitybox-foo bar",
        "\\\\.\\pipe\\gravitybox-foo\0bar",
    ] {
        let err = verify_pipe_server(bad, None, None).unwrap_err();
        assert_eq!(err.code, "INVALID_ARGS", "expected INVALID_ARGS for {bad}");
    }
}

#[test]
fn exe_matches_filter_prevents_directory_name_spoofing() {
    // Exact filename match (case-insensitive)
    assert!(exe_matches_filter(
        r"C:\Program Files\nodejs\node.exe",
        "node.exe"
    ));
    assert!(exe_matches_filter(
        r"C:\Program Files\nodejs\node.exe",
        "NODE.EXE"
    ));
    // Directory-name spoofing MUST be rejected
    assert!(!exe_matches_filter(r"C:\evil\node.exe\malware.exe", "node.exe"));
    // Substring / partial filename MUST be rejected
    assert!(!exe_matches_filter(r"C:\Program Files\nodejs\node.exe", "node"));
    assert!(!exe_matches_filter(
        r"C:\Program Files\nodejs\fake-node.exe",
        "node.exe"
    ));
    // Full-path filter requires exact normalized path equality
    assert!(exe_matches_filter(
        r"C:\Program Files\nodejs\node.exe",
        r"C:/Program Files/nodejs/node.exe"
    ));
    assert!(!exe_matches_filter(
        r"C:\evil\Program Files\nodejs\node.exe",
        r"C:\Program Files\nodejs\node.exe"
    ));
    assert!(!exe_matches_filter(
        r"C:\Program Files\nodejs\node.exe",
        r"nodejs\node.exe"
    ));
}

#[test]
fn verifies_in_process_named_pipe_server_identity() {
    let self_pid = std::process::id();
    let current_exe = std::env::current_exe().expect("current_exe");
    let exact_exe_name = current_exe
        .file_name()
        .expect("exe filename")
        .to_string_lossy()
        .to_string();
    let exact_exe_full = current_exe.to_string_lossy().to_string();

    // 1. Matching current process PID and exact executable filename
    let pipe_ok = unique_test_pipe_name("self-ok");
    let _server_ok = create_test_pipe(&pipe_ok);
    let ok_res = verify_pipe_server(&pipe_ok, Some(self_pid), Some(&exact_exe_name))
        .expect("verify_pipe_server match");
    assert!(ok_res.ok);
    assert!(ok_res.verified);
    assert!(ok_res.same_user_sid);
    assert_eq!(ok_res.server_pid, Some(self_pid));
    assert_eq!(ok_res.pipe_name, pipe_ok);
    assert!(!ok_res.exe_path.is_empty());
    assert!(ok_res.reason.is_none());

    // 2. Matching exact full executable path
    let pipe_full = unique_test_pipe_name("self-full");
    let _server_full = create_test_pipe(&pipe_full);
    let full_res = verify_pipe_server(&pipe_full, Some(self_pid), Some(&exact_exe_full))
        .expect("verify_pipe_server full path match");
    assert!(full_res.ok);
    assert!(full_res.verified);
    assert!(full_res.same_user_sid);

    // 3. Mismatched expected PID
    let pipe_pid = unique_test_pipe_name("self-pid");
    let _server_pid = create_test_pipe(&pipe_pid);
    let wrong_pid = self_pid.saturating_add(1);
    let pid_mismatch =
        verify_pipe_server(&pipe_pid, Some(wrong_pid), None).expect("verify_pipe_server pid_mismatch");
    assert!(pid_mismatch.ok);
    assert!(!pid_mismatch.verified);
    assert!(pid_mismatch.same_user_sid);
    assert_eq!(pid_mismatch.server_pid, Some(self_pid));
    assert_eq!(pid_mismatch.reason.as_deref(), Some("pid_mismatch"));

    // 4. Mismatched expected exe (including non-exact substring)
    let pipe_exe = unique_test_pipe_name("self-exe");
    let _server_exe = create_test_pipe(&pipe_exe);
    let exe_mismatch = verify_pipe_server(&pipe_exe, Some(self_pid), Some("gravitybox_win_helper"))
        .expect("verify_pipe_server exe_mismatch");
    assert!(exe_mismatch.ok);
    assert!(!exe_mismatch.verified);
    assert!(exe_mismatch.same_user_sid);
    assert_eq!(exe_mismatch.reason.as_deref(), Some("exe_mismatch"));
}

#[test]
fn reports_pipe_not_found_when_missing() {
    let missing = unique_test_pipe_name("missing");
    let res = verify_pipe_server(&missing, None, None).expect("verify missing pipe");
    assert!(res.ok);
    assert!(!res.verified);
    assert!(!res.same_user_sid);
    assert!(res.server_pid.is_none());
    assert_eq!(res.reason.as_deref(), Some("pipe_not_found"));
}

#[test]
fn pipe_identity_policy_blocks_cross_user_low_il_and_non_elevated_token_owner() {
    use super::policy::{
        evaluate_pipe_server_identity, is_allowed_file_owner_sid, PipeIdentityFailure, PipePeerIdentityInput,
        SECURITY_MANDATORY_HIGH_RID, SECURITY_MANDATORY_LOW_RID, SECURITY_MANDATORY_MEDIUM_RID,
    };

    let user_a = b"S-1-5-21-1-2-3-1001";
    let user_b = b"S-1-5-21-1-2-3-1002";
    let admins = b"S-1-5-32-544";

    // Cross-user pipe server rejected even with matching PID/IL/exe
    assert_eq!(
        evaluate_pipe_server_identity(&PipePeerIdentityInput {
            self_user_sid: Some(user_a),
            server_user_sid: Some(user_b),
            self_integrity_rid: Some(SECURITY_MANDATORY_MEDIUM_RID),
            server_integrity_rid: Some(SECURITY_MANDATORY_MEDIUM_RID),
            server_pid: 1234,
            expected_pid: Some(1234),
            exe_matches: true,
        }),
        Err(PipeIdentityFailure::Sid)
    );

    // Same-user Low-IL pipe squatter rejected
    assert_eq!(
        evaluate_pipe_server_identity(&PipePeerIdentityInput {
            self_user_sid: Some(user_a),
            server_user_sid: Some(user_a),
            self_integrity_rid: Some(SECURITY_MANDATORY_MEDIUM_RID),
            server_integrity_rid: Some(SECURITY_MANDATORY_LOW_RID),
            server_pid: 1234,
            expected_pid: Some(1234),
            exe_matches: true,
        }),
        Err(PipeIdentityFailure::Integrity)
    );

    // Elevated TokenOwner (BUILTIN\Administrators) accepted ONLY when elevated, never at Medium-IL
    assert!(is_allowed_file_owner_sid(
        Some(admins),
        Some(user_a),
        Some(admins),
        Some(SECURITY_MANDATORY_HIGH_RID)
    ));
    assert!(!is_allowed_file_owner_sid(
        Some(admins),
        Some(user_a),
        Some(admins),
        Some(SECURITY_MANDATORY_MEDIUM_RID)
    ));
    assert!(!is_allowed_file_owner_sid(
        Some(user_b),
        Some(user_a),
        Some(admins),
        Some(SECURITY_MANDATORY_HIGH_RID)
    ));
}
