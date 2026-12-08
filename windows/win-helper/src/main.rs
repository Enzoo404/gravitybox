mod cred;
mod error;
mod fs_owner;
mod network;
mod pe;
mod pipe;
mod process;
mod trash;
mod util;

use std::env;
use std::io::{self, Write};
use std::process::ExitCode;

use serde::Serialize;

use crate::error::HelperError;

fn emit_json<T: Serialize>(value: &T) {
    let line = serde_json::to_string(value).unwrap_or_else(|_| {
        r#"{"ok":false,"code":"SERIALIZE_ERROR","error":"failed to serialize response"}"#
            .to_string()
    });
    let stdout = io::stdout();
    let mut handle = stdout.lock();
    let _ = handle.write_all(line.as_bytes());
    let _ = handle.write_all(b"\n");
    let _ = handle.flush();
}

fn emit_json_sensitive<T: Serialize>(value: &T) {
    let line = serde_json::to_string(value).unwrap_or_else(|_| {
        r#"{"ok":false,"code":"SERIALIZE_ERROR","error":"failed to serialize response"}"#
            .to_string()
    });
    let stdout = io::stdout();
    let mut handle = stdout.lock();
    let _ = handle.write_all(line.as_bytes());
    let _ = handle.write_all(b"\n");
    let _ = handle.flush();
    let mut bytes = line.into_bytes();
    util::zeroize_bytes(&mut bytes);
}

fn emit_error(err: &HelperError) {
    let line = err.to_json_line();
    let stdout = io::stdout();
    let mut handle = stdout.lock();
    let _ = handle.write_all(line.as_bytes());
    let _ = handle.write_all(b"\n");
    let _ = handle.flush();
}

/// Split `--flag=value` or take next arg as value for `--flag value`.
fn parse_flag_value(
    flag_name: &str,
    arg: &str,
    args: &mut std::iter::Peekable<std::vec::IntoIter<String>>,
) -> Result<Option<String>, HelperError> {
    if arg == flag_name {
        let val = args
            .next()
            .ok_or_else(|| HelperError::invalid_args(format!("missing value for {flag_name}")))?;
        Ok(Some(val))
    } else if let Some(rest) = arg.strip_prefix(flag_name).and_then(|s| s.strip_prefix('=')) {
        Ok(Some(rest.to_string()))
    } else {
        Ok(None)
    }
}

fn dispatch(mut args: Vec<String>) -> Result<(), HelperError> {
    if args.len() < 2 {
        return Err(HelperError::invalid_args(
            "missing subcommand (expected one of: cred-read, cred-write, cred-delete, ls-inspect, port-owner, app-processes, proxy-inspect, process-tree, app-graceful-close, trash-move, pe-version, verify-pipe-server, pipe-request, check-file-owner, read-safe-file)",
        ));
    }

    let subcommand = args.remove(1);
    let rest: Vec<String> = args.into_iter().skip(1).collect();
    let mut iter = rest.into_iter().peekable();

    match subcommand.as_str() {
        "cred-read" => {
            let mut service: Option<String> = None;
            let mut account: Option<String> = None;
            while let Some(arg) = iter.next() {
                if let Some(v) = parse_flag_value("--service", &arg, &mut iter)? {
                    service = Some(v);
                } else if let Some(v) = parse_flag_value("--account", &arg, &mut iter)? {
                    account = Some(v);
                } else {
                    return Err(HelperError::invalid_args("unknown argument for cred-read"));
                }
            }
            let service = service.ok_or_else(|| HelperError::invalid_args("missing --service"))?;
            let account = account.ok_or_else(|| HelperError::invalid_args("missing --account"))?;
            let resp = cred::cred_read(&service, &account)?;
            emit_json_sensitive(&resp);
            Ok(())
        }

        "cred-write" => {
            if iter.peek().is_some() {
                return Err(HelperError::invalid_args(
                    "cred-write accepts no CLI arguments; pass JSON via stdin",
                ));
            }
            let resp = cred::cred_write_from_stdin()?;
            emit_json(&resp);
            Ok(())
        }

        "cred-delete" => {
            let mut service: Option<String> = None;
            let mut account: Option<String> = None;
            while let Some(arg) = iter.next() {
                if let Some(v) = parse_flag_value("--service", &arg, &mut iter)? {
                    service = Some(v);
                } else if let Some(v) = parse_flag_value("--account", &arg, &mut iter)? {
                    account = Some(v);
                } else {
                    return Err(HelperError::invalid_args("unknown argument for cred-delete"));
                }
            }
            let service = service.ok_or_else(|| HelperError::invalid_args("missing --service"))?;
            let account = account.ok_or_else(|| HelperError::invalid_args("missing --account"))?;
            let resp = cred::cred_delete(&service, &account)?;
            emit_json(&resp);
            Ok(())
        }

        "ls-inspect" => {
            let mut exe_filter: Option<String> = None;
            while let Some(arg) = iter.next() {
                if let Some(v) = parse_flag_value("--exe-filter", &arg, &mut iter)? {
                    exe_filter = Some(v);
                } else {
                    return Err(HelperError::invalid_args("unknown argument for ls-inspect"));
                }
            }
            let resp = network::ls_inspect(exe_filter.as_deref())?;
            emit_json_sensitive(&resp);
            Ok(())
        }

        "port-owner" => {
            let mut port_str: Option<String> = None;
            while let Some(arg) = iter.next() {
                if let Some(v) = parse_flag_value("--port", &arg, &mut iter)? {
                    port_str = Some(v);
                } else {
                    return Err(HelperError::invalid_args("unknown argument for port-owner"));
                }
            }
            let port_str = port_str.ok_or_else(|| HelperError::invalid_args("missing --port"))?;
            let port: u16 = port_str
                .parse()
                .map_err(|_| HelperError::invalid_args("invalid --port (expected 1..65535)"))?;
            let resp = network::port_owner(port)?;
            emit_json(&resp);
            Ok(())
        }

        "app-processes" => {
            let mut prefixes: Vec<String> = Vec::new();
            while let Some(arg) = iter.next() {
                if let Some(v) = parse_flag_value("--prefix", &arg, &mut iter)? {
                    if !v.trim().is_empty() {
                        prefixes.push(v);
                    }
                } else {
                    return Err(HelperError::invalid_args(
                        "unknown argument for app-processes",
                    ));
                }
            }
            let resp = process::app_processes(&prefixes)?;
            emit_json(&resp);
            Ok(())
        }

        "proxy-inspect" => {
            let mut prefixes: Vec<String> = Vec::new();
            while let Some(arg) = iter.next() {
                if let Some(v) = parse_flag_value("--prefix", &arg, &mut iter)? {
                    if !v.trim().is_empty() {
                        prefixes.push(v);
                    }
                } else {
                    return Err(HelperError::invalid_args(
                        "unknown argument for proxy-inspect",
                    ));
                }
            }
            if prefixes.is_empty() {
                return Err(HelperError::invalid_args("missing --prefix"));
            }
            let resp = process::proxy_inspect(&prefixes)?;
            emit_json(&resp);
            Ok(())
        }

        "process-tree" => {
            if iter.peek().is_some() {
                return Err(HelperError::invalid_args(
                    "process-tree accepts no CLI arguments",
                ));
            }
            let resp = process::process_tree()?;
            emit_json(&resp);
            Ok(())
        }

        "app-graceful-close" => {
            let mut prefixes: Vec<String> = Vec::new();
            let mut timeout_ms: u64 = 8000;
            let mut confirm_background_exit = false;
            let mut grace_ms: u64 = 2500;
            let mut include_detached_daemons = false;
            while let Some(arg) = iter.next() {
                if let Some(v) = parse_flag_value("--prefix", &arg, &mut iter)? {
                    prefixes.push(v);
                } else if let Some(v) = parse_flag_value("--timeout-ms", &arg, &mut iter)? {
                    timeout_ms = v.parse().map_err(|_| {
                        HelperError::invalid_args("invalid --timeout-ms (expected integer >= 0)")
                    })?;
                } else if let Some(v) = parse_flag_value("--grace-ms", &arg, &mut iter)? {
                    grace_ms = v.parse().map_err(|_| {
                        HelperError::invalid_args("invalid --grace-ms (expected integer >= 0)")
                    })?;
                } else if arg == "--confirm-background-exit"
                    || arg == "--confirm-background-exit=true"
                {
                    confirm_background_exit = true;
                } else if arg == "--confirm-background-exit=false" {
                    confirm_background_exit = false;
                } else if arg == "--include-detached-daemons"
                    || arg == "--include-detached-daemons=true"
                {
                    include_detached_daemons = true;
                } else if arg == "--include-detached-daemons=false" {
                    include_detached_daemons = false;
                } else {
                    return Err(HelperError::invalid_args(
                        "unknown argument for app-graceful-close",
                    ));
                }
            }
            if prefixes.is_empty() {
                return Err(HelperError::invalid_args("missing --prefix"));
            }
            let opts = process::GracefulCloseOptions {
                timeout_ms,
                confirm_background_exit,
                grace_ms,
                include_detached_daemons,
            };
            let resp = process::app_graceful_close(&prefixes, opts)?;
            emit_json(&resp);
            Ok(())
        }

        "verify-pipe-server" => {
            let mut pipe_name: Option<String> = None;
            let mut expected_pid: Option<u32> = None;
            let mut expected_exe: Option<String> = None;
            while let Some(arg) = iter.next() {
                if let Some(v) = parse_flag_value("--pipe", &arg, &mut iter)? {
                    pipe_name = Some(v);
                } else if let Some(v) = parse_flag_value("--expected-pid", &arg, &mut iter)? {
                    let pid: u32 = v.parse().map_err(|_| {
                        HelperError::invalid_args("invalid --expected-pid (expected integer > 0)")
                    })?;
                    expected_pid = Some(pid);
                } else if let Some(v) = parse_flag_value("--expected-exe", &arg, &mut iter)? {
                    expected_exe = Some(v);
                } else {
                    return Err(HelperError::invalid_args(
                        "unknown argument for verify-pipe-server",
                    ));
                }
            }
            let pipe_name = pipe_name.ok_or_else(|| HelperError::invalid_args("missing --pipe"))?;
            let resp = pipe::verify_pipe_server(
                &pipe_name,
                expected_pid,
                expected_exe.as_deref(),
            )?;
            emit_json(&resp);
            Ok(())
        }

        "pipe-request" => {
            if iter.peek().is_some() {
                return Err(HelperError::invalid_args(
                    "pipe-request accepts no CLI arguments; pass JSON via stdin",
                ));
            }
            let resp = pipe::pipe_request_from_stdin()?;
            emit_json_sensitive(&resp);
            Ok(())
        }

        "check-file-owner" => {
            let mut path: Option<String> = None;
            while let Some(arg) = iter.next() {
                if let Some(v) = parse_flag_value("--path", &arg, &mut iter)? {
                    path = Some(v);
                } else {
                    return Err(HelperError::invalid_args(
                        "unknown argument for check-file-owner",
                    ));
                }
            }
            let path = path.ok_or_else(|| HelperError::invalid_args("missing --path"))?;
            let resp = fs_owner::check_file_owner(&path)?;
            emit_json(&resp);
            Ok(())
        }

        "read-safe-file" => {
            let mut path: Option<String> = None;
            let mut max_bytes: usize = 2 * 1024 * 1024;
            while let Some(arg) = iter.next() {
                if let Some(v) = parse_flag_value("--path", &arg, &mut iter)? {
                    path = Some(v);
                } else if let Some(v) = parse_flag_value("--max-bytes", &arg, &mut iter)? {
                    max_bytes = v.parse().map_err(|_| {
                        HelperError::invalid_args("invalid --max-bytes (expected positive integer)")
                    })?;
                } else {
                    return Err(HelperError::invalid_args(
                        "unknown argument for read-safe-file",
                    ));
                }
            }
            let path = path.ok_or_else(|| HelperError::invalid_args("missing --path"))?;
            let resp = fs_owner::read_safe_file(&path, max_bytes)?;
            emit_json_sensitive(&resp);
            Ok(())
        }

        "trash-move" => {
            if iter.peek().is_some() {
                return Err(HelperError::invalid_args(
                    "trash-move accepts no CLI arguments; pass JSON via stdin",
                ));
            }
            let resp = trash::trash_move_from_stdin()?;
            emit_json(&resp);
            Ok(())
        }

        "pe-version" => {
            let mut path: Option<String> = None;
            while let Some(arg) = iter.next() {
                if let Some(v) = parse_flag_value("--path", &arg, &mut iter)? {
                    path = Some(v);
                } else {
                    return Err(HelperError::invalid_args("unknown argument for pe-version"));
                }
            }
            let path = path.ok_or_else(|| HelperError::invalid_args("missing --path"))?;
            let resp = pe::pe_version(&path)?;
            emit_json(&resp);
            Ok(())
        }

        _ => Err(HelperError::invalid_args("unknown subcommand")),
    }
}

fn main() -> ExitCode {
    let args: Vec<String> = env::args().collect();
    match dispatch(args) {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            emit_error(&err);
            ExitCode::FAILURE
        }
    }
}
