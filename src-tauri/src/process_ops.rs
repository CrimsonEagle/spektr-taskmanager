use crate::models::ActionResult;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::process::Command;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

/// Quotes a single argument according to Windows `CommandLineToArgvW` rules,
/// properly escaping backslashes preceding quotes and trailing backslashes.
pub fn quote_win_arg(arg: &str) -> String {
    if !arg.is_empty()
        && !arg
            .chars()
            .any(|c| matches!(c, ' ' | '\t' | '\n' | '\r' | '"'))
    {
        return arg.to_string();
    }
    let mut out = String::with_capacity(arg.len() + 2);
    out.push('"');
    let mut backslashes = 0usize;
    for ch in arg.chars() {
        match ch {
            '\\' => backslashes += 1,
            '"' => {
                for _ in 0..(backslashes * 2 + 1) {
                    out.push('\\');
                }
                out.push('"');
                backslashes = 0;
            }
            _ => {
                for _ in 0..backslashes {
                    out.push('\\');
                }
                backslashes = 0;
                out.push(ch);
            }
        }
    }
    for _ in 0..(backslashes * 2) {
        out.push('\\');
    }
    out.push('"');
    out
}

#[cfg(windows)]
pub fn system32_exe(exe_name: &str) -> PathBuf {
    use windows::Win32::System::SystemInformation::GetSystemDirectoryW;
    let mut buf = [0u16; 260];
    let len = unsafe { GetSystemDirectoryW(Some(&mut buf)) } as usize;
    let dir = if len > 0 && len < buf.len() {
        String::from_utf16_lossy(&buf[..len])
    } else {
        r"C:\Windows\System32".to_string()
    };
    PathBuf::from(dir).join(exe_name)
}

#[cfg(not(windows))]
pub fn system32_exe(exe_name: &str) -> PathBuf {
    PathBuf::from(exe_name)
}

#[cfg(windows)]
pub fn windows_exe(exe_name: &str) -> PathBuf {
    use windows::Win32::System::SystemInformation::GetWindowsDirectoryW;
    let mut buf = [0u16; 260];
    let len = unsafe { GetWindowsDirectoryW(Some(&mut buf)) } as usize;
    let dir = if len > 0 && len < buf.len() {
        String::from_utf16_lossy(&buf[..len])
    } else {
        r"C:\Windows".to_string()
    };
    PathBuf::from(dir).join(exe_name)
}

#[cfg(not(windows))]
pub fn windows_exe(exe_name: &str) -> PathBuf {
    PathBuf::from(exe_name)
}

#[cfg(windows)]
fn is_process_critical(pid: u32) -> bool {
    use windows::core::BOOL;
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::{
        IsProcessCritical, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    unsafe {
        let Ok(handle) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
            return false;
        };
        let mut critical = BOOL(0);
        let ok = IsProcessCritical(handle, &mut critical).is_ok();
        let _ = CloseHandle(handle);
        ok && critical.as_bool()
    }
}

#[cfg(windows)]
fn guard_modifiable_pid(pid: u32, check_critical: bool) -> Result<(), String> {
    if pid <= 4 {
        return Err("Systemprozess (PID 0–4) darf nicht verändert oder beendet werden.".into());
    }
    if pid == std::process::id() {
        return Err("Spektr darf sich nicht selbst beenden, einfrieren oder verändern.".into());
    }
    if check_critical && is_process_critical(pid) {
        return Err(
            "Kritischer Windows-Systemprozess ist geschützt und darf nicht beendet oder eingefroren werden."
                .into(),
        );
    }
    Ok(())
}

#[cfg(windows)]
fn query_process_create_time_100ns(pid: u32) -> Option<u64> {
    use windows::Win32::Foundation::{CloseHandle, FILETIME};
    use windows::Win32::System::Threading::{
        GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let mut creation = FILETIME::default();
        let mut exit = FILETIME::default();
        let mut kernel = FILETIME::default();
        let mut user = FILETIME::default();
        let ok = GetProcessTimes(handle, &mut creation, &mut exit, &mut kernel, &mut user).is_ok();
        let _ = CloseHandle(handle);
        if ok {
            Some(((creation.dwHighDateTime as u64) << 32) | (creation.dwLowDateTime as u64))
        } else {
            None
        }
    }
}

#[cfg(windows)]
pub fn kill_process(pid: u32) -> ActionResult {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::{OpenProcess, TerminateProcess, PROCESS_TERMINATE};

    if let Err(msg) = guard_modifiable_pid(pid, true) {
        return ActionResult {
            ok: false,
            message: msg,
        };
    }

    unsafe {
        match OpenProcess(PROCESS_TERMINATE, false, pid) {
            Ok(handle) => {
                let res = TerminateProcess(handle, 1);
                let _ = CloseHandle(handle);
                match res {
                    Ok(_) => ActionResult {
                        ok: true,
                        message: format!("Prozess {pid} wurde beendet."),
                    },
                    Err(e) => ActionResult {
                        ok: false,
                        message: format!("Beenden fehlgeschlagen (evtl. Adminrechte nötig): {e}"),
                    },
                }
            }
            Err(e) => ActionResult {
                ok: false,
                message: format!("Zugriff auf Prozess {pid} verweigert: {e}"),
            },
        }
    }
}

#[cfg(windows)]
pub fn kill_process_tree(root_pid: u32, parent_map: &HashMap<u32, Option<u32>>) -> ActionResult {
    if let Err(msg) = guard_modifiable_pid(root_pid, true) {
        return ActionResult {
            ok: false,
            message: msg,
        };
    }

    let root_create_time = query_process_create_time_100ns(root_pid);

    // Collect root_pid and all descendants
    let mut to_kill = vec![root_pid];
    let mut seen = HashSet::new();
    seen.insert(root_pid);

    let mut idx = 0;
    while idx < to_kill.len() {
        let current = to_kill[idx];
        idx += 1;
        for (&child_pid, &maybe_parent) in parent_map {
            if maybe_parent == Some(current) && seen.insert(child_pid) {
                // Guard against PID reuse: a child cannot be older than its ancestor root
                if let (Some(root_ct), Some(child_ct)) =
                    (root_create_time, query_process_create_time_100ns(child_pid))
                {
                    if child_ct < root_ct {
                        continue;
                    }
                }
                to_kill.push(child_pid);
            }
        }
    }

    // Kill children first, then root
    let mut killed = 0usize;
    let mut failed = 0usize;
    for &pid in to_kill.iter().rev() {
        if kill_process(pid).ok {
            killed += 1;
        } else {
            failed += 1;
        }
    }

    if killed > 0 {
        ActionResult {
            ok: true,
            message: if failed == 0 {
                format!("Prozessbaum ({killed} Prozesse) beendet.")
            } else {
                format!("{killed} Prozesse beendet, {failed} übersprungen (Zugriff verweigert).")
            },
        }
    } else {
        ActionResult {
            ok: false,
            message: format!("Konnte Prozessbaum für PID {root_pid} nicht beenden (Adminrechte?)."),
        }
    }
}

#[cfg(windows)]
pub fn set_process_suspended(pid: u32, suspend: bool) -> ActionResult {
    use windows::core::{s, w};
    use windows::Win32::Foundation::{CloseHandle, HANDLE};
    use windows::Win32::System::LibraryLoader::{GetModuleHandleW, GetProcAddress};
    use windows::Win32::System::Threading::{OpenProcess, PROCESS_SUSPEND_RESUME};

    if let Err(msg) = guard_modifiable_pid(pid, suspend) {
        return ActionResult {
            ok: false,
            message: msg,
        };
    }

    type NtSuspendResumeFn = unsafe extern "system" fn(HANDLE) -> i32;

    unsafe {
        let Ok(ntdll) = GetModuleHandleW(w!("ntdll.dll")) else {
            return ActionResult {
                ok: false,
                message: "ntdll.dll konnte nicht geladen werden.".into(),
            };
        };

        let proc_addr = if suspend {
            GetProcAddress(ntdll, s!("NtSuspendProcess"))
        } else {
            GetProcAddress(ntdll, s!("NtResumeProcess"))
        };

        let Some(func_ptr) = proc_addr else {
            return ActionResult {
                ok: false,
                message: "Suspend/Resume API nicht verfügbar.".into(),
            };
        };

        let func: NtSuspendResumeFn = std::mem::transmute(func_ptr);

        match OpenProcess(PROCESS_SUSPEND_RESUME, false, pid) {
            Ok(handle) => {
                let status = func(handle);
                let _ = CloseHandle(handle);
                if status == 0 {
                    ActionResult {
                        ok: true,
                        message: if suspend {
                            format!("Prozess {pid} eingefroren (CPU-Last pausiert).")
                        } else {
                            format!("Prozess {pid} wird fortgesetzt.")
                        },
                    }
                } else {
                    ActionResult {
                        ok: false,
                        message: format!("Aktion fehlgeschlagen (NTSTATUS 0x{status:08X})."),
                    }
                }
            }
            Err(e) => ActionResult {
                ok: false,
                message: format!("Zugriff auf Prozess {pid} verweigert: {e}"),
            },
        }
    }
}

#[cfg(windows)]
pub fn set_process_priority(pid: u32, level: &str) -> ActionResult {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::{
        OpenProcess, SetPriorityClass, ABOVE_NORMAL_PRIORITY_CLASS, BELOW_NORMAL_PRIORITY_CLASS,
        HIGH_PRIORITY_CLASS, IDLE_PRIORITY_CLASS, NORMAL_PRIORITY_CLASS, PROCESS_SET_INFORMATION,
    };

    if let Err(msg) = guard_modifiable_pid(pid, false) {
        return ActionResult {
            ok: false,
            message: msg,
        };
    }

    let class = match level {
        "idle" => IDLE_PRIORITY_CLASS,
        "below_normal" => BELOW_NORMAL_PRIORITY_CLASS,
        "normal" => NORMAL_PRIORITY_CLASS,
        "above_normal" => ABOVE_NORMAL_PRIORITY_CLASS,
        "high" => HIGH_PRIORITY_CLASS,
        _ => {
            return ActionResult {
                ok: false,
                message: format!("Unbekannte Prioritätsstufe: {level}"),
            }
        }
    };

    unsafe {
        match OpenProcess(PROCESS_SET_INFORMATION, false, pid) {
            Ok(handle) => {
                let res = SetPriorityClass(handle, class);
                let _ = CloseHandle(handle);
                match res {
                    Ok(_) => ActionResult {
                        ok: true,
                        message: format!("Priorität für PID {pid} auf '{level}' gesetzt."),
                    },
                    Err(e) => ActionResult {
                        ok: false,
                        message: format!("Priorität konnte nicht geändert werden: {e}"),
                    },
                }
            }
            Err(e) => ActionResult {
                ok: false,
                message: format!("Zugriff verweigert: {e}"),
            },
        }
    }
}

#[cfg(windows)]
pub fn set_efficiency_mode(pid: u32, enable: bool) -> ActionResult {
    use std::ffi::c_void;
    use std::mem::size_of;
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::{
        OpenProcess, ProcessPowerThrottling, SetPriorityClass, SetProcessInformation,
        IDLE_PRIORITY_CLASS, NORMAL_PRIORITY_CLASS, PROCESS_POWER_THROTTLING_CURRENT_VERSION,
        PROCESS_POWER_THROTTLING_EXECUTION_SPEED, PROCESS_POWER_THROTTLING_STATE,
        PROCESS_SET_INFORMATION,
    };

    if let Err(msg) = guard_modifiable_pid(pid, false) {
        return ActionResult {
            ok: false,
            message: msg,
        };
    }

    unsafe {
        match OpenProcess(PROCESS_SET_INFORMATION, false, pid) {
            Ok(handle) => {
                let state = PROCESS_POWER_THROTTLING_STATE {
                    Version: PROCESS_POWER_THROTTLING_CURRENT_VERSION,
                    ControlMask: PROCESS_POWER_THROTTLING_EXECUTION_SPEED,
                    StateMask: if enable {
                        PROCESS_POWER_THROTTLING_EXECUTION_SPEED
                    } else {
                        0
                    },
                };

                let throttle_res = SetProcessInformation(
                    handle,
                    ProcessPowerThrottling,
                    &state as *const _ as *const c_void,
                    size_of::<PROCESS_POWER_THROTTLING_STATE>() as u32,
                );

                let prio_res = SetPriorityClass(
                    handle,
                    if enable {
                        IDLE_PRIORITY_CLASS
                    } else {
                        NORMAL_PRIORITY_CLASS
                    },
                );

                let _ = CloseHandle(handle);

                if throttle_res.is_ok() || prio_res.is_ok() {
                    ActionResult {
                        ok: true,
                        message: if enable {
                            format!("Eco-Modus (Efficiency Mode) für PID {pid} aktiviert.")
                        } else {
                            format!("Eco-Modus für PID {pid} deaktiviert.")
                        },
                    }
                } else {
                    ActionResult {
                        ok: false,
                        message: "Eco-Modus konnte für diesen Prozess nicht geändert werden."
                            .into(),
                    }
                }
            }
            Err(e) => ActionResult {
                ok: false,
                message: format!("Zugriff verweigert: {e}"),
            },
        }
    }
}

#[cfg(windows)]
pub fn get_process_handle_count(pid: u32) -> Option<u32> {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::{
        GetProcessHandleCount, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let mut count: u32 = 0;
        let ok = GetProcessHandleCount(handle, &mut count).is_ok();
        let _ = CloseHandle(handle);
        if ok {
            Some(count)
        } else {
            None
        }
    }
}

#[cfg(not(windows))]
pub fn get_process_handle_count(_pid: u32) -> Option<u32> {
    None
}

#[cfg(windows)]
fn capture_shell_primary_token() -> Option<windows::Win32::Foundation::HANDLE> {
    use windows::Win32::Foundation::{CloseHandle, HANDLE};
    use windows::Win32::Security::{
        DuplicateTokenEx, SecurityImpersonation, TokenPrimary, TOKEN_ADJUST_DEFAULT,
        TOKEN_ADJUST_SESSIONID, TOKEN_ASSIGN_PRIMARY, TOKEN_DUPLICATE, TOKEN_QUERY,
    };
    use windows::Win32::System::Threading::{
        OpenProcess, OpenProcessToken, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows::Win32::UI::WindowsAndMessaging::{GetShellWindow, GetWindowThreadProcessId};

    unsafe {
        let shell_hwnd = GetShellWindow();
        if shell_hwnd.is_invalid() {
            return None;
        }
        let mut shell_pid: u32 = 0;
        let _ = GetWindowThreadProcessId(shell_hwnd, Some(&mut shell_pid));
        if shell_pid == 0 {
            return None;
        }
        let shell_proc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, shell_pid).ok()?;
        let mut shell_token = HANDLE::default();
        let open_ok = OpenProcessToken(shell_proc, TOKEN_DUPLICATE, &mut shell_token).is_ok();
        let _ = CloseHandle(shell_proc);
        if !open_ok {
            return None;
        }
        let mut primary = HANDLE::default();
        let dup_ok = DuplicateTokenEx(
            shell_token,
            TOKEN_ASSIGN_PRIMARY
                | TOKEN_DUPLICATE
                | TOKEN_QUERY
                | TOKEN_ADJUST_DEFAULT
                | TOKEN_ADJUST_SESSIONID,
            None,
            SecurityImpersonation,
            TokenPrimary,
            &mut primary,
        )
        .is_ok();
        let _ = CloseHandle(shell_token);
        if dup_ok {
            Some(primary)
        } else {
            None
        }
    }
}

#[cfg(windows)]
fn spawn_with_primary_token(
    token: windows::Win32::Foundation::HANDLE,
    app_path: Option<&str>,
    cmd_line: &str,
) -> Result<u32, String> {
    use windows::core::{PCWSTR, PWSTR};
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::{
        CreateProcessWithTokenW, LOGON_WITH_PROFILE, PROCESS_CREATION_FLAGS, PROCESS_INFORMATION,
        STARTUPINFOW,
    };

    let app_wide: Option<Vec<u16>> =
        app_path.map(|s| s.encode_utf16().chain(std::iter::once(0)).collect());
    let mut cmd_wide: Vec<u16> = cmd_line.encode_utf16().chain(std::iter::once(0)).collect();

    let si = STARTUPINFOW {
        cb: std::mem::size_of::<STARTUPINFOW>() as u32,
        ..Default::default()
    };
    let mut pi = PROCESS_INFORMATION::default();

    unsafe {
        CreateProcessWithTokenW(
            token,
            LOGON_WITH_PROFILE,
            app_wide
                .as_ref()
                .map(|w| PCWSTR(w.as_ptr()))
                .unwrap_or(PCWSTR::null()),
            Some(PWSTR(cmd_wide.as_mut_ptr())),
            PROCESS_CREATION_FLAGS(0),
            None,
            PCWSTR::null(),
            &si,
            &mut pi,
        )
        .map_err(|e| format!("Start mit Benutzer-Token fehlgeschlagen: {e}"))?;

        let new_pid = pi.dwProcessId;
        let _ = CloseHandle(pi.hThread);
        let _ = CloseHandle(pi.hProcess);
        Ok(new_pid)
    }
}

#[cfg(windows)]
fn spawn_deelevated_process(app_path: Option<&str>, cmd_line: &str) -> Result<u32, String> {
    use windows::Win32::Foundation::CloseHandle;

    let Some(token) = capture_shell_primary_token() else {
        return Err("Desktop-Shell-Token nicht verfügbar.".into());
    };
    let res = spawn_with_primary_token(token, app_path, cmd_line);
    unsafe {
        let _ = CloseHandle(token);
    }
    res
}

#[cfg(windows)]
pub fn open_file_location(exe_path: &str) -> ActionResult {
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::RPC_E_CHANGED_MODE;
    use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED};
    use windows::Win32::UI::Shell::{ILCreateFromPathW, ILFree, SHOpenFolderAndSelectItems};

    let trimmed = exe_path.trim().trim_matches('"');
    if trimmed.is_empty() {
        return ActionResult {
            ok: false,
            message: "Kein Dateipfad für diesen Prozess verfügbar.".into(),
        };
    }
    // Reject UNC network paths and URI schemes to prevent NTLM leaks or shell injection.
    if trimmed.starts_with(r"\\") || trimmed.starts_with("//") {
        return ActionResult {
            ok: false,
            message: "UNC-Netzwerkpfade werden aus Sicherheitsgründen nicht direkt geöffnet."
                .into(),
        };
    }
    let path = std::path::Path::new(trimmed);
    if !path.is_absolute() || !path.is_file() {
        return ActionResult {
            ok: false,
            message: "Datei existiert nicht oder ist kein gültiger lokaler Dateipfad.".into(),
        };
    }
    let canonical = match std::fs::canonicalize(path) {
        Ok(p) => p,
        Err(e) => {
            return ActionResult {
                ok: false,
                message: format!("Dateipfad konnte nicht aufgelöst werden: {e}"),
            };
        }
    };
    let canon_str = canonical.to_string_lossy();
    let clean_path = canon_str.strip_prefix(r"\\?\").unwrap_or(&canon_str);
    if clean_path.starts_with(r"UNC\") || clean_path.starts_with(r"\\") {
        return ActionResult {
            ok: false,
            message: "UNC-Netzwerkpfade werden aus Sicherheitsgründen nicht direkt geöffnet."
                .into(),
        };
    }

    let wide: Vec<u16> = clean_path
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();

    struct StaGuard(bool);
    impl Drop for StaGuard {
        fn drop(&mut self) {
            if self.0 {
                unsafe {
                    CoUninitialize();
                }
            }
        }
    }

    unsafe {
        let hr = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        if hr.is_err() && hr != RPC_E_CHANGED_MODE {
            return ActionResult {
                ok: false,
                message: "COM-Initialisierung für Explorer fehlgeschlagen.".into(),
            };
        }
        let _sta = StaGuard(hr.is_ok());

        let pidl = ILCreateFromPathW(PCWSTR(wide.as_ptr()));
        if pidl.is_null() {
            return ActionResult {
                ok: false,
                message: "Dateipfad konnte nicht an die Windows-Shell übergeben werden.".into(),
            };
        }
        let res = SHOpenFolderAndSelectItems(pidl, None, 0);
        ILFree(Some(pidl));

        match res {
            Ok(_) => ActionResult {
                ok: true,
                message: "Speicherort im Explorer geöffnet.".into(),
            },
            Err(e) => ActionResult {
                ok: false,
                message: format!("Explorer konnte nicht geöffnet werden: {e}"),
            },
        }
    }
}

#[cfg(not(windows))]
pub fn open_file_location(_exe_path: &str) -> ActionResult {
    ActionResult {
        ok: false,
        message: "Nur unter Windows unterstützt.".into(),
    }
}

pub fn restart_explorer() -> ActionResult {
    // Capture Explorer's medium-integrity token BEFORE terminating it so we can
    // relaunch Explorer de-elevated when Spektr runs as Administrator.
    #[cfg(windows)]
    let saved_token = if is_elevated() {
        capture_shell_primary_token()
    } else {
        None
    };

    let taskkill_path = system32_exe("taskkill.exe");
    let mut kill = Command::new(&taskkill_path);
    kill.args(["/F", "/IM", "explorer.exe"]);
    #[cfg(windows)]
    kill.creation_flags(CREATE_NO_WINDOW);
    let _ = kill.output();

    std::thread::sleep(std::time::Duration::from_millis(350));

    let explorer_path = windows_exe("explorer.exe");

    #[cfg(windows)]
    if let Some(tok) = saved_token {
        let exp_str = explorer_path.to_string_lossy().to_string();
        let cmd = quote_win_arg(&exp_str);
        let launch_res = spawn_with_primary_token(tok, Some(&exp_str), &cmd);
        unsafe {
            let _ = windows::Win32::Foundation::CloseHandle(tok);
        }
        return match launch_res {
            Ok(_) => ActionResult {
                ok: true,
                message: "Windows Explorer wurde neu gestartet.".into(),
            },
            Err(e) => ActionResult {
                ok: false,
                message: format!("Explorer-Neustart fehlgeschlagen: {e}"),
            },
        };
    }

    match Command::new(&explorer_path).spawn() {
        Ok(_) => ActionResult {
            ok: true,
            message: "Windows Explorer wurde neu gestartet.".into(),
        },
        Err(e) => ActionResult {
            ok: false,
            message: format!("Explorer-Neustart fehlgeschlagen: {e}"),
        },
    }
}

#[cfg(windows)]
pub fn get_process_priority(pid: u32) -> Result<String, String> {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::{
        GetPriorityClass, OpenProcess, ABOVE_NORMAL_PRIORITY_CLASS, BELOW_NORMAL_PRIORITY_CLASS,
        HIGH_PRIORITY_CLASS, IDLE_PRIORITY_CLASS, NORMAL_PRIORITY_CLASS,
        PROCESS_QUERY_LIMITED_INFORMATION, REALTIME_PRIORITY_CLASS,
    };

    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
            .map_err(|e| format!("Zugriff auf Prozess {pid} verweigert: {e}"))?;
        let class = GetPriorityClass(handle);
        let _ = CloseHandle(handle);

        if class == 0 {
            return Err(format!(
                "Priorität für PID {pid} konnte nicht gelesen werden."
            ));
        }

        let label = if class == IDLE_PRIORITY_CLASS.0 {
            "idle"
        } else if class == BELOW_NORMAL_PRIORITY_CLASS.0 {
            "below_normal"
        } else if class == NORMAL_PRIORITY_CLASS.0 {
            "normal"
        } else if class == ABOVE_NORMAL_PRIORITY_CLASS.0 {
            "above_normal"
        } else if class == HIGH_PRIORITY_CLASS.0 {
            "high"
        } else if class == REALTIME_PRIORITY_CLASS.0 {
            "realtime"
        } else {
            "normal"
        };

        Ok(label.to_string())
    }
}

#[cfg(not(windows))]
pub fn get_process_priority(_pid: u32) -> Result<String, String> {
    Ok("normal".to_string())
}

#[cfg(windows)]
pub fn is_elevated() -> bool {
    use std::ffi::c_void;
    use std::sync::OnceLock;
    use windows::Win32::Foundation::{CloseHandle, HANDLE};
    use windows::Win32::Security::{
        GetTokenInformation, TokenElevation, TOKEN_ELEVATION, TOKEN_QUERY,
    };
    use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    static ELEVATED: OnceLock<bool> = OnceLock::new();
    *ELEVATED.get_or_init(|| unsafe {
        let mut token = HANDLE::default();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).is_err() {
            return false;
        }
        let mut elevation = TOKEN_ELEVATION::default();
        let mut ret_len: u32 = 0;
        let ok = GetTokenInformation(
            token,
            TokenElevation,
            Some(&mut elevation as *mut _ as *mut c_void),
            std::mem::size_of::<TOKEN_ELEVATION>() as u32,
            &mut ret_len,
        )
        .is_ok();
        let _ = CloseHandle(token);
        ok && elevation.TokenIsElevated != 0
    })
}

#[cfg(not(windows))]
pub fn is_elevated() -> bool {
    false
}

#[cfg(windows)]
pub fn restart_as_admin() -> Result<(), String> {
    restart_as_admin_with_args(&["--elevated-handoff".to_string()])
}

#[cfg(windows)]
pub fn restart_as_admin_with_args(args: &[String]) -> Result<(), String> {
    use windows::core::{w, PCWSTR};
    use windows::Win32::UI::Shell::ShellExecuteW;
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    let exe = std::env::current_exe()
        .map_err(|e| format!("Pfad zur Anwendung konnte nicht ermittelt werden: {e}"))?;
    let exe_str = exe.to_string_lossy();
    let wide_exe: Vec<u16> = exe_str.encode_utf16().chain(std::iter::once(0)).collect();

    let params = args
        .iter()
        .map(|a| quote_win_arg(a))
        .collect::<Vec<_>>()
        .join(" ");
    let wide_params: Vec<u16> = params.encode_utf16().chain(std::iter::once(0)).collect();

    unsafe {
        let res = ShellExecuteW(
            None,
            w!("runas"),
            PCWSTR(wide_exe.as_ptr()),
            if params.is_empty() {
                PCWSTR::null()
            } else {
                PCWSTR(wide_params.as_ptr())
            },
            PCWSTR::null(),
            SW_SHOWNORMAL,
        );
        if (res.0 as isize) > 32 {
            Ok(())
        } else {
            Err("Administrator-Neustart abgebrochen oder fehlgeschlagen.".into())
        }
    }
}

#[cfg(not(windows))]
pub fn restart_as_admin() -> Result<(), String> {
    Err("Nur unter Windows unterstützt.".into())
}

#[cfg(not(windows))]
pub fn restart_as_admin_with_args(_args: &[String]) -> Result<(), String> {
    Err("Nur unter Windows unterstützt.".into())
}

#[cfg(windows)]
fn query_process_image_path(handle: windows::Win32::Foundation::HANDLE) -> Option<String> {
    use windows::core::PWSTR;
    use windows::Win32::System::Threading::{QueryFullProcessImageNameW, PROCESS_NAME_WIN32};

    unsafe {
        let mut buf = vec![0u16; 1024];
        let mut len = buf.len() as u32;
        if QueryFullProcessImageNameW(
            handle,
            PROCESS_NAME_WIN32,
            PWSTR(buf.as_mut_ptr()),
            &mut len,
        )
        .is_ok()
            && len > 0
        {
            let s = String::from_utf16_lossy(&buf[..len as usize])
                .trim()
                .to_string();
            if !s.is_empty() {
                return Some(s);
            }
        }
        None
    }
}

#[cfg(windows)]
fn query_process_command_line(handle: windows::Win32::Foundation::HANDLE) -> Option<String> {
    use std::ffi::c_void;
    use windows::core::{s, w};
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::System::LibraryLoader::{GetModuleHandleW, GetProcAddress};

    #[repr(C)]
    struct UnicodeString {
        length: u16,
        max_length: u16,
        buffer: *const u16,
    }

    type NtQueryInformationProcessFn =
        unsafe extern "system" fn(HANDLE, u32, *mut c_void, u32, *mut u32) -> i32;

    const PROCESS_COMMAND_LINE_INFORMATION: u32 = 60;

    unsafe {
        let ntdll = GetModuleHandleW(w!("ntdll.dll")).ok()?;
        let proc_ptr = GetProcAddress(ntdll, s!("NtQueryInformationProcess"))?;
        let nt_query: NtQueryInformationProcessFn = std::mem::transmute(proc_ptr);

        let mut needed: u32 = 0;
        let _ = nt_query(
            handle,
            PROCESS_COMMAND_LINE_INFORMATION,
            std::ptr::null_mut(),
            0,
            &mut needed,
        );
        if needed < std::mem::size_of::<UnicodeString>() as u32 || needed > 1024 * 1024 {
            return None;
        }
        let words = (needed as usize).div_ceil(std::mem::size_of::<u64>()) + 8;
        let mut buf = vec![0u64; words];
        let cap_bytes = buf.len() * std::mem::size_of::<u64>();
        let mut ret_len: u32 = 0;
        let status = nt_query(
            handle,
            PROCESS_COMMAND_LINE_INFORMATION,
            buf.as_mut_ptr() as *mut c_void,
            cap_bytes as u32,
            &mut ret_len,
        );
        if status < 0 {
            return None;
        }

        let us = std::ptr::read_unaligned(buf.as_ptr() as *const UnicodeString);
        if us.length == 0 || us.buffer.is_null() {
            return None;
        }
        let buf_start = buf.as_ptr() as usize;
        let buf_end = buf_start + cap_bytes;
        let str_addr = us.buffer as usize;
        let byte_len = (us.length as usize) & !1;
        if str_addr < buf_start || str_addr.checked_add(byte_len).is_none_or(|e| e > buf_end) {
            return None;
        }
        let u16_len = byte_len / 2;
        let mut units = Vec::with_capacity(u16_len);
        for i in 0..u16_len {
            units.push(us.buffer.add(i).read_unaligned());
        }
        let s = String::from_utf16_lossy(&units).trim().to_string();
        if s.is_empty() {
            None
        } else {
            Some(s)
        }
    }
}

#[cfg(windows)]
fn is_handle_elevated(handle: windows::Win32::Foundation::HANDLE) -> bool {
    use std::ffi::c_void;
    use windows::Win32::Foundation::{CloseHandle, HANDLE};
    use windows::Win32::Security::{
        GetTokenInformation, TokenElevation, TOKEN_ELEVATION, TOKEN_QUERY,
    };
    use windows::Win32::System::Threading::OpenProcessToken;

    unsafe {
        let mut token = HANDLE::default();
        if OpenProcessToken(handle, TOKEN_QUERY, &mut token).is_err() {
            return false;
        }
        let mut elevation = TOKEN_ELEVATION::default();
        let mut ret_len: u32 = 0;
        let ok = GetTokenInformation(
            token,
            TokenElevation,
            Some(&mut elevation as *mut _ as *mut c_void),
            std::mem::size_of::<TOKEN_ELEVATION>() as u32,
            &mut ret_len,
        )
        .is_ok();
        let _ = CloseHandle(token);
        ok && elevation.TokenIsElevated != 0
    }
}

#[cfg(windows)]
pub fn restart_process(pid: u32) -> Result<u32, String> {
    use windows::core::{PCWSTR, PWSTR};
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::{
        CreateProcessW, OpenProcess, TerminateProcess, WaitForSingleObject, PROCESS_CREATION_FLAGS,
        PROCESS_INFORMATION, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
        PROCESS_TERMINATE, STARTUPINFOW,
    };

    guard_modifiable_pid(pid, true)?;

    unsafe {
        let handle = OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | PROCESS_SYNCHRONIZE,
            false,
            pid,
        )
        .map_err(|e| format!("Zugriff auf Prozess {pid} verweigert: {e}"))?;

        // Read verified executable path, raw Windows command line, and elevation status
        // directly from the live target process before terminating it (never trust IPC strings).
        let Some(exe_path) = query_process_image_path(handle) else {
            let _ = CloseHandle(handle);
            return Err(
                "Ausführbarer Pfad des Zielprozesses konnte nicht ermittelt werden.".into(),
            );
        };
        let raw_cmd = query_process_command_line(handle);
        let target_was_elevated = is_handle_elevated(handle);

        let term_res = TerminateProcess(handle, 1);
        if term_res.is_ok() {
            let _ = WaitForSingleObject(handle, 500);
        }
        let _ = CloseHandle(handle);
        term_res.map_err(|e| format!("Beenden von Prozess {pid} fehlgeschlagen: {e}"))?;

        let launch_cmd = raw_cmd.unwrap_or_else(|| quote_win_arg(&exe_path));

        // If Spektr runs as Administrator but the restarted app was a normal user process,
        // relaunch it de-elevated using the desktop shell token so apps/browsers/games
        // never silently inherit Administrator privileges.
        if is_elevated() && !target_was_elevated {
            if let Ok(new_pid) = spawn_deelevated_process(Some(&exe_path), &launch_cmd) {
                return Ok(new_pid);
            }
        }

        let exe_wide: Vec<u16> = exe_path.encode_utf16().chain(std::iter::once(0)).collect();
        let mut cmd_wide: Vec<u16> = launch_cmd
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();

        let si = STARTUPINFOW {
            cb: std::mem::size_of::<STARTUPINFOW>() as u32,
            ..Default::default()
        };
        let mut pi = PROCESS_INFORMATION::default();

        CreateProcessW(
            PCWSTR(exe_wide.as_ptr()),
            Some(PWSTR(cmd_wide.as_mut_ptr())),
            None,
            None,
            false,
            PROCESS_CREATION_FLAGS(0),
            None,
            PCWSTR::null(),
            &si,
            &mut pi,
        )
        .map_err(|e| format!("Neustart fehlgeschlagen: {e}"))?;

        let new_pid = pi.dwProcessId;
        let _ = CloseHandle(pi.hThread);
        let _ = CloseHandle(pi.hProcess);
        Ok(new_pid)
    }
}

#[cfg(not(windows))]
pub fn restart_process(_pid: u32) -> Result<u32, String> {
    Err("Nur unter Windows unterstützt.".into())
}

#[cfg(windows)]
pub fn trim_working_set(pid: u32) -> Result<u64, String> {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::ProcessStatus::{
        K32EmptyWorkingSet, K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS,
    };
    use windows::Win32::System::Threading::{
        OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SET_QUOTA,
    };

    unsafe {
        let handle = OpenProcess(
            PROCESS_SET_QUOTA | PROCESS_QUERY_LIMITED_INFORMATION,
            false,
            pid,
        )
        .map_err(|e| format!("Zugriff auf Prozess {pid} verweigert: {e}"))?;

        let mut before_pmc = PROCESS_MEMORY_COUNTERS {
            cb: std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32,
            ..Default::default()
        };
        let before_ok = K32GetProcessMemoryInfo(handle, &mut before_pmc, before_pmc.cb).as_bool();
        let before = if before_ok {
            before_pmc.WorkingSetSize as u64
        } else {
            0
        };

        let trimmed = K32EmptyWorkingSet(handle).as_bool();
        if !trimmed {
            let _ = CloseHandle(handle);
            return Err(format!(
                "Working-Set für PID {pid} konnte nicht getrimmt werden."
            ));
        }

        let mut after_pmc = PROCESS_MEMORY_COUNTERS {
            cb: std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32,
            ..Default::default()
        };
        let after_ok = K32GetProcessMemoryInfo(handle, &mut after_pmc, after_pmc.cb).as_bool();
        let after = if after_ok {
            after_pmc.WorkingSetSize as u64
        } else {
            before
        };

        let _ = CloseHandle(handle);
        Ok(before.saturating_sub(after))
    }
}

#[cfg(not(windows))]
pub fn trim_working_set(_pid: u32) -> Result<u64, String> {
    Err("Nur unter Windows unterstützt.".into())
}

#[cfg(windows)]
fn resolve_executable_path(program: &str) -> Option<String> {
    use windows::core::{w, PCWSTR};
    use windows::Win32::Storage::FileSystem::SearchPathW;

    let path = std::path::Path::new(program);
    if path.is_file() {
        let lower = program.to_lowercase();
        if lower.ends_with(".exe") || lower.ends_with(".com") {
            return Some(program.to_string());
        }
        return None;
    }

    let wide_prog: Vec<u16> = program.encode_utf16().chain(std::iter::once(0)).collect();
    let mut out = [0u16; 1024];
    let len = unsafe {
        SearchPathW(
            PCWSTR::null(),
            PCWSTR(wide_prog.as_ptr()),
            w!(".exe"),
            Some(&mut out),
            None,
        )
    } as usize;
    if len > 0 && len < out.len() {
        let found = String::from_utf16_lossy(&out[..len]);
        if found.to_lowercase().ends_with(".exe") {
            return Some(found);
        }
    }
    None
}

pub fn split_command_line(command: &str) -> (&str, &str) {
    let trimmed = command.trim();
    if let Some(rest) = trimmed.strip_prefix('"') {
        if let Some(end_quote) = rest.find('"') {
            (&rest[..end_quote], rest[end_quote + 1..].trim())
        } else {
            (rest, "")
        }
    } else if std::path::Path::new(trimmed).is_file() {
        // Handle unquoted full file paths that contain spaces (e.g. C:\Program Files\App\app.exe)
        (trimmed, "")
    } else if let Some(idx) = trimmed.find(char::is_whitespace) {
        (&trimmed[..idx], trimmed[idx..].trim())
    } else {
        (trimmed, "")
    }
}

#[cfg(windows)]
pub fn run_new_task(command: &str) -> Result<(), String> {
    use windows::core::{w, PCWSTR};
    use windows::Win32::UI::Shell::ShellExecuteW;
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    let trimmed = command.trim();
    if trimmed.is_empty() {
        return Err("Bitte gib einen Befehl oder Dateipfad ein.".into());
    }

    let (program, args) = split_command_line(trimmed);

    if program.is_empty() {
        return Err("Ungültiger Befehl.".into());
    }

    // When Spektr is running elevated, avoid silently granting Administrator privileges
    // to user-launched applications by spawning via the desktop shell's medium-integrity token.
    if is_elevated() {
        if let Some(exe_path) = resolve_executable_path(program) {
            let cmd_line = if args.is_empty() {
                quote_win_arg(&exe_path)
            } else {
                format!("{} {args}", quote_win_arg(&exe_path))
            };
            if spawn_deelevated_process(Some(&exe_path), &cmd_line).is_ok() {
                return Ok(());
            }
        } else if args.is_empty() {
            let explorer = windows_exe("explorer.exe");
            let exp_str = explorer.to_string_lossy().to_string();
            let cmd_line = format!("{} {}", quote_win_arg(&exp_str), quote_win_arg(program));
            if spawn_deelevated_process(Some(&exp_str), &cmd_line).is_ok() {
                return Ok(());
            }
        }
    }

    let prog_wide: Vec<u16> = program.encode_utf16().chain(std::iter::once(0)).collect();
    let args_wide: Option<Vec<u16>> = if args.is_empty() {
        None
    } else {
        Some(args.encode_utf16().chain(std::iter::once(0)).collect())
    };

    unsafe {
        let res = ShellExecuteW(
            None,
            w!("open"),
            PCWSTR(prog_wide.as_ptr()),
            args_wide
                .as_ref()
                .map(|w| PCWSTR(w.as_ptr()))
                .unwrap_or(PCWSTR::null()),
            PCWSTR::null(),
            SW_SHOWNORMAL,
        );
        if (res.0 as isize) > 32 {
            Ok(())
        } else {
            Err(format!(
                "Aufgabe '{program}' konnte nicht gestartet werden (Code {}).",
                res.0 as isize
            ))
        }
    }
}

#[cfg(not(windows))]
pub fn run_new_task(_command: &str) -> Result<(), String> {
    Err("Nur unter Windows unterstützt.".into())
}

/// Strictly scheme-restricted external URL opener (`https://` / `http://` only).
#[cfg(windows)]
pub fn open_external_url(url: &str) -> Result<(), String> {
    use windows::core::{w, PCWSTR};
    use windows::Win32::UI::Shell::ShellExecuteW;
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    let trimmed = url.trim();
    if !(trimmed.starts_with("https://") || trimmed.starts_with("http://")) {
        return Err("Nur http://- und https://-URLs sind erlaubt.".into());
    }
    if trimmed
        .chars()
        .any(|c| c.is_whitespace() || c.is_control() || c == '"')
    {
        return Err("Ungültige Zeichen in der URL.".into());
    }

    if is_elevated() {
        let explorer = windows_exe("explorer.exe");
        let exp_str = explorer.to_string_lossy().to_string();
        let cmd_line = format!("{} {}", quote_win_arg(&exp_str), quote_win_arg(trimmed));
        if spawn_deelevated_process(Some(&exp_str), &cmd_line).is_ok() {
            return Ok(());
        }
    }

    let wide: Vec<u16> = trimmed.encode_utf16().chain(std::iter::once(0)).collect();
    unsafe {
        let res = ShellExecuteW(
            None,
            w!("open"),
            PCWSTR(wide.as_ptr()),
            PCWSTR::null(),
            PCWSTR::null(),
            SW_SHOWNORMAL,
        );
        if (res.0 as isize) > 32 {
            Ok(())
        } else {
            Err(format!(
                "URL konnte nicht geöffnet werden (Code {}).",
                res.0 as isize
            ))
        }
    }
}

#[cfg(not(windows))]
pub fn open_external_url(_url: &str) -> Result<(), String> {
    Err("Nur unter Windows unterstützt.".into())
}

// ============================================================================
// CPU Affinity & P-/E-Core Topology
// ============================================================================
#[cfg(windows)]
fn cached_cpu_topology() -> &'static (Vec<crate::models::CpuCoreInfo>, bool) {
    use std::sync::OnceLock;
    use windows::Win32::Foundation::{GetLastError, ERROR_INSUFFICIENT_BUFFER};
    use windows::Win32::System::SystemInformation::{
        GetLogicalProcessorInformationEx, RelationProcessorCore, LOGICAL_PROCESSOR_RELATIONSHIP,
        PROCESSOR_RELATIONSHIP, SYSTEM_LOGICAL_PROCESSOR_INFORMATION_EX,
    };

    static TOPOLOGY: OnceLock<(Vec<crate::models::CpuCoreInfo>, bool)> = OnceLock::new();
    TOPOLOGY.get_or_init(|| {
        let mut cores = Vec::new();
        unsafe {
            let mut len: u32 = 0;
            let _ = GetLogicalProcessorInformationEx(RelationProcessorCore, None, &mut len);
            let mut buf: Vec<u64> = Vec::new();
            let mut ok = false;
            for _ in 0..4 {
                if len == 0 {
                    break;
                }
                let words = (len as usize).div_ceil(std::mem::size_of::<u64>());
                buf.resize(words, 0);
                let mut cap = (buf.len() * std::mem::size_of::<u64>()) as u32;
                if GetLogicalProcessorInformationEx(
                    RelationProcessorCore,
                    Some(buf.as_mut_ptr() as *mut SYSTEM_LOGICAL_PROCESSOR_INFORMATION_EX),
                    &mut cap,
                )
                .is_ok()
                {
                    len = cap;
                    ok = true;
                    break;
                }
                if GetLastError() == ERROR_INSUFFICIENT_BUFFER && cap > 0 {
                    len = cap.saturating_add(256);
                    continue;
                }
                break;
            }

            if ok {
                let mut offset = 0usize;
                let mut physical_id = 0u32;
                let total_len = (len as usize).min(buf.len() * std::mem::size_of::<u64>());
                let base = buf.as_ptr() as *const u8;
                let min_proc_entry = 8 + std::mem::size_of::<PROCESSOR_RELATIONSHIP>();

                while offset.saturating_add(8) <= total_len {
                    let ptr = base.add(offset);
                    let relationship =
                        std::ptr::read_unaligned(ptr as *const LOGICAL_PROCESSOR_RELATIONSHIP);
                    let entry_size = std::ptr::read_unaligned(ptr.add(4) as *const u32) as usize;
                    if entry_size < 8 || offset.saturating_add(entry_size) > total_len {
                        break;
                    }
                    if relationship == RelationProcessorCore && entry_size >= min_proc_entry {
                        let proc_rel =
                            std::ptr::read_unaligned(ptr.add(8) as *const PROCESSOR_RELATIONSHIP);
                        let eff = proc_rel.EfficiencyClass;
                        if proc_rel.GroupCount > 0 {
                            let group = proc_rel.GroupMask[0];
                            // Group 0 covers logical processors 0..63 (ProcessAffinityMask)
                            if group.Group == 0 {
                                let mask = group.Mask as u64;
                                for bit in 0..64u32 {
                                    if (mask & (1u64 << bit)) != 0 {
                                        cores.push(crate::models::CpuCoreInfo {
                                            index: bit,
                                            core_id: physical_id,
                                            efficiency_class: eff,
                                            is_p_core: true,
                                        });
                                    }
                                }
                            }
                        }
                        physical_id += 1;
                    }
                    offset = offset.saturating_add(entry_size);
                }
            }
        }

        cores.sort_by_key(|c| c.index);
        let min_eff = cores.iter().map(|c| c.efficiency_class).min().unwrap_or(0);
        let max_eff = cores.iter().map(|c| c.efficiency_class).max().unwrap_or(0);
        let has_hybrid = max_eff > min_eff;
        if has_hybrid {
            for c in &mut cores {
                c.is_p_core = c.efficiency_class == max_eff;
            }
        }
        (cores, has_hybrid)
    })
}

#[cfg(windows)]
pub fn get_process_affinity(pid: u32) -> Result<crate::models::ProcessAffinityInfo, String> {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::{
        GetProcessAffinityMask, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    let (cores, has_hybrid) = cached_cpu_topology();

    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
            .map_err(|e| format!("Zugriff auf Prozess {pid} verweigert: {e}"))?;
        let mut proc_mask: usize = 0;
        let mut sys_mask: usize = 0;
        let res = GetProcessAffinityMask(handle, &mut proc_mask, &mut sys_mask);
        let _ = CloseHandle(handle);
        res.map_err(|e| format!("Affinität für PID {pid} konnte nicht gelesen werden: {e}"))?;

        Ok(crate::models::ProcessAffinityInfo {
            pid,
            process_mask: proc_mask as u64,
            system_mask: sys_mask as u64,
            cores: cores.clone(),
            has_hybrid_cores: *has_hybrid,
        })
    }
}

#[cfg(not(windows))]
pub fn get_process_affinity(pid: u32) -> Result<crate::models::ProcessAffinityInfo, String> {
    Ok(crate::models::ProcessAffinityInfo {
        pid,
        process_mask: 1,
        system_mask: 1,
        cores: Vec::new(),
        has_hybrid_cores: false,
    })
}

#[cfg(windows)]
pub fn set_process_affinity(pid: u32, mask: u64) -> Result<(), String> {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::{
        OpenProcess, SetProcessAffinityMask, PROCESS_SET_INFORMATION,
    };

    guard_modifiable_pid(pid, false)?;

    if mask == 0 {
        return Err("Mindestens ein CPU-Kern muss ausgewählt bleiben.".into());
    }

    unsafe {
        let handle = OpenProcess(PROCESS_SET_INFORMATION, false, pid)
            .map_err(|e| format!("Zugriff auf Prozess {pid} verweigert: {e}"))?;
        let res = SetProcessAffinityMask(handle, mask as usize);
        let _ = CloseHandle(handle);
        res.map_err(|e| format!("CPU-Affinität für PID {pid} konnte nicht gesetzt werden: {e}"))
    }
}

#[cfg(not(windows))]
pub fn set_process_affinity(_pid: u32, _mask: u64) -> Result<(), String> {
    Err("Nur unter Windows unterstützt.".into())
}

// ============================================================================
// Window Picker ("Crosshair") — zero idle cost after completion
// ============================================================================
#[cfg(windows)]
pub fn pick_window_pid_blocking() -> Result<Option<u32>, String> {
    use std::time::Duration;
    use windows::Win32::Foundation::POINT;
    use windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_ESCAPE, VK_LBUTTON};
    use windows::Win32::UI::WindowsAndMessaging::{
        GetAncestor, GetCursorPos, GetWindowThreadProcessId, WindowFromPoint, GA_ROOT,
    };

    let self_pid = std::process::id();

    unsafe {
        // Wait briefly until the initial mouse click (on the picker button) is released
        for _ in 0..50 {
            if (GetAsyncKeyState(VK_LBUTTON.0 as i32) as u16 & 0x8000) == 0 {
                break;
            }
            std::thread::sleep(Duration::from_millis(30));
        }

        // Poll at 40ms intervals for up to 30 seconds
        for _ in 0..750 {
            if (GetAsyncKeyState(VK_ESCAPE.0 as i32) as u16 & 0x8000) != 0 {
                return Ok(None);
            }

            if (GetAsyncKeyState(VK_LBUTTON.0 as i32) as u16 & 0x8000) != 0 {
                let mut pt = POINT::default();
                if GetCursorPos(&mut pt).is_ok() {
                    let hwnd = WindowFromPoint(pt);
                    if !hwnd.is_invalid() {
                        let root = GetAncestor(hwnd, GA_ROOT);
                        let target = if root.is_invalid() { hwnd } else { root };
                        let mut pid: u32 = 0;
                        let _ = GetWindowThreadProcessId(target, Some(&mut pid));
                        if pid != 0 && pid != self_pid {
                            return Ok(Some(pid));
                        }
                    }
                }
                // Wait for button release before retrying if user clicked Spektr itself
                for _ in 0..40 {
                    if (GetAsyncKeyState(VK_LBUTTON.0 as i32) as u16 & 0x8000) == 0 {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(25));
                }
            }

            std::thread::sleep(Duration::from_millis(40));
        }
    }

    Ok(None)
}

#[cfg(not(windows))]
pub fn pick_window_pid_blocking() -> Result<Option<u32>, String> {
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quote_win_arg_handles_spaces_quotes_and_trailing_backslashes() {
        assert_eq!(quote_win_arg("simple"), "simple");
        assert_eq!(quote_win_arg(""), "\"\"");
        assert_eq!(quote_win_arg("hello world"), "\"hello world\"");
        assert_eq!(
            quote_win_arg(r"C:\Program Files\"),
            r#""C:\Program Files\\""#
        );
        assert_eq!(quote_win_arg(r#"a\"b"#), r#""a\\\"b""#);
        assert_eq!(quote_win_arg("tab\there"), "\"tab\there\"");
    }

    #[test]
    fn split_command_line_handles_quoted_and_unquoted_commands() {
        assert_eq!(
            split_command_line(r#""C:\Program Files\App\app.exe" --flag 1"#),
            (r"C:\Program Files\App\app.exe", "--flag 1")
        );
        assert_eq!(
            split_command_line("notepad foo.txt"),
            ("notepad", "foo.txt")
        );
        assert_eq!(split_command_line("wt"), ("wt", ""));
    }

    #[cfg(windows)]
    #[test]
    fn guard_modifiable_pid_blocks_system_and_self() {
        assert!(guard_modifiable_pid(0, false).is_err());
        assert!(guard_modifiable_pid(4, false).is_err());
        assert!(guard_modifiable_pid(std::process::id(), false).is_err());
    }

    #[cfg(windows)]
    #[test]
    fn open_external_url_rejects_non_http_schemes_and_injection() {
        assert!(open_external_url("file:///C:/Windows/win.ini").is_err());
        assert!(open_external_url("javascript:alert(1)").is_err());
        assert!(open_external_url("https://example.com/a b").is_err());
        assert!(open_external_url("https://example.com/\"bad").is_err());
    }
}
