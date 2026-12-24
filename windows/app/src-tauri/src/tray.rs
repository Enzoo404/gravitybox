use crate::antigravity::{launch_antigravity, safe_relaunch_antigravity};
use crate::backend::BackendManager;
use serde_json::json;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Instant;
use tauri::image::Image;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, WebviewWindow};

const TRAY_ICON_BYTES: &[u8] = include_bytes!("../icons/tray-icon.png");
pub const TRAY_ID: &str = "gravitybox-tray";

const TRAY_LOGICAL_WIDTH: f64 = 424.0;
const TRAY_LOGICAL_HEIGHT: f64 = 535.0;
const TRAY_LOGICAL_MARGIN: f64 = 10.0;

static MONOTONIC_EPOCH: OnceLock<Instant> = OnceLock::new();
static LAST_TRAY_HIDE_MS: AtomicU64 = AtomicU64::new(0);
static LAST_TRAY_SHOW_MS: AtomicU64 = AtomicU64::new(0);
static TRAY_AUTOHIDE_SUPPRESSED: AtomicBool = AtomicBool::new(false);
static WAS_VISIBLE_ON_TRAY_DOWN: AtomicBool = AtomicBool::new(false);

pub fn set_tray_autohide_suppressed(suppressed: bool) {
    TRAY_AUTOHIDE_SUPPRESSED.store(suppressed, Ordering::SeqCst);
}

pub fn is_tray_autohide_suppressed() -> bool {
    TRAY_AUTOHIDE_SUPPRESSED.load(Ordering::SeqCst)
}

fn now_ms() -> u64 {
    let epoch = MONOTONIC_EPOCH.get_or_init(Instant::now);
    // Start from 1 so 0 remains an unambiguous "never happened" sentinel for LAST_TRAY_*_MS.
    (epoch.elapsed().as_millis() as u64).saturating_add(1)
}

pub fn mark_tray_hidden_now() {
    LAST_TRAY_HIDE_MS.store(now_ms(), Ordering::SeqCst);
}

pub fn mark_tray_shown_now() {
    LAST_TRAY_SHOW_MS.store(now_ms(), Ordering::SeqCst);
}

fn is_recently_hidden() -> bool {
    let last_hide = LAST_TRAY_HIDE_MS.load(Ordering::SeqCst);
    last_hide != 0 && now_ms().saturating_sub(last_hide) < 220
}

/// Guard against transient Win32/WebView2 focus-loss events fired immediately during
/// tray popover activation (especially during cold WebView2 initialization).
pub fn is_within_tray_show_grace() -> bool {
    let last_show = LAST_TRAY_SHOW_MS.load(Ordering::SeqCst);
    last_show != 0 && now_ms().saturating_sub(last_show) < 350
}

pub fn show_main_window_and_focus(app: &AppHandle, page: Option<&str>) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
        if let Some(p) = page {
            let _ = app.emit("navigate-page", p);
        }
    }
}

pub fn hide_tray_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("tray") {
        if win.is_visible().unwrap_or(false) {
            let _ = win.hide();
            mark_tray_hidden_now();
        }
    }
}

pub fn ensure_tray_visible_and_focused(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("tray") {
        mark_tray_shown_now();
        if !win.is_visible().unwrap_or(false) {
            let _ = win.show();
        }
        let _ = win.set_focus();
    }
}

#[cfg(windows)]
fn get_cursor_pos() -> Option<(i32, i32)> {
    use windows_sys::Win32::Foundation::POINT;
    use windows_sys::Win32::UI::WindowsAndMessaging::GetCursorPos;

    let mut pt = POINT { x: 0, y: 0 };
    if unsafe { GetCursorPos(&mut pt) } != 0 {
        Some((pt.x, pt.y))
    } else {
        None
    }
}

#[cfg(not(windows))]
fn get_cursor_pos() -> Option<(i32, i32)> {
    None
}

fn resolve_target_monitor_scale(win: &WebviewWindow, pt_x: i32, pt_y: i32, fallback: f64) -> f64 {
    if let Ok(monitors) = win.available_monitors() {
        for m in monitors {
            let pos = m.position();
            let size = m.size();
            let right = pos.x.saturating_add(size.width as i32);
            let bottom = pos.y.saturating_add(size.height as i32);
            if pt_x >= pos.x && pt_x < right && pt_y >= pos.y && pt_y < bottom {
                let sf = m.scale_factor();
                if sf.is_finite() && sf > 0.0 {
                    return sf;
                }
            }
        }
    }
    if fallback.is_finite() && fallback > 0.0 {
        fallback
    } else {
        1.0
    }
}

#[cfg(windows)]
fn compute_tray_popup_position(
    popup_w: i32,
    popup_h: i32,
    margin: i32,
    cursor: Option<(i32, i32)>,
    anchor_corner: bool,
) -> (i32, i32) {
    use std::mem::size_of;
    use windows_sys::Win32::Foundation::POINT;
    use windows_sys::Win32::Graphics::Gdi::{
        GetMonitorInfoW, MonitorFromPoint, MONITORINFO, MONITOR_DEFAULTTONEAREST,
    };

    let (has_cursor, pt) = match (anchor_corner, cursor) {
        (false, Some((cx, cy))) => (true, POINT { x: cx, y: cy }),
        _ => (false, POINT { x: 0, y: 0 }),
    };
    let monitor = unsafe { MonitorFromPoint(pt, MONITOR_DEFAULTTONEAREST) };
    let mut info: MONITORINFO = unsafe { std::mem::zeroed() };
    info.cbSize = size_of::<MONITORINFO>() as u32;
    let has_mon = !monitor.is_null() && unsafe { GetMonitorInfoW(monitor, &mut info) } != 0;

    if !has_mon {
        return (100, 100);
    }

    let work = info.rcWork;
    let mon = info.rcMonitor;

    if !has_cursor {
        let x = (work.right - popup_w - margin).max(work.left + margin);
        let y = (work.bottom - popup_h - margin).max(work.top + margin);
        return (x, y);
    }

    // Center horizontally on cursor, then clamp inside monitor work area
    let mut x = pt.x - popup_w / 2;
    x = x.clamp(
        work.left + margin,
        (work.right - popup_w - margin).max(work.left + margin),
    );

    // Determine taskbar edge relative to monitor vs work area
    let taskbar_top = work.top > mon.top;
    let taskbar_left = work.left > mon.left;
    let taskbar_right = work.right < mon.right;

    let mut y = if taskbar_top {
        work.top + margin
    } else if taskbar_left || taskbar_right {
        pt.y - popup_h / 2
    } else {
        // Default Windows 11 bottom taskbar: pop directly above work area bottom
        work.bottom - popup_h - margin
    };

    y = y.clamp(
        work.top + margin,
        (work.bottom - popup_h - margin).max(work.top + margin),
    );
    (x, y)
}

#[cfg(not(windows))]
fn compute_tray_popup_position(
    _popup_w: i32,
    _popup_h: i32,
    _margin: i32,
    _cursor: Option<(i32, i32)>,
    _anchor_corner: bool,
) -> (i32, i32) {
    (100, 100)
}

pub fn show_tray_popover(app: &AppHandle, anchor_corner: bool) {
    let Some(win) = app.get_webview_window("tray") else {
        return;
    };
    let old_scale = win.scale_factor().unwrap_or(1.0);
    let cursor = if anchor_corner { None } else { get_cursor_pos() };
    let (probe_x, probe_y) = cursor.unwrap_or((0, 0));
    let target_scale = resolve_target_monitor_scale(&win, probe_x, probe_y, old_scale);

    let phys_w = (TRAY_LOGICAL_WIDTH * target_scale).round() as i32;
    let phys_h = (TRAY_LOGICAL_HEIGHT * target_scale).round() as i32;
    let margin = (TRAY_LOGICAL_MARGIN * target_scale).round() as i32;
    let (x, y) = compute_tray_popup_position(phys_w, phys_h, margin, cursor, anchor_corner);

    mark_tray_shown_now();
    let _ = win.set_position(PhysicalPosition::new(x, y));

    // Re-apply logical size & recompute position when crossing mixed-DPI monitors triggers WM_DPICHANGED
    let new_scale = win.scale_factor().unwrap_or(target_scale);
    if (new_scale - old_scale).abs() > 0.01 || (new_scale - target_scale).abs() > 0.01 {
        let _ = win.set_size(LogicalSize::new(TRAY_LOGICAL_WIDTH, TRAY_LOGICAL_HEIGHT));
        let eff_scale = win.scale_factor().unwrap_or(new_scale);
        let rw = (TRAY_LOGICAL_WIDTH * eff_scale).round() as i32;
        let rh = (TRAY_LOGICAL_HEIGHT * eff_scale).round() as i32;
        let rm = (TRAY_LOGICAL_MARGIN * eff_scale).round() as i32;
        let (rx, ry) = compute_tray_popup_position(rw, rh, rm, cursor, anchor_corner);
        let _ = win.set_position(PhysicalPosition::new(rx, ry));
    }

    let _ = win.show();
    let _ = win.set_focus();
    let _ = app.emit("tray-opened", ());
}

pub fn toggle_tray_popover(app: &AppHandle) {
    let Some(win) = app.get_webview_window("tray") else {
        return;
    };

    if win.is_visible().unwrap_or(false) {
        let _ = win.hide();
        mark_tray_hidden_now();
        return;
    }

    // Debounce: if tray was just hidden by blur from clicking the tray icon itself (< 220ms ago), keep hidden
    if is_recently_hidden() {
        return;
    }

    show_tray_popover(app, false);
}

pub fn build_tray_menu(app: &AppHandle, is_english: bool) -> tauri::Result<Menu<tauri::Wry>> {
    let open_main = MenuItem::with_id(
        app,
        "open_main",
        if is_english {
            "Open GravityBox"
        } else {
            "打开主界面"
        },
        true,
        None::<&str>,
    )?;
    let toggle_loc = MenuItem::with_id(
        app,
        "toggle_localization",
        if is_english {
            "Toggle Localization"
        } else {
            "切换汉化"
        },
        true,
        None::<&str>,
    )?;
    let open_ag = MenuItem::with_id(
        app,
        "open_antigravity",
        if is_english {
            "Open Antigravity"
        } else {
            "打开 Antigravity"
        },
        true,
        None::<&str>,
    )?;
    let safe_relaunch = MenuItem::with_id(
        app,
        "safe_relaunch",
        if is_english {
            "Safely Relaunch Antigravity"
        } else {
            "安全重启 Antigravity"
        },
        true,
        None::<&str>,
    )?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(
        app,
        "quit",
        if is_english {
            "Quit GravityBox"
        } else {
            "退出 GravityBox"
        },
        true,
        None::<&str>,
    )?;

    Menu::with_items(
        app,
        &[
            &open_main,
            &sep1,
            &toggle_loc,
            &open_ag,
            &safe_relaunch,
            &sep2,
            &quit,
        ],
    )
}

pub fn update_tray_menu_language(app: &AppHandle, is_english: bool) {
    crate::i18n::set_english(is_english);
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        if let Ok(menu) = build_tray_menu(app, is_english) {
            let _ = tray.set_menu(Some(menu));
        }
    }
}

pub fn setup_tray(app: &AppHandle, backend: Arc<BackendManager>, is_english: bool) -> tauri::Result<()> {
    let icon = Image::from_bytes(TRAY_ICON_BYTES)?;
    let menu = build_tray_menu(app, is_english)?;

    let backend_for_menu = Arc::clone(&backend);

    TrayIconBuilder::with_id(TRAY_ID)
        .icon(icon)
        .tooltip("GravityBox")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state,
                ..
            } = event
            {
                match button_state {
                    MouseButtonState::Down => {
                        let visible = tray
                            .app_handle()
                            .get_webview_window("tray")
                            .and_then(|w| w.is_visible().ok())
                            .unwrap_or(false);
                        WAS_VISIBLE_ON_TRAY_DOWN.store(visible || is_recently_hidden(), Ordering::SeqCst);
                    }
                    MouseButtonState::Up => {
                        if WAS_VISIBLE_ON_TRAY_DOWN.swap(false, Ordering::SeqCst) {
                            hide_tray_window(tray.app_handle());
                            return;
                        }
                        toggle_tray_popover(tray.app_handle());
                    }
                }
            }
        })
        .on_menu_event(move |app, event| match event.id().as_ref() {
            "open_main" => {
                hide_tray_window(app);
                show_main_window_and_focus(app, None);
            }
            "toggle_localization" => {
                let mgr = Arc::clone(&backend_for_menu);
                let handle = app.clone();
                std::thread::spawn(move || {
                    let status_val = mgr
                        .request(
                            json!({ "command": "status", "includeAccounts": false, "includeTasks": false }),
                        )
                        .ok();
                    let Some(status_obj) = status_val.as_ref().and_then(|v| v.get("status")) else {
                        let _ = handle.emit(
                            "toast-message",
                            json!({
                                "message": crate::i18n::tr("无法获取当前状态，请稍后重试", "Unable to fetch current status. Please try again shortly."),
                                "error": true
                            }),
                        );
                        return;
                    };
                    let loc_state = status_obj
                        .get("localizationState")
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    let active_locale = status_obj.get("locale").and_then(|v| v.as_str()).unwrap_or("");
                    // 英文界面或官方原生中文避让态下忽略托盘右键切换汉化，防止破坏语言解耦与原生中文避让
                    if loc_state == "native_upstream"
                        || loc_state == "disabled_by_locale"
                        || active_locale == "en"
                    {
                        return;
                    }
                    let Some(currently_enabled) =
                        status_obj.get("translationEnabled").and_then(|b| b.as_bool())
                    else {
                        let _ = handle.emit(
                            "toast-message",
                            json!({
                                "message": crate::i18n::tr("无法读取当前汉化开关状态，请稍后重试", "Unable to read localization toggle state. Please try again."),
                                "error": true
                            }),
                        );
                        return;
                    };
                    let next_enabled = !currently_enabled;
                    let cmd = if currently_enabled { "pause" } else { "resume" };
                    match mgr.request(json!({ "command": cmd })) {
                        Ok(val) if val.get("ok").and_then(|v| v.as_bool()) != Some(false) => {
                            let _ = crate::config::save_config_patch(
                                mgr.state_dir.as_path(),
                                json!({ "translationEnabled": next_enabled }),
                            );
                            let _ = handle.emit("backend-data-changed", json!({ "command": cmd }));
                        }
                        Ok(val) => {
                            let msg = val
                                .get("error")
                                .and_then(|v| v.as_str())
                                .unwrap_or(crate::i18n::tr("操作未能完成", "Action could not be completed"))
                                .to_string();
                            let _ = handle.emit("toast-message", json!({ "message": msg, "error": true }));
                            let _ = handle.emit("backend-data-changed", json!({ "command": cmd }));
                        }
                        Err(err) => {
                            let _ = handle.emit("toast-message", json!({ "message": err, "error": true }));
                        }
                    }
                });
            }
            "open_antigravity" => {
                hide_tray_window(app);
                let state_dir = backend_for_menu.state_dir.clone();
                let handle = app.clone();
                std::thread::spawn(move || {
                    if let Err(err) = launch_antigravity(Some(state_dir.as_path())) {
                        let _ = handle.emit("toast-message", json!({ "message": err, "error": true }));
                    }
                });
            }
            "safe_relaunch" => {
                hide_tray_window(app);
                let res_dir = backend_for_menu.resource_dir().map(|p| p.to_path_buf());
                let state_dir = backend_for_menu.state_dir.clone();
                let handle = app.clone();
                std::thread::spawn(move || {
                    let outcome =
                        safe_relaunch_antigravity(res_dir.as_deref(), Some(state_dir.as_path()), false);
                    match outcome {
                        Ok(res) if res.needs_background_exit_confirmation => {
                            show_main_window_and_focus(&handle, None);
                            let _ = handle.emit(
                                "confirm-background-relaunch",
                                json!({ "message": res.message, "reason": res.reason }),
                            );
                        }
                        Ok(res) => {
                            let _ = handle.emit(
                                "toast-message",
                                json!({ "message": res.message, "error": !res.ok }),
                            );
                        }
                        Err(err) => {
                            let _ = handle.emit("toast-message", json!({ "message": err, "error": true }));
                        }
                    }
                    let _ = handle.emit("backend-data-changed", json!({ "command": "relaunch" }));
                });
            }
            "quit" => {
                let mgr = Arc::clone(&backend_for_menu);
                let handle = app.clone();
                std::thread::spawn(move || {
                    mgr.graceful_stop();
                    handle.exit(0);
                });
            }
            _ => {}
        })
        .build(app)?;

    Ok(())
}
