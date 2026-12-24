use super::*;

#[test]
fn app_processes_finds_current_test_process() {
    let exe = std::env::current_exe().expect("current_exe");
    let dir = exe.parent().expect("parent").to_string_lossy().to_string();
    let res = app_processes(&[dir]).expect("app_processes");
    assert!(res.ok);
    let self_pid = std::process::id();
    assert!(res.processes.iter().any(|p| p.pid == self_pid));
}

#[test]
fn app_processes_access_denied_policy_enforces_core_exes_even_without_prefixes() {
    let empty: Vec<String> = Vec::new();
    let scoped = vec![r"C:\Program Files\Antigravity".to_string()];

    assert!(should_fail_on_access_denied(
        &empty,
        ERROR_ACCESS_DENIED,
        "Antigravity.exe"
    ));
    assert!(should_fail_on_access_denied(
        &empty,
        ERROR_ACCESS_DENIED,
        "antigravity.exe"
    ));
    assert!(should_fail_on_access_denied(
        &empty,
        ERROR_ACCESS_DENIED,
        "language_server_windows_x64.exe"
    ));
    assert!(!should_fail_on_access_denied(
        &empty,
        ERROR_ACCESS_DENIED,
        "agy.exe"
    ));
    assert!(should_fail_on_access_denied(
        &scoped,
        ERROR_ACCESS_DENIED,
        "agy.exe"
    ));
    assert!(!should_fail_on_access_denied(
        &scoped,
        ERROR_ACCESS_DENIED,
        "svchost.exe"
    ));
    assert!(!should_fail_on_access_denied(&empty, 0, "Antigravity.exe"));
}

#[test]
fn session_filter_skips_other_sessions_but_fails_closed_for_same_or_unknown_session() {
    let mut sessions = HashMap::new();
    sessions.insert(100, 1);
    sessions.insert(200, 1);
    sessions.insert(300, 2);

    assert!(!is_other_session(&sessions, Some(1), 200));
    assert!(is_other_session(&sessions, Some(1), 300));
    assert!(!is_other_session(&sessions, Some(1), 999));
    assert!(!is_other_session(&sessions, None, 300));

    assert!(!should_fail_on_access_denied_for_session(
        &[],
        ERROR_ACCESS_DENIED,
        "Antigravity.exe",
        true
    ));
    assert!(should_fail_on_access_denied_for_session(
        &[],
        ERROR_ACCESS_DENIED,
        "Antigravity.exe",
        false
    ));
    assert!(should_fail_on_access_denied_for_session(
        &[],
        ERROR_ACCESS_DENIED,
        "language_server_windows_x64.exe",
        false
    ));
}

#[test]
fn snapshot_process_sessions_records_current_process() {
    let sessions = snapshot_process_sessions();
    assert!(
        sessions.contains_key(&std::process::id()),
        "expected NtQuerySystemInformation to include current test pid"
    );
}

#[test]
fn proxy_inspect_candidate_exe_filters_before_opening_handles() {
    assert!(is_proxy_inspect_candidate_exe("Antigravity.exe"));
    assert!(is_proxy_inspect_candidate_exe("antigravity.exe"));
    assert!(is_proxy_inspect_candidate_exe("language_server_windows_x64.exe"));
    assert!(!is_proxy_inspect_candidate_exe("chrome.exe"));
    assert!(!is_proxy_inspect_candidate_exe("explorer.exe"));
    assert!(!is_proxy_inspect_candidate_exe("svchost.exe"));
}

#[test]
fn classify_proxy_inspect_kind_selects_main_and_language_server_only() {
    let mut parents = HashMap::new();
    let mut names = HashMap::new();
    parents.insert(10, 1);
    parents.insert(11, 10);
    parents.insert(12, 10);
    names.insert(1, "explorer.exe".to_string());
    names.insert(10, "Antigravity.exe".to_string());
    names.insert(11, "Antigravity.exe".to_string());
    names.insert(12, "language_server_windows_x64.exe".to_string());

    assert_eq!(
        classify_proxy_inspect_kind(
            10,
            r"C:\Antigravity\Antigravity.exe",
            r#""C:\Antigravity\Antigravity.exe" --remote-debugging-port=0"#,
            &parents,
            &names
        ),
        Some("main")
    );
    assert_eq!(
        classify_proxy_inspect_kind(
            11,
            r"C:\Antigravity\Antigravity.exe",
            r#""C:\Antigravity\Antigravity.exe" --type=renderer"#,
            &parents,
            &names
        ),
        None
    );
    assert_eq!(
        classify_proxy_inspect_kind(11, r"C:\Antigravity\Antigravity.exe", "", &parents, &names),
        None
    );
    assert_eq!(
        classify_proxy_inspect_kind(10, r"C:\Antigravity\Antigravity.exe", "", &parents, &names),
        Some("main")
    );
    assert_eq!(
        classify_proxy_inspect_kind(
            12,
            r"C:\Antigravity\resources\language_server_windows_x64.exe",
            "",
            &parents,
            &names
        ),
        Some("language_server")
    );
    assert_eq!(
        classify_proxy_inspect_kind(
            13,
            r"C:\Antigravity\chrome_crashpad_handler.exe",
            "",
            &parents,
            &names
        ),
        None
    );
}

#[test]
fn classify_app_process_role_ignores_crashpad_substring_in_ordinary_args() {
    let parents = HashMap::new();
    let names = HashMap::new();
    assert_eq!(
        classify_app_process_role(
            100,
            r"C:\Antigravity\Antigravity.exe",
            r#""C:\Antigravity\Antigravity.exe" C:\workspace\chrome_crashpad_handler.rs"#,
            &parents,
            &names
        ),
        "ui"
    );
    assert_eq!(
        classify_app_process_role(
            101,
            r"C:\Antigravity\chrome_crashpad_handler.exe",
            r#""C:\Antigravity\chrome_crashpad_handler.exe" --monitor-self"#,
            &parents,
            &names
        ),
        "crashpad"
    );
    assert_eq!(
        classify_app_process_role(
            102,
            "",
            r#""C:\Antigravity\chrome_crashpad_handler.exe" --monitor-self"#,
            &parents,
            &names
        ),
        "crashpad"
    );
}

#[test]
fn resolve_current_user_sid_handles_success_token_failure_and_null_sid() {
    let (self_user, self_sid) = resolve_current_user_sid().expect("resolve current user SID");
    assert!(!self_sid.is_null());
    assert!(process_has_same_user_sid(
        unsafe { windows_sys::Win32::System::Threading::GetCurrentProcess() },
        self_sid
    ));
    drop(self_user);

    let token_err = resolve_current_user_sid_with::<(), _, _>(|| Err(ERROR_ACCESS_DENIED), |_| None)
        .expect_err("token read failure must deny enumeration");
    assert_eq!(token_err.code, "WIN32_ERROR");

    let none_err = resolve_current_user_sid_with(|| Ok(()), |_| None).expect_err("None SID must deny");
    assert_eq!(none_err.code, "TOKEN_SID_FAILED");

    let null_err = resolve_current_user_sid_with(|| Ok(()), |_| Some(std::ptr::null_mut()))
        .expect_err("null SID pointer must deny");
    assert_eq!(null_err.code, "TOKEN_SID_FAILED");

    assert!(!process_has_same_user_sid(
        unsafe { windows_sys::Win32::System::Threading::GetCurrentProcess() },
        std::ptr::null_mut()
    ));
}

#[test]
fn sid_filter_rejects_external_user_preserves_elevated_same_user_and_skips_vanished_process() {
    use windows_sys::Win32::Foundation::ERROR_INVALID_PARAMETER;
    use windows_sys::Win32::Security::{CreateWellKnownSid, WinWorldSid};
    use windows_sys::Win32::System::Threading::GetCurrentProcess;

    let (self_user, self_sid) = resolve_current_user_sid().expect("resolve current user SID");
    let mut world_sid_buf = [0u8; 68];
    let mut world_sid_len = world_sid_buf.len() as u32;
    let created = unsafe {
        CreateWellKnownSid(
            WinWorldSid,
            std::ptr::null_mut(),
            world_sid_buf.as_mut_ptr() as *mut c_void,
            &mut world_sid_len,
        )
    };
    assert_ne!(created, 0, "CreateWellKnownSid(WinWorldSid) should succeed");
    assert!(
        !process_has_same_user_sid(
            unsafe { GetCurrentProcess() },
            world_sid_buf.as_mut_ptr() as *mut c_void
        ),
        "process owned by another SID must be excluded"
    );

    assert!(process_has_same_user_sid(
        unsafe { GetCurrentProcess() },
        self_sid
    ));
    let owner = crate::util::TokenOwnerBuffer::from_current_process()
        .expect("TokenOwner should be readable for current process");
    assert!(owner.sid_ptr().is_some());

    let vanished = should_include_process_for_current_user(
        Err(ERROR_INVALID_PARAMETER),
        &[],
        "Antigravity.exe",
        false,
        self_sid,
    )
    .expect("vanished process should be skipped cleanly");
    assert!(vanished.is_none());

    let denied = match should_include_process_for_current_user(
        Err(ERROR_ACCESS_DENIED),
        &[],
        "Antigravity.exe",
        false,
        self_sid,
    ) {
        Err(err) => err,
        Ok(_) => panic!("access denied on core exe in same session must fail closed"),
    };
    assert_eq!(denied.code, "ACCESS_DENIED");

    drop(self_user);
}
