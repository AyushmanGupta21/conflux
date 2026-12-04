//! `app:exportSupportBundle` (port of `resilience/supportBundle.ts`, TASK-DESKTOP-030).
//!
//! A diagnostic JSON bundle with environment facts, the open workspace's id/name, agent
//! counts, recent crash records and WSL status. It never contains secrets, tokens, file
//! contents or absolute paths: there is no path field at all, every string goes through
//! `redact::sanitize_json`, and the user's home / app-data folders are replaced by
//! placeholders wherever they would otherwise appear (crash messages).

use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::telemetry::{process_memory_mb, recent_crash_events};
use crate::db::now_ms;
use crate::ipc::{Ctx, Registry};
use crate::services::redact::sanitize_json;
use crate::state::Core;

const MAX_CRASH_EVENTS: usize = 20;
const MAX_CRASH_ERROR_CHARS: usize = 300;

fn mb(bytes: u64) -> u64 {
    bytes / (1024 * 1024)
}

fn system_facts() -> Value {
    use sysinfo::System;
    let (total, available) = match System::new() {
        Ok(mut sys) => {
            sys.refresh_memory();
            (mb(sys.total_memory()), mb(sys.available_memory()))
        }
        Err(_) => (0, 0),
    };
    json!({
        "osRelease": System::long_os_version().unwrap_or_default(),
        "osVersion": System::os_version().unwrap_or_default(),
        "cpus": std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1),
        "totalMemoryMb": total,
        "freeMemoryMb": available,
    })
}

/// Replaces `path` (both slash styles, case-insensitive on Windows) with `placeholder`.
fn scrub_path(text: &str, path: &Path, placeholder: &str) -> String {
    let raw = path.to_string_lossy();
    if raw.len() < 3 {
        return text.to_string();
    }
    let mut out = text.to_string();
    for variant in [raw.to_string(), raw.replace('\\', "/"), raw.replace('/', "\\")] {
        let lower = out.to_lowercase();
        let needle = variant.to_lowercase();
        // Case-insensitive only when lowercasing keeps byte offsets aligned.
        if cfg!(windows) && lower.len() == out.len() && needle.len() == variant.len() {
            let mut result = String::with_capacity(out.len());
            let mut last = 0;
            for (i, _) in lower.match_indices(&needle) {
                if out.is_char_boundary(i) && out.is_char_boundary(i + needle.len()) {
                    result.push_str(&out[last..i]);
                    result.push_str(placeholder);
                    last = i + needle.len();
                }
            }
            result.push_str(&out[last..]);
            out = result;
        } else {
            out = out.replace(&variant, placeholder);
        }
    }
    out
}

fn scrub(value: Value, paths: &[(&Path, &str)]) -> Value {
    match value {
        Value::String(s) => Value::String(paths.iter().fold(s, |acc, (p, placeholder)| scrub_path(&acc, p, placeholder))),
        Value::Array(items) => Value::Array(items.into_iter().map(|v| scrub(v, paths)).collect()),
        Value::Object(map) => Value::Object(map.into_iter().map(|(k, v)| (k, scrub(v, paths))).collect()),
        other => other,
    }
}

fn count(core: &Core, sql: &str, project_id: &str) -> i64 {
    core.db.with(|c| c.query_row(sql, [project_id], |r| r.get(0))).unwrap_or(0)
}

/// Builds the bundle (pretty JSON). `wsl` is the probed WSL status.
pub fn build(core: &Core, version: &str, wsl: &super::wsl::WslStatus) -> String {
    let workspace = core.workspace.active();
    let (agent_count, run_count) = workspace
        .as_ref()
        .map(|w| {
            (
                count(core, "SELECT count(*) FROM agents WHERE project_id = ?1", &w.project_id),
                count(core, "SELECT count(*) FROM agent_runs WHERE project_id = ?1", &w.project_id),
            )
        })
        .unwrap_or((0, 0));
    let crashes: Vec<Value> = recent_crash_events(&core.paths.data_dir, MAX_CRASH_EVENTS)
        .into_iter()
        .map(|c| json!({ "timestamp": c.timestamp, "type": c.kind, "error": c.error.chars().take(MAX_CRASH_ERROR_CHARS).collect::<String>() }))
        .collect();
    let mut environment = json!({
        "appVersion": version,
        "runtime": "tauri",
        "tauriVersion": tauri::VERSION,
        "webviewVersion": tauri::webview_version().ok(),
        "platform": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
        "processMemoryMb": process_memory_mb(),
        "safeMode": std::env::args().any(|a| a == "--safe-mode"),
    });
    if let (Some(env), Value::Object(sys)) = (environment.as_object_mut(), system_facts()) {
        env.extend(sys);
    }
    let bundle = json!({
        "generatedAt": now_ms(),
        "environment": environment,
        // Electron exposed GPU feature status; WebView2 does not.
        "gpu": Value::Null,
        "workspace": workspace.as_ref().map(|w| json!({
            "workspaceId": w.workspace_id,
            "workspaceName": w.workspace_name,
            "hasGit": w.git_root.is_some(),
        })),
        "agents": { "count": agent_count, "recentRunsCount": run_count },
        "crashes": { "uncleanExitDetected": core.crash.previous().is_some(), "recentCrashEvents": crashes },
        "wsl": { "isAvailable": wsl.is_available, "defaultDistro": wsl.default_distro, "distroCount": wsl.distros.len() },
    });
    let mut paths: Vec<(std::path::PathBuf, &str)> = vec![(core.paths.data_dir.clone(), "<app-data>")];
    if let Some(home) = dirs::home_dir() {
        paths.push((home, "~"));
    }
    let refs: Vec<(&Path, &str)> = paths.iter().map(|(p, s)| (p.as_path(), *s)).collect();
    let clean = scrub(sanitize_json(&bundle), &refs);
    serde_json::to_string_pretty(&clean).unwrap_or_else(|_| "{}".into())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExportRequest {
    /// Accepted for contract parity: like the TS, the bundle describes the open workspace.
    #[allow(dead_code)]
    workspace_id: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ExportResponse {
    bundle_json: String,
    timestamp: i64,
}

pub fn register(r: &mut Registry) {
    r.add("app:exportSupportBundle", |ctx: Ctx, _req: ExportRequest| async move {
        let wsl = super::wsl::get_status().await;
        let core = ctx.core.clone();
        let version = ctx.core.version.clone();
        let bundle_json = tokio::task::spawn_blocking(move || build(&core, &version, &wsl))
            .await
            .map_err(|_| crate::error::IpcError::internal("The support bundle could not be generated."))?;
        Ok(ExportResponse { bundle_json, timestamp: now_ms() })
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domains::authz::tests::core;

    #[test]
    fn bundle_has_no_secrets_paths_or_contents() {
        let core = core();
        let data = core.paths.data_dir.clone();
        super::super::telemetry::record_crash_event(
            &data,
            "main",
            &format!("failed reading {}\\cfg.json with token ghp_abcdefghijklmnopqrstuvwxyz0123456789AB", data.display()),
        );
        *core.workspace.active.write() = Some(crate::domains::workspace::WorkspaceRecord {
            workspace_id: "ws-1".into(),
            project_id: "p".into(),
            local_path: "C:/Users/someone/secret-project".into(),
            workspace_name: "secret-project".into(),
            git_root: Some("C:/Users/someone/secret-project".into()),
            last_opened_at: 0,
        });
        let wsl = crate::domains::wsl::WslStatus { is_available: false, default_distro: None, distros: vec![] };
        let out = build(&core, "1.2.3", &wsl);
        let v: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["environment"]["appVersion"], "1.2.3");
        assert_eq!(v["workspace"]["workspaceId"], "ws-1");
        assert_eq!(v["workspace"]["hasGit"], true);
        assert_eq!(v["wsl"]["distroCount"], 0);
        assert!(!out.contains("C:/Users/someone"), "no workspace path");
        assert!(!out.contains("ghp_"), "tokens are redacted");
        assert!(!out.contains(&data.display().to_string()), "app-data path is replaced");
        assert!(out.contains("<app-data>"));
        assert!(v["environment"]["totalMemoryMb"].is_u64());
        let _ = std::fs::remove_dir_all(data);
    }

    #[test]
    fn scrubs_paths_in_both_slash_styles() {
        let p = Path::new("C:\\Users\\Ann\\AppData");
        let s = scrub_path("at C:/Users/Ann/AppData/x and c:\\users\\ann\\appdata\\y", p, "<d>");
        if cfg!(windows) {
            assert_eq!(s, "at <d>/x and <d>\\y");
        }
    }
}
