//! Shared plumbing for the provider integrations (`issues`, `ci`, `observability`,
//! `communication`, `deployment`): a small HTTP transport abstraction (live or scripted for
//! tests, mirroring the injectable `fetcher` of the TypeScript providers), JS-like JSON access
//! helpers and safe error formatting.
//!
//! Credentials only ever travel in request headers or bodies. Error strings produced here never
//! contain request URLs (webhook URLs are secrets) and provider bodies are redacted and
//! truncated before they can reach the renderer.

use std::collections::VecDeque;
use std::time::Duration;

use async_trait::async_trait;
use parking_lot::Mutex;
use serde_json::Value;

use crate::domains::checks::truncate_chars;
use crate::services::{http, redact, ssrf};

pub const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
/// Upper bound on a response body we keep in memory (CI logs are the largest).
pub const MAX_BODY_BYTES: usize = 8 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Method {
    Get,
    Post,
    Put,
    Patch,
    Delete,
}

impl Method {
    pub fn as_str(self) -> &'static str {
        match self {
            Method::Get => "GET",
            Method::Post => "POST",
            Method::Put => "PUT",
            Method::Patch => "PATCH",
            Method::Delete => "DELETE",
        }
    }
}

/// Where a request may go.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Target {
    /// A fixed, well-known provider host chosen by the code (api.linear.app, api.vercel.com…).
    Fixed,
    /// A user-supplied endpoint: SSRF-checked and pinned via [`ssrf::guarded_client`].
    User(ssrf::Options),
}

/// One outbound request. Deliberately not `Debug`: headers carry credentials.
#[derive(Clone)]
pub struct HttpRequest {
    pub method: Method,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: Option<String>,
    pub target: Target,
}

impl HttpRequest {
    pub fn new(method: Method, url: impl Into<String>, target: Target) -> Self {
        Self { method, url: url.into(), headers: Vec::new(), body: None, target }
    }
    pub fn get(url: impl Into<String>, target: Target) -> Self {
        Self::new(Method::Get, url, target)
    }
    pub fn post(url: impl Into<String>, target: Target) -> Self {
        Self::new(Method::Post, url, target)
    }
    pub fn header(mut self, name: &str, value: impl Into<String>) -> Self {
        self.headers.push((name.to_string(), value.into()));
        self
    }
    pub fn bearer(self, token: &str) -> Self {
        self.header("Authorization", format!("Bearer {}", token.trim()))
    }
    /// JSON body with `Content-Type: application/json`.
    pub fn json(mut self, body: &Value) -> Self {
        self.body = Some(body.to_string());
        if !self.headers.iter().any(|(k, _)| k.eq_ignore_ascii_case("content-type")) {
            self.headers.push(("Content-Type".into(), "application/json".into()));
        }
        self
    }
    pub fn header_value(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.as_str())
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct HttpResponse {
    pub status: u16,
    pub body: String,
}

impl HttpResponse {
    pub fn ok(&self) -> bool {
        (200..300).contains(&self.status)
    }
    /// The body as JSON (`Null` when empty or not JSON, like a tolerant `res.json()`).
    pub fn json(&self) -> Value {
        serde_json::from_str(&self.body).unwrap_or(Value::Null)
    }
}

#[async_trait]
pub trait Transport: Send + Sync {
    /// Network failures come back as a safe message (no URL, redacted).
    async fn send(&self, req: HttpRequest) -> Result<HttpResponse, String>;
}

/// The real network.
pub struct LiveTransport;

#[async_trait]
impl Transport for LiveTransport {
    async fn send(&self, req: HttpRequest) -> Result<HttpResponse, String> {
        let (url, client) = match req.target {
            Target::Fixed => {
                let url = url::Url::parse(&req.url).map_err(|_| "Malformed URL.".to_string())?;
                (url, http::client_for(&req.url).clone())
            }
            Target::User(opts) => ssrf::guarded_client(&req.url, opts).await?,
        };
        let method = reqwest::Method::from_bytes(req.method.as_str().as_bytes()).expect("valid method");
        let mut builder = client.request(method, url).timeout(REQUEST_TIMEOUT);
        for (k, v) in &req.headers {
            builder = builder.header(k.as_str(), v.as_str());
        }
        if let Some(body) = req.body {
            builder = builder.body(body);
        }
        let res = builder.send().await.map_err(net_error)?;
        let status = res.status().as_u16();
        let bytes = res.bytes().await.map_err(net_error)?;
        let slice = &bytes[..bytes.len().min(MAX_BODY_BYTES)];
        Ok(HttpResponse { status, body: String::from_utf8_lossy(slice).into_owned() })
    }
}

/// A reqwest error without its URL (webhook URLs carry secrets), redacted.
pub fn net_error(e: reqwest::Error) -> String {
    let kind = if e.is_timeout() {
        "request timed out"
    } else if e.is_connect() {
        "connection failed"
    } else if e.is_redirect() {
        "redirect refused"
    } else {
        "request failed"
    };
    let detail = redact::redact(&e.without_url().to_string());
    log::debug!("integration http error: {detail}");
    format!("Network error: {kind}")
}

/// A provider error body made safe for the renderer: secrets redacted, at most 300 chars.
pub fn safe_body(body: &str) -> String {
    redact::redact(truncate_chars(body.trim(), 300))
}

/// Scripted transport for tests: replies in order and records every request.
#[derive(Default)]
pub struct MockTransport {
    replies: Mutex<VecDeque<Result<HttpResponse, String>>>,
    pub calls: Mutex<Vec<HttpRequest>>,
}

impl MockTransport {
    pub fn new() -> Self {
        Self::default()
    }
    pub fn reply(self, status: u16, body: Value) -> Self {
        self.replies.lock().push_back(Ok(HttpResponse { status, body: if body.is_null() { String::new() } else { body.to_string() } }));
        self
    }
    pub fn reply_text(self, status: u16, body: &str) -> Self {
        self.replies.lock().push_back(Ok(HttpResponse { status, body: body.to_string() }));
        self
    }
    pub fn fail(self, message: &str) -> Self {
        self.replies.lock().push_back(Err(message.to_string()));
        self
    }
    pub fn requests(&self) -> Vec<HttpRequest> {
        self.calls.lock().clone()
    }
}

#[async_trait]
impl Transport for MockTransport {
    async fn send(&self, req: HttpRequest) -> Result<HttpResponse, String> {
        // User-supplied targets are still SSRF-checked (synchronously) so tests cover it.
        if let Target::User(opts) = req.target {
            ssrf::validate_target(&req.url, opts).map_err(|r| format!("Outbound request blocked: {r}"))?;
        }
        self.calls.lock().push(req);
        self.replies.lock().pop_front().unwrap_or_else(|| Ok(HttpResponse { status: 200, body: "{}".into() }))
    }
}

// ------------------------------------------------------------------ JS-like JSON helpers

/// `v?.a?.b` via a JSON pointer (`/a/b`); missing → `Null`.
pub fn at<'a>(v: &'a Value, pointer: &str) -> &'a Value {
    v.pointer(pointer).unwrap_or(&Value::Null)
}

/// `value || undefined` for strings.
pub fn truthy(v: &Value) -> Option<String> {
    v.as_str().filter(|s| !s.is_empty()).map(str::to_string)
}

pub fn str_or(v: &Value, default: &str) -> String {
    truthy(v).unwrap_or_else(|| default.to_string())
}

/// `String(value)` for strings/numbers/bools; empty otherwise.
pub fn string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        Value::Bool(b) => b.to_string(),
        _ => String::new(),
    }
}

/// Non-empty `String(value)`.
pub fn opt_string(v: &Value) -> Option<String> {
    Some(string(v)).filter(|s| !s.is_empty())
}

pub fn is_truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

pub fn items(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or(&[])
}

pub fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

/// `new Date(s).getTime()` for ISO-8601 strings (`None` when unparseable).
pub fn iso_ms(s: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(s.trim()).map(|d| d.timestamp_millis()).ok()
}

/// `iso_ms` on a JSON value.
pub fn json_ms(v: &Value) -> Option<i64> {
    v.as_str().and_then(iso_ms)
}

/// `s.replace(/\/+$/, "")` after trimming.
pub fn trim_slashes(s: &str) -> String {
    s.trim().trim_end_matches('/').to_string()
}

/// JavaScript `encodeURIComponent`.
pub fn encode_uri_component(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// Opaque id helper: `<prefix>-<uuid>`.
pub fn new_id(prefix: &str) -> String {
    format!("{prefix}-{}", uuid::Uuid::new_v4())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn json_helpers_behave_like_javascript() {
        let v = json!({ "a": { "b": "x", "n": 3, "e": "" }, "list": [1, 2] });
        assert_eq!(truthy(at(&v, "/a/b")), Some("x".into()));
        assert_eq!(truthy(at(&v, "/a/e")), None);
        assert_eq!(string(at(&v, "/a/n")), "3");
        assert_eq!(opt_string(at(&v, "/missing")), None);
        assert_eq!(items(at(&v, "/list")).len(), 2);
        assert!(!is_truthy(at(&v, "/a/e")));
        assert_eq!(iso_ms("2024-01-01T00:00:00Z"), Some(1_704_067_200_000));
        assert_eq!(trim_slashes(" https://x.io/// "), "https://x.io");
        assert_eq!(encode_uri_component("a b/c?d"), "a%20b%2Fc%3Fd");
    }

    #[test]
    fn safe_body_redacts_and_truncates() {
        let body = format!("bad token ghp_abcdefghijklmnopqrstuvwxyz0123456789AB {}", "x".repeat(500));
        let out = safe_body(&body);
        assert!(!out.contains("ghp_"), "{out}");
        assert!(out.chars().count() < 340);
    }

    #[tokio::test]
    async fn mock_transport_checks_user_targets() {
        let t = MockTransport::new().reply(200, json!({ "ok": true }));
        let err = t.send(HttpRequest::get("http://169.254.169.254/x", Target::User(ssrf::Options::STRICT))).await.unwrap_err();
        assert!(err.contains("blocked"), "{err}");
        let res = t.send(HttpRequest::get("https://example.com", Target::User(ssrf::Options::STRICT)).bearer("t")).await.unwrap();
        assert_eq!(res.json()["ok"], true);
        assert_eq!(t.requests()[0].header_value("authorization"), Some("Bearer t"));
    }
}
