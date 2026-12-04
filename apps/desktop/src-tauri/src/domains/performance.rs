//! `performance:*` channels (port of `performance/benchmarkSuite.ts`, TASK-PERF-001..009).
//!
//! The TS suite timed simulations (object literals, a random "network hop"). Here every
//! benchmark times the real Rust code path on a generated fixture workspace in the temp
//! folder (never the user's workspace):
//!
//! | id | measured |
//! |---|---|
//! | 001 | core start-up: SQLite open + all migrations, secret store, IPC registry |
//! | 002 | workspace open: canonicalise, git-root probe, DB upsert + recent query, root listing, watcher start |
//! | 003 | large tree: listing every folder (2k / 10k files) + explorer windowing; search crawl + query in details |
//! | 004 | editor file save + load of a 5k / 10k line file through `fs::write_text_file` / `read_text_file` |
//! | 005 | terminal output path: UTF-8 decoding + `terminal:data` payload serialisation |
//! | 006 | IPC dispatch (`app:ping` through the registry, policy check included) + agent telemetry |
//! | 007 | WebSocket round trip over loopback with the realtime client's library (tokio-tungstenite) |
//! | 008 | resident-memory growth over span + allocation cycles |
//! | 009 | accelerated 8-hour session against a dedicated span ring buffer |
//!
//! Benchmarks 008/009 use their own telemetry store, so a run never evicts the user's traces,
//! and no benchmark writes fake samples into the live delivery metrics (the TS did).

use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Instant;

use once_cell::sync::Lazy;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::telemetry::{SpanGuard, SpanKind, TelemetryStore};
use crate::db::{now_ms, Db};
use crate::error::IpcResult;
use crate::ipc::{Ctx, Registry};

pub const BENCHMARK_IDS: [&str; 9] = [
    "TASK-PERF-001",
    "TASK-PERF-002",
    "TASK-PERF-003",
    "TASK-PERF-004",
    "TASK-PERF-005",
    "TASK-PERF-006",
    "TASK-PERF-007",
    "TASK-PERF-008",
    "TASK-PERF-009",
];

/// Mirrors `benchmarkResultSchema`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BenchmarkResult {
    pub id: &'static str,
    pub name: String,
    pub target: String,
    pub duration_ms: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub p50_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub p95_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub p99_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub operations_per_sec: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub memory_delta_mb: Option<f64>,
    pub iterations: u64,
    pub passed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<String>,
}

/// Mirrors `benchmarkReportSchema`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BenchmarkReport {
    pub timestamp: i64,
    pub total_duration_ms: f64,
    pub passed_count: usize,
    pub failed_count: usize,
    pub results: Vec<BenchmarkResult>,
}

/// One real bridge call; `None` in unit tests (no app handle).
pub type IpcProbe = Arc<dyn Fn() -> Pin<Box<dyn Future<Output = bool> + Send>> + Send + Sync>;

static LATEST: Lazy<Mutex<Option<BenchmarkReport>>> = Lazy::new(|| Mutex::new(None));
static RUNNING: Lazy<tokio::sync::Mutex<()>> = Lazy::new(|| tokio::sync::Mutex::new(()));

pub fn latest_report() -> Option<BenchmarkReport> {
    LATEST.lock().clone()
}

// ------------------------------------------------------------------ stats

#[derive(Debug, Clone, Copy, Default)]
struct Stats {
    mean: f64,
    p50: f64,
    p95: f64,
    p99: f64,
}

fn stats(values: &[f64]) -> Stats {
    if values.is_empty() {
        return Stats::default();
    }
    let mut sorted = values.to_vec();
    sorted.sort_by(f64::total_cmp);
    let pct = |p: f64| {
        let idx = ((p / 100.0) * sorted.len() as f64).ceil() as isize - 1;
        sorted[idx.clamp(0, sorted.len() as isize - 1) as usize]
    };
    Stats { mean: sorted.iter().sum::<f64>() / sorted.len() as f64, p50: pct(50.0), p95: pct(95.0), p99: pct(99.0) }
}

fn r2(v: f64) -> f64 {
    (v * 100.0).round() / 100.0
}

fn ms(start: Instant) -> f64 {
    start.elapsed().as_secs_f64() * 1000.0
}

/// A latency benchmark: mean as `durationMs`, percentiles, pass when p95 is within target.
fn latency(id: &'static str, name: String, target_ms: f64, durations: &[f64], ops: Option<f64>, details: String) -> BenchmarkResult {
    let s = stats(durations);
    BenchmarkResult {
        id,
        name,
        target: format!("< {target_ms} ms (p95)"),
        duration_ms: r2(s.mean),
        p50_ms: Some(r2(s.p50)),
        p95_ms: Some(r2(s.p95)),
        p99_ms: Some(r2(s.p99)),
        operations_per_sec: ops.map(|o| o.round().max(0.0)),
        memory_delta_mb: None,
        iterations: durations.len().max(1) as u64,
        passed: s.p95 <= target_ms,
        details: Some(format!("{details} p95={:.2}ms (target < {target_ms}ms).", s.p95)),
    }
}

fn failed(id: &'static str, error: &str) -> BenchmarkResult {
    BenchmarkResult {
        id,
        name: format!("Benchmark {id}"),
        target: "N/A".into(),
        duration_ms: 0.0,
        p50_ms: None,
        p95_ms: None,
        p99_ms: None,
        operations_per_sec: None,
        memory_delta_mb: None,
        iterations: 1,
        passed: false,
        details: Some(format!("Error: {}", crate::services::redact::redact(error))),
    }
}

fn rss_bytes() -> u64 {
    use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, System};
    let Ok(pid) = sysinfo::get_current_pid() else { return 0 };
    let Ok(mut sys) = System::new() else { return 0 };
    sys.refresh_processes_specifics(ProcessesToUpdate::Some(&[pid]), false, ProcessRefreshKind::nothing().with_memory());
    sys.process(pid).map(|p| p.memory()).unwrap_or(0)
}

type BenchResult = anyhow::Result<BenchmarkResult>;

// ------------------------------------------------------------------ fixture

/// A generated workspace: `files` TypeScript files, 100 per folder, plus `.git`.
pub struct Fixture {
    pub root: PathBuf,
    pub files: usize,
    pub dirs: Vec<String>,
}

impl Fixture {
    pub fn create(files: usize) -> anyhow::Result<Self> {
        let root = std::env::temp_dir().join(format!("conflux-bench-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(root.join(".git"))?;
        std::fs::write(root.join(".gitignore"), "node_modules\ndist\n")?;
        std::fs::write(root.join("package.json"), "{ \"name\": \"bench\" }\n")?;
        let mut dirs = vec![String::new()];
        for i in 0..files {
            let dir = format!("src/mod_{:03}", i / 100);
            if i % 100 == 0 {
                std::fs::create_dir_all(root.join(&dir))?;
                dirs.push(dir.clone());
            }
            std::fs::write(root.join(&dir).join(format!("file_{i}.ts")), format!("export function func_{i}(arg: number): number {{\n  return arg * {i};\n}}\n"))?;
        }
        dirs.insert(1, "src".into());
        Ok(Self { root, files, dirs })
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

// ------------------------------------------------------------------ benchmarks

fn startup(quick: bool) -> BenchResult {
    let iterations = if quick { 5 } else { 10 };
    let mut durations = Vec::with_capacity(iterations);
    for _ in 0..iterations {
        let t0 = Instant::now();
        let db = Db::memory()?;
        let secrets = crate::services::secrets::SecretStore::ephemeral();
        let registry = crate::build_registry();
        anyhow::ensure!(registry.len() > 0 && secrets.list().is_empty(), "core did not initialise");
        drop(db);
        durations.push(ms(t0));
    }
    Ok(latency(
        "TASK-PERF-001",
        "Core Start-up (database, migrations, secret store, IPC registry)".into(),
        3000.0,
        &durations,
        None,
        format!("Measured across {iterations} cold core initialisations."),
    ))
}

fn workspace_open(fx: &Fixture, quick: bool) -> BenchResult {
    let iterations = if quick { 10 } else { 25 };
    let db = Db::memory()?;
    db.with(|c| c.execute("INSERT INTO projects (project_id, organization_id, name, local_updated_at) VALUES ('bench', 'local', 'bench', 0)", []))?;
    let mut durations = Vec::with_capacity(iterations);
    for _ in 0..iterations {
        let t0 = Instant::now();
        let root = crate::fs::pathsafe::canonical(&fx.root)?;
        let git_root = super::workspace::detect_git_root(&root);
        anyhow::ensure!(git_root.is_some(), "git root not detected");
        let id = "bench-ws";
        let path = root.to_string_lossy().into_owned();
        db.with(|c| {
            c.execute(
                "INSERT INTO project_workspaces (workspace_id, project_id, local_path, workspace_name, created_at, last_opened_at) VALUES (?1, 'bench', ?2, 'bench', ?3, ?3)
                 ON CONFLICT(local_path) DO UPDATE SET last_opened_at = excluded.last_opened_at",
                rusqlite::params![id, path, now_ms()],
            )?;
            let mut stmt = c.prepare("SELECT workspace_id, local_path FROM project_workspaces ORDER BY last_opened_at DESC LIMIT 10")?;
            let rows = stmt.query_map([], |r| r.get::<_, String>(0))?.count();
            Ok(rows)
        })?;
        let entries = crate::fs::list_directory(&root, "")?;
        anyhow::ensure!(!entries.is_empty(), "empty workspace listing");
        let watcher = crate::fs::watcher::WorkspaceWatcher::start(&root, |_| {})?;
        drop(watcher);
        durations.push(ms(t0));
    }
    Ok(latency(
        "TASK-PERF-002",
        "Workspace Open (path, git root, database, listing, watcher)".into(),
        500.0,
        &durations,
        None,
        format!("Opened a {}-file workspace {iterations} times.", fx.files),
    ))
}

fn large_tree(fx: &Fixture, quick: bool) -> BenchResult {
    let iterations = if quick { 3 } else { 5 };
    let mut durations = Vec::with_capacity(iterations);
    let mut items = 0;
    for _ in 0..iterations {
        let t0 = Instant::now();
        let mut rows: Vec<(String, bool)> = Vec::with_capacity(fx.files + fx.dirs.len());
        for dir in &fx.dirs {
            for e in crate::fs::list_directory(&fx.root, dir)? {
                rows.push((if dir.is_empty() { e.name } else { format!("{dir}/{}", e.name) }, e.is_directory));
            }
        }
        rows.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.to_lowercase().cmp(&b.0.to_lowercase())));
        // Explorer virtual window: 800px viewport of 22px rows, scrolled to row 2,500.
        let start = 2500usize.min(rows.len().saturating_sub(1));
        let window = &rows[start..(start + 800 / 22 + 4).min(rows.len())];
        anyhow::ensure!(!window.is_empty(), "virtual window is empty");
        items = rows.len();
        durations.push(ms(t0));
    }
    // Search: the full crawl once, then path queries against the index.
    let index = super::search::index::SearchIndex::new();
    let t_crawl = Instant::now();
    index.set_workspace("bench", &fx.root, None);
    let crawl_ms = ms(t_crawl);
    let mut query_times = Vec::new();
    for q in ["file_1", "mod_00", "file_99", "package"] {
        let t = Instant::now();
        let found = index.query("bench", q, super::search::index::QueryType::Path, 50);
        query_times.push(ms(t));
        anyhow::ensure!(!found.is_empty(), "search found nothing for {q}");
    }
    let mean = stats(&durations).mean;
    Ok(latency(
        "TASK-PERF-003",
        format!("Large File Tree Listing & Windowing ({items} items)"),
        100.0,
        &durations,
        Some(items as f64 / (mean.max(0.001) / 1000.0)),
        format!(
            "Listed and sorted {items} items. Search index crawl {:.0}ms for {} files; path query p95 {:.2}ms.",
            crawl_ms,
            index.indexed_count(),
            stats(&query_times).p95
        ),
    ))
}

fn editor_file(fx: &Fixture, quick: bool) -> BenchResult {
    let iterations = if quick { 5 } else { 10 };
    let lines = if quick { 5_000 } else { 10_000 };
    let content: String = (1..=lines).map(|i| format!("export function func_{i}(arg: number): string {{ return \"res_\" + (arg * {i}); }}\n")).collect();
    let rel = "src/large_buffer.ts";
    let mut durations = Vec::with_capacity(iterations);
    let mut modified = None;
    for i in 0..iterations {
        let body = format!("// iteration {i}\n{content}");
        let t0 = Instant::now();
        modified = Some(crate::fs::write_text_file(&fx.root, rel, &body, modified)?);
        let read = crate::fs::read_text_file(&fx.root, rel)?;
        let offsets: Vec<usize> = std::iter::once(0).chain(read.content.match_indices('\n').map(|(i, _)| i + 1)).collect();
        anyhow::ensure!(offsets.len() > lines, "line index incomplete");
        durations.push(ms(t0));
    }
    Ok(latency(
        "TASK-PERF-004",
        "Editor File Save & Load (Rust side of the editor)".into(),
        50.0,
        &durations,
        None,
        format!("Saved, re-read and line-indexed a {lines}-line file ({} KB).", content.len() / 1024),
    ))
}

fn terminal_output(quick: bool) -> BenchResult {
    let lines = if quick { 5_000 } else { 10_000 };
    let iterations = if quick { 3 } else { 5 };
    let output: Vec<u8> = (0..lines)
        .map(|i| format!("\x1b[32m[INFO]\x1b[0m \x1b[1mProcess runner output line {i}\x1b[0m: status=\x1b[34mOK\x1b[0m ✓\r\n"))
        .collect::<String>()
        .into_bytes();
    let mut rates = Vec::with_capacity(iterations);
    for _ in 0..iterations {
        let t0 = Instant::now();
        let mut bytes = 0;
        // PTY reads arrive in 4 KiB chunks; each becomes one `terminal:data` event.
        for chunk in output.chunks(4096) {
            let data = String::from_utf8_lossy(chunk);
            let payload = serde_json::to_string(&json!({ "sessionId": "bench-session", "data": data }))?;
            bytes += payload.len();
        }
        anyhow::ensure!(bytes > output.len(), "payloads not produced");
        rates.push(lines as f64 / (ms(t0).max(0.001) / 1000.0));
    }
    let avg = rates.iter().sum::<f64>() / rates.len() as f64;
    Ok(BenchmarkResult {
        id: "TASK-PERF-005",
        name: "Terminal Output Throughput (decode + event payload)".into(),
        target: "> 5000 lines/sec".into(),
        duration_ms: r2(lines as f64 / avg * 1000.0),
        p50_ms: None,
        p95_ms: None,
        p99_ms: None,
        operations_per_sec: Some(avg.round()),
        memory_delta_mb: None,
        iterations: iterations as u64,
        passed: avg >= 5000.0,
        details: Some(format!("Streamed {lines} ANSI lines in 4 KiB chunks at {:.0} lines/sec (target > 5,000).", avg)),
    })
}

async fn ipc_and_agent_events(quick: bool, probe: Option<IpcProbe>) -> BenchResult {
    let events = if quick { 1_000 } else { 2_500 };
    let store = TelemetryStore::with_capacity(16);
    let mut latencies = Vec::with_capacity(events);
    let t0 = Instant::now();
    for i in 0..events {
        let t = Instant::now();
        if let Some(p) = &probe {
            anyhow::ensure!(p().await, "IPC dispatch failed");
        }
        store.record_agent_step(25.0);
        if i % 3 == 1 {
            store.record_tool_call(true);
        }
        let payload = serde_json::to_string(&json!({ "runId": "bench", "type": "step", "seq": i, "text": "Reading src/index.ts" }))?;
        anyhow::ensure!(!payload.is_empty(), "event not serialised");
        latencies.push(ms(t));
    }
    let rate = events as f64 / (ms(t0).max(0.001) / 1000.0);
    let s = stats(&latencies);
    let what = if probe.is_some() { "IPC dispatches of app:ping (parse, policy, handler, serialise)" } else { "agent events (IPC probe unavailable)" };
    Ok(BenchmarkResult {
        id: "TASK-PERF-006",
        name: "IPC Dispatch & Agent Event Throughput".into(),
        target: "> 1000 events/sec (p95 < 2.0 ms)".into(),
        duration_ms: r2(s.mean),
        p50_ms: Some(r2(s.p50)),
        p95_ms: Some(r2(s.p95)),
        p99_ms: Some(r2(s.p99)),
        operations_per_sec: Some(rate.round()),
        memory_delta_mb: None,
        iterations: events as u64,
        passed: rate >= 1000.0 && s.p95 <= 2.0,
        details: Some(format!("Processed {events} {what} with telemetry at {rate:.0}/sec (p95={:.3}ms).", s.p95)),
    })
}

async fn websocket_round_trip(quick: bool) -> BenchResult {
    use futures_util::{SinkExt, StreamExt};
    use tokio_tungstenite::tungstenite::Message;

    let packets = if quick { 200 } else { 500 };
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let server = tokio::spawn(async move {
        let Ok((socket, _)) = listener.accept().await else { return };
        let Ok(mut ws) = tokio_tungstenite::accept_async(socket).await else { return };
        while let Some(Ok(msg)) = ws.next().await {
            if msg.is_text() && ws.send(msg).await.is_err() {
                break;
            }
        }
    });
    let (mut client, _) = tokio::time::timeout(std::time::Duration::from_secs(5), tokio_tungstenite::connect_async(format!("ws://{addr}"))).await??;
    let mut rtts = Vec::with_capacity(packets);
    for i in 0..packets {
        let t = Instant::now();
        let packet = json!({ "type": "realtime.presence.sync", "userId": format!("user_{}", i % 10), "cursor": { "line": i % 200, "ch": i % 80 }, "timestamp": now_ms(), "seq": i });
        client.send(Message::Text(packet.to_string().into())).await?;
        let reply = tokio::time::timeout(std::time::Duration::from_secs(5), client.next()).await?.ok_or_else(|| anyhow::anyhow!("socket closed"))??;
        let echoed: Value = serde_json::from_str(reply.to_text()?)?;
        anyhow::ensure!(echoed["seq"] == i, "out-of-order echo");
        rtts.push(ms(t));
    }
    let _ = client.close(None).await;
    server.abort();
    let mean = stats(&rtts).mean;
    Ok(latency(
        "TASK-PERF-007",
        "WebSocket Realtime Event Round Trip (loopback)".into(),
        250.0,
        &rtts,
        Some(1000.0 / mean.max(0.001)),
        format!("Sent {packets} presence packets over a local WebSocket and awaited each echo."),
    ))
}

fn memory_soak(quick: bool) -> BenchResult {
    let cycles = if quick { 500 } else { 1000 };
    let store = TelemetryStore::with_capacity(1000);
    let before = rss_bytes();
    let t0 = Instant::now();
    for i in 0..cycles {
        let span = SpanGuard::start(&store, &format!("soak.cycle.{i}"), SpanKind::Internal, Value::Null);
        span.event("cycle_tick", Some(json!({ "iteration": i })));
        span.ok();
        let buffer = vec![(i % 256) as u8; 1024];
        let echoed: Value = serde_json::from_str(&json!({ "cycle": i, "bufferSize": buffer.len() }).to_string())?;
        anyhow::ensure!(echoed["cycle"] == i, "allocation round trip failed");
    }
    let duration = ms(t0);
    let delta_mb = (rss_bytes().saturating_sub(before)) as f64 / (1024.0 * 1024.0);
    Ok(BenchmarkResult {
        id: "TASK-PERF-008",
        name: "Memory Soak (resident memory growth)".into(),
        target: "< 5 MB resident growth".into(),
        duration_ms: r2(duration),
        p50_ms: None,
        p95_ms: None,
        p99_ms: None,
        operations_per_sec: None,
        memory_delta_mb: Some(r2(delta_mb)),
        iterations: cycles as u64,
        passed: delta_mb <= 5.0,
        details: Some(format!("Ran {cycles} span + allocation cycles. Resident memory grew {delta_mb:.2} MB (budget < 5 MB).")),
    })
}

fn session_soak(quick: bool) -> BenchResult {
    let ticks = if quick { 1000 } else { 2880 };
    let store = TelemetryStore::with_capacity(super::telemetry::MAX_TRACES);
    let before = rss_bytes();
    let t0 = Instant::now();
    for tick in 0..ticks {
        store.record_delivery_message(true);
        if tick % 2 == 0 {
            SpanGuard::start(&store, &format!("session.tick.{tick}"), SpanKind::Internal, Value::Null).ok();
        }
        if tick % 10 == 0 {
            store.record_token_usage(50, 25);
        }
    }
    let duration = ms(t0);
    let traces = store.trace_count();
    let delta_mb = (rss_bytes().saturating_sub(before)) as f64 / (1024.0 * 1024.0);
    let bounded = traces <= super::telemetry::MAX_TRACES;
    Ok(BenchmarkResult {
        id: "TASK-PERF-009",
        name: "8-Hour Desktop Session Accelerated Soak".into(),
        target: "Ring buffer capped at <= 1,000 traces, bounded memory".into(),
        duration_ms: r2(duration),
        p50_ms: None,
        p95_ms: None,
        p99_ms: None,
        operations_per_sec: None,
        memory_delta_mb: Some(r2(delta_mb)),
        iterations: ticks as u64,
        passed: bounded && delta_mb <= 10.0,
        details: Some(format!("Simulated 8 hours ({ticks} ticks). Ring buffer size: {traces}/1000 traces. Resident memory grew {delta_mb:.2} MB.")),
    })
}

// ------------------------------------------------------------------ runner

pub async fn run_all(ids: Option<Vec<String>>, quick: bool, probe: Option<IpcProbe>) -> BenchmarkReport {
    let _running = RUNNING.lock().await;
    let selected = |id: &str| ids.as_ref().is_none_or(|ids| ids.is_empty() || ids.iter().any(|x| x == id));
    let started = Instant::now();
    let needs_fixture = ["TASK-PERF-002", "TASK-PERF-003", "TASK-PERF-004"].iter().any(|id| selected(id));
    let fixture = if needs_fixture {
        let files = if quick { 2_000 } else { 10_000 };
        tokio::task::spawn_blocking(move || Fixture::create(files)).await.map_err(|e| anyhow::anyhow!(e.to_string())).and_then(|r| r).map(Arc::new)
    } else {
        Err(anyhow::anyhow!("fixture not needed"))
    };

    let mut results = Vec::new();
    for id in BENCHMARK_IDS {
        if !selected(id) {
            continue;
        }
        let outcome: BenchResult = match id {
            "TASK-PERF-006" => ipc_and_agent_events(quick, probe.clone()).await,
            "TASK-PERF-007" => websocket_round_trip(quick).await,
            _ => {
                let fx = fixture.as_ref().ok().cloned();
                let fixture_error = fixture.as_ref().err().map(|e| e.to_string());
                tokio::task::spawn_blocking(move || {
                    let need = || fx.as_deref().ok_or_else(|| anyhow::anyhow!("fixture workspace unavailable: {}", fixture_error.clone().unwrap_or_default()));
                    match id {
                        "TASK-PERF-001" => startup(quick),
                        "TASK-PERF-002" => workspace_open(need()?, quick),
                        "TASK-PERF-003" => large_tree(need()?, quick),
                        "TASK-PERF-004" => editor_file(need()?, quick),
                        "TASK-PERF-005" => terminal_output(quick),
                        "TASK-PERF-008" => memory_soak(quick),
                        _ => session_soak(quick),
                    }
                })
                .await
                .unwrap_or_else(|e| Err(anyhow::anyhow!("benchmark panicked: {e}")))
            }
        };
        results.push(outcome.unwrap_or_else(|e| failed(id, &e.to_string())));
    }
    drop(fixture);

    let passed_count = results.iter().filter(|r| r.passed).count();
    let report = BenchmarkReport {
        timestamp: now_ms(),
        total_duration_ms: r2(ms(started)),
        passed_count,
        failed_count: results.len() - passed_count,
        results,
    };
    *LATEST.lock() = Some(report.clone());
    report
}

// ------------------------------------------------------------------ handlers

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct RunRequest {
    benchmark_ids: Option<Vec<String>>,
    quick_mode: Option<bool>,
}

#[derive(Serialize)]
struct ReportResponse {
    report: BenchmarkReport,
}

#[derive(Serialize)]
struct LatestResponse {
    report: Option<BenchmarkReport>,
}

fn validate_ids(ids: &Option<Vec<String>>) -> IpcResult<()> {
    for id in ids.iter().flatten() {
        super::checks::one_of("benchmarkIds", id, &BENCHMARK_IDS)?;
    }
    Ok(())
}

pub fn register(r: &mut Registry) {
    r.add("performance:runBenchmarks", |ctx: Ctx, req: RunRequest| async move {
        validate_ids(&req.benchmark_ids)?;
        let registry = {
            use tauri::Manager;
            ctx.app.state::<Arc<Registry>>().inner().clone()
        };
        let probe_ctx = ctx.clone();
        let probe: IpcProbe = Arc::new(move || {
            let (registry, ctx) = (registry.clone(), probe_ctx.clone());
            Box::pin(async move { registry.dispatch(ctx, "app:ping", json!({ "message": "benchmark" })).await.and_then(|v| Ok(serde_json::to_string(&v)?)).is_ok() })
        });
        let _span = super::telemetry::span("performance.runBenchmarks");
        let report = run_all(req.benchmark_ids, req.quick_mode.unwrap_or(false), Some(probe)).await;
        Ok(ReportResponse { report })
    });

    r.add("performance:getLatestReport", |_ctx: Ctx, _: crate::ipc::NoArgs| async move { Ok(LatestResponse { report: latest_report() }) });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn percentiles_match_the_ts_definition() {
        let s = stats(&[5.0, 1.0, 3.0, 2.0, 4.0]);
        assert_eq!((s.mean, s.p50, s.p95, s.p99), (3.0, 3.0, 5.0, 5.0));
        assert_eq!(stats(&[]).p95, 0.0);
    }

    #[test]
    fn id_validation() {
        assert!(validate_ids(&Some(vec!["TASK-PERF-004".into()])).is_ok());
        assert_eq!(validate_ids(&Some(vec!["TASK-PERF-010".into()])).unwrap_err().code, "INVALID_PAYLOAD");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn quick_suite_measures_real_operations() {
        let report = run_all(None, true, None).await;
        assert_eq!(report.results.len(), 9);
        for r in &report.results {
            assert!(r.iterations >= 1, "{}", r.id);
            assert!(!r.details.as_deref().unwrap_or("").starts_with("Error"), "{}: {:?}", r.id, r.details);
            assert!(r.duration_ms >= 0.0);
        }
        let ws = report.results.iter().find(|r| r.id == "TASK-PERF-007").unwrap();
        assert!(ws.p95_ms.unwrap() > 0.0, "a real round trip takes measurable time");
        assert_eq!(latest_report().unwrap().timestamp, report.timestamp);
        let json = serde_json::to_value(&report).unwrap();
        assert!(json["results"][0].get("memoryDeltaMb").is_none());
        assert!(json["results"][7]["memoryDeltaMb"].is_number());

        let only = run_all(Some(vec!["TASK-PERF-005".into()]), true, None).await;
        assert_eq!(only.results.len(), 1);
        assert_eq!(only.results[0].id, "TASK-PERF-005");
    }
}
