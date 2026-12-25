/// Redact sensitive secrets (`--csrf_token`, `--csrf-token`, `--proxy-server` credentials,
/// embedded URL `user:pass@` authorities, and common token/secret flags) from a process command
/// line before returning it in JSON responses.
/// Uses byte-level ASCII prefix matching so arbitrary UTF-8 / non-ASCII paths can never panic.
pub fn redact_sensitive_cmd_line(cmd: &str) -> String {
    if cmd.is_empty() {
        return String::new();
    }
    const SECRET_FLAGS: &[&str] = &[
        "--csrf_token",
        "--csrf-token",
        "--auth-token",
        "--auth_token",
        "--access-token",
        "--access_token",
        "--refresh-token",
        "--refresh_token",
        "--api-key",
        "--api_key",
        "--token",
        "--password",
        "--secret",
        "--bearer",
    ];
    let mut out = String::with_capacity(cmd.len());
    let bytes = cmd.as_bytes();
    let mut i = 0usize;

    while i < bytes.len() {
        let at_boundary =
            i == 0 || bytes[i - 1].is_ascii_whitespace() || bytes[i - 1] == b'"' || bytes[i - 1] == b'\'';

        if at_boundary && bytes[i] == b'-' {
            let rest_bytes = &bytes[i..];

            // 1. `--proxy-server` -> preserve redacted endpoint, redact credentials or unsafe values
            let proxy_flag = b"--proxy-server";
            if rest_bytes
                .get(..proxy_flag.len())
                .is_some_and(|head| head.eq_ignore_ascii_case(proxy_flag))
            {
                let rest = &cmd[i..];
                let after = &rest[proxy_flag.len()..];
                let is_equals = after.starts_with('=');
                if let Some((sep_len, val_slice, raw_val, consumed_val_len)) = parse_flag_value_span(after) {
                    let is_quoted = val_slice.starts_with('"') || val_slice.starts_with('\'');
                    // Do not swallow a subsequent `--flag` when `--proxy-server` was passed without a value.
                    if is_equals || is_quoted || !raw_val.starts_with("--") {
                        out.push_str(&rest[..proxy_flag.len() + sep_len]);
                        let clean =
                            redact_proxy_entry_or_rules(raw_val).unwrap_or_else(|| "[REDACTED]".to_string());
                        if val_slice.starts_with('"') {
                            out.push('"');
                            out.push_str(&clean);
                            out.push('"');
                        } else if val_slice.starts_with('\'') {
                            out.push('\'');
                            out.push_str(&clean);
                            out.push('\'');
                        } else {
                            out.push_str(&clean);
                        }
                        i += proxy_flag.len() + sep_len + consumed_val_len;
                        continue;
                    }
                }
            }

            // 2. Secret flags (`--csrf_token`, `--token`, etc.) -> replace value with `[REDACTED]`
            let mut matched_secret: Option<&str> = None;
            for &flag in SECRET_FLAGS {
                let flag_bytes = flag.as_bytes();
                if rest_bytes
                    .get(..flag_bytes.len())
                    .is_some_and(|head| head.eq_ignore_ascii_case(flag_bytes))
                {
                    matched_secret = Some(flag);
                    break;
                }
            }
            if let Some(flag) = matched_secret {
                let rest = &cmd[i..];
                let after = &rest[flag.len()..];
                let is_equals = after.starts_with('=');
                if let Some((sep_len, val_slice, raw_val, consumed_val_len)) = parse_flag_value_span(after) {
                    let is_quoted = val_slice.starts_with('"') || val_slice.starts_with('\'');
                    if !raw_val.is_empty() && (is_equals || is_quoted || !raw_val.starts_with("--")) {
                        out.push_str(&rest[..flag.len() + sep_len]);
                        if val_slice.starts_with('"') {
                            out.push_str("\"[REDACTED]\"");
                        } else if val_slice.starts_with('\'') {
                            out.push_str("'[REDACTED]'");
                        } else {
                            out.push_str("[REDACTED]");
                        }
                        i += flag.len() + sep_len + consumed_val_len;
                        continue;
                    }
                }
            }
        }

        // 3. Inline URL credentials (`scheme://user:pass@host`) anywhere in command line
        if let Some((prefix_len, skip_len)) = match_inline_url_credentials(&cmd[i..]) {
            out.push_str(&cmd[i..i + prefix_len]);
            out.push_str("[REDACTED]@");
            i += prefix_len + skip_len;
            continue;
        }

        let Some(ch) = cmd[i..].chars().next() else {
            break;
        };
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

/// Find the byte offset of the closing unescaped quote inside `after_q` (Windows `\"` rule:
/// a quote preceded by an odd number of backslashes is escaped).
fn find_closing_quote(after_q: &str, quote_byte: u8) -> Option<usize> {
    let bytes = after_q.as_bytes();
    let mut idx = 0usize;
    while idx < bytes.len() {
        if bytes[idx] == quote_byte {
            let mut backslashes = 0usize;
            let mut back = idx;
            while back > 0 && bytes[back - 1] == b'\\' {
                backslashes += 1;
                back -= 1;
            }
            if backslashes.is_multiple_of(2) {
                return Some(idx);
            }
        }
        idx += 1;
    }
    None
}

/// Given the slice immediately after a `--flag` name, return `(sep_len, val_slice, raw_val, consumed_val_len)`
/// if the flag is followed by `=` or ASCII whitespace and a value token.
fn parse_flag_value_span(after: &str) -> Option<(usize, &str, &str, usize)> {
    let sep_len = if after.starts_with('=') {
        1
    } else if after.starts_with(char::is_whitespace) {
        after.len() - after.trim_start().len()
    } else {
        return None;
    };
    let val_slice = &after[sep_len..];
    if val_slice.is_empty() {
        return None;
    }
    if let Some(after_q) = val_slice.strip_prefix('"') {
        if let Some(end) = find_closing_quote(after_q, b'"') {
            Some((sep_len, val_slice, &after_q[..end], end + 2))
        } else {
            Some((sep_len, val_slice, after_q, val_slice.len()))
        }
    } else if let Some(after_q) = val_slice.strip_prefix('\'') {
        if let Some(end) = find_closing_quote(after_q, b'\'') {
            Some((sep_len, val_slice, &after_q[..end], end + 2))
        } else {
            Some((sep_len, val_slice, after_q, val_slice.len()))
        }
    } else {
        let end = val_slice
            .find(|c: char| c.is_whitespace() || c == '"' || c == '\'')
            .unwrap_or(val_slice.len());
        Some((sep_len, val_slice, &val_slice[..end], end))
    }
}

/// Match `scheme://userinfo@` at the start of `s`, returning `(len("scheme://"), len("userinfo@"))`.
fn match_inline_url_credentials(s: &str) -> Option<(usize, usize)> {
    const SCHEMES: &[&[u8]] = &[
        b"https://",
        b"http://",
        b"socks5h://",
        b"socks5://",
        b"socks4a://",
        b"socks4://",
        b"socks://",
        b"wss://",
        b"ws://",
    ];
    let sb = s.as_bytes();
    let prefix_len = SCHEMES
        .iter()
        .find(|&&p| sb.len() > p.len() && sb[..p.len()].eq_ignore_ascii_case(p))?
        .len();
    let rest = &s[prefix_len..];
    let ws_end = rest
        .find(|c: char| c.is_whitespace() || matches!(c, '"' | '\''))
        .unwrap_or(rest.len());
    let candidate = &rest[..ws_end];
    let authority_end = candidate.find(['/', '?', '#']).unwrap_or(candidate.len());
    let authority = &candidate[..authority_end];
    let at_pos = authority.rfind('@')?;
    Some((prefix_len, at_pos + 1))
}

/// Extract `--csrf_token` from a command line string (`--csrf_token=VAL`, `--csrf_token VAL`, quoted or unquoted).
pub fn extract_csrf_token_from_cmdline(cmd: &str) -> Option<String> {
    let bytes = cmd.as_bytes();
    let needle = b"--csrf_token";
    let mut search_from = 0usize;

    while search_from < bytes.len() {
        let rel = cmd[search_from..].find("--csrf_token")?;
        let idx = search_from + rel;
        search_from = idx + needle.len();

        // Must start at beginning or after whitespace/quote
        if idx > 0 {
            let prev = bytes[idx - 1];
            if !prev.is_ascii_whitespace() && prev != b'"' && prev != b'\'' {
                continue;
            }
        }

        let rest = &cmd[idx + needle.len()..];
        let val_start = if let Some(after_eq) = rest.strip_prefix('=') {
            after_eq
        } else if rest.starts_with(char::is_whitespace) {
            rest.trim_start()
        } else {
            // e.g. `--csrf_token_other` -> not a match
            continue;
        };

        if val_start.is_empty() {
            continue;
        }

        let token = if let Some(after_q) = val_start.strip_prefix('"') {
            let end = find_closing_quote(after_q, b'"').unwrap_or(after_q.len());
            &after_q[..end]
        } else if let Some(after_q) = val_start.strip_prefix('\'') {
            let end = find_closing_quote(after_q, b'\'').unwrap_or(after_q.len());
            &after_q[..end]
        } else {
            let end = val_start
                .find(|c: char| c.is_whitespace() || c == '"' || c == '\'')
                .unwrap_or(val_start.len());
            &val_start[..end]
        };

        if !token.is_empty() && !token.starts_with("--") {
            return Some(token.to_string());
        }
    }
    None
}

/// Split `scheme://rest` only when the text before the FIRST `://` is a syntactically valid
/// RFC 3986 scheme (`ALPHA *( ALPHA / DIGIT / "+" / "-" / "." )`). A `://` that only appears
/// inside a query/path of a scheme-less authority (e.g. `user:tok@h:1/?next=http://x`) must NOT
/// be treated as the outer scheme separator, otherwise the userinfo would leak into the prefix.
fn split_proxy_url_scheme(s: &str) -> (&str, &str) {
    if let Some(idx) = s.find("://") {
        let scheme = &s[..idx];
        let mut chars = scheme.chars();
        let valid = chars.next().is_some_and(|c| c.is_ascii_alphabetic())
            && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'));
        if valid {
            return (&s[..idx + 3], &s[idx + 3..]);
        }
    }
    ("", s)
}

/// Validate host[:port] so truncated credentials containing `#`/`?`/`/`/`\` can never leak as host_port.
fn is_plausible_proxy_host_port(hp: &str) -> bool {
    if hp.is_empty() || hp.contains('\\') || hp.contains('"') || hp.contains('\'') || hp.contains('@') {
        return false;
    }
    if hp.starts_with('[') {
        let Some(close) = hp.find(']') else { return false };
        let inner = &hp[1..close];
        if inner.is_empty()
            || !inner
                .bytes()
                .all(|b| b.is_ascii_hexdigit() || b == b':' || b == b'.')
        {
            return false;
        }
        let after = &hp[close + 1..];
        return after.is_empty()
            || after
                .strip_prefix(':')
                .and_then(|p| p.parse::<u16>().ok())
                .is_some_and(|p| p > 0);
    }
    if let Some((host, port_str)) = hp.rsplit_once(':') {
        if host.is_empty() || host.contains(':') {
            return false;
        }
        let valid_host = host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'));
        let valid_port = port_str.parse::<u16>().is_ok_and(|p| p > 0);
        return valid_host && valid_port;
    }
    hp.bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
}

/// Strip `user:pass@` authority credentials from a proxy URL before storing or serializing.
pub fn redact_proxy_url_credentials(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 2048 || trimmed.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return None;
    }

    let (scheme_prefix, rest) = split_proxy_url_scheme(trimmed);
    let auth_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    // Fail-closed: if `@` appears after `/`/`?`/`#`, an unencoded char inside a password truncated authority!
    if rest[auth_end..].contains('@') {
        return None;
    }
    let authority = &rest[..auth_end];
    let host_port = match authority.rfind('@') {
        Some(at_idx) => &authority[at_idx + 1..],
        None => authority,
    };
    if !is_plausible_proxy_host_port(host_port) {
        return None;
    }
    Some(format!("{scheme_prefix}{host_port}"))
}

fn is_chromium_proxy_rule_scheme(proto: &str) -> bool {
    matches!(
        proto.trim().to_ascii_lowercase().as_str(),
        "http" | "https" | "socks" | "socks4" | "socks5" | "ftp"
    )
}

fn redact_proxy_entry_or_rules(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 2048 || trimmed.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return None;
    }
    let non_empty_segments: Vec<&str> = trimmed
        .split(';')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    // P1-8: Distinguish a Chromium per-protocol rule list (`http=...;https=...`) from a single URL
    // whose query string may contain `;https=...`. Only treat as a rule list when EVERY non-empty
    // segment begins with a known Chromium proxy scheme followed by `=`.
    let is_protocol_rule_list = !non_empty_segments.is_empty()
        && non_empty_segments.iter().all(|seg| {
            seg.split_once('=')
                .map(|(proto, target)| is_chromium_proxy_rule_scheme(proto) && !target.trim().is_empty())
                .unwrap_or(false)
        });
    if is_protocol_rule_list {
        let mut parts = Vec::new();
        let total_segments = non_empty_segments.len();
        for (idx, seg) in non_empty_segments.iter().enumerate() {
            if let Some((proto, target)) = seg.split_once('=') {
                let p = proto.trim();
                let target_trimmed = target.trim();
                let (_, target_rest) = split_proxy_url_scheme(target_trimmed);
                // Pure trailing `/` on an endpoint (e.g. `http=http://127.0.0.1:7890/;https=...`) is benign.
                // Any non-empty path, query, or fragment followed by more semicolon segments is ambiguous
                // (e.g. `/p;https=secret` or `?a=1;https=secret`): fail closed (`None`) so downstream
                // never leaks query/path secrets and never misclassifies a truncated rule list as `Matched`.
                let has_ambiguous_suffix = target_rest.trim_end_matches('/').contains(['/', '?', '#']);
                if has_ambiguous_suffix && idx + 1 < total_segments {
                    return None;
                }
                let clean_target = redact_proxy_url_credentials(target_trimmed)?;
                parts.push(format!("{p}={clean_target}"));
            }
        }
        if parts.is_empty() {
            None
        } else {
            Some(parts.join(";"))
        }
    } else {
        redact_proxy_url_credentials(trimmed)
    }
}

/// Result of scanning a command line for `--proxy-server`.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct CliProxyServerScan {
    /// First successfully redacted `--proxy-server` value.
    pub value: Option<String>,
    /// At least one `--proxy-server` occurrence carried a value that was rejected (fail closed).
    pub rejected: bool,
}

/// Extract and redact `--proxy-server` value from a process command line (if present).
#[allow(dead_code)]
pub fn extract_cli_proxy_server(cmd_line: &str) -> Option<String> {
    scan_cli_proxy_server(cmd_line).value
}

/// Scan a process command line for `--proxy-server`, reporting both the redacted value and
/// whether any present value had to be rejected as ambiguous/unsafe.
pub fn scan_cli_proxy_server(cmd_line: &str) -> CliProxyServerScan {
    let mut result = CliProxyServerScan::default();
    if cmd_line.is_empty() {
        return result;
    }
    let lower = cmd_line.to_ascii_lowercase();
    let flag = "--proxy-server";
    let mut search_from = 0usize;
    while let Some(rel) = lower[search_from..].find(flag) {
        let pos = search_from + rel;
        search_from = pos + flag.len();
        if pos > 0 {
            let prev = cmd_line.as_bytes()[pos - 1];
            if !prev.is_ascii_whitespace() && prev != b'"' && prev != b'\'' {
                continue;
            }
        }
        let after = &cmd_line[pos + flag.len()..];
        let val_start = if let Some(rest) = after.strip_prefix('=') {
            rest
        } else if after.starts_with(char::is_whitespace) {
            after.trim_start()
        } else {
            continue;
        };
        if val_start.is_empty() {
            continue;
        }
        let raw_val = if let Some(after_q) = val_start.strip_prefix('"') {
            let end = find_closing_quote(after_q, b'"').unwrap_or(after_q.len());
            &after_q[..end]
        } else if let Some(after_q) = val_start.strip_prefix('\'') {
            let end = find_closing_quote(after_q, b'\'').unwrap_or(after_q.len());
            &after_q[..end]
        } else {
            let end = val_start
                .find(|c: char| c.is_whitespace() || c == '"' || c == '\'')
                .unwrap_or(val_start.len());
            &val_start[..end]
        };
        match redact_proxy_entry_or_rules(raw_val) {
            Some(redacted) => {
                if result.value.is_none() {
                    result.value = Some(redacted);
                }
            }
            None => {
                if !raw_val.trim().is_empty() {
                    result.rejected = true;
                }
            }
        }
    }
    result
}

#[cfg(test)]
mod tests {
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
    fn extract_cli_proxy_server_handles_rules_quotes_and_redaction() {
        assert_eq!(
            extract_cli_proxy_server(
                r#"Antigravity.exe --proxy-server="http=u:p@127.0.0.1:7890;https=u:p@127.0.0.1:7891""#
            )
            .as_deref(),
            Some("http=127.0.0.1:7890;https=127.0.0.1:7891")
        );
        assert_eq!(
            extract_cli_proxy_server("Antigravity.exe --remote-debugging-port=0"),
            None
        );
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
        let cmd = "Antigravity.exe --proxy-server=synthuser:SYNTH_SECRET@127.0.0.1:7890/?next=http://example.invalid/";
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
        let path_at_cmd = r#"node.exe https://example.invalid/@scope/pkg https://example.invalid/users/@alice?ref=v1@2 https://bob:pw99@example.invalid/@scope/pkg"#;
        let path_at_clean = redact_sensitive_cmd_line(path_at_cmd);
        assert!(path_at_clean.contains("https://example.invalid/@scope/pkg"));
        assert!(path_at_clean.contains("https://example.invalid/users/@alice?ref=v1@2"));
        assert!(path_at_clean.contains("https://[REDACTED]@example.invalid/@scope/pkg"));
        assert!(!path_at_clean.contains("pw99"));
    }
}
