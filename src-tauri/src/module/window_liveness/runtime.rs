//! Watches the live window and applies the liveness decision.
//! Sleep and wake come from the Windows suspend notification, because Tauri's
//! `RunEvent::Resumed` on Windows is the event-loop poll cause, not power resume.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use clash_verge_logging::{Type, logging};
use parking_lot::Mutex;

use super::{LivenessAction, LivenessGate, WindowLiveness};
use crate::{
    core::handle,
    module::lightweight,
    process::AsyncHandler,
    utils::{server, window_manager::WindowManager},
};

const HARD_RESTART_COOLDOWN: Duration = Duration::from_secs(10 * 60);
const WATCH_INTERVAL: Duration = Duration::from_secs(2);
const HIDDEN_UI_PROBE_INTERVAL_MS: u64 = 15 * 1000;
#[cfg(windows)]
const UI_PROBE_TIMEOUT_MS: u32 = 2_000;

/// A tick gap this large means the watcher itself did not run for a while.
const TICK_GAP_MS: u64 = 60 * 1000;
const SUPPRESS_LOG_INTERVAL_MS: u64 = 60 * 1000;

fn monotonic_ms() -> u64 {
    static BASE: std::sync::OnceLock<Instant> = std::sync::OnceLock::new();
    BASE.get_or_init(Instant::now).elapsed().as_millis() as u64
}

fn wall_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

static STATE: Mutex<WindowLiveness> = Mutex::new(WindowLiveness::new());
static STARTED: AtomicBool = AtomicBool::new(false);
static RESUME_PENDING: AtomicBool = AtomicBool::new(false);
/// The session was locked, or the watcher missed a stretch of time.
static AWAY_PENDING: AtomicBool = AtomicBool::new(false);
static LAST_TICK_MS: AtomicU64 = AtomicU64::new(0);
static LAST_WALL_MS: AtomicU64 = AtomicU64::new(0);
static LAST_SUPPRESS_LOG_MS: AtomicU64 = AtomicU64::new(u64::MAX);
static LAST_HIDDEN_STUCK_LOG_MS: AtomicU64 = AtomicU64::new(u64::MAX);
static LAST_UI_PROBE_MS: AtomicU64 = AtomicU64::new(u64::MAX);
static RELAUNCH_IN_PROGRESS: AtomicBool = AtomicBool::new(false);
static WAKE_SEQ: Mutex<u64> = Mutex::new(0);
static WAKE_CV: parking_lot::Condvar = parking_lot::Condvar::new();
#[cfg(windows)]
static MAIN_WINDOW_HWND: std::sync::atomic::AtomicIsize = std::sync::atomic::AtomicIsize::new(0);

fn notify_watcher() {
    let mut seq = WAKE_SEQ.lock();
    *seq = seq.wrapping_add(1);
    WAKE_CV.notify_all();
}

fn watcher_is_idle() -> bool {
    handle::Handle::global().is_exiting()
        || (!RESUME_PENDING.load(Ordering::Acquire)
            && (lightweight::is_in_lightweight_mode() || !window_exists()))
}

fn should_log_throttled(last: &AtomicU64, now_ms: u64) -> bool {
    let prev = last.load(Ordering::Acquire);
    if prev != u64::MAX && now_ms.saturating_sub(prev) < SUPPRESS_LOG_INTERVAL_MS {
        return false;
    }
    last.store(now_ms, Ordering::Release);
    true
}

pub fn start() {
    if STARTED.swap(true, Ordering::AcqRel) {
        return;
    }
    register_resume_notifications();
    std::thread::Builder::new()
        .name("window-liveness".into())
        .spawn(|| {
            let mut seen_seq = *WAKE_SEQ.lock();
            loop {
                if watcher_is_idle() {
                    let mut seq = WAKE_SEQ.lock();
                    while *seq == seen_seq && watcher_is_idle() {
                        WAKE_CV.wait(&mut seq);
                    }
                    seen_seq = *seq;
                    drop(seq);
                    // Avoid treating long lightweight/idle sleep as a system suspend gap.
                    LAST_TICK_MS.store(monotonic_ms(), Ordering::Release);
                    LAST_WALL_MS.store(wall_ms(), Ordering::Release);
                    if handle::Handle::global().is_exiting() {
                        continue;
                    }
                    if RESUME_PENDING.load(Ordering::Acquire) {
                        tick();
                    }
                    continue;
                }
                {
                    let mut seq = WAKE_SEQ.lock();
                    if *seq == seen_seq {
                        WAKE_CV.wait_for(&mut seq, WATCH_INTERVAL);
                    }
                    seen_seq = *seq;
                }
                tick();
            }
        })
        .ok();
}

pub fn note_heartbeat() {
    STATE.lock().note_heartbeat(monotonic_ms());
}

fn note_system_resume(now_ms: u64) {
    if handle::Handle::global().is_exiting() {
        return;
    }
    if !session_interactive() {
        // The machine woke up behind the lock screen. Wait until unlock
        // before probing a window nobody can see.
        AWAY_PENDING.store(true, Ordering::Release);
        return;
    }
    let on_screen = window_on_screen();
    logging!(
        info,
        Type::Window,
        "Desktop resumed; checking whether the main window still answers (on_screen={on_screen})"
    );
    // Arm the heartbeat probe only. A healthy page keeps running.
    STATE.lock().note_resume(now_ms, on_screen);
}

pub fn note_window_shown() {
    LAST_UI_PROBE_MS.store(u64::MAX, Ordering::Release);
    STATE.lock().note_show(monotonic_ms());
    notify_watcher();
}

#[cfg(windows)]
pub fn note_window_created(window: &tauri::WebviewWindow) {
    if let Ok(hwnd) = window.hwnd() {
        MAIN_WINDOW_HWND.store(hwnd.0 as isize, Ordering::Release);
    }
    LAST_UI_PROBE_MS.store(u64::MAX, Ordering::Release);
    notify_watcher();
}

#[cfg(not(windows))]
pub fn note_window_created(_window: &tauri::WebviewWindow) {
    LAST_UI_PROBE_MS.store(u64::MAX, Ordering::Release);
    notify_watcher();
}

pub fn note_window_destroyed() {
    #[cfg(windows)]
    MAIN_WINDOW_HWND.store(0, Ordering::Release);
    LAST_UI_PROBE_MS.store(u64::MAX, Ordering::Release);
    STATE.lock().note_window_destroyed();
    notify_watcher();
}

pub fn should_yield_to_next_instance() -> bool {
    if lightweight::is_in_lightweight_mode() {
        return false;
    }
    let on_screen = window_on_screen();
    STATE.lock().should_yield_to_next_instance(monotonic_ms(), on_screen)
}

fn tick() {
    if handle::Handle::global().is_exiting() {
        return;
    }
    let now_ms = monotonic_ms();

    // A long gap between two ticks means this thread (and the machine) was
    // suspended, even if no power notification reached us. On macOS, `Instant`
    // (`CLOCK_UPTIME_RAW`) pauses while asleep, so compare wall-clock elapsed too.
    let last_tick_ms = LAST_TICK_MS.swap(now_ms, Ordering::AcqRel);
    let now_wall_ms = wall_ms();
    let last_wall_ms = LAST_WALL_MS.swap(now_wall_ms, Ordering::AcqRel);
    let suspended_gap = (last_tick_ms != 0 && now_ms.saturating_sub(last_tick_ms) >= TICK_GAP_MS)
        || (last_wall_ms != 0 && now_wall_ms.saturating_sub(last_wall_ms) >= TICK_GAP_MS);
    if suspended_gap {
        AWAY_PENDING.store(true, Ordering::Release);
    }

    let resume_pending = RESUME_PENDING.swap(false, Ordering::AcqRel);

    // Never probe or rebuild the window while the secure desktop is up: the
    // fresh WebView would be created behind the lock screen and only surface as
    // a blank window after the user unlocks.
    if !session_interactive() {
        AWAY_PENDING.store(true, Ordering::Release);
        return;
    }

    let on_screen = window_on_screen();
    if resume_pending {
        AWAY_PENDING.store(false, Ordering::Release);
        note_system_resume(now_ms);
        #[cfg(windows)]
        crate::module::network_recovery::recover_after_resume();
    } else if AWAY_PENDING.swap(false, Ordering::AcqRel) {
        STATE.lock().note_resume(now_ms, on_screen);
        #[cfg(not(windows))]
        crate::module::network_recovery::recover_after_resume();
    }

    let gate = LivenessGate {
        window_exists: window_exists(),
        window_on_screen: on_screen,
        lightweight: lightweight::is_in_lightweight_mode(),
        exiting: false,
    };
    let skip_ui_probe = STATE.lock().ui_probe_paused();
    let probe_due = if gate.window_on_screen {
        true
    } else {
        let last_probe = LAST_UI_PROBE_MS.load(Ordering::Acquire);
        last_probe == u64::MAX || now_ms.saturating_sub(last_probe) >= HIDDEN_UI_PROBE_INTERVAL_MS
    };
    if gate.window_exists
        && !gate.lightweight
        && !skip_ui_probe
        && probe_due
        && let Some(responsive) = ui_thread_responsive()
    {
        LAST_UI_PROBE_MS.store(now_ms, Ordering::Release);
        if handle::Handle::global().is_exiting() {
            return;
        }
        let (action, hidden_stuck) = {
            let mut state = STATE.lock();
            let action = state.note_ui_probe(now_ms, responsive, gate.window_on_screen);
            let hidden_stuck = !gate.window_on_screen && state.ui_thread_stuck();
            (action, hidden_stuck)
        };
        if action != LivenessAction::None {
            execute(action, "ui_thread_unresponsive");
            return;
        }
        if hidden_stuck && should_log_throttled(&LAST_HIDDEN_STUCK_LOG_MS, now_ms) {
            logging!(
                warn,
                Type::Window,
                "Main window UI thread is unresponsive while hidden; keeping proxy alive and yielding to next launch"
            );
        }
    }
    let action = STATE.lock().poll(now_ms, gate);
    execute(action, "webview_recreate_failed");
}

#[cfg(windows)]
fn cached_valid_hwnd() -> Option<windows::Win32::Foundation::HWND> {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::IsWindow;

    let raw = MAIN_WINDOW_HWND.load(Ordering::Acquire);
    if raw == 0 {
        return None;
    }
    let hwnd = HWND(raw as *mut std::ffi::c_void);
    if unsafe { IsWindow(Some(hwnd)).as_bool() } {
        return Some(hwnd);
    }
    let _ = MAIN_WINDOW_HWND.compare_exchange(raw, 0, Ordering::AcqRel, Ordering::Acquire);
    None
}

#[cfg(windows)]
fn window_exists() -> bool {
    cached_valid_hwnd().is_some()
}

#[cfg(not(windows))]
fn window_exists() -> bool {
    WindowManager::get_main_window().is_some()
}

#[cfg(windows)]
fn is_window_cloaked(hwnd: windows::Win32::Foundation::HWND) -> bool {
    use std::ffi::c_void;

    const DWMWA_CLOAKED: u32 = 14;

    #[link(name = "dwmapi")]
    unsafe extern "system" {
        fn DwmGetWindowAttribute(
            hwnd: *mut c_void,
            dw_attribute: u32,
            pv_attribute: *mut c_void,
            cb_attribute: u32,
        ) -> i32;
    }

    let mut cloaked: u32 = 0;
    let hr = unsafe {
        DwmGetWindowAttribute(
            hwnd.0,
            DWMWA_CLOAKED,
            std::ptr::from_mut(&mut cloaked).cast::<c_void>(),
            std::mem::size_of::<u32>() as u32,
        )
    };
    hr >= 0 && cloaked != 0
}

#[cfg(windows)]
fn window_on_screen() -> bool {
    use windows::Win32::UI::WindowsAndMessaging::{IsIconic, IsWindowVisible};

    cached_valid_hwnd().is_some_and(|hwnd| {
        (unsafe { IsWindowVisible(hwnd).as_bool() && !IsIconic(hwnd).as_bool() }) && !is_window_cloaked(hwnd)
    })
}

#[cfg(not(windows))]
fn window_on_screen() -> bool {
    use crate::utils::window_manager::WindowState;
    matches!(
        WindowManager::get_main_window_state(),
        WindowState::VisibleFocused | WindowState::VisibleUnfocused
    )
}

fn execute(action: LivenessAction, reason: &str) {
    match action {
        LivenessAction::None => {}
        LivenessAction::RecreateWindow => {
            logging!(
                warn,
                Type::Window,
                "Main window stopped answering; recreating the WebView"
            );
            AsyncHandler::spawn(|| async {
                WindowManager::destroy_main_window();
                if !WindowManager::create_window(true).await {
                    logging!(error, Type::Window, "Recreating the main window failed");
                }
            });
        }
        LivenessAction::HardRestart => restart_stuck_process(reason, false),
    }
}

pub(crate) fn restart_stuck_process(reason: &str, exit_on_cooldown: bool) {
    if handle::Handle::global().is_exiting() {
        return;
    }
    let cooldown_ok = hard_restart_cooldown_elapsed();
    if !cooldown_ok && !exit_on_cooldown {
        if should_log_throttled(&LAST_SUPPRESS_LOG_MS, monotonic_ms()) {
            logging!(
                warn,
                Type::Window,
                "Main window is stuck, but a UI restart already happened recently"
            );
        }
        // Leaving `hard_restart_sent` set here would disable the watchdog
        // forever: no heartbeat arrives while the UI is dead, and every later
        // action is gated by that flag.
        STATE.lock().clear_hard_restart();
        return;
    }
    if RELAUNCH_IN_PROGRESS.swap(true, Ordering::AcqRel) {
        return;
    }
    if handle::Handle::global().is_exiting() {
        RELAUNCH_IN_PROGRESS.store(false, Ordering::Release);
        return;
    }
    if cooldown_ok {
        logging!(
            error,
            Type::Window,
            "Main window cannot be rebuilt (reason={reason}); restarting the UI process"
        );
        match spawn_delayed_relaunch() {
            Ok(()) => record_hard_restart(),
            Err(error) => {
                if !exit_on_cooldown {
                    logging!(error, Type::Window, "Failed to schedule a UI relaunch: {error}");
                    RELAUNCH_IN_PROGRESS.store(false, Ordering::Release);
                    STATE.lock().clear_hard_restart();
                    return;
                }
                logging!(
                    warn,
                    Type::Window,
                    "Failed to schedule a UI relaunch while exiting stuck window: {error}"
                );
            }
        }
    } else {
        logging!(
            warn,
            Type::Window,
            "Window is stuck (reason={reason}), but a UI restart already happened recently; \
             releasing singleton without relaunch"
        );
    }
    handle::Handle::global().set_is_exiting();
    server::shutdown_embedded_server();
    if let Some(child) = crate::core::CoreManager::global().take_child_sidecar() {
        let _ = child.kill();
    }
    std::process::exit(0);
}

fn restart_stamp_path() -> std::path::PathBuf {
    std::env::temp_dir().join("clash-verge-window-liveness-restart")
}

fn hard_restart_cooldown_elapsed() -> bool {
    let Ok(text) = std::fs::read_to_string(restart_stamp_path()) else {
        return true;
    };
    let Ok(then) = text.trim().parse::<u64>() else {
        return true;
    };
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    now.saturating_sub(then) >= HARD_RESTART_COOLDOWN.as_secs()
}

fn record_hard_restart() {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let _ = std::fs::write(restart_stamp_path(), now.to_string());
}

#[cfg(any(target_os = "macos", test))]
fn macos_app_bundle_path(exe: &std::path::Path) -> Option<std::path::PathBuf> {
    let macos_dir = exe.parent()?;
    if macos_dir.file_name()?.to_str()? != "MacOS" {
        return None;
    }
    let contents_dir = macos_dir.parent()?;
    if contents_dir.file_name()?.to_str()? != "Contents" {
        return None;
    }
    let bundle_dir = contents_dir.parent()?;
    let ext = bundle_dir.extension()?.to_str()?;
    ext.eq_ignore_ascii_case("app").then(|| bundle_dir.to_path_buf())
}

#[cfg(any(windows, test))]
const WINDOWS_RELAUNCH_EXE_ENV: &str = "ROCKETX_RELAUNCH_EXE";
#[cfg(any(windows, test))]
const WINDOWS_RELAUNCH_DIR_ENV: &str = "ROCKETX_RELAUNCH_DIR";

#[cfg(any(windows, test))]
fn windows_parent_dir(path: &str) -> Option<std::borrow::Cow<'_, str>> {
    let dir = path.rsplit_once(['\\', '/']).map(|(dir, _)| dir)?;
    if dir.is_empty() {
        return None;
    }
    if dir.len() == 2 && dir.as_bytes()[1] == b':' {
        return Some(std::borrow::Cow::Owned(format!(r"{dir}\")));
    }
    Some(std::borrow::Cow::Borrowed(dir))
}

#[cfg(any(windows, test))]
fn build_windows_relaunch_ps_script(current_pid: u32) -> String {
    format!(
        "$ErrorActionPreference = 'SilentlyContinue'\n\
         $pidToWait = {current_pid}\n\
         $deadline = (Get-Date).AddSeconds(15)\n\
         while ((Get-Date) -lt $deadline) {{\n\
           if (-not (Get-Process -Id $pidToWait -ErrorAction SilentlyContinue)) {{ break }}\n\
           Start-Sleep -Milliseconds 200\n\
         }}\n\
         Start-Sleep -Milliseconds 300\n\
         $exe = $env:{WINDOWS_RELAUNCH_EXE_ENV}\n\
         $dir = $env:{WINDOWS_RELAUNCH_DIR_ENV}\n\
         if ($dir) {{\n\
           Start-Process -FilePath $exe -WorkingDirectory $dir\n\
         }} else {{\n\
           Start-Process -FilePath $exe\n\
         }}"
    )
}

#[cfg(any(windows, test))]
const fn build_windows_relaunch_cmd_raw_arg(has_work_dir: bool) -> &'static str {
    if has_work_dir {
        r#"/C "ping -n 4 127.0.0.1 >nul & start "" /D "%ROCKETX_RELAUNCH_DIR%" "%ROCKETX_RELAUNCH_EXE%"""#
    } else {
        r#"/C "ping -n 4 127.0.0.1 >nul & start "" "%ROCKETX_RELAUNCH_EXE%"""#
    }
}

#[cfg(any(unix, test))]
const fn build_unix_relaunch_sh_script(use_macos_open: bool) -> &'static str {
    if use_macos_open {
        "i=0; while kill -0 \"$1\" 2>/dev/null && [ \"$i\" -lt 60 ]; do sleep 0.25; i=$((i + 1)); done; \
         sleep 0.3; exec /usr/bin/open -n -a \"$2\""
    } else {
        "i=0; while kill -0 \"$1\" 2>/dev/null && [ \"$i\" -lt 60 ]; do sleep 0.25; i=$((i + 1)); done; \
         sleep 0.3; exec \"$2\""
    }
}

fn spawn_delayed_relaunch() -> std::io::Result<()> {
    let exe_path = std::env::current_exe()?;
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt as _;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        let creation_flags = CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP;
        let exe = crate::cmd::windows_firewall::normalize_windows_path(&exe_path);
        let work_dir = windows_parent_dir(&exe);
        let ps_script = build_windows_relaunch_ps_script(std::process::id());
        let encoded = crate::cmd::windows_firewall::encode_powershell_command(&ps_script);
        let mut ps_cmd = std::process::Command::new("powershell.exe");
        ps_cmd
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-WindowStyle",
                "Hidden",
                "-EncodedCommand",
                encoded.as_str(),
            ])
            .env(WINDOWS_RELAUNCH_EXE_ENV, exe.as_str())
            .creation_flags(creation_flags)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        if let Some(dir) = work_dir.as_deref() {
            ps_cmd.env(WINDOWS_RELAUNCH_DIR_ENV, dir);
        } else {
            ps_cmd.env_remove(WINDOWS_RELAUNCH_DIR_ENV);
        }
        if let Err(ps_err) = ps_cmd.spawn() {
            logging!(
                warn,
                Type::Window,
                "PowerShell delayed relaunch failed to spawn ({ps_err}); falling back to cmd.exe"
            );
            let raw_cmd = build_windows_relaunch_cmd_raw_arg(work_dir.is_some());
            let mut cmd_proc = std::process::Command::new("cmd");
            cmd_proc
                .raw_arg(raw_cmd)
                .env(WINDOWS_RELAUNCH_EXE_ENV, exe.as_str())
                .creation_flags(creation_flags)
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null());
            if let Some(dir) = work_dir.as_deref() {
                cmd_proc.env(WINDOWS_RELAUNCH_DIR_ENV, dir);
            } else {
                cmd_proc.env_remove(WINDOWS_RELAUNCH_DIR_ENV);
            }
            cmd_proc.spawn()?;
        }
    }
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::process::CommandExt as _;
        let current_pid = std::process::id().to_string();
        let (use_macos_open, target) = macos_app_bundle_path(&exe_path).map_or_else(
            || (false, exe_path.to_string_lossy().into_owned()),
            |bundle| (true, bundle.to_string_lossy().into_owned()),
        );
        std::process::Command::new("/bin/sh")
            .args([
                "-c",
                build_unix_relaunch_sh_script(use_macos_open),
                "sh",
                current_pid.as_str(),
                target.as_str(),
            ])
            .process_group(0)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()?;
    }
    #[cfg(all(not(windows), not(target_os = "macos")))]
    {
        use std::os::unix::process::CommandExt as _;
        let current_pid = std::process::id().to_string();
        let exe = exe_path.to_string_lossy();
        std::process::Command::new("/bin/sh")
            .args([
                "-c",
                build_unix_relaunch_sh_script(false),
                "sh",
                current_pid.as_str(),
                exe.as_ref(),
            ])
            .process_group(0)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()?;
    }
    Ok(())
}

#[cfg(windows)]
fn register_resume_notifications() {
    use std::ffi::c_void;

    const DEVICE_NOTIFY_CALLBACK: u32 = 2;

    #[repr(C)]
    struct Subscribe {
        callback: unsafe extern "system" fn(*const c_void, u32, *const c_void) -> u32,
        context: *const c_void,
    }

    unsafe extern "system" fn on_resume(_: *const c_void, kind: u32, _: *const c_void) -> u32 {
        const PBT_APMRESUMESUSPEND: u32 = 7;
        const PBT_APMRESUMEAUTOMATIC: u32 = 18;
        if kind == PBT_APMRESUMESUSPEND || kind == PBT_APMRESUMEAUTOMATIC {
            RESUME_PENDING.store(true, Ordering::Release);
            notify_watcher();
        }
        0
    }

    #[link(name = "user32")]
    unsafe extern "system" {
        fn RegisterSuspendResumeNotification(recipient: *mut c_void, flags: u32) -> *mut c_void;
    }

    // Leaked for the process lifetime. The OS calls back into this registration.
    let params = Box::leak(Box::new(Subscribe {
        callback: on_resume,
        context: std::ptr::null(),
    }));
    let handle = unsafe {
        RegisterSuspendResumeNotification(std::ptr::from_mut(params).cast::<c_void>(), DEVICE_NOTIFY_CALLBACK)
    };
    if handle.is_null() {
        logging!(
            warn,
            Type::Window,
            "Suspend/resume notifications were not registered; window recovery falls back to the heartbeat"
        );
    }
}

#[cfg(not(windows))]
const fn register_resume_notifications() {}

#[cfg(windows)]
fn session_interactive() -> bool {
    use std::ffi::c_void;

    const UOI_NAME: i32 = 2;
    const DESKTOP_READOBJECTS: u32 = 0x0001;

    #[link(name = "user32")]
    unsafe extern "system" {
        fn OpenInputDesktop(flags: u32, inherit: i32, access: u32) -> *mut c_void;
        fn CloseDesktop(desktop: *mut c_void) -> i32;
        fn GetUserObjectInformationW(
            object: *mut c_void,
            index: i32,
            info: *mut c_void,
            length: u32,
            needed: *mut u32,
        ) -> i32;
    }

    unsafe {
        let desktop = OpenInputDesktop(0, 0, DESKTOP_READOBJECTS);
        if desktop.is_null() {
            // The secure desktop (lock screen, UAC) refuses this session.
            return false;
        }
        let mut name = [0u16; 128];
        let mut needed = 0u32;
        let ok = GetUserObjectInformationW(
            desktop,
            UOI_NAME,
            name.as_mut_ptr().cast(),
            (name.len() * std::mem::size_of::<u16>()) as u32,
            &mut needed,
        );
        let _ = CloseDesktop(desktop);
        if ok == 0 {
            return false;
        }
        let end = name.iter().position(|&unit| unit == 0).unwrap_or(name.len());
        const DEFAULT_DESKTOP: &[u8] = b"Default";
        let slice = &name[..end];
        slice.len() == DEFAULT_DESKTOP.len()
            && slice
                .iter()
                .zip(DEFAULT_DESKTOP.iter())
                .all(|(&unit, &expected)| unit <= 0x7f && (unit as u8).eq_ignore_ascii_case(&expected))
    }
}

#[cfg(not(windows))]
const fn session_interactive() -> bool {
    true
}

#[cfg(windows)]
fn ui_thread_responsive() -> Option<bool> {
    use windows::Win32::Foundation::{LPARAM, WPARAM};
    use windows::Win32::UI::WindowsAndMessaging::{SMTO_ABORTIFHUNG, SendMessageTimeoutW, WM_NULL};

    let hwnd = cached_valid_hwnd()?;
    let mut result = 0usize;
    // Nonzero means the UI thread handled the message. WM_NULL's own result is written to `result`.
    let answered = unsafe {
        SendMessageTimeoutW(
            hwnd,
            WM_NULL,
            WPARAM(0),
            LPARAM(0),
            SMTO_ABORTIFHUNG,
            UI_PROBE_TIMEOUT_MS,
            Some(&mut result),
        )
    };
    let _ = result;
    Some(answered.0 != 0)
}

#[cfg(not(windows))]
const fn ui_thread_responsive() -> Option<bool> {
    None
}

#[cfg(test)]
mod relaunch_tests {
    use super::{
        WINDOWS_RELAUNCH_DIR_ENV, WINDOWS_RELAUNCH_EXE_ENV, build_unix_relaunch_sh_script,
        build_windows_relaunch_cmd_raw_arg, build_windows_relaunch_ps_script, windows_parent_dir,
    };
    use crate::cmd::windows_firewall::{encode_powershell_command, normalize_windows_path};
    use std::path::Path;

    #[test]
    fn windows_path_normalization_and_parent_dir_handle_roots_and_unc() {
        assert_eq!(
            normalize_windows_path(Path::new(r"\\?\C:\Users\Ken’s %TMP%\RocketX\rocketx.exe")),
            r"C:\Users\Ken’s %TMP%\RocketX\rocketx.exe"
        );
        assert_eq!(
            normalize_windows_path(Path::new(r"\\?\UNC\server\share\RocketX\rocketx.exe")),
            r"\\server\share\RocketX\rocketx.exe"
        );
        assert_eq!(
            windows_parent_dir(r"C:\rocketx.exe").as_deref(),
            Some(r"C:\")
        );
        assert_eq!(
            windows_parent_dir(r"C:\Users\Ken’s %TMP%\RocketX\rocketx.exe").as_deref(),
            Some(r"C:\Users\Ken’s %TMP%\RocketX")
        );
        assert_eq!(
            windows_parent_dir(r"\\server\share\RocketX\rocketx.exe").as_deref(),
            Some(r"\\server\share\RocketX")
        );
        assert_eq!(windows_parent_dir("rocketx.exe"), None);
    }

    #[test]
    fn windows_relaunch_ps_script_uses_env_vars_and_waits_for_pid() {
        let script = build_windows_relaunch_ps_script(4242);
        assert!(script.contains("$pidToWait = 4242"));
        assert!(script.contains("Get-Process -Id $pidToWait"));
        assert!(script.contains(&format!("$env:{WINDOWS_RELAUNCH_EXE_ENV}")));
        assert!(script.contains(&format!("$env:{WINDOWS_RELAUNCH_DIR_ENV}")));
        assert!(script.contains("Start-Process -FilePath $exe -WorkingDirectory $dir"));
        let encoded = encode_powershell_command(&script);
        assert!(!encoded.is_empty());
        assert!(!encoded.contains([' ', '"', '\'']));
    }

    #[test]
    fn windows_relaunch_cmd_raw_arg_preserves_unescaped_start_quotes() {
        let with_dir = build_windows_relaunch_cmd_raw_arg(true);
        assert!(!with_dir.contains(r#"\""#));
        assert_eq!(
            with_dir,
            r#"/C "ping -n 4 127.0.0.1 >nul & start "" /D "%ROCKETX_RELAUNCH_DIR%" "%ROCKETX_RELAUNCH_EXE%"""#
        );

        let without_dir = build_windows_relaunch_cmd_raw_arg(false);
        assert!(!without_dir.contains(r#"\""#));
        assert_eq!(
            without_dir,
            r#"/C "ping -n 4 127.0.0.1 >nul & start "" "%ROCKETX_RELAUNCH_EXE%"""#
        );
    }

    #[test]
    fn unix_relaunch_sh_script_waits_for_pid_and_uses_positional_args() {
        let macos = build_unix_relaunch_sh_script(true);
        assert!(macos.contains("kill -0 \"$1\""));
        assert!(macos.contains("[ \"$i\" -lt 60 ]"));
        assert!(macos.contains("sleep 0.25"));
        assert!(macos.contains("exec /usr/bin/open -n -a \"$2\""));

        let direct = build_unix_relaunch_sh_script(false);
        assert!(direct.contains("kill -0 \"$1\""));
        assert!(direct.contains("[ \"$i\" -lt 60 ]"));
        assert!(direct.contains("sleep 0.25"));
        assert!(direct.contains("exec \"$2\""));
    }
}

#[cfg(test)]
mod bundle_tests {
    use super::macos_app_bundle_path;
    use std::path::Path;

    #[test]
    fn extracts_macos_app_bundle_from_inner_executable() {
        assert_eq!(
            macos_app_bundle_path(Path::new("/Applications/RocketX.app/Contents/MacOS/rocketx")),
            Some(Path::new("/Applications/RocketX.app").to_path_buf())
        );
        assert_eq!(macos_app_bundle_path(Path::new("/usr/local/bin/rocketx")), None);
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn unset_and_invalid_cached_hwnd_are_ignored_without_touching_webview_lock() {
        MAIN_WINDOW_HWND.store(0, Ordering::Release);
        assert!(cached_valid_hwnd().is_none());
        assert!(!window_exists());
        assert!(!window_on_screen());
        assert_eq!(ui_thread_responsive(), None);

        MAIN_WINDOW_HWND.store(0x7fff_dead, Ordering::Release);
        assert!(cached_valid_hwnd().is_none());
        assert_eq!(MAIN_WINDOW_HWND.load(Ordering::Acquire), 0);
        assert!(!window_on_screen());
        assert_eq!(ui_thread_responsive(), None);
    }
}
