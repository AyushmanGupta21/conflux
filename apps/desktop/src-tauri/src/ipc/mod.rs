//! The CONFLUX bridge (replaces Electron's `ipcMain.handle` + preload).
//!
//! The renderer is untrusted. It can only reach the single `ipc` command, which:
//!   1. accepts calls from the main window only,
//!   2. looks the channel up in a fixed registry (unknown channel → error),
//!   3. deserializes the request into the handler's typed struct (unknown fields rejected),
//!   4. runs the desktop policy check for the channel,
//!   5. runs the handler and wraps the outcome in the `IpcResult` envelope
//!      (`{ ok: true, data }` / `{ ok: false, error: { code, message } }`).

pub mod policy;

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State, Webview};

use crate::error::{IpcError, IpcResult};
use crate::state::Core;

/// What every handler receives: the app handle (events, windows) and shared state.
#[derive(Clone)]
pub struct Ctx {
    pub app: AppHandle,
    pub core: Arc<Core>,
}

impl Ctx {
    /// Pushes an event to the renderer (replaces `webContents.send`).
    pub fn emit<P: Serialize + Clone>(&self, event: &str, payload: P) {
        if let Err(e) = self.app.emit_to("main", event, payload) {
            log::warn!("emit {event} failed: {e}");
        }
    }
}

type HandlerFuture = Pin<Box<dyn Future<Output = IpcResult<Value>> + Send>>;
type Handler = Arc<dyn Fn(Ctx, Value) -> HandlerFuture + Send + Sync>;

#[derive(Default)]
pub struct Registry {
    handlers: HashMap<&'static str, Handler>,
}

impl Registry {
    /// Registers a typed handler. The request is deserialized strictly before the handler
    /// (and therefore any privileged operation) runs.
    pub fn add<Req, Resp, F, Fut>(&mut self, channel: &'static str, f: F)
    where
        Req: DeserializeOwned + Send + 'static,
        Resp: Serialize + Send + 'static,
        F: Fn(Ctx, Req) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = IpcResult<Resp>> + Send + 'static,
    {
        let f = Arc::new(f);
        let handler: Handler = Arc::new(move |ctx: Ctx, raw: Value| {
            let f = f.clone();
            Box::pin(async move {
                let request: Req = serde_json::from_value(raw)
                    .map_err(|e| IpcError::invalid(format!("Invalid payload for channel \"{channel}\": {e}")))?;
                let response = f(ctx, request).await?;
                Ok(serde_json::to_value(response)?)
            })
        });
        if self.handlers.insert(channel, handler).is_some() {
            panic!("IPC channel registered twice: {channel}");
        }
    }

    pub fn channels(&self) -> impl Iterator<Item = &&'static str> {
        self.handlers.keys()
    }

    pub fn len(&self) -> usize {
        self.handlers.len()
    }

    /// Parse → policy → handler, without the span the `ipc` command adds (the benchmark
    /// suite dispatches through here).
    pub(crate) async fn dispatch(&self, ctx: Ctx, channel: &str, request: Value) -> IpcResult<Value> {
        let handler = self
            .handlers
            .get(channel)
            .ok_or_else(|| IpcError::invalid(format!("Unknown channel \"{channel}\".")))?
            .clone();
        policy::check(&ctx, channel, &request)?;
        handler(ctx, request).await
    }
}

/// Requests with no payload (`null`/`undefined` arrive normalised to `{}`).
/// Like the zod schemas it replaces, unknown fields are ignored rather than rejected.
#[derive(Debug, Default, Deserialize)]
pub struct NoArgs {}

/// The only Tauri command the renderer may call (see `capabilities/default.json`).
#[tauri::command]
pub async fn ipc(webview: Webview, app: AppHandle, core: State<'_, Arc<Core>>, channel: String, request: Value) -> Result<Value, ()> {
    if webview.label() != "main" {
        return Ok(envelope(Err(IpcError::unauthorized("Calls are only accepted from the main window."))));
    }
    // `null` requests are normalised so handlers taking `NoArgs` accept both forms.
    let request = if request.is_null() { Value::Object(Default::default()) } else { request };
    let ctx = Ctx { app: app.clone(), core: core.inner().clone() };
    let registry = app.state::<Arc<Registry>>().inner().clone();
    let started = std::time::Instant::now();
    // One `ipc.<channel>` server span per known channel (not `telemetry:*`, which reads them).
    let span = (registry.handlers.contains_key(channel.as_str()) && !channel.starts_with("telemetry:"))
        .then(|| crate::domains::telemetry::span_with(&format!("ipc.{channel}"), crate::domains::telemetry::SpanKind::Server, Value::Null));
    let result = registry.dispatch(ctx, &channel, request).await;
    if let Some(span) = span {
        match &result {
            Ok(_) => span.ok(),
            Err(e) => span.fail(&format!("{}: {}", e.code, e.message)),
        }
    }
    if let Err(e) = &result {
        log::debug!("ipc {channel} failed after {:?}: {}", started.elapsed(), e.code);
    }
    Ok(envelope(result))
}

fn envelope(result: IpcResult<Value>) -> Value {
    match result {
        Ok(data) => json!({ "ok": true, "data": data }),
        Err(e) => json!({ "ok": false, "error": { "code": e.code, "message": e.message } }),
    }
}
