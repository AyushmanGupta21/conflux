//! OpenAI-compatible chat completions (free open-model presets for testing: Groq, OpenRouter
//! free models, NVIDIA NIM's free development endpoint, local Ollama). Claude stays the production provider (`anthropic.rs`); these
//! presets exist so agent testing does not spend money.
//!
//! One call = one model turn, exactly like the Anthropic adapter. The CONFLUX runtime owns the
//! loop (capability broker, policy, approvals, checkpoints); this adapter streams one response
//! (`stream: true`, SSE) and normalises it into [`ModelEvent`]s:
//!   - `delta.content`                     → `Thought`
//!   - `delta.reasoning` / `reasoning_content` (gpt-oss, Qwen) → `Reasoning` (as Claude's
//!     thinking summaries are): shown in the timeline, never the run's summary, never
//!     replayed to the model
//!   - `delta.tool_calls` (assembled by index from id / name / argument chunks)
//!                                          → `ToolCall`, or `InvalidToolCall` when the
//!     arguments are not a JSON object (the runtime answers it with a tool error the model sees)
//!   - `usage` (`stream_options.include_usage`, or Groq's `x_groq.usage`) → `Usage`
//!   - `finish_reason` / errors             → `Finish` with a normalised failure code (#88)
//!
//! Presets have a fixed base URL (no user-supplied endpoints). A 429/503 is retried after the
//! server's `retry-after` / `x-ratelimit-reset-*` delay, capped, with a timeline notice
//! (`ModelEvent::Retrying`); a wait longer than the cap fails at once with a clear message.
//!
//! The API key comes from the resolver on every call, is sent only in the (sensitive)
//! `Authorization` header to the preset's own host, and never appears in URLs, events, errors
//! or logs. Prompts and completions are never logged.

use std::collections::BTreeMap;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use futures_util::StreamExt;
use once_cell::sync::Lazy;
use regex::Regex;
use reqwest::header::{HeaderMap, HeaderValue};
use serde_json::{json, Map, Value};

use super::anthropic::{KeyResolver, MappedError};
use super::sse::{SseEvent, SseParser};
use super::{new_tool_call_id, EventSink, Finish, ModelEvent, ModelMessage, ModelProvider, ModelRequest, ModelUsage, ToolDefinition, ROLE_ASSISTANT, ROLE_SYSTEM, ROLE_TOOL, ROLE_USER};
use crate::domains::recovery::RetryConfig;
use crate::services::{http, redact};

/// A fixed OpenAI-compatible endpoint.
#[derive(Debug, PartialEq, Eq)]
pub struct Preset {
    /// Provider id (`model-settings.json`, IPC, usage records).
    pub id: &'static str,
    /// Short name used in messages ("Groq").
    pub label: &'static str,
    pub display_name: &'static str,
    pub base_url: &'static str,
    /// Secret-store key of the API key; `None` = no key (local Ollama).
    pub key_secret: Option<&'static str>,
    /// Developer fallback environment variable (like `ANTHROPIC_API_KEY`).
    pub key_env: Option<&'static str>,
    pub default_model: &'static str,
    /// Tried in order, after the default model, for the rest of a turn when a model's free
    /// limit is exhausted (limits are per model), or it times out, cannot be reached or answers
    /// 5xx. A turn only moves forward along `[default_model, fallback_models...]`, never back
    /// and never twice to one model. Reported as the serving model.
    pub fallback_models: &'static [&'static str],
    /// Output cap per turn. Small on purpose: free tiers count it against tokens per minute.
    pub max_tokens: i64,
    /// Model ids must end with this (OpenRouter: only `:free` models, so the cost stays $0).
    pub required_suffix: Option<&'static str>,
    /// Runs on this computer (loopback; a refused connection means "not running").
    pub local: bool,
}

pub const GROQ: Preset = Preset {
    id: "groq",
    label: "Groq",
    display_name: "Groq (free tier)",
    base_url: "https://api.groq.com/openai/v1",
    key_secret: Some("model.groq.apiKey"),
    key_env: Some("GROQ_API_KEY"),
    default_model: "openai/gpt-oss-120b",
    fallback_models: &["openai/gpt-oss-20b", "qwen/qwen3.8-27b"],
    max_tokens: 4_096,
    required_suffix: None,
    local: false,
};

pub const OPENROUTER: Preset = Preset {
    id: "openrouter",
    label: "OpenRouter",
    display_name: "OpenRouter (free models)",
    base_url: "https://openrouter.ai/api/v1",
    key_secret: Some("model.openrouter.apiKey"),
    key_env: Some("OPENROUTER_API_KEY"),
    default_model: "openai/gpt-oss-120b:free",
    fallback_models: &[],
    max_tokens: 8_192,
    required_suffix: Some(":free"),
    local: false,
};

/// NVIDIA NIM's hosted API (build.nvidia.com): free for development, about 40 requests a
/// minute. Nemotron and other open models.
pub const NVIDIA: Preset = Preset {
    id: "nvidia",
    label: "NVIDIA",
    display_name: "NVIDIA NIM (free for development)",
    base_url: "https://integrate.api.nvidia.com/v1",
    key_secret: Some("model.nvidia.apiKey"),
    key_env: Some("NVIDIA_API_KEY"),
    default_model: "nvidia/nemotron-3-ultra-550b-a55b",
    fallback_models: &["nvidia/nemotron-3.5-super-vl-120b-a12b", "nvidia/nemotron-3.5-lightning-30b-a3b", "mistralai/mistral-large-4-1t-a52b"],
    max_tokens: 8_192,
    required_suffix: None,
    local: false,
};

pub const OLLAMA: Preset = Preset {
    id: "ollama",
    label: "Ollama",
    display_name: "Ollama (this computer)",
    base_url: "http://127.0.0.1:11434/v1",
    key_secret: None,
    key_env: None,
    default_model: "qwen2.5-coder:7b",
    fallback_models: &[],
    max_tokens: 4_096,
    required_suffix: None,
    local: true,
};

pub const PRESETS: [&Preset; 4] = [&GROQ, &OPENROUTER, &NVIDIA, &OLLAMA];

pub fn preset(id: &str) -> Option<&'static Preset> {
    PRESETS.iter().copied().find(|p| p.id == id)
}

impl Preset {
    /// The default model, then its fallbacks.
    pub fn chain(&self) -> impl Iterator<Item = &'static str> + '_ {
        std::iter::once(self.default_model).chain(self.fallback_models.iter().copied())
    }

    /// The model a turn continues on after `current` failed: the next one along the chain
    /// (from its start for a model outside it) that this turn has not tried yet.
    pub fn next_model(&self, current: &str, tried: &[String]) -> Option<&'static str> {
        let chain: Vec<&'static str> = self.chain().collect();
        let from = chain.iter().position(|m| *m == current).map_or(0, |i| i + 1);
        chain[from..].iter().copied().find(|m| *m != current && !tried.iter().any(|t| t == m))
    }
}

/// Failures another model of the same provider may not have: its own free limit, or the
/// model's servers timing out, unreachable or failing (5xx).
fn worth_another_model(code: &str, rate_limited: bool) -> bool {
    rate_limited || matches!(code, "rate_limited" | "provider_unavailable" | "timeout" | "network_failure")
}

mod compact;
pub use compact::{condense_text, estimate_tokens, prompt_budget};

/// 429/503 handling: up to 3 waits of at most 60 s each (the free tiers' per-minute windows).
pub const RATE_LIMIT_RETRY: RetryConfig = RetryConfig { max_retries: 3, base_delay_ms: 2_000, max_delay_ms: 60_000, jitter: true };
/// Connection failures and other retryable statuses (as the Anthropic adapter).
const MAX_HTTP_RETRIES: u32 = 2;
/// Until response headers (a local CPU model can take long to process a prompt).
const REQUEST_TIMEOUT: Duration = Duration::from_secs(600);
/// Longest silence tolerated on an open stream.
const IDLE_TIMEOUT: Duration = Duration::from_secs(300);
const MAX_ERROR_BODY: usize = 64 * 1024;
const MAX_MODELS_BODY: usize = 4 * 1024 * 1024;

static MODEL_ID: Lazy<Regex> = Lazy::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$").expect("valid regex"));
static TOOL_CALL_ID: Lazy<Regex> = Lazy::new(|| Regex::new(r"^[A-Za-z0-9_-]{1,64}$").expect("valid regex"));

/// Whether `model` is an id this preset may be asked for (shape, and `:free` on OpenRouter).
pub fn validate_model(preset: &Preset, model: &str) -> Result<(), String> {
    if !MODEL_ID.is_match(model) {
        return Err(format!("\"{}\" is not a valid {} model id.", crate::domains::checks::truncate_chars(model, 80), preset.label));
    }
    if let Some(suffix) = preset.required_suffix {
        if !model.ends_with(suffix) {
            return Err(format!("Only free {} models (ids ending in \"{suffix}\") can be used here.", preset.label));
        }
    }
    Ok(())
}

// ------------------------------------------------------------------ request building

pub fn to_openai_tool(tool: &ToolDefinition) -> Value {
    let mut schema = if tool.parameters.get("type").and_then(Value::as_str) == Some("object") {
        tool.parameters.clone()
    } else {
        json!({ "type": "object", "properties": {} })
    };
    nullable_optionals(&mut schema);
    json!({ "type": "function", "function": { "name": tool.name, "description": tool.description, "parameters": schema } })
}

/// Open models often send `null` for an optional field they do not use (seen live with
/// gpt-oss on Groq: `"depends_on": null`), and Groq validates tool calls against the schema
/// server-side, so the whole turn failed. Optional properties (not in `required`) therefore
/// also accept `null`, at every depth; [`strip_nulls`] then drops those keys from the
/// arguments, so tools only ever see a field given or absent, exactly as before.
fn nullable_optionals(schema: &mut Value) {
    let Some(obj) = schema.as_object_mut() else { return };
    let required: Vec<String> = obj.get("required").and_then(Value::as_array).map(|r| r.iter().filter_map(Value::as_str).map(String::from).collect()).unwrap_or_default();
    if let Some(Value::Object(props)) = obj.get_mut("properties") {
        for (name, prop) in props.iter_mut() {
            nullable_optionals(prop);
            if required.contains(name) {
                continue;
            }
            if let Some(Value::String(t)) = prop.get("type").cloned() {
                if t != "null" {
                    prop["type"] = json!([t, "null"]);
                }
            }
        }
    }
    if let Some(items) = obj.get_mut("items") {
        nullable_optionals(items);
    }
}

/// Removes `null`-valued keys from tool arguments, at every depth (`null` = not given).
fn strip_nulls(value: &mut Value) {
    match value {
        Value::Object(map) => {
            map.retain(|_, v| !v.is_null());
            map.values_mut().for_each(strip_nulls);
        }
        Value::Array(items) => items.iter_mut().for_each(strip_nulls),
        _ => {}
    }
}

/// Runtime history → chat messages.
/// - Assistant turns produced by this provider replay their stored message unchanged (it has
///   the text and tool calls, never the reasoning).
/// - Tool results are `role: tool` messages bound to their call id.
pub fn to_openai_messages(provider_id: &str, system_prompt: &str, messages: &[ModelMessage]) -> Vec<Value> {
    let mut out = Vec::new();
    if !system_prompt.trim().is_empty() {
        out.push(json!({ "role": "system", "content": system_prompt }));
    }
    for msg in messages {
        match msg.role {
            ROLE_SYSTEM => {
                if !msg.content.trim().is_empty() {
                    out.push(json!({ "role": "system", "content": msg.content }));
                }
            }
            ROLE_USER => {
                if !msg.content.trim().is_empty() {
                    out.push(json!({ "role": "user", "content": msg.content }));
                }
            }
            ROLE_TOOL => out.push(json!({ "role": "tool", "tool_call_id": msg.tool_call_id.as_deref().unwrap_or("unknown"), "content": msg.content })),
            ROLE_ASSISTANT => {
                if msg.provider_id.as_deref() == Some(provider_id) {
                    if let Some(stored @ Value::Object(_)) = &msg.provider_content {
                        out.push(stored.clone());
                        continue;
                    }
                }
                if msg.content.trim().is_empty() && msg.tool_calls.is_empty() {
                    continue;
                }
                let mut m = json!({ "role": "assistant", "content": if msg.content.trim().is_empty() { Value::Null } else { Value::String(msg.content.clone()) } });
                if !msg.tool_calls.is_empty() {
                    m["tool_calls"] = Value::Array(
                        msg.tool_calls
                            .iter()
                            .map(|c| json!({ "id": c.id, "type": "function", "function": { "name": c.name, "arguments": Value::Object(c.arguments.clone()).to_string() } }))
                            .collect(),
                    );
                }
                out.push(m);
            }
            _ => {}
        }
    }
    out
}

pub fn build_request_body(preset: &Preset, request: &ModelRequest, model: &str) -> Value {
    let mut body = json!({
        "model": model,
        "stream": true,
        "stream_options": { "include_usage": true },
        "max_tokens": preset.max_tokens,
        "messages": to_openai_messages(preset.id, &request.system_prompt, &request.messages),
    });
    if !request.tools.is_empty() {
        body["tools"] = Value::Array(request.tools.iter().map(to_openai_tool).collect());
        body["tool_choice"] = Value::String("auto".into());
    }
    body
}

// ------------------------------------------------------------------ stream accumulation

/// A failure while reading the stream.
#[derive(Debug, Clone, PartialEq)]
pub enum CompatStreamError {
    /// An `{"error": ...}` chunk (status when the provider gives one).
    Api { status: Option<u16>, message: String },
    Malformed(String),
}

#[derive(Debug, Clone, PartialEq)]
pub enum ChunkDelta {
    Text(String),
    Reasoning(String),
}

#[derive(Debug, Clone, Default, PartialEq)]
struct PartialCall {
    id: String,
    name: String,
    arguments: String,
}

/// One finished tool call: arguments parsed, or why they could not be.
#[derive(Debug, Clone, PartialEq)]
pub struct AssembledCall {
    pub id: String,
    pub name: String,
    pub arguments: Result<Map<String, Value>, String>,
}

/// Accumulates one streamed chat completion.
#[derive(Default)]
pub struct ChatAccumulator {
    text: String,
    calls: BTreeMap<u64, PartialCall>,
    pub finish_reason: Option<String>,
    pub usage: Option<Value>,
    pub model: Option<String>,
    done: bool,
    /// The provider refused the model's tool call itself (Groq `tool_use_failed`: the call
    /// did not match the tool's schema). The model is told why and can call again.
    pub tool_use_failed: Option<String>,
    /// The provider could not parse the model's output (Groq `output_parse_failed`, or any
    /// error that carries the `failed_generation`). A sampling failure, not an outage: the
    /// turn is asked again (see [`OUTPUT_RETRIES`]).
    pub output_failed: Option<String>,
}

/// How a provider error that names the model's own generation is handled.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GenerationFailure {
    /// It refused a tool call (`tool_use_failed`): the model is told and calls again.
    ToolCall,
    /// It could not parse the output: the turn is asked again.
    Output,
}

/// Whether an `error` object is about the model's generation rather than the service.
pub fn generation_failure(err: &Value) -> Option<GenerationFailure> {
    match str_of(err, "code") {
        Some("tool_use_failed") => Some(GenerationFailure::ToolCall),
        Some("output_parse_failed" | "json_validate_failed") => Some(GenerationFailure::Output),
        _ if err.get("failed_generation").is_some() => Some(GenerationFailure::Output),
        _ => None,
    }
}

/// A turn whose output the provider could not parse is asked again this many times.
pub const OUTPUT_RETRIES: u32 = 2;

fn str_of<'a>(v: &'a Value, k: &str) -> Option<&'a str> {
    v.get(k).and_then(Value::as_str)
}

impl ChatAccumulator {
    /// `[DONE]` arrived, or the model reported why it stopped.
    pub fn is_complete(&self) -> bool {
        self.done
    }

    pub fn has_finish(&self) -> bool {
        self.finish_reason.is_some()
    }

    pub fn text(&self) -> &str {
        &self.text
    }

    pub fn apply(&mut self, ev: &SseEvent) -> Result<Vec<ChunkDelta>, CompatStreamError> {
        let data = ev.data.trim();
        if data.is_empty() {
            return Ok(vec![]);
        }
        if data == "[DONE]" {
            self.done = true;
            return Ok(vec![]);
        }
        let v: Value = serde_json::from_str(data).map_err(|e| CompatStreamError::Malformed(format!("unparseable chunk: {e}")))?;
        if let Some(err) = v.get("error").filter(|e| !e.is_null()) {
            let message = str_of(err, "message").map(String::from).or_else(|| err.as_str().map(String::from)).unwrap_or_else(|| "Unknown streaming error.".into());
            match generation_failure(err) {
                Some(GenerationFailure::ToolCall) => self.tool_use_failed = Some(message),
                Some(GenerationFailure::Output) => self.output_failed = Some(message),
                None => {
                    let status = err.get("code").and_then(Value::as_u64).and_then(|c| u16::try_from(c).ok());
                    return Err(CompatStreamError::Api { status, message });
                }
            }
            self.done = true;
            return Ok(vec![]);
        }
        if let Some(m) = str_of(&v, "model").filter(|m| !m.is_empty()) {
            self.model = Some(m.to_string());
        }
        if let Some(u) = v.get("usage").filter(|u| u.is_object()).or_else(|| v.get("x_groq").and_then(|x| x.get("usage")).filter(|u| u.is_object())) {
            self.usage = Some(u.clone());
        }
        let mut out = Vec::new();
        let Some(choice) = v.get("choices").and_then(Value::as_array).and_then(|c| c.first()) else { return Ok(out) };
        let delta = choice.get("delta").or_else(|| choice.get("message")).cloned().unwrap_or(Value::Null);
        for key in ["reasoning", "reasoning_content"] {
            if let Some(r) = str_of(&delta, key).filter(|r| !r.is_empty()) {
                out.push(ChunkDelta::Reasoning(r.to_string()));
                break;
            }
        }
        if let Some(t) = str_of(&delta, "content").filter(|t| !t.is_empty()) {
            self.text.push_str(t);
            out.push(ChunkDelta::Text(t.to_string()));
        }
        if let Some(calls) = delta.get("tool_calls").and_then(Value::as_array) {
            for call in calls {
                let id = str_of(call, "id").unwrap_or("");
                let index = match call.get("index").and_then(Value::as_u64) {
                    Some(i) => i,
                    // No index (some servers send whole calls): a new id is a new call.
                    None if !id.is_empty() && !self.calls.values().any(|c| c.id == id) => self.calls.keys().next_back().map(|k| k + 1).unwrap_or(0),
                    None => self.calls.keys().next_back().copied().unwrap_or(0),
                };
                let entry = self.calls.entry(index).or_default();
                if !id.is_empty() && entry.id.is_empty() {
                    entry.id = id.to_string();
                }
                if let Some(f) = call.get("function") {
                    if let Some(name) = str_of(f, "name").filter(|n| !n.is_empty()) {
                        // Names arrive whole in practice; tolerate a split name too.
                        if entry.name != name {
                            entry.name.push_str(name);
                        }
                    }
                    match f.get("arguments") {
                        Some(Value::String(part)) => entry.arguments.push_str(part),
                        // Some servers send the arguments as an object.
                        Some(obj @ Value::Object(_)) => entry.arguments.push_str(&obj.to_string()),
                        _ => {}
                    }
                }
            }
        }
        if let Some(reason) = str_of(choice, "finish_reason").filter(|r| !r.is_empty()) {
            self.finish_reason = Some(reason.to_string());
        }
        Ok(out)
    }

    /// The calls in index order, with arguments parsed (an empty string is `{}`).
    pub fn calls(&self) -> Vec<AssembledCall> {
        self.calls
            .values()
            .map(|c| {
                let raw = c.arguments.trim();
                let arguments = if raw.is_empty() {
                    Ok(Map::new())
                } else {
                    match serde_json::from_str::<Value>(raw) {
                        Ok(mut v @ Value::Object(_)) => {
                            strip_nulls(&mut v);
                            Ok(v.as_object().cloned().unwrap_or_default())
                        }
                        Ok(_) => Err("the arguments are not a JSON object".to_string()),
                        Err(e) => Err(format!("the arguments are not valid JSON ({e})")),
                    }
                };
                let id = if TOOL_CALL_ID.is_match(&c.id) { c.id.clone() } else { new_tool_call_id() };
                AssembledCall { id, name: c.name.clone(), arguments }
            })
            .collect()
    }
}

/// The assistant message to replay next turn: text and tool calls, never reasoning. Calls
/// whose arguments did not parse are replayed with `{}` (their tool result explains why).
fn assistant_message(text: &str, calls: &[AssembledCall]) -> Value {
    let mut m = json!({ "role": "assistant", "content": if text.trim().is_empty() { Value::Null } else { Value::String(text.to_string()) } });
    if !calls.is_empty() {
        m["tool_calls"] = Value::Array(
            calls
                .iter()
                .map(|c| {
                    let args = c.arguments.as_ref().map(|a| Value::Object(a.clone()).to_string()).unwrap_or_else(|_| "{}".into());
                    json!({ "id": c.id, "type": "function", "function": { "name": c.name, "arguments": args } })
                })
                .collect(),
        );
    }
    m
}

/// The finished stream → tool calls and the finish event.
pub fn interpret(acc: &ChatAccumulator, preset: &Preset) -> Vec<ModelEvent> {
    if let Some(message) = &acc.tool_use_failed {
        return refused_tool_call(acc.text(), message, preset);
    }
    let calls = acc.calls();
    let reason = acc.finish_reason.as_deref().unwrap_or("");
    if reason == "content_filter" {
        return vec![ModelEvent::Finish(Finish::error("safety_refusal", format!("{} filtered this response (content_filter).", preset.label)))];
    }
    if reason == "length" && !calls.is_empty() {
        // A truncated tool input can still parse; never run it.
        return vec![ModelEvent::Finish(Finish::error("invalid_output", "The model's tool input was cut off at the output limit. Retry with a narrower task."))];
    }
    if reason == "length" && acc.text().trim().is_empty() {
        return vec![ModelEvent::Finish(Finish::error(
            "invalid_output",
            format!("The model used its whole output limit ({} tokens) without answering. Retry with a narrower task.", preset.max_tokens),
        ))];
    }
    let content = assistant_message(acc.text(), &calls);
    if calls.is_empty() {
        return vec![ModelEvent::Finish(Finish::stop(Some(content)))];
    }
    // Some servers report `stop` with tool calls: the calls decide.
    let mut events: Vec<ModelEvent> = calls
        .into_iter()
        .map(|c| match c.arguments {
            Ok(input) => ModelEvent::ToolCall { id: c.id, name: c.name, input },
            Err(error) => ModelEvent::InvalidToolCall { id: c.id, name: c.name, error },
        })
        .collect();
    events.push(ModelEvent::Finish(Finish::tool_calls(Some(content))));
    events
}

static REFUSED_TOOL: Lazy<Regex> = Lazy::new(|| Regex::new(r#"(?:for tool|call tool|tool named)\s+[`'"]?([A-Za-z0-9_.:-]{1,64})"#).expect("valid regex"));

/// The provider refused the model's tool call (`tool_use_failed`). Not a provider outage:
/// the turn ends with that call marked unusable, so the runtime answers it with a tool error
/// the model sees and it can call again (never executed). The provider's message is
/// untrusted text and is capped.
fn refused_tool_call(text: &str, message: &str, preset: &Preset) -> Vec<ModelEvent> {
    let name = REFUSED_TOOL.captures(message).map(|c| c[1].to_string()).unwrap_or_else(|| "unknown_tool".into());
    let detail: String = message.chars().take(600).collect();
    let call = AssembledCall { id: new_tool_call_id(), name: name.clone(), arguments: Err(format!("{} refused the call: {detail}", preset.label)) };
    let content = assistant_message(text, std::slice::from_ref(&call));
    let AssembledCall { id, arguments, .. } = call;
    vec![
        ModelEvent::InvalidToolCall { id, name, error: arguments.err().unwrap_or_default() },
        ModelEvent::Finish(Finish::tool_calls(Some(content))),
    ]
}

/// Provider text in an error message, capped (untrusted text).
fn clip(text: &str) -> String {
    text.chars().take(300).collect()
}

fn usage_of(acc: &ChatAccumulator, preset: &Preset, model: &str, latency_ms: i64) -> Option<ModelUsage> {
    let u = acc.usage.as_ref()?;
    let n = |k: &str| u.get(k).and_then(Value::as_i64).unwrap_or(0);
    let cached = u.get("prompt_tokens_details").and_then(|d| d.get("cached_tokens")).and_then(Value::as_i64).unwrap_or(0).max(0);
    Some(ModelUsage {
        provider: preset.id.into(),
        model: model.to_string(),
        // Cached prompt tokens are reported apart, as for Claude (the runtime adds them back).
        input_tokens: (n("prompt_tokens") - cached).max(0),
        output_tokens: n("completion_tokens"),
        cache_read_tokens: cached,
        cache_creation_tokens: 0,
        latency_ms,
    })
}

// ------------------------------------------------------------------ errors and rate limits

static RESET_PART: Lazy<Regex> = Lazy::new(|| Regex::new(r"(\d+(?:\.\d+)?)(ms|h|m|s)").expect("valid regex"));
static TRY_AGAIN: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)try again in ((?:\d+(?:\.\d+)?(?:ms|h|m|s))+)").expect("valid regex"));
static LIMIT_KIND: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)\b(requests|tokens) per (minute|day)\b").expect("valid regex"));
static TPM_SIZE: Lazy<Regex> = Lazy::new(|| Regex::new(r"Limit (\d+), Requested (\d+)").expect("valid regex"));

/// `"2m59.56s"`, `"7.66s"`, `"350ms"`, `"1h2m"`, or plain seconds (`"12"`).
pub fn parse_reset(s: &str) -> Option<Duration> {
    let s = s.trim();
    if let Ok(secs) = s.parse::<f64>() {
        return (secs.is_finite() && secs >= 0.0).then(|| Duration::from_secs_f64(secs));
    }
    let mut total = 0.0;
    let mut consumed = 0;
    for c in RESET_PART.captures_iter(s) {
        let n: f64 = c[1].parse().ok()?;
        total += match &c[2] {
            "h" => n * 3600.0,
            "m" => n * 60.0,
            "s" => n,
            _ => n / 1000.0,
        };
        consumed += c[0].len();
    }
    (consumed > 0 && consumed == s.len()).then(|| Duration::from_secs_f64(total))
}

/// How long the server asks us to wait (None = it did not say).
pub fn server_delay(headers: &HeaderMap, body_message: &str) -> Option<Duration> {
    let header = |k: &str| headers.get(k).and_then(|v| v.to_str().ok()).map(str::trim);
    if let Some(ms) = header("retry-after-ms").and_then(|s| s.parse::<f64>().ok()).filter(|ms| ms.is_finite() && *ms >= 0.0) {
        return Some(Duration::from_millis(ms as u64));
    }
    if let Some(d) = header("retry-after").and_then(parse_reset) {
        return Some(d);
    }
    // The dimension that ran out (Groq: `x-ratelimit-remaining-requests: 0`).
    for dim in ["requests", "tokens"] {
        if header(&format!("x-ratelimit-remaining-{dim}")) == Some("0") {
            if let Some(d) = header(&format!("x-ratelimit-reset-{dim}")).and_then(parse_reset) {
                return Some(d);
            }
        }
    }
    // OpenRouter: `X-RateLimit-Reset` is an epoch timestamp in milliseconds.
    if let Some(at) = header("x-ratelimit-reset").and_then(|s| s.parse::<u64>().ok()).filter(|v| *v > 1_000_000_000_000) {
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0);
        return Some(Duration::from_millis(at.saturating_sub(now)));
    }
    TRY_AGAIN.captures(body_message).and_then(|c| parse_reset(&c[1]))
}

fn backoff(config: RetryConfig, attempt: u32) -> Duration {
    let mut ms = (config.base_delay_ms as f64 * 2f64.powi(attempt as i32)).min(config.max_delay_ms as f64);
    if config.jitter {
        ms *= 1.0 - rand::random::<f64>() * 0.25;
    }
    Duration::from_millis(ms as u64)
}

/// `12 s`, `3 min 5 s`, `about 2 h`.
pub fn fmt_wait(d: Duration) -> String {
    let secs = d.as_secs_f64().ceil() as u64;
    match secs {
        0..=59 => format!("{} s", secs.max(1)),
        60..=3599 if secs % 60 == 0 => format!("{} min", secs / 60),
        60..=3599 => format!("{} min {} s", secs / 60, secs % 60),
        _ => format!("about {} h", (secs as f64 / 3600.0).round() as u64),
    }
}

fn limit_phrase(preset: &Preset) -> String {
    if preset.local {
        format!("{} is busy", preset.label)
    } else {
        format!("{} free tier limit reached", preset.label)
    }
}

/// Removes the key itself and anything that looks like a secret.
fn scrub(text: &str, key: Option<&str>) -> String {
    let mut t = text.to_string();
    if let Some(k) = key.filter(|k| k.len() >= 8) {
        t = t.replace(k, "[REDACTED]");
    }
    redact::redact(crate::domains::checks::truncate_chars(t.trim(), 300))
}

fn error_message_from_body(body: &str) -> String {
    serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|v| {
            let e = v.get("error")?;
            str_of(e, "message").map(String::from).or_else(|| e.as_str().map(String::from))
        })
        .unwrap_or_else(|| body.trim().to_string())
}

/// HTTP status → #88 category, with messages that say what to do.
pub fn map_status(preset: &Preset, model: &str, status: u16, api_message: &str) -> MappedError {
    let label = preset.label;
    let msg = api_message;
    let lower = msg.to_lowercase();
    match status {
        401 => MappedError { code: "authentication", message: format!("The {label} API key was rejected. Update it in Agent settings → Model.") },
        402 => MappedError { code: "invalid_request", message: format!("{label} asked for payment for this request. Pick a free model (ids ending in \":free\").") },
        403 => MappedError { code: "authentication", message: format!("This {label} API key is not allowed to use the model: {msg}") },
        404 => MappedError { code: "invalid_request", message: format!("The model \"{model}\" is not available on {label}. Pick another model in Agent settings → Model.") },
        413 | 400 if lower.contains("tokens per minute") || lower.contains("(tpm)") => {
            let size = TPM_SIZE.captures(msg).map(|c| format!(" (about {} tokens; the limit is {})", &c[2], &c[1])).unwrap_or_default();
            MappedError {
                code: "context_too_large",
                message: format!("This turn is larger than {label}'s free per-minute token limit{size}. Use a smaller task, or another model or provider."),
            }
        }
        413 => MappedError { code: "context_too_large", message: "The request exceeded the model's size limit.".into() },
        400 if lower.contains("context length") || lower.contains("context_length") || lower.contains("context window") => {
            MappedError { code: "context_too_large", message: format!("The conversation is longer than {model}'s context window. Start a new run with a narrower task.") }
        }
        429 => MappedError { code: "rate_limited", message: format!("{}. Wait a minute and try again, or run one agent at a time.", limit_phrase(preset)) },
        s if s >= 500 => MappedError { code: "provider_unavailable", message: format!("{label} is temporarily unavailable (HTTP {s}).") },
        s => MappedError { code: "invalid_request", message: format!("{label} rejected the request (HTTP {s}): {msg}") },
    }
}

/// Why opening the stream failed; `rate_limited` lets the caller switch to the fallback model.
struct OpenFailure {
    error: MappedError,
    rate_limited: bool,
    /// The provider refused the model's tool call (`tool_use_failed`, HTTP 400): the model is
    /// told why instead of the run failing.
    tool_use_failed: Option<String>,
    /// The provider could not parse the model's output (HTTP 400): the turn is asked again.
    output_failed: bool,
}

impl From<MappedError> for OpenFailure {
    fn from(error: MappedError) -> Self {
        Self { error, rate_limited: false, tool_use_failed: None, output_failed: false }
    }
}

// ------------------------------------------------------------------ provider

pub struct OpenAiCompatProvider {
    preset: &'static Preset,
    base_url: String,
    resolve_key: KeyResolver,
    rate_retry: RetryConfig,
}

/// A model a preset can serve (`GET /models`, filtered to chat models).
#[derive(Debug, Clone, PartialEq)]
pub struct RemoteModel {
    pub id: String,
    pub context_window: Option<i64>,
}

/// Groq lists speech, guard and agentic-system models too; only chat models can drive agents.
const NON_CHAT_MARKERS: [&str; 10] = ["whisper", "tts", "guard", "playai", "orpheus", "compound", "embed", "allam", "safety", "rerank"];

/// `GET /models` response → the models usable for agent turns on this preset.
pub fn filter_models(preset: &Preset, body: &Value) -> Vec<RemoteModel> {
    let items = body.get("data").and_then(Value::as_array).or_else(|| body.get("models").and_then(Value::as_array)).cloned().unwrap_or_default();
    let mut out: Vec<RemoteModel> = items
        .iter()
        .filter_map(|m| {
            let id = str_of(m, "id")?.to_string();
            if validate_model(preset, &id).is_err() || m.get("active") == Some(&Value::Bool(false)) {
                return None;
            }
            let lower = id.to_lowercase();
            if NON_CHAT_MARKERS.iter().any(|k| lower.contains(k)) {
                return None;
            }
            // OpenRouter says which parameters a model supports: agents need tools.
            if let Some(params) = m.get("supported_parameters").and_then(Value::as_array) {
                if !params.iter().any(|p| p.as_str() == Some("tools")) {
                    return None;
                }
            }
            let context_window = m.get("context_window").or_else(|| m.get("context_length")).and_then(Value::as_i64);
            Some(RemoteModel { id, context_window })
        })
        .collect();
    out.sort_by(|a, b| a.id.cmp(&b.id));
    out.dedup_by(|a, b| a.id == b.id);
    out
}

impl OpenAiCompatProvider {
    pub fn new(preset: &'static Preset, resolve_key: KeyResolver) -> Self {
        Self { preset, base_url: preset.base_url.into(), resolve_key, rate_retry: RATE_LIMIT_RETRY }
    }

    /// The same preset talking to another endpoint (tests use a loopback server).
    pub fn with_base_url(preset: &'static Preset, base_url: &str, resolve_key: KeyResolver) -> Self {
        Self { preset, base_url: base_url.trim_end_matches('/').into(), resolve_key, rate_retry: RATE_LIMIT_RETRY }
    }

    pub fn with_rate_retry(mut self, config: RetryConfig) -> Self {
        self.rate_retry = config;
        self
    }

    pub fn preset(&self) -> &'static Preset {
        self.preset
    }

    fn headers(&self, key: Option<&str>) -> Result<HeaderMap, MappedError> {
        let mut h = HeaderMap::new();
        if let Some(key) = key {
            let mut v = HeaderValue::from_str(&format!("Bearer {key}"))
                .map_err(|_| MappedError { code: "authentication", message: format!("The stored {} API key is not a valid header value.", self.preset.label) })?;
            v.set_sensitive(true);
            h.insert("authorization", v);
        }
        h.insert("content-type", HeaderValue::from_static("application/json"));
        if self.preset.id == OPENROUTER.id {
            // OpenRouter's optional app attribution (no personal data).
            h.insert("x-title", HeaderValue::from_static("CONFLUX"));
        }
        Ok(h)
    }

    /// The key, or the "add a key" error for presets that need one.
    fn key(&self) -> Result<Option<String>, MappedError> {
        if self.preset.key_secret.is_none() {
            return Ok(None);
        }
        match (self.resolve_key)() {
            Some(k) => Ok(Some(k)),
            None => Err(MappedError { code: "authentication", message: format!("No {} API key is configured. Add one in Agent settings → Model.", self.preset.label) }),
        }
    }

    fn unreachable(&self) -> MappedError {
        if self.preset.local {
            MappedError { code: "provider_unavailable", message: format!("{} is not running on this computer. Install it from ollama.com and start it, or pick another provider.", self.preset.label) }
        } else {
            MappedError { code: "network_failure", message: format!("Could not reach {}. Check your network connection.", self.preset.label) }
        }
    }

    /// The timeline note for a turn asked again after an unparseable output.
    fn asking_again(&self) -> ModelEvent {
        ModelEvent::Retrying { message: format!("{} could not parse the model's output; asking again.", self.preset.label), delay_ms: 0 }
    }

    fn timed_out(&self) -> MappedError {
        MappedError { code: "timeout", message: format!("The request to {} timed out.", self.preset.label) }
    }

    /// POSTs the request; waits out 429/503 (server delay, capped) and retries connection
    /// failures and other retryable statuses.
    async fn open_stream(&self, key: Option<&str>, body: &str, out: &mut (dyn FnMut(ModelEvent) + Send)) -> Result<reqwest::Response, OpenFailure> {
        let url = format!("{}/chat/completions", self.base_url);
        let client = http::client_for(&url);
        let headers = self.headers(key)?;
        let (mut http_attempt, mut rate_attempt) = (0u32, 0u32);
        loop {
            let sent = tokio::time::timeout(REQUEST_TIMEOUT, client.post(&url).headers(headers.clone()).body(body.to_string()).send()).await;
            let failure = match sent {
                Err(_) => self.timed_out(),
                Ok(Err(e)) if e.is_timeout() => self.timed_out(),
                // Nothing listens (Ollama not started): retrying will not help.
                Ok(Err(e)) if e.is_connect() && self.preset.local => return Err(self.unreachable().into()),
                Ok(Err(_)) => self.unreachable(),
                Ok(Ok(resp)) if resp.status().is_success() => return Ok(resp),
                Ok(Ok(resp)) => {
                    let status = resp.status().as_u16();
                    let headers = resp.headers().clone();
                    let raw = read_bounded(resp, MAX_ERROR_BODY).await;
                    let api_message = scrub(&error_message_from_body(&raw), key);
                    let generation = if status == 400 { serde_json::from_str::<Value>(&raw).ok().and_then(|v| v.get("error").and_then(generation_failure)) } else { None };
                    match generation {
                        Some(GenerationFailure::ToolCall) => {
                            return Err(OpenFailure { error: map_status(self.preset, "", status, &api_message), rate_limited: false, tool_use_failed: Some(api_message), output_failed: false });
                        }
                        Some(GenerationFailure::Output) => {
                            let error = MappedError { code: "invalid_output", message: format!("{} could not parse the model's output: {}", self.preset.label, clip(&api_message)) };
                            return Err(OpenFailure { error, rate_limited: false, tool_use_failed: None, output_failed: true });
                        }
                        None => {}
                    }
                    let model = serde_json::from_str::<Value>(body).ok().and_then(|b| str_of(&b, "model").map(String::from)).unwrap_or_default();
                    if matches!(status, 429 | 503) {
                        let delay = server_delay(&headers, &api_message).unwrap_or_else(|| backoff(self.rate_retry, rate_attempt));
                        let cap = Duration::from_millis(self.rate_retry.max_delay_ms);
                        if delay > cap {
                            let kind = LIMIT_KIND.captures(&api_message).map(|c| format!(" ({} per {})", c[1].to_lowercase(), c[2].to_lowercase())).unwrap_or_default();
                            return Err(OpenFailure {
                                error: MappedError {
                                    code: "rate_limited",
                                    message: format!(
                                        "{}{kind}. It resets in {}. Try again later, or pick another model or provider in Agent settings → Model.",
                                        limit_phrase(self.preset),
                                        fmt_wait(delay)
                                    ),
                                },
                                rate_limited: true,
                                tool_use_failed: None,
                                output_failed: false,
                            });
                        }
                        if rate_attempt >= self.rate_retry.max_retries {
                            let mut error = map_status(self.preset, &model, 429, &api_message);
                            if status == 503 && !self.preset.local {
                                error = MappedError { code: "provider_unavailable", message: format!("{} is over capacity (HTTP 503) after {} retries. Try again shortly.", self.preset.label, rate_attempt) };
                            } else {
                                error.message = format!("{} after {} retries. Wait a minute and try again, or run one agent at a time.", limit_phrase(self.preset), rate_attempt);
                            }
                            return Err(OpenFailure { error, rate_limited: status == 429, tool_use_failed: None, output_failed: false });
                        }
                        out(ModelEvent::Retrying { message: format!("{}; retrying in {}.", limit_phrase(self.preset), fmt_wait(delay)), delay_ms: delay.as_millis() as u64 });
                        tokio::time::sleep(delay).await;
                        rate_attempt += 1;
                        continue;
                    }
                    if http_attempt < MAX_HTTP_RETRIES && (matches!(status, 408 | 409) || status >= 500) {
                        tokio::time::sleep(backoff(RetryConfig { max_retries: MAX_HTTP_RETRIES, base_delay_ms: 500, max_delay_ms: 8_000, jitter: true }, http_attempt)).await;
                        http_attempt += 1;
                        continue;
                    }
                    return Err(map_status(self.preset, &model, status, &api_message).into());
                }
            };
            if http_attempt >= MAX_HTTP_RETRIES {
                return Err(failure.into());
            }
            tokio::time::sleep(backoff(RetryConfig { max_retries: MAX_HTTP_RETRIES, base_delay_ms: 500, max_delay_ms: 8_000, jitter: true }, http_attempt)).await;
            http_attempt += 1;
        }
    }

    /// Reads one streamed completion, forwarding text and reasoning as thoughts.
    async fn read_stream(&self, resp: reqwest::Response, model: &str, key: Option<&str>, out: &mut (dyn FnMut(ModelEvent) + Send)) -> Result<ChatAccumulator, MappedError> {
        let mut parser = SseParser::default();
        let mut acc = ChatAccumulator::default();
        let mut stream = resp.bytes_stream();
        loop {
            let events = match tokio::time::timeout(IDLE_TIMEOUT, stream.next()).await {
                Err(_) => return Err(self.timed_out()),
                Ok(None) => {
                    self.apply_events(parser.finish(), &mut acc, model, key, out)?;
                    // Some servers close without `[DONE]` after the final chunk.
                    if acc.is_complete() || acc.has_finish() {
                        return Ok(acc);
                    }
                    return Err(MappedError { code: "network_failure", message: format!("The connection to {} closed before the response finished.", self.preset.label) });
                }
                Ok(Some(Err(_))) => return Err(self.unreachable()),
                Ok(Some(Ok(bytes))) => parser.push(&bytes),
            };
            self.apply_events(events, &mut acc, model, key, out)?;
            if acc.is_complete() {
                return Ok(acc);
            }
        }
    }

    fn apply_events(&self, events: Vec<SseEvent>, acc: &mut ChatAccumulator, model: &str, key: Option<&str>, out: &mut (dyn FnMut(ModelEvent) + Send)) -> Result<(), MappedError> {
        for ev in events {
            match acc.apply(&ev) {
                Ok(deltas) => {
                    for d in deltas {
                        match d {
                            ChunkDelta::Text(t) => out(ModelEvent::Thought(t)),
                            ChunkDelta::Reasoning(t) => out(ModelEvent::Reasoning(t)),
                        }
                    }
                }
                Err(CompatStreamError::Api { status, message }) => {
                    let message = scrub(&message, key);
                    return Err(match status {
                        Some(s) if s >= 400 => map_status(self.preset, model, s, &message),
                        _ => MappedError { code: "provider_unavailable", message: format!("{} stopped the response: {message}", self.preset.label) },
                    });
                }
                Err(CompatStreamError::Malformed(_)) => return Err(MappedError { code: "unknown", message: format!("{} sent an unexpected stream payload.", self.preset.label) }),
            }
            if acc.is_complete() {
                break;
            }
        }
        Ok(())
    }

    async fn get_models(&self) -> Result<Value, MappedError> {
        let key = self.key()?;
        let url = format!("{}/models", self.base_url);
        let headers = self.headers(key.as_deref())?;
        let client = http::client_for(&url);
        match tokio::time::timeout(Duration::from_secs(30), client.get(&url).headers(headers).send()).await {
            Err(_) => Err(self.timed_out()),
            Ok(Err(e)) if e.is_timeout() => Err(self.timed_out()),
            Ok(Err(_)) => Err(self.unreachable()),
            Ok(Ok(resp)) if resp.status().is_success() => {
                let text = read_bounded(resp, MAX_MODELS_BODY).await;
                serde_json::from_str(&text).map_err(|_| MappedError { code: "unknown", message: format!("{} returned an unexpected model list.", self.preset.label) })
            }
            Ok(Ok(resp)) => {
                let status = resp.status().as_u16();
                let text = read_bounded(resp, MAX_ERROR_BODY).await;
                Err(map_status(self.preset, "", status, &scrub(&error_message_from_body(&text), key.as_deref())))
            }
        }
    }

    /// The live model list (`GET /models`, filtered to chat models this preset allows).
    pub async fn list_models(&self) -> Result<Vec<RemoteModel>, String> {
        self.get_models().await.map(|v| filter_models(self.preset, &v)).map_err(|e| e.message)
    }

    /// Validates the key (and that the model exists) without spending tokens.
    pub async fn test_connection(&self, model: &str) -> (bool, String, i64) {
        let started = Instant::now();
        let elapsed = |s: Instant| s.elapsed().as_millis() as i64;
        if let Err(e) = self.key() {
            return (false, e.message, 0);
        }
        if let Err(e) = validate_model(self.preset, model) {
            return (false, e, 0);
        }
        match self.get_models().await {
            Err(e) => (false, e.message, elapsed(started)),
            Ok(body) => {
                let models = filter_models(self.preset, &body);
                if models.is_empty() && self.preset.local {
                    return (false, format!("{} is running, but no models are installed. Run \"ollama pull {}\" first.", self.preset.label, self.preset.default_model), elapsed(started));
                }
                if models.iter().any(|m| m.id == model) {
                    (true, format!("Connected. {model} is available."), elapsed(started))
                } else {
                    (false, format!("Connected, but {model} is not available on {}. Pick another model.", self.preset.label), elapsed(started))
                }
            }
        }
    }
}

async fn read_bounded(resp: reqwest::Response, max: usize) -> String {
    let mut buf = Vec::new();
    let mut stream = resp.bytes_stream();
    while let Ok(Some(Ok(chunk))) = tokio::time::timeout(Duration::from_secs(30), stream.next()).await {
        let room = max.saturating_sub(buf.len());
        buf.extend_from_slice(&chunk[..chunk.len().min(room)]);
        if buf.len() >= max {
            break;
        }
    }
    String::from_utf8_lossy(&buf).into_owned()
}

#[async_trait]
impl ModelProvider for OpenAiCompatProvider {
    fn id(&self) -> &'static str {
        self.preset.id
    }

    fn name(&self) -> &'static str {
        self.preset.display_name
    }

    async fn generate(&self, request: ModelRequest, out: EventSink<'_>) {
        let key = match self.key() {
            Ok(k) => k,
            Err(e) => {
                out(ModelEvent::Finish(Finish::error(e.code, e.message)));
                return;
            }
        };
        let requested = request.model.clone().filter(|m| !m.trim().is_empty()).unwrap_or_else(|| self.preset.default_model.into());
        if let Err(e) = validate_model(self.preset, &requested) {
            out(ModelEvent::Finish(Finish::error("invalid_request", e)));
            return;
        }
        let started = Instant::now();
        // Auto runs its own cross-provider chain: no fallback to this preset's other models.
        let exact = request.exact_model;
        let mut model = requested.clone();
        let mut tried = vec![model.clone()];
        // Whether this turn already showed text: a turn that streamed something is not
        // re-asked on another model (the timeline would show two answers).
        let shown = std::sync::atomic::AtomicBool::new(false);
        let mut tracked = |ev: ModelEvent| {
            if matches!(ev, ModelEvent::Thought(_) | ModelEvent::Reasoning(_)) {
                shown.store(true, std::sync::atomic::Ordering::Relaxed);
            }
            out(ev)
        };
        let out: &mut (dyn FnMut(ModelEvent) + Send) = &mut tracked;
        // Seen live on Groq (gpt-oss): "Parsing failed. The model generated output that could not
        // be parsed" failed the run as an outage. A new sample usually parses: ask again.
        let mut output_retries = 0u32;
        loop {
            // Small per-minute token limits: older history is condensed for this request only.
            let compacted = compact::prompt_budget(self.preset.id, &model, self.preset.max_tokens).and_then(|budget| compact::compact(&request, budget));
            if compacted.is_some() {
                log::debug!("{}: older history condensed to fit {model}'s per-minute token limit", self.preset.label);
            }
            let body = build_request_body(self.preset, compacted.as_ref().unwrap_or(&request), &model).to_string();
            let resp = match self.open_stream(key.as_deref(), &body, out).await {
                Ok(r) => r,
                Err(f) => {
                    if let Some(message) = &f.tool_use_failed {
                        for ev in refused_tool_call("", message, self.preset) {
                            out(ev);
                        }
                        return;
                    }
                    if f.output_failed && output_retries < OUTPUT_RETRIES {
                        output_retries += 1;
                        out(self.asking_again());
                        continue;
                    }
                    if let Some(next) = self.fallback(&model, &tried, f.error.code, f.rate_limited).filter(|_| !exact) {
                        out(self.continues_on(&model, next, f.error.code, f.rate_limited));
                        model = next.to_string();
                        tried.push(model.clone());
                        continue;
                    }
                    out(ModelEvent::Finish(Finish::error(f.error.code, f.error.message)));
                    return;
                }
            };
            match self.read_stream(resp, &model, key.as_deref(), out).await {
                Ok(acc) if acc.output_failed.is_some() => {
                    if output_retries < OUTPUT_RETRIES {
                        output_retries += 1;
                        out(self.asking_again());
                        continue;
                    }
                    let message = scrub(acc.output_failed.as_deref().unwrap_or(""), key.as_deref());
                    let message = format!("{} could not parse the model's output {} times: {}", self.preset.label, OUTPUT_RETRIES + 1, clip(&message));
                    out(ModelEvent::Finish(Finish::error("invalid_output", message)));
                }
                Ok(acc) => {
                    if let Some(u) = usage_of(&acc, self.preset, &model, started.elapsed().as_millis() as i64) {
                        out(ModelEvent::Usage(u));
                    }
                    for mut ev in interpret(&acc, self.preset) {
                        if let ModelEvent::Finish(f) = &mut ev {
                            if model != requested {
                                f.served_by = Some(model.clone());
                            }
                        }
                        out(ev);
                    }
                }
                Err(e) => {
                    // Nothing shown yet (the model stalled or its server failed before the
                    // first token): the turn can still continue on the next model.
                    if !shown.load(std::sync::atomic::Ordering::Relaxed) {
                        if let Some(next) = self.fallback(&model, &tried, e.code, false).filter(|_| !exact) {
                            out(self.continues_on(&model, next, e.code, false));
                            model = next.to_string();
                            tried.push(model.clone());
                            continue;
                        }
                    }
                    out(ModelEvent::Finish(Finish::error(e.code, e.message)));
                }
            }
            return;
        }
    }
}

impl OpenAiCompatProvider {
    /// The model to continue this turn on after `model` failed with `code`, if any.
    fn fallback(&self, model: &str, tried: &[String], code: &str, rate_limited: bool) -> Option<&'static str> {
        if self.preset.local || !worth_another_model(code, rate_limited) {
            return None;
        }
        self.preset.next_model(model, tried)
    }

    /// The timeline note for a turn that moves to `next` (the `model.retrying` event).
    fn continues_on(&self, model: &str, next: &str, code: &str, rate_limited: bool) -> ModelEvent {
        let message = if rate_limited || code == "rate_limited" {
            format!("{}; this turn continues on {next}.", limit_phrase(self.preset))
        } else {
            let why = match code {
                "timeout" => "timed out",
                "network_failure" => "could not be reached",
                _ => "is unavailable",
            };
            format!("{} {why} on {model}; this turn continues on {next}.", self.preset.label)
        };
        ModelEvent::Retrying { message, delay_ms: 0 }
    }
}

#[cfg(test)]
pub(crate) mod tests;
