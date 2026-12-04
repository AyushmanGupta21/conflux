//! `wsl:*` channels (port of `ipc/handlers/wsl.ts` and `wsl/wslService.ts`).
//!
//! Probes run `wsl.exe -l -v` (argument array, no window, sanitised env, 5 s timeout). Every
//! failure — WSL missing, not installed, non-Windows host — is the normal "unavailable" state,
//! never an error. `wsl.exe` writes UTF-16LE regardless of the console code page.

use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

use once_cell::sync::Lazy;
use regex::Regex;
use serde::Serialize;
use tokio::process::Command;

use crate::error::IpcError;
use crate::ipc::{Ctx, NoArgs, Registry};
use crate::services::process;

const PROBE_TIMEOUT: Duration = Duration::from_secs(5);

/// Utility distributions container engines install to host their VMs — not user shells.
const INTERNAL_DISTROS: [&str; 4] = ["docker-desktop", "docker-desktop-data", "rancher-desktop", "rancher-desktop-data"];

/// Mirrors `wslDistroSchema`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WslDistro {
    pub name: String,
    pub is_default: bool,
    pub version: i64,
    pub state: &'static str,
}

/// Mirrors `wslStatusSchema`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WslStatus {
    pub is_available: bool,
    pub default_distro: Option<String>,
    pub distros: Vec<WslDistro>,
}

/// UTF-16LE text has a NUL after every ASCII character; UTF-8 (`WSL_UTF8=1`) does not.
pub fn decode_output(bytes: &[u8]) -> String {
    if bytes.len() > 1 && bytes[1] == 0 {
        let units: Vec<u16> = bytes.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
        String::from_utf16_lossy(&units).trim_start_matches('\u{FEFF}').to_string()
    } else {
        String::from_utf8_lossy(bytes).trim_start_matches('\u{FEFF}').to_string()
    }
}

static HEADER: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)^NAME\s+STATE\s+VERSION").expect("valid regex"));

/// Parses `wsl.exe -l -v`: `[*] NAME STATE VERSION` rows, the default marked with `*`.
/// Distro names never contain whitespace, so a row is exactly three columns with a numeric
/// version — which also skips the prose `wsl.exe` prints when no distribution is installed.
pub fn parse_distro_list(raw: &str) -> Vec<WslDistro> {
    let mut distros = Vec::new();
    for line in raw.split('\n').map(|l| l.trim_matches(|c: char| c.is_whitespace() || c == '\0')) {
        if line.is_empty() || HEADER.is_match(line) {
            continue;
        }
        let is_default = line.starts_with('*');
        let columns: Vec<&str> = line.trim_start_matches('*').split_whitespace().collect();
        let [name, state, version] = columns.as_slice() else { continue };
        if version.is_empty() || !version.chars().all(|c| c.is_ascii_digit()) {
            continue;
        }
        distros.push(WslDistro {
            name: (*name).to_string(),
            is_default,
            version: version.parse().unwrap_or(0),
            state: match *state {
                "Running" => "Running",
                "Stopped" => "Stopped",
                _ => "Unknown",
            },
        });
    }
    distros
}

pub fn is_user_distro(distro: &WslDistro) -> bool {
    !INTERNAL_DISTROS.contains(&distro.name.to_ascii_lowercase().as_str())
}

pub fn status_from(distros: Vec<WslDistro>) -> WslStatus {
    if distros.is_empty() {
        return WslStatus { is_available: false, default_distro: None, distros };
    }
    let default_distro = distros.iter().find(|d| d.is_default).or(distros.first()).map(|d| d.name.clone());
    WslStatus { is_available: true, default_distro, distros }
}

fn wsl_exe() -> PathBuf {
    let system_root = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into());
    let path = PathBuf::from(system_root).join("System32").join("wsl.exe");
    if path.is_file() { path } else { PathBuf::from("wsl.exe") }
}

/// Raw stdout of `wsl.exe <args>` (exit status ignored: output is what matters).
async fn run_wsl(args: &[&str]) -> Option<Vec<u8>> {
    let mut cmd = Command::new(wsl_exe());
    cmd.args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    cmd.env_clear().envs(process::sanitized_env(&[]));
    process::no_window(&mut cmd);
    match tokio::time::timeout(PROBE_TIMEOUT, cmd.output()).await {
        Ok(Ok(out)) => Some(out.stdout),
        _ => None,
    }
}

pub async fn list_distributions() -> Vec<WslDistro> {
    if !cfg!(windows) {
        return Vec::new();
    }
    match run_wsl(&["-l", "-v"]).await {
        Some(stdout) => parse_distro_list(&decode_output(&stdout)).into_iter().filter(is_user_distro).collect(),
        None => Vec::new(),
    }
}

pub async fn get_status() -> WslStatus {
    status_from(list_distributions().await)
}

#[derive(Serialize)]
struct StatusResponse {
    status: WslStatus,
}

#[derive(Serialize)]
struct DistrosResponse {
    distros: Vec<WslDistro>,
}

pub fn register(r: &mut Registry) {
    r.add("wsl:getStatus", |_ctx: Ctx, _: NoArgs| async move {
        Ok::<_, IpcError>(StatusResponse { status: get_status().await })
    });
    r.add("wsl:listDistros", |_ctx: Ctx, _: NoArgs| async move {
        Ok::<_, IpcError>(DistrosResponse { distros: list_distributions().await })
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn utf16(s: &str) -> Vec<u8> {
        s.encode_utf16().flat_map(|u| u.to_le_bytes()).collect()
    }

    #[test]
    fn decodes_utf16_and_utf8_output() {
        let text = "  NAME      STATE           VERSION\r\n* Ubuntu    Running         2\r\n";
        assert_eq!(decode_output(&utf16(text)), text);
        assert_eq!(decode_output(text.as_bytes()), text);
        assert_eq!(decode_output(b""), "");
    }

    #[test]
    fn parses_default_and_other_distros() {
        let raw = "  NAME      STATE           VERSION\n* Ubuntu    Running         2\n  Debian    Stopped         1\n";
        assert_eq!(
            parse_distro_list(&decode_output(&utf16(raw))),
            vec![
                WslDistro { name: "Ubuntu".into(), is_default: true, version: 2, state: "Running" },
                WslDistro { name: "Debian".into(), is_default: false, version: 1, state: "Stopped" },
            ]
        );
        assert!(parse_distro_list("").is_empty());
    }

    #[test]
    fn skips_malformed_lines_and_normalises_state() {
        let raw = "NAME STATE VERSION\njustonecolumn\n* Ubuntu Running 2\nArch Installing 2\n";
        assert_eq!(
            parse_distro_list(raw),
            vec![
                WslDistro { name: "Ubuntu".into(), is_default: true, version: 2, state: "Running" },
                WslDistro { name: "Arch".into(), is_default: false, version: 2, state: "Unknown" },
            ]
        );
        let none_installed = "Windows Subsystem for Linux has no installed distributions.\r\n\
            Use 'wsl.exe --list --online' to list available distributions\r\nand 'wsl.exe --install <Distro>' to install.\r\n";
        assert!(parse_distro_list(none_installed).is_empty());
    }

    #[test]
    fn hides_container_engine_distros() {
        let raw = "NAME STATE VERSION\n* Ubuntu-22.04 Running 2\ndocker-desktop Running 2\ndocker-desktop-data Stopped 2\nrancher-desktop Stopped 2\n";
        let names: Vec<_> = parse_distro_list(raw).into_iter().filter(is_user_distro).map(|d| d.name).collect();
        assert_eq!(names, vec!["Ubuntu-22.04"]);
    }

    #[test]
    fn status_falls_back_to_first_distro_and_reports_unavailable_when_empty() {
        let none = status_from(Vec::new());
        assert_eq!(serde_json::to_value(&none).unwrap(), serde_json::json!({ "isAvailable": false, "defaultDistro": null, "distros": [] }));
        let status = status_from(parse_distro_list("NAME STATE VERSION\nUbuntu Running 2\nDebian Stopped 2\n"));
        assert!(status.is_available);
        assert_eq!(status.default_distro.as_deref(), Some("Ubuntu"));
    }

    #[tokio::test]
    async fn live_probe_never_fails() {
        // Whatever this machine has installed, the probe returns a well-formed status.
        let status = get_status().await;
        assert_eq!(status.is_available, !status.distros.is_empty());
        assert!(status.distros.iter().all(is_user_distro));
    }
}
