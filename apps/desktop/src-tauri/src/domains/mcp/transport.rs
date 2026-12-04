//! MCP transports (port of `mcp/mcpProcessManager.ts#StdioMcpProcess`, plus the SSE and
//! WebSocket transports the TS declared but never implemented).
//!
//! - **stdio:** the server is a child process started from an argument array (never a shell)
//!   with [`process::agent_env`] (no model-provider keys) plus its sanitised configured env.
//!   Output is bounded ([`MAX_MESSAGE_BYTES`] per line, stderr discarded), the child is killed
//!   on stop/unregister/revoke/app exit (`kill_on_drop`, and the whole process tree on Windows).
//! - **websocket / sse:** the URL must pass [`ssrf::validate_url_safety`] (strict in the app);
//!   connections are pinned to the checked addresses, redirects are refused and the SSE
//!   message endpoint must stay on the same origin.
//!
//! Everything a server sends is untrusted: only JSON-RPC responses to our own pending requests
//! are used, the rest is ignored.

use std::collections::{BTreeMap, HashMap};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use futures_util::{SinkExt, StreamExt};
use parking_lot::Mutex;
use serde_json::{json, Value};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::oneshot;
use tokio::task::AbortHandle;
use tokio_tungstenite::tungstenite::Message;

use super::guards::safe_text;
use crate::services::{process, ssrf, tasks};

/// Largest JSON-RPC message (stdio line, WebSocket message or SSE event) accepted from a server.
pub const MAX_MESSAGE_BYTES: usize = 8 * 1024 * 1024;
pub const DEFAULT_REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

pub fn process_error(server_id: &str, message: impl std::fmt::Display) -> String {
    format!("MCP Process error for server '{server_id}': {message}")
}

// ------------------------------------------------------------------ JSON-RPC core

type Reply = Result<Value, String>;

/// Request bookkeeping shared by every transport.
pub struct RpcCore {
    server_id: String,
    pending: Mutex<HashMap<i64, oneshot::Sender<Reply>>>,
    next_id: AtomicI64,
    alive: AtomicBool,
}

impl RpcCore {
    pub fn new(server_id: &str) -> Arc<Self> {
        Arc::new(Self { server_id: server_id.into(), pending: Mutex::new(HashMap::new()), next_id: AtomicI64::new(1), alive: AtomicBool::new(true) })
    }

    pub fn is_alive(&self) -> bool {
        self.alive.load(Ordering::SeqCst)
    }

    fn err(&self, message: impl std::fmt::Display) -> String {
        process_error(&self.server_id, message)
    }

    /// One message from the server. Only responses to our pending requests are used.
    pub fn handle_message(&self, text: &str) {
        let Ok(msg) = serde_json::from_str::<Value>(text.trim()) else { return };
        if msg.get("method").is_some() {
            return; // server → client requests/notifications are not acted on
        }
        let Some(id) = msg.get("id").and_then(Value::as_i64) else { return };
        let Some(tx) = self.pending.lock().remove(&id) else { return };
        let reply = match msg.get("error").filter(|e| !e.is_null()) {
            Some(e) => {
                let code = e.get("code").map(Value::to_string).unwrap_or_default();
                let message = e.get("message").and_then(Value::as_str).unwrap_or("");
                Err(self.err(format!("RPC Error [{code}]: {}", safe_text(message))))
            }
            None => Ok(msg.get("result").cloned().unwrap_or(Value::Null)),
        };
        let _ = tx.send(reply);
    }

    pub fn fail_all(&self, message: &str) {
        self.alive.store(false, Ordering::SeqCst);
        let pending: Vec<_> = self.pending.lock().drain().collect();
        for (_, tx) in pending {
            let _ = tx.send(Err(self.err(message)));
        }
    }
}

#[async_trait]
pub trait McpConnection: Send + Sync {
    fn rpc(&self) -> &RpcCore;
    /// Writes one serialized JSON-RPC message.
    async fn send_raw(&self, message: String) -> Result<(), String>;
    /// Terminates the connection (and the child process). Idempotent.
    async fn kill(&self);
    fn pid(&self) -> Option<u32> {
        None
    }
    fn is_alive(&self) -> bool {
        self.rpc().is_alive()
    }
}

/// Sends a request and waits for its response (`sendRequest`).
pub async fn request(conn: &dyn McpConnection, method: &str, params: Option<Value>, timeout: Duration) -> Result<Value, String> {
    let core = conn.rpc();
    if !core.is_alive() {
        return Err(core.err("Cannot send request: process is not running."));
    }
    let id = core.next_id.fetch_add(1, Ordering::SeqCst);
    let mut msg = json!({ "jsonrpc": "2.0", "id": id, "method": method });
    if let Some(p) = params {
        msg["params"] = p;
    }
    let (tx, rx) = oneshot::channel();
    core.pending.lock().insert(id, tx);
    if let Err(e) = conn.send_raw(msg.to_string()).await {
        core.pending.lock().remove(&id);
        return Err(core.err(format!("Failed writing to process stdin: {e}")));
    }
    match tokio::time::timeout(timeout, rx).await {
        Ok(Ok(reply)) => reply,
        Ok(Err(_)) => Err(core.err("Process terminated.")),
        Err(_) => {
            core.pending.lock().remove(&id);
            Err(core.err(format!("Request '{method}' timed out after {}ms", timeout.as_millis())))
        }
    }
}

/// Best-effort notification (`sendNotification`).
pub async fn notify(conn: &dyn McpConnection, method: &str, params: Option<Value>) {
    if !conn.is_alive() {
        return;
    }
    let mut msg = json!({ "jsonrpc": "2.0", "method": method });
    if let Some(p) = params {
        msg["params"] = p;
    }
    let _ = conn.send_raw(msg.to_string()).await;
}

// ------------------------------------------------------------------ bounded line framing

/// Splits a byte stream into lines; a line longer than `max` is dropped whole.
pub struct LineFramer {
    buf: Vec<u8>,
    max: usize,
    discarding: bool,
}

impl LineFramer {
    pub fn new(max: usize) -> Self {
        Self { buf: Vec::new(), max, discarding: false }
    }

    pub fn push(&mut self, chunk: &[u8], mut on_line: impl FnMut(&str)) {
        for &b in chunk {
            if b == b'\n' {
                if !self.discarding {
                    on_line(&String::from_utf8_lossy(&self.buf));
                }
                self.buf.clear();
                self.discarding = false;
            } else if !self.discarding {
                if self.buf.len() >= self.max {
                    self.buf.clear();
                    self.discarding = true;
                } else {
                    self.buf.push(b);
                }
            }
        }
    }
}

async fn drain<R: AsyncRead + Unpin>(mut r: R) {
    let mut chunk = [0u8; 8192];
    while matches!(r.read(&mut chunk).await, Ok(n) if n > 0) {}
}

// ------------------------------------------------------------------ stdio

pub struct StdioConnection {
    core: Arc<RpcCore>,
    stdin: tokio::sync::Mutex<Option<ChildStdin>>,
    child: tokio::sync::Mutex<Option<Child>>,
    tasks: Mutex<Vec<AbortHandle>>,
    pid: Option<u32>,
}

impl StdioConnection {
    /// Spawns `command args…` (argument array, no shell) with the agent environment plus the
    /// server's sanitised env overrides.
    pub fn spawn(server_id: &str, command: &str, args: &[String], env: &BTreeMap<String, String>) -> Result<Arc<Self>, String> {
        let overrides: Vec<(&str, &str)> = env.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
        let mut cmd = Command::new(command);
        cmd.args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .env_clear()
            .envs(process::agent_env(&overrides));
        process::no_window(&mut cmd);
        let mut child = cmd.spawn().map_err(|e| process_error(server_id, format!("Failed to spawn process: {e}")))?;
        let core = RpcCore::new(server_id);
        let stdin = child.stdin.take();
        let stdout = child.stdout.take().ok_or_else(|| process_error(server_id, "Standard IO streams unavailable."))?;
        let stderr = child.stderr.take();
        let pid = child.id();

        let reader_core = core.clone();
        let reader = tasks::spawn(async move {
            let mut stdout = stdout;
            let mut framer = LineFramer::new(MAX_MESSAGE_BYTES);
            let mut chunk = vec![0u8; 64 * 1024];
            loop {
                match stdout.read(&mut chunk).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => framer.push(&chunk[..n], |line| reader_core.handle_message(line)),
                }
            }
            reader_core.fail_all("Process exited unexpectedly.");
        });
        let mut handles = vec![reader];
        if let Some(stderr) = stderr {
            handles.push(tasks::spawn(drain(stderr)));
        }
        Ok(Arc::new(Self {
            core,
            stdin: tokio::sync::Mutex::new(stdin),
            child: tokio::sync::Mutex::new(Some(child)),
            tasks: Mutex::new(handles),
            pid,
        }))
    }
}

/// Kills `pid` and its descendants (Windows: servers launched through a wrapper spawn children).
#[cfg(windows)]
async fn kill_tree(pid: u32) {
    let args = vec!["/PID".to_string(), pid.to_string(), "/T".to_string(), "/F".to_string()];
    let _ = process::run(process::Spec::new("taskkill", &args).timeout(Duration::from_secs(5))).await;
}

#[async_trait]
impl McpConnection for StdioConnection {
    fn rpc(&self) -> &RpcCore {
        &self.core
    }

    async fn send_raw(&self, message: String) -> Result<(), String> {
        let mut guard = self.stdin.lock().await;
        let stdin = guard.as_mut().ok_or("stdin closed")?;
        stdin.write_all(format!("{message}\n").as_bytes()).await.map_err(|e| e.to_string())?;
        stdin.flush().await.map_err(|e| e.to_string())
    }

    async fn kill(&self) {
        self.core.fail_all("Process terminated.");
        self.stdin.lock().await.take();
        if let Some(mut child) = self.child.lock().await.take() {
            #[cfg(windows)]
            if let Some(pid) = child.id() {
                kill_tree(pid).await;
            }
            let _ = child.start_kill();
            let _ = tokio::time::timeout(Duration::from_secs(5), child.wait()).await;
        }
        for h in self.tasks.lock().drain(..) {
            h.abort();
        }
    }

    fn pid(&self) -> Option<u32> {
        self.pid
    }
}

// ------------------------------------------------------------------ network helpers

/// SSRF-checks `url` (`http`/`https` form) and returns the addresses it may connect to.
async fn checked(url: &url::Url, opts: ssrf::Options) -> Result<ssrf::CheckedUrl, String> {
    ssrf::validate_url_safety(url.as_str(), opts).await.map_err(|reason| format!("Outbound request blocked: {reason}"))
}

// ------------------------------------------------------------------ websocket

type WsStream = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

pub struct WebSocketConnection {
    core: Arc<RpcCore>,
    sink: tokio::sync::Mutex<futures_util::stream::SplitSink<WsStream, Message>>,
    reader: AbortHandle,
}

impl WebSocketConnection {
    pub async fn connect(server_id: &str, raw_url: &str, opts: ssrf::Options) -> Result<Arc<Self>, String> {
        let err = |m: String| process_error(server_id, m);
        let url = url::Url::parse(raw_url.trim()).map_err(|_| err("Malformed WebSocket URL.".into()))?;
        let http_scheme = match url.scheme() {
            "ws" => "http",
            "wss" => "https",
            other => return Err(err(format!("WebSocket transport requires a ws: or wss: URL (got '{other}:')."))),
        };
        let mut http_url = url.clone();
        http_url.set_scheme(http_scheme).map_err(|_| err("Malformed WebSocket URL.".into()))?;
        let target = checked(&http_url, opts).await.map_err(err)?;
        let tcp = tokio::time::timeout(CONNECT_TIMEOUT, tokio::net::TcpStream::connect(&target.addrs[..]))
            .await
            .map_err(|_| err("Connection timed out.".into()))?
            .map_err(|e| err(format!("Connection failed: {}", e.kind())))?;
        let config = tokio_tungstenite::tungstenite::protocol::WebSocketConfig::default()
            .max_message_size(Some(MAX_MESSAGE_BYTES))
            .max_frame_size(Some(MAX_MESSAGE_BYTES));
        let (ws, _) = tokio::time::timeout(CONNECT_TIMEOUT, tokio_tungstenite::client_async_tls_with_config(url.as_str(), tcp, Some(config), None))
            .await
            .map_err(|_| err("WebSocket handshake timed out.".into()))?
            .map_err(|e| err(format!("WebSocket handshake failed: {}", safe_text(&e.to_string()))))?;
        let (sink, mut stream) = ws.split();
        let core = RpcCore::new(server_id);
        let reader_core = core.clone();
        let reader = tasks::spawn(async move {
            while let Some(msg) = stream.next().await {
                match msg {
                    Ok(Message::Text(text)) => reader_core.handle_message(text.as_str()),
                    Ok(Message::Close(_)) | Err(_) => break,
                    Ok(_) => {}
                }
            }
            reader_core.fail_all("Connection closed.");
        });
        Ok(Arc::new(Self { core, sink: tokio::sync::Mutex::new(sink), reader }))
    }
}

#[async_trait]
impl McpConnection for WebSocketConnection {
    fn rpc(&self) -> &RpcCore {
        &self.core
    }

    async fn send_raw(&self, message: String) -> Result<(), String> {
        self.sink.lock().await.send(Message::Text(message.into())).await.map_err(|e| safe_text(&e.to_string()))
    }

    async fn kill(&self) {
        self.core.fail_all("Process terminated.");
        let _ = tokio::time::timeout(Duration::from_secs(2), async { self.sink.lock().await.close().await }).await;
        self.reader.abort();
    }
}

// ------------------------------------------------------------------ SSE (HTTP + Server-Sent Events)

pub struct SseConnection {
    core: Arc<RpcCore>,
    client: reqwest::Client,
    endpoint: url::Url,
    reader: AbortHandle,
}

/// Parses one SSE event block into (event name, data).
fn parse_sse_event(block: &str) -> (String, String) {
    let mut event = String::from("message");
    let mut data: Vec<&str> = Vec::new();
    for line in block.lines() {
        if let Some(v) = line.strip_prefix("event:") {
            event = v.trim().to_string();
        } else if let Some(v) = line.strip_prefix("data:") {
            data.push(v.strip_prefix(' ').unwrap_or(v));
        }
    }
    (event, data.join("\n"))
}

fn same_origin(a: &url::Url, b: &url::Url) -> bool {
    a.scheme() == b.scheme() && a.host_str() == b.host_str() && a.port_or_known_default() == b.port_or_known_default()
}

impl SseConnection {
    pub async fn connect(server_id: &str, raw_url: &str, opts: ssrf::Options) -> Result<Arc<Self>, String> {
        let err = |m: String| process_error(server_id, m);
        let url = url::Url::parse(raw_url.trim()).map_err(|_| err("Malformed SSE URL.".into()))?;
        let target = checked(&url, opts).await.map_err(err)?;
        let mut builder = reqwest::Client::builder()
            .user_agent(concat!("CONFLUX-Desktop/", env!("CARGO_PKG_VERSION")))
            .connect_timeout(CONNECT_TIMEOUT)
            .redirect(reqwest::redirect::Policy::none());
        if let Some(url::Host::Domain(host)) = url.host() {
            builder = builder.resolve_to_addrs(host, &target.addrs);
        }
        if target.addrs.iter().all(|a| ssrf::is_loopback_addr(a.ip())) {
            builder = builder.no_proxy();
        }
        let client = builder.build().map_err(|_| err("The outbound HTTP client could not be created.".into()))?;
        let res = tokio::time::timeout(CONNECT_TIMEOUT, client.get(url.clone()).header("Accept", "text/event-stream").send())
            .await
            .map_err(|_| err("SSE connection timed out.".into()))?
            .map_err(|e| err(crate::domains::integrations::net_error(e)))?;
        if !res.status().is_success() {
            return Err(err(format!("SSE endpoint answered HTTP {}.", res.status().as_u16())));
        }

        let core = RpcCore::new(server_id);
        let (endpoint_tx, endpoint_rx) = oneshot::channel::<Result<url::Url, String>>();
        let reader_core = core.clone();
        let base = url.clone();
        let reader = tasks::spawn(async move {
            let mut endpoint_tx = Some(endpoint_tx);
            let mut stream = res.bytes_stream();
            let mut buf = String::new();
            'outer: while let Some(chunk) = stream.next().await {
                let Ok(chunk) = chunk else { break };
                buf.push_str(&String::from_utf8_lossy(&chunk).replace("\r\n", "\n"));
                if buf.len() > MAX_MESSAGE_BYTES {
                    break; // oversized event: drop the connection rather than buffer without bound
                }
                while let Some(pos) = buf.find("\n\n") {
                    let block: String = buf.drain(..pos + 2).collect();
                    let (event, data) = parse_sse_event(&block);
                    if event == "endpoint" {
                        let resolved = base
                            .join(data.trim())
                            .ok()
                            .filter(|u| same_origin(u, &base))
                            .ok_or_else(|| "SSE server announced a message endpoint on another origin.".to_string());
                        let failed = resolved.is_err();
                        if let Some(tx) = endpoint_tx.take() {
                            let _ = tx.send(resolved);
                        }
                        if failed {
                            break 'outer;
                        }
                    } else if event == "message" {
                        reader_core.handle_message(&data);
                    }
                }
            }
            reader_core.fail_all("Connection closed.");
        });
        let endpoint = match tokio::time::timeout(CONNECT_TIMEOUT, endpoint_rx).await {
            Ok(Ok(Ok(endpoint))) => endpoint,
            Ok(Ok(Err(e))) => {
                reader.abort();
                return Err(err(e));
            }
            _ => {
                reader.abort();
                return Err(err("SSE server did not announce a message endpoint.".into()));
            }
        };
        Ok(Arc::new(Self { core, client, endpoint, reader }))
    }
}

#[async_trait]
impl McpConnection for SseConnection {
    fn rpc(&self) -> &RpcCore {
        &self.core
    }

    async fn send_raw(&self, message: String) -> Result<(), String> {
        let res = self
            .client
            .post(self.endpoint.clone())
            .timeout(ssrf::REQUEST_TIMEOUT)
            .header("Content-Type", "application/json")
            .body(message)
            .send()
            .await
            .map_err(crate::domains::integrations::net_error)?;
        if res.status().is_success() { Ok(()) } else { Err(format!("HTTP {}", res.status().as_u16())) }
    }

    async fn kill(&self) {
        self.core.fail_all("Process terminated.");
        self.reader.abort();
    }
}

// ------------------------------------------------------------------ handshake

/// Opens the transport for `transport` and performs the MCP `initialize` handshake. A failed
/// handshake kills the connection.
pub async fn open(
    server_id: &str,
    transport: &str,
    command: &str,
    args: &[String],
    env: &BTreeMap<String, String>,
    url: Option<&str>,
    opts: ssrf::Options,
) -> Result<Arc<dyn McpConnection>, String> {
    let conn: Arc<dyn McpConnection> = match transport {
        "sse" => SseConnection::connect(server_id, url.ok_or_else(|| process_error(server_id, "SSE transport requires a URL."))?, opts).await?,
        "websocket" => {
            WebSocketConnection::connect(server_id, url.ok_or_else(|| process_error(server_id, "WebSocket transport requires a URL."))?, opts).await?
        }
        _ => StdioConnection::spawn(server_id, command, args, env)?,
    };
    let params = json!({
        "protocolVersion": super::manifest::PROTOCOL_VERSION,
        "capabilities": { "roots": { "listChanged": true }, "sampling": {} },
        "clientInfo": { "name": "Conflux", "version": "0.1.0" },
    });
    if let Err(e) = request(conn.as_ref(), "initialize", Some(params), DEFAULT_REQUEST_TIMEOUT).await {
        conn.kill().await;
        return Err(process_error(server_id, format!("Failed MCP initialize handshake: {e}")));
    }
    notify(conn.as_ref(), "notifications/initialized", None).await;
    Ok(conn)
}
