//! `telemetry:*` channels and the in-process span store (port of
//! `telemetry/telemetryService.ts`, TASK-OBS-020..027).
//!
//! Spans live in memory only (a ring buffer of [`MAX_TRACES`] traces); nothing leaves the
//! machine unless the user exports it. Span attributes and error messages are redacted when
//! a span ends.
//!
//! Service API for other domains:
//! - [`span`] / [`span_with`] start a span on the process-wide store and return a
//!   [`SpanGuard`]; `guard.ok()` / `guard.fail(msg)` end it (dropping it ends it as `ok`),
//!   `guard.child(name)` starts a child span in the same trace,
//! - the `record_*` functions feed the metrics summary (realtime delivery, agent execution,
//!   desktop stability),
//! - [`format_trace_parent`] / [`parse_trace_parent`] for W3C `traceparent` headers.
//!
//! Every bridge call is wrapped in an `ipc.<channel>` server span by `ipc::ipc`, like the TS
//! `registerIpcHandlers` did (except `telemetry:*` itself).

use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::time::Instant;

use once_cell::sync::Lazy;
use parking_lot::Mutex;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use tauri::{AppHandle, Manager};

use super::checks::int_in;
use crate::db::now_ms;
use crate::error::{IpcError, IpcResult};
use crate::ipc::{Ctx, NoArgs, Registry};
use crate::services::redact::{redact, sanitize_json};

pub const MAX_TRACES: usize = 1000;
/// Spans that are started but never ended are dropped beyond this many (leak guard).
const MAX_ACTIVE_SPANS: usize = 10_000;
const MAX_LATENCY_SAMPLES: usize = 100;

// ------------------------------------------------------------------ model

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SpanKind {
    Internal,
    Client,
    Server,
    Producer,
    Consumer,
}

impl SpanKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Internal => "internal",
            Self::Client => "client",
            Self::Server => "server",
            Self::Producer => "producer",
            Self::Consumer => "consumer",
        }
    }
}

/// Mirrors `telemetrySpanEventSchema`.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct SpanEvent {
    pub name: String,
    pub timestamp: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attributes: Option<Map<String, Value>>,
}

/// Mirrors `telemetrySpanSchema`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Span {
    pub trace_id: String,
    pub span_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_span_id: Option<String>,
    pub name: String,
    pub kind: &'static str,
    pub start_time: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub end_time: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<f64>,
    pub status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
    pub attributes: Map<String, Value>,
    pub events: Vec<SpanEvent>,
}

/// Mirrors `telemetryTraceSchema`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Trace {
    pub trace_id: String,
    pub root_span_name: String,
    pub start_time: i64,
    pub duration_ms: f64,
    pub span_count: usize,
    pub has_errors: bool,
    pub spans: Vec<Span>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DeliveryMetrics {
    pub avg_latency_ms: f64,
    pub p95_latency_ms: f64,
    pub message_count: u64,
    pub error_count: u64,
    pub ws_rtt_ms: f64,
    pub queue_depth: u64,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AgentMetrics {
    pub active_runs: u64,
    pub total_tokens: u64,
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
    pub total_steps: u64,
    pub tool_calls_count: u64,
    pub tool_error_count: u64,
    pub avg_step_duration_ms: f64,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StabilityMetrics {
    pub total_crashes: u64,
    pub unhandled_exceptions: u64,
    pub active_session_uptime_sec: u64,
    pub memory_usage_mb: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_crash_timestamp: Option<i64>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct MetricsSummary {
    pub delivery: DeliveryMetrics,
    pub agent: AgentMetrics,
    pub stability: StabilityMetrics,
    pub timestamp: i64,
}

#[derive(Debug, Default, Clone)]
pub struct TraceFilter {
    pub limit: Option<usize>,
    pub offset: Option<usize>,
    pub min_duration_ms: Option<f64>,
    pub has_errors: Option<bool>,
    pub query: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Export {
    pub data: String,
    pub mime_type: String,
    pub filename: String,
}

// ------------------------------------------------------------------ store

struct Active {
    span: Span,
    started: Instant,
}

#[derive(Default)]
struct Metrics {
    latencies: VecDeque<f64>,
    message_count: u64,
    error_count: u64,
    ws_rtt_ms: f64,
    queue_depth: u64,
    active_runs: u64,
    prompt_tokens: u64,
    completion_tokens: u64,
    total_steps: u64,
    total_step_ms: f64,
    tool_calls: u64,
    tool_errors: u64,
    crashes: u64,
    unhandled: u64,
    last_crash: Option<i64>,
}

#[derive(Default)]
struct Inner {
    active: HashMap<String, Active>,
    traces: HashMap<String, Vec<Span>>,
    order: VecDeque<String>,
    metrics: Metrics,
}

pub struct TelemetryStore {
    inner: Mutex<Inner>,
    session_start: Instant,
    capacity: usize,
}

impl Default for TelemetryStore {
    fn default() -> Self {
        Self::new()
    }
}

static STORE: Lazy<TelemetryStore> = Lazy::new(TelemetryStore::new);

/// The process-wide store the bridge and every domain record into.
pub fn store() -> &'static TelemetryStore {
    &STORE
}

pub fn generate_trace_id() -> String {
    hex::encode(rand::random::<[u8; 16]>())
}

pub fn generate_span_id() -> String {
    hex::encode(rand::random::<[u8; 8]>())
}

/// W3C `traceparent`: `00-<trace id>-<span id>-<flags>`.
pub fn format_trace_parent(trace_id: &str, span_id: &str, sampled: bool) -> String {
    format!("00-{trace_id}-{span_id}-{}", if sampled { "01" } else { "00" })
}

/// Parses a W3C `traceparent` header into `(trace id, parent span id, flags)` (lowercased ids).
pub fn parse_trace_parent(header: &str) -> Option<(String, String, String)> {
    static RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"^00-([0-9a-fA-F]{32})-([0-9a-fA-F]{16})-([0-9a-fA-F]{2})$").expect("valid regex"));
    let caps = RE.captures(header.trim())?;
    Some((caps[1].to_lowercase(), caps[2].to_lowercase(), caps[3].to_string()))
}

fn round1(v: f64) -> f64 {
    (v * 10.0).round() / 10.0
}

fn object(attributes: Value) -> Map<String, Value> {
    match attributes {
        Value::Object(m) => m,
        _ => Map::new(),
    }
}

impl TelemetryStore {
    pub fn new() -> Self {
        Self::with_capacity(MAX_TRACES)
    }

    /// A store with its own ring buffer (benchmarks use one so they never evict real traces).
    pub fn with_capacity(capacity: usize) -> Self {
        Self { inner: Mutex::new(Inner::default()), session_start: Instant::now(), capacity: capacity.max(1) }
    }

    /// Starts a span. Its trace is `trace_id`, else the parent's trace, else a new trace.
    /// Returns `(trace id, span id)`.
    pub fn start_span(&self, name: &str, kind: SpanKind, parent_span_id: Option<&str>, trace_id: Option<&str>, attributes: Value) -> (String, String) {
        let mut inner = self.inner.lock();
        let mut trace = trace_id.map(str::to_string);
        if trace.is_none() {
            if let Some(parent) = parent_span_id {
                trace = inner.active.get(parent).map(|a| a.span.trace_id.clone()).or_else(|| {
                    inner.traces.iter().find(|(_, spans)| spans.iter().any(|s| s.span_id == parent)).map(|(id, _)| id.clone())
                });
            }
        }
        let trace_id = trace.unwrap_or_else(generate_trace_id);
        let span_id = generate_span_id();
        if inner.active.len() >= MAX_ACTIVE_SPANS {
            return (trace_id, span_id);
        }
        let span = Span {
            trace_id: trace_id.clone(),
            span_id: span_id.clone(),
            parent_span_id: parent_span_id.map(str::to_string),
            name: name.to_string(),
            kind: kind.as_str(),
            start_time: now_ms(),
            end_time: None,
            duration_ms: None,
            status: "unset",
            error_message: None,
            attributes: object(attributes),
            events: Vec::new(),
        };
        inner.active.insert(span_id.clone(), Active { span, started: Instant::now() });
        (trace_id, span_id)
    }

    pub fn record_span_event(&self, span_id: &str, name: &str, attributes: Option<Value>) {
        if let Some(active) = self.inner.lock().active.get_mut(span_id) {
            active.span.events.push(SpanEvent { name: name.to_string(), timestamp: now_ms(), attributes: attributes.map(|a| object(sanitize_json(&a))) });
        }
    }

    /// Ends an active span and files it under its trace (evicting the oldest trace when the
    /// ring buffer is full). `status` defaults to `error` when there is an error, else `ok`.
    pub fn end_span(&self, span_id: &str, status: Option<&'static str>, error_message: Option<&str>, attributes: Option<Value>) -> Option<Span> {
        let mut inner = self.inner.lock();
        let Active { mut span, started } = inner.active.remove(span_id)?;
        let duration = started.elapsed().as_secs_f64() * 1000.0;
        span.end_time = Some(span.start_time + duration.round() as i64);
        span.duration_ms = Some((duration * 1000.0).round() / 1000.0);
        span.status = status.unwrap_or(if error_message.is_some() { "error" } else { "ok" });
        span.error_message = error_message.map(redact);
        if let Some(extra) = attributes {
            span.attributes.extend(object(extra));
        }
        if !span.attributes.is_empty() {
            span.attributes = object(sanitize_json(&Value::Object(std::mem::take(&mut span.attributes))));
        }
        let trace_id = span.trace_id.clone();
        if !inner.traces.contains_key(&trace_id) {
            inner.order.push_back(trace_id.clone());
            while inner.order.len() > self.capacity {
                if let Some(oldest) = inner.order.pop_front() {
                    inner.traces.remove(&oldest);
                }
            }
        }
        inner.traces.entry(trace_id).or_default().push(span.clone());
        Some(span)
    }

    fn compile(trace_id: &str, spans: &[Span]) -> Option<Trace> {
        if spans.is_empty() {
            return None;
        }
        let mut sorted = spans.to_vec();
        sorted.sort_by_key(|s| s.start_time);
        let root = sorted.iter().find(|s| s.parent_span_id.is_none()).unwrap_or(&sorted[0]);
        let start = root.start_time;
        let end = sorted.iter().map(|s| s.start_time as f64 + s.duration_ms.unwrap_or(0.0)).fold(start as f64, f64::max);
        Some(Trace {
            trace_id: trace_id.to_string(),
            root_span_name: root.name.clone(),
            start_time: start,
            duration_ms: ((end - start as f64).max(0.0) * 1000.0).round() / 1000.0,
            span_count: sorted.len(),
            has_errors: sorted.iter().any(|s| s.status == "error"),
            spans: sorted,
        })
    }

    pub fn get_trace(&self, trace_id: &str) -> Option<Trace> {
        let inner = self.inner.lock();
        inner.traces.get(trace_id).and_then(|spans| Self::compile(trace_id, spans))
    }

    /// Most recent first, filtered, then paginated (default 50).
    pub fn list_traces(&self, f: &TraceFilter) -> (Vec<Trace>, usize) {
        let all: Vec<Trace> = {
            let inner = self.inner.lock();
            inner.order.iter().rev().filter_map(|id| inner.traces.get(id).and_then(|s| Self::compile(id, s))).collect()
        };
        let query = f.query.as_deref().map(|q| q.trim().to_lowercase()).filter(|q| !q.is_empty());
        let filtered: Vec<Trace> = all
            .into_iter()
            .filter(|t| f.has_errors.is_none_or(|e| t.has_errors == e))
            .filter(|t| f.min_duration_ms.is_none_or(|m| m <= 0.0 || t.duration_ms >= m))
            .filter(|t| {
                query.as_deref().is_none_or(|q| {
                    t.trace_id.to_lowercase().contains(q) || t.root_span_name.to_lowercase().contains(q) || t.spans.iter().any(|s| s.name.to_lowercase().contains(q))
                })
            })
            .collect();
        let total = filtered.len();
        let page = filtered.into_iter().skip(f.offset.unwrap_or(0)).take(f.limit.unwrap_or(50)).collect();
        (page, total)
    }

    pub fn trace_count(&self) -> usize {
        self.inner.lock().order.len()
    }

    /// JSON (the trace list) or OTLP/JSON (`resourceSpans`).
    pub fn export(&self, format: &str, trace_id: Option<&str>) -> Export {
        let traces = match trace_id {
            Some(id) => self.get_trace(id).into_iter().collect(),
            None => self.list_traces(&TraceFilter { limit: Some(500), ..Default::default() }).0,
        };
        let stamp = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true).replace([':', '.'], "-");
        if format == "otlp" {
            let spans: Vec<Value> = traces
                .iter()
                .flat_map(|t| t.spans.iter())
                .map(|s| {
                    let start_ns = i128::from(s.start_time) * 1_000_000;
                    let end_ns = start_ns + (s.duration_ms.unwrap_or(0.0) * 1_000_000.0).round() as i128;
                    json!({
                        "traceId": s.trace_id,
                        "spanId": s.span_id,
                        "parentSpanId": s.parent_span_id.clone().unwrap_or_default(),
                        "name": s.name,
                        "kind": match s.kind { "client" => 3, "server" => 2, _ => 1 },
                        "startTimeUnixNano": start_ns.to_string(),
                        "endTimeUnixNano": end_ns.to_string(),
                        "attributes": s.attributes.iter().map(|(k, v)| json!({
                            "key": k,
                            "value": { "stringValue": v.as_str().map(str::to_string).unwrap_or_else(|| v.to_string()) },
                        })).collect::<Vec<_>>(),
                        "status": {
                            "code": match s.status { "ok" => 1, "error" => 2, _ => 0 },
                            "description": s.error_message.clone().unwrap_or_default(),
                        },
                    })
                })
                .collect();
            let payload = json!({
                "resourceSpans": [{
                    "resource": { "attributes": [
                        { "key": "service.name", "value": { "stringValue": "conflux-desktop" } },
                        { "key": "telemetry.sdk.language", "value": { "stringValue": "rust" } },
                        { "key": "telemetry.sdk.name", "value": { "stringValue": "opentelemetry" } },
                    ] },
                    "scopeSpans": [{ "scope": { "name": "conflux.tracer", "version": "1.0.0" }, "spans": spans }],
                }],
            });
            return Export {
                data: serde_json::to_string_pretty(&payload).unwrap_or_default(),
                mime_type: "application/json".into(),
                filename: format!("conflux-otlp-traces-{stamp}.json"),
            };
        }
        Export {
            data: serde_json::to_string_pretty(&traces).unwrap_or_default(),
            mime_type: "application/json".into(),
            filename: format!("conflux-traces-{stamp}.json"),
        }
    }

    // -------------------------------------------------------------- metrics

    pub fn record_delivery_latency(&self, latency_ms: f64) {
        let m = &mut self.inner.lock().metrics;
        if m.latencies.len() >= MAX_LATENCY_SAMPLES {
            m.latencies.pop_front();
        }
        m.latencies.push_back(latency_ms.max(0.0));
    }

    pub fn record_delivery_message(&self, success: bool) {
        let m = &mut self.inner.lock().metrics;
        if success {
            m.message_count += 1;
        } else {
            m.error_count += 1;
        }
    }

    pub fn update_delivery_health(&self, ws_rtt_ms: f64, queue_depth: u64) {
        let m = &mut self.inner.lock().metrics;
        m.ws_rtt_ms = ws_rtt_ms.max(0.0);
        m.queue_depth = queue_depth;
    }

    pub fn record_agent_run_started(&self) {
        self.inner.lock().metrics.active_runs += 1;
    }

    pub fn record_agent_run_ended(&self) {
        let m = &mut self.inner.lock().metrics;
        m.active_runs = m.active_runs.saturating_sub(1);
    }

    pub fn record_token_usage(&self, prompt: u64, completion: u64) {
        let m = &mut self.inner.lock().metrics;
        m.prompt_tokens += prompt;
        m.completion_tokens += completion;
    }

    pub fn record_agent_step(&self, duration_ms: f64) {
        let m = &mut self.inner.lock().metrics;
        m.total_steps += 1;
        m.total_step_ms += duration_ms.max(0.0);
    }

    pub fn record_tool_call(&self, success: bool) {
        let m = &mut self.inner.lock().metrics;
        m.tool_calls += 1;
        if !success {
            m.tool_errors += 1;
        }
    }

    pub fn record_crash(&self) {
        let m = &mut self.inner.lock().metrics;
        m.crashes += 1;
        m.last_crash = Some(now_ms());
    }

    pub fn record_unhandled_exception(&self) {
        self.inner.lock().metrics.unhandled += 1;
    }

    pub fn metrics_summary(&self, memory_usage_mb: f64) -> MetricsSummary {
        let inner = self.inner.lock();
        let m = &inner.metrics;
        let (avg, p95) = if m.latencies.is_empty() {
            (0.0, 0.0)
        } else {
            let mut sorted: Vec<f64> = m.latencies.iter().copied().collect();
            sorted.sort_by(f64::total_cmp);
            let idx = (sorted.len() - 1).min((sorted.len() as f64 * 0.95).floor() as usize);
            (round1(sorted.iter().sum::<f64>() / sorted.len() as f64), round1(sorted[idx]))
        };
        MetricsSummary {
            delivery: DeliveryMetrics {
                avg_latency_ms: avg,
                p95_latency_ms: p95,
                message_count: m.message_count,
                error_count: m.error_count,
                ws_rtt_ms: m.ws_rtt_ms,
                queue_depth: m.queue_depth,
            },
            agent: AgentMetrics {
                active_runs: m.active_runs,
                total_tokens: m.prompt_tokens + m.completion_tokens,
                prompt_tokens: m.prompt_tokens,
                completion_tokens: m.completion_tokens,
                total_steps: m.total_steps,
                tool_calls_count: m.tool_calls,
                tool_error_count: m.tool_errors,
                avg_step_duration_ms: if m.total_steps > 0 { round1(m.total_step_ms / m.total_steps as f64) } else { 0.0 },
            },
            stability: StabilityMetrics {
                total_crashes: m.crashes,
                unhandled_exceptions: m.unhandled,
                active_session_uptime_sec: self.session_start.elapsed().as_secs(),
                memory_usage_mb: memory_usage_mb.max(0.0),
                last_crash_timestamp: m.last_crash,
            },
            timestamp: now_ms(),
        }
    }
}

// ------------------------------------------------------------------ span guard

/// An open span; ends as `ok` when dropped unless [`SpanGuard::fail`] was called.
pub struct SpanGuard<'a> {
    store: &'a TelemetryStore,
    trace_id: String,
    span_id: String,
    ended: bool,
}

impl<'a> SpanGuard<'a> {
    pub fn start(store: &'a TelemetryStore, name: &str, kind: SpanKind, attributes: Value) -> Self {
        let (trace_id, span_id) = store.start_span(name, kind, None, None, attributes);
        Self { store, trace_id, span_id, ended: false }
    }

    pub fn trace_id(&self) -> &str {
        &self.trace_id
    }

    pub fn span_id(&self) -> &str {
        &self.span_id
    }

    /// W3C `traceparent` for outbound requests made inside this span.
    pub fn trace_parent(&self) -> String {
        format_trace_parent(&self.trace_id, &self.span_id, true)
    }

    pub fn child(&self, name: &str, kind: SpanKind) -> SpanGuard<'a> {
        let (trace_id, span_id) = self.store.start_span(name, kind, Some(&self.span_id), Some(&self.trace_id), Value::Null);
        SpanGuard { store: self.store, trace_id, span_id, ended: false }
    }

    pub fn event(&self, name: &str, attributes: Option<Value>) {
        self.store.record_span_event(&self.span_id, name, attributes);
    }

    pub fn ok(mut self) {
        self.ended = true;
        self.store.end_span(&self.span_id, Some("ok"), None, None);
    }

    pub fn ok_with(mut self, attributes: Value) {
        self.ended = true;
        self.store.end_span(&self.span_id, Some("ok"), None, Some(attributes));
    }

    pub fn fail(mut self, error_message: &str) {
        self.ended = true;
        self.store.end_span(&self.span_id, Some("error"), Some(error_message), None);
    }
}

impl Drop for SpanGuard<'_> {
    fn drop(&mut self) {
        if !self.ended {
            self.store.end_span(&self.span_id, Some("ok"), None, None);
        }
    }
}

/// Starts an `internal` span on the process-wide store.
pub fn span(name: &str) -> SpanGuard<'static> {
    SpanGuard::start(store(), name, SpanKind::Internal, Value::Null)
}

/// Starts a span of `kind` with initial attributes (redacted when the span ends).
pub fn span_with(name: &str, kind: SpanKind, attributes: Value) -> SpanGuard<'static> {
    SpanGuard::start(store(), name, kind, attributes)
}

/// Runs `fut` inside a span, ending it `ok` or `error` from the result.
pub async fn with_span<T, E: std::fmt::Display>(name: &str, fut: impl std::future::Future<Output = Result<T, E>>) -> Result<T, E> {
    let guard = span(name);
    let result = fut.await;
    match &result {
        Ok(_) => guard.ok(),
        Err(e) => guard.fail(&e.to_string()),
    }
    result
}

pub fn record_delivery_latency(latency_ms: f64) {
    store().record_delivery_latency(latency_ms);
}
pub fn record_delivery_message(success: bool) {
    store().record_delivery_message(success);
}
pub fn update_delivery_health(ws_rtt_ms: f64, queue_depth: u64) {
    store().update_delivery_health(ws_rtt_ms, queue_depth);
}
pub fn record_agent_run_started() {
    store().record_agent_run_started();
}
pub fn record_agent_run_ended() {
    store().record_agent_run_ended();
}
pub fn record_token_usage(prompt: u64, completion: u64) {
    store().record_token_usage(prompt, completion);
}
pub fn record_agent_step(duration_ms: f64) {
    store().record_agent_step(duration_ms);
}
pub fn record_tool_call(success: bool) {
    store().record_tool_call(success);
}

/// Resident memory of this process in MB (one decimal).
pub fn process_memory_mb() -> f64 {
    use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, System};
    let Ok(pid) = sysinfo::get_current_pid() else { return 0.0 };
    let Ok(mut sys) = System::new() else { return 0.0 };
    sys.refresh_processes_specifics(ProcessesToUpdate::Some(&[pid]), false, ProcessRefreshKind::nothing().with_memory());
    let bytes = sys.process(pid).map(|p| p.memory()).unwrap_or(0);
    round1(bytes as f64 / (1024.0 * 1024.0))
}

// ------------------------------------------------------------------ crash log

/// One line of `<data>/crash-log.jsonl` (port of `crashMarker.ts` `CrashEventRecord`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct CrashEvent {
    pub timestamp: i64,
    #[serde(rename = "type")]
    pub kind: String,
    pub error: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stack: Option<String>,
}

pub fn crash_log_path(data_dir: &Path) -> PathBuf {
    data_dir.join("crash-log.jsonl")
}

/// Appends a redacted crash record and counts it in the stability metrics.
pub fn record_crash_event(data_dir: &Path, kind: &str, error: &str) {
    use std::io::Write;
    let event = CrashEvent { timestamp: now_ms(), kind: kind.into(), error: redact(error), stack: None };
    if let (Ok(line), Ok(mut file)) = (serde_json::to_string(&event), std::fs::OpenOptions::new().create(true).append(true).open(crash_log_path(data_dir))) {
        let _ = writeln!(file, "{line}");
    }
    // Bounded wait: this also runs from the panic hook, which may fire while the store is locked.
    if let Some(mut inner) = store().inner.try_lock_for(std::time::Duration::from_millis(50)) {
        inner.metrics.crashes += 1;
        inner.metrics.last_crash = Some(now_ms());
    }
}

/// The last `max` crash records (oldest first); unreadable lines are skipped.
pub fn recent_crash_events(data_dir: &Path, max: usize) -> Vec<CrashEvent> {
    let Ok(raw) = std::fs::read_to_string(crash_log_path(data_dir)) else { return Vec::new() };
    let events: Vec<CrashEvent> = raw.lines().filter(|l| !l.trim().is_empty()).filter_map(|l| serde_json::from_str(l).ok()).collect();
    let skip = events.len().saturating_sub(max);
    events.into_iter().skip(skip).collect()
}

/// Drops crash records older than `retention_days` (port of `crashDumpSecurity.pruneStaleCrashDumps`).
/// Returns `(pruned, remaining)`.
pub fn prune_crash_log(data_dir: &Path, retention_days: i64) -> (usize, usize) {
    let path = crash_log_path(data_dir);
    let Ok(raw) = std::fs::read_to_string(&path) else { return (0, 0) };
    let cutoff = now_ms() - retention_days.max(1) * 24 * 60 * 60 * 1000;
    let lines: Vec<&str> = raw.lines().filter(|l| !l.trim().is_empty()).collect();
    let kept: Vec<&str> = lines
        .iter()
        .copied()
        .filter(|l| serde_json::from_str::<CrashEvent>(l).map(|e| e.timestamp >= cutoff).unwrap_or(false))
        .collect();
    let pruned = lines.len() - kept.len();
    if pruned > 0 {
        let mut body = kept.join("\n");
        if !body.is_empty() {
            body.push('\n');
        }
        let _ = std::fs::write(&path, body);
    }
    (pruned, kept.len())
}

/// Records Rust panics in the crash log (the TS `uncaughtException` handler), keeping the
/// default hook's output.
pub fn init(app: &AppHandle) {
    let core = app.state::<std::sync::Arc<crate::state::Core>>().inner().clone();
    let data_dir = core.paths.data_dir.clone();
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let message = info
            .payload()
            .downcast_ref::<&str>()
            .map(|s| s.to_string())
            .or_else(|| info.payload().downcast_ref::<String>().cloned())
            .unwrap_or_else(|| "panic".into());
        let location = info.location().map(|l| format!(" at {}:{}", l.file(), l.line())).unwrap_or_default();
        let truncated: String = format!("{message}{location}").chars().take(2000).collect();
        record_crash_event(&data_dir, "main", &truncated);
        previous(info);
    }));
}

// ------------------------------------------------------------------ handlers

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListRequest {
    limit: Option<f64>,
    offset: Option<f64>,
    min_duration_ms: Option<f64>,
    has_errors: Option<bool>,
    query: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ListResponse {
    traces: Vec<Trace>,
    total_count: usize,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GetRequest {
    trace_id: String,
}

#[derive(Serialize)]
struct GetResponse {
    trace: Option<Trace>,
}

#[derive(Serialize)]
struct MetricsResponse {
    metrics: MetricsSummary,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExportRequest {
    format: String,
    trace_id: Option<String>,
}

fn parse_filter(req: ListRequest) -> IpcResult<TraceFilter> {
    let limit = req.limit.map(|v| int_in("limit", v, Some(1.0), Some(500.0))).transpose()?;
    let offset = req.offset.map(|v| int_in("offset", v, Some(0.0), None)).transpose()?;
    if req.min_duration_ms.is_some_and(|v| !v.is_finite() || v < 0.0) {
        return Err(IpcError::invalid("minDurationMs must be a non-negative number."));
    }
    Ok(TraceFilter {
        limit: limit.map(|v| v as usize),
        offset: offset.map(|v| v as usize),
        min_duration_ms: req.min_duration_ms,
        has_errors: req.has_errors,
        query: req.query,
    })
}

pub fn register(r: &mut Registry) {
    r.add("telemetry:listTraces", |_ctx: Ctx, req: ListRequest| async move {
        let (traces, total_count) = store().list_traces(&parse_filter(req)?);
        Ok(ListResponse { traces, total_count })
    });

    r.add("telemetry:getTrace", |_ctx: Ctx, req: GetRequest| async move {
        if req.trace_id.is_empty() {
            return Err(IpcError::invalid("traceId must not be empty."));
        }
        Ok(GetResponse { trace: store().get_trace(&req.trace_id) })
    });

    r.add("telemetry:getMetricsSummary", |_ctx: Ctx, _: NoArgs| async move {
        let memory = tokio::task::spawn_blocking(process_memory_mb).await.unwrap_or(0.0);
        Ok(MetricsResponse { metrics: store().metrics_summary(memory) })
    });

    r.add("telemetry:exportTraces", |_ctx: Ctx, req: ExportRequest| async move {
        if !matches!(req.format.as_str(), "json" | "otlp") {
            return Err(IpcError::invalid("format must be one of: json, otlp."));
        }
        Ok(store().export(&req.format, req.trace_id.as_deref()))
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spans_nest_into_traces_and_redact() {
        let s = TelemetryStore::new();
        let root = SpanGuard::start(&s, "ipc.git:clone", SpanKind::Server, json!({ "token": "abc", "repo": "x" }));
        let child = root.child("git.fetch", SpanKind::Client);
        child.event("progress", Some(json!({ "pct": 50 })));
        child.fail("auth failed: Bearer abcdefghijklmnopqrstuvwxyz");
        let trace_id = root.trace_id().to_string();
        root.ok();

        let t = s.get_trace(&trace_id).unwrap();
        assert_eq!(t.span_count, 2);
        assert_eq!(t.root_span_name, "ipc.git:clone");
        assert!(t.has_errors);
        let root_span = t.spans.iter().find(|x| x.parent_span_id.is_none()).unwrap();
        assert_eq!(root_span.attributes["token"], "[REDACTED]");
        let child_span = t.spans.iter().find(|x| x.parent_span_id.is_some()).unwrap();
        assert_eq!(child_span.events.len(), 1);
        assert!(child_span.error_message.as_deref().unwrap().contains("[REDACTED:BEARER_HEADER]"));

        let v = serde_json::to_value(&t).unwrap();
        assert!(v["spans"][0].get("parentSpanId").is_none() || v["spans"][1].get("parentSpanId").is_none());
        assert!(v["spans"][0]["durationMs"].is_number());
    }

    #[test]
    fn ring_buffer_is_bounded_and_listing_filters() {
        let s = TelemetryStore::with_capacity(5);
        for i in 0..8 {
            let g = SpanGuard::start(&s, &format!("tick.{i}"), SpanKind::Internal, Value::Null);
            if i == 7 {
                g.fail("boom");
            }
        }
        assert_eq!(s.trace_count(), 5);
        let (all, total) = s.list_traces(&TraceFilter::default());
        assert_eq!(total, 5);
        assert_eq!(all[0].root_span_name, "tick.7", "most recent first");
        let (errs, n) = s.list_traces(&TraceFilter { has_errors: Some(true), ..Default::default() });
        assert_eq!((n, errs[0].root_span_name.as_str()), (1, "tick.7"));
        let (q, n) = s.list_traces(&TraceFilter { query: Some("TICK.4".into()), ..Default::default() });
        assert_eq!((n, q[0].root_span_name.as_str()), (1, "tick.4"));
        let (page, n) = s.list_traces(&TraceFilter { limit: Some(2), offset: Some(1), ..Default::default() });
        assert_eq!((page.len(), n), (2, 5));
    }

    #[test]
    fn exports_json_and_otlp() {
        let s = TelemetryStore::new();
        let g = SpanGuard::start(&s, "a", SpanKind::Client, json!({ "n": 1 }));
        let id = g.trace_id().to_string();
        g.ok();
        let otlp = s.export("otlp", Some(&id));
        assert!(otlp.filename.starts_with("conflux-otlp-traces-"));
        let v: Value = serde_json::from_str(&otlp.data).unwrap();
        let span = &v["resourceSpans"][0]["scopeSpans"][0]["spans"][0];
        assert_eq!(span["kind"], 3);
        assert_eq!(span["status"]["code"], 1);
        assert_eq!(span["attributes"][0]["value"]["stringValue"], "1");
        assert!(span["startTimeUnixNano"].as_str().unwrap().ends_with("000000"));
        let json_export = s.export("json", None);
        let list: Value = serde_json::from_str(&json_export.data).unwrap();
        assert_eq!(list.as_array().unwrap().len(), 1);
    }

    #[test]
    fn metrics_summary_matches_contract() {
        let s = TelemetryStore::new();
        for v in [10.0, 20.0, 30.0] {
            s.record_delivery_latency(v);
        }
        s.record_delivery_message(true);
        s.record_delivery_message(false);
        s.record_agent_run_started();
        s.record_agent_run_ended();
        s.record_agent_run_ended();
        s.record_token_usage(100, 50);
        s.record_agent_step(10.0);
        s.record_agent_step(20.0);
        s.record_tool_call(false);
        let m = s.metrics_summary(12.3);
        assert_eq!(m.delivery.avg_latency_ms, 20.0);
        assert_eq!(m.delivery.p95_latency_ms, 30.0);
        assert_eq!((m.delivery.message_count, m.delivery.error_count), (1, 1));
        assert_eq!(m.agent.active_runs, 0);
        assert_eq!(m.agent.total_tokens, 150);
        assert_eq!(m.agent.avg_step_duration_ms, 15.0);
        assert_eq!(m.agent.tool_error_count, 1);
        let v = serde_json::to_value(&m).unwrap();
        assert!(v["stability"].get("lastCrashTimestamp").is_none());
        assert_eq!(v["stability"]["memoryUsageMb"], 12.3);
        assert!(v["agent"]["toolCallsCount"].is_u64());
    }

    #[test]
    fn trace_parent_roundtrips() {
        let header = format_trace_parent(&"A".repeat(32), &"b".repeat(16), true);
        let (t, s, flags) = parse_trace_parent(&header).unwrap();
        assert_eq!((t.as_str(), s.as_str(), flags.as_str()), ("a".repeat(32).as_str(), "b".repeat(16).as_str(), "01"));
        assert!(parse_trace_parent("01-xyz").is_none());
    }

    #[test]
    fn crash_log_appends_reads_and_prunes() {
        let dir = std::env::temp_dir().join(format!("conflux-crash-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let old = CrashEvent { timestamp: now_ms() - 30 * 24 * 3600 * 1000, kind: "main".into(), error: "old".into(), stack: None };
        std::fs::write(crash_log_path(&dir), format!("{}\nnot json\n", serde_json::to_string(&old).unwrap())).unwrap();
        record_crash_event(&dir, "main", "token=ghp_abcdefghijklmnopqrstuvwxyz0123456789AB");
        let recent = recent_crash_events(&dir, 20);
        assert_eq!(recent.len(), 2);
        assert!(recent[1].error.contains("[REDACTED:GITHUB_TOKEN]"));
        assert_eq!(prune_crash_log(&dir, 7), (2, 1), "the stale record and the corrupt line are dropped");
        assert_eq!(recent_crash_events(&dir, 20).len(), 1);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn list_request_refinements() {
        let bad = |v: Value| parse_filter(serde_json::from_value(v).unwrap()).unwrap_err().code;
        assert_eq!(bad(json!({ "limit": 0 })), "INVALID_PAYLOAD");
        assert_eq!(bad(json!({ "limit": 501 })), "INVALID_PAYLOAD");
        assert_eq!(bad(json!({ "offset": -1 })), "INVALID_PAYLOAD");
        assert_eq!(bad(json!({ "minDurationMs": -1 })), "INVALID_PAYLOAD");
        assert!(parse_filter(serde_json::from_value(json!({ "limit": 10, "query": "x" })).unwrap()).is_ok());
    }
}
