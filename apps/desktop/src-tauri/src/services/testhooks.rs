//! Test hooks for the end-to-end suite. They only exist in debug builds and only act when the
//! corresponding environment variable is set, so a release build can never be redirected.

use std::path::PathBuf;

/// `CONFLUX_E2E_OPEN_EXTERNAL_LOG=<file>`: instead of opening the system browser, append the URL
/// to that file (the E2E suite drives the identity provider itself).
pub fn capture_open_external(url: &str) -> bool {
    #[cfg(debug_assertions)]
    if let Some(file) = std::env::var_os("CONFLUX_E2E_OPEN_EXTERNAL_LOG") {
        use std::io::Write;
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(file) {
            let _ = writeln!(f, "{url}");
        }
        return true;
    }
    let _ = url;
    false
}

/// `CONFLUX_E2E_PICK_FOLDER=<dir>`: the native folder picker returns this folder instead of
/// opening a dialog; an empty value simulates "Cancel".
pub fn picked_folder() -> Option<Option<PathBuf>> {
    #[cfg(debug_assertions)]
    if let Some(value) = std::env::var_os("CONFLUX_E2E_PICK_FOLDER") {
        return Some(if value.is_empty() { None } else { Some(PathBuf::from(value)) });
    }
    None
}

/// `CONFLUX_E2E_INSTANCE=<name>`: a second app instance for multi-device tests. The app is
/// single-instance per identifier (a second launch forwards to the first); this suffixes the
/// identifier, so two test "devices" can run side by side on one computer, each with its own
/// `CONFLUX_DATA_DIR`. Deep links reach the right one when launched with the same variable.
/// Only lowercase letters and digits (1 to 16) are accepted.
pub fn instance_suffix() -> Option<String> {
    #[cfg(debug_assertions)]
    if let Some(value) = std::env::var_os("CONFLUX_E2E_INSTANCE") {
        let value = value.to_string_lossy().into_owned();
        if (1..=16).contains(&value.len()) && value.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit()) {
            return Some(value);
        }
    }
    None
}
