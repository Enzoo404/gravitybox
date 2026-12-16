use super::*;

#[test]
fn validate_close_prefix_rejects_dangerous_inputs() {
    for bad in [
        "",
        "   ",
        "C:\\Apps\\bad\0dir",
        r"C:\Apps\*",
        r"C:\Apps\App?",
        "Antigravity",
        r".\Antigravity",
        r"..\Antigravity",
        r"C:Antigravity",
        r"\Program Files\Antigravity",
        r"C:\Program Files\..\Windows\System32",
        r"C:\Apps\a\..\b",
        r"C:\Apps\..",
        r"\\server\share\Antigravity",
        r"\\?\UNC\server\share\Antigravity",
        r"\\?\uNc\server\share\Antigravity",
        r"\\.\pipe\gravitybox-test",
        r"C:\",
        r"C:/",
        r"D:\\\",
        r"C:\Windows",
        r"C:\Windows\",
        r"c:/windows/system32",
        r"C:\Windows\System32\cmd.exe",
    ] {
        let err = validate_close_prefix(bad).unwrap_err();
        assert_eq!(err.code, "INVALID_ARGS", "expected INVALID_ARGS for {bad}");
        let close_err = app_graceful_close(&[bad.to_string()], GracefulCloseOptions::default()).unwrap_err();
        assert_eq!(close_err.code, "INVALID_ARGS");
    }

    if let Ok(sys_root) = std::env::var("SystemRoot") {
        assert_eq!(validate_close_prefix(&sys_root).unwrap_err().code, "INVALID_ARGS");
        assert_eq!(
            validate_close_prefix(&format!(r"{sys_root}\System32"))
                .unwrap_err()
                .code,
            "INVALID_ARGS"
        );
    }

    // Valid local application directories must pass
    assert!(validate_close_prefix(r"C:\Program Files\Antigravity").is_ok());
    assert!(validate_close_prefix(r"C:\Users\demo\AppData\Local\Programs\Antigravity").is_ok());
}

#[test]
fn select_root_pids_identifies_tree_roots() {
    let tree = vec![
        MatchedProcess {
            pid: 100,
            parent_pid: 1,
            creation_time: None,
        },
        MatchedProcess {
            pid: 101,
            parent_pid: 100,
            creation_time: None,
        },
        MatchedProcess {
            pid: 102,
            parent_pid: 101,
            creation_time: None,
        },
        MatchedProcess {
            pid: 200,
            parent_pid: 55,
            creation_time: None,
        },
    ];
    assert_eq!(select_root_pids(&tree), vec![100, 200]);

    // Degenerate cycle fallback returns all matched PIDs
    let cycle = vec![
        MatchedProcess {
            pid: 10,
            parent_pid: 20,
            creation_time: None,
        },
        MatchedProcess {
            pid: 20,
            parent_pid: 10,
            creation_time: None,
        },
    ];
    assert_eq!(select_root_pids(&cycle), vec![10, 20]);
}

#[test]
fn window_snapshot_visible_guard_and_target_priority() {
    let mut snap = WindowSnapshot::default();
    assert!(!snap.has_visible());
    assert!(snap.visible_close_targets().is_empty());
    assert!(snap.hidden_close_targets().is_empty());

    let h_hidden = 1usize as HWND;
    let h_owned_vis = 2usize as HWND;
    let h_unowned_vis = 3usize as HWND;

    snap.hidden_unowned.push(h_hidden);
    assert!(!snap.has_visible());
    assert_eq!(snap.hidden_close_targets(), &[h_hidden]);

    // Even an owned visible dialog (e.g. Save changes prompt) triggers has_visible()
    snap.visible_owned.push(h_owned_vis);
    assert!(snap.has_visible());
    assert_eq!(snap.visible_close_targets(), &[h_owned_vis]);

    // When unowned visible window also exists, visible_close_targets prioritizes unowned main window
    snap.visible_unowned.push(h_unowned_vis);
    assert!(snap.has_visible());
    assert_eq!(snap.visible_close_targets(), &[h_unowned_vis]);
}

#[test]
fn app_graceful_close_returns_closed_when_no_matching_process() {
    let res = app_graceful_close(
        &[r"C:\__gravitybox_nonexistent_app_dir__".to_string()],
        GracefulCloseOptions {
            timeout_ms: 200,
            confirm_background_exit: false,
            grace_ms: 100,
            include_detached_daemons: false,
        },
    )
    .expect("app_graceful_close");
    assert!(res.ok);
    assert!(res.closed);
    assert!(res.remaining_pids.is_empty());
    assert_eq!(res.reason.as_deref(), Some("clean_exit"));
}

struct TempDummyHarness {
    dir: std::path::PathBuf,
    children: Vec<std::process::Child>,
}

impl TempDummyHarness {
    fn new(tag: &str) -> Self {
        use std::time::{SystemTime, UNIX_EPOCH};
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "gravitybox-close-test-{tag}-{}-{nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).expect("create temp test dir");
        Self {
            dir,
            children: Vec::new(),
        }
    }

    fn spawn_dummy(&mut self, exe_name: &str, ping_count: &str) -> u32 {
        use std::os::windows::process::CommandExt;
        use std::process::{Command, Stdio};
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;

        let sys_root = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".to_string());
        let src_ping = std::path::PathBuf::from(sys_root)
            .join("System32")
            .join("PING.EXE");
        let dst = self.dir.join(exe_name);
        if !dst.exists() {
            std::fs::copy(&src_ping, &dst).expect("copy ping.exe to temp dir");
        }
        let child = Command::new(&dst)
            .args(["127.0.0.1", "-n", ping_count])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .expect("spawn dummy process");
        let pid = child.id();
        self.children.push(child);
        pid
    }

    fn dir_str(&self) -> String {
        self.dir.to_string_lossy().to_string()
    }
}

impl Drop for TempDummyHarness {
    fn drop(&mut self) {
        for child in &mut self.children {
            let _ = child.kill();
            let _ = child.wait();
        }
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

#[test]
fn app_graceful_close_default_mode_reports_background_resident_and_never_kills() {
    let mut harness = TempDummyHarness::new("default");
    let pid = harness.spawn_dummy("Antigravity_bg.exe", "30");

    let res = app_graceful_close(
        &[harness.dir_str()],
        GracefulCloseOptions {
            timeout_ms: 5000,
            confirm_background_exit: false,
            grace_ms: 200,
            include_detached_daemons: false,
        },
    )
    .expect("app_graceful_close default");

    assert!(res.ok);
    assert!(!res.closed);
    assert_eq!(res.reason.as_deref(), Some("background_resident"));
    assert!(res.remaining_pids.contains(&pid));
    assert!(
        harness.children[0].try_wait().unwrap().is_none(),
        "default mode must never force-kill headless background process"
    );
}

#[test]
fn app_graceful_close_confirm_background_exit_cleans_up_windowless_processes() {
    let mut harness = TempDummyHarness::new("confirm-bg");
    let _pid1 = harness.spawn_dummy("Antigravity_main.exe", "30");
    let _pid2 = harness.spawn_dummy("Antigravity_sidecar.exe", "30");

    let res = app_graceful_close(
        &[harness.dir_str()],
        GracefulCloseOptions {
            timeout_ms: 5000,
            confirm_background_exit: true,
            grace_ms: 250,
            include_detached_daemons: false,
        },
    )
    .expect("app_graceful_close confirm_background_exit");

    assert!(res.ok);
    assert!(res.closed);
    assert!(res.remaining_pids.is_empty());
    assert_eq!(res.reason.as_deref(), Some("background_terminated"));

    for child in &mut harness.children {
        let status = child.wait().expect("wait terminated dummy");
        assert!(!status.success());
    }
}

#[test]
fn app_graceful_close_reports_clean_exit_when_process_exits_naturally() {
    let mut harness = TempDummyHarness::new("clean");
    let _pid = harness.spawn_dummy("Antigravity_short.exe", "2");

    let res = app_graceful_close(
        &[harness.dir_str()],
        GracefulCloseOptions {
            timeout_ms: 5000,
            confirm_background_exit: true,
            grace_ms: 800,
            include_detached_daemons: false,
        },
    )
    .expect("app_graceful_close clean exit");

    assert!(res.ok);
    assert!(res.closed);
    assert!(res.remaining_pids.is_empty());
    assert_eq!(res.reason.as_deref(), Some("clean_exit"));
}

#[test]
fn close_timing_clamps_extreme_timeouts_and_adapts_short_stable_duration() {
    let (t_max, g_max, s_max) = compute_close_timing(GracefulCloseOptions {
        timeout_ms: u64::MAX,
        confirm_background_exit: false,
        grace_ms: u64::MAX,
        include_detached_daemons: false,
    });
    assert_eq!(t_max, Duration::from_millis(MAX_CLOSE_TIMEOUT_MS));
    assert_eq!(g_max, Duration::from_millis(MAX_CLOSE_GRACE_MS));
    assert_eq!(s_max, ZERO_VISIBLE_STABLE_DURATION);
    let _ = Instant::now() + t_max;
    let _ = Instant::now() + g_max;

    let (t_short, g_short, s_short) = compute_close_timing(GracefulCloseOptions {
        timeout_ms: 1000,
        confirm_background_exit: true,
        grace_ms: 250,
        include_detached_daemons: false,
    });
    assert_eq!(t_short, Duration::from_millis(1000));
    assert_eq!(g_short, Duration::from_millis(250));
    assert_eq!(s_short, Duration::from_millis(500));

    let (t_normal, _, s_normal) = compute_close_timing(GracefulCloseOptions {
        timeout_ms: 18_000,
        confirm_background_exit: false,
        grace_ms: 2500,
        include_detached_daemons: false,
    });
    assert_eq!(t_normal, Duration::from_millis(18_000));
    assert_eq!(s_normal, ZERO_VISIBLE_STABLE_DURATION);
}

#[test]
fn app_graceful_close_handles_extreme_timeout_and_short_timeout_bounds() {
    let res_max = app_graceful_close(
        &[r"C:\__gravitybox_nonexistent_app_dir__".to_string()],
        GracefulCloseOptions {
            timeout_ms: u64::MAX,
            confirm_background_exit: false,
            grace_ms: u64::MAX,
            include_detached_daemons: false,
        },
    )
    .expect("u64::MAX timeout must not panic");
    assert!(res_max.ok && res_max.closed);

    let mut harness = TempDummyHarness::new("short-timeout");
    let _pid = harness.spawn_dummy("Antigravity_short_bound.exe", "30");
    let res_short = app_graceful_close(
        &[harness.dir_str()],
        GracefulCloseOptions {
            timeout_ms: 1000,
            confirm_background_exit: true,
            grace_ms: 150,
            include_detached_daemons: false,
        },
    )
    .expect("1000ms timeout must reach stage 2/3");
    assert!(res_short.ok && res_short.closed);
    assert_eq!(res_short.reason.as_deref(), Some("background_terminated"));
}

#[test]
fn close_candidate_filter_excludes_detached_daemon_crashpad_and_unverifiable_non_ui() {
    let mut parents = HashMap::new();
    let mut names = HashMap::new();
    parents.insert(10, 1);
    parents.insert(11, 10);
    parents.insert(12, 10);
    parents.insert(20, 1);
    parents.insert(21, 1);
    parents.insert(22, 10);
    names.insert(1, "explorer.exe".to_string());
    names.insert(10, "Antigravity.exe".to_string());
    names.insert(11, "Antigravity.exe".to_string());
    names.insert(12, "language_server_windows_x64.exe".to_string());
    names.insert(20, "language_server_windows_x64.exe".to_string());
    names.insert(21, "node.exe".to_string());
    names.insert(22, "node.exe".to_string());

    // Main UI & attached Chromium child are closable.
    assert!(should_include_process_for_close(
        10,
        r"C:\Antigravity\Antigravity.exe",
        "",
        false,
        &parents,
        &names,
        false
    ));
    assert!(should_include_process_for_close(
        11,
        r"C:\Antigravity\Antigravity.exe",
        "--type=renderer",
        true,
        &parents,
        &names,
        false
    ));
    // Attached language_server under Antigravity.exe tree with readable VM is UI-owned.
    assert!(should_include_process_for_close(
        12,
        r"C:\Antigravity\resources\language_server_windows_x64.exe",
        "",
        true,
        &parents,
        &names,
        false
    ));
    // Detached language_server & detached sidecar must NEVER be included by default.
    assert!(!should_include_process_for_close(
        20,
        r"C:\Antigravity\resources\language_server_windows_x64.exe",
        "",
        true,
        &parents,
        &names,
        false
    ));
    assert!(!should_include_process_for_close(
        21,
        r"C:\Antigravity\resources\node.exe",
        "node.exe sidecar_sdk/index.js",
        true,
        &parents,
        &names,
        false
    ));
    // Only when explicitly requested via include_detached_daemons are detached daemons included,
    // while crashpad & other processes remain excluded.
    assert!(should_include_process_for_close(
        20,
        r"C:\Antigravity\resources\language_server_windows_x64.exe",
        "",
        true,
        &parents,
        &names,
        true
    ));
    assert!(should_include_process_for_close(
        21,
        r"C:\Antigravity\resources\node.exe",
        "node.exe sidecar_sdk/index.js",
        true,
        &parents,
        &names,
        true
    ));
    assert!(should_include_process_for_close(
        20,
        r"C:\Antigravity\resources\language_server_windows_x64.exe",
        "",
        false,
        &parents,
        &names,
        true
    ));
    // Without VM_READ, unverifiable non-antigravity executables must remain excluded.
    assert!(!should_include_process_for_close(
        22,
        r"C:\Antigravity\resources\node.exe",
        "",
        false,
        &parents,
        &names,
        false
    ));
    assert!(!should_include_process_for_close(
        22,
        r"C:\Antigravity\resources\node.exe",
        "",
        false,
        &parents,
        &names,
        true
    ));
    // Crashpad is always excluded.
    assert!(!should_include_process_for_close(
        30,
        r"C:\Antigravity\chrome_crashpad_handler.exe",
        "",
        true,
        &parents,
        &names,
        false
    ));
    assert!(!should_include_process_for_close(
        30,
        r"C:\Antigravity\chrome_crashpad_handler.exe",
        "",
        true,
        &parents,
        &names,
        true
    ));
    assert!(is_terminable_antigravity_role("ui", false));
    assert!(!is_terminable_antigravity_role("detached_daemon", false));
    assert!(is_terminable_antigravity_role("detached_daemon", true));
    assert!(!is_terminable_antigravity_role("crashpad", true));
    assert!(!is_terminable_antigravity_role("other", true));
}
