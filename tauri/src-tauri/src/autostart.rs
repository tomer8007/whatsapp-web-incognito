//! Port of the autostart helpers in `app/electron/desktop-integration.js`.
//!
//! The tray menu toggles "start on login" by writing an XDG autostart entry.
//! These are the pure path/file parts, so they can be tested without a desktop
//! session. Semantics match the JS exactly: an empty `XDG_CONFIG_HOME` falls
//! back like a falsy JS value, `--hidden` is appended only when the exec
//! command lacks it, and removing an already-absent file is a success.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

fn non_empty(value: Option<&String>) -> Option<&str> {
    value.map(String::as_str).filter(|v| !v.is_empty())
}

/// `os.homedir()`: `HOME` from the given env first (so tests can pin it), then
/// the real process environment.
fn home_dir(env: &HashMap<String, String>) -> Option<PathBuf> {
    if let Some(home) = non_empty(env.get("HOME")) {
        return Some(PathBuf::from(home));
    }
    std::env::var_os("HOME")
        .filter(|home| !home.is_empty())
        .map(PathBuf::from)
}

/// Where this user's autostart entry lives. Port of `autostartFilePath`.
///
/// `XDG_CONFIG_HOME` is read from `env`; when unset or empty the base is
/// `$HOME/.config`. If no home can be found at all the returned path is
/// relative (`autostart/waincognito.desktop`), which matches JS only in that
/// it never throws.
pub fn autostart_file_path(env: &HashMap<String, String>) -> PathBuf {
    let config_home = match non_empty(env.get("XDG_CONFIG_HOME")) {
        Some(xdg) => PathBuf::from(xdg),
        None => home_dir(env)
            .map(|home| home.join(".config"))
            .unwrap_or_default(),
    };
    config_home
        .join("autostart")
        .join("waincognito.desktop")
}

/// XDG autostart entry. `exec_cmd` is expected to be shell-quoted already.
pub fn build_desktop_entry(exec_cmd: &str) -> String {
    let full_exec = if exec_cmd.contains("--hidden") {
        exec_cmd.to_string()
    } else {
        format!("{exec_cmd} --hidden")
    };
    let lines = [
        "[Desktop Entry]".to_string(),
        "Type=Application".to_string(),
        "Version=1.0".to_string(),
        "Name=Whatsapp Incognito".to_string(),
        "Comment=Whatsapp Incognito — starts on login when enabled in the tray menu".to_string(),
        format!("Exec={full_exec}"),
        "Icon=waincognito".to_string(),
        "Terminal=false".to_string(),
        "Categories=Network;InstantMessaging;".to_string(),
        "X-GNOME-Autostart-enabled=true".to_string(),
        String::new(),
    ];
    lines.join("\n")
}

/// Write (`mkdir -p` + write) the autostart file. Returns true on success.
pub fn write_autostart_file(file: &Path, content: &str) -> bool {
    if let Some(parent) = file.parent() {
        if !parent.as_os_str().is_empty() && fs::create_dir_all(parent).is_err() {
            return false;
        }
    }
    fs::write(file, content).is_ok()
}

/// Remove the autostart file. Returns true when nothing remains (including
/// when it was already absent).
pub fn remove_autostart_file(file: &Path) -> bool {
    match fs::remove_file(file) {
        Ok(()) => true,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => true,
        Err(_) => false,
    }
}

/// Quote one executable path for a desktop entry `Exec=` line.
///
/// Desktop entries are not shell scripts, but the field is whitespace-separated with
/// its own quoting rules; a path with spaces must be double-quoted. Plain paths stay
/// unquoted so the entry stays readable.
pub fn shell_quote(value: &str) -> String {
    let plain = !value.is_empty()
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '.' | '_' | '-' | ':' | '+'));
    if plain {
        value.to_string()
    } else {
        format!(
            "\"{}\"",
            value
                .replace('\\', "\\\\")
                .replace('"', "\\\"")
                .replace('$', "\\$")
                .replace('`', "\\`")
        )
    }
}

/// Bring the entry at `file` to the wanted state. Returns whether it holds.
pub fn sync(file: &Path, enabled: bool, exec_cmd: &str) -> bool {
    if enabled {
        write_autostart_file(file, &build_desktop_entry(exec_cmd))
    } else {
        remove_autostart_file(file)
    }
}

/// The executable a login entry should launch.
///
/// Under an AppImage `current_exe()` is the ephemeral mount path
/// (`/tmp/.mount_*`), which no longer exists after the app exits, so the
/// `APPIMAGE` environment variable (the real file) wins when present.
/// `appimage` is passed in rather than read here so the choice is testable.
pub fn exec_command(appimage: Option<&str>, current_exe: Option<&str>) -> String {
    if let Some(appimage) = appimage.filter(|v| !v.is_empty()) {
        return shell_quote(appimage);
    }
    shell_quote(current_exe.unwrap_or("waincognito"))
}

/// Windows login entry location (the per-user Run key).
pub const WINDOWS_RUN_KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
pub const WINDOWS_RUN_VALUE: &str = "WAIncognito";

/// `reg.exe` arguments for enabling or disabling the Windows login entry.
///
/// `command` is the already-quoted executable (the caller adds `--hidden`).
/// Pure so the exact arguments are tested on every platform.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub fn windows_run_args(enabled: bool, command: &str) -> Vec<String> {
    if enabled {
        [
            "add",
            WINDOWS_RUN_KEY,
            "/v",
            WINDOWS_RUN_VALUE,
            "/t",
            "REG_SZ",
            "/d",
            command,
            "/f",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect()
    } else {
        ["delete", WINDOWS_RUN_KEY, "/v", WINDOWS_RUN_VALUE, "/f"]
            .iter()
            .map(|s| s.to_string())
            .collect()
    }
}

#[cfg(target_os = "windows")]
fn apply_windows(enabled: bool, command: &str) -> bool {
    let command = if command.contains("--hidden") {
        command.to_string()
    } else {
        format!("{command} --hidden")
    };
    match std::process::Command::new("reg")
        .args(windows_run_args(enabled, &command))
        .status()
    {
        // Deleting an absent value exits non-zero; disabling succeeded anyway.
        Ok(status) => status.success() || !enabled,
        Err(_) => false,
    }
}

/// Apply the persisted `autostart` pref to the real login mechanism.
///
/// Linux/macOS: an XDG desktop entry (macOS ignores it today - a LaunchAgent is
/// still missing). Windows: the per-user Run key. Best effort by design: a
/// read-only home directory must not stop the app from starting.
pub fn apply(enabled: bool) -> bool {
    let appimage = std::env::var("APPIMAGE").ok();
    let exe = std::env::current_exe()
        .map(|p| p.to_string_lossy().into_owned())
        .ok();
    let cmd = exec_command(appimage.as_deref(), exe.as_deref());

    #[cfg(target_os = "windows")]
    {
        let ok = apply_windows(enabled, &cmd);
        if !ok {
            eprintln!("[wai] could not update the Windows login entry");
        }
        return ok;
    }

    #[cfg(not(target_os = "windows"))]
    {
        let env: HashMap<String, String> = std::env::vars().collect();
        let file = autostart_file_path(&env);
        let ok = sync(&file, enabled, &cmd);
        if !ok {
            eprintln!("[wai] could not update autostart entry at {}", file.display());
        }
        ok
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "wai-autostart-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn env(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    // ------------------------------------------------------------------ path

    #[test]
    fn xdg_config_home_is_honoured() {
        let p = autostart_file_path(&env(&[("XDG_CONFIG_HOME", "/tmp/wai-test-config")]));
        assert_eq!(
            p,
            PathBuf::from("/tmp/wai-test-config/autostart/waincognito.desktop")
        );
    }

    #[test]
    fn xdg_config_home_wins_over_home() {
        let p = autostart_file_path(&env(&[
            ("XDG_CONFIG_HOME", "/xdg"),
            ("HOME", "/home/tester"),
        ]));
        assert_eq!(p, PathBuf::from("/xdg/autostart/waincognito.desktop"));
    }

    #[test]
    fn fallback_is_home_config_when_xdg_is_unset() {
        let p = autostart_file_path(&env(&[("HOME", "/home/tester")]));
        assert_eq!(
            p,
            PathBuf::from("/home/tester/.config/autostart/waincognito.desktop")
        );
    }

    #[test]
    fn empty_xdg_config_home_falls_back_like_js_truthiness() {
        // JS: `(e && e.XDG_CONFIG_HOME) || path.join(homedir, '.config')`.
        let p = autostart_file_path(&env(&[
            ("XDG_CONFIG_HOME", ""),
            ("HOME", "/home/tester"),
        ]));
        assert_eq!(
            p,
            PathBuf::from("/home/tester/.config/autostart/waincognito.desktop")
        );
    }

    #[test]
    fn empty_env_uses_the_process_home() {
        let p = autostart_file_path(&HashMap::new());
        if let Some(home) = std::env::var_os("HOME").filter(|h| !h.is_empty()) {
            assert_eq!(
                p,
                PathBuf::from(home).join(".config/autostart/waincognito.desktop")
            );
        }
        assert!(p.ends_with("autostart/waincognito.desktop"));
    }

    // ---------------------------------------------------------- desktop entry

    #[test]
    fn desktop_entry_contents_are_exact() {
        let entry = build_desktop_entry("/opt/WAIncognito.AppImage");
        let expected = concat!(
            "[Desktop Entry]\n",
            "Type=Application\n",
            "Version=1.0\n",
            "Name=Whatsapp Incognito\n",
            "Comment=Whatsapp Incognito — starts on login when enabled in the tray menu\n",
            "Exec=/opt/WAIncognito.AppImage --hidden\n",
            "Icon=waincognito\n",
            "Terminal=false\n",
            "Categories=Network;InstantMessaging;\n",
            "X-GNOME-Autostart-enabled=true\n",
        );
        assert_eq!(entry, expected);
    }

    #[test]
    fn hidden_flag_is_appended_exactly_once_when_missing() {
        let entry = build_desktop_entry("/opt/WAIncognito.AppImage");
        assert!(entry.contains("Exec=/opt/WAIncognito.AppImage --hidden\n"));
        assert_eq!(entry.matches("--hidden").count(), 1);
    }

    #[test]
    fn hidden_flag_is_not_duplicated_when_present() {
        let entry = build_desktop_entry("/opt/WAIncognito.AppImage --hidden");
        assert!(entry.contains("Exec=/opt/WAIncognito.AppImage --hidden\n"));
        assert_eq!(entry.matches("--hidden").count(), 1);
    }

    #[test]
    fn exec_command_keeps_quotes_and_spaces() {
        let cmd = "\"/opt/My Apps/WA Incognito.AppImage\" --hidden";
        let entry = build_desktop_entry(cmd);
        assert!(entry.contains(&format!("Exec={cmd}\n")));
        assert_eq!(entry.matches("--hidden").count(), 1);
    }

    // ------------------------------------------------------------- file ops

    #[test]
    fn write_creates_parent_directories() {
        let dir = temp_dir("write");
        let file = dir.join("nested").join("autostart").join("waincognito.desktop");
        assert!(!file.parent().unwrap().exists());
        let content = build_desktop_entry("/x");
        assert!(write_autostart_file(&file, &content));
        assert!(file.parent().unwrap().is_dir());
        assert_eq!(fs::read_to_string(&file).unwrap(), content);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn write_then_remove_round_trips() {
        let dir = temp_dir("roundtrip");
        let file = dir.join("autostart").join("waincognito.desktop");
        assert!(write_autostart_file(&file, "[Desktop Entry]\n"));
        assert!(file.exists());
        assert!(remove_autostart_file(&file));
        assert!(!file.exists());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn remove_is_true_when_absent() {
        let dir = temp_dir("remove");
        let file = dir.join("autostart").join("waincognito.desktop");
        assert!(!file.exists());
        assert!(remove_autostart_file(&file)); // absent is success
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn write_reports_failure_instead_of_panicking() {
        let dir = temp_dir("write-fail");
        let blocker = dir.join("not-a-dir");
        fs::write(&blocker, "x").unwrap();
        // Parent "directory" is a regular file, so mkdir -p must fail.
        assert!(!write_autostart_file(&blocker.join("waincognito.desktop"), "x"));
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn shell_quote_leaves_plain_paths_alone_and_quotes_the_rest() {
        assert_eq!(shell_quote("/usr/bin/waincognito"), "/usr/bin/waincognito");
        assert_eq!(shell_quote("/opt/My Apps/WA Incognito"), "\"/opt/My Apps/WA Incognito\"");
        assert_eq!(shell_quote("/opt/a\"b"), "\"/opt/a\\\"b\"");
        assert_eq!(shell_quote("/opt/$HOME`x`"), "\"/opt/\\$HOME\\`x\\`\"");
        assert_eq!(shell_quote(""), "\"\"");
    }

    #[test]
    fn appimage_env_wins_over_the_ephemeral_mount_path() {
        // current_exe() under an AppImage is /tmp/.mount_XXXX/usr/bin/...; the
        // APPIMAGE variable points at the real file the user installed.
        assert_eq!(
            exec_command(Some("/opt/WAIncognito.AppImage"), Some("/tmp/.mount_abc/usr/bin/waincognito")),
            "/opt/WAIncognito.AppImage"
        );
        // Empty APPIMAGE is falsy, exactly like JS.
        assert_eq!(
            exec_command(Some(""), Some("/usr/bin/waincognito")),
            "/usr/bin/waincognito"
        );
        assert_eq!(
            exec_command(None, Some("/usr/bin/waincognito")),
            "/usr/bin/waincognito"
        );
        assert_eq!(exec_command(None, None), "waincognito");
        // Spaces are quoted for the desktop-entry Exec line.
        assert_eq!(
            exec_command(Some("/opt/My Apps/WA Incognito.AppImage"), None),
            "\"/opt/My Apps/WA Incognito.AppImage\""
        );
    }

    #[test]
    fn windows_run_key_arguments_are_exact() {
        let command = "\"C:\\Apps\\waincognito.exe\" --hidden";
        let add = windows_run_args(true, command);
        let expected: Vec<String> = [
            "add",
            WINDOWS_RUN_KEY,
            "/v",
            WINDOWS_RUN_VALUE,
            "/t",
            "REG_SZ",
            "/d",
            command,
            "/f",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();
        assert_eq!(add, expected);

        let del = windows_run_args(false, command);
        let expected: Vec<String> = ["delete", WINDOWS_RUN_KEY, "/v", WINDOWS_RUN_VALUE, "/f"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        assert_eq!(del, expected);
    }

    #[test]
    fn sync_enables_then_disables() {
        let dir = temp_dir("sync");
        let file = dir.join("autostart").join("waincognito.desktop");
        assert!(sync(&file, true, "/opt/WAIncognito"));
        assert!(file.exists());
        assert!(fs::read_to_string(&file).unwrap().contains("Exec=/opt/WAIncognito --hidden"));
        assert!(sync(&file, false, "/opt/WAIncognito"));
        assert!(!file.exists());
        assert!(sync(&file, false, "/opt/WAIncognito")); // absent is success
        let _ = fs::remove_dir_all(dir);
    }
}
