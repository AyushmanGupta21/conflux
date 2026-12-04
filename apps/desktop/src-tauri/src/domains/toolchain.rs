//! `toolchain:detect` (port of `ipc/handlers/toolchain.ts` and `toolchain/toolchainService.ts`).
//!
//! Each known tool is located on `PATH` (`which`, never the current directory), then probed
//! with its version arguments through `services::process` (argument array, no window,
//! sanitised env, short timeout). Results are cached for a minute. The desktop policy check
//! (`manage:toolchain`) runs in `ipc::policy` before the handler.

use std::sync::Arc;
use std::time::{Duration, Instant};

use futures_util::future::join_all;
use once_cell::sync::Lazy;
use parking_lot::Mutex;
use regex::Regex;
use serde::Serialize;
use tauri::{AppHandle, Manager};

use crate::error::IpcError;
use crate::ipc::{Ctx, NoArgs, Registry};
use crate::services::process::{self, Spec};

const CACHE_TTL: Duration = Duration::from_secs(60);
const PROBE_TIMEOUT: Duration = Duration::from_secs(3);

pub struct ToolSpec {
    pub id: &'static str,
    pub name: &'static str,
    pub executable: &'static str,
    pub version_args: &'static [&'static str],
    pub version_regex: &'static str,
}

const fn tool(
    id: &'static str,
    name: &'static str,
    executable: &'static str,
    version_args: &'static [&'static str],
    version_regex: &'static str,
) -> ToolSpec {
    ToolSpec { id, name, executable, version_args, version_regex }
}

pub const KNOWN_TOOLS: [ToolSpec; 11] = [
    tool("git", "Git", "git", &["--version"], r"(?i)git version ([^\s]+)"),
    tool("node", "Node.js", "node", &["--version"], r"(?i)v?([0-9.]+)"),
    tool("npm", "npm", "npm", &["--version"], r"(?i)([0-9.]+)"),
    tool("pnpm", "pnpm", "pnpm", &["--version"], r"(?i)([0-9.]+)"),
    tool("yarn", "Yarn", "yarn", &["--version"], r"(?i)([0-9.]+)"),
    tool("python", "Python", "python", &["--version"], r"(?i)Python ([0-9.]+)"),
    tool("java", "Java", "java", &["-version"], r#"(?i)(?:version|build) "?([0-9._]+)"?"#),
    tool("go", "Go", "go", &["version"], r"(?i)go version go([0-9.]+)"),
    tool("rust", "Rust (rustc)", "rustc", &["--version"], r"(?i)rustc ([0-9.]+)"),
    tool("docker", "Docker", "docker", &["--version"], r"(?i)Docker version ([0-9.]+)"),
    tool("wsl", "WSL", "wsl", &["--status"], r"(?i)(?:Default Distribution|WSL)"),
];

static REGEXES: Lazy<Vec<Regex>> =
    Lazy::new(|| KNOWN_TOOLS.iter().map(|t| Regex::new(t.version_regex).expect("valid tool regex")).collect());

/// Mirrors `toolchainItemSchema` (`path`/`version` are optional, never null).
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ToolchainItem {
    pub id: String,
    pub name: String,
    pub is_available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
}

impl ToolchainItem {
    fn missing(spec: &ToolSpec) -> Self {
        Self { id: spec.id.into(), name: spec.name.into(), is_available: false, path: None, version: None }
    }
}

/// First capture of the tool's regex, else the first output line, else "detected".
pub fn parse_version(index: usize, stdout: &str, stderr: &str) -> String {
    // `wsl.exe` writes UTF-16LE; for its ASCII status text dropping the NULs is enough.
    let combined = format!("{stdout}\n{stderr}").replace('\0', "");
    let combined = combined.trim();
    let first_line = combined.split('\n').next().map(str::trim).filter(|l| !l.is_empty()).unwrap_or("detected");
    REGEXES
        .get(index)
        .and_then(|re| re.captures(combined))
        .and_then(|c| c.get(1))
        .map(|m| m.as_str().to_string())
        .unwrap_or_else(|| first_line.to_string())
}

/// Locates and probes one tool. Output on either stream counts as "available" even when the
/// exit code is non-zero (e.g. `java -version` prints to stderr).
pub async fn probe(index: usize) -> ToolchainItem {
    let spec = &KNOWN_TOOLS[index];
    let Ok(path) = which::which_global(spec.executable) else { return ToolchainItem::missing(spec) };
    let args: Vec<String> = spec.version_args.iter().map(|a| (*a).to_string()).collect();
    let cwd = std::env::temp_dir();
    let program = path.to_string_lossy().into_owned();
    // `.cmd`/`.bat` shims (npm, pnpm, yarn) start a whole Node process: give them longer.
    let is_shim = path.extension().is_some_and(|e| e.eq_ignore_ascii_case("cmd") || e.eq_ignore_ascii_case("bat"));
    let timeout = if is_shim { PROBE_TIMEOUT * 3 } else { PROBE_TIMEOUT };
    let result = process::run(Spec::new(&program, &args).cwd(&cwd).timeout(timeout)).await;
    let version = match &result {
        Ok(out) if out.success() || !(out.stdout.trim().is_empty() && out.stderr.trim().is_empty()) => {
            Some(parse_version(index, &out.stdout, &out.stderr))
        }
        _ => None,
    };
    // The executable is on PATH, so the tool is installed even if its version probe was slow
    // or failed (a busy machine, a broken shim): report it without a version.
    ToolchainItem { id: spec.id.into(), name: spec.name.into(), is_available: true, version, path: Some(program) }
}

/// Minute-long cache of the last scan (managed state).
#[derive(Default)]
pub struct ToolchainCache {
    last: Mutex<Option<(Instant, Vec<ToolchainItem>)>>,
}

impl ToolchainCache {
    pub async fn detect_all_with<F, Fut>(&self, force_refresh: bool, probe: F) -> Vec<ToolchainItem>
    where
        F: Fn(usize) -> Fut,
        Fut: std::future::Future<Output = ToolchainItem>,
    {
        if !force_refresh {
            if let Some((at, items)) = self.last.lock().as_ref() {
                if at.elapsed() < CACHE_TTL {
                    return items.clone();
                }
            }
        }
        let items = join_all((0..KNOWN_TOOLS.len()).map(probe)).await;
        *self.last.lock() = Some((Instant::now(), items.clone()));
        items
    }

    pub async fn detect_all(&self, force_refresh: bool) -> Vec<ToolchainItem> {
        self.detect_all_with(force_refresh, probe).await
    }
}

#[derive(Serialize)]
struct DetectResponse {
    tools: Vec<ToolchainItem>,
}

pub fn init(app: &AppHandle) {
    app.manage(Arc::new(ToolchainCache::default()));
}

pub fn register(r: &mut Registry) {
    r.add("toolchain:detect", |ctx: Ctx, _: NoArgs| async move {
        let cache = ctx.app.state::<Arc<ToolchainCache>>().inner().clone();
        Ok::<_, IpcError>(DetectResponse { tools: cache.detect_all(false).await })
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn index_of(id: &str) -> usize {
        KNOWN_TOOLS.iter().position(|t| t.id == id).unwrap()
    }

    #[test]
    fn parses_versions_like_the_ts_service() {
        assert_eq!(parse_version(index_of("git"), "git version 2.43.0.windows.1\n", ""), "2.43.0.windows.1");
        assert_eq!(parse_version(index_of("node"), "v20.11.0\n", ""), "20.11.0");
        assert_eq!(parse_version(index_of("python"), "Python 3.12.1\r\n", ""), "3.12.1");
        assert_eq!(parse_version(index_of("java"), "", "openjdk version \"21.0.2\" 2024-01-16\n"), "21.0.2");
        assert_eq!(parse_version(index_of("go"), "go version go1.22.0 windows/amd64", ""), "1.22.0");
        // No capture group → first line of output.
        let wsl: String = "Default Distribution: Ubuntu\r\nDefault Version: 2".chars().flat_map(|c| [c, '\0']).collect();
        assert_eq!(parse_version(index_of("wsl"), &wsl, ""), "Default Distribution: Ubuntu");
        assert_eq!(parse_version(index_of("docker"), "", ""), "detected");
    }

    #[test]
    fn serializes_without_nulls() {
        let missing = ToolchainItem::missing(&KNOWN_TOOLS[0]);
        assert_eq!(serde_json::to_value(&missing).unwrap(), serde_json::json!({ "id": "git", "name": "Git", "isAvailable": false }));
    }

    #[tokio::test]
    async fn caches_results_unless_forced() {
        let cache = ToolchainCache::default();
        let calls = AtomicUsize::new(0);
        let fake = |i: usize| {
            calls.fetch_add(1, Ordering::SeqCst);
            async move { ToolchainItem::missing(&KNOWN_TOOLS[i]) }
        };
        let first = cache.detect_all_with(false, fake).await;
        assert_eq!(first.len(), KNOWN_TOOLS.len());
        assert_eq!(calls.load(Ordering::SeqCst), KNOWN_TOOLS.len());
        let second = cache.detect_all_with(false, fake).await;
        assert_eq!(second, first);
        assert_eq!(calls.load(Ordering::SeqCst), KNOWN_TOOLS.len());
        cache.detect_all_with(true, fake).await;
        assert_eq!(calls.load(Ordering::SeqCst), 2 * KNOWN_TOOLS.len());
    }

    #[tokio::test]
    async fn probes_git_on_this_machine() {
        // git is required to build CONFLUX (and the process service tests already assume it).
        let git = probe(index_of("git")).await;
        assert!(git.is_available);
        assert!(git.version.as_deref().is_some_and(|v| v.chars().next().is_some_and(|c| c.is_ascii_digit())));
        assert!(git.path.is_some());
    }
}
