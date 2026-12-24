use super::proxy_plan::{
    normalize_and_validate_http_proxy_url, InspectedProxyProcess, RunningProxyInspection,
};
use super::{resolve_antigravity_dir, resolve_win_helper_exe, run_win_helper};
use std::path::Path;

/// Split `scheme://rest` only when the text before the FIRST `://` is a valid RFC 3986 scheme;
/// a `://` nested in the query/path of a scheme-less authority must not expose its userinfo.
pub(super) fn split_proxy_url_scheme(s: &str) -> (&str, &str) {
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

pub(super) fn is_bracketed_host(s: &str) -> bool {
    s.len() >= 3 && s.starts_with('[') && s.ends_with(']') && !s[1..s.len() - 1].contains(']')
}

pub(super) fn is_likely_proxy_host(host: &str) -> bool {
    if host.is_empty() {
        return false;
    }
    if is_bracketed_host(host) || host.eq_ignore_ascii_case("localhost") {
        return true;
    }
    let parts: Vec<&str> = host.split('.').collect();
    if parts.len() == 4
        && parts
            .iter()
            .all(|p| !p.is_empty() && p.len() <= 3 && p.bytes().all(|b| b.is_ascii_digit()))
    {
        return true;
    }
    if parts.len() >= 2 {
        return parts.iter().all(|label| {
            let bytes = label.as_bytes();
            !bytes.is_empty()
                && bytes.first().is_some_and(u8::is_ascii_alphanumeric)
                && bytes.last().is_some_and(u8::is_ascii_alphanumeric)
                && bytes.iter().all(|b| b.is_ascii_alphanumeric() || *b == b'-')
        });
    }
    false
}

pub(super) fn is_host_port(s: &str) -> bool {
    let Some(colon) = s.rfind(':') else {
        return false;
    };
    let host = &s[..colon];
    let port = &s[colon + 1..];
    if host.is_empty() || port.is_empty() || port.len() > 5 || !port.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    if host.starts_with('[') {
        is_bracketed_host(host)
    } else {
        !host.contains([':', '@', '/', '?', '#'])
    }
}

pub(super) fn is_likely_proxy_host_port(s: &str) -> bool {
    if !is_host_port(s) {
        return false;
    }
    let Some(colon) = s.rfind(':') else {
        return false;
    };
    let Ok(port) = s[colon + 1..].parse::<u32>() else {
        return false;
    };
    if port == 0 || port > 65535 {
        return false;
    }
    is_likely_proxy_host(&s[..colon])
}

/// Split authority and optional embedded userInfo from the post-scheme remainder of a proxy URL.
/// Mirrors `src/proxy/url.ts` and `windows/app/src/lib/proxy-url.ts` so unencoded `/`, `?`, `#`
/// (and `@`) inside passwords — including portless hosts and numeric password prefixes — never leak.
pub(super) fn split_proxy_authority(rest: &str) -> (String, Option<usize>) {
    let delim_idx = rest.find(['/', '?', '#']);
    let before_delim = delim_idx.map_or(rest, |i| &rest[..i]);
    let at_in_before = before_delim.rfind('@');
    if let Some(at) = at_in_before {
        if is_host_port(&before_delim[at + 1..]) {
            return (before_delim.to_string(), Some(at));
        }
    }
    if let Some(d_idx) = delim_idx {
        if let Some(last_at) = rest.rfind('@') {
            if last_at > d_idx {
                let after_at = &rest[last_at + 1..];
                let after_delim = after_at.find(['/', '?', '#']);
                let candidate_host_port = after_delim.map_or(after_at, |i| &after_at[..i]);
                let before_is_real_endpoint =
                    is_likely_proxy_host_port(before_delim) || is_bracketed_host(before_delim);
                let between = &rest[d_idx..last_at];
                let before_is_portless_path_host = !before_delim.contains(':')
                    && is_likely_proxy_host(before_delim)
                    && (between.contains('=')
                        || (between.starts_with('/') && between[1..].contains(['/', '?', '#'])));
                if is_host_port(candidate_host_port)
                    || (!candidate_host_port.is_empty()
                        && !before_is_real_endpoint
                        && !before_is_portless_path_host)
                {
                    return (
                        format!("{}@{}", &rest[..last_at], candidate_host_port),
                        Some(last_at),
                    );
                }
            }
        }
    }
    if let Some(at) = at_in_before {
        return (before_delim.to_string(), Some(at));
    }
    (before_delim.to_string(), None)
}

pub(crate) fn redact_proxy_url_for_compare(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let (scheme_prefix, rest) = split_proxy_url_scheme(trimmed);
    let (authority, at_idx) = split_proxy_authority(rest);
    if let Some(at) = at_idx {
        return format!("{scheme_prefix}{}", &authority[at + 1..]);
    }
    if !is_likely_proxy_host_port(&authority)
        && !is_bracketed_host(&authority)
        && !is_likely_proxy_host(&authority)
        && rest.get(authority.len()..).is_some_and(|tail| tail.contains('@'))
    {
        return "[REDACTED]".to_string();
    }
    format!("{scheme_prefix}{authority}")
}

pub(super) fn normalize_proxy_for_compare(raw: &str) -> String {
    let redacted = redact_proxy_url_for_compare(raw);
    if let Some(normalized) = normalize_and_validate_http_proxy_url(&redacted) {
        return normalized;
    }
    redacted.trim().trim_end_matches('/').to_ascii_lowercase()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum ProcessProxyCheck {
    Matched(String),
    Mismatch(String),
    Missing,
    Unreadable,
}

pub(super) fn parse_chromium_proxy_rule(raw: &str) -> (Option<String>, Option<String>) {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return (None, None);
    }
    if !trimmed.contains('=') {
        return (Some(trimmed.to_string()), Some(trimmed.to_string()));
    }
    let mut http_ep: Option<String> = None;
    let mut https_ep: Option<String> = None;
    for seg in trimmed.split(';') {
        let part = seg.trim();
        if let Some((scheme, val)) = part.split_once('=') {
            let s = scheme.trim().to_ascii_lowercase();
            let v = val.trim();
            if v.is_empty() {
                continue;
            }
            if s == "http" {
                http_ep = Some(v.to_string());
            } else if s == "https" {
                https_ep = Some(v.to_string());
            }
        }
    }
    (http_ep, https_ep)
}

pub(super) fn evaluate_process_proxy(
    proc_info: &InspectedProxyProcess,
    expected_http: &str,
    expected_https: &str,
) -> ProcessProxyCheck {
    // P1-8: a `--proxy-server` flag exists but the helper rejected its value as ambiguous
    // (e.g. path/query `;https=` collision). The effective Chromium rule is unknowable, so
    // never let a matching env var upgrade this to `Matched`; fail closed to `unknown`.
    if proc_info.cli_proxy_server_rejected {
        return ProcessProxyCheck::Unreadable;
    }
    if !proc_info.env_readable {
        // Even if PEB env cannot be read, if an explicit --proxy-server CLI rule contradicts
        // the expected endpoints we can surface mismatch; otherwise fail safe to Unreadable.
        if let Some(cli_rule) = proc_info.cli_proxy_server.as_deref() {
            let (cli_http, cli_https) = parse_chromium_proxy_rule(cli_rule);
            let norm_exp_https = normalize_proxy_for_compare(expected_https);
            let norm_exp_http = normalize_proxy_for_compare(expected_http);
            if let Some(ch) = cli_https.as_deref() {
                if !norm_exp_https.is_empty() && normalize_proxy_for_compare(ch) != norm_exp_https {
                    return ProcessProxyCheck::Mismatch(redact_proxy_url_for_compare(ch));
                }
            }
            if let Some(ch) = cli_http.as_deref() {
                if !norm_exp_http.is_empty() && normalize_proxy_for_compare(ch) != norm_exp_http {
                    return ProcessProxyCheck::Mismatch(redact_proxy_url_for_compare(ch));
                }
            }
        }
        return ProcessProxyCheck::Unreadable;
    }

    let norm_exp_https = normalize_proxy_for_compare(expected_https);
    let norm_exp_http = normalize_proxy_for_compare(expected_http);
    let split_protocols =
        !norm_exp_http.is_empty() && !norm_exp_https.is_empty() && norm_exp_http != norm_exp_https;

    let env_https = proc_info
        .https_proxy
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            proc_info
                .all_proxy
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
        });
    let env_http = proc_info
        .http_proxy
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            proc_info
                .all_proxy
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
        });

    // Validate optional Chromium --proxy-server CLI rule on main process if present.
    if let Some(cli_rule) = proc_info.cli_proxy_server.as_deref() {
        let (cli_http, cli_https) = parse_chromium_proxy_rule(cli_rule);
        if split_protocols {
            if let Some(ch) = cli_https.as_deref() {
                if normalize_proxy_for_compare(ch) != norm_exp_https {
                    return ProcessProxyCheck::Mismatch(redact_proxy_url_for_compare(ch));
                }
            }
            if let Some(ch) = cli_http.as_deref() {
                if normalize_proxy_for_compare(ch) != norm_exp_http {
                    return ProcessProxyCheck::Mismatch(redact_proxy_url_for_compare(ch));
                }
            }
        } else {
            let target_norm = if !norm_exp_https.is_empty() {
                &norm_exp_https
            } else {
                &norm_exp_http
            };
            if let Some(ch) = cli_https.as_deref() {
                if !target_norm.is_empty() && normalize_proxy_for_compare(ch) != *target_norm {
                    return ProcessProxyCheck::Mismatch(redact_proxy_url_for_compare(ch));
                }
            }
            if let Some(ch) = cli_http.as_deref() {
                if !target_norm.is_empty() && normalize_proxy_for_compare(ch) != *target_norm {
                    return ProcessProxyCheck::Mismatch(redact_proxy_url_for_compare(ch));
                }
            }
        }
    }

    if env_https.is_none() && env_http.is_none() {
        return ProcessProxyCheck::Missing;
    }

    if split_protocols {
        let Some(https_val) = env_https else {
            return ProcessProxyCheck::Missing;
        };
        if normalize_proxy_for_compare(https_val) != norm_exp_https {
            return ProcessProxyCheck::Mismatch(redact_proxy_url_for_compare(https_val));
        }
        let Some(http_val) = env_http else {
            return ProcessProxyCheck::Missing;
        };
        if normalize_proxy_for_compare(http_val) != norm_exp_http {
            return ProcessProxyCheck::Mismatch(redact_proxy_url_for_compare(http_val));
        }
        return ProcessProxyCheck::Matched(redact_proxy_url_for_compare(https_val));
    }

    let target_norm = if !norm_exp_https.is_empty() {
        &norm_exp_https
    } else {
        &norm_exp_http
    };
    if let Some(h) = env_https {
        if normalize_proxy_for_compare(h) != *target_norm {
            return ProcessProxyCheck::Mismatch(redact_proxy_url_for_compare(h));
        }
    }
    if let Some(h) = env_http {
        if normalize_proxy_for_compare(h) != *target_norm {
            return ProcessProxyCheck::Mismatch(redact_proxy_url_for_compare(h));
        }
    }
    if let Some(observed) = env_https.or(env_http) {
        return ProcessProxyCheck::Matched(redact_proxy_url_for_compare(observed));
    }
    ProcessProxyCheck::Missing
}

/// Classify running Antigravity proxy state from inspected main & `language_server` processes,
/// comparing HTTP/HTTPS protocols separately, incorporating Chromium `--proxy-server`, and
/// failing safe to `"unknown"` whenever required process evidence cannot be read.
pub(crate) fn classify_running_proxy_processes(
    expected_http: &str,
    expected_https: &str,
    processes: &[InspectedProxyProcess],
) -> RunningProxyInspection {
    if processes.is_empty() {
        return RunningProxyInspection {
            running_state: "not_running".to_string(),
            actual_url: None,
        };
    }

    let main_procs: Vec<&InspectedProxyProcess> = processes.iter().filter(|p| p.kind == "main").collect();
    let ls_procs: Vec<&InspectedProxyProcess> =
        processes.iter().filter(|p| p.kind == "language_server").collect();

    let mut main_mismatch: Option<String> = None;
    let mut main_matched_url: Option<String> = None;
    let mut main_missing = false;
    let mut main_unreadable = false;

    for mp in &main_procs {
        match evaluate_process_proxy(mp, expected_http, expected_https) {
            ProcessProxyCheck::Matched(url) => {
                if main_matched_url.is_none() {
                    main_matched_url = Some(url);
                }
            }
            ProcessProxyCheck::Mismatch(url) => {
                if main_mismatch.is_none() {
                    main_mismatch = Some(url);
                }
            }
            ProcessProxyCheck::Missing => main_missing = true,
            ProcessProxyCheck::Unreadable => main_unreadable = true,
        }
    }

    let app_matches = !main_procs.is_empty() && main_mismatch.is_none() && !main_missing && !main_unreadable;

    if !ls_procs.is_empty() {
        let mut ls_mismatch: Option<String> = None;
        let mut ls_matched_url: Option<String> = None;
        let mut ls_missing = false;
        let mut ls_unreadable = false;

        for ls in &ls_procs {
            match evaluate_process_proxy(ls, expected_http, expected_https) {
                ProcessProxyCheck::Matched(url) => {
                    if ls_matched_url.is_none() {
                        ls_matched_url = Some(url);
                    }
                }
                ProcessProxyCheck::Mismatch(url) => {
                    if ls_mismatch.is_none() {
                        ls_mismatch = Some(url);
                    }
                }
                ProcessProxyCheck::Missing => ls_missing = true,
                ProcessProxyCheck::Unreadable => ls_unreadable = true,
            }
        }

        if let Some(mismatch_url) = ls_mismatch {
            return RunningProxyInspection {
                running_state: if app_matches {
                    "overridden".to_string()
                } else {
                    "mismatch".to_string()
                },
                actual_url: Some(mismatch_url),
            };
        }
        if let Some(mismatch_url) = main_mismatch {
            return RunningProxyInspection {
                running_state: "mismatch".to_string(),
                actual_url: Some(mismatch_url),
            };
        }
        if ls_missing || main_missing {
            return RunningProxyInspection {
                running_state: "missing".to_string(),
                actual_url: None,
            };
        }
        if ls_unreadable || main_unreadable {
            return RunningProxyInspection {
                running_state: "unknown".to_string(),
                actual_url: None,
            };
        }
        if let Some(observed) = ls_matched_url.or(main_matched_url) {
            return RunningProxyInspection {
                running_state: "matched".to_string(),
                actual_url: Some(observed),
            };
        }
        return RunningProxyInspection {
            running_state: "unknown".to_string(),
            actual_url: None,
        };
    }

    if let Some(mismatch_url) = main_mismatch {
        return RunningProxyInspection {
            running_state: "mismatch".to_string(),
            actual_url: Some(mismatch_url),
        };
    }
    if main_missing {
        return RunningProxyInspection {
            running_state: "missing".to_string(),
            actual_url: None,
        };
    }
    if main_unreadable || main_procs.is_empty() {
        return RunningProxyInspection {
            running_state: "unknown".to_string(),
            actual_url: None,
        };
    }

    RunningProxyInspection {
        running_state: "matched".to_string(),
        actual_url: main_matched_url,
    }
}

pub fn inspect_running_antigravity_proxy(
    resource_dir: Option<&Path>,
    expected_http: &str,
    expected_https: &str,
) -> RunningProxyInspection {
    let install_dir = resolve_antigravity_dir();
    let prefix = install_dir.to_string_lossy().to_string();
    let Some(helper) = resolve_win_helper_exe(resource_dir) else {
        return RunningProxyInspection {
            running_state: "unknown".to_string(),
            actual_url: None,
        };
    };

    match run_win_helper(&helper, &["proxy-inspect", "--prefix", &prefix]) {
        Ok(val) => {
            let procs: Vec<InspectedProxyProcess> = val
                .get("processes")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|item| {
                            let kind = item.get("kind").and_then(|v| v.as_str())?.to_string();
                            let env_readable =
                                item.get("envReadable").and_then(|v| v.as_bool()).unwrap_or(false);
                            let read_opt = |k: &str| {
                                item.get(k)
                                    .and_then(|v| v.as_str())
                                    .map(|s| s.trim().to_string())
                                    .filter(|s| !s.is_empty())
                            };
                            Some(InspectedProxyProcess {
                                kind,
                                env_readable,
                                https_proxy: read_opt("httpsProxy"),
                                http_proxy: read_opt("httpProxy"),
                                all_proxy: read_opt("allProxy"),
                                cli_proxy_server: read_opt("cliProxyServer"),
                                cli_proxy_server_rejected: item
                                    .get("cliProxyServerRejected")
                                    .and_then(|v| v.as_bool())
                                    .unwrap_or(false),
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();
            classify_running_proxy_processes(expected_http, expected_https, &procs)
        }
        Err(_) => RunningProxyInspection {
            running_state: "unknown".to_string(),
            actual_url: None,
        },
    }
}
