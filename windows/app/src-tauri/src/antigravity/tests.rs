use super::*;

#[test]
fn graceful_close_args_never_force_kill_by_default_and_require_explicit_confirm() {
    let default_args = build_graceful_close_args(
        r"C:\Program Files\Antigravity",
        SAFE_CLOSE_TIMEOUT_MS,
        SAFE_CLOSE_GRACE_MS,
        false,
        false,
    );
    assert_eq!(
        default_args,
        vec![
            "app-graceful-close",
            "--prefix",
            r"C:\Program Files\Antigravity",
            "--timeout-ms",
            "18000",
            "--grace-ms",
            "2500",
        ]
    );
    assert!(!default_args
        .iter()
        .any(|a| a.contains("confirm-background-exit") || a.contains("terminate-background")));

    let ignored_detached_without_confirm = build_graceful_close_args(
        r"C:\Program Files\Antigravity",
        SAFE_CLOSE_TIMEOUT_MS,
        SAFE_CLOSE_GRACE_MS,
        false,
        true,
    );
    assert!(!ignored_detached_without_confirm.contains(&"--include-detached-daemons".to_string()));

    let confirmed_args = build_graceful_close_args(
        r"C:\Program Files\Antigravity",
        SAFE_CLOSE_TIMEOUT_MS,
        SAFE_CLOSE_GRACE_MS,
        true,
        false,
    );
    assert!(confirmed_args.contains(&"--confirm-background-exit".to_string()));
    assert!(!confirmed_args.contains(&"--include-detached-daemons".to_string()));
    assert!(!confirmed_args.contains(&"--terminate-background".to_string()));

    let detached_args = build_graceful_close_args(
        r"C:\Program Files\Antigravity",
        SAFE_CLOSE_TIMEOUT_MS,
        SAFE_CLOSE_GRACE_MS,
        true,
        true,
    );
    assert!(detached_args.contains(&"--confirm-background-exit".to_string()));
    assert!(detached_args.contains(&"--include-detached-daemons".to_string()));

    let visible_msg = format_close_failure_message("visible_window_open", SAFE_CLOSE_TIMEOUT_MS);
    assert!(visible_msg.contains("可见窗口") && visible_msg.contains("保存"));

    let resident_msg = format_close_failure_message("background_resident", SAFE_CLOSE_TIMEOUT_MS);
    assert!(resident_msg.contains("后台") && resident_msg.contains("确认"));

    let timeout_msg = format_close_failure_message("timeout", SAFE_CLOSE_TIMEOUT_MS);
    assert!(timeout_msg.contains("18 秒"));
}

#[test]
fn remove_stale_devtools_port_removes_regular_file_only() {
    let tmp =
        strip_verbatim_prefix(&std::env::temp_dir()).join(format!("gb-dtp-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&tmp);
    std::fs::create_dir_all(&tmp).unwrap();

    let port_file = tmp.join("DevToolsActivePort");
    std::fs::write(&port_file, "9222\n/devtools/browser/abc\n").unwrap();
    assert!(port_file.is_file());

    remove_stale_devtools_active_port(&port_file);
    assert!(!port_file.exists());

    // Calling again on missing file or directory must not fail or remove directory
    remove_stale_devtools_active_port(&port_file);
    remove_stale_devtools_active_port(&tmp);
    assert!(tmp.is_dir());

    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn proxy_url_and_override_validation_rejects_injection_and_non_http_schemes() {
    assert_eq!(
        normalize_and_validate_http_proxy_url("127.0.0.1:7890").as_deref(),
        Some("http://127.0.0.1:7890")
    );
    assert_eq!(
        normalize_and_validate_http_proxy_url("HTTPS://Proxy.Local:8443/").as_deref(),
        Some("https://proxy.local:8443")
    );
    assert_eq!(
        normalize_and_validate_http_proxy_url("http://[::1]:7890").as_deref(),
        Some("http://[::1]:7890")
    );
    // Reject CRLF, NUL, whitespace, non-HTTP schemes, missing/invalid port, path/query
    assert!(normalize_and_validate_http_proxy_url("http://127.0.0.1:7890\r\nEVIL=1").is_none());
    assert!(normalize_and_validate_http_proxy_url("http://127.0.0.1:7890\0").is_none());
    assert!(normalize_and_validate_http_proxy_url("http://127.0.0.1:7890 extra").is_none());
    assert!(normalize_and_validate_http_proxy_url("socks5://127.0.0.1:7891").is_none());
    assert!(normalize_and_validate_http_proxy_url("ftp://127.0.0.1:21").is_none());
    assert!(normalize_and_validate_http_proxy_url("http://127.0.0.1:0").is_none());
    assert!(normalize_and_validate_http_proxy_url("http://127.0.0.1:70000").is_none());
    assert!(normalize_and_validate_http_proxy_url("http://127.0.0.1/path").is_none());
    // Reject all bare disallowed schemes matching Node src/proxy/url.ts
    for bare in [
        "vbscript:127.0.0.1:7890",
        "mailto:user@127.0.0.1:7890",
        "socks5h:127.0.0.1:7890",
        "about:127.0.0.1:7890",
        "blob:127.0.0.1:7890",
        "http:127.0.0.1:7890",
        "https:127.0.0.1:7890",
    ] {
        assert!(
            normalize_and_validate_http_proxy_url(bare).is_none(),
            "bare disallowed scheme must be rejected: {bare}"
        );
    }
    // Reject redacted credential placeholders (raw, mixed case, and percent-encoded)
    for redacted in [
        "http://user:[REDACTED]@127.0.0.1:7890",
        "http://[redacted]@127.0.0.1:7890",
        "http://user:%5BREDACTED%5D@127.0.0.1:7890",
        "https://%5bredacted%5d:pass@127.0.0.1:8443",
    ] {
        assert!(
            normalize_and_validate_http_proxy_url(redacted).is_none(),
            "redacted placeholder credentials must be rejected: {redacted}"
        );
    }

    // Windows ProxyServer parsing & NO_PROXY sanitization
    let (h, hs, np) = parse_windows_proxy_server_value(
        "http=127.0.0.1:7890;https=127.0.0.1:7891;socks=127.0.0.1:7892",
        "*.corp.local;<local>;bad\r\nline;a,b;10.*",
    )
    .expect("valid windows proxy server string");
    assert_eq!(h, "http://127.0.0.1:7890");
    assert_eq!(hs, "http://127.0.0.1:7891");
    assert_eq!(np, "127.0.0.1,localhost,::1,*.corp.local,10.*");

    // VC-P2-31: Semicolon-delimited ProxyServer strings with surrounding spaces must parse
    let (h2, hs2, _) = parse_windows_proxy_server_value("http=127.0.0.1:7890; https=127.0.0.1:7891", "")
        .expect("proxy server with spaces after semicolon must parse");
    assert_eq!(h2, "http://127.0.0.1:7890");
    assert_eq!(hs2, "http://127.0.0.1:7891");

    // Intra-value spaces and control characters must still be rejected
    assert!(parse_windows_proxy_server_value("http=127.0.0.1:7890 extra", "").is_none());
    assert!(parse_windows_proxy_server_value("socks=127.0.0.1:7892", "").is_none());
    assert!(parse_windows_proxy_server_value("127.0.0.1:7890\nINJECT=1", "").is_none());
}

#[test]
fn probe_state_fails_closed_on_access_denied_and_unknown() {
    assert_eq!(
        classify_probe_helper_error("access denied opening matching process pid 123 (Antigravity.exe)"),
        AntigravityProbeState::AccessDenied
    );
    assert_eq!(
        classify_probe_helper_error("ACCESS_DENIED: elevated process"),
        AntigravityProbeState::AccessDenied
    );
    assert_eq!(
        classify_probe_helper_error("win-helper 执行超时"),
        AntigravityProbeState::Unknown
    );

    let uipi_err = check_probe_state_before_relaunch(AntigravityProbeState::AccessDenied)
        .expect_err("AccessDenied must abort before deleting DevToolsActivePort");
    assert!(uipi_err.contains("管理员"));

    let unk_err = check_probe_state_before_relaunch(AntigravityProbeState::Unknown)
        .expect_err("Unknown must abort before deleting DevToolsActivePort");
    assert!(unk_err.contains("中止安全重启"));

    assert!(check_probe_state_before_relaunch(AntigravityProbeState::Running).unwrap());
    assert!(!check_probe_state_before_relaunch(AntigravityProbeState::Stopped).unwrap());
}

#[test]
fn env_proxy_fallback_and_chromium_proxy_args_handle_split_and_credentials() {
    let plan = parse_env_proxy_from(|k| match k {
        "HTTPS_PROXY" => Some("http://127.0.0.1:7891".to_string()),
        "HTTP_PROXY" => Some("http://127.0.0.1:7890".to_string()),
        "NO_PROXY" => Some("localhost,*.internal.test,bad;semi".to_string()),
        _ => None,
    })
    .expect("should parse HTTP/HTTPS env fallback");
    assert_eq!(plan.http_url, "http://127.0.0.1:7890");
    assert_eq!(plan.https_url, "http://127.0.0.1:7891");
    assert_eq!(plan.no_proxy, "127.0.0.1,localhost,::1,*.internal.test");

    let split_args = build_chromium_proxy_args(&plan);
    assert_eq!(
        split_args,
        vec![
            "--proxy-server=http=http://127.0.0.1:7890;https=http://127.0.0.1:7891",
            "--proxy-bypass-list=127.0.0.1;localhost;[::1];*.internal.test;<local>",
        ]
    );

    let same_plan = LaunchProxyPlan {
        http_url: "http://127.0.0.1:10808".to_string(),
        https_url: "http://127.0.0.1:10808".to_string(),
        no_proxy: "127.0.0.1,localhost,::1".to_string(),
    };
    assert_eq!(
        build_chromium_proxy_args(&same_plan),
        vec![
            "--proxy-server=http://127.0.0.1:10808",
            "--proxy-bypass-list=127.0.0.1;localhost;[::1];<local>",
        ]
    );

    // Authenticated proxy URL must NEVER be passed on CLI (prevents credential exposure)
    let auth_plan = LaunchProxyPlan {
        http_url: "http://user:secret@127.0.0.1:7890".to_string(),
        https_url: "http://user:secret@127.0.0.1:7890".to_string(),
        no_proxy: "127.0.0.1,localhost,::1".to_string(),
    };
    assert!(build_chromium_proxy_args(&auth_plan).is_empty());

    // SOCKS-only env var must be rejected
    assert!(parse_env_proxy_from(|k| match k {
        "ALL_PROXY" => Some("socks5://127.0.0.1:10808".to_string()),
        _ => None,
    })
    .is_none());
}

#[test]
fn classify_running_proxy_processes_covers_all_runtime_states() {
    // 1. Not running
    assert_eq!(
        classify_running_proxy_processes("http://127.0.0.1:7890", "http://127.0.0.1:7890", &[]),
        RunningProxyInspection {
            running_state: "not_running".to_string(),
            actual_url: None,
        }
    );

    // 2. Matched (both main & language_server match, including redacted auth URLs)
    let matched = classify_running_proxy_processes(
        "http://user:pass@127.0.0.1:7890",
        "http://user:pass@127.0.0.1:7890",
        &[
            InspectedProxyProcess {
                kind: "main".to_string(),
                env_readable: true,
                https_proxy: Some("http://127.0.0.1:7890/".to_string()),
                http_proxy: Some("http://127.0.0.1:7890".to_string()),
                all_proxy: None,
                cli_proxy_server: Some("http://127.0.0.1:7890".to_string()),
                cli_proxy_server_rejected: false,
            },
            InspectedProxyProcess {
                kind: "language_server".to_string(),
                env_readable: true,
                https_proxy: Some("http://127.0.0.1:7890".to_string()),
                http_proxy: None,
                all_proxy: None,
                cli_proxy_server: None,
                cli_proxy_server_rejected: false,
            },
        ],
    );
    assert_eq!(matched.running_state, "matched");
    assert_eq!(matched.actual_url.as_deref(), Some("http://127.0.0.1:7890"));

    // 3. Missing (Antigravity running without proxy env)
    let missing = classify_running_proxy_processes(
        "http://127.0.0.1:10808",
        "http://127.0.0.1:10808",
        &[InspectedProxyProcess {
            kind: "main".to_string(),
            env_readable: true,
            https_proxy: None,
            http_proxy: None,
            all_proxy: None,
            cli_proxy_server: None,
            cli_proxy_server_rejected: false,
        }],
    );
    assert_eq!(missing.running_state, "missing");

    // 4. Mismatch (both main and LS have stale proxy)
    let mismatch = classify_running_proxy_processes(
        "http://127.0.0.1:7890",
        "http://127.0.0.1:7890",
        &[
            InspectedProxyProcess {
                kind: "main".to_string(),
                env_readable: true,
                https_proxy: Some("http://127.0.0.1:10809".to_string()),
                http_proxy: None,
                all_proxy: None,
                cli_proxy_server: None,
                cli_proxy_server_rejected: false,
            },
            InspectedProxyProcess {
                kind: "language_server".to_string(),
                env_readable: true,
                https_proxy: Some("http://127.0.0.1:10809".to_string()),
                http_proxy: None,
                all_proxy: None,
                cli_proxy_server: None,
                cli_proxy_server_rejected: false,
            },
        ],
    );
    assert_eq!(mismatch.running_state, "mismatch");
    assert_eq!(mismatch.actual_url.as_deref(), Some("http://127.0.0.1:10809"));

    // 5. Overridden (main matches expected, but LS has another proxy from external env)
    let overridden = classify_running_proxy_processes(
        "http://127.0.0.1:7890",
        "http://127.0.0.1:7890",
        &[
            InspectedProxyProcess {
                kind: "main".to_string(),
                env_readable: true,
                https_proxy: Some("http://127.0.0.1:7890".to_string()),
                http_proxy: None,
                all_proxy: None,
                cli_proxy_server: None,
                cli_proxy_server_rejected: false,
            },
            InspectedProxyProcess {
                kind: "language_server".to_string(),
                env_readable: true,
                https_proxy: Some("http://127.0.0.1:9999".to_string()),
                http_proxy: None,
                all_proxy: None,
                cli_proxy_server: None,
                cli_proxy_server_rejected: false,
            },
        ],
    );
    assert_eq!(overridden.running_state, "overridden");
    assert_eq!(overridden.actual_url.as_deref(), Some("http://127.0.0.1:9999"));

    // 6. Unknown (process env unreadable, never report fake matched or false missing)
    let unknown = classify_running_proxy_processes(
        "http://127.0.0.1:7890",
        "http://127.0.0.1:7890",
        &[InspectedProxyProcess {
            kind: "main".to_string(),
            env_readable: false,
            https_proxy: None,
            http_proxy: None,
            all_proxy: None,
            cli_proxy_server: None,
            cli_proxy_server_rejected: false,
        }],
    );
    assert_eq!(unknown.running_state, "unknown");

    // 7. 9-02 & 1-02: Split HTTP/HTTPS endpoints must match separately (swapped or partial mismatch rejected)
    let split_mismatch = classify_running_proxy_processes(
        "http://127.0.0.1:7890",
        "http://127.0.0.1:7891",
        &[InspectedProxyProcess {
            kind: "main".to_string(),
            env_readable: true,
            https_proxy: Some("http://127.0.0.1:7890".to_string()),
            http_proxy: Some("http://127.0.0.1:7890".to_string()),
            all_proxy: None,
            cli_proxy_server: None,
            cli_proxy_server_rejected: false,
        }],
    );
    assert_eq!(split_mismatch.running_state, "mismatch");

    // 8. 9-02: Unreadable language_server must return unknown even when main matches
    let ls_unreadable = classify_running_proxy_processes(
        "http://127.0.0.1:7890",
        "http://127.0.0.1:7890",
        &[
            InspectedProxyProcess {
                kind: "main".to_string(),
                env_readable: true,
                https_proxy: Some("http://127.0.0.1:7890".to_string()),
                http_proxy: Some("http://127.0.0.1:7890".to_string()),
                all_proxy: None,
                cli_proxy_server: None,
                cli_proxy_server_rejected: false,
            },
            InspectedProxyProcess {
                kind: "language_server".to_string(),
                env_readable: false,
                https_proxy: None,
                http_proxy: None,
                all_proxy: None,
                cli_proxy_server: None,
                cli_proxy_server_rejected: false,
            },
        ],
    );
    assert_eq!(ls_unreadable.running_state, "unknown");

    // 9. 9-02: Main mismatch must not be masked by matching language_server
    let main_mismatch_ls_match = classify_running_proxy_processes(
        "http://127.0.0.1:7890",
        "http://127.0.0.1:7890",
        &[
            InspectedProxyProcess {
                kind: "main".to_string(),
                env_readable: true,
                https_proxy: Some("http://127.0.0.1:9999".to_string()),
                http_proxy: None,
                all_proxy: None,
                cli_proxy_server: None,
                cli_proxy_server_rejected: false,
            },
            InspectedProxyProcess {
                kind: "language_server".to_string(),
                env_readable: true,
                https_proxy: Some("http://127.0.0.1:7890".to_string()),
                http_proxy: None,
                all_proxy: None,
                cli_proxy_server: None,
                cli_proxy_server_rejected: false,
            },
        ],
    );
    assert_eq!(main_mismatch_ls_match.running_state, "mismatch");
    assert_eq!(
        main_mismatch_ls_match.actual_url.as_deref(),
        Some("http://127.0.0.1:9999")
    );

    // 10. 9-02: Chromium --proxy-server mismatch detected even when env matches
    let cli_mismatch = classify_running_proxy_processes(
        "http://127.0.0.1:7890",
        "http://127.0.0.1:7890",
        &[InspectedProxyProcess {
            kind: "main".to_string(),
            env_readable: true,
            https_proxy: Some("http://127.0.0.1:7890".to_string()),
            http_proxy: Some("http://127.0.0.1:7890".to_string()),
            all_proxy: None,
            cli_proxy_server: Some("http://127.0.0.1:8888".to_string()),
            cli_proxy_server_rejected: false,
        }],
    );
    assert_eq!(cli_mismatch.running_state, "mismatch");
    assert_eq!(cli_mismatch.actual_url.as_deref(), Some("http://127.0.0.1:8888"));

    // 11. P1-8: helper rejected an ambiguous CLI rule -> unknown even when env matches,
    //     while a genuinely absent CLI rule with matching env still resolves to matched.
    let rejected_proc = |env_readable: bool, rejected: bool| InspectedProxyProcess {
        kind: "main".to_string(),
        env_readable,
        https_proxy: Some("http://127.0.0.1:7890".to_string()),
        http_proxy: Some("http://127.0.0.1:7890".to_string()),
        all_proxy: None,
        cli_proxy_server: None,
        cli_proxy_server_rejected: rejected,
    };
    for env_readable in [true, false] {
        let r = classify_running_proxy_processes(
            "http://127.0.0.1:7890",
            "http://127.0.0.1:7890",
            &[rejected_proc(env_readable, true)],
        );
        assert_eq!(r.running_state, "unknown", "env_readable={env_readable}");
        assert_eq!(r.actual_url, None);
    }
    let absent = classify_running_proxy_processes(
        "http://127.0.0.1:7890",
        "http://127.0.0.1:7890",
        &[rejected_proc(true, false)],
    );
    assert_eq!(absent.running_state, "matched");
}

#[test]
fn redact_proxy_url_for_compare_ignores_nested_scheme_in_bare_authority_query() {
    for raw in [
        "synthuser:SYNTH_SECRET@127.0.0.1:7890/?next=http://example.invalid/",
        "synthuser:SYNTH_SECRET@127.0.0.1:7890?next=https://example.invalid",
    ] {
        let out = redact_proxy_url_for_compare(raw);
        assert_eq!(out, "127.0.0.1:7890", "{raw}");
    }
    assert_eq!(
        redact_proxy_url_for_compare("http://u:SYNTH_SECRET@127.0.0.1:7890/?n=http://x"),
        "http://127.0.0.1:7890"
    );
    // Passwords containing unencoded URL delimiters (`/`, `?`, `#`) must never leak prefixes
    for (raw, expected) in [
        ("http://alice:p?ss@127.0.0.1:7890", "http://127.0.0.1:7890"),
        ("http://alice:p/ss@127.0.0.1:7890/path", "http://127.0.0.1:7890"),
        (
            "https://alice:p#ss@example.invalid:8443",
            "https://example.invalid:8443",
        ),
        ("alice:p?ss/x#y@127.0.0.1:7890", "127.0.0.1:7890"),
        ("http://alice:p/ss@example.invalid", "http://example.invalid"),
        (
            "http://secret/token@example.invalid/proxy.pac",
            "http://example.invalid",
        ),
        (
            "http://user:1234/secret@example.invalid",
            "http://example.invalid",
        ),
        ("http://alice:p/ss@", "[REDACTED]"),
    ] {
        let out = redact_proxy_url_for_compare(raw);
        assert_eq!(out, expected, "redaction mismatch for {raw}");
        assert!(!out.contains("alice"), "username leaked for {raw}: {out}");
        assert!(!out.contains("secret"), "secret leaked for {raw}: {out}");
        assert!(
            !out.contains("1234"),
            "numeric pass prefix leaked for {raw}: {out}"
        );
        assert!(!out.contains("p?"), "password prefix leaked for {raw}: {out}");
        assert!(!out.contains("p/"), "password prefix leaked for {raw}: {out}");
        assert!(!out.contains("p#"), "password prefix leaked for {raw}: {out}");
    }
}

#[test]
fn redact_proxy_url_for_display_and_userinfo_check_harden_malformed_and_portless_urls() {
    use super::proxy_plan::{proxy_url_has_userinfo, redact_proxy_url_for_display};

    for (raw, expected) in [
        ("http://127.0.0.1:7890", "http://127.0.0.1:7890"),
        (
            "http://127.0.0.1:7890/path?email=a@example.test",
            "http://127.0.0.1:7890",
        ),
        (
            "http://alice:SYNTH_SECRET@127.0.0.1:7890",
            "http://[REDACTED]@127.0.0.1:7890",
        ),
        (
            "synthuser:SYNTH_SECRET@127.0.0.1:7890/?next=http://example.invalid/",
            "[REDACTED]@127.0.0.1:7890",
        ),
        (
            "synthuser:p://SYNTH_SECRET@127.0.0.1:7890",
            "[REDACTED]@127.0.0.1:7890",
        ),
        (
            "http://secret/token@example.invalid/proxy.pac",
            "http://[REDACTED]@example.invalid",
        ),
        (
            "http://user:1234/SYNTH_SECRET@example.invalid",
            "http://[REDACTED]@example.invalid",
        ),
        ("http://alice:p/ss@", "[REDACTED]"),
    ] {
        let out = redact_proxy_url_for_display(raw);
        assert_eq!(out, expected, "display redaction mismatch for {raw}");
        assert!(!out.contains("SYNTH_SECRET"), "secret leaked for {raw}: {out}");
        assert!(!out.contains("synthuser"), "username leaked for {raw}: {out}");
        assert!(!out.contains("1234"), "numeric pass leaked for {raw}: {out}");
    }

    assert!(proxy_url_has_userinfo(
        "synthuser:SYNTH_SECRET@127.0.0.1:7890/?next=http://x"
    ));
    assert!(proxy_url_has_userinfo(
        "http://user:1234/SYNTH_SECRET@example.invalid"
    ));
    assert!(proxy_url_has_userinfo("http://secret/token@example.invalid"));
    assert!(!proxy_url_has_userinfo(
        "http://127.0.0.1:7890/path?email=a@example.test"
    ));
}
