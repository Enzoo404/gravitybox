mod antigravity;
mod autostart;
mod backend;
mod commands;
mod config;
mod i18n;
mod ipc_pipe;
mod tray;
mod updater;

use backend::BackendManager;
use config::load_config;
use std::sync::Arc;
use tauri::{Manager, RunEvent, WindowEvent};
use tray::{
    hide_tray_window, is_tray_autohide_suppressed, is_within_tray_show_grace, setup_tray,
    show_main_window_and_focus, show_tray_popover,
};

#[cfg(windows)]
struct RegGuard(windows_sys::Win32::System::Registry::HKEY);

#[cfg(windows)]
impl Drop for RegGuard {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                windows_sys::Win32::System::Registry::RegCloseKey(self.0);
            }
        }
    }
}

#[cfg(windows)]
fn read_personalize_dword(value_name: &str) -> Option<u32> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr::null_mut;
    use windows_sys::Win32::Foundation::ERROR_SUCCESS;
    use windows_sys::Win32::System::Registry::{
        RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER, KEY_QUERY_VALUE, REG_DWORD,
    };

    let subkey: Vec<u16> = OsStr::new(r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize")
        .encode_wide()
        .chain(Some(0))
        .collect();
    let mut hkey: HKEY = null_mut();
    let open_res =
        unsafe { RegOpenKeyExW(HKEY_CURRENT_USER, subkey.as_ptr(), 0, KEY_QUERY_VALUE, &mut hkey) };
    if open_res != ERROR_SUCCESS || hkey.is_null() {
        return None;
    }
    let guard = RegGuard(hkey);
    let wname: Vec<u16> = OsStr::new(value_name).encode_wide().chain(Some(0)).collect();
    let mut reg_type: u32 = 0;
    let mut data: u32 = 0;
    let mut len: u32 = std::mem::size_of::<u32>() as u32;
    let res = unsafe {
        RegQueryValueExW(
            guard.0,
            wname.as_ptr(),
            null_mut(),
            &mut reg_type,
            &mut data as *mut u32 as *mut u8,
            &mut len,
        )
    };
    if res == ERROR_SUCCESS && reg_type == REG_DWORD && len == std::mem::size_of::<u32>() as u32 {
        Some(data)
    } else {
        None
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
fn is_transparency_enabled_from_reg(enable_transparency: Option<u32>) -> bool {
    !matches!(enable_transparency, Some(0))
}

#[cfg_attr(not(windows), allow(dead_code))]
fn resolve_initial_is_dark_with_system(theme_mode: &str, system_apps_use_light_theme: Option<u32>) -> bool {
    match theme_mode.trim().to_ascii_lowercase().as_str() {
        "dark" => true,
        "light" => false,
        _ => matches!(system_apps_use_light_theme, Some(0)),
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
fn solid_backdrop_rgba(is_tray: bool, is_dark: bool) -> (u8, u8, u8, u8) {
    match (is_tray, is_dark) {
        (false, true) => (29, 30, 34, 255),     // #1d1e22 (--shell-bg dark)
        (false, false) => (243, 245, 249, 255), // #f3f5f9 (--shell-bg light)
        (true, true) => (32, 32, 38, 255),      // #202026 (--tray-bg dark)
        (true, false) => (238, 240, 245, 255),  // #eef0f5 (--tray-bg light)
    }
}

#[cfg(windows)]
fn is_windows_transparency_enabled() -> bool {
    is_transparency_enabled_from_reg(read_personalize_dword("EnableTransparency"))
}

#[cfg(windows)]
fn resolve_initial_is_dark(theme_mode: &str) -> bool {
    match theme_mode.trim().to_ascii_lowercase().as_str() {
        "dark" => true,
        "light" => false,
        _ => resolve_initial_is_dark_with_system(theme_mode, read_personalize_dword("AppsUseLightTheme")),
    }
}

#[cfg(windows)]
fn apply_windows_backdrop_for_theme(
    win: &tauri::WebviewWindow,
    is_tray: bool,
    is_dark: bool,
) -> &'static str {
    use tauri::window::{Color, Effect, EffectsBuilder};
    let (r, g, b, a) = solid_backdrop_rgba(is_tray, is_dark);
    let solid_bg = Color(r, g, b, a);

    if !is_windows_transparency_enabled() {
        let _ = win.set_effects(None);
        let _ = win.set_background_color(Some(solid_bg));
        return "none";
    }

    let (effect, label) = if is_tray {
        (Effect::Acrylic, "acrylic")
    } else {
        (Effect::Mica, "mica")
    };
    let effects = EffectsBuilder::new().effect(effect).build();
    if win.set_effects(Some(effects)).is_ok() {
        let _ = win.set_background_color(Some(Color(0, 0, 0, 0)));
        label
    } else {
        let _ = win.set_effects(None);
        let _ = win.set_background_color(Some(solid_bg));
        "none"
    }
}

pub(crate) fn apply_window_theme_and_backdrop(
    win: &tauri::WebviewWindow,
    is_tray: bool,
    is_dark: bool,
) -> &'static str {
    let target_theme = if is_dark {
        tauri::Theme::Dark
    } else {
        tauri::Theme::Light
    };
    let _ = win.set_theme(Some(target_theme));
    #[cfg(windows)]
    {
        use windows_sys::Win32::Graphics::Dwm::DwmSetWindowAttribute;
        const DWMWA_USE_IMMERSIVE_DARK_MODE: u32 = 20;
        let value: i32 = if is_dark { 1 } else { 0 };
        if let Ok(hwnd) = win.hwnd() {
            unsafe {
                DwmSetWindowAttribute(
                    hwnd.0 as _,
                    DWMWA_USE_IMMERSIVE_DARK_MODE,
                    &value as *const i32 as *const _,
                    std::mem::size_of::<i32>() as u32,
                );
            }
        }
        apply_windows_backdrop_for_theme(win, is_tray, is_dark)
    }
    #[cfg(not(windows))]
    {
        let _ = is_tray;
        "none"
    }
}

#[cfg(windows)]
pub(crate) fn apply_windows_rounded_corners(win: &tauri::WebviewWindow) {
    use windows_sys::Win32::Graphics::Dwm::DwmSetWindowAttribute;
    const DWMWA_WINDOW_CORNER_PREFERENCE: u32 = 33;
    const DWMWCP_ROUND: i32 = 2;
    if let Ok(hwnd) = win.hwnd() {
        unsafe {
            DwmSetWindowAttribute(
                hwnd.0 as _,
                DWMWA_WINDOW_CORNER_PREFERENCE,
                &DWMWCP_ROUND as *const i32 as *const _,
                std::mem::size_of::<i32>() as u32,
            );
        }
    }
}

#[cfg(windows)]
fn detect_windows_ui_locale() -> Option<String> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr::null_mut;
    use windows_sys::Win32::Foundation::ERROR_SUCCESS;
    use windows_sys::Win32::System::Registry::{
        RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER, KEY_QUERY_VALUE, REG_MULTI_SZ, REG_SZ,
    };

    fn read_first_wide_reg_string(
        subkey_path: &str,
        value_name: &str,
        expected_type: u32,
        max_bytes: u32,
    ) -> Option<String> {
        let subkey: Vec<u16> = OsStr::new(subkey_path).encode_wide().chain(Some(0)).collect();
        let mut hkey: HKEY = null_mut();
        let open_res =
            unsafe { RegOpenKeyExW(HKEY_CURRENT_USER, subkey.as_ptr(), 0, KEY_QUERY_VALUE, &mut hkey) };
        if open_res != ERROR_SUCCESS || hkey.is_null() {
            return None;
        }
        let guard = RegGuard(hkey);
        let wname: Vec<u16> = OsStr::new(value_name).encode_wide().chain(Some(0)).collect();
        let mut reg_type: u32 = 0;
        let mut len: u32 = 0;
        let probe = unsafe {
            RegQueryValueExW(
                guard.0,
                wname.as_ptr(),
                null_mut(),
                &mut reg_type,
                null_mut(),
                &mut len,
            )
        };
        if probe != ERROR_SUCCESS || reg_type != expected_type || len < 2 || len > max_bytes {
            return None;
        }
        let mut buf: Vec<u16> = vec![0; (len as usize).div_ceil(2)];
        let mut actual_len: u32 = (buf.len() * 2) as u32;
        let res = unsafe {
            RegQueryValueExW(
                guard.0,
                wname.as_ptr(),
                null_mut(),
                &mut reg_type,
                buf.as_mut_ptr() as *mut u8,
                &mut actual_len,
            )
        };
        if res != ERROR_SUCCESS || reg_type != expected_type || actual_len < 2 {
            return None;
        }
        let word_count = ((actual_len as usize) / 2).min(buf.len());
        let slice = &buf[..word_count];
        let nul_pos = slice.iter().position(|&c| c == 0).unwrap_or(slice.len());
        let text = String::from_utf16_lossy(&slice[..nul_pos]).trim().to_string();
        if text.is_empty() {
            None
        } else {
            Some(text)
        }
    }

    read_first_wide_reg_string(
        r"Control Panel\Desktop",
        "PreferredUILanguages",
        REG_MULTI_SZ,
        512,
    )
    .or_else(|| read_first_wide_reg_string(r"Control Panel\International", "LocaleName", REG_SZ, 256))
}

#[cfg(not(windows))]
fn detect_windows_ui_locale() -> Option<String> {
    None
}

fn resolve_initial_tray_is_english_with_locale(
    app_language: Option<&str>,
    system_locale: Option<&str>,
) -> bool {
    if let Some(lang) = app_language.map(str::trim).filter(|s| !s.is_empty()) {
        if lang.eq_ignore_ascii_case("en") || lang.to_ascii_lowercase().starts_with("en-") {
            return true;
        }
        if lang.to_ascii_lowercase().starts_with("zh") {
            return false;
        }
    }
    match system_locale.map(str::trim).filter(|s| !s.is_empty()) {
        Some(locale) => !locale.to_ascii_lowercase().starts_with("zh"),
        None => false,
    }
}

pub fn run() {
    let args: Vec<String> = std::env::args().collect();
    let start_minimized = args.iter().any(|a| a == "--minimized");
    let start_tray = args.iter().any(|a| a == "--tray");
    let is_post_update = args.iter().any(|a| a == "--post-update");
    let start_page: Option<String> = args
        .iter()
        .find_map(|a| a.strip_prefix("--page=").map(|s| s.to_string()));
    let explicit_state_dir = ipc_pipe::resolve_explicit_state_dir(&args);
    let is_isolated = explicit_state_dir.is_some();
    let effective_state_dir = explicit_state_dir.unwrap_or_else(ipc_pipe::resolve_state_dir);

    // For isolated `--state-dir` / `GRAVITYBOX_STATE_DIR` instances (e.g. multi-profile or verification),
    // isolate WebView2 user data folder so we never contend with an already-running primary instance.
    if is_isolated && std::env::var_os("WEBVIEW2_USER_DATA_FOLDER").is_none() {
        let wv_dir = effective_state_dir.join("webview");
        let _ = std::fs::create_dir_all(&wv_dir);
        std::env::set_var("WEBVIEW2_USER_DATA_FOLDER", &wv_dir);
    }

    let mut builder = tauri::Builder::default().plugin(tauri_plugin_dialog::init());
    if !is_isolated {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            if argv.iter().any(|a| a == "--tray") {
                show_tray_popover(app, true);
                return;
            }
            let page = argv.iter().find_map(|a| a.strip_prefix("--page="));
            hide_tray_window(app);
            show_main_window_and_focus(app, page);
        }));
    }

    let app = builder
        .setup(move |app| {
            let resource_dir = app
                .path()
                .resource_dir()
                .ok()
                .map(|p| ipc_pipe::strip_verbatim_prefix(&p));
            let backend = Arc::new(BackendManager::new_with_options(
                effective_state_dir.clone(),
                resource_dir,
                is_isolated,
            ));

            // Determine initial tray menu locale from persisted config or Windows UI language
            let initial_cfg = load_config(&backend.state_dir);
            let post_update_notice = if !is_isolated {
                updater::reconcile_post_update(
                    &backend.state_dir,
                    &updater::resolve_update_cache_dir(),
                    env!("CARGO_PKG_VERSION"),
                )
            } else {
                None
            };
            updater::store_post_update_notice(post_update_notice);
            let is_english = resolve_initial_tray_is_english_with_locale(
                initial_cfg.app_language.as_deref(),
                detect_windows_ui_locale().as_deref(),
            );
            i18n::set_english(is_english);

            // Start Node 22 backend daemon in background so window appears instantaneously
            let backend_boot = Arc::clone(&backend);
            let app_handle_boot = app.handle().clone();
            std::thread::spawn(move || {
                match backend_boot.ensure_started() {
                    Ok(()) => {
                        if !is_isolated {
                            let ipc_ok = backend_boot
                                .request(serde_json::json!({
                                    "command": "status",
                                    "includeAccounts": false,
                                    "includeTasks": false,
                                }))
                                .map(|v| v.get("ok").and_then(|b| b.as_bool()) == Some(true))
                                .unwrap_or(false);
                            if ipc_ok {
                                if let Some(committed) = updater::commit_post_update_after_backend_ready(
                                    &backend_boot.state_dir,
                                    &updater::resolve_update_cache_dir(),
                                    env!("CARGO_PKG_VERSION"),
                                ) {
                                    updater::store_post_update_notice(Some(committed.clone()));
                                    let _ = tauri::Emitter::emit(
                                        &app_handle_boot,
                                        "post-update-notice",
                                        &committed,
                                    );
                                }
                            } else {
                                updater::mark_post_update_backend_failed(
                                    &backend_boot.state_dir,
                                    env!("CARGO_PKG_VERSION"),
                                );
                            }
                        }
                    }
                    Err(_) => {
                        if !is_isolated {
                            updater::mark_post_update_backend_failed(
                                &backend_boot.state_dir,
                                env!("CARGO_PKG_VERSION"),
                            );
                        }
                    }
                }
                backend_boot.spawn_watchdog();
            });

            setup_tray(app.handle(), Arc::clone(&backend), is_english)?;

            app.manage(Arc::clone(&backend));

            #[cfg(windows)]
            let initial_dark = resolve_initial_is_dark(&initial_cfg.theme_mode);

            if let Some(main_win) = app.get_webview_window("main") {
                #[cfg(windows)]
                {
                    let _ = apply_window_theme_and_backdrop(&main_win, false, initial_dark);
                }
                let quiet_launch = !is_isolated && !is_post_update && initial_cfg.launch_antigravity_on_start;
                if is_post_update || (!start_minimized && !start_tray && !quiet_launch) {
                    let _ = main_win.show();
                    let _ = main_win.set_focus();
                    if let Some(ref page) = start_page {
                        let _ = tauri::Emitter::emit(app.handle(), "navigate-page", page.as_str());
                    }
                }
                if quiet_launch {
                    let res_dir = backend.resource_dir().map(|p| p.to_path_buf());
                    let state_dir = backend.state_dir.clone();
                    std::thread::spawn(move || {
                        if !antigravity::is_antigravity_running(res_dir.as_deref()) {
                            let _ = antigravity::launch_antigravity(Some(state_dir.as_path()));
                        }
                    });
                }
                let handle = app.handle().clone();
                main_win.on_window_event(move |event| {
                    if let WindowEvent::CloseRequested { api, .. } = event {
                        // Hide to system tray when clicking the window X button (matching macOS GravityBox)
                        api.prevent_close();
                        let _ = tauri::Emitter::emit_to(&handle, "main", "main-window-hidden", ());
                        commands::cleanup_all_export_streams();
                        commands::cleanup_png_batches_for_window("main");
                        if let Some(w) = handle.get_webview_window("main") {
                            let _ = w.hide();
                        }
                    }
                });
            }

            if let Some(tray_win) = app.get_webview_window("tray") {
                #[cfg(windows)]
                {
                    apply_windows_rounded_corners(&tray_win);
                    let _ = apply_window_theme_and_backdrop(&tray_win, true, initial_dark);
                }

                let handle = app.handle().clone();
                tray_win.on_window_event(move |event| match event {
                    WindowEvent::CloseRequested { api, .. } => {
                        api.prevent_close();
                        hide_tray_window(&handle);
                    }
                    WindowEvent::Focused(false)
                        if !is_within_tray_show_grace() && !is_tray_autohide_suppressed() =>
                    {
                        hide_tray_window(&handle);
                    }
                    _ => {}
                });

                if start_tray {
                    let handle_tray = app.handle().clone();
                    std::thread::spawn(move || {
                        std::thread::sleep(std::time::Duration::from_millis(600));
                        let h_inner = handle_tray.clone();
                        let _ = handle_tray.run_on_main_thread(move || {
                            show_tray_popover(&h_inner, true);
                        });
                    });
                }
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::backend_request,
            commands::restart_backend,
            commands::get_app_info,
            commands::launch_antigravity_cmd,
            commands::safe_relaunch_antigravity_cmd,
            commands::quit_antigravity_and_wait_cmd,
            commands::get_antigravity_running,
            commands::open_external_url,
            commands::open_folder,
            commands::reveal_in_explorer,
            commands::open_recycle_bin,
            commands::set_tray_autohide_suppressed,
            commands::get_autostart,
            commands::set_autostart,
            commands::load_ui_config,
            commands::save_ui_config,
            commands::broadcast_privacy_mask,
            commands::show_main_window,
            commands::hide_tray_window_cmd,
            commands::open_annual_report_window,
            commands::close_annual_report_window,
            commands::sync_tray_language,
            commands::set_window_dark_mode,
            commands::save_json_file,
            commands::save_csv_file,
            commands::save_binary_file,
            commands::png_batch::png_batch_open,
            commands::png_batch::png_batch_write,
            commands::png_batch::png_batch_commit,
            commands::png_batch::png_batch_abort,
            commands::export_stream_open,
            commands::export_stream_write,
            commands::export_stream_commit,
            commands::export_stream_abort,
            commands::consume_post_update_notice,
            commands::install_windows_update,
            commands::quit_app,
        ])
        .build(tauri::generate_context!())
        .expect("error while building GravityBox Windows desktop app");

    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            commands::cleanup_all_export_streams();
            commands::cleanup_all_png_batches();
            if let Some(backend) = app_handle.try_state::<Arc<BackendManager>>() {
                backend.graceful_stop();
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::{
        is_transparency_enabled_from_reg, resolve_initial_is_dark_with_system,
        resolve_initial_tray_is_english_with_locale, solid_backdrop_rgba,
    };

    #[test]
    fn explicit_language_overrides_system_locale() {
        assert!(resolve_initial_tray_is_english_with_locale(
            Some("en"),
            Some("zh-CN")
        ));
        assert!(!resolve_initial_tray_is_english_with_locale(
            Some("zh-Hans"),
            Some("en-US")
        ));
    }

    #[test]
    fn system_language_uses_windows_ui_locale() {
        assert!(resolve_initial_tray_is_english_with_locale(None, Some("en-US")));
        assert!(resolve_initial_tray_is_english_with_locale(
            Some("system"),
            Some("en-GB")
        ));
        assert!(resolve_initial_tray_is_english_with_locale(
            Some("system"),
            Some("ja-JP")
        ));
        assert!(!resolve_initial_tray_is_english_with_locale(
            Some("system"),
            Some("zh-CN")
        ));
        assert!(!resolve_initial_tray_is_english_with_locale(
            Some("system"),
            Some("zh-TW")
        ));
        assert!(!resolve_initial_tray_is_english_with_locale(None, None));
    }

    #[test]
    fn theme_mode_resolution_respects_explicit_and_system_values() {
        assert!(resolve_initial_is_dark_with_system("dark", Some(1)));
        assert!(resolve_initial_is_dark_with_system(" DARK ", Some(1)));
        assert!(!resolve_initial_is_dark_with_system("light", Some(0)));
        assert!(resolve_initial_is_dark_with_system("system", Some(0)));
        assert!(!resolve_initial_is_dark_with_system("system", Some(1)));
        assert!(!resolve_initial_is_dark_with_system("system", None));
    }

    #[test]
    fn transparency_reg_value_only_disables_on_explicit_zero() {
        assert!(!is_transparency_enabled_from_reg(Some(0)));
        assert!(is_transparency_enabled_from_reg(Some(1)));
        assert!(is_transparency_enabled_from_reg(None));
    }

    #[test]
    fn solid_backdrop_matches_shell_and_tray_theme_tokens() {
        assert_eq!(solid_backdrop_rgba(false, false), (243, 245, 249, 255));
        assert_eq!(solid_backdrop_rgba(false, true), (29, 30, 34, 255));
        assert_eq!(solid_backdrop_rgba(true, false), (238, 240, 245, 255));
        assert_eq!(solid_backdrop_rgba(true, true), (32, 32, 38, 255));
    }

    #[cfg(windows)]
    #[test]
    fn explicit_theme_mode_overrides_system_apps_theme() {
        assert!(super::resolve_initial_is_dark("dark"));
        assert!(!super::resolve_initial_is_dark("light"));
    }
}
