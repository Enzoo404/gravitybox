use super::*;
use crate::ipc_pipe::strip_verbatim_prefix;

#[test]
fn external_url_whitelist_enforces_https_and_rejects_spoofing() {
    // Allowed HTTPS whitelist domains
    assert!(validate_external_url("https://github.com/Enzoo404/gravitybox/releases").is_ok());
    assert!(validate_external_url("https://GITHUB.COM/Enzoo404/gravitybox").is_ok());
    assert!(validate_external_url("https://gravitybox.zanenx.com/?lang=zh-CN#support").is_ok());
    assert!(
        validate_external_url("https://raw.githubusercontent.com/Enzoo404/gravitybox/main/pricing.json")
            .is_ok()
    );
    assert!(validate_external_url("https://cdn.jsdelivr.net/gh/Enzoo404/gravitybox/pricing.json").is_ok());
    assert!(
        validate_external_url("https://accounts.google.com/o/oauth2/v2/auth?client_id=abc&scope=openid")
            .is_ok()
    );
    assert!(validate_external_url("https://aistudio.google.com/pricing").is_ok());
    assert!(validate_external_url("https://cloud.google.com/vertex-ai/pricing").is_ok());
    assert!(validate_external_url("https://platform.claude.com/docs/en/about-claude/pricing").is_ok());
    assert!(validate_external_url("https://developers.openai.com/api/docs/pricing").is_ok());

    // Must reject HTTP, non-whitelisted hosts, prefix/suffix tricks, userinfo, quotes, spaces, control chars, ports
    assert!(validate_external_url("http://github.com/Enzoo404/gravitybox").is_err());
    assert!(validate_external_url("https://attacker.example.invalid/phish").is_err());
    assert!(validate_external_url("https://github.com.example.invalid/phish").is_err());
    assert!(validate_external_url("https://evil-github.com/phish").is_err());
    assert!(validate_external_url("https://github.com@example.invalid/phish").is_err());
    assert!(validate_external_url("https://github.com:8443/Enzoo404").is_err());
    assert!(validate_external_url("https://github.com/Enzoo404 \"--evil\"").is_err());
    assert!(validate_external_url("https://github.com/Enzoo404'bad").is_err());
    assert!(validate_external_url("https://github.com/Enzoo404\r\n").is_err());
    assert!(validate_external_url("https://github.com/Enzoo404\r\nX-Inject:1").is_err());
    assert!(validate_external_url("https://github.com/Enzoo404\0").is_err());
    assert!(validate_external_url(r"https://github.com\example.invalid").is_err());
    assert!(validate_external_url("javascript:alert(1)").is_err());

    // SID-06 / WIN-06: non-https error must respect bilingual i18n toggle
    crate::i18n::set_english(false);
    let zh_err = validate_external_url("http://github.com/Enzoo404/gravitybox").unwrap_err();
    assert!(zh_err.contains("https://") && zh_err.contains("白名单"));
    crate::i18n::set_english(true);
    let en_err = validate_external_url("http://github.com/Enzoo404/gravitybox").unwrap_err();
    assert!(en_err.contains("https://") && en_err.contains("allowlisted"));
    crate::i18n::set_english(false);
}

#[test]
fn explorer_exe_resolves_absolute_system_path() {
    let exe = resolve_explorer_exe();
    let s = exe.to_string_lossy();
    assert!(!s.starts_with(r"\\?\"), "must not have verbatim prefix: {}", s);
    assert!(
        s.to_ascii_lowercase().ends_with(r"\explorer.exe"),
        "must resolve to explorer.exe: {}",
        s
    );
    assert!(exe.is_absolute(), "must be absolute: {}", s);
}

#[test]
fn dir_and_json_path_validation_enforces_security_boundaries() {
    let root_tmp =
        strip_verbatim_prefix(&std::env::temp_dir()).join(format!("gb-cmd-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root_tmp);
    let state_dir = root_tmp.join("GravityBox");
    let export_dir = root_tmp.join("GravityBoxBackup");
    std::fs::create_dir_all(state_dir.join("sub")).unwrap();
    std::fs::create_dir_all(&export_dir).unwrap();

    let fake_exe = export_dir.join("calc.exe");
    std::fs::write(&fake_exe, b"stub").unwrap();

    // open_folder validator accepts local directories and rejects files, UNC, traversal, leading '/', and control chars
    assert!(validate_dir_path(&export_dir.to_string_lossy()).is_ok());
    assert!(validate_dir_path(&fake_exe.to_string_lossy()).is_err());
    assert!(validate_dir_path("/select,C:\\Windows").is_err());
    assert!(validate_dir_path("C:\\Temp\0evil").is_err());
    assert!(validate_dir_path(r"\\attacker\share").is_err());
    assert!(validate_dir_path(r"\\?\UNC\attacker\share").is_err());
    assert!(validate_dir_path(r"C:\Temp\..\Windows").is_err());

    // save_json_file validator accepts external sibling .json/.JSON and rejects state_dir + subdirs + bad paths
    let ok_json = export_dir.join("backup.JSON");
    assert!(validate_json_save_path(&ok_json.to_string_lossy(), &state_dir).is_ok());
    assert!(validate_json_save_path(&fake_exe.to_string_lossy(), &state_dir).is_err());
    assert!(validate_json_save_path(&export_dir.join("run.bat").to_string_lossy(), &state_dir).is_err());
    assert!(validate_json_save_path("C:\\Temp\\bad\0.json", &state_dir).is_err());
    assert!(validate_json_save_path("/weird.json", &state_dir).is_err());
    assert!(validate_json_save_path(r"\\attacker\share\leak.json", &state_dir).is_err());
    assert!(validate_json_save_path(r"C:\Temp\..\leak.json", &state_dir).is_err());
    assert!(validate_json_save_path(r"C:\Temp\leak.json:evil_stream", &state_dir).is_err());

    // Must refuse overwriting files inside state_dir or any subdirectory (case-insensitive & verbatim)
    assert!(validate_json_save_path(&state_dir.join("config.json").to_string_lossy(), &state_dir).is_err());
    assert!(validate_json_save_path(&state_dir.join("accounts.json").to_string_lossy(), &state_dir).is_err());
    assert!(
        validate_json_save_path(&state_dir.join("ipc-session.json").to_string_lossy(), &state_dir).is_err()
    );
    assert!(validate_json_save_path(
        &state_dir.join("sub").join("nested.json").to_string_lossy(),
        &state_dir
    )
    .is_err());
    let upper_inside = state_dir
        .join("CONFIG.JSON")
        .to_string_lossy()
        .to_ascii_uppercase();
    assert!(validate_json_save_path(&upper_inside, &state_dir).is_err());

    // Atomic JSON save roundtrip outside state_dir succeeds; inside state_dir fails
    let out_file = export_dir.join("accounts-export.json");
    save_json_file_checked(
        &out_file.to_string_lossy(),
        serde_json::json!({ "version": 1, "accounts": [] }),
        &state_dir,
    )
    .unwrap();
    let saved = std::fs::read_to_string(&out_file).unwrap();
    assert!(saved.contains("\"version\": 1"));

    assert!(save_json_file_checked(
        &state_dir.join("config.json").to_string_lossy(),
        serde_json::json!({ "pwn": true }),
        &state_dir,
    )
    .is_err());

    let _ = std::fs::remove_dir_all(&root_tmp);
}

#[test]
fn backend_mutating_command_classification_excludes_reads_and_includes_writes() {
    for read_cmd in [
        "ping",
        "status",
        "task_list",
        "dashboard_summary",
        "account_list",
        "account_get",
        "account_switch_preflight",
        "account_recovery_info",
        "account_export_backup",
        "proxy_get",
        "auto_switch_get",
        "maintenance_scan",
        "maintenance_history",
        "usage_summary",
        "usage_events",
        "pricing_sync_status",
        "api_pricing_revalue_preview",
        "api_pricing_revalue",
        "api_pricing_revalue_rollback",
        "usage_revalue",
        "usage_revalue_rollback",
        "release_update_check",
        "release_update_download_start",
        "release_update_download_status",
        "release_update_download_cancel",
    ] {
        assert_eq!(
            is_backend_mutating_command(&serde_json::json!({ "command": read_cmd })),
            None,
            "read/retired command must not emit backend-data-changed: {read_cmd}"
        );
    }
    assert_eq!(
        is_backend_mutating_command(&serde_json::json!({ "command": "auto_switch_best", "execute": false })),
        None
    );
    assert_eq!(
        is_backend_mutating_command(&serde_json::json!({ "command": "auto_switch_best", "execute": true })),
        Some("auto_switch_best")
    );

    for write_cmd in [
        "account_switch",
        "account_delete",
        "account_rename",
        "account_import_json",
        "proxy_set",
        "auto_switch_set",
        "auto_switch_execute",
        "maintenance_clear",
        "maintenance_smart_clear",
        "maintenance_restore",
        "config_set",
        "language_set",
        "hud_set",
        "pricing_sync_check",
        "pricing_sync_set",
    ] {
        assert_eq!(
            is_backend_mutating_command(&serde_json::json!({ "command": write_cmd })),
            Some(write_cmd),
            "write command must emit backend-data-changed: {write_cmd}"
        );
    }

    assert!(should_emit_backend_data_changed(
        &serde_json::json!({ "ok": true })
    ));
    assert!(should_emit_backend_data_changed(&serde_json::json!({
        "ok": false,
        "partial": true,
        "failures": [{ "id": "a", "error": "timeout" }]
    })));
    assert!(!should_emit_backend_data_changed(&serde_json::json!({
        "ok": false,
        "error": "rate_limited"
    })));
}

#[test]
fn save_csv_file_enforces_extension_and_state_dir_boundary() {
    let base = std::env::temp_dir().join(format!("gb-csv-test-{}", std::process::id()));
    let state_dir = base.join("state");
    let export_dir = base.join("exports");
    let _ = std::fs::remove_dir_all(&base);
    std::fs::create_dir_all(&state_dir).unwrap();
    std::fs::create_dir_all(&export_dir).unwrap();

    let inside_state = state_dir.join("leak.csv");
    assert!(save_csv_file_checked(&inside_state.to_string_lossy(), "a,b\n", &state_dir).is_err());

    let wrong_ext = export_dir.join("usage.txt");
    assert!(save_csv_file_checked(&wrong_ext.to_string_lossy(), "a,b\n", &state_dir).is_err());

    let valid_csv = export_dir.join("usage.csv");
    save_csv_file_checked(&valid_csv.to_string_lossy(), "\u{FEFF}a,b\r\n1,2\r\n", &state_dir).unwrap();
    assert_eq!(
        std::fs::read_to_string(&valid_csv).unwrap(),
        "\u{FEFF}a,b\r\n1,2\r\n"
    );

    let _ = std::fs::remove_dir_all(&base);
}

static EXPORT_TEST_LOCK: Mutex<()> = Mutex::new(());

#[test]
fn export_stream_writes_atomically_and_cleans_up_on_abort() {
    let _test = EXPORT_TEST_LOCK.lock().unwrap();
    let base = std::env::temp_dir().join(format!("gb-stream-export-test-{}", std::process::id()));
    let state_dir = base.join("state");
    let export_dir = base.join("exports");
    let _ = std::fs::remove_dir_all(&base);
    std::fs::create_dir_all(&state_dir).unwrap();
    std::fs::create_dir_all(&export_dir).unwrap();

    assert!(
        open_export_stream_checked(&state_dir.join("leak.csv").to_string_lossy(), "csv", &state_dir).is_err()
    );
    assert!(
        open_export_stream_checked(&export_dir.join("bad.txt").to_string_lossy(), "txt", &state_dir).is_err()
    );

    let committed_path = export_dir.join("events.csv");
    let sid = open_export_stream_checked(&committed_path.to_string_lossy(), "csv", &state_dir).unwrap();
    write_export_stream_chunk(&sid, "\u{FEFF}a,b\r\n").unwrap();
    write_export_stream_chunk(&sid, "1,2\r\n").unwrap();
    assert!(!committed_path.exists());
    commit_export_stream_checked(&sid).unwrap();
    assert_eq!(
        std::fs::read_to_string(&committed_path).unwrap(),
        "\u{FEFF}a,b\r\n1,2\r\n"
    );

    let aborted_path = export_dir.join("aborted.json");
    let abort_sid = open_export_stream_checked(&aborted_path.to_string_lossy(), "json", &state_dir).unwrap();
    write_export_stream_chunk(&abort_sid, "{\"rows\":[").unwrap();
    abort_export_stream_checked(&abort_sid);
    assert!(!aborted_path.exists());
    let leftover_tmps: Vec<_> = std::fs::read_dir(&export_dir)
        .unwrap()
        .filter_map(|e| e.ok())
        .filter(|e| e.file_name().to_string_lossy().contains(".tmp."))
        .collect();
    assert!(leftover_tmps.is_empty(), "aborted stream must remove temp file");

    // Capacity limit: max 8 concurrent sessions, 9th must fail cleanly
    let mut sids = Vec::new();
    for i in 0..MAX_ACTIVE_EXPORT_STREAMS {
        let p = export_dir.join(format!("cap-{i}.csv"));
        sids.push(open_export_stream_checked(&p.to_string_lossy(), "csv", &state_dir).unwrap());
    }
    let overflow = open_export_stream_checked(
        &export_dir.join("overflow.csv").to_string_lossy(),
        "csv",
        &state_dir,
    );
    assert!(overflow.is_err(), "9th concurrent stream must be rejected");
    for sid_item in sids {
        abort_export_stream_checked(&sid_item);
    }

    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn export_stream_cancels_while_sync_is_pending_and_evicts_idle_sessions() {
    let _test = EXPORT_TEST_LOCK.lock().unwrap();
    let base = std::env::temp_dir().join(format!("gb-stream-race-{}", std::process::id()));
    let state = base.join("state");
    std::fs::create_dir_all(&state).unwrap();
    let target = base.join("target.csv");
    std::fs::write(&target, "original").unwrap();
    let target_string = target.to_string_lossy();
    let session = open_export_stream_checked(&target_string, "csv", &state).unwrap();
    write_export_stream_chunk(&session, "replacement").unwrap();
    let (started_tx, started_rx) = std::sync::mpsc::channel();
    let (continue_tx, continue_rx) = std::sync::mpsc::channel();
    let id = session.clone();
    let commit = std::thread::spawn(move || {
        commit_export_stream_with_sync(&id, |_| {
            started_tx.send(()).unwrap();
            continue_rx
                .recv_timeout(std::time::Duration::from_secs(5))
                .unwrap();
            Ok(())
        })
    });
    started_rx
        .recv_timeout(std::time::Duration::from_secs(5))
        .unwrap();
    cleanup_all_export_streams();
    continue_tx.send(()).unwrap();
    assert!(commit.join().unwrap().is_err());
    assert_eq!(std::fs::read_to_string(&target).unwrap(), "original");

    for operation in [
        write_export_stream_chunk as fn(&str, &str) -> Result<(), String>,
        |session, _| commit_export_stream_checked(session),
    ] {
        let id = open_export_stream_checked(&target_string, "csv", &state).unwrap();
        {
            let mut map = export_stream_registry().lock().unwrap();
            map.get_mut(&id).unwrap().expires_at = std::time::Instant::now();
        }
        assert!(operation(&id, "must not be written").is_err());
        assert!(!export_stream_registry().lock().unwrap().contains_key(&id));
    }
    assert!(!std::fs::read_dir(&base)
        .unwrap()
        .filter_map(Result::ok)
        .any(|item| item.file_name().to_string_lossy().contains(".tmp.")));
    std::fs::remove_dir_all(&base).unwrap();
}

#[test]
fn export_stream_rejects_oversized_chunk_and_cleans_up_session() {
    let _test = EXPORT_TEST_LOCK.lock().unwrap();
    let base = std::env::temp_dir().join(format!("gb-stream-limit-{}", std::process::id()));
    let state = base.join("state");
    let export_dir = base.join("exports");
    let _ = std::fs::remove_dir_all(&base);
    std::fs::create_dir_all(&state).unwrap();
    std::fs::create_dir_all(&export_dir).unwrap();

    let target = export_dir.join("oversized.csv");
    let sid = open_export_stream_checked(&target.to_string_lossy(), "csv", &state).unwrap();
    let oversized = "x".repeat(MAX_EXPORT_CHUNK_BYTES + 1);
    assert!(write_export_stream_chunk(&sid, &oversized).is_err());
    assert!(!export_stream_registry().lock().unwrap().contains_key(&sid));
    assert!(!target.exists());
    assert!(!std::fs::read_dir(&export_dir)
        .unwrap()
        .filter_map(Result::ok)
        .any(|item| item.file_name().to_string_lossy().contains(".tmp.")));

    let uncreated_state = base.join("missing-state");
    let inside_uncreated = uncreated_state.join("nested").join("leak.csv");
    assert!(is_path_within_state_dir(&inside_uncreated, &uncreated_state));

    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn export_stream_rejects_duplicate_concurrent_commit_without_removing_active_temp() {
    let _test = EXPORT_TEST_LOCK.lock().unwrap();
    let base = std::env::temp_dir().join(format!("gb-stream-dup-commit-{}", std::process::id()));
    let state = base.join("state");
    std::fs::create_dir_all(&state).unwrap();
    let target = base.join("dup.csv");
    let sid = open_export_stream_checked(&target.to_string_lossy(), "csv", &state).unwrap();
    write_export_stream_chunk(&sid, "\u{FEFF}a,b\r\n1,2\r\n").unwrap();

    let (started_tx, started_rx) = std::sync::mpsc::channel();
    let (continue_tx, continue_rx) = std::sync::mpsc::channel();
    let id1 = sid.clone();
    let first_commit = std::thread::spawn(move || {
        commit_export_stream_with_sync(&id1, |_| {
            started_tx.send(()).unwrap();
            continue_rx
                .recv_timeout(std::time::Duration::from_secs(5))
                .unwrap();
            Ok(())
        })
    });

    started_rx
        .recv_timeout(std::time::Duration::from_secs(5))
        .unwrap();
    let second_res = commit_export_stream_checked(&sid);
    assert!(
        second_res.is_err(),
        "duplicate concurrent commit must be rejected"
    );
    continue_tx.send(()).unwrap();

    first_commit.join().unwrap().unwrap();
    assert_eq!(
        std::fs::read_to_string(&target).unwrap(),
        "\u{FEFF}a,b\r\n1,2\r\n"
    );
    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn export_stream_rejects_write_during_concurrent_commit_without_cancelling() {
    let _test = EXPORT_TEST_LOCK.lock().unwrap();
    let base = std::env::temp_dir().join(format!("gb-stream-write-during-commit-{}", std::process::id()));
    let state = base.join("state");
    std::fs::create_dir_all(&state).unwrap();
    let target = base.join("concurrent-write.csv");
    let sid = open_export_stream_checked(&target.to_string_lossy(), "csv", &state).unwrap();
    write_export_stream_chunk(&sid, "\u{FEFF}a,b\r\n1,2\r\n").unwrap();

    let (started_tx, started_rx) = std::sync::mpsc::channel();
    let (continue_tx, continue_rx) = std::sync::mpsc::channel();
    let id1 = sid.clone();
    let commit_handle = std::thread::spawn(move || {
        commit_export_stream_with_sync(&id1, |_| {
            started_tx.send(()).unwrap();
            continue_rx
                .recv_timeout(std::time::Duration::from_secs(5))
                .unwrap();
            Ok(())
        })
    });

    started_rx
        .recv_timeout(std::time::Duration::from_secs(5))
        .unwrap();
    let write_err = write_export_stream_chunk(&sid, "3,4\r\n").unwrap_err();
    assert!(
        write_err.contains("正在提交"),
        "unexpected write error: {write_err}"
    );
    continue_tx.send(()).unwrap();

    commit_handle.join().unwrap().unwrap();
    assert_eq!(
        std::fs::read_to_string(&target).unwrap(),
        "\u{FEFF}a,b\r\n1,2\r\n"
    );
    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn proxy_reply_enrichment_injects_running_state_and_actual_url() {
    let mut reply = serde_json::json!({
        "ok": true,
        "proxy": {
            "mode": "manual",
            "manualUrl": "http://127.0.0.1:7890",
            "effectiveUrl": "http://127.0.0.1:7890",
            "source": "manual"
        }
    });
    enrich_proxy_reply_with_plan(
        &mut reply,
        || panic!("manual mode must not query system proxy plan"),
        |http, https| {
            assert_eq!(http, "http://127.0.0.1:7890");
            assert_eq!(https, "http://127.0.0.1:7890");
            RunningProxyInspection {
                running_state: "mismatch".to_string(),
                actual_url: Some("http://127.0.0.1:10808".to_string()),
            }
        },
    );
    assert_eq!(reply["proxy"]["runningState"], "mismatch");
    assert_eq!(reply["proxy"]["runningActualUrl"], "http://127.0.0.1:10808");

    // WIN-02: switching manual -> system BEFORE config.json is patched must use live system
    // proxy plan (10808), NOT stale manual config (7890), avoiding a fake-green `matched`.
    let mut manual_to_system = serde_json::json!({
        "ok": true,
        "proxy": {
            "mode": "system",
            "manualUrl": "http://127.0.0.1:7890",
            "effectiveUrl": "http://127.0.0.1:10808",
            "source": "system"
        }
    });
    enrich_proxy_reply_with_plan(
        &mut manual_to_system,
        || {
            Some(LaunchProxyPlan {
                http_url: "http://127.0.0.1:10808".to_string(),
                https_url: "http://127.0.0.1:10808".to_string(),
                no_proxy: "127.0.0.1,localhost,::1".to_string(),
            })
        },
        |http, https| {
            assert_eq!(http, "http://127.0.0.1:10808");
            assert_eq!(https, "http://127.0.0.1:10808");
            RunningProxyInspection {
                running_state: "mismatch".to_string(),
                actual_url: Some("http://127.0.0.1:7890".to_string()),
            }
        },
    );
    assert_eq!(manual_to_system["proxy"]["runningState"], "mismatch");
    assert_eq!(
        manual_to_system["proxy"]["runningActualUrl"],
        "http://127.0.0.1:7890"
    );

    // WIN-02: switching off -> split-protocol system BEFORE config.json is patched must use
    // separate HTTP/HTTPS endpoints from live system proxy plan, avoiding a false `mismatch`.
    let mut off_to_split_system = serde_json::json!({
        "ok": true,
        "proxy": {
            "mode": "system",
            "manualUrl": "",
            "effectiveUrl": "http://127.0.0.1:7891",
            "source": "system"
        }
    });
    enrich_proxy_reply_with_plan(
        &mut off_to_split_system,
        || {
            Some(LaunchProxyPlan {
                http_url: "http://127.0.0.1:7890".to_string(),
                https_url: "http://127.0.0.1:7891".to_string(),
                no_proxy: "127.0.0.1,localhost,::1".to_string(),
            })
        },
        |http, https| {
            assert_eq!(http, "http://127.0.0.1:7890");
            assert_eq!(https, "http://127.0.0.1:7891");
            RunningProxyInspection {
                running_state: "matched".to_string(),
                actual_url: Some("http://127.0.0.1:7891".to_string()),
            }
        },
    );
    assert_eq!(off_to_split_system["proxy"]["runningState"], "matched");

    // Fallback to effectiveUrl when system proxy plan is unavailable
    let mut system_fallback = serde_json::json!({
        "ok": true,
        "proxy": {
            "mode": "system",
            "effectiveUrl": "http://127.0.0.1:7890",
            "source": "system"
        }
    });
    enrich_proxy_reply_with_plan(
        &mut system_fallback,
        || None,
        |http, https| {
            assert_eq!(http, "http://127.0.0.1:7890");
            assert_eq!(https, "http://127.0.0.1:7890");
            RunningProxyInspection {
                running_state: "matched".to_string(),
                actual_url: Some("http://127.0.0.1:7890".to_string()),
            }
        },
    );
    assert_eq!(system_fallback["proxy"]["runningState"], "matched");

    let mut off_reply = serde_json::json!({
        "ok": true,
        "proxy": {
            "mode": "off",
            "manualUrl": "",
            "effectiveUrl": null,
            "source": "off",
            "runningState": "stale"
        }
    });
    enrich_proxy_reply_with(&mut off_reply, |_, _| {
        panic!("off mode must not invoke proxy inspector");
    });
    assert!(off_reply["proxy"].get("runningState").is_none());
}

#[test]
fn save_binary_file_allows_png_only_and_blocks_state_dir_and_bad_ext() {
    let base =
        strip_verbatim_prefix(&std::env::temp_dir()).join(format!("gb-bin-save-test-{}", std::process::id()));
    let state_dir = base.join("state");
    let export_dir = base.join("exports");
    let _ = std::fs::remove_dir_all(&base);
    std::fs::create_dir_all(&state_dir).unwrap();
    std::fs::create_dir_all(&export_dir).unwrap();

    let png_path = export_dir.join("poster.png");
    let pdf_path = export_dir.join("report.pdf");
    let bad_state_path = state_dir.join("poster.png");
    let bad_ext_path = export_dir.join("payload.exe");

    assert!(
        save_binary_file_checked(&png_path.to_string_lossy(), &[137, 80, 78, 71], "png", &state_dir).is_ok()
    );
    assert_eq!(std::fs::read(&png_path).unwrap(), vec![137, 80, 78, 71]);
    assert!(save_binary_file_checked(&pdf_path.to_string_lossy(), b"%PDF-1.4\n", "pdf", &state_dir).is_err());
    assert!(save_binary_file_checked(&bad_state_path.to_string_lossy(), &[1, 2], "png", &state_dir).is_err());
    assert!(save_binary_file_checked(&bad_ext_path.to_string_lossy(), &[1, 2], "exe", &state_dir).is_err());
    assert!(save_binary_file_checked(&png_path.to_string_lossy(), &[], "png", &state_dir).is_err());

    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn png_batch_session_creates_unique_folders_blocks_reserved_names_and_cleans_staging_on_abort() {
    use super::png_batch::{
        abort_png_batch_checked, commit_png_batch_checked, is_safe_single_segment_name,
        open_png_batch_checked, write_png_batch_file_checked,
    };

    // DOS reserved device names & case-insensitive duplicates must be rejected
    for reserved in [
        "CON",
        "nul",
        "PRN.png",
        "COM1.png",
        "LPT9.png",
        "NUL .png",
        "CONIN$.png",
    ] {
        assert!(
            !is_safe_single_segment_name(reserved, None),
            "reserved name should be rejected: {}",
            reserved
        );
    }

    let base = strip_verbatim_prefix(&std::env::temp_dir())
        .join(format!("gb-png-batch-test-{}", std::process::id()));
    let state_dir = base.join("state");
    let export_dir = base.join("exports");
    let _ = std::fs::remove_dir_all(&base);
    std::fs::create_dir_all(&state_dir).unwrap();
    std::fs::create_dir_all(&export_dir).unwrap();

    // First batch commit
    let sid1 = open_png_batch_checked(
        &export_dir.to_string_lossy(),
        "GravityBox-Replay-2026",
        &state_dir,
    )
    .expect("first open should succeed");
    write_png_batch_file_checked(&sid1, "01-cover.png", &[137, 80, 78, 71, 1]).unwrap();
    write_png_batch_file_checked(&sid1, "02-model.png", &[137, 80, 78, 71, 2]).unwrap();
    let dir1 = commit_png_batch_checked(&sid1).expect("first commit should succeed");
    assert_eq!(dir1, "GravityBox-Replay-2026");

    // Second batch commit to same parent gets sibling folder without overwriting
    let sid2 = open_png_batch_checked(
        &export_dir.to_string_lossy(),
        "GravityBox-Replay-2026",
        &state_dir,
    )
    .expect("second open should succeed");
    write_png_batch_file_checked(&sid2, "01-cover.png", &[137, 80, 78, 71, 9]).unwrap();
    // Case-insensitive duplicate must fail
    assert!(write_png_batch_file_checked(&sid2, "01-COVER.png", &[137, 80, 78, 71, 8]).is_err());
    let dir2 = commit_png_batch_checked(&sid2).expect("second commit should succeed");
    assert_eq!(dir2, "GravityBox-Replay-2026-2");

    assert_eq!(
        std::fs::read(export_dir.join(&dir1).join("01-cover.png")).unwrap(),
        vec![137, 80, 78, 71, 1]
    );
    assert_eq!(
        std::fs::read(export_dir.join(&dir2).join("01-cover.png")).unwrap(),
        vec![137, 80, 78, 71, 9]
    );

    // Mid-batch failure after real file writes + abort must remove staging dir completely
    let sid3 = open_png_batch_checked(
        &export_dir.to_string_lossy(),
        "GravityBox-Replay-2026",
        &state_dir,
    )
    .expect("third open should succeed");
    write_png_batch_file_checked(&sid3, "01-cover.png", &[137, 80, 78, 71, 3]).unwrap();
    assert!(write_png_batch_file_checked(&sid3, "NUL.png", &[137, 80, 78, 71]).is_err());
    abort_png_batch_checked(&sid3);
    let entries: Vec<String> = std::fs::read_dir(&export_dir)
        .unwrap()
        .filter_map(|e| e.ok().and_then(|x| x.file_name().into_string().ok()))
        .collect();
    assert_eq!(
        entries.len(),
        2,
        "staging dir must be completely removed after abort: {:?}",
        entries
    );

    // State dir parent must be blocked
    assert!(
        open_png_batch_checked(&state_dir.to_string_lossy(), "GravityBox-Replay-2026", &state_dir).is_err()
    );

    // Window-scoped cleanup isolates "main" from "annual" sessions
    let sid_main = super::png_batch::open_png_batch_for_window(
        &export_dir.to_string_lossy(),
        "GravityBox-Main-2026",
        &state_dir,
        "main",
    )
    .expect("main window batch open should succeed");
    let sid_annual = super::png_batch::open_png_batch_for_window(
        &export_dir.to_string_lossy(),
        "GravityBox-Annual-2026",
        &state_dir,
        "annual",
    )
    .expect("annual window batch open should succeed");
    super::png_batch::cleanup_png_batches_for_window("main");
    assert!(write_png_batch_file_checked(&sid_main, "01.png", &[137, 80, 78, 71]).is_err());
    write_png_batch_file_checked(&sid_annual, "01.png", &[137, 80, 78, 71]).unwrap();
    let annual_dir = commit_png_batch_checked(&sid_annual).expect("annual batch must survive main hide");
    assert_eq!(annual_dir, "GravityBox-Annual-2026");

    // Failed write rolls back seen_names / counters so retry with the same file name succeeds
    let sid_retry = super::png_batch::open_png_batch_for_window(
        &export_dir.to_string_lossy(),
        "GravityBox-Retry-2026",
        &state_dir,
        "annual",
    )
    .expect("retry batch open should succeed");
    // Pre-create a conflicting directory with the target filename inside staging_dir to force write failure
    let staging_entries: Vec<std::path::PathBuf> = std::fs::read_dir(&export_dir)
        .unwrap()
        .filter_map(|e| e.ok().map(|x| x.path()))
        .filter(|p| {
            p.file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.starts_with(".gb-exp-"))
        })
        .collect();
    assert_eq!(staging_entries.len(), 1);
    let blocker = staging_entries[0].join("01-retry.png");
    std::fs::create_dir(&blocker).unwrap();
    assert!(write_png_batch_file_checked(&sid_retry, "01-retry.png", &[137, 80, 78, 71]).is_err());
    std::fs::remove_dir(&blocker).unwrap();
    write_png_batch_file_checked(&sid_retry, "01-retry.png", &[137, 80, 78, 71])
        .expect("retrying same file name after rolled-back write failure must succeed");
    let retry_dir = commit_png_batch_checked(&sid_retry).expect("retry batch should commit cleanly");
    assert_eq!(retry_dir, "GravityBox-Retry-2026");

    // OAuth completion broadcast guard
    assert!(should_emit_oauth_succeeded(
        Some("account_oauth_status"),
        &serde_json::json!({ "ok": true, "phase": "succeeded" })
    ));
    assert!(!should_emit_oauth_succeeded(
        Some("account_oauth_status"),
        &serde_json::json!({ "ok": true, "phase": "waiting" })
    ));
    assert!(!should_emit_oauth_succeeded(
        Some("status"),
        &serde_json::json!({ "ok": true, "phase": "succeeded" })
    ));

    let _ = std::fs::remove_dir_all(&base);
}
