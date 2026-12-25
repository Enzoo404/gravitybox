use super::*;

#[test]
fn resolve_runtime_target_and_win_helper_strip_verbatim_prefix() {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let base = strip_verbatim_prefix(&std::env::temp_dir()).join(format!(
        "gb-verbatim-test-{}-{}",
        std::process::id(),
        stamp
    ));
    let resources = base.join("resources");
    let runtime_dir = resources.join("runtime");
    let core_dist = resources.join("core").join("dist");
    fs::create_dir_all(&runtime_dir).unwrap();
    fs::create_dir_all(&core_dist).unwrap();
    fs::write(runtime_dir.join("node.exe"), b"stub").unwrap();
    fs::write(core_dist.join("main.js"), b"// stub").unwrap();
    fs::write(resources.join("gravitybox-win-helper.exe"), b"stub").unwrap();

    // Simulate Tauri 2 on Windows returning a `\\?\` verbatim path from `app.path().resource_dir()`
    let verbatim_resource_dir = PathBuf::from(format!(r"\\?\{}", base.display()));
    let verbatim_state_dir = PathBuf::from(format!(r"\\?\{}", base.join("state").display()));

    let mgr = BackendManager::new_with_options(verbatim_state_dir, Some(verbatim_resource_dir.clone()), true);
    assert!(
        !mgr.state_dir.to_string_lossy().starts_with(r"\\?\"),
        "state_dir must not contain verbatim prefix: {:?}",
        mgr.state_dir
    );
    let target = mgr
        .resolve_runtime_target()
        .expect("should resolve portable runtime target");
    assert!(
        !target.node_exe.to_string_lossy().starts_with(r"\\?\"),
        "node_exe must not contain verbatim prefix: {:?}",
        target.node_exe
    );
    assert!(
        !target.main_js.to_string_lossy().starts_with(r"\\?\"),
        "main_js must not contain verbatim prefix: {:?}",
        target.main_js
    );
    assert!(
        !target.working_dir.to_string_lossy().starts_with(r"\\?\"),
        "working_dir must not contain verbatim prefix: {:?}",
        target.working_dir
    );
    assert_eq!(target.node_exe, runtime_dir.join("node.exe"));
    assert_eq!(target.main_js, core_dist.join("main.js"));
    assert_eq!(target.working_dir, resources.join("core"));

    // Verify resolve_win_helper_exe also strips `\\?\` when passed a verbatim resource_dir
    let helper =
        resolve_win_helper_exe(Some(&verbatim_resource_dir)).expect("should resolve portable win-helper");
    assert!(
        !helper.to_string_lossy().starts_with(r"\\?\"),
        "win-helper path must not contain verbatim prefix: {:?}",
        helper
    );
    assert_eq!(helper, resources.join("gravitybox-win-helper.exe"));

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn command_timeout_aligns_switch_rollback_and_auto_switch_to_65s() {
    assert_eq!(
        BackendManager::command_timeout("account_switch"),
        Duration::from_secs(65)
    );
    assert_eq!(
        BackendManager::command_timeout("account_switch_rollback"),
        Duration::from_secs(65)
    );
    assert_eq!(
        BackendManager::command_timeout("auto_switch_execute"),
        Duration::from_secs(65)
    );
    assert_eq!(BackendManager::command_timeout("stop"), Duration::from_secs(30));
    assert_eq!(BackendManager::command_timeout("status"), Duration::from_secs(8));
    assert_eq!(
        BackendManager::command_timeout("usage_summary"),
        Duration::from_secs(45)
    );
}

#[test]
fn restart_budget_trips_after_five_attempts_and_resets_cleanly() {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let dir = strip_verbatim_prefix(&std::env::temp_dir()).join(format!(
        "gb-budget-test-{}-{}",
        std::process::id(),
        stamp
    ));
    let mut mgr = BackendManager::new_with_options(dir.clone(), None, true);
    mgr.disable_runtime_target = true;
    for expected in 1..=MAX_RESTARTS_PER_WINDOW {
        assert_eq!(mgr.consume_restart_budget().unwrap(), expected);
    }
    assert!(mgr.consume_restart_budget().is_err());
    mgr.reset_restart_budget();
    assert_eq!(mgr.consume_restart_budget().unwrap(), 1);
    drop(mgr);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn restart_and_graceful_stop_never_deadlock_pe07() {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let dir = strip_verbatim_prefix(&std::env::temp_dir()).join(format!(
        "gb-pe07-test-{}-{}",
        std::process::id(),
        stamp
    ));
    let mut raw_mgr = BackendManager::new_with_options(dir.clone(), None, true);
    // Isolate from repo-level `dist/main.js` in CI so this test never spawns a real `node` process
    raw_mgr.disable_runtime_target = true;
    assert!(raw_mgr.resolve_runtime_target().is_none());
    let mgr = Arc::new(raw_mgr);

    // Direct restart() when no runtime target exists must return promptly without self-deadlock
    assert!(mgr.restart().is_err());

    // Concurrent restart() + graceful_stop() must both terminate without deadlock
    let m1 = Arc::clone(&mgr);
    let m2 = Arc::clone(&mgr);
    let t1 = std::thread::spawn(move || {
        let _ = m1.restart();
    });
    let t2 = std::thread::spawn(move || {
        m2.graceful_stop();
    });
    t1.join().expect("restart thread must not panic or deadlock");
    t2.join()
        .expect("graceful_stop thread must not panic or deadlock");
    // After graceful_stop(), restart() must fail closed rather than reviving shutting_down
    assert!(mgr.restart().is_err());

    drop(mgr);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn ping_reply_requires_explicit_ok_true() {
    assert!(BackendManager::is_ping_reply_ok(&Ok(
        json!({ "ok": true, "pid": 123 })
    )));
    assert!(!BackendManager::is_ping_reply_ok(&Ok(json!({
        "ok": false,
        "error": "unauthorized"
    }))));
    assert!(!BackendManager::is_ping_reply_ok(&Ok(json!({}))));
    assert!(!BackendManager::is_ping_reply_ok(&Err(PipeError {
        message: "pipe not found".to_string(),
        retryable: true,
    })));
}
