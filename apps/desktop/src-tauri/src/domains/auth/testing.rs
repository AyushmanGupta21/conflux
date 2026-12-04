//! Test doubles: a tiny HTTP/1.1 stub server on 127.0.0.1 (one request per connection) and a
//! scripted [`Api`] for the cloud/collab clients. No test touches a real network.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use async_trait::async_trait;
use parking_lot::Mutex;
use serde_json::Value;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::task::AbortHandle;

use super::{Api, ApiErrorBody, ApiResponse};

#[derive(Debug, Clone)]
pub struct StubRequest {
    pub method: String,
    pub path: String,
    /// Lower-cased header names.
    pub headers: BTreeMap<String, String>,
    pub body: Value,
}

pub type StubHandler = Arc<dyn Fn(&StubRequest) -> (u16, Value) + Send + Sync>;

pub struct StubServer {
    pub url: String,
    pub requests: Arc<Mutex<Vec<StubRequest>>>,
    task: AbortHandle,
}

impl StubServer {
    pub async fn start(handler: StubHandler) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind stub server");
        let url = format!("http://{}", listener.local_addr().expect("addr"));
        let requests = Arc::new(Mutex::new(Vec::new()));
        let log = requests.clone();
        let task = tokio::spawn(async move {
            while let Ok((socket, _)) = listener.accept().await {
                let handler = handler.clone();
                let log = log.clone();
                tokio::spawn(async move { serve(socket, handler, log).await });
            }
        })
        .abort_handle();
        Self { url, requests, task }
    }

    pub fn requests(&self) -> Vec<StubRequest> {
        self.requests.lock().clone()
    }

    pub fn count(&self, method: &str, path: &str) -> usize {
        self.requests.lock().iter().filter(|r| r.method == method && r.path == path).count()
    }

    /// Stops accepting connections (the server becomes unreachable).
    pub async fn stop(&self) {
        self.task.abort();
        // Let the runtime drop the listener before the caller connects again.
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
}

impl Drop for StubServer {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn serve(mut socket: TcpStream, handler: StubHandler, log: Arc<Mutex<Vec<StubRequest>>>) {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    let head_end = loop {
        let Ok(n) = socket.read(&mut chunk).await else { return };
        if n == 0 {
            return;
        }
        buf.extend_from_slice(&chunk[..n]);
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos + 4;
        }
    };
    let head = String::from_utf8_lossy(&buf[..head_end]).to_string();
    let mut lines = head.split("\r\n");
    let mut first = lines.next().unwrap_or_default().split(' ');
    let method = first.next().unwrap_or_default().to_string();
    let path = first.next().unwrap_or_default().to_string();
    let headers: BTreeMap<String, String> = lines
        .filter_map(|l| l.split_once(':'))
        .map(|(k, v)| (k.trim().to_ascii_lowercase(), v.trim().to_string()))
        .collect();
    let length: usize = headers.get("content-length").and_then(|v| v.parse().ok()).unwrap_or(0);
    while buf.len() < head_end + length {
        let Ok(n) = socket.read(&mut chunk).await else { return };
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..n]);
    }
    let body = serde_json::from_slice(&buf[head_end..]).unwrap_or(Value::Null);
    let request = StubRequest { method, path, headers, body };
    let (status, json) = handler(&request);
    log.lock().push(request);
    let payload = json.to_string();
    let response = format!(
        "HTTP/1.1 {status} STUB\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{payload}",
        payload.len()
    );
    let _ = socket.write_all(response.as_bytes()).await;
    let _ = socket.shutdown().await;
}

// ------------------------------------------------------------------ signed-in service

/// A real [`super::AuthService`] signed in against `api_url` through the browser flow. The
/// stub must answer `GET /api/v1/auth/config` (redirect `conflux://auth/callback`) and
/// `POST /api/v1/auth/sessions`; `code` is the authorization code it receives.
pub async fn signed_in_service(api_url: &str, code: &str) -> Arc<super::AuthService> {
    use super::service::{AuthDeps, AuthService};
    let dir = std::env::temp_dir().join(format!("conflux-auth-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).expect("auth dir");
    std::fs::write(dir.join("account.json"), serde_json::json!({ "apiUrl": api_url }).to_string()).expect("account");
    let opened: Arc<Mutex<Vec<String>>> = Arc::default();
    let o = opened.clone();
    let auth = AuthService::new(AuthDeps {
        vault: Arc::new(crate::services::secrets::SecretStore::ephemeral()),
        open_external: Box::new(move |url| {
            o.lock().push(url.to_string());
            Ok(())
        }),
        storage_path: Some(dir.join("account.json")),
        client_version: "0.1.0".into(),
        device_name: "PC".into(),
        is_production: false,
        now: Box::new(crate::db::now_ms),
    });
    auth.sign_in(None).await.expect("sign-in starts");
    let url = url::Url::parse(opened.lock().last().expect("browser opened")).expect("authorize url");
    let state = url.query_pairs().find(|(k, _)| k == "state").map(|(_, v)| v.into_owned()).expect("state");
    let params: BTreeMap<String, String> = [("code".to_string(), code.to_string()), ("state".to_string(), state)].into_iter().collect();
    let st = auth.handle_callback(&params).await;
    assert_eq!(st.status, "signed_in", "{st:?}");
    auth
}

// ------------------------------------------------------------------ scripted API

#[derive(Debug, Clone)]
pub struct ApiCall {
    pub method: String,
    pub route: String,
    pub body: Option<Value>,
    pub headers: Vec<(String, String)>,
}

impl ApiCall {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str())
    }
}

/// `Ok((status, data))` = a response; `Err(msg)` = a dropped connection.
pub type Script = Arc<dyn Fn(&ApiCall) -> Result<(u16, Value), String> + Send + Sync>;

pub struct FakeApi {
    pub signed_in: AtomicBool,
    pub user_id: Option<String>,
    pub calls: Mutex<Vec<ApiCall>>,
    pub script: Mutex<Script>,
}

impl FakeApi {
    pub fn new(script: Script) -> Arc<Self> {
        Arc::new(Self { signed_in: AtomicBool::new(true), user_id: Some("usr_me".into()), calls: Mutex::new(vec![]), script: Mutex::new(script) })
    }
    pub fn set_signed_in(&self, value: bool) {
        self.signed_in.store(value, Ordering::SeqCst);
    }
    pub fn set_script(&self, script: Script) {
        *self.script.lock() = script;
    }
    pub fn calls(&self) -> Vec<ApiCall> {
        self.calls.lock().clone()
    }
}

/// A response with the given status; non-2xx carry an error body like the API's envelope.
pub fn response(status: u16, data: Value, meta: Value) -> ApiResponse {
    let ok = (200..300).contains(&status);
    ApiResponse {
        status,
        error: (!ok).then(|| ApiErrorBody {
            code: "ERR".into(),
            message: data.get("message").and_then(Value::as_str).map(str::to_string).unwrap_or_else(|| format!("Server error ({status})")),
            details: data.get("details").cloned().unwrap_or(Value::Null),
        }),
        data: if ok { data } else { Value::Null },
        meta,
        next_cursor: None,
    }
}

#[async_trait]
impl Api for FakeApi {
    fn is_signed_in(&self) -> bool {
        self.signed_in.load(Ordering::SeqCst)
    }
    fn current_user_id(&self) -> Option<String> {
        self.user_id.clone()
    }
    async fn request(&self, method: &str, route: &str, body: Option<Value>, headers: Vec<(String, String)>) -> Result<ApiResponse, String> {
        let call = ApiCall { method: method.into(), route: route.into(), body, headers };
        self.calls.lock().push(call.clone());
        let script = self.script.lock().clone();
        let (status, data) = script(&call)?;
        let meta = data.get("__meta").cloned().unwrap_or(Value::Null);
        Ok(response(status, data, meta))
    }
}
