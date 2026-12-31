use super::*;
use crate::process::ProxyProcessInfo;

#[test]
fn parses_csrf_token_from_cmdline() {
    assert_eq!(
        extract_csrf_token_from_cmdline(r#""C:\app\ls.exe" --csrf_token=tok_123 --port 8080"#),
        Some("tok_123".to_string())
    );
    assert_eq!(
        extract_csrf_token_from_cmdline(r#"ls.exe --csrf_token tok_456 --other"#),
        Some("tok_456".to_string())
    );
    assert_eq!(
        extract_csrf_token_from_cmdline(r#"ls.exe --csrf_token="tok_789""#),
        Some("tok_789".to_string())
    );
    assert_eq!(
        extract_csrf_token_from_cmdline(r#"ls.exe --csrf_token_other=bad --foo bar"#),
        None
    );
    assert_eq!(
        extract_csrf_token_from_cmdline(r#"ls.exe --csrf_token --next-flag"#),
        None
    );
}

#[test]
fn scan_cli_proxy_server_handles_rules_quotes_and_redaction() {
    let scan = scan_cli_proxy_server(
        r#"Antigravity.exe --proxy-server="http=u:p@127.0.0.1:7890;https=u:p@127.0.0.1:7891""#,
    );
    assert!(!scan.rejected);
    assert_eq!(
        scan.value.as_deref(),
        Some("http=127.0.0.1:7890;https=127.0.0.1:7891")
    );
    let absent = scan_cli_proxy_server("Antigravity.exe --remote-debugging-port=0");
    assert!(!absent.rejected);
    assert_eq!(absent.value, None);
}

#[test]
fn redact_proxy_url_ignores_nested_scheme_inside_query_of_bare_authority() {
    // Scheme-less authority with userinfo whose query embeds another URL.
    for raw in [
        "synthuser:SYNTH_SECRET@127.0.0.1:7890/?next=http://example.invalid/",
        "synthuser:SYNTH_SECRET@127.0.0.1:7890?next=https://example.invalid",
        "synthuser:SYNTH_SECRET@127.0.0.1:7890#frag://x",
    ] {
        let out = redact_proxy_url_credentials(raw).unwrap();
        assert_eq!(out, "127.0.0.1:7890", "{raw}");
    }
    // Valid schemes keep working.
    assert_eq!(
        redact_proxy_url_credentials("socks5h://u:SYNTH_SECRET@127.0.0.1:1080/?n=http://x").as_deref(),
        Some("socks5h://127.0.0.1:1080")
    );
    // Rule-list target with nested `://` in its query is still ambiguous -> rejected.
    let scan = scan_cli_proxy_server(
        r#"Antigravity.exe --proxy-server="http=synthuser:SYNTH_SECRET@127.0.0.1:7890/?n=http://x;https=http://127.0.0.1:7891""#,
    );
    assert_eq!(scan.value, None);
    assert!(scan.rejected);
    // Serialized helper payload carries no identity markers.
    let cmd =
        "Antigravity.exe --proxy-server=synthuser:SYNTH_SECRET@127.0.0.1:7890/?next=http://example.invalid/";
    let scan = scan_cli_proxy_server(cmd);
    assert_eq!(scan.value.as_deref(), Some("127.0.0.1:7890"));
    let serialized = serde_json::to_string(&ProxyProcessInfo {
        pid: 1,
        ppid: 0,
        kind: "main".to_string(),
        exe_path: r"C:\Antigravity\Antigravity.exe".to_string(),
        env_readable: true,
        https_proxy: redact_proxy_url_credentials(
            "synthuser:SYNTH_SECRET@127.0.0.1:7890/?next=http://example.invalid/",
        ),
        http_proxy: None,
        all_proxy: None,
        no_proxy: None,
        node_use_env_proxy: None,
        cli_proxy_server: scan.value,
        cli_proxy_server_rejected: scan.rejected,
    })
    .unwrap();
    assert!(!serialized.contains("SYNTH_SECRET"));
    assert!(!serialized.contains("synthuser"));
}

#[test]
fn scan_cli_proxy_server_flags_ambiguous_rules_as_rejected() {
    // No flag at all: not rejected.
    assert_eq!(
        scan_cli_proxy_server("Antigravity.exe --remote-debugging-port=0"),
        CliProxyServerScan::default()
    );
    // Trailing `/` rule list stays a two-rule list and is not rejected.
    let trailing = scan_cli_proxy_server(
        r#"Antigravity.exe --proxy-server="http=http://127.0.0.1:7890/;https=http://127.0.0.1:7891/""#,
    );
    assert!(!trailing.rejected);
    assert_eq!(
        trailing.value.as_deref(),
        Some("http=http://127.0.0.1:7890;https=http://127.0.0.1:7891")
    );
    // Path / query ambiguity: value withheld AND rejected flagged.
    for cmd in [
        r#"Antigravity.exe --proxy-server="http=http://127.0.0.1:7890/p;https=http://u:secret@127.0.0.1:7891""#,
        r#"Antigravity.exe --proxy-server="http=http://127.0.0.1:7890?a=1;https=http://u:secret@127.0.0.1:7891""#,
    ] {
        let scan = scan_cli_proxy_server(cmd);
        assert_eq!(scan.value, None, "{cmd}");
        assert!(scan.rejected, "{cmd}");
    }
    let serialized = serde_json::to_string(&ProxyProcessInfo {
        pid: 1,
        ppid: 0,
        kind: "main".to_string(),
        exe_path: r"C:\Antigravity\Antigravity.exe".to_string(),
        env_readable: true,
        https_proxy: None,
        http_proxy: None,
        all_proxy: None,
        no_proxy: None,
        node_use_env_proxy: None,
        cli_proxy_server: None,
        cli_proxy_server_rejected: true,
    })
    .unwrap();
    assert!(serialized.contains(r#""cliProxyServerRejected":true"#));
    assert!(!serialized.contains("secret"));
}

#[test]
fn redact_proxy_entry_or_rules_rejects_rule_list_with_invalid_segment() {
    assert_eq!(
        redact_proxy_entry_or_rules("http=http://127.0.0.1:7890;https=http://user:SYNTH_SECRET@"),
        None
    );
    assert_eq!(
        redact_proxy_entry_or_rules("http=http://;https=http://127.0.0.1:7891"),
        None
    );
    let scan = scan_cli_proxy_server(
        r#"Antigravity.exe --proxy-server="http=http://127.0.0.1:7890;https=http://user:SYNTH_SECRET@""#,
    );
    assert_eq!(scan.value, None);
    assert!(scan.rejected);
}

#[test]
fn redact_sensitive_cmd_line_strips_tokens_and_proxy_credentials() {
    let raw = r#"language_server.exe --app_data_dir antigravity --csrf_token=tok_secret_123 --csrf-token "tok_quoted_456" --proxy-server="http://alice:hunter2@127.0.0.1:7890" --token tok_plain_789 https://bob:pw99@example.invalid:8443/path"#;
    let clean = redact_sensitive_cmd_line(raw);
    assert!(clean.contains("--app_data_dir antigravity"));
    assert!(!clean.contains("tok_secret_123"));
    assert!(!clean.contains("tok_quoted_456"));
    assert!(!clean.contains("tok_plain_789"));
    assert!(!clean.contains("hunter2"));
    assert!(!clean.contains("pw99"));
    assert!(clean.contains("--csrf_token=[REDACTED]"));
    assert!(clean.contains("--csrf-token \"[REDACTED]\""));
    assert!(clean.contains("127.0.0.1:7890"));
    assert!(clean.contains("https://[REDACTED]@example.invalid:8443/path"));

    // R2-P1-02: Non-ASCII / Chinese path and escaped quotes must never panic and must still redact
    let unicode_cmd = r#""C:\Users\中文用户\桌面\Antigravity.exe" --flag-中文值 --csrf_token="ab\"cd_secret" --token --next-flag"#;
    let unicode_clean = redact_sensitive_cmd_line(unicode_cmd);
    assert!(unicode_clean.contains("中文用户"));
    assert!(!unicode_clean.contains("cd_secret"));
    assert!(unicode_clean.contains("--csrf_token=\"[REDACTED]\""));
    assert!(unicode_clean.contains("--next-flag"));

    // WIN-07: `@` inside URL path/query/fragment must NOT trigger over-redaction; only authority userinfo is redacted
    let path_at_cmd = r#"node.exe https://example.invalid/@scope/pkg https://example.invalid/users/@alice?ref=v1@2 https://bob:pw99@example.invalid/@scope/pkg https://example.invalid/path/@user https://example.invalid/repo?ref=@tag https://127.0.0.1:8080/@scope/pkg http://@127.0.0.1:8080"#;
    let path_at_clean = redact_sensitive_cmd_line(path_at_cmd);
    assert!(path_at_clean.contains("https://example.invalid/@scope/pkg"));
    assert!(path_at_clean.contains("https://example.invalid/users/@alice?ref=v1@2"));
    assert!(path_at_clean.contains("https://[REDACTED]@example.invalid/@scope/pkg"));
    assert!(path_at_clean.contains("https://example.invalid/path/@user"));
    assert!(path_at_clean.contains("https://example.invalid/repo?ref=@tag"));
    assert!(path_at_clean.contains("https://127.0.0.1:8080/@scope/pkg"));
    assert!(path_at_clean.contains("http://@127.0.0.1:8080"));
    assert!(!path_at_clean.contains("pw99"));

    // SEC-2: Inline URL passwords with unencoded `/`, `?`, `#`, or extra `@` must be redacted
    let delimiter_pw_cases = [
        (
            "https://alice:p/ss@127.0.0.1:8080/path",
            "https://[REDACTED]@127.0.0.1:8080/path",
            "p/ss",
        ),
        (
            "https://alice:p?q=1@example.invalid:8443",
            "https://[REDACTED]@example.invalid:8443",
            "p?q=1",
        ),
        (
            "http://alice:p#frag@example.invalid",
            "http://[REDACTED]@example.invalid",
            "p#frag",
        ),
        (
            "http://tok/secret@example.invalid",
            "http://[REDACTED]@example.invalid",
            "tok/secret",
        ),
        (
            "http://user:1234/secret@example.invalid",
            "http://[REDACTED]@example.invalid",
            "1234/secret",
        ),
        ("http://alice:p/ss@", "http://[REDACTED]@", "p/ss"),
        (
            "https://user:p@ss/123@127.0.0.1:8080/path",
            "https://[REDACTED]@127.0.0.1:8080/path",
            "ss/123",
        ),
        (
            "https://alice@example.test:p/ss@example.invalid/p",
            "https://[REDACTED]@example.invalid/p",
            "p/ss",
        ),
        (
            "https://alice:p/ss@[::1]:8080/path",
            "https://[REDACTED]@[::1]:8080/path",
            "p/ss",
        ),
        (
            "http://user:1234?k=v@example.invalid",
            "http://[REDACTED]@example.invalid",
            "1234?k=v",
        ),
        (
            "https://u:p@example.test/123@example.invalid/p",
            "https://[REDACTED]@example.invalid/p",
            "123",
        ),
    ];
    for (input, expected, leaked) in delimiter_pw_cases {
        let out = redact_sensitive_cmd_line(&format!("node.exe {input}"));
        assert!(out.contains(expected), "input={input} got={out}");
        assert!(!out.contains(leaked), "leaked secret for input={input} got={out}");
    }
}
