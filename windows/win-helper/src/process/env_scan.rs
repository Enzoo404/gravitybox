use crate::util::zeroize_bytes;

use super::redact::redact_proxy_url_credentials;

const SERVER_CSRF_ENV_KEY: &str = "ANTIGRAVITY_SERVER_CSRF_TOKEN";
const SIDECAR_CSRF_ENV_KEY: &str = "ANTIGRAVITY_CSRF_TOKEN";
const LS_ADDRESS_ENV_KEY: &str = "ANTIGRAVITY_LS_ADDRESS";
const HTTP_PROXY_ENV_KEY: &str = "HTTP_PROXY";
const HTTPS_PROXY_ENV_KEY: &str = "HTTPS_PROXY";
const ALL_PROXY_ENV_KEY: &str = "ALL_PROXY";
const NO_PROXY_ENV_KEY: &str = "NO_PROXY";
const NODE_USE_ENV_PROXY_KEY: &str = "NODE_USE_ENV_PROXY";

#[derive(Clone, Default, PartialEq, Eq)]
pub struct EnvCsrfScan {
    pub csrf_token: Option<String>,
    pub ls_port: Option<u16>,
}

impl std::fmt::Debug for EnvCsrfScan {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("EnvCsrfScan")
            .field("csrf_token", &self.csrf_token.as_ref().map(|_| "[REDACTED]"))
            .field("ls_port", &self.ls_port)
            .finish()
    }
}

impl Drop for EnvCsrfScan {
    fn drop(&mut self) {
        if let Some(tok) = self.csrf_token.take() {
            let mut tok_bytes = tok.into_bytes();
            crate::util::zeroize_bytes(&mut tok_bytes);
        }
    }
}

/// Redacted proxy environment variables extracted from a process's PEB environment block.
/// Any `user:pass@` authority credentials are stripped immediately before storing here.
#[derive(Clone, Default, PartialEq, Eq)]
pub struct EnvProxyScan {
    pub https_proxy: Option<String>,
    pub http_proxy: Option<String>,
    pub all_proxy: Option<String>,
    pub no_proxy: Option<String>,
    pub node_use_env_proxy: Option<String>,
}

impl std::fmt::Debug for EnvProxyScan {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("EnvProxyScan")
            .field("https_proxy", &self.https_proxy.as_deref().map(|_| "[REDACTED]"))
            .field("http_proxy", &self.http_proxy.as_deref().map(|_| "[REDACTED]"))
            .field("all_proxy", &self.all_proxy.as_deref().map(|_| "[REDACTED]"))
            .field("no_proxy", &self.no_proxy)
            .field("node_use_env_proxy", &self.node_use_env_proxy)
            .finish()
    }
}

fn utf16_key_eq_ascii_ignore_case(slice: &[u16], expected: &str) -> bool {
    slice.len() == expected.len()
        && slice
            .iter()
            .zip(expected.as_bytes().iter())
            .all(|(&w, &b)| w <= 0x7F && (w as u8).eq_ignore_ascii_case(&b))
}

fn parse_port_from_ls_address(raw: &str) -> Option<u16> {
    let trimmed = raw.trim().trim_end_matches('/');
    let (_, port_part) = trimmed.rsplit_once(':')?;
    let port: u16 = port_part.parse().ok()?;
    if port > 0 {
        Some(port)
    } else {
        None
    }
}

/// Scan a UTF-16LE Windows environment block (`KEY=VAL\0KEY2=VAL2\0\0`) for:
/// - `ANTIGRAVITY_SERVER_CSRF_TOKEN` (highest priority)
/// - `ANTIGRAVITY_CSRF_TOKEN` (Antigravity 2.34+ sidecar/child process env var)
/// - `ANTIGRAVITY_LS_ADDRESS` (optional `host:port` binding check)
pub fn scan_env_utf16_for_csrf(words: &[u16]) -> EnvCsrfScan {
    let mut server_csrf: Option<String> = None;
    let mut sidecar_csrf: Option<String> = None;
    let mut ls_port: Option<u16> = None;

    let mut pos = 0usize;
    while pos < words.len() {
        if words[pos] == 0 {
            // Double-NUL end of environment block
            break;
        }
        let end = words[pos..]
            .iter()
            .position(|&w| w == 0)
            .map(|off| pos + off)
            .unwrap_or(words.len());

        let entry = &words[pos..end];
        if let Some(eq_idx) = entry.iter().position(|&w| w == b'=' as u16) {
            let key = &entry[..eq_idx];
            let val_slice = &entry[eq_idx + 1..];
            if !val_slice.is_empty() {
                if utf16_key_eq_ascii_ignore_case(key, SERVER_CSRF_ENV_KEY) {
                    let mut raw = String::from_utf16_lossy(val_slice);
                    let trimmed = raw.trim().to_string();
                    let mut raw_bytes = std::mem::take(&mut raw).into_bytes();
                    crate::util::zeroize_bytes(&mut raw_bytes);
                    if !trimmed.is_empty() {
                        if let Some(prev) = server_csrf.replace(trimmed) {
                            let mut pb = prev.into_bytes();
                            crate::util::zeroize_bytes(&mut pb);
                        }
                    }
                } else if utf16_key_eq_ascii_ignore_case(key, SIDECAR_CSRF_ENV_KEY) {
                    let mut raw = String::from_utf16_lossy(val_slice);
                    let trimmed = raw.trim().to_string();
                    let mut raw_bytes = std::mem::take(&mut raw).into_bytes();
                    crate::util::zeroize_bytes(&mut raw_bytes);
                    if !trimmed.is_empty() {
                        if let Some(prev) = sidecar_csrf.replace(trimmed) {
                            let mut pb = prev.into_bytes();
                            crate::util::zeroize_bytes(&mut pb);
                        }
                    }
                } else if utf16_key_eq_ascii_ignore_case(key, LS_ADDRESS_ENV_KEY) {
                    let val = String::from_utf16_lossy(val_slice);
                    ls_port = parse_port_from_ls_address(&val);
                }
            }
        }

        if end >= words.len() {
            break;
        }
        pos = end + 1;
    }

    let csrf_token = if let Some(s) = server_csrf {
        if let Some(unused) = sidecar_csrf {
            let mut b = unused.into_bytes();
            crate::util::zeroize_bytes(&mut b);
        }
        Some(s)
    } else {
        sidecar_csrf
    };

    EnvCsrfScan { csrf_token, ls_port }
}

/// Scan a UTF-16LE Windows environment block (`KEY=VAL\0KEY2=VAL2\0\0`) for proxy settings only.
/// Any credentials inside proxy URLs are redacted immediately and raw buffers are zeroized.
pub fn scan_env_utf16_for_proxy(words: &[u16]) -> EnvProxyScan {
    let mut scan = EnvProxyScan::default();
    let mut pos = 0usize;
    while pos < words.len() {
        if words[pos] == 0 {
            break;
        }
        let end = words[pos..]
            .iter()
            .position(|&w| w == 0)
            .map(|off| pos + off)
            .unwrap_or(words.len());

        let entry = &words[pos..end];
        if let Some(eq_idx) = entry.iter().position(|&w| w == b'=' as u16) {
            let key = &entry[..eq_idx];
            let val_slice = &entry[eq_idx + 1..];
            if !val_slice.is_empty() {
                if utf16_key_eq_ascii_ignore_case(key, HTTPS_PROXY_ENV_KEY) {
                    let raw = String::from_utf16_lossy(val_slice);
                    if let Some(redacted) = redact_proxy_url_credentials(&raw) {
                        scan.https_proxy = Some(redacted);
                    }
                    let mut bytes = raw.into_bytes();
                    zeroize_bytes(&mut bytes);
                } else if utf16_key_eq_ascii_ignore_case(key, HTTP_PROXY_ENV_KEY) {
                    let raw = String::from_utf16_lossy(val_slice);
                    if let Some(redacted) = redact_proxy_url_credentials(&raw) {
                        scan.http_proxy = Some(redacted);
                    }
                    let mut bytes = raw.into_bytes();
                    zeroize_bytes(&mut bytes);
                } else if utf16_key_eq_ascii_ignore_case(key, ALL_PROXY_ENV_KEY) {
                    let raw = String::from_utf16_lossy(val_slice);
                    if let Some(redacted) = redact_proxy_url_credentials(&raw) {
                        scan.all_proxy = Some(redacted);
                    }
                    let mut bytes = raw.into_bytes();
                    zeroize_bytes(&mut bytes);
                } else if utf16_key_eq_ascii_ignore_case(key, NO_PROXY_ENV_KEY) {
                    let val = String::from_utf16_lossy(val_slice).trim().to_string();
                    if !val.is_empty() && val.len() <= 4096 && !val.bytes().any(|b| b < 0x20 || b == 0x7f) {
                        scan.no_proxy = Some(val);
                    }
                } else if utf16_key_eq_ascii_ignore_case(key, NODE_USE_ENV_PROXY_KEY) {
                    let val = String::from_utf16_lossy(val_slice).trim().to_string();
                    if !val.is_empty() && val.len() <= 32 && !val.bytes().any(|b| b < 0x20 || b == 0x7f) {
                        scan.node_use_env_proxy = Some(val);
                    }
                }
            }
        }

        if end >= words.len() {
            break;
        }
        pos = end + 1;
    }
    scan
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::process::{scan_cli_proxy_server, ProxyProcessInfo};

    #[test]
    fn parses_csrf_token_from_utf16_env_block() {
        let mut block: Vec<u16> = Vec::new();
        for entry in [
            "PATH=C:\\Windows\\System32",
            "ANTIGRAVITY_SERVER_CSRF_TOKEN=unit-csrf-sample-value",
            "ANTIGRAVITY_CSRF_TOKEN=fallback-value",
            "ANTIGRAVITY_LS_ADDRESS=localhost:54398",
            "TEMP=C:\\Temp",
        ] {
            block.extend(entry.encode_utf16());
            block.push(0);
        }
        block.push(0);

        let scan = scan_env_utf16_for_csrf(&block);
        assert_eq!(scan.csrf_token.as_deref(), Some("unit-csrf-sample-value"));
        assert_eq!(scan.ls_port, Some(54398));

        // Sidecar fallback when ANTIGRAVITY_SERVER_CSRF_TOKEN is absent
        let mut sidecar_block: Vec<u16> = Vec::new();
        for entry in [
            "ANTIGRAVITY_CSRF_TOKEN=sidecar-unit-token",
            "ANTIGRAVITY_LS_ADDRESS=127.0.0.1:50409",
        ] {
            sidecar_block.extend(entry.encode_utf16());
            sidecar_block.push(0);
        }
        sidecar_block.push(0);
        let sidecar_scan = scan_env_utf16_for_csrf(&sidecar_block);
        assert_eq!(sidecar_scan.csrf_token.as_deref(), Some("sidecar-unit-token"));
        assert_eq!(sidecar_scan.ls_port, Some(50409));

        let empty: Vec<u16> = vec![0, 0];
        assert_eq!(scan_env_utf16_for_csrf(&empty), EnvCsrfScan::default());
    }

    #[test]
    fn proxy_env_scanner_redacts_credentials_and_ignores_unrelated_vars() {
        let block = "SECRET_TOKEN=topsecret\0https_proxy=http://alice:s3cr3t@127.0.0.1:10808/\0HTTP_PROXY=http://127.0.0.1:7890\0ALL_PROXY=socks5://bob:pw@127.0.0.1:10808\0NO_PROXY=127.0.0.1,localhost,::1\0NODE_USE_ENV_PROXY=1\0\0";
        let words: Vec<u16> = block.encode_utf16().collect();
        let scan = scan_env_utf16_for_proxy(&words);
        assert_eq!(scan.https_proxy.as_deref(), Some("http://127.0.0.1:10808"));
        assert_eq!(scan.http_proxy.as_deref(), Some("http://127.0.0.1:7890"));
        assert_eq!(scan.all_proxy.as_deref(), Some("socks5://127.0.0.1:10808"));
        assert_eq!(scan.no_proxy.as_deref(), Some("127.0.0.1,localhost,::1"));
        assert_eq!(scan.node_use_env_proxy.as_deref(), Some("1"));
        let cli_scan = scan_cli_proxy_server(
            r#""C:\Antigravity.exe" --remote-debugging-port=0 --proxy-server=http://alice:s3cr3t@127.0.0.1:7890"#,
        );
        assert!(!cli_scan.rejected);
        let serialized = serde_json::to_string(&ProxyProcessInfo {
            pid: 42,
            ppid: 1,
            kind: "main".to_string(),
            exe_path: r"C:\Programs\Antigravity\Antigravity.exe".to_string(),
            env_readable: true,
            https_proxy: scan.https_proxy,
            http_proxy: scan.http_proxy,
            all_proxy: scan.all_proxy,
            no_proxy: scan.no_proxy,
            node_use_env_proxy: scan.node_use_env_proxy,
            cli_proxy_server: cli_scan.value,
            cli_proxy_server_rejected: cli_scan.rejected,
        })
        .unwrap();
        assert!(!serialized.contains("s3cr3t"));
        assert!(!serialized.contains("alice"));
        assert!(!serialized.contains("topsecret"));
        assert!(serialized.contains(r#""cliProxyServer":"http://127.0.0.1:7890""#));
    }

    #[test]
    fn env_csrf_scan_allows_port_check_before_take_and_drop() {
        let env_words: Vec<u16> = "ANTIGRAVITY_SERVER_CSRF_TOKEN=tok_drop_check\0\0"
            .encode_utf16()
            .collect();
        let mut scan = scan_env_utf16_for_csrf(&env_words);
        assert_eq!(scan.ls_port, None);
        assert_eq!(scan.csrf_token.take().as_deref(), Some("tok_drop_check"));
        assert!(scan.csrf_token.is_none());
        drop(scan);
    }
}
