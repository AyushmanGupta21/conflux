//! `conflux://` deep links and the `deepLink:received` event (port of `deeplink/*.ts`).
//!
//! The scheme is registered with the OS at start-up (`tauri-plugin-deep-link`). Links arrive
//! as process arguments: on a cold start in our own argv, and from a second launch through the
//! single-instance plugin. Every link is validated against an allowlist of routes; anything
//! else is dropped. `conflux://auth/callback` carries an authorization code: it is handled
//! here and never forwarded to the renderer. The plugin is deliberately left without a
//! `plugins.deep-link` config so it never re-broadcasts raw URLs as its own event.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use parking_lot::Mutex;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

pub const SCHEME: &str = "conflux";

/// `deepLink:received` payload.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct DeepLinkRoute {
    pub route: String,
    pub params: BTreeMap<String, String>,
}

fn js_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// Parses and validates a `conflux://` URL. `None` for anything that isn't exactly a
/// well-formed URL with the right scheme and an allowlisted route whose params validate.
pub fn parse(raw: &str) -> Option<DeepLinkRoute> {
    let url = url::Url::parse(raw).ok()?;
    if url.scheme() != SCHEME || !url.username().is_empty() || url.password().is_some() || url.port().is_some() {
        return None;
    }
    let route = url.host_str()?.to_string();
    let expected_path = match route.as_str() {
        "ping" => "",
        "auth" => "/callback",
        _ => return None,
    };
    let path = url.path();
    if path != expected_path && !(expected_path.is_empty() && path == "/") {
        return None;
    }
    if url.fragment().is_some() {
        return None;
    }
    // Duplicate parameters are ambiguous (e.g. two `state` values): reject outright.
    let pairs: Vec<(String, String)> = url.query_pairs().into_owned().collect();
    let mut params = BTreeMap::new();
    for (key, value) in pairs {
        if params.insert(key, value).is_some() {
            return None;
        }
    }
    let params = match route.as_str() {
        "ping" => validate_ping(params)?,
        _ => validate_auth(params)?,
    };
    Some(DeepLinkRoute { route, params })
}

/// Proves the pipeline end to end (mirrors `app:ping`); unknown keys are dropped.
fn validate_ping(params: BTreeMap<String, String>) -> Option<BTreeMap<String, String>> {
    let message = params.get("message")?;
    if message.is_empty() || js_len(message) > 500 {
        return None;
    }
    Some(BTreeMap::from([("message".to_string(), message.clone())]))
}

/// OIDC redirect (TASK-AUTH-002, security.md #12): strict keys, exactly one of code/error.
fn validate_auth(params: BTreeMap<String, String>) -> Option<BTreeMap<String, String>> {
    let limits: [(&str, usize, usize); 6] =
        [("code", 1, 4096), ("state", 8, 512), ("iss", 0, 500), ("session_state", 0, 500), ("error", 0, 200), ("error_description", 0, 1000)];
    for (key, value) in &params {
        let (_, min, max) = limits.iter().find(|(k, _, _)| k == key)?;
        if js_len(value) < *min || js_len(value) > *max {
            return None;
        }
    }
    params.get("state")?;
    if let Some(iss) = params.get("iss") {
        url::Url::parse(iss).ok()?;
    }
    let has_code = params.get("code").is_some_and(|c| !c.is_empty());
    let has_error = params.get("error").is_some_and(|e| !e.is_empty());
    if has_code == has_error {
        return None;
    }
    Some(params)
}

/// The first `conflux://` argument in a process argv list, if any.
pub fn from_argv(argv: &[String]) -> Option<&str> {
    argv.iter().map(String::as_str).find(|a| a.starts_with("conflux://"))
}

#[derive(Default)]
struct DeepLinkState {
    /// The current page has subscribed to `deepLink:received` (it called `deepLink:takePending`).
    listening: AtomicBool,
    pending: Mutex<Option<DeepLinkRoute>>,
}

pub fn init(app: &AppHandle) {
    app.manage(Arc::new(DeepLinkState::default()));
    register_scheme(app);
    let argv: Vec<String> = std::env::args().collect();
    handle_argv(app, &argv);
}

#[cfg(windows)]
fn register_scheme(app: &AppHandle) {
    use tauri_plugin_deep_link::DeepLinkExt;
    if let Err(e) = app.deep_link().register(SCHEME) {
        log::warn!("could not register the {SCHEME}:// link handler: {e}");
    }
}

#[cfg(not(windows))]
fn register_scheme(_app: &AppHandle) {}

/// A second launch forwards its arguments here (single-instance plugin).
pub fn handle_argv(app: &AppHandle, argv: &[String]) {
    if let Some(url) = from_argv(argv) {
        handle_url(app, url);
    }
}

pub fn handle_url(app: &AppHandle, raw: &str) {
    let Some(route) = parse(raw) else {
        log::warn!("[deep-link] rejected an unrecognized or invalid deep link");
        return;
    };
    if route.route == "auth" {
        // Sign-in callbacks are handled in Rust only (security.md #12-#14).
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.set_focus();
        }
        let Some(auth) = app.try_state::<Arc<super::auth::AuthService>>().map(|a| a.inner().clone()) else { return };
        crate::services::tasks::spawn(async move {
            auth.handle_callback(&route.params).await;
        });
        return;
    }
    let Some(state) = app.try_state::<Arc<DeepLinkState>>() else { return };
    // Lock first so a concurrent `take_pending` cannot slip between the check and the store.
    let mut pending = state.pending.lock();
    if state.listening.load(Ordering::SeqCst) {
        drop(pending);
        send(app, &route);
    } else {
        // A link that launched the app cold arrives before anything listens: hold it until the
        // renderer subscribes and collects it (an event emitted now would be lost).
        *pending = Some(route);
    }
}

/// The main window started loading a (new) document: nothing listens until it subscribes again.
pub fn page_started(app: &AppHandle) {
    if let Some(state) = app.try_state::<Arc<DeepLinkState>>() {
        state.listening.store(false, Ordering::SeqCst);
    }
}

/// `deepLink:takePending`: the renderer has subscribed. Hands over a held link (at most once)
/// and delivers later links live.
fn take_pending(state: &DeepLinkState) -> Option<DeepLinkRoute> {
    let mut pending = state.pending.lock();
    state.listening.store(true, Ordering::SeqCst);
    pending.take()
}

#[derive(Serialize)]
struct TakePendingResponse {
    route: Option<DeepLinkRoute>,
}

pub fn register(r: &mut crate::ipc::Registry) {
    r.add("deepLink:takePending", |ctx: crate::ipc::Ctx, _: crate::ipc::NoArgs| async move {
        let route = ctx.app.try_state::<Arc<DeepLinkState>>().and_then(|state| take_pending(&state));
        Ok(TakePendingResponse { route })
    });
}

fn send(app: &AppHandle, route: &DeepLinkRoute) {
    if let Err(e) = app.emit_to("main", "deepLink:received", route) {
        log::warn!("emit deepLink:received failed: {e}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn params(pairs: &[(&str, &str)]) -> BTreeMap<String, String> {
        pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
    }

    #[test]
    fn a_held_link_is_handed_over_once_and_later_links_go_live() {
        let state = DeepLinkState::default();
        *state.pending.lock() = parse("conflux://ping?message=cold");
        assert!(!state.listening.load(Ordering::SeqCst));
        assert_eq!(take_pending(&state).unwrap().params, params(&[("message", "cold")]));
        assert!(state.listening.load(Ordering::SeqCst));
        assert_eq!(take_pending(&state), None);
    }

    #[test]
    fn parses_allowlisted_routes() {
        assert_eq!(parse("conflux://ping?message=hello"), Some(DeepLinkRoute { route: "ping".into(), params: params(&[("message", "hello")]) }));
        assert_eq!(parse("conflux://ping/?message=hi&extra=1").unwrap().params, params(&[("message", "hi")]));
    }

    #[test]
    fn rejects_other_schemes_routes_and_invalid_params() {
        assert_eq!(parse("https://ping?message=hello"), None);
        assert_eq!(parse("conflux://delete-everything?path=/"), None);
        assert_eq!(parse("conflux://ping"), None);
        assert_eq!(parse(&format!("conflux://ping?message={}", "x".repeat(501))), None);
        assert_eq!(parse("not a url"), None);
        assert_eq!(parse("conflux://ping/extra?message=hi"), None);
        assert_eq!(parse("conflux://user@ping?message=hi"), None);
    }

    #[test]
    fn validates_the_auth_callback_strictly() {
        let ok = parse("conflux://auth/callback?code=abc&state=state-12345&iss=http%3A%2F%2F127.0.0.1%3A8080%2Frealms%2Fconflux").unwrap();
        assert_eq!(ok.route, "auth");
        assert_eq!(ok.params, params(&[("code", "abc"), ("state", "state-12345"), ("iss", "http://127.0.0.1:8080/realms/conflux")]));
        assert_eq!(parse("conflux://auth/callback?error=access_denied&state=state-12345").unwrap().params["error"], "access_denied");

        for bad in [
            "conflux://auth?code=a&state=state-12345",
            "conflux://auth/other?code=a&state=state-12345",
            "conflux://auth/callback?code=a&state=state-12345&redirect=https://evil",
            "conflux://auth/callback?code=a&state=state-12345&state=other-state-1",
            "conflux://auth/callback?code=a&state=state-12345#x",
            "conflux://auth/callback?code=a&error=x&state=state-12345",
            "conflux://auth/callback?code=a",
            "conflux://auth/callback?code=a&state=short",
            "conflux://auth/callback?code=a&state=state-12345&iss=not-a-url",
        ] {
            assert_eq!(parse(bad), None, "{bad}");
        }
    }

    #[test]
    fn finds_the_link_in_argv() {
        let argv = vec!["C:/Program Files/CONFLUX/conflux.exe".to_string(), "conflux://ping?message=hi".to_string()];
        assert_eq!(from_argv(&argv), Some("conflux://ping?message=hi"));
        assert_eq!(from_argv(&argv[..1]), None);
    }
}
