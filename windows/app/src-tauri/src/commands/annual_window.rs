use super::path_and_shell::{
    compute_annual_window_logical_size, percent_encode_query_component, sanitize_query_token,
};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct AnnualWindowParamsEvent {
    year: Option<i32>,
    available_years: Vec<i32>,
    account_id: String,
    environment_id: String,
    scope_label: Option<String>,
}

pub(super) fn open_annual_report_window_impl(
    app: AppHandle,
    year: Option<i32>,
    available_years: Option<Vec<i32>>,
    account_id: Option<String>,
    environment_id: Option<String>,
    scope_label: Option<String>,
    is_dark: Option<bool>,
) -> Result<bool, String> {
    let safe_account = {
        let v = sanitize_query_token(account_id.as_deref().unwrap_or("all"), 96);
        if v.is_empty() {
            "all".to_string()
        } else {
            v
        }
    };
    let safe_env = {
        let v = sanitize_query_token(environment_id.as_deref().unwrap_or("all"), 96);
        if v.is_empty() {
            "all".to_string()
        } else {
            v
        }
    };
    let safe_scope = scope_label
        .as_deref()
        .map(|s| sanitize_query_token(s, 48))
        .filter(|s| !s.is_empty());
    let years: Vec<i32> = available_years
        .unwrap_or_default()
        .into_iter()
        .filter(|y| *y >= 2020 && *y <= 2100)
        .take(12)
        .collect();
    let safe_year = year.filter(|y| *y >= 2020 && *y <= 2100);
    let dark = is_dark.unwrap_or(false);

    if let Some(existing) = app.get_webview_window("annual") {
        let payload = AnnualWindowParamsEvent {
            year: safe_year,
            available_years: years,
            account_id: safe_account,
            environment_id: safe_env,
            scope_label: safe_scope,
        };
        let _ = app.emit_to("annual", "gb:annual-report-params", payload);
        let _ = crate::apply_window_theme_and_backdrop(&existing, false, dark);
        let _ = existing.unminimize();
        let _ = existing.show();
        let _ = existing.set_focus();
        return Ok(true);
    }

    let screen_logical_h = app
        .get_webview_window("main")
        .and_then(|w| w.current_monitor().ok().flatten())
        .or_else(|| app.primary_monitor().ok().flatten())
        .map(|m| {
            let scale = m.scale_factor().max(1.0);
            (m.size().height as f64) / scale
        })
        .unwrap_or(900.0);
    let (target_w, target_h) = compute_annual_window_logical_size(screen_logical_h);

    let mut qs_parts: Vec<String> = Vec::new();
    if let Some(y) = safe_year {
        qs_parts.push(format!("year={}", y));
    }
    if !years.is_empty() {
        let joined = years.iter().map(|y| y.to_string()).collect::<Vec<_>>().join(",");
        qs_parts.push(format!("years={}", joined));
    }
    qs_parts.push(format!(
        "accountId={}",
        percent_encode_query_component(&safe_account)
    ));
    qs_parts.push(format!(
        "environmentId={}",
        percent_encode_query_component(&safe_env)
    ));
    if let Some(scope) = safe_scope {
        qs_parts.push(format!("scope={}", percent_encode_query_component(&scope)));
    }
    let url = format!("index.html?{}#annual", qs_parts.join("&"));

    let win = WebviewWindowBuilder::new(&app, "annual", WebviewUrl::App(url.into()))
        .title("Antigravity Replay")
        .inner_size(target_w, target_h)
        .resizable(false)
        .decorations(false)
        .shadow(true)
        .center()
        .visible(false)
        .build()
        .map_err(|e| {
            crate::i18n::tr_err("无法创建年度回顾窗口", "Unable to create Annual Report window", e)
        })?;

    #[cfg(windows)]
    {
        crate::apply_windows_rounded_corners(&win);
    }
    let _ = crate::apply_window_theme_and_backdrop(&win, false, dark);
    win.on_window_event(|event| {
        if let tauri::WindowEvent::Destroyed = event {
            super::png_batch::cleanup_png_batches_for_window("annual");
        }
    });
    let _ = win.show();
    let _ = win.set_focus();
    Ok(true)
}
