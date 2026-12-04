//! Port of `auth/authService.test.ts` against a local stub server.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicI64, AtomicUsize, Ordering};
use std::sync::Arc;

use parking_lot::Mutex;
use serde_json::{json, Value};

use super::service::{pkce_challenge, AuthDeps, AuthService, REFRESH_SECRET_KEY};
use super::testing::{StubHandler, StubRequest, StubServer};
use crate::services::secrets::SecretStore;

const SES: &str = "ses_01ARZ3NDEKTSV4RRFFQ69G5FAV";

fn access(n: usize) -> String {
    format!("access-token-value-AAAAAAAAAAAA-{n}")
}
fn refresh(n: usize) -> String {
    format!("refresh-token-value-RRRRRRRRRRRR-{n}")
}

fn session(n: usize) -> Value {
    json!({ "data": {
        "access_token": access(n), "token_type": "Bearer", "expires_in": 900, "refresh_token": refresh(n), "session_id": SES,
        "user": { "id": "usr_1", "email": "ada@example.com", "display_name": "Ada", "avatar_url": null },
        "organizations": [{ "id": "org_1", "name": "Acme", "slug": "acme", "role": "owner" }]
    }})
}

/// The API's auth routes. `refresh_status` decides how `/auth/sessions/refresh` answers.
fn api(redirect: &'static str, refresh_status: Arc<AtomicUsize>) -> StubHandler {
    let rotations = Arc::new(AtomicUsize::new(1));
    Arc::new(move |req: &StubRequest| match (req.method.as_str(), req.path.as_str()) {
        ("GET", "/api/v1/auth/config") => (
            200,
            json!({ "data": { "authorization_endpoint": "https://idp.example/auth?prompt=login", "client_id": "conflux-desktop",
                "redirect_uri": redirect, "scopes": "openid profile email" } }),
        ),
        ("POST", "/api/v1/auth/sessions") => (201, session(1)),
        ("POST", "/api/v1/auth/sessions/refresh") => match refresh_status.load(Ordering::SeqCst) as u16 {
            200 => (200, session(rotations.fetch_add(1, Ordering::SeqCst) + 1)),
            status => (status, json!({ "error": { "code": "AUTH_EXPIRED", "message": "Session expired." } })),
        },
        ("DELETE", "/api/v1/auth/sessions/current") => (200, json!({ "data": { "revoked": true } })),
        ("GET", "/api/v1/auth/sessions") => (
            200,
            json!({ "data": [{ "id": SES, "device_name": "PC", "client_version": "0.1.0", "created_at": "2026-11-01T00:00:00.000Z",
                "last_seen_at": "2026-11-02T00:00:00.000Z", "current": true }] }),
        ),
        ("GET", "/api/v1/projects") => {
            if req.headers.get("authorization").map(String::as_str) == Some(&format!("Bearer {}", access(1))) {
                (401, json!({ "error": { "code": "AUTH_EXPIRED", "message": "expired" } }))
            } else {
                (200, json!({ "data": [] }))
            }
        }
        _ => (404, json!({ "error": { "code": "NOT_FOUND", "message": "nope" } })),
    })
}

struct Fx {
    auth: Arc<AuthService>,
    server: StubServer,
    opened: Arc<Mutex<Vec<String>>>,
    states: Arc<Mutex<Vec<String>>>,
    vault: Arc<SecretStore>,
    clock: Arc<AtomicI64>,
    refresh_status: Arc<AtomicUsize>,
    dir: PathBuf,
}

impl Fx {
    async fn new(redirect: &'static str) -> Self {
        let refresh_status = Arc::new(AtomicUsize::new(200));
        let server = StubServer::start(api(redirect, refresh_status.clone())).await;
        let dir = std::env::temp_dir().join(format!("conflux-auth-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("account.json"), json!({ "apiUrl": server.url }).to_string()).unwrap();
        Self::build(server, dir, Arc::new(SecretStore::ephemeral()), refresh_status)
    }

    fn build(server: StubServer, dir: PathBuf, vault: Arc<SecretStore>, refresh_status: Arc<AtomicUsize>) -> Self {
        let opened = Arc::new(Mutex::new(Vec::new()));
        let clock = Arc::new(AtomicI64::new(1_000_000));
        let (o, c) = (opened.clone(), clock.clone());
        let auth = AuthService::new(AuthDeps {
            vault: vault.clone(),
            open_external: Box::new(move |url| {
                o.lock().push(url.to_string());
                Ok(())
            }),
            storage_path: Some(dir.join("account.json")),
            client_version: "0.1.0".into(),
            device_name: "PC".into(),
            is_production: false,
            now: Box::new(move || c.load(Ordering::SeqCst)),
        });
        let states = Arc::new(Mutex::new(Vec::new()));
        let s = states.clone();
        auth.on_state_changed(Arc::new(move |state| s.lock().push(serde_json::to_string(state).unwrap())));
        Self { auth, server, opened, states, vault, clock, refresh_status, dir }
    }

    fn authorize_query(&self) -> BTreeMap<String, String> {
        let url = url::Url::parse(self.opened.lock().last().expect("browser opened")).unwrap();
        url.query_pairs().into_owned().collect()
    }

    async fn signed_in(redirect: &'static str) -> Self {
        let fx = Self::new(redirect).await;
        fx.auth.sign_in(None).await.unwrap();
        let state = fx.authorize_query()["state"].clone();
        let st = fx.auth.handle_callback(&params(&[("code", "abc"), ("state", &state)])).await;
        assert_eq!(st.status, "signed_in", "{st:?}");
        fx
    }
}

fn params(pairs: &[(&str, &str)]) -> BTreeMap<String, String> {
    pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
}

const OK_REDIRECT: &str = "conflux://auth/callback";

#[tokio::test]
async fn signs_in_with_pkce_and_never_exposes_tokens() {
    let fx = Fx::new(OK_REDIRECT).await;
    let st = fx.auth.sign_in(None).await.unwrap();
    assert_eq!(st.status, "signing_in");
    let q = fx.authorize_query();
    assert!(fx.opened.lock()[0].starts_with("https://idp.example/auth?"));
    assert!(!q.contains_key("prompt"), "the endpoint's own query is replaced");
    assert_eq!(q["response_type"], "code");
    assert_eq!(q["redirect_uri"], OK_REDIRECT);
    assert_eq!(q["code_challenge_method"], "S256");
    assert!(q["state"].len() >= 32 && q["nonce"].len() >= 32);

    let st = fx.auth.handle_callback(&params(&[("code", "abc"), ("state", &q["state"]), ("iss", "https://idp.example")])).await;
    assert_eq!(st.status, "signed_in");
    assert_eq!(st.session_id.as_deref(), Some(SES));
    assert_eq!(st.user.as_ref().unwrap().id, "usr_1");

    let exchange = fx.server.requests().into_iter().find(|r| r.path == "/api/v1/auth/sessions").unwrap();
    let verifier = exchange.body["code_verifier"].as_str().unwrap();
    assert_eq!(pkce_challenge(verifier), q["code_challenge"], "the verifier matches the challenge");
    assert_eq!(exchange.body["nonce"], q["nonce"]);
    assert_eq!(exchange.body["iss"], "https://idp.example");
    assert!(exchange.body["device_id"].as_str().unwrap().starts_with("dev-"));

    // Tokens: refresh token in the OS store (or memory), never in state, events or files.
    if fx.vault.is_os_protected() {
        assert_eq!(fx.vault.get(REFRESH_SECRET_KEY), Some(refresh(1)));
    }
    let account = std::fs::read_to_string(fx.dir.join("account.json")).unwrap();
    let emitted = fx.states.lock().join("\n");
    for text in [account.as_str(), emitted.as_str(), &serde_json::to_string(&st).unwrap()] {
        assert!(!text.contains(&access(1)) && !text.contains(&refresh(1)), "token leaked: {text}");
    }
    assert!(account.contains(SES) && account.contains("usr_1"));

    // The callback is single use: a replay does nothing.
    fx.auth.handle_callback(&params(&[("code", "abc"), ("state", &q["state"])])).await;
    assert_eq!(fx.server.count("POST", "/api/v1/auth/sessions"), 1);
}

#[tokio::test]
async fn ignores_forged_and_unsolicited_callbacks() {
    let fx = Fx::new(OK_REDIRECT).await;
    let st = fx.auth.handle_callback(&params(&[("code", "abc"), ("state", "state-12345")])).await;
    assert_eq!(st.status, "signed_out");

    fx.auth.sign_in(None).await.unwrap();
    let st = fx.auth.handle_callback(&params(&[("code", "abc"), ("state", "forged-state-1234")])).await;
    assert_eq!(st.status, "signing_in", "a forged state leaves the sign-in pending");
    assert_eq!(fx.server.count("POST", "/api/v1/auth/sessions"), 0);
}

#[tokio::test]
async fn expires_a_pending_sign_in_and_reports_cancellation() {
    let fx = Fx::new(OK_REDIRECT).await;
    fx.auth.sign_in(None).await.unwrap();
    let state = fx.authorize_query()["state"].clone();
    fx.clock.fetch_add(10 * 60 * 1000 + 1, Ordering::SeqCst);
    let st = fx.auth.handle_callback(&params(&[("code", "abc"), ("state", &state)])).await;
    assert_eq!((st.status, st.error.as_deref()), ("error", Some("The sign-in took too long. Try again.")));

    fx.auth.sign_in(None).await.unwrap();
    let state = fx.authorize_query()["state"].clone();
    let st = fx.auth.handle_callback(&params(&[("error", "access_denied"), ("state", &state)])).await;
    assert_eq!(st.error.as_deref(), Some("Sign-in was cancelled."));
    assert_eq!(fx.server.count("POST", "/api/v1/auth/sessions"), 0);
}

#[tokio::test]
async fn refuses_plain_http_servers_and_unexpected_redirects() {
    let fx = Fx::new(OK_REDIRECT).await;
    let err = fx.auth.sign_in(Some("http://example.com")).await.unwrap_err();
    assert_eq!(err.status, 400);
    let err = fx.auth.sign_in(Some("https://user:pw@example.com")).await.unwrap_err();
    assert_eq!(err.status, 400);

    let evil = Fx::new("https://evil.example/callback").await;
    let st = evil.auth.sign_in(None).await.unwrap();
    assert_eq!(st.error.as_deref(), Some("The server returned an unexpected redirect address."));
    assert!(evil.opened.lock().is_empty(), "the browser never opens");
}

#[tokio::test]
async fn restores_rotates_and_expires_sessions() {
    let fx = Fx::signed_in(OK_REDIRECT).await;
    if !fx.vault.is_os_protected() {
        return; // memory-only tokens cannot be resumed (covered by the TS behaviour)
    }
    // Next run: the session resumes by rotating the stored refresh token.
    let refresh_status = Arc::new(AtomicUsize::new(200));
    let server = StubServer::start(api(OK_REDIRECT, refresh_status.clone())).await;
    let account = std::fs::read_to_string(fx.dir.join("account.json")).unwrap().replace(&fx.server.url, &server.url);
    std::fs::write(fx.dir.join("account.json"), account).unwrap();
    let next = Fx::build(server, fx.dir.clone(), fx.vault.clone(), refresh_status);
    next.auth.start().await;
    assert_eq!(next.auth.state().status, "signed_in");
    assert_eq!(next.server.count("POST", "/api/v1/auth/sessions/refresh"), 1);
    assert_eq!(fx.vault.get(REFRESH_SECRET_KEY), Some(refresh(2)), "the refresh token was rotated");

    // Server down (5xx): stay signed in on the cached profile, offline.
    next.refresh_status.store(503, Ordering::SeqCst);
    assert!(!next.auth.refresh().await);
    let st = next.auth.state();
    assert_eq!((st.status, st.offline), ("signed_in", true));

    // Rejected refresh token: the session expires and the token is deleted.
    next.refresh_status.store(401, Ordering::SeqCst);
    assert!(!next.auth.refresh().await);
    let st = next.auth.state();
    assert_eq!(st.status, "expired");
    assert_eq!(st.user.as_ref().map(|u| u.id.as_str()), Some("usr_1"), "the profile is kept for the banner");
    assert!(fx.vault.get(REFRESH_SECRET_KEY).is_none());
}

#[tokio::test]
async fn concurrent_refreshes_share_one_rotation() {
    let fx = Fx::signed_in(OK_REDIRECT).await;
    let (a, b) = tokio::join!(fx.auth.refresh(), fx.auth.refresh());
    assert!(a && b);
    assert_eq!(fx.server.count("POST", "/api/v1/auth/sessions/refresh"), 1);
}

#[tokio::test]
async fn api_requests_retry_once_with_a_refreshed_token() {
    let fx = Fx::signed_in(OK_REDIRECT).await;
    let res = fx.auth.api_request("GET", "/projects", None, &[("idempotency-key".into(), "op_1".into())]).await.unwrap();
    assert_eq!(res.status, 200);
    let calls: Vec<_> = fx.server.requests().into_iter().filter(|r| r.path == "/api/v1/projects").collect();
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[1].headers["authorization"], format!("Bearer {}", access(2)));
    assert_eq!(calls[1].headers["idempotency-key"], "op_1");
}

#[tokio::test]
async fn lists_sessions_and_signs_out() {
    let fx = Fx::signed_in(OK_REDIRECT).await;
    let sessions = fx.auth.list_sessions().await.unwrap();
    assert_eq!(sessions.len(), 1);
    assert!(sessions[0].current);
    let listed = fx.server.requests().into_iter().find(|r| r.path == "/api/v1/auth/sessions" && r.method == "GET").unwrap();
    assert_eq!(listed.headers["authorization"], format!("Bearer {}", access(1)));

    let st = fx.auth.revoke_session(SES).await.unwrap();
    assert!(st.is_empty(), "revoking the current session signs out");
    assert_eq!(fx.server.count("DELETE", "/api/v1/auth/sessions/current"), 1);
    let state = fx.auth.state();
    assert_eq!((state.status, state.user.is_none()), ("signed_out", true));
    assert!(fx.vault.get(REFRESH_SECRET_KEY).is_none());
}

#[tokio::test]
async fn signs_out_locally_when_the_server_is_unreachable() {
    let fx = Fx::signed_in(OK_REDIRECT).await;
    fx.server.stop().await;
    let st = fx.auth.sign_out().await;
    assert_eq!(st.status, "signed_out");
    assert!(fx.vault.get(REFRESH_SECRET_KEY).is_none());
    assert!(fx.auth.access_token().await.is_err());
}

/// The built-in server address: the local API, or (release builds, `CONFLUX_DEFAULT_API_URL`)
/// an https URL with no credentials and no trailing slash, which sign-in would also accept.
#[test]
fn default_api_url_is_loopback_or_https() {
    let raw = super::service::DEFAULT_API_URL;
    if raw == "http://127.0.0.1:4000" {
        return;
    }
    let url = url::Url::parse(raw).expect("CONFLUX_DEFAULT_API_URL must be a URL");
    assert_eq!(url.scheme(), "https", "CONFLUX_DEFAULT_API_URL must use https");
    assert!(url.username().is_empty() && url.password().is_none(), "no credentials in CONFLUX_DEFAULT_API_URL");
    assert!(!raw.ends_with('/'), "CONFLUX_DEFAULT_API_URL must not end with a slash");
}

/// An account saved with a free quick-tunnel address (gone once its tunnel stops) moves to the
/// built-in server, signed out; any other saved address is kept as the person chose it.
#[test]
fn a_dead_quick_tunnel_address_moves_to_the_built_in_server() {
    let service = |saved: Value| {
        let dir = std::env::temp_dir().join(format!("conflux-auth-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("account.json"), saved.to_string()).unwrap();
        AuthService::new(AuthDeps {
            vault: Arc::new(SecretStore::ephemeral()),
            open_external: Box::new(|_| Ok(())),
            storage_path: Some(dir.join("account.json")),
            client_version: "0.1.0".into(),
            device_name: "PC".into(),
            is_production: false,
            now: Box::new(|| 1_000_000),
        })
    };
    let user = json!({ "id": "u1", "email": "a@example.com", "displayName": "A" });
    let device = "dev-00000000-0000-0000-0000-000000000001";

    let moved = service(json!({
        "apiUrl": "https://composer-memo-tooth-bubble.trycloudflare.com",
        "deviceId": device, "sessionId": "s1", "user": user,
    }));
    assert_eq!(moved.api_url(), super::service::DEFAULT_API_URL);
    assert_ne!(moved.state().status, "signed_in", "the old address's session does not carry over");

    let kept = service(json!({ "apiUrl": "https://conflux.example.com", "deviceId": device, "sessionId": "s1", "user": user }));
    assert_eq!(kept.api_url(), "https://conflux.example.com");
    // A look-alike host is not a quick tunnel.
    let lookalike = service(json!({ "apiUrl": "https://trycloudflare.com.example.net", "deviceId": device }));
    assert_eq!(lookalike.api_url(), "https://trycloudflare.com.example.net");
}

#[tokio::test]
async fn the_device_label_is_the_person_s_own_plain_text_and_opt_in() {
    let fx = Fx::signed_in(OK_REDIRECT).await;
    assert_eq!(fx.auth.device_label(), None, "off by default");
    assert_eq!(fx.auth.set_device_label(Some("  Desktop\u{7} · \u{202E}Bengaluru \n")).unwrap().as_deref(), Some("Desktop · Bengaluru"));
    assert_eq!(fx.auth.device_label().as_deref(), Some("Desktop · Bengaluru"));
    let saved: Value = serde_json::from_str(&std::fs::read_to_string(fx.dir.join("account.json")).unwrap()).unwrap();
    assert_eq!(saved["deviceLabels"].as_object().unwrap().values().next().unwrap(), "Desktop · Bengaluru");
    assert!(fx.auth.set_device_label(Some(&"x".repeat(33))).is_err());
    assert_eq!(fx.auth.device_label().as_deref(), Some("Desktop · Bengaluru"), "a refused label changes nothing");
    assert_eq!(fx.auth.set_device_label(Some("   ")).unwrap(), None, "empty is none");
    assert_eq!(fx.auth.device_label(), None);
    fx.auth.set_device_label(Some("Laptop")).unwrap();
    assert_eq!(fx.auth.set_device_label(None).unwrap(), None);
    assert_eq!(fx.auth.device_label(), None);
    fx.auth.set_device_label(Some("Laptop")).unwrap();
    fx.auth.sign_out().await;
    assert_eq!(fx.auth.device_label(), None, "only for the signed-in person");
    assert!(fx.auth.set_device_label(Some("x")).is_err());
}

#[test]
fn a_device_label_is_at_most_32_characters_of_plain_text() {
    use super::service::clean_device_label;
    assert_eq!(clean_device_label(&"é".repeat(32)).unwrap().map(|l| l.chars().count()), Some(32));
    assert!(clean_device_label(&"é".repeat(33)).is_err());
    assert_eq!(clean_device_label("\u{200B}\t\r").unwrap(), None);
    assert_eq!(clean_device_label("Home\u{0}Office").unwrap().as_deref(), Some("HomeOffice"));
}
