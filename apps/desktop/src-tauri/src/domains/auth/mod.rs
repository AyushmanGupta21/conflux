//! `auth:*` channels and the `auth:stateChanged` event (port of `ipc/handlers/authHandlers.ts`
//! and `auth/authService.ts`).
//!
//! The renderer can start/cancel sign-in, sign out and manage device sessions; it only ever
//! receives profile and status. Sign-in uses the system browser and the `conflux://auth/callback`
//! deep link (handled in [`crate::domains::deeplink`], never forwarded to the renderer).
//! Signing in or out updates `Core.policy_session` (the desktop policy check's user).

pub mod service;
#[cfg(test)]
pub mod testing;

use std::sync::Arc;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Manager};
use tauri_plugin_opener::OpenerExt;

pub use self::service::{AuthError, AuthService, AuthState, DeviceSession};
use self::service::{AuthDeps, TokenVault};
use crate::error::{IpcError, IpcResult};
use crate::ipc::{Ctx, NoArgs, Registry};
use crate::state::{Core, PolicySession};

// ------------------------------------------------------------------ API client contract

/// One `/api/v1` response: status plus the `{ data, meta, next_cursor, error }` envelope.
#[derive(Debug, Clone, PartialEq)]
pub struct ApiResponse {
    pub status: u16,
    pub data: Value,
    pub meta: Value,
    pub next_cursor: Option<String>,
    pub error: Option<ApiErrorBody>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ApiErrorBody {
    pub code: String,
    pub message: String,
    /// `error.details` (e.g. a 409's `reason` and holder). Untrusted server data.
    pub details: Value,
}

impl ApiResponse {
    /// `res.error?.message ?? fallback`
    pub fn error_message(&self, fallback: &str) -> String {
        self.error.as_ref().map(|e| e.message.clone()).unwrap_or_else(|| fallback.to_string())
    }
}

/// What the cloud sync and collab clients need from the signed-in session. Tokens stay
/// inside the implementation.
#[async_trait]
pub trait Api: Send + Sync {
    fn is_signed_in(&self) -> bool;
    fn current_user_id(&self) -> Option<String>;
    /// `Err` = network failure or no usable session.
    async fn request(&self, method: &str, route: &str, body: Option<Value>, headers: Vec<(String, String)>) -> Result<ApiResponse, String>;
}

#[async_trait]
impl Api for AuthService {
    fn is_signed_in(&self) -> bool {
        AuthService::is_signed_in(self)
    }
    fn current_user_id(&self) -> Option<String> {
        AuthService::current_user_id(self)
    }
    async fn request(&self, method: &str, route: &str, body: Option<Value>, headers: Vec<(String, String)>) -> Result<ApiResponse, String> {
        self.api_request(method, route, body.as_ref(), &headers).await
    }
}

// ------------------------------------------------------------------ lifecycle

/// The refresh token lives in the app's DPAPI secret store.
struct CoreVault(Arc<Core>);

impl TokenVault for CoreVault {
    fn set(&self, key: &str, value: &str) -> anyhow::Result<()> {
        self.0.secrets.set(key, value)
    }
    fn get(&self, key: &str) -> Option<String> {
        self.0.secrets.get(key)
    }
    fn delete(&self, key: &str) {
        let _ = self.0.secrets.delete(key);
    }
    fn is_os_protected(&self) -> bool {
        self.0.secrets.is_os_protected()
    }
}

pub fn service(app: &AppHandle) -> Arc<AuthService> {
    app.state::<Arc<AuthService>>().inner().clone()
}

fn device_name() -> String {
    sysinfo::System::host_name().ok().filter(|h| !h.is_empty()).unwrap_or_else(|| "CONFLUX desktop".into())
}

pub fn init(app: &AppHandle) {
    let core = app.state::<Arc<Core>>().inner().clone();
    let opener = app.clone();
    let auth = AuthService::new(AuthDeps {
        vault: Arc::new(CoreVault(core.clone())),
        open_external: Box::new(move |url| {
            if crate::services::testhooks::capture_open_external(url) {
                return Ok(());
            }
            opener.opener().open_url(url, None::<&str>).map_err(|e| e.to_string())
        }),
        storage_path: Some(core.paths.data_dir.join("account.json")),
        client_version: core.version.clone(),
        device_name: device_name(),
        is_production: !cfg!(debug_assertions),
        now: Box::new(crate::db::now_ms),
    });

    let emitter = app.clone();
    auth.on_state_changed(Arc::new(move |state: &AuthState| {
        apply_policy_session(&core, state);
        let ctx = Ctx { app: emitter.clone(), core: core.clone() };
        ctx.emit("auth:stateChanged", StateResponse { state: state.clone() });
    }));
    app.manage(auth);
}

/// Resumes a previous session. Called after every domain attached its listeners.
pub fn start(app: &AppHandle) {
    let auth = service(app);
    crate::services::tasks::spawn(async move { auth.start().await });
}

pub fn shutdown(app: &AppHandle) {
    if let Some(auth) = app.try_state::<Arc<AuthService>>() {
        auth.dispose();
    }
}

/// The desktop policy check acts for the signed-in user; signed out it is the local user.
fn apply_policy_session(core: &Core, state: &AuthState) {
    let mut session = core.policy_session.write();
    let defaults = PolicySession::default();
    match (&state.status, &state.user) {
        (&"signed_in", Some(user)) => {
            session.user_id = user.id.clone();
            session.org_id = state.organizations.first().map(|o| o.id.clone()).unwrap_or(defaults.org_id);
        }
        _ => {
            session.user_id = defaults.user_id;
            session.org_id = defaults.org_id;
        }
    }
}

// ------------------------------------------------------------------ channels

#[derive(Clone, Serialize)]
struct StateResponse {
    state: AuthState,
}

#[derive(Clone, Serialize)]
struct SessionsResponse {
    sessions: Vec<DeviceSession>,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct SignInRequest {
    api_url: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RevokeRequest {
    session_id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SetDeviceLabelRequest {
    label: Option<String>,
}

#[derive(Serialize)]
struct DeviceLabelResponse {
    label: Option<String>,
}

/// `AuthError` → IPC error (`authHandlers.ts` `wrap`).
fn to_ipc(e: AuthError) -> IpcError {
    match e.status {
        401 => IpcError::unauthorized(e.message),
        400 => IpcError::invalid(e.message),
        _ => IpcError::internal(e.message),
    }
}

/// `^<prefix>[0-9A-Z]{26}$` (server ULID ids).
pub fn ulid_id(field: &str, value: &str, prefix: &str) -> IpcResult<()> {
    let ok = value.strip_prefix(prefix).is_some_and(|rest| rest.len() == 26 && rest.bytes().all(|b| b.is_ascii_digit() || b.is_ascii_uppercase()));
    if !ok {
        return Err(IpcError::invalid(format!("{field} is not a valid id.")));
    }
    Ok(())
}

pub fn register(r: &mut Registry) {
    r.add("auth:getState", |ctx: Ctx, _: NoArgs| async move { Ok(StateResponse { state: service(&ctx.app).state() }) });

    r.add("auth:signIn", |ctx: Ctx, req: SignInRequest| async move {
        if let Some(url) = &req.api_url {
            if url.encode_utf16().count() > 300 || url::Url::parse(url).is_err() {
                return Err(IpcError::invalid("apiUrl must be a valid URL of at most 300 characters."));
            }
        }
        let state = service(&ctx.app).sign_in(req.api_url.as_deref()).await.map_err(to_ipc)?;
        Ok(StateResponse { state })
    });

    r.add("auth:cancelSignIn", |ctx: Ctx, _: NoArgs| async move { Ok(StateResponse { state: service(&ctx.app).cancel_sign_in() }) });

    r.add("auth:signOut", |ctx: Ctx, _: NoArgs| async move { Ok(StateResponse { state: service(&ctx.app).sign_out().await }) });

    r.add("auth:listSessions", |ctx: Ctx, _: NoArgs| async move {
        let sessions = service(&ctx.app).list_sessions().await.map_err(to_ipc)?;
        Ok(SessionsResponse { sessions })
    });

    // G2: the person's own label for this device, shown with their presence (opt-in).
    r.add("account:getDeviceLabel", |ctx: Ctx, _: NoArgs| async move { Ok(DeviceLabelResponse { label: service(&ctx.app).device_label() }) });

    r.add("account:setDeviceLabel", |ctx: Ctx, req: SetDeviceLabelRequest| async move {
        let label = service(&ctx.app).set_device_label(req.label.as_deref()).map_err(IpcError::invalid)?;
        // Teammates see the change with the next presence frame of every open shared project.
        if let Some(cloud) = ctx.app.try_state::<Arc<crate::domains::cloud::CloudState>>() {
            cloud.realtime.republish_presence();
        }
        Ok(DeviceLabelResponse { label })
    });

    r.add("auth:revokeSession", |ctx: Ctx, req: RevokeRequest| async move {
        ulid_id("sessionId", &req.session_id, "ses_")?;
        let sessions = service(&ctx.app).revoke_session(&req.session_id).await.map_err(to_ipc)?;
        Ok(SessionsResponse { sessions })
    });
}

#[cfg(test)]
mod tests;
