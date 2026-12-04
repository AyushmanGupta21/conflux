//! One module per bridge domain. Each exposes `register(&mut Registry)`; a domain that owns
//! long-lived state also exposes `init(&AppHandle)`, which stores it with `app.manage(...)`
//! (handlers read it back with `ctx.app.state::<Arc<T>>()`).

pub mod agent;
pub mod app;
pub mod audit;
pub mod auth;
pub mod authz;
pub mod brain;
pub mod checks;
pub mod ci;
pub mod cloud;
pub mod communication;
pub mod context;
pub mod coordination;
pub mod cost;
pub mod deeplink;
pub mod deployment;
pub mod desktop_shell;
pub mod ecosystem;
pub mod enterprise;
pub mod execution;
pub mod git;
pub mod integrations;
pub mod issues;
pub mod mcp;
pub mod model;
pub mod memory_limits;
pub mod observability;
pub mod offline;
pub mod performance;
pub mod platform;
pub mod policy;
pub mod provenance;
pub mod recovery;
pub mod remote_agent;
pub mod resource;
pub mod search;
pub mod security;
pub mod support_bundle;
pub mod team;
pub mod telemetry;
pub mod terminal;
pub mod toolchain;
pub mod update;
pub mod verification;
pub mod workspace;
pub mod wsl;

use tauri::AppHandle;

use crate::ipc::Registry;

pub fn register_all(r: &mut Registry) {
    agent::register(r);
    app::register(r);
    audit::register(r);
    auth::register(r);
    authz::register(r);
    brain::register(r);
    ci::register(r);
    cloud::register(r);
    communication::register(r);
    coordination::register(r);
    cost::register(r);
    deeplink::register(r);
    deployment::register(r);
    ecosystem::register(r);
    enterprise::register(r);
    execution::register(r);
    git::register(r);
    issues::register(r);
    mcp::register(r);
    model::register(r);
    memory_limits::register(r);
    observability::register(r);
    offline::register(r);
    performance::register(r);
    platform::register(r);
    policy::register(r);
    provenance::register(r);
    recovery::register(r);
    remote_agent::register(r);
    resource::register(r);
    search::register(r);
    security::register(r);
    support_bundle::register(r);
    team::register(r);
    telemetry::register(r);
    terminal::register(r);
    toolchain::register(r);
    update::register(r);
    verification::register(r);
    workspace::register(r);
    wsl::register(r);
}

/// Called once from `setup`, after `Core` is managed and before the window opens.
pub fn init_all(app: &AppHandle) {
    // First: records panics in the crash log from here on.
    telemetry::init(app);
    security::init(app);
    authz::init(app);
    enterprise::init(app);
    search::init(app);
    memory_limits::init(app);
    terminal::init(app);
    toolchain::init(app);
    policy::init(app);
    verification::init(app);
    context::init(app);
    mcp::init(app);
    remote_agent::init(app);
    platform::init(app);
    ecosystem::init(app);
    offline::init(app);
    auth::init(app);
    cloud::init(app);
    // Multi-device agent coordination (needs auth + cloud; the agent runtime uses it).
    team::init(app);
    update::init(app);
    deeplink::init(app);
    desktop_shell::init(app);
    // Agent runtime (needs policy, verification, context, mcp, enterprise above); recovers
    // runs a previous session left live before any run can start.
    model::init(app);
    cost::init(app);
    resource::init(app);
    recovery::init(app);
    agent::init(app);
    // Last: resuming a session notifies the listeners attached above.
    auth::start(app);
}

/// Called once on `RunEvent::Exit`: kills child processes and stops background work.
pub fn shutdown_all(app: &AppHandle) {
    // First: cancels agent runs (aborts model streams, kills their commands) while the
    // services they use are still up.
    agent::shutdown(app);
    desktop_shell::shutdown(app);
    cloud::shutdown(app);
    auth::shutdown(app);
    update::shutdown(app);
    terminal::shutdown(app);
    mcp::shutdown(app);
    remote_agent::shutdown(app);
    search::shutdown(app);
    verification::shutdown(app);
    policy::shutdown(app);
}
