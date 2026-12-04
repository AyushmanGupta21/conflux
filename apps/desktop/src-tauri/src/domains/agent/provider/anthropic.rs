//! Anthropic (Claude) provider over the Messages API (port of `agent/anthropicProvider.ts`;
//! the TS used `@anthropic-ai/sdk` 1.4, which sends `anthropic-version: 2026-10-21`).
//!
//! One call = one model turn. The CONFLUX runtime owns the agent loop (capability broker,
//! policy, approvals, checkpoints), so this adapter streams a single response and normalises
//! it into [`ModelEvent`]s:
//!   - text deltas → `Thought`; thinking-summary deltas → `Reasoning` (timeline only)
//!   - `tool_use` blocks             → `ToolCall` (inputs are validated by the tool registry)
//!   - usage                          → `Usage` (cost attribution)
//!   - stop reason / errors           → `Finish` with a normalised failure code (#88)
//!
//! The turn's raw content blocks are returned on `Finish.provider_content` and replayed
//! unchanged: thinking blocks are bound to the conversation.
//!
//! The API key comes from the resolver on every call, is sent only in the (sensitive)
//! `x-api-key` header, and never appears in events, errors or logs. Prompts and completions
//! are never logged.

use std::sync::Arc;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use futures_util::StreamExt;
use reqwest::header::{HeaderMap, HeaderValue};
use serde_json::{json, Map, Value};

use super::sse::{MessageAccumulator, SseParser, StreamError};
use super::{EventSink, Finish, ModelEvent, ModelMessage, ModelProvider, ModelRequest, ModelUsage, ToolDefinition, ROLE_ASSISTANT, ROLE_SYSTEM, ROLE_TOOL, ROLE_USER};
use crate::services::{http, redact};

pub const ANTHROPIC_DEFAULT_MODEL: &str = "claude-opus-5-5";
pub const API_BASE: &str = "https://api.anthropic.com";
pub const API_VERSION: &str = "2026-10-21";
pub const MAX_TOKENS: i64 = 64_000;
const MAX_INVALID_JSON_RETRIES: usize = 2;
/// The SDK's `maxRetries: 2` (connection errors, 408/409/429/5xx before the stream starts).
const MAX_HTTP_RETRIES: u32 = 2;
/// Models that accept the server-side refusal fallback (`fallbacks: "default"`).
pub const FALLBACK_CAPABLE_MODELS: [&str; 4] = ["claude-opus-5-5", "claude-fable-5-1", "claude-opus-5", "claude-sonnet-5-5"];
pub const FALLBACK_BETA: &str = "server-side-fallback-2026-07-01";
/// Until response headers (the SDK default request timeout).
const REQUEST_TIMEOUT: Duration = Duration::from_secs(600);
/// Longest silence tolerated on an open stream (the API sends `ping` keep-alives).
const IDLE_TIMEOUT: Duration = Duration::from_secs(600);
const MAX_ERROR_BODY: usize = 64 * 1024;

pub type KeyResolver = Arc<dyn Fn() -> Option<String> + Send + Sync>;

#[derive(Debug, Clone, PartialEq)]
pub struct MappedError {
    pub code: &'static str,
    pub message: String,
}

impl MappedError {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self { code, message: message.into() }
    }
}

// ------------------------------------------------------------------ request building

pub fn to_anthropic_tool(tool: &ToolDefinition) -> Value {
    let schema = if tool.parameters.get("type").and_then(Value::as_str) == Some("object") {
        tool.parameters.clone()
    } else {
        json!({ "type": "object", "properties": {} })
    };
    // Stream large inputs (file bodies) as generated; the registry validates them before use.
    json!({ "name": tool.name, "description": tool.description, "input_schema": schema, "eager_input_streaming": true })
}

/// Runtime history → Messages API turns.
/// - Assistant turns produced by this provider replay their raw content unchanged.
/// - Consecutive tool results collapse into ONE user message (parallel tool results must
///   share a message), followed by any user text queued in the same turn.
pub fn to_anthropic_messages(messages: &[ModelMessage]) -> Vec<Value> {
    let mut out = Vec::new();
    let mut pending: Vec<Value> = Vec::new();
    let flush = |pending: &mut Vec<Value>, out: &mut Vec<Value>| {
        if !pending.is_empty() {
            out.push(json!({ "role": "user", "content": std::mem::take(pending) }));
        }
    };
    for msg in messages {
        match msg.role {
            ROLE_SYSTEM => {} // the system prompt is sent top-level
            ROLE_USER => {
                if !msg.content.trim().is_empty() {
                    pending.push(json!({ "type": "text", "text": msg.content }));
                }
            }
            ROLE_TOOL => {
                let mut block = json!({
                    "type": "tool_result",
                    "tool_use_id": msg.tool_call_id.as_deref().unwrap_or("unknown"),
                    "content": msg.content,
                });
                if msg.is_error {
                    block["is_error"] = Value::Bool(true);
                }
                pending.push(block);
            }
            ROLE_ASSISTANT => {
                flush(&mut pending, &mut out);
                if msg.provider_id.as_deref() == Some("anthropic") {
                    if let Some(content @ Value::Array(_)) = &msg.provider_content {
                        out.push(json!({ "role": "assistant", "content": content }));
                        continue;
                    }
                }
                let mut blocks = Vec::new();
                if !msg.content.trim().is_empty() {
                    blocks.push(json!({ "type": "text", "text": msg.content }));
                }
                for call in &msg.tool_calls {
                    blocks.push(json!({ "type": "tool_use", "id": call.id, "name": call.name, "input": Value::Object(call.arguments.clone()) }));
                }
                if !blocks.is_empty() {
                    out.push(json!({ "role": "assistant", "content": blocks }));
                }
            }
            _ => {}
        }
    }
    flush(&mut pending, &mut out);
    out
}

/// `buildRequestParams` (+ the beta `fallbacks` field when the fallback path is used).
pub fn build_request_body(request: &ModelRequest, model: &str, use_fallback: bool) -> Value {
    let mut body = json!({
        "model": model,
        "max_tokens": MAX_TOKENS,
        "stream": true,
        // Automatic prompt caching: the stable system prompt + tools + growing history prefix.
        "cache_control": { "type": "ephemeral" },
        "system": request.system_prompt,
        "thinking": { "type": "adaptive", "display": "summarized" },
        "output_config": { "effort": request.effort.as_deref().unwrap_or("high") },
        "tools": request.tools.iter().map(to_anthropic_tool).collect::<Vec<_>>(),
        "messages": to_anthropic_messages(&request.messages),
    });
    if use_fallback {
        body["fallbacks"] = Value::String("default".into());
    }
    body
}

pub fn uses_fallback(request: &ModelRequest, model: &str) -> bool {
    request.refusal_fallback != Some(false) && FALLBACK_CAPABLE_MODELS.contains(&model)
}

// ------------------------------------------------------------------ errors

/// API error type → the HTTP status the SDK would have raised it with.
fn status_for_error_type(t: &str) -> Option<u16> {
    Some(match t {
        "invalid_request_error" => 400,
        "authentication_error" => 401,
        "billing_error" => 402,
        "permission_error" => 403,
        "not_found_error" => 404,
        "request_too_large" => 413,
        "rate_limit_error" => 429,
        "api_error" => 500,
        "timeout_error" => 504,
        "overloaded_error" => 529,
        _ => return None,
    })
}

/// Most-specific-first mapping of HTTP statuses onto the #88 categories (the TS `mapError`).
pub fn map_status(status: u16, api_message: &str) -> MappedError {
    let msg = redact::redact(api_message);
    match status {
        401 => MappedError::new("authentication", "The Anthropic API key was rejected. Update it in Agent settings → Model."),
        403 => MappedError::new("authentication", format!("This API key is not allowed to use the model: {msg}")),
        404 => MappedError::new("invalid_request", "The selected model is not available to this API key."),
        429 => MappedError::new("rate_limited", "Rate limited by Anthropic. Retry shortly or lower concurrency."),
        s if s >= 500 => MappedError::new("provider_unavailable", format!("Anthropic is temporarily unavailable (HTTP {s}).")),
        413 => MappedError::new("context_too_large", "The request exceeded the model's size limit."),
        s => MappedError::new("invalid_request", format!("Anthropic rejected the request (HTTP {s}): {msg}")),
    }
}

/// An `error` event raised mid-stream (`overloaded_error`, ...).
pub fn map_stream_error(error_type: &str, message: &str) -> MappedError {
    match status_for_error_type(error_type) {
        Some(529) => MappedError::new("provider_unavailable", "Anthropic is temporarily overloaded (HTTP 529). Retry shortly."),
        Some(status) => map_status(status, message),
        None => MappedError::new("invalid_request", format!("Anthropic rejected the request: {}", redact::redact(message))),
    }
}

fn error_message_from_body(body: &str) -> String {
    serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|v| v.get("error").and_then(|e| e.get("message")).and_then(Value::as_str).map(String::from))
        .unwrap_or_else(|| crate::domains::checks::truncate_chars(body.trim(), 300).to_string())
}

fn should_retry(status: u16, headers: &HeaderMap) -> bool {
    match headers.get("x-should-retry").and_then(|v| v.to_str().ok()) {
        Some("true") => return true,
        Some("false") => return false,
        _ => {}
    }
    matches!(status, 408 | 409 | 429) || status >= 500
}

fn retry_delay(headers: Option<&HeaderMap>, attempt: u32) -> Duration {
    let header_ms = headers.and_then(|h| {
        h.get("retry-after-ms")
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.parse::<f64>().ok())
            .or_else(|| h.get("retry-after").and_then(|v| v.to_str().ok()).and_then(|s| s.parse::<f64>().ok()).map(|s| s * 1000.0))
    });
    if let Some(ms) = header_ms.filter(|ms| *ms > 0.0 && *ms <= 60_000.0) {
        return Duration::from_millis(ms as u64);
    }
    let base = (0.5 * 2f64.powi(attempt as i32)).min(8.0);
    Duration::from_secs_f64(base * (1.0 - rand::random::<f64>() * 0.25))
}

// ------------------------------------------------------------------ provider

pub struct AnthropicProvider {
    base_url: String,
    resolve_key: KeyResolver,
}

impl AnthropicProvider {
    pub fn new(resolve_key: KeyResolver) -> Self {
        Self { base_url: API_BASE.into(), resolve_key }
    }

    /// A provider talking to another endpoint (tests use a loopback server).
    pub fn with_base_url(base_url: &str, resolve_key: KeyResolver) -> Self {
        Self { base_url: base_url.trim_end_matches('/').into(), resolve_key }
    }

    fn headers(key: &str, beta: bool) -> Result<HeaderMap, MappedError> {
        let mut h = HeaderMap::new();
        let mut k = HeaderValue::from_str(key).map_err(|_| MappedError::new("authentication", "The stored Anthropic API key is not a valid header value."))?;
        k.set_sensitive(true);
        h.insert("x-api-key", k);
        h.insert("anthropic-version", HeaderValue::from_static(API_VERSION));
        h.insert("content-type", HeaderValue::from_static("application/json"));
        if beta {
            h.insert("anthropic-beta", HeaderValue::from_static(FALLBACK_BETA));
        }
        Ok(h)
    }

    /// POSTs the request, retrying connection failures and retryable statuses.
    async fn open_stream(&self, key: &str, body: &str, beta: bool) -> Result<reqwest::Response, MappedError> {
        let url = format!("{}/v1/messages{}", self.base_url, if beta { "?beta=true" } else { "" });
        let client = http::client_for(&url);
        let headers = Self::headers(key, beta)?;
        let mut attempt = 0;
        loop {
            let sent = tokio::time::timeout(REQUEST_TIMEOUT, client.post(&url).headers(headers.clone()).body(body.to_string()).send()).await;
            let failure = match sent {
                Err(_) => MappedError::new("timeout", "The request to Anthropic timed out."),
                Ok(Err(e)) if e.is_timeout() => MappedError::new("timeout", "The request to Anthropic timed out."),
                Ok(Err(_)) => MappedError::new("network_failure", "Could not reach Anthropic. Check your network connection."),
                Ok(Ok(resp)) if resp.status().is_success() => return Ok(resp),
                Ok(Ok(resp)) => {
                    let status = resp.status().as_u16();
                    if attempt < MAX_HTTP_RETRIES && should_retry(status, resp.headers()) {
                        let delay = retry_delay(Some(resp.headers()), attempt);
                        drop(resp);
                        tokio::time::sleep(delay).await;
                        attempt += 1;
                        continue;
                    }
                    let text = read_bounded(resp).await;
                    return Err(map_status(status, &error_message_from_body(&text)));
                }
            };
            if attempt >= MAX_HTTP_RETRIES {
                return Err(failure);
            }
            tokio::time::sleep(retry_delay(None, attempt)).await;
            attempt += 1;
        }
    }

    /// Reads one streamed message, forwarding text/thinking deltas as thoughts.
    async fn read_stream(resp: reqwest::Response, out: &mut (dyn FnMut(ModelEvent) + Send)) -> Result<Value, MappedError> {
        let mut parser = SseParser::default();
        let mut acc = MessageAccumulator::default();
        let mut stream = resp.bytes_stream();
        loop {
            match tokio::time::timeout(IDLE_TIMEOUT, stream.next()).await {
                Err(_) => return Err(MappedError::new("timeout", "The request to Anthropic timed out.")),
                Ok(None) => {
                    let events = parser.finish();
                    if apply_events(events, &mut acc, out)? {
                        return Ok(acc.final_message());
                    }
                    return Err(MappedError::new("network_failure", "The connection to Anthropic closed before the response finished."));
                }
                Ok(Some(Err(_))) => return Err(MappedError::new("network_failure", "Could not reach Anthropic. Check your network connection.")),
                Ok(Some(Ok(bytes))) => {
                    let events = parser.push(&bytes);
                    if apply_events(events, &mut acc, out)? {
                        return Ok(acc.final_message());
                    }
                }
            }
        }
    }

    /// Validates the key and model access without spending tokens (`GET /v1/models/{id}`).
    pub async fn test_connection(&self, model: &str) -> (bool, String, i64) {
        let started = Instant::now();
        let Some(key) = (self.resolve_key)() else { return (false, "No Anthropic API key is configured.".into(), 0) };
        let elapsed = |s: Instant| s.elapsed().as_millis() as i64;
        let mut url = match url::Url::parse(&format!("{}/v1/models", self.base_url)) {
            Ok(u) => u,
            Err(_) => return (false, "The Anthropic endpoint is not a valid URL.".into(), 0),
        };
        if let Ok(mut segs) = url.path_segments_mut() {
            segs.push(model);
        }
        let headers = match Self::headers(&key, false) {
            Ok(h) => h,
            Err(e) => return (false, e.message, elapsed(started)),
        };
        let client = http::client_for(url.as_str());
        match tokio::time::timeout(Duration::from_secs(30), client.get(url.as_str()).headers(headers).send()).await {
            Err(_) => (false, "The request to Anthropic timed out.".into(), elapsed(started)),
            Ok(Err(e)) if e.is_timeout() => (false, "The request to Anthropic timed out.".into(), elapsed(started)),
            Ok(Err(_)) => (false, "Could not reach Anthropic. Check your network connection.".into(), elapsed(started)),
            Ok(Ok(resp)) if resp.status().is_success() => {
                let text = read_bounded(resp).await;
                let name = serde_json::from_str::<Value>(&text).ok().and_then(|v| v.get("display_name").and_then(Value::as_str).map(String::from)).unwrap_or_else(|| model.to_string());
                (true, format!("Connected. {name} is available."), elapsed(started))
            }
            Ok(Ok(resp)) => {
                let status = resp.status().as_u16();
                let text = read_bounded(resp).await;
                (false, map_status(status, &error_message_from_body(&text)).message, elapsed(started))
            }
        }
    }
}

/// Applies parsed events; `Ok(true)` once the message is complete.
fn apply_events(events: Vec<super::sse::SseEvent>, acc: &mut MessageAccumulator, out: &mut (dyn FnMut(ModelEvent) + Send)) -> Result<bool, MappedError> {
    for ev in events {
        match acc.apply(&ev) {
            Ok(deltas) => {
                for d in deltas {
                    match d {
                        super::sse::Delta::Text(t) => out(ModelEvent::Thought(t)),
                        super::sse::Delta::Thinking(t) => out(ModelEvent::Reasoning(t)),
                    }
                }
            }
            Err(StreamError::Api { error_type, message }) => return Err(map_stream_error(&error_type, &message)),
            Err(StreamError::InvalidToolInput) => return Err(MappedError::new("invalid_output", "The model produced an unparseable tool input.")),
            Err(StreamError::Malformed(_)) => return Err(MappedError::new("unknown", "Anthropic sent an unexpected stream payload.")),
        }
        if acc.is_complete() {
            return Ok(true);
        }
    }
    Ok(false)
}

async fn read_bounded(resp: reqwest::Response) -> String {
    let mut buf = Vec::new();
    let mut stream = resp.bytes_stream();
    while let Ok(Some(Ok(chunk))) = tokio::time::timeout(Duration::from_secs(30), stream.next()).await {
        let room = MAX_ERROR_BODY.saturating_sub(buf.len());
        buf.extend_from_slice(&chunk[..chunk.len().min(room)]);
        if buf.len() >= MAX_ERROR_BODY {
            break;
        }
    }
    String::from_utf8_lossy(&buf).into_owned()
}

/// `interpretMessage`: the final message → tool calls and the finish event.
pub fn interpret_message(message: &Value, requested_model: &str) -> Vec<ModelEvent> {
    let content = message.get("content").cloned().unwrap_or_else(|| json!([]));
    let blocks = content.as_array().cloned().unwrap_or_default();
    let tool_uses: Vec<&Value> = blocks.iter().filter(|b| b.get("type").and_then(Value::as_str) == Some("tool_use")).collect();
    let served = message.get("model").and_then(Value::as_str).filter(|m| *m != requested_model).map(String::from);
    let with_base = |mut f: Finish| {
        f.provider_content = Some(content.clone());
        f.served_by = served.clone();
        f
    };
    match message.get("stop_reason").and_then(Value::as_str).unwrap_or("") {
        "refusal" => {
            let details = message.get("stop_details");
            let category = details.and_then(|d| d.get("category")).and_then(Value::as_str).filter(|s| !s.is_empty());
            let explanation = details.and_then(|d| d.get("explanation")).and_then(Value::as_str).filter(|s| !s.is_empty());
            let text = format!(
                "The model declined this request{}.{}",
                category.map(|c| format!(" ({c})")).unwrap_or_default(),
                explanation.map(|e| format!(" {e}")).unwrap_or_default()
            );
            vec![ModelEvent::Finish(Finish::error("safety_refusal", text))]
        }
        "max_tokens" if !tool_uses.is_empty() => {
            // A truncated tool input can still parse; never run it.
            vec![ModelEvent::Finish(Finish::error("invalid_output", "The model's tool input was cut off at the output limit. Retry with a narrower task."))]
        }
        "tool_use" => {
            let mut events: Vec<ModelEvent> = tool_uses
                .iter()
                .map(|b| ModelEvent::ToolCall {
                    id: b.get("id").and_then(Value::as_str).unwrap_or("").to_string(),
                    name: b.get("name").and_then(Value::as_str).unwrap_or("").to_string(),
                    input: b.get("input").and_then(Value::as_object).cloned().unwrap_or_else(Map::new),
                })
                .collect();
            events.push(ModelEvent::Finish(with_base(Finish::tool_calls(None))));
            events
        }
        // The server paused a long turn: the runtime appends the content and asks again.
        "pause_turn" => vec![ModelEvent::Finish(with_base(Finish::tool_calls(None)))],
        _ => vec![ModelEvent::Finish(with_base(Finish::stop(None)))],
    }
}

fn usage_of(message: &Value, model: &str, latency_ms: i64) -> ModelUsage {
    let u = message.get("usage");
    let n = |k: &str| u.and_then(|u| u.get(k)).and_then(Value::as_i64).unwrap_or(0);
    ModelUsage {
        provider: "anthropic".into(),
        model: message.get("model").and_then(Value::as_str).unwrap_or(model).to_string(),
        input_tokens: n("input_tokens"),
        output_tokens: n("output_tokens"),
        cache_read_tokens: n("cache_read_input_tokens"),
        cache_creation_tokens: n("cache_creation_input_tokens"),
        latency_ms,
    }
}

#[async_trait]
impl ModelProvider for AnthropicProvider {
    fn id(&self) -> &'static str {
        "anthropic"
    }

    fn name(&self) -> &'static str {
        "Anthropic (Claude)"
    }

    async fn generate(&self, request: ModelRequest, out: EventSink<'_>) {
        let Some(key) = (self.resolve_key)() else {
            out(ModelEvent::Finish(Finish::error("authentication", "No Anthropic API key is configured. Add one in Agent settings → Model.")));
            return;
        };
        let model = request.model.clone().unwrap_or_else(|| ANTHROPIC_DEFAULT_MODEL.into());
        let beta = uses_fallback(&request, &model);
        let body = build_request_body(&request, &model, beta).to_string();
        let started = Instant::now();
        let mut attempt = 0;
        loop {
            let resp = match self.open_stream(&key, &body, beta).await {
                Ok(r) => r,
                Err(e) => {
                    out(ModelEvent::Finish(Finish::error(e.code, e.message)));
                    return;
                }
            };
            match Self::read_stream(resp, out).await {
                Ok(message) => {
                    out(ModelEvent::Usage(usage_of(&message, &model, started.elapsed().as_millis() as i64)));
                    for ev in interpret_message(&message, &model) {
                        out(ev);
                    }
                    return;
                }
                // A streamed tool input could not be parsed at all: re-issue the same turn.
                Err(e) if e.code == "invalid_output" && attempt < MAX_INVALID_JSON_RETRIES => attempt += 1,
                Err(e) => {
                    out(ModelEvent::Finish(Finish::error(e.code, e.message)));
                    return;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::sse::tests::{OVERLOADED_STREAM, TEXT_STREAM, TOOL_STREAM};
    use super::super::{FinishReason, ToolCallRef};
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    const KEY: &str = "sk-ant-api03-test-key-abcdefghijklmnopqrstuvwxyz-0123456789";

    fn request(messages: Vec<ModelMessage>) -> ModelRequest {
        ModelRequest { model: None, effort: Some("xhigh".into()), refusal_fallback: Some(true), system_prompt: "sys".into(), messages, tools: vec![], exact_model: false }
    }

    #[test]
    fn request_body_shape() {
        let mut req = request(vec![ModelMessage::user("x")]);
        req.tools = vec![ToolDefinition {
            name: "read_file".into(),
            description: "Read a file".into(),
            parameters: json!({ "type": "object", "properties": { "relativePath": { "type": "string", "minLength": 1 } }, "required": ["relativePath"], "additionalProperties": false }),
        }];
        let body = build_request_body(&req, "claude-opus-5-5", true);
        assert_eq!(body["model"], "claude-opus-5-5");
        assert_eq!(body["max_tokens"], 64000);
        assert_eq!(body["stream"], true);
        assert_eq!(body["thinking"], json!({ "type": "adaptive", "display": "summarized" }));
        assert_eq!(body["output_config"], json!({ "effort": "xhigh" }));
        assert_eq!(body["cache_control"], json!({ "type": "ephemeral" }));
        assert_eq!(body["system"], "sys");
        assert_eq!(body["fallbacks"], "default");
        assert_eq!(body["tools"][0]["eager_input_streaming"], true);
        assert_eq!(body["tools"][0]["input_schema"]["required"], json!(["relativePath"]));
        assert!(body.get("temperature").is_none());
        assert_eq!(body["messages"], json!([{ "role": "user", "content": [{ "type": "text", "text": "x" }] }]));
        // No fallback for models that do not support it, or when disabled.
        assert!(!uses_fallback(&req, "claude-haiku-5-5"));
        req.refusal_fallback = Some(false);
        assert!(!uses_fallback(&req, "claude-opus-5-5"));
        assert!(build_request_body(&req, "claude-opus-5-5", false).get("fallbacks").is_none());
        // Non-object schemas degrade to an empty object schema.
        let t = to_anthropic_tool(&ToolDefinition { name: "x".into(), description: "d".into(), parameters: json!({}) });
        assert_eq!(t["input_schema"], json!({ "type": "object", "properties": {} }));
    }

    #[test]
    fn history_replays_provider_content_and_groups_tool_results() {
        let thinking = json!([{ "type": "thinking", "thinking": "t", "signature": "s" }, { "type": "tool_use", "id": "toolu_1", "name": "read_file", "input": { "relativePath": "a" } }]);
        let msgs = vec![
            ModelMessage::user("Task: x"),
            ModelMessage { role: ROLE_ASSISTANT, content: "t".into(), provider_content: Some(thinking.clone()), provider_id: Some("anthropic".into()), ..Default::default() },
            ModelMessage::tool("toolu_1", "{\"content\":\"a\"}", false),
            ModelMessage::tool("toolu_2", "Error: nope", true),
            ModelMessage::user("Human redirect: stop"),
            ModelMessage {
                role: ROLE_ASSISTANT,
                content: "from mock".into(),
                tool_calls: vec![ToolCallRef { id: "call-1".into(), name: "git_status".into(), arguments: Map::new() }],
                provider_id: Some("mock".into()),
                ..Default::default()
            },
        ];
        let out = to_anthropic_messages(&msgs);
        assert_eq!(out.len(), 4);
        assert_eq!(out[1], json!({ "role": "assistant", "content": thinking }));
        assert_eq!(out[2]["content"][0], json!({ "type": "tool_result", "tool_use_id": "toolu_1", "content": "{\"content\":\"a\"}" }));
        assert_eq!(out[2]["content"][1]["is_error"], true);
        assert_eq!(out[2]["content"][2], json!({ "type": "text", "text": "Human redirect: stop" }));
        assert_eq!(out[3]["content"][1], json!({ "type": "tool_use", "id": "call-1", "name": "git_status", "input": {} }));
    }

    #[test]
    fn stop_reasons_and_errors_map() {
        let msg = |stop: &str, content: Value| json!({ "model": "claude-opus-5-5", "stop_reason": stop, "content": content });
        let tool = json!([{ "type": "tool_use", "id": "toolu_1", "name": "read_file", "input": { "relativePath": "a" } }]);
        let ev = interpret_message(&msg("tool_use", tool.clone()), "claude-opus-5-5");
        assert!(matches!(&ev[0], ModelEvent::ToolCall { id, .. } if id == "toolu_1"));
        assert!(matches!(&ev[1], ModelEvent::Finish(f) if f.reason == FinishReason::ToolCalls && f.provider_content == Some(tool.clone())));
        let ev = interpret_message(&msg("max_tokens", tool), "claude-opus-5-5");
        assert!(matches!(&ev[0], ModelEvent::Finish(f) if f.error_code == Some("invalid_output")));
        let mut refusal = msg("refusal", json!([]));
        refusal["stop_details"] = json!({ "type": "refusal", "category": "cyber", "explanation": "Not allowed." });
        let ev = interpret_message(&refusal, "claude-opus-5-5");
        assert!(matches!(&ev[0], ModelEvent::Finish(f) if f.error_code == Some("safety_refusal") && f.error.as_deref() == Some("The model declined this request (cyber). Not allowed.")));
        let ev = interpret_message(&msg("end_turn", json!([])), "claude-opus-5-5");
        assert!(matches!(&ev[0], ModelEvent::Finish(f) if f.reason == FinishReason::Stop));
        let mut fallback = msg("end_turn", json!([]));
        fallback["model"] = json!("claude-opus-4-8");
        assert!(matches!(&interpret_message(&fallback, "claude-opus-5-5")[0], ModelEvent::Finish(f) if f.served_by.as_deref() == Some("claude-opus-4-8")));

        assert_eq!(map_status(401, "x").code, "authentication");
        assert_eq!(map_status(404, "x").code, "invalid_request");
        assert_eq!(map_status(413, "x").code, "context_too_large");
        assert_eq!(map_status(429, "x").code, "rate_limited");
        assert_eq!(map_status(529, "x").code, "provider_unavailable");
        assert_eq!(map_status(400, "bad field").message, "Anthropic rejected the request (HTTP 400): bad field");
        assert_eq!(map_stream_error("overloaded_error", "Overloaded").code, "provider_unavailable");
        assert_eq!(map_stream_error("rate_limit_error", "x").code, "rate_limited");
        assert_eq!(map_stream_error("weird_error", "x").code, "invalid_request");
        // Secrets echoed in an error message are redacted.
        assert!(!map_status(400, &format!("key {KEY}")).message.contains(KEY));
    }

    // ---------------------------------------------------------------- loopback server

    struct Captured {
        head: String,
        body: String,
    }

    async fn read_request(sock: &mut tokio::net::TcpStream) -> Captured {
        let mut buf = Vec::new();
        let mut tmp = [0u8; 8192];
        loop {
            let n = sock.read(&mut tmp).await.unwrap_or(0);
            if n == 0 {
                break;
            }
            buf.extend_from_slice(&tmp[..n]);
            if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                let head = String::from_utf8_lossy(&buf[..pos]).to_string();
                let len = head
                    .lines()
                    .find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse::<usize>().unwrap_or(0)))
                    .unwrap_or(0);
                while buf.len() < pos + 4 + len {
                    let n = sock.read(&mut tmp).await.unwrap_or(0);
                    if n == 0 {
                        break;
                    }
                    buf.extend_from_slice(&tmp[..n]);
                }
                return Captured { head, body: String::from_utf8_lossy(&buf[pos + 4..]).to_string() };
            }
        }
        Captured { head: String::new(), body: String::new() }
    }

    /// Serves `responses` (raw HTTP) to successive connections; returns captured requests.
    async fn serve(responses: Vec<String>) -> (String, tokio::task::JoinHandle<Vec<Captured>>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let handle = tokio::spawn(async move {
            let mut captured = Vec::new();
            for response in responses {
                let (mut sock, _) = listener.accept().await.unwrap();
                captured.push(read_request(&mut sock).await);
                let _ = sock.write_all(response.as_bytes()).await;
                let _ = sock.shutdown().await;
            }
            captured
        });
        (base, handle)
    }

    fn sse_response(body: &str) -> String {
        format!("HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\nconnection: close\r\n\r\n{body}")
    }

    fn provider(base: &str, key: Option<&'static str>) -> AnthropicProvider {
        AnthropicProvider::with_base_url(base, Arc::new(move || key.map(String::from)))
    }

    async fn collect(p: &AnthropicProvider, req: ModelRequest) -> Vec<ModelEvent> {
        let mut events = Vec::new();
        p.generate(req, &mut |e| events.push(e)).await;
        events
    }

    #[tokio::test]
    async fn no_key_fails_without_calling_the_api() {
        let p = provider("http://127.0.0.1:9", None);
        let ev = collect(&p, request(vec![ModelMessage::user("x")])).await;
        assert!(matches!(&ev[0], ModelEvent::Finish(f) if f.error_code == Some("authentication")));
    }

    #[tokio::test]
    async fn streams_a_turn_over_http() {
        let (base, server) = serve(vec![sse_response(TEXT_STREAM)]).await;
        let p = provider(&base, Some(KEY));
        let ev = collect(&p, request(vec![ModelMessage::user("hello")])).await;
        let thoughts: Vec<String> = ev.iter().filter_map(|e| if let ModelEvent::Thought(t) = e { Some(t.clone()) } else { None }).collect();
        let reasoning: Vec<String> = ev.iter().filter_map(|e| if let ModelEvent::Reasoning(t) = e { Some(t.clone()) } else { None }).collect();
        // Thinking summaries are reasoning (timeline only); the text is the answer.
        assert_eq!(reasoning, vec!["Let me check."]);
        assert_eq!(thoughts, vec!["Hello", " world"]);
        let usage = ev.iter().find_map(|e| if let ModelEvent::Usage(u) = e { Some(u.clone()) } else { None }).unwrap();
        assert_eq!((usage.input_tokens, usage.output_tokens, usage.cache_read_tokens), (100, 20, 50));
        let ModelEvent::Finish(f) = ev.last().unwrap() else { panic!() };
        assert_eq!(f.reason, FinishReason::Stop);
        assert_eq!(f.provider_content.as_ref().unwrap()[0]["signature"], "EqQBCgIYAhIM");
        let captured = server.await.unwrap();
        let head = captured[0].head.to_ascii_lowercase();
        assert!(head.starts_with("post /v1/messages?beta=true "));
        assert!(head.contains(&format!("x-api-key: {}", KEY.to_ascii_lowercase())));
        assert!(head.contains("anthropic-version: 2026-10-21"));
        assert!(head.contains("anthropic-beta: server-side-fallback-2026-07-01"));
        let body: Value = serde_json::from_str(&captured[0].body).unwrap();
        assert_eq!(body["model"], "claude-opus-5-5");
        // The key travels only in the header.
        assert!(!captured[0].body.contains(KEY));
        assert!(!format!("{ev:?}").contains(KEY));
    }

    #[tokio::test]
    async fn tool_turns_and_mid_stream_errors() {
        let (base, server) = serve(vec![sse_response(TOOL_STREAM), sse_response(OVERLOADED_STREAM)]).await;
        let p = provider(&base, Some(KEY));
        let mut req = request(vec![ModelMessage::user("go")]);
        req.model = Some("claude-haiku-5-5".into());
        let ev = collect(&p, req.clone()).await;
        let calls: Vec<(String, Map<String, Value>)> = ev.iter().filter_map(|e| if let ModelEvent::ToolCall { name, input, .. } = e { Some((name.clone(), input.clone())) } else { None }).collect();
        assert_eq!(calls[0].0, "read_file");
        assert_eq!(calls[0].1["relativePath"], "src/main.ts");
        assert_eq!(calls[1].0, "git_status");
        assert!(matches!(ev.last(), Some(ModelEvent::Finish(f)) if f.reason == FinishReason::ToolCalls));
        let ev = collect(&p, req).await;
        assert!(matches!(ev.last(), Some(ModelEvent::Finish(f)) if f.error_code == Some("provider_unavailable")));
        let captured = server.await.unwrap();
        // Haiku is not fallback-capable: plain endpoint, no beta header.
        assert!(captured[0].head.starts_with("POST /v1/messages HTTP"));
        assert!(!captured[0].head.to_ascii_lowercase().contains("anthropic-beta"));
    }

    #[tokio::test]
    async fn http_errors_retry_then_map_without_leaking_the_key() {
        let err = |status: &str, body: &str| format!("HTTP/1.1 {status}\r\ncontent-type: application/json\r\nretry-after-ms: 1\r\nconnection: close\r\ncontent-length: {}\r\n\r\n{body}", body.len());
        let overloaded = err("529 Overloaded", r#"{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}"#);
        let (base, server) = serve(vec![overloaded.clone(), overloaded.clone(), overloaded]).await;
        let ev = collect(&provider(&base, Some(KEY)), request(vec![ModelMessage::user("x")])).await;
        assert!(matches!(ev.last(), Some(ModelEvent::Finish(f)) if f.error_code == Some("provider_unavailable")));
        assert_eq!(server.await.unwrap().len(), 3); // the first try + 2 retries

        let unauthorized = err("401 Unauthorized", &format!(r#"{{"type":"error","error":{{"type":"authentication_error","message":"invalid x-api-key {KEY}"}}}}"#));
        let (base, server) = serve(vec![unauthorized]).await;
        let ev = collect(&provider(&base, Some(KEY)), request(vec![ModelMessage::user("x")])).await;
        let ModelEvent::Finish(f) = ev.last().unwrap() else { panic!() };
        assert_eq!(f.error_code, Some("authentication"));
        assert!(!f.error.clone().unwrap().contains(KEY));
        server.await.unwrap();

        let bad = err("400 Bad Request", r#"{"type":"error","error":{"type":"invalid_request_error","message":"messages: field required"}}"#);
        let (base, server) = serve(vec![bad]).await;
        let ev = collect(&provider(&base, Some(KEY)), request(vec![ModelMessage::user("x")])).await;
        assert!(matches!(ev.last(), Some(ModelEvent::Finish(f)) if f.error.as_deref() == Some("Anthropic rejected the request (HTTP 400): messages: field required")));
        server.await.unwrap();
    }

    #[tokio::test]
    async fn invalid_tool_json_reissues_the_turn() {
        let broken = TOOL_STREAM.replace("main.ts\\\"}", "main.ts");
        let (base, server) = serve(vec![sse_response(&broken), sse_response(TOOL_STREAM)]).await;
        let ev = collect(&provider(&base, Some(KEY)), request(vec![ModelMessage::user("x")])).await;
        assert!(matches!(ev.last(), Some(ModelEvent::Finish(f)) if f.reason == FinishReason::ToolCalls));
        assert_eq!(server.await.unwrap().len(), 2);
    }

    #[tokio::test]
    async fn dropping_the_turn_aborts_the_http_stream() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let (closed_tx, closed_rx) = tokio::sync::oneshot::channel::<bool>();
        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            read_request(&mut sock).await;
            let head = "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\nconnection: close\r\n\r\n";
            let partial = TEXT_STREAM.split("event: content_block_stop").next().unwrap();
            sock.write_all(head.as_bytes()).await.unwrap();
            sock.write_all(partial.as_bytes()).await.unwrap();
            // Keep the stream open; the client side going away ends it.
            let mut tmp = [0u8; 64];
            let closed = matches!(tokio::time::timeout(Duration::from_secs(10), sock.read(&mut tmp)).await, Ok(Ok(0)) | Ok(Err(_)));
            let _ = closed_tx.send(closed);
        });
        let p = provider(&base, Some(KEY));
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let turn = async {
            p.generate(request(vec![ModelMessage::user("x")]), &mut |e| {
                let _ = tx.send(e);
            })
            .await
        };
        tokio::select! {
            _ = turn => panic!("the turn must not finish on its own"),
            // The stream's first delta is the thinking summary ("Let me check."): reasoning.
            first = rx.recv() => assert!(matches!(first, Some(ModelEvent::Reasoning(ref t)) if t == "Let me check.")),
        }
        // The `turn` future is dropped here (what `agent:stopRun` does).
        assert!(closed_rx.await.unwrap(), "the HTTP connection was closed");
        server.await.unwrap();
    }

    #[tokio::test]
    async fn test_connection_uses_the_models_endpoint() {
        let ok = r#"{"id":"claude-opus-5-5","display_name":"Claude Opus 5.5","type":"model"}"#;
        let resp = format!("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\nconnection: close\r\ncontent-length: {}\r\n\r\n{ok}", ok.len());
        let (base, server) = serve(vec![resp]).await;
        let (ok, message, _) = provider(&base, Some(KEY)).test_connection("claude-opus-5-5").await;
        assert!(ok);
        assert_eq!(message, "Connected. Claude Opus 5.5 is available.");
        let captured = server.await.unwrap();
        assert!(captured[0].head.starts_with("GET /v1/models/claude-opus-5-5 "));
        let (ok, message, latency) = provider("http://127.0.0.1:9", None).test_connection("m").await;
        assert_eq!((ok, message.as_str(), latency), (false, "No Anthropic API key is configured.", 0));
    }
}
