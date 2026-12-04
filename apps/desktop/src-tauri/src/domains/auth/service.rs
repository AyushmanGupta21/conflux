//! Desktop sign-in (port of `auth/authService.ts`, TASK-AUTH-001..007, docs/security.md #10-#17).
//!
//!   system browser → IdP → conflux://auth/callback → validate state → API exchanges code
//!   (PKCE verifier + nonce) → CONFLUX session.
//!
//! - Passwords are never collected in CONFLUX; the user signs in in their own browser.
//! - The refresh token lives only in Rust and, when the OS can encrypt it, in the secret
//!   store (DPAPI). The access token is held in memory only and refreshed shortly before it
//!   expires. Neither is ever part of [`AuthState`], an event, a log line or a URL.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Weak};
use std::time::Duration;

use base64::Engine;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::task::AbortHandle;

use super::{ApiErrorBody, ApiResponse};
use crate::services::secrets::SecretStore;
use crate::services::{http, tasks};

/// The server the app talks to until the person enters another one at sign-in. Release builds
/// set `CONFLUX_DEFAULT_API_URL` at compile time (the release workflow requires an https URL
/// for stable and beta; `default_api_url_is_loopback_or_https` checks it); local and test
/// builds use the local API.
pub const DEFAULT_API_URL: &str = match option_env!("CONFLUX_DEFAULT_API_URL") {
    // Set but empty (a nightly without CONFLUX_API_URL) is the same as unset.
    Some(url) if !url.is_empty() => url,
    _ => "http://127.0.0.1:4000",
};
pub const REDIRECT_URI: &str = "conflux://auth/callback";
pub const REFRESH_SECRET_KEY: &str = "auth.refreshToken";
const PENDING_TTL_MS: i64 = 10 * 60 * 1000;
const REFRESH_EARLY_MS: i64 = 60 * 1000;
const RETRY_BASE_MS: i64 = 5_000;
const RETRY_MAX_MS: i64 = 5 * 60 * 1000;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const NETWORK_MESSAGE: &str = "Could not reach the CONFLUX server.";

const B64URL: base64::engine::GeneralPurpose = base64::engine::general_purpose::URL_SAFE_NO_PAD;

// ------------------------------------------------------------------ public shapes

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct AuthUser {
    pub id: String,
    #[serde(default)]
    pub email: String,
    #[serde(default)]
    pub display_name: String,
    #[serde(default)]
    pub avatar_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct AuthOrganization {
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub slug: String,
    pub role: String,
}

/// Mirrors `authStateSchema`. Profile and status only: never a token.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AuthState {
    pub status: &'static str,
    pub user: Option<AuthUser>,
    pub organizations: Vec<AuthOrganization>,
    pub session_id: Option<String>,
    pub api_url: String,
    pub device_name: String,
    pub offline: bool,
    pub credential_storage: &'static str,
    pub error: Option<String>,
}

/// Mirrors `authDeviceSessionSchema`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DeviceSession {
    pub id: String,
    pub device_name: Option<String>,
    pub client_version: Option<String>,
    pub created_at: String,
    pub last_seen_at: String,
    pub current: bool,
}

/// A failed API call. `status == 0` means the server could not be reached.
#[derive(Debug, Clone, PartialEq)]
pub struct AuthError {
    pub message: String,
    pub code: String,
    pub status: u16,
}

impl AuthError {
    fn new(message: impl Into<String>, code: &str, status: u16) -> Self {
        Self { message: message.into(), code: code.into(), status }
    }
    fn network() -> Self {
        Self::new(NETWORK_MESSAGE, "NETWORK", 0)
    }
    pub fn is_network(&self) -> bool {
        self.status == 0
    }
}

/// Where the refresh token is kept (the DPAPI secret store in the app).
pub trait TokenVault: Send + Sync {
    fn set(&self, key: &str, value: &str) -> anyhow::Result<()>;
    fn get(&self, key: &str) -> Option<String>;
    fn delete(&self, key: &str);
    fn is_os_protected(&self) -> bool;
}

impl TokenVault for SecretStore {
    fn set(&self, key: &str, value: &str) -> anyhow::Result<()> {
        SecretStore::set(self, key, value)
    }
    fn get(&self, key: &str) -> Option<String> {
        SecretStore::get(self, key)
    }
    fn delete(&self, key: &str) {
        let _ = SecretStore::delete(self, key);
    }
    fn is_os_protected(&self) -> bool {
        SecretStore::is_os_protected(self)
    }
}

pub struct AuthDeps {
    pub vault: Arc<dyn TokenVault>,
    /// Opens a URL in the system browser.
    pub open_external: Box<dyn Fn(&str) -> Result<(), String> + Send + Sync>,
    /// Non-secret account cache (`account.json`): api url, device id, cached profile, session id.
    pub storage_path: Option<PathBuf>,
    pub client_version: String,
    pub device_name: String,
    /// Release builds only accept https servers (plain http is for the local stack).
    pub is_production: bool,
    pub now: Box<dyn Fn() -> i64 + Send + Sync>,
}

// ------------------------------------------------------------------ internal state

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct PersistedAccount {
    api_url: String,
    device_id: String,
    session_id: Option<String>,
    user: Option<AuthUser>,
    organizations: Vec<AuthOrganization>,
    /// G2: each person's own label for this device (user id → label), shown to members of the
    /// shared projects they open. Opt-in: none unless the person typed one.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    device_labels: BTreeMap<String, String>,
}

impl Default for PersistedAccount {
    fn default() -> Self {
        Self { api_url: DEFAULT_API_URL.into(), device_id: String::new(), session_id: None, user: None, organizations: vec![], device_labels: BTreeMap::new() }
    }
}

/// Longest device label (G2).
pub const MAX_DEVICE_LABEL: usize = 32;

/// A device label as typed by the person, made plain text: control and invisible formatting
/// characters (bidi overrides, zero-width) removed, trimmed; empty = no label (`Ok(None)`).
/// Longer than [`MAX_DEVICE_LABEL`] characters is refused, never cut.
pub fn clean_device_label(raw: &str) -> Result<Option<String>, String> {
    let invisible = |c: char| c.is_control() || matches!(c, '\u{200B}'..='\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2060}'..='\u{2069}' | '\u{FEFF}');
    let label: String = raw.chars().filter(|c| !invisible(*c)).collect();
    let label = label.trim();
    if label.is_empty() {
        return Ok(None);
    }
    if label.chars().count() > MAX_DEVICE_LABEL {
        return Err(format!("A device label is at most {MAX_DEVICE_LABEL} characters."));
    }
    Ok(Some(label.to_string()))
}

struct Pending {
    state: String,
    nonce: String,
    verifier: String,
    created_at: i64,
}

#[derive(Deserialize)]
struct SessionPayload {
    access_token: String,
    expires_in: i64,
    refresh_token: String,
    session_id: String,
    user: AuthUser,
    #[serde(default)]
    organizations: Vec<AuthOrganization>,
}

struct Inner {
    account: PersistedAccount,
    status: &'static str,
    error: Option<String>,
    offline: bool,
    pending: Option<Pending>,
    access: Option<(String, i64)>,
    /// Refresh token for this run when the OS cannot protect it (never persisted).
    memory_refresh: Option<String>,
    retry_attempt: u32,
    timer: Option<(u64, AbortHandle)>,
    timer_seq: u64,
}

pub type StateListener = Arc<dyn Fn(&AuthState) + Send + Sync>;

pub struct AuthService {
    me: Weak<AuthService>,
    deps: AuthDeps,
    inner: Mutex<Inner>,
    listeners: Mutex<Vec<StateListener>>,
    refresh_lock: tokio::sync::Mutex<()>,
    refresh_gen: AtomicU64,
    refresh_ok: AtomicBool,
}

impl AuthService {
    /// Loads the account cache (creating the device id on first run). Call [`Self::start`]
    /// once listeners are attached to resume a previous session.
    pub fn new(deps: AuthDeps) -> Arc<Self> {
        let mut account = load_account(deps.storage_path.as_ref());
        let fresh_device = account.device_id.is_empty();
        if fresh_device {
            account.device_id = format!("dev-{}", uuid::Uuid::new_v4());
        }
        let service = Arc::new_cyclic(|me| AuthService {
            me: me.clone(),
            deps,
            inner: Mutex::new(Inner {
                account,
                status: "signed_out",
                error: None,
                offline: false,
                pending: None,
                access: None,
                memory_refresh: None,
                retry_attempt: 0,
                timer: None,
                timer_seq: 0,
            }),
            listeners: Mutex::new(Vec::new()),
            refresh_lock: tokio::sync::Mutex::new(()),
            refresh_gen: AtomicU64::new(0),
            refresh_ok: AtomicBool::new(false),
        });
        if fresh_device {
            service.persist();
        }
        service
    }

    /// Restores a previous session: the cached profile shows immediately, then the refresh
    /// token is rotated to confirm it with the server.
    pub async fn start(&self) {
        let has_session = self.inner.lock().account.session_id.is_some();
        if has_session && self.read_refresh_token().is_some() {
            self.inner.lock().status = "signed_in";
            self.emit();
            self.refresh().await;
        } else if has_session {
            // A previous run could only keep the token in memory; the session cannot be resumed.
            self.clear_session();
            self.inner.lock().status = "signed_out";
        }
        self.emit();
    }

    pub fn on_state_changed(&self, listener: StateListener) {
        self.listeners.lock().push(listener);
    }

    pub fn state(&self) -> AuthState {
        let inner = self.inner.lock();
        self.state_of(&inner)
    }

    fn state_of(&self, inner: &Inner) -> AuthState {
        AuthState {
            status: inner.status,
            user: inner.account.user.clone(),
            organizations: inner.account.organizations.clone(),
            session_id: if inner.status == "signed_in" { inner.account.session_id.clone() } else { None },
            api_url: inner.account.api_url.clone(),
            device_name: self.deps.device_name.clone(),
            offline: inner.offline,
            credential_storage: if self.deps.vault.is_os_protected() { "os" } else { "memory" },
            error: inner.error.clone(),
        }
    }

    pub fn api_url(&self) -> String {
        self.inner.lock().account.api_url.clone()
    }

    pub fn is_signed_in(&self) -> bool {
        self.inner.lock().status == "signed_in"
    }

    /// The signed-in person's label for this device (G2), if they set one.
    pub fn device_label(&self) -> Option<String> {
        let inner = self.inner.lock();
        if inner.status != "signed_in" {
            return None;
        }
        let user = inner.account.user.as_ref()?;
        inner.account.device_labels.get(&user.id).cloned()
    }

    /// Sets (or, with `None` / an empty label, removes) the signed-in person's label for this
    /// device. Returns the label as stored.
    pub fn set_device_label(&self, raw: Option<&str>) -> Result<Option<String>, String> {
        let label = match raw {
            Some(raw) => clean_device_label(raw)?,
            None => None,
        };
        {
            let mut inner = self.inner.lock();
            if inner.status != "signed_in" {
                return Err("Sign in to set a label for this device.".into());
            }
            let Some(user) = inner.account.user.as_ref().map(|u| u.id.clone()) else {
                return Err("Sign in to set a label for this device.".into());
            };
            match &label {
                Some(l) => inner.account.device_labels.insert(user, l.clone()),
                None => inner.account.device_labels.remove(&user),
            };
        }
        self.persist();
        Ok(label)
    }

    pub fn current_user_id(&self) -> Option<String> {
        let inner = self.inner.lock();
        if inner.status != "signed_in" {
            return None;
        }
        inner.account.user.as_ref().map(|u| u.id.clone())
    }

    /// TASK-AUTH-001: opens the IdP in the system browser with PKCE S256, state and nonce.
    pub async fn sign_in(&self, api_url: Option<&str>) -> Result<AuthState, AuthError> {
        if let Some(url) = api_url {
            self.assert_safe_url(url, "server")?;
            self.inner.lock().account.api_url = url.trim_end_matches('/').to_string();
            self.persist();
        }
        self.inner.lock().error = None;
        let config = match self.api("GET", "/auth/config", None, None).await {
            Ok(config) => config,
            Err(e) => return Ok(self.fail(&e.message)),
        };
        let field = |name: &str| config.get(name).and_then(Value::as_str).unwrap_or_default().to_string();
        let endpoint = field("authorization_endpoint");
        if let Err(e) = self.assert_safe_url(&endpoint, "identity provider") {
            return Ok(self.fail(&e.message));
        }
        if field("redirect_uri") != REDIRECT_URI {
            return Ok(self.fail("The server returned an unexpected redirect address."));
        }

        let verifier = B64URL.encode(rand::random::<[u8; 32]>());
        let pending = Pending {
            state: B64URL.encode(rand::random::<[u8; 24]>()),
            nonce: B64URL.encode(rand::random::<[u8; 24]>()),
            verifier: verifier.clone(),
            created_at: self.now(),
        };
        let mut url = url::Url::parse(&endpoint).map_err(|_| AuthError::new("The identity provider address is invalid.", "VALIDATION_ERROR", 400))?;
        url.query_pairs_mut().clear().extend_pairs([
            ("response_type", "code".to_string()),
            ("client_id", field("client_id")),
            ("redirect_uri", field("redirect_uri")),
            ("scope", field("scopes")),
            ("state", pending.state.clone()),
            ("nonce", pending.nonce.clone()),
            ("code_challenge", pkce_challenge(&verifier)),
            ("code_challenge_method", "S256".to_string()),
        ]);
        {
            let mut inner = self.inner.lock();
            inner.pending = Some(pending);
            inner.status = "signing_in";
        }
        self.emit();
        if (self.deps.open_external)(url.as_str()).is_err() {
            self.inner.lock().pending = None;
            return Ok(self.fail("Could not open your browser to sign in."));
        }
        Ok(self.state())
    }

    pub fn cancel_sign_in(&self) -> AuthState {
        {
            let mut inner = self.inner.lock();
            inner.pending = None;
            if inner.status == "signing_in" {
                inner.status = if inner.account.session_id.is_some() { "expired" } else { "signed_out" };
            }
        }
        self.emit();
        self.state()
    }

    /// TASK-AUTH-002: the deep-link callback. Unsolicited or replayed callbacks are ignored.
    pub async fn handle_callback(&self, params: &BTreeMap<String, String>) -> AuthState {
        let pending = {
            let mut inner = self.inner.lock();
            let matches = match (&inner.pending, params.get("state")) {
                (Some(p), Some(state)) if !state.is_empty() => constant_time_eq(state.as_bytes(), p.state.as_bytes()),
                _ => false,
            };
            if !matches {
                // Not ours (no sign-in in progress, or forged/replayed state): no side effects.
                return self.state_of(&inner);
            }
            inner.pending.take().expect("checked above") // single use
        };
        if self.now() - pending.created_at > PENDING_TTL_MS {
            return self.fail("The sign-in took too long. Try again.");
        }
        if let Some(error) = params.get("error") {
            return self.fail(if error == "access_denied" {
                "Sign-in was cancelled."
            } else {
                "The identity provider refused the sign-in."
            });
        }
        let device_id = self.inner.lock().account.device_id.clone();
        let mut body = json!({
            "code": params.get("code"),
            "code_verifier": pending.verifier,
            "nonce": pending.nonce,
            "device_id": device_id,
            "device_name": self.deps.device_name,
            "client_version": self.deps.client_version,
        });
        if let Some(iss) = params.get("iss") {
            body["iss"] = Value::String(iss.clone());
        }
        let result = match self.api("POST", "/auth/sessions", Some(&body), None).await {
            Ok(data) => self.establish(data).map_err(|_| AuthError::new("Sign-in could not be completed.", "INTERNAL", 500)),
            Err(e) => Err(e),
        };
        match result {
            Ok(()) => self.state(),
            Err(e) if e.is_network() => self.fail("Sign-in could not be completed."),
            Err(e) => self.fail(&e.message),
        }
    }

    /// TASK-AUTH-004: rotates the refresh token; on rejection the session expires
    /// (TASK-AUTH-006). Concurrent callers share one rotation.
    pub async fn refresh(&self) -> bool {
        let generation = self.refresh_gen.load(Ordering::SeqCst);
        let _guard = self.refresh_lock.lock().await;
        if self.refresh_gen.load(Ordering::SeqCst) != generation {
            return self.refresh_ok.load(Ordering::SeqCst);
        }
        let ok = self.do_refresh().await;
        self.refresh_ok.store(ok, Ordering::SeqCst);
        self.refresh_gen.fetch_add(1, Ordering::SeqCst);
        ok
    }

    /// TASK-AUTH-005: revoke remotely (best effort), delete local session material, keep files.
    pub async fn sign_out(&self) -> AuthState {
        let token = self.inner.lock().access.as_ref().map(|(t, _)| t.clone());
        if let Some(token) = token {
            let _ = self.api("DELETE", "/auth/sessions/current", None, Some(&token)).await;
        }
        self.clear_session();
        {
            let mut inner = self.inner.lock();
            inner.status = "signed_out";
            inner.error = None;
        }
        self.emit();
        self.state()
    }

    /// TASK-AUTH-007
    pub async fn list_sessions(&self) -> Result<Vec<DeviceSession>, AuthError> {
        let data = self.authorized("GET", "/auth/sessions").await?;
        let rows = data.as_array().cloned().unwrap_or_default();
        let text = |row: &Value, key: &str| row.get(key).and_then(Value::as_str).map(str::to_string);
        Ok(rows
            .iter()
            .map(|r| DeviceSession {
                id: text(r, "id").unwrap_or_default(),
                device_name: text(r, "device_name"),
                client_version: text(r, "client_version"),
                created_at: text(r, "created_at").unwrap_or_default(),
                last_seen_at: text(r, "last_seen_at").unwrap_or_default(),
                current: r.get("current").and_then(Value::as_bool).unwrap_or(false),
            })
            .collect())
    }

    pub async fn revoke_session(&self, session_id: &str) -> Result<Vec<DeviceSession>, AuthError> {
        let current = self.inner.lock().account.session_id.clone();
        if current.as_deref() == Some(session_id) {
            self.sign_out().await;
            return Ok(vec![]);
        }
        self.authorized("DELETE", &format!("/auth/sessions/{}", encode_component(session_id))).await?;
        self.list_sessions().await
    }

    /// A valid bearer token for API clients (projects, tasks, realtime), refreshing when needed.
    pub async fn access_token(&self) -> Result<String, AuthError> {
        if !self.is_signed_in() {
            return Err(AuthError::new("Sign in to continue.", "AUTH_REQUIRED", 401));
        }
        let now = self.now();
        let valid = self.inner.lock().access.as_ref().filter(|(_, exp)| exp - REFRESH_EARLY_MS > now).map(|(t, _)| t.clone());
        if let Some(token) = valid {
            return Ok(token);
        }
        if !self.refresh().await {
            return Err(AuthError::new("Sign in to continue.", "AUTH_EXPIRED", 401));
        }
        self.inner
            .lock()
            .access
            .as_ref()
            .map(|(t, _)| t.clone())
            .ok_or_else(|| AuthError::new("Sign in to continue.", "AUTH_EXPIRED", 401))
    }

    /// Authenticated API call for other clients (cloud sync, collab). Returns the HTTP status
    /// and envelope instead of failing on 4xx so callers can tell rejected, conflicting and
    /// retryable outcomes apart. Network failures (and a session that cannot be refreshed)
    /// are `Err`.
    pub async fn api_request(&self, method: &str, route: &str, body: Option<&Value>, headers: &[(String, String)]) -> Result<ApiResponse, String> {
        let token = self.access_token().await.map_err(|e| e.message)?;
        let url = format!("{}/api/v1{}", self.api_url(), route);
        let (mut status, mut json) = send(method, &url, body, headers, Some(&token)).await.map_err(|e| e.message)?;
        if status == 401 && self.refresh().await {
            let token = self.inner.lock().access.as_ref().map(|(t, _)| t.clone());
            if let Some(token) = token {
                (status, json) = send(method, &url, body, headers, Some(&token)).await.map_err(|e| e.message)?;
            }
        }
        let ok = (200..300).contains(&status);
        let text = |ptr: &str| json.pointer(ptr).and_then(Value::as_str).map(str::to_string);
        Ok(ApiResponse {
            status,
            data: json.get("data").cloned().unwrap_or(Value::Null),
            meta: json.get("meta").cloned().unwrap_or(Value::Null),
            next_cursor: text("/next_cursor"),
            error: if ok {
                None
            } else {
                Some(ApiErrorBody {
                    code: text("/error/code").unwrap_or_else(|| "SERVER_UNAVAILABLE".into()),
                    message: text("/error/message").unwrap_or_else(|| format!("Server error ({status})")),
                    details: json.pointer("/error/details").cloned().unwrap_or(Value::Null),
                })
            },
        })
    }

    /// Stops the refresh timer (app exit).
    pub fn dispose(&self) {
        self.clear_timer();
    }

    // ------------------------------------------------------------------ internals

    async fn do_refresh(&self) -> bool {
        let Some(refresh_token) = self.read_refresh_token() else {
            self.expire();
            return false;
        };
        let device_id = self.inner.lock().account.device_id.clone();
        let body = json!({ "refresh_token": refresh_token, "device_id": device_id });
        let result = match self.api("POST", "/auth/sessions/refresh", Some(&body), None).await {
            Ok(data) => self.establish(data).map_err(|_| AuthError::new("refresh failed", "INTERNAL", 500)),
            Err(e) => Err(e),
        };
        match result {
            Ok(()) => true,
            Err(e) if e.status == 401 => {
                self.expire();
                false
            }
            Err(_) => {
                // Network/server trouble: stay signed in on the cached profile and retry.
                self.inner.lock().offline = true;
                self.schedule_retry();
                self.emit();
                false
            }
        }
    }

    fn establish(&self, data: Value) -> anyhow::Result<()> {
        let session: SessionPayload = serde_json::from_value(data)?;
        let memory_refresh = if self.deps.vault.is_os_protected() {
            self.deps.vault.set(REFRESH_SECRET_KEY, &session.refresh_token)?;
            None
        } else {
            // Without OS encryption the token would only be protected by a built-in key.
            self.deps.vault.delete(REFRESH_SECRET_KEY);
            Some(session.refresh_token)
        };
        let expires_in_ms = session.expires_in.saturating_mul(1000);
        {
            let mut inner = self.inner.lock();
            inner.memory_refresh = memory_refresh;
            inner.access = Some((session.access_token, self.now() + expires_in_ms));
            inner.account.session_id = Some(session.session_id);
            inner.account.user = Some(session.user);
            inner.account.organizations = session.organizations;
            inner.status = "signed_in";
            inner.offline = false;
            inner.error = None;
            inner.retry_attempt = 0;
        }
        self.persist();
        self.schedule((expires_in_ms - REFRESH_EARLY_MS).max(5_000));
        self.emit();
        Ok(())
    }

    fn expire(&self) {
        self.clear_secrets();
        self.clear_timer();
        {
            let mut inner = self.inner.lock();
            let had_session = inner.account.session_id.is_some();
            inner.access = None;
            inner.account.session_id = None;
            inner.offline = false;
            // Keep the cached profile so the banner can say whose session expired.
            inner.status = if had_session { "expired" } else { "signed_out" };
        }
        self.persist();
        self.emit();
    }

    fn clear_session(&self) {
        self.clear_secrets();
        self.clear_timer();
        {
            let mut inner = self.inner.lock();
            inner.access = None;
            inner.pending = None;
            inner.account.session_id = None;
            inner.account.user = None;
            inner.account.organizations.clear();
            inner.offline = false;
        }
        self.persist();
    }

    fn clear_secrets(&self) {
        self.inner.lock().memory_refresh = None;
        self.deps.vault.delete(REFRESH_SECRET_KEY);
    }

    fn read_refresh_token(&self) -> Option<String> {
        if let Some(token) = self.inner.lock().memory_refresh.clone() {
            return Some(token);
        }
        if !self.deps.vault.is_os_protected() {
            return None;
        }
        self.deps.vault.get(REFRESH_SECRET_KEY)
    }

    async fn authorized(&self, method: &str, route: &str) -> Result<Value, AuthError> {
        let token = self.access_token().await?;
        match self.api(method, route, None, Some(&token)).await {
            Err(e) if e.status == 401 && self.refresh().await => {
                let token = self.inner.lock().access.as_ref().map(|(t, _)| t.clone());
                match token {
                    Some(token) => self.api(method, route, None, Some(&token)).await,
                    None => Err(e),
                }
            }
            other => other,
        }
    }

    async fn api(&self, method: &str, route: &str, body: Option<&Value>, token: Option<&str>) -> Result<Value, AuthError> {
        let url = format!("{}/api/v1{}", self.api_url(), route);
        let (status, json) = send(method, &url, body, &[], token).await?;
        if !(200..300).contains(&status) {
            let text = |ptr: &str| json.pointer(ptr).and_then(Value::as_str).map(str::to_string);
            return Err(AuthError {
                message: text("/error/message").unwrap_or_else(|| format!("Server error ({status})")),
                code: text("/error/code").unwrap_or_else(|| "SERVER_UNAVAILABLE".into()),
                status,
            });
        }
        Ok(json.get("data").cloned().unwrap_or(Value::Null))
    }

    fn schedule(&self, delay_ms: i64) {
        self.clear_timer();
        let mut inner = self.inner.lock();
        inner.timer_seq += 1;
        let id = inner.timer_seq;
        let me = self.me.clone();
        let handle = tasks::spawn(async move {
            tokio::time::sleep(Duration::from_millis(delay_ms.max(0) as u64)).await;
            let Some(this) = me.upgrade() else { return };
            {
                // Forget our own handle so the refresh can schedule the next timer freely.
                let mut inner = this.inner.lock();
                if inner.timer.as_ref().is_some_and(|(t, _)| *t == id) {
                    inner.timer = None;
                }
            }
            this.refresh().await;
        });
        inner.timer = Some((id, handle));
    }

    fn schedule_retry(&self) {
        let attempt = {
            let mut inner = self.inner.lock();
            let attempt = inner.retry_attempt;
            inner.retry_attempt += 1;
            attempt
        };
        self.schedule(RETRY_MAX_MS.min(RETRY_BASE_MS.saturating_mul(1i64 << attempt.min(20))));
    }

    fn clear_timer(&self) {
        if let Some((_, handle)) = self.inner.lock().timer.take() {
            handle.abort();
        }
    }

    fn fail(&self, message: &str) -> AuthState {
        {
            let mut inner = self.inner.lock();
            inner.error = Some(message.to_string());
            inner.status = if inner.account.session_id.is_some() { "expired" } else { "error" };
            inner.pending = None;
        }
        self.emit();
        self.state()
    }

    /// https everywhere; plain http only for loopback (local stack) outside production.
    fn assert_safe_url(&self, raw: &str, what: &str) -> Result<(), AuthError> {
        let url = url::Url::parse(raw).map_err(|_| AuthError::new(format!("The {what} address is invalid."), "VALIDATION_ERROR", 400))?;
        let loopback = matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"));
        let ok = url.scheme() == "https" || (url.scheme() == "http" && loopback && !self.deps.is_production);
        if !ok || !url.username().is_empty() || url.password().is_some() {
            return Err(AuthError::new(format!("The {what} address must use https."), "VALIDATION_ERROR", 400));
        }
        Ok(())
    }

    fn persist(&self) {
        let Some(path) = &self.deps.storage_path else { return };
        let account = self.inner.lock().account.clone();
        // Non-fatal: the account cache is a convenience; secrets are stored separately.
        let write = || -> std::io::Result<()> {
            if let Some(dir) = path.parent() {
                std::fs::create_dir_all(dir)?;
            }
            let tmp = path.with_extension("json.tmp");
            std::fs::write(&tmp, serde_json::to_vec_pretty(&account).unwrap_or_default())?;
            std::fs::rename(&tmp, path)
        };
        if let Err(e) = write() {
            log::warn!("could not save the account cache: {e}");
        }
    }

    fn emit(&self) {
        let state = self.state();
        let listeners = self.listeners.lock().clone();
        for listener in listeners {
            listener(&state);
        }
    }

    fn now(&self) -> i64 {
        (self.deps.now)()
    }
}

// ------------------------------------------------------------------ helpers

async fn send(method: &str, url: &str, body: Option<&Value>, headers: &[(String, String)], token: Option<&str>) -> Result<(u16, Value), AuthError> {
    let method = reqwest::Method::from_bytes(method.as_bytes()).unwrap_or(reqwest::Method::GET);
    let mut request = http::client_for(url).request(method, url).timeout(REQUEST_TIMEOUT).header("accept", "application/json");
    if let Some(body) = body {
        request = request.json(body);
    }
    for (name, value) in headers {
        request = request.header(name.as_str(), value.as_str());
    }
    if let Some(token) = token {
        request = request.bearer_auth(token);
    }
    // The reqwest error is not surfaced: it carries no secret, but nothing useful either.
    let response = request.send().await.map_err(|_| AuthError::network())?;
    let status = response.status().as_u16();
    let json = response.json::<Value>().await.unwrap_or(Value::Null);
    Ok((status, json))
}

pub fn pkce_challenge(verifier: &str) -> String {
    B64URL.encode(Sha256::digest(verifier.as_bytes()))
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// `encodeURIComponent`.
pub fn encode_component(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// A free Cloudflare quick-tunnel address (`*.trycloudflare.com`). Such an address is gone for
/// good once its tunnel stops, so an account saved with one cannot reach its server again.
fn is_retired_quick_tunnel(api_url: &str) -> bool {
    url::Url::parse(api_url).ok().and_then(|u| u.host_str().map(|h| h.ends_with(".trycloudflare.com"))).unwrap_or(false)
}

fn load_account(path: Option<&PathBuf>) -> PersistedAccount {
    let Some(raw) = path.and_then(|p| std::fs::read_to_string(p).ok()).and_then(|s| serde_json::from_str::<Value>(&s).ok()) else {
        return PersistedAccount::default();
    };
    let device_re = regex::Regex::new(r"^dev-[0-9a-f-]{36}$").expect("valid regex");
    let text = |key: &str| raw.get(key).and_then(Value::as_str).map(str::to_string);
    // An account saved with a dead quick-tunnel address moves to this build's server, signed out
    // (its session belonged to the old address). Any other address the person chose is kept.
    if text("apiUrl").is_some_and(|u| is_retired_quick_tunnel(&u) && u != DEFAULT_API_URL) {
        return PersistedAccount {
            device_id: text("deviceId").filter(|d| device_re.is_match(d)).unwrap_or_default(),
            device_labels: device_labels_of(&raw),
            ..PersistedAccount::default()
        };
    }
    PersistedAccount {
        api_url: text("apiUrl").unwrap_or_else(|| DEFAULT_API_URL.into()),
        device_id: text("deviceId").filter(|d| device_re.is_match(d)).unwrap_or_default(),
        session_id: text("sessionId"),
        user: raw.get("user").and_then(|u| serde_json::from_value(u.clone()).ok()),
        organizations: raw.get("organizations").and_then(|o| serde_json::from_value(o.clone()).ok()).unwrap_or_default(),
        device_labels: device_labels_of(&raw),
    }
}

fn device_labels_of(raw: &Value) -> BTreeMap<String, String> {
    raw.get("deviceLabels")
        .and_then(Value::as_object)
        .map(|m| m.iter().filter_map(|(user, l)| Some((user.clone(), clean_device_label(l.as_str()?).ok()??))).collect())
        .unwrap_or_default()
}
