use crate::antigravity::resolve_win_helper_exe;
use crate::config::load_config;
use crate::ipc_pipe::{
    read_ipc_session, resolve_log_dir, send_session_ndjson_request, strip_verbatim_prefix,
    PipeError,
};
use serde_json::{json, Value};
use std::fs::{self, OpenOptions};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[cfg(windows)]
const MUI_LANGUAGE_NAME: u32 = 0x08;

#[cfg(windows)]
#[link(name = "kernel32")]
extern "system" {
    fn GetUserPreferredUILanguages(
        dw_flags: u32,
        pul_num_languages: *mut u32,
        pwsz_languages_buffer: *mut u16,
        pcch_languages_buffer: *mut u32,
    ) -> i32;
}

fn push_unique_locale(out: &mut Vec<String>, raw: &str) {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return;
    }
    let clean = trimmed.split('.').next().unwrap_or(trimmed).trim();
    if clean.is_empty() || clean.eq_ignore_ascii_case("c") || clean.eq_ignore_ascii_case("posix") {
        return;
    }
    if !out.iter().any(|existing| existing.eq_ignore_ascii_case(clean)) {
        out.push(clean.to_string());
    }
}

pub(crate) fn detect_system_preferred_locales() -> Vec<String> {
    let mut locales = Vec::new();
    if let Ok(env_override) = std::env::var("GRAVITYBOX_SYSTEM_LOCALES") {
        for part in env_override.split(',') {
            push_unique_locale(&mut locales, part);
        }
    }

    #[cfg(windows)]
    {
        let mut num_langs: u32 = 0;
        let mut buf_len: u32 = 0;
        let ok_size = unsafe {
            GetUserPreferredUILanguages(
                MUI_LANGUAGE_NAME,
                &mut num_langs,
                std::ptr::null_mut(),
                &mut buf_len,
            )
        };
        if ok_size != 0 && buf_len > 1 && buf_len <= 4096 {
            let mut buf: Vec<u16> = vec![0; buf_len as usize];
            let ok_read = unsafe {
                GetUserPreferredUILanguages(
                    MUI_LANGUAGE_NAME,
                    &mut num_langs,
                    buf.as_mut_ptr(),
                    &mut buf_len,
                )
            };
            if ok_read != 0 {
                let mut start = 0usize;
                for (i, &unit) in buf.iter().enumerate() {
                    if unit == 0 {
                        if i > start {
                            let lang = String::from_utf16_lossy(&buf[start..i]);
                            push_unique_locale(&mut locales, &lang);
                        } else if i == start {
                            break;
                        }
                        start = i + 1;
                    }
                }
            }
        }
    }

    for key in ["LC_ALL", "LC_MESSAGES", "LANG"] {
        if let Ok(val) = std::env::var(key) {
            push_unique_locale(&mut locales, &val);
        }
    }
    locales
}

const RESTART_BUDGET_WINDOW: Duration = Duration::from_secs(60);
const MAX_RESTARTS_PER_WINDOW: u32 = 5;

struct RestartBudget {
    window_start: Instant,
    count: u32,
}

impl RestartBudget {
    fn new() -> Self {
        Self {
            window_start: Instant::now(),
            count: 0,
        }
    }
}

/// Windows Job Object configured with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`.
/// ONLY assigned to the embedded GravityBox Node backend child process so abnormal host exits
/// cannot leave an orphaned `node.exe` locking the install directory. NEVER attached to
/// `Antigravity.exe`.
#[cfg(windows)]
struct BackendJobGuard(windows_sys::Win32::Foundation::HANDLE);

#[cfg(windows)]
unsafe impl Send for BackendJobGuard {}
#[cfg(windows)]
unsafe impl Sync for BackendJobGuard {}

#[cfg(windows)]
impl BackendJobGuard {
    fn new_kill_on_close() -> Option<Self> {
        use std::mem::size_of;
        use std::ptr::null;
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::JobObjects::{
            CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };

        let job = unsafe { CreateJobObjectW(null(), null()) };
        if job.is_null() {
            return None;
        }
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let ok = unsafe {
            SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const _,
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        };
        if ok == 0 {
            unsafe {
                CloseHandle(job);
            }
            return None;
        }
        Some(Self(job))
    }

    fn assign_child(&self, child: &Child) {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::System::JobObjects::AssignProcessToJobObject;
        unsafe {
            let _ = AssignProcessToJobObject(self.0, child.as_raw_handle() as _);
        }
    }
}

#[cfg(windows)]
impl Drop for BackendJobGuard {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                windows_sys::Win32::Foundation::CloseHandle(self.0);
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RuntimeTarget {
    pub(crate) node_exe: PathBuf,
    pub(crate) main_js: PathBuf,
    pub(crate) working_dir: PathBuf,
}

pub struct BackendManager {
    pub state_dir: PathBuf,
    resource_dir: Option<PathBuf>,
    isolated_logs: bool,
    start_lock: Mutex<()>,
    child: Arc<Mutex<Option<Child>>>,
    is_booting: Arc<AtomicBool>,
    shutting_down: Arc<AtomicBool>,
    owns_process: Arc<AtomicBool>,
    restart_budget: Mutex<RestartBudget>,
    #[cfg(windows)]
    job: Option<BackendJobGuard>,
    #[cfg(test)]
    disable_runtime_target: bool,
}

impl BackendManager {
    pub fn new_with_options(
        state_dir: PathBuf,
        resource_dir: Option<PathBuf>,
        isolated_logs: bool,
    ) -> Self {
        let state_dir = strip_verbatim_prefix(&state_dir);
        let resource_dir = resource_dir.map(|p| strip_verbatim_prefix(&p));
        Self {
            state_dir,
            resource_dir,
            isolated_logs,
            start_lock: Mutex::new(()),
            child: Arc::new(Mutex::new(None)),
            is_booting: Arc::new(AtomicBool::new(false)),
            shutting_down: Arc::new(AtomicBool::new(false)),
            owns_process: Arc::new(AtomicBool::new(false)),
            restart_budget: Mutex::new(RestartBudget::new()),
            #[cfg(windows)]
            job: BackendJobGuard::new_kill_on_close(),
            #[cfg(test)]
            disable_runtime_target: false,
        }
    }

    pub fn resource_dir(&self) -> Option<&Path> {
        self.resource_dir.as_deref()
    }

    pub fn is_isolated(&self) -> bool {
        self.isolated_logs
    }

    /// Return the active randomized pipe name from `ipc-session.json` (never exposes `authToken`).
    pub fn current_pipe_name(&self) -> String {
        read_ipc_session(&self.state_dir)
            .ok()
            .flatten()
            .map(|s| s.pipe_name.clone())
            .unwrap_or_default()
    }

    pub(crate) fn resolve_runtime_target(&self) -> Option<RuntimeTarget> {
        #[cfg(test)]
        if self.disable_runtime_target {
            return None;
        }
        // 1. Check production bundled runtime (Tauri resource_dir or executable directory).
        // Always strip Win32 `\\?\` verbatim prefixes so Node.js v22 never receives `\\?\D:\...`
        // (which triggers `EISDIR: illegal operation on a directory, lstat 'D:'`).
        let mut bundle_roots: Vec<PathBuf> = Vec::new();
        if let Some(res) = &self.resource_dir {
            let clean_res = strip_verbatim_prefix(res);
            bundle_roots.push(clean_res.clone());
            bundle_roots.push(clean_res.join("resources"));
        }
        if let Ok(exe) = std::env::current_exe() {
            let clean_exe = strip_verbatim_prefix(&exe);
            if let Some(dir) = clean_exe.parent() {
                bundle_roots.push(dir.to_path_buf());
                bundle_roots.push(dir.join("resources"));
            }
        }
        for root in &bundle_roots {
            let bundled_node = strip_verbatim_prefix(&root.join("runtime").join("node.exe"));
            let bundled_main = strip_verbatim_prefix(&root.join("core").join("dist").join("main.js"));
            if bundled_node.is_file() && bundled_main.is_file() {
                return Some(RuntimeTarget {
                    node_exe: bundled_node,
                    main_js: bundled_main,
                    working_dir: strip_verbatim_prefix(&root.join("core")),
                });
            }
            let alt_main = strip_verbatim_prefix(&root.join("dist").join("main.js"));
            if bundled_node.is_file() && alt_main.is_file() {
                return Some(RuntimeTarget {
                    node_exe: bundled_node,
                    main_js: alt_main,
                    working_dir: strip_verbatim_prefix(root),
                });
            }
        }

        // 2. Development mode: locate repo root containing `dist/main.js` and `package.json`
        let mut search_starts: Vec<PathBuf> = Vec::new();
        if let Ok(exe) = std::env::current_exe() {
            let clean_exe = strip_verbatim_prefix(&exe);
            if let Some(dir) = clean_exe.parent() {
                search_starts.push(dir.to_path_buf());
            }
        }
        #[cfg(debug_assertions)]
        if let Ok(cwd) = std::env::current_dir() {
            search_starts.push(strip_verbatim_prefix(&cwd));
        }
        for start in search_starts {
            for anc in start.ancestors().take(8) {
                let candidate_main = strip_verbatim_prefix(&anc.join("dist").join("main.js"));
                let candidate_pkg = anc.join("package.json");
                let candidate_tauri_conf = anc
                    .join("windows")
                    .join("app")
                    .join("src-tauri")
                    .join("tauri.conf.json");
                if candidate_main.is_file()
                    && candidate_pkg.is_file()
                    && candidate_tauri_conf.is_file()
                {
                    let node_exe = std::env::var("GRAVITYBOX_NODE_PATH")
                        .ok()
                        .filter(|s| !s.trim().is_empty())
                        .map(|s| strip_verbatim_prefix(Path::new(s.trim())))
                        .unwrap_or_else(|| PathBuf::from("node"));
                    return Some(RuntimeTarget {
                        node_exe,
                        main_js: candidate_main,
                        working_dir: strip_verbatim_prefix(anc),
                    });
                }
            }
        }

        None
    }

    fn open_rotated_log_file(&self) -> Option<std::fs::File> {
        let log_dir = if self.isolated_logs {
            self.state_dir.join("logs")
        } else {
            resolve_log_dir()
        };
        fs::create_dir_all(&log_dir).ok()?;
        let log_path = log_dir.join("backend.log");
        if let Ok(meta) = fs::metadata(&log_path) {
            if meta.len() > 1_048_576 {
                let archive_dir = log_dir.join("archive");
                let _ = fs::create_dir_all(&archive_dir);
                let ts = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_secs())
                    .unwrap_or(0);
                let archive_path = archive_dir.join(format!("backend-{}.log", ts));
                let _ = fs::rename(&log_path, &archive_path);
            }
        }
        OpenOptions::new()
            .create(true)
            .append(true)
            .open(&log_path)
            .ok()
    }

    pub fn ping(&self) -> bool {
        send_session_ndjson_request(
            &self.state_dir,
            &json!({ "command": "ping" }),
            Duration::from_millis(450),
        )
        .is_ok()
    }

    fn consume_restart_budget(&self) -> Result<u32, String> {
        let mut budget = self
            .restart_budget
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if budget.window_start.elapsed() > RESTART_BUDGET_WINDOW {
            budget.window_start = Instant::now();
            budget.count = 0;
        }
        if budget.count >= MAX_RESTARTS_PER_WINDOW {
            return Err(
                "后端在 60 秒内重启次数已达上限，已暂停自动重启。请排查日志后点击「重新连接」。"
                    .to_string(),
            );
        }
        budget.count += 1;
        Ok(budget.count)
    }

    fn reset_restart_budget(&self) {
        let mut budget = self
            .restart_budget
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        budget.window_start = Instant::now();
        budget.count = 0;
    }

    fn peek_restart_count_in_window(&self) -> u32 {
        let mut budget = self
            .restart_budget
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if budget.window_start.elapsed() > RESTART_BUDGET_WINDOW {
            budget.window_start = Instant::now();
            budget.count = 0;
        }
        budget.count
    }

    /// Internal locked start routine (PE-07): caller MUST hold `self.start_lock` and pass
    /// `&MutexGuard<'_, ()>`. Never re-acquires `self.start_lock`.
    fn ensure_started_locked(
        &self,
        _guard: &MutexGuard<'_, ()>,
        allow_budget_bypass: bool,
    ) -> Result<(), String> {
        if self.shutting_down.load(Ordering::SeqCst) {
            return Err("应用正在退出，跳过后端启动".to_string());
        }
        if self.ping() {
            return Ok(());
        }
        if self.shutting_down.load(Ordering::SeqCst) {
            return Err("应用正在退出，跳过后端启动".to_string());
        }

        // Check if our owned child is already running
        {
            let mut guard = self.child.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(ref mut c) = *guard {
                if let Ok(None) = c.try_wait() {
                    return Ok(());
                }
                *guard = None;
            }
        }

        if !allow_budget_bypass {
            self.consume_restart_budget()?;
        }

        let target = self.resolve_runtime_target().ok_or_else(|| {
            "未找到 GravityBox Node 后端 (dist/main.js)。请先运行根目录 `npm run build` 或重新安装完整包。".to_string()
        })?;

        fs::create_dir_all(&self.state_dir)
            .map_err(|e| format!("无法创建 GravityBox 数据目录: {}", e))?;

        let cfg = load_config(&self.state_dir);

        let clean_state_dir = strip_verbatim_prefix(&self.state_dir);
        let mut cmd = Command::new(&target.node_exe);
        cmd.current_dir(&target.working_dir)
            .arg("--max-old-space-size=256")
            .arg(&target.main_js)
            .arg("--state-dir")
            .arg(&clean_state_dir);

        let locale_arg = cfg
            .app_language
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("system");
        cmd.arg("--locale").arg(locale_arg);

        let system_locales = detect_system_preferred_locales();
        if !system_locales.is_empty() {
            cmd.arg("--system-locales").arg(system_locales.join(","));
        }

        if let Some(helper) = resolve_win_helper_exe(self.resource_dir.as_deref()) {
            cmd.env("GRAVITYBOX_WIN_HELPER_PATH", strip_verbatim_prefix(&helper));
        }

        cmd.stdin(Stdio::null()).stdout(Stdio::null());
        if let Some(log_file) = self.open_rotated_log_file() {
            cmd.stderr(Stdio::from(log_file));
        } else {
            cmd.stderr(Stdio::null());
        }

        #[cfg(windows)]
        cmd.creation_flags(CREATE_NO_WINDOW);

        if self.shutting_down.load(Ordering::SeqCst) {
            return Err("应用正在退出，跳过后端启动".to_string());
        }

        self.is_booting.store(true, Ordering::SeqCst);
        let child_proc = cmd.spawn().map_err(|e| {
            self.is_booting.store(false, Ordering::SeqCst);
            format!("无法启动 GravityBox Node 后端 ({}): {}", target.node_exe.display(), e)
        })?;

        #[cfg(windows)]
        if let Some(ref job) = self.job {
            job.assign_child(&child_proc);
        }

        {
            let mut guard = self.child.lock().unwrap_or_else(|e| e.into_inner());
            *guard = Some(child_proc);
        }
        self.owns_process.store(true, Ordering::SeqCst);

        // Wait briefly for the Named Pipe to become reachable (non-fatal if still warming up)
        let wait_deadline = Instant::now() + Duration::from_secs(4);
        while Instant::now() < wait_deadline {
            if self.shutting_down.load(Ordering::SeqCst) || self.ping() {
                break;
            }
            std::thread::sleep(Duration::from_millis(80));
        }
        self.is_booting.store(false, Ordering::SeqCst);

        Ok(())
    }

    /// Ensure the Node 22 GravityBox backend daemon is running.
    /// If an external backend is already listening on the Named Pipe (e.g., `npm run dev:backend`),
    /// attaches to it without spawning a duplicate.
    pub fn ensure_started(&self) -> Result<(), String> {
        let guard = self.start_lock.lock().unwrap_or_else(|e| e.into_inner());
        self.ensure_started_locked(&guard, false)
    }

    /// Background supervisor that detects unexpected backend crashes and restarts automatically
    /// using the shared 60s / 5-attempt circuit breaker.
    pub fn spawn_watchdog(self: &Arc<Self>) {
        let mgr = Arc::clone(self);
        std::thread::spawn(move || {
            loop {
                std::thread::sleep(Duration::from_millis(1500));
                if mgr.shutting_down.load(Ordering::SeqCst) {
                    break;
                }
                if !mgr.owns_process.load(Ordering::SeqCst) {
                    continue;
                }

                let exited = {
                    let mut guard = mgr.child.lock().unwrap_or_else(|e| e.into_inner());
                    if let Some(ref mut c) = *guard {
                        match c.try_wait() {
                            Ok(Some(_status)) => {
                                *guard = None;
                                true
                            }
                            Ok(None) => false,
                            Err(_) => false,
                        }
                    } else {
                        false
                    }
                };

                if exited && !mgr.shutting_down.load(Ordering::SeqCst) {
                    let count = mgr.peek_restart_count_in_window();
                    if count >= MAX_RESTARTS_PER_WINDOW {
                        // Prevent hot restart loop; user can manually reconnect via restart()
                        std::thread::sleep(Duration::from_secs(10));
                        continue;
                    }
                    let backoff_ms = 600u64 * (1u64 << count.min(4));
                    std::thread::sleep(Duration::from_millis(backoff_ms));
                    if !mgr.shutting_down.load(Ordering::SeqCst) {
                        let _ = mgr.ensure_started();
                    }
                }
            }
        });
    }

    pub(crate) fn command_timeout(command: &str) -> Duration {
        match command {
            "stop" => Duration::from_secs(30),
            "account_switch" | "account_switch_rollback" | "auto_switch_execute" => {
                Duration::from_secs(65)
            }
            "status" | "ping" | "task_list" => Duration::from_secs(8),
            _ => Duration::from_secs(45),
        }
    }

    /// Send an NDJSON command over the Windows Named Pipe with retry/backoff matching `native/Backend.swift`.
    pub fn request(&self, payload: Value) -> Result<Value, String> {
        let command = payload
            .get("command")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let timeout = Self::command_timeout(command);

        let booting = self.is_booting.load(Ordering::SeqCst) || self.owns_process.load(Ordering::SeqCst);
        let max_attempts: usize = if booting { 10 } else { 3 };
        let delays_ms: [u64; 9] = [25, 40, 60, 90, 130, 180, 240, 320, 420];
        let mut last_err: Option<PipeError> = None;

        for attempt in 0..max_attempts {
            match send_session_ndjson_request(&self.state_dir, &payload, timeout) {
                Ok(val) => return Ok(val),
                Err(err) => {
                    let retryable = err.retryable;
                    last_err = Some(err);
                    if !retryable || attempt + 1 >= max_attempts {
                        break;
                    }
                    // On first connection failure, try ensuring backend is started under shared
                    // 60s/5-attempt circuit breaker if not shutting down.
                    if attempt == 1 && !self.shutting_down.load(Ordering::SeqCst) && command != "stop" {
                        let _ = self.ensure_started();
                    }
                    let delay = delays_ms[attempt.min(delays_ms.len() - 1)];
                    std::thread::sleep(Duration::from_millis(delay));
                }
            }
        }

        Err(last_err
            .map(|e| e.message)
            .unwrap_or_else(|| "后台尚未连接。请稍候，或点击重新连接。".to_string()))
    }

    /// Internal locked child shutdown routine (PE-07): caller MUST hold `self.start_lock`.
    /// Never re-acquires `self.start_lock`.
    fn stop_owned_child_locked(&self, _guard: &MutexGuard<'_, ()>) {
        let owns = self.owns_process.swap(false, Ordering::SeqCst);
        if owns {
            let _ = send_session_ndjson_request(
                &self.state_dir,
                &json!({ "command": "stop" }),
                Duration::from_millis(1500),
            );
            let deadline = Instant::now() + Duration::from_millis(1800);
            loop {
                let still_running = {
                    let mut guard = self.child.lock().unwrap_or_else(|e| e.into_inner());
                    if let Some(ref mut c) = *guard {
                        match c.try_wait() {
                            Ok(Some(_)) => {
                                *guard = None;
                                false
                            }
                            Ok(None) => true,
                            Err(_) => {
                                *guard = None;
                                false
                            }
                        }
                    } else {
                        false
                    }
                };
                if !still_running || Instant::now() >= deadline {
                    break;
                }
                std::thread::sleep(Duration::from_millis(40));
            }
            let mut guard = self.child.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(mut c) = guard.take() {
                let _ = c.kill();
                let _ = c.wait();
            }
        }
    }

    pub fn restart(&self) -> Result<(), String> {
        let guard = self.start_lock.lock().unwrap_or_else(|e| e.into_inner());
        if self.shutting_down.load(Ordering::SeqCst) {
            return Err("应用正在退出，无法重启后端".to_string());
        }
        let was_owned = self.owns_process.load(Ordering::SeqCst);
        self.reset_restart_budget();
        self.stop_owned_child_locked(&guard);
        if !was_owned {
            let _ = send_session_ndjson_request(
                &self.state_dir,
                &json!({ "command": "stop" }),
                Duration::from_millis(1500),
            );
            let deadline = Instant::now() + Duration::from_millis(1800);
            while self.ping() && Instant::now() < deadline {
                if self.shutting_down.load(Ordering::SeqCst) {
                    return Err("应用正在退出，无法重启后端".to_string());
                }
                std::thread::sleep(Duration::from_millis(50));
            }
        }
        self.ensure_started_locked(&guard, true)
    }

    pub fn graceful_stop(&self) {
        self.shutting_down.store(true, Ordering::SeqCst);
        let guard = self.start_lock.lock().unwrap_or_else(|e| e.into_inner());
        self.stop_owned_child_locked(&guard);
    }

    /// 仅当静默安装器启动失败、应用需取消退出继续运行时恢复后端进程。
    pub fn resume_after_aborted_shutdown(&self) {
        self.shutting_down.store(false, Ordering::SeqCst);
        let _ = self.ensure_started();
    }
}

impl Drop for BackendManager {
    fn drop(&mut self) {
        self.graceful_stop();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolve_runtime_target_and_win_helper_strip_verbatim_prefix() {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let base = strip_verbatim_prefix(&std::env::temp_dir())
            .join(format!("gb-verbatim-test-{}-{}", std::process::id(), stamp));
        let resources = base.join("resources");
        let runtime_dir = resources.join("runtime");
        let core_dist = resources.join("core").join("dist");
        fs::create_dir_all(&runtime_dir).unwrap();
        fs::create_dir_all(&core_dist).unwrap();
        fs::write(runtime_dir.join("node.exe"), b"stub").unwrap();
        fs::write(core_dist.join("main.js"), b"// stub").unwrap();
        fs::write(resources.join("gravitybox-win-helper.exe"), b"stub").unwrap();

        // Simulate Tauri 2 on Windows returning a `\\?\` verbatim path from `app.path().resource_dir()`
        let verbatim_resource_dir = PathBuf::from(format!(r"\\?\{}", base.display()));
        let verbatim_state_dir = PathBuf::from(format!(r"\\?\{}", base.join("state").display()));

        let mgr = BackendManager::new_with_options(
            verbatim_state_dir,
            Some(verbatim_resource_dir.clone()),
            true,
        );
        assert!(
            !mgr.state_dir.to_string_lossy().starts_with(r"\\?\"),
            "state_dir must not contain verbatim prefix: {:?}",
            mgr.state_dir
        );
        let target = mgr
            .resolve_runtime_target()
            .expect("should resolve portable runtime target");
        assert!(
            !target.node_exe.to_string_lossy().starts_with(r"\\?\"),
            "node_exe must not contain verbatim prefix: {:?}",
            target.node_exe
        );
        assert!(
            !target.main_js.to_string_lossy().starts_with(r"\\?\"),
            "main_js must not contain verbatim prefix: {:?}",
            target.main_js
        );
        assert!(
            !target.working_dir.to_string_lossy().starts_with(r"\\?\"),
            "working_dir must not contain verbatim prefix: {:?}",
            target.working_dir
        );
        assert_eq!(target.node_exe, runtime_dir.join("node.exe"));
        assert_eq!(target.main_js, core_dist.join("main.js"));
        assert_eq!(target.working_dir, resources.join("core"));

        // Verify resolve_win_helper_exe also strips `\\?\` when passed a verbatim resource_dir
        let helper = resolve_win_helper_exe(Some(&verbatim_resource_dir))
            .expect("should resolve portable win-helper");
        assert!(
            !helper.to_string_lossy().starts_with(r"\\?\"),
            "win-helper path must not contain verbatim prefix: {:?}",
            helper
        );
        assert_eq!(helper, resources.join("gravitybox-win-helper.exe"));

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn command_timeout_aligns_switch_rollback_and_auto_switch_to_65s() {
        assert_eq!(BackendManager::command_timeout("account_switch"), Duration::from_secs(65));
        assert_eq!(
            BackendManager::command_timeout("account_switch_rollback"),
            Duration::from_secs(65)
        );
        assert_eq!(
            BackendManager::command_timeout("auto_switch_execute"),
            Duration::from_secs(65)
        );
        assert_eq!(BackendManager::command_timeout("stop"), Duration::from_secs(30));
        assert_eq!(BackendManager::command_timeout("status"), Duration::from_secs(8));
        assert_eq!(BackendManager::command_timeout("usage_summary"), Duration::from_secs(45));
    }

    #[test]
    fn restart_budget_trips_after_five_attempts_and_resets_cleanly() {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = strip_verbatim_prefix(&std::env::temp_dir())
            .join(format!("gb-budget-test-{}-{}", std::process::id(), stamp));
        let mut mgr = BackendManager::new_with_options(dir.clone(), None, true);
        mgr.disable_runtime_target = true;
        for expected in 1..=MAX_RESTARTS_PER_WINDOW {
            assert_eq!(mgr.consume_restart_budget().unwrap(), expected);
        }
        assert!(mgr.consume_restart_budget().is_err());
        mgr.reset_restart_budget();
        assert_eq!(mgr.consume_restart_budget().unwrap(), 1);
        drop(mgr);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn restart_and_graceful_stop_never_deadlock_pe07() {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = strip_verbatim_prefix(&std::env::temp_dir())
            .join(format!("gb-pe07-test-{}-{}", std::process::id(), stamp));
        let mut raw_mgr = BackendManager::new_with_options(dir.clone(), None, true);
        // Isolate from repo-level `dist/main.js` in CI so this test never spawns a real `node` process
        raw_mgr.disable_runtime_target = true;
        assert!(raw_mgr.resolve_runtime_target().is_none());
        let mgr = Arc::new(raw_mgr);

        // Direct restart() when no runtime target exists must return promptly without self-deadlock
        assert!(mgr.restart().is_err());

        // Concurrent restart() + graceful_stop() must both terminate without deadlock
        let m1 = Arc::clone(&mgr);
        let m2 = Arc::clone(&mgr);
        let t1 = std::thread::spawn(move || {
            let _ = m1.restart();
        });
        let t2 = std::thread::spawn(move || {
            m2.graceful_stop();
        });
        t1.join().expect("restart thread must not panic or deadlock");
        t2.join().expect("graceful_stop thread must not panic or deadlock");
        // After graceful_stop(), restart() must fail closed rather than reviving shutting_down
        assert!(mgr.restart().is_err());

        drop(mgr);
        let _ = fs::remove_dir_all(&dir);
    }
}
