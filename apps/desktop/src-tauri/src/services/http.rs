//! Shared HTTP client (replaces Electron `net.fetch` / Node `fetch`).
//! One pooled client: rustls, explicit timeouts, a generic user agent (no personal data).

use std::time::Duration;

use once_cell::sync::Lazy;

pub static CLIENT: Lazy<reqwest::Client> = Lazy::new(|| {
    reqwest::Client::builder()
        .user_agent(concat!("CONFLUX-Desktop/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(Duration::from_secs(10))
        .pool_idle_timeout(Duration::from_secs(60))
        .build()
        .expect("http client")
});

/// Same settings without any proxy: loopback traffic (the local stack) must never wait on
/// proxy resolution (WPAD auto-detect can stall for seconds).
static LOOPBACK_CLIENT: Lazy<reqwest::Client> = Lazy::new(|| {
    reqwest::Client::builder()
        .user_agent(concat!("CONFLUX-Desktop/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(Duration::from_secs(10))
        .pool_idle_timeout(Duration::from_secs(60))
        .no_proxy()
        .build()
        .expect("loopback http client")
});

pub fn client() -> &'static reqwest::Client {
    &CLIENT
}

/// The client for `url`: proxy-free for loopback, the shared client otherwise.
pub fn client_for(url: &str) -> &'static reqwest::Client {
    if is_loopback(url) { &LOOPBACK_CLIENT } else { &CLIENT }
}

/// Loopback URLs (the local dev stack) never go through a proxy.
pub fn is_loopback(url: &str) -> bool {
    url::Url::parse(url)
        .ok()
        .and_then(|u| u.host_str().map(|h| matches!(h, "127.0.0.1" | "localhost" | "[::1]" | "::1")))
        .unwrap_or(false)
}
