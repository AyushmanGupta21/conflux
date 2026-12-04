//! CONFLUX desktop core (Rust). Replaces the Electron main process: owns the window, the
//! local database, and every privileged operation the renderer asks for over `ipc`.

pub mod db;
pub mod domains;
pub mod error;
pub mod fs;
pub mod ipc;
pub mod services;
pub mod state;
pub mod window_state;

use std::sync::Arc;

use parking_lot::RwLock;
use tauri::{Manager, RunEvent, WebviewUrl, WebviewWindowBuilder};

use crate::db::Db;
use crate::domains::app::CrashMarker;
use crate::ipc::Registry;
use crate::state::{Core, Paths, PolicySession};

/// Set once in `setup`; used by window callbacks that only receive a URL.
static APP: std::sync::OnceLock<tauri::AppHandle> = std::sync::OnceLock::new();

/// URLs the main window may navigate to: the bundled app and, in dev, the Vite server.
fn is_app_url(url: &tauri::Url) -> bool {
    match url.scheme() {
        "tauri" => true,
        "http" | "https" => matches!(url.host_str(), Some("tauri.localhost"))
            || (cfg!(debug_assertions) && matches!(url.host_str(), Some("localhost" | "127.0.0.1")) && url.port() == Some(5173)),
        "about" => url.as_str() == "about:blank",
        _ => false,
    }
}

/// Builds the full channel registry (also used by the parity check).
pub fn build_registry() -> Registry {
    let mut r = Registry::default();
    domains::register_all(&mut r);
    r
}

/// The app context. Debug builds honour `CONFLUX_E2E_INSTANCE` (a second test "device" on the
/// same computer: see `services::testhooks::instance_suffix`).
fn context() -> tauri::Context<tauri::Wry> {
    let mut context = tauri::generate_context!();
    if let Some(suffix) = crate::services::testhooks::instance_suffix() {
        let identifier = format!("{}.e2e{suffix}", context.config().identifier);
        context.config_mut().identifier = identifier;
    }
    context
}

/// Chooses the process-wide TLS provider before any secure connection is made. Both aws-lc-rs
/// and ring are in the dependency tree, so rustls cannot pick one by itself: a client built
/// without an explicit provider (the realtime websocket) panicked on first use, which left the
/// live channel stuck on "Connecting…" after every start. Idempotent.
pub fn install_tls_provider() {
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
    }
}

pub fn run() {
    install_tls_provider();
    let _ = env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("info")).try_init();

    // `--list-channels`: prints the registered channels and exits (parity check in CI).
    if std::env::args().any(|a| a == "--list-channels") {
        let registry = build_registry();
        let mut names: Vec<_> = registry.channels().copied().collect();
        names.sort_unstable();
        for name in names {
            println!("{name}");
        }
        return;
    }

    let app = tauri::Builder::default()
        // A second launch focuses the running window instead of opening another app, and
        // forwards its arguments (a `conflux://` link the OS launched it with).
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
            domains::deeplink::handle_argv(app, &argv);
        }))
        // `conflux://` registration (no `plugins.deep-link` config: links are parsed in
        // `domains::deeplink`, never re-broadcast raw). The updater verifies signatures with the
        // key in `plugins.updater`; without one `domains::update` stays disabled.
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        // Rust-side only: the renderer gets no dialog/opener permissions (see capabilities).
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        // Native toasts raised from Rust (`domains::desktop_shell::notify`); no renderer permission.
        .plugin(tauri_plugin_notification::init())
        .setup(|app| {
            let _ = APP.set(app.handle().clone());
            // `CONFLUX_DATA_DIR` isolates a profile (E2E runs, a second test instance), like
            // Electron's --user-data-dir; otherwise the per-user app data folder.
            let data_dir = match std::env::var_os("CONFLUX_DATA_DIR") {
                Some(dir) if !dir.is_empty() => std::path::PathBuf::from(dir),
                _ => app.path().app_data_dir()?,
            };
            std::fs::create_dir_all(&data_dir)?;
            let paths = Paths {
                db_file: data_dir.join("db").join("conflux.sqlite"),
                logs_dir: data_dir.join("logs"),
                data_dir: data_dir.clone(),
            };
            let db = Db::open(&paths.db_file)?;
            let core = Arc::new(Core {
                crash: CrashMarker::initialize(&data_dir),
                paths,
                db,
                version: app.package_info().version.to_string(),
                policy_session: RwLock::new(PolicySession::default()),
                memberships: RwLock::new(Default::default()),
                workspace: Default::default(),
                secrets: crate::services::secrets::SecretStore::open(data_dir.join("security")),
                file_changes: tokio::sync::broadcast::channel(1024).0,
                workspace_opened: tokio::sync::broadcast::channel(16).0,
            });
            app.manage(core);
            app.manage(Arc::new(build_registry()));
            domains::init_all(app.handle());

            // VS Code-style window: the renderer draws its own title bar.
            // Restore the last window bounds when they are still on a connected monitor.
            let state_file = window_state::state_path(&data_dir);
            let saved = window_state::read(&state_file);
            let mut builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("CONFLUX")
                .inner_size(f64::from(saved.width), f64::from(saved.height))
                .min_inner_size(960.0, 600.0)
                .decorations(false)
                .background_color(tauri::window::Color(24, 24, 24, 255))
                // Navigation guard: the window only ever shows the app itself. Links to other
                // origins open in the system browser instead (never inside CONFLUX).
                .on_navigation(|url| is_app_url(url))
                .on_new_window(|url, _features| {
                    if matches!(url.scheme(), "http" | "https") && !crate::services::testhooks::capture_open_external(url.as_str()) {
                        use tauri_plugin_opener::OpenerExt;
                        if let Some(app) = APP.get() {
                            let _ = app.opener().open_url(url.as_str(), None::<&str>);
                        }
                    }
                    tauri::webview::NewWindowResponse::Deny
                })
                .on_page_load(|window, payload| {
                    if payload.event() == tauri::webview::PageLoadEvent::Started {
                        domains::deeplink::page_started(window.app_handle());
                    }
                });
            let safe_position = window_state::has_safe_position(&saved, &window_state::display_rects(app.handle()));
            builder = if safe_position { builder.position(f64::from(saved.x), f64::from(saved.y)) } else { builder.center() };
            let window = builder.build()?;
            if safe_position {
                window_state::align_client_origin(&window, &saved);
            }
            if saved.is_maximized {
                let _ = window.maximize();
            }
            window_state::track(&window, state_file, saved);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![ipc::ipc])
        .build(context())
        .expect("failed to build CONFLUX");

    app.run(|handle, event| {
        if let RunEvent::Exit = event {
            domains::shutdown_all(handle);
            if let Some(core) = handle.try_state::<Arc<Core>>() {
                core.crash.clear();
            }
        }
    });
}

#[cfg(test)]
mod tests {
    #[test]
    fn navigation_guard_only_allows_the_app() {
        let ok = |u: &str| super::is_app_url(&tauri::Url::parse(u).unwrap());
        assert!(ok("http://tauri.localhost/index.html"));
        assert!(ok("tauri://localhost/"));
        assert!(!ok("https://evil.example/phish"));
        assert!(!ok("file:///C:/Windows/win.ini"));
        assert!(!ok("javascript:alert(1)"));
    }

    /// A secure realtime connection (wss://, as with any https server) builds its TLS client
    /// from the process default provider: without one it panicked and the live channel never
    /// connected after a start. Here the server drops the connection, so it fails normally.
    #[tokio::test]
    async fn a_secure_realtime_connection_fails_normally_instead_of_panicking() {
        super::install_tls_provider();
        super::install_tls_provider(); // idempotent
        assert!(rustls::crypto::CryptoProvider::get_default().is_some());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            while let Ok((socket, _)) = listener.accept().await {
                drop(socket);
            }
        });
        let attempt = tokio::spawn(async move { tokio_tungstenite::connect_async(format!("wss://localhost:{}/realtime", addr.port())).await.map(|_| ()) });
        let outcome = attempt.await.expect("connecting must not panic");
        assert!(outcome.is_err(), "the server dropped the connection");
    }

    #[test]
    fn registry_builds_with_unique_channels() {
        // `Registry::add` panics on a duplicate; building it also proves every domain links.
        let registry = super::build_registry();
        assert!(registry.len() > 50);
    }
}
