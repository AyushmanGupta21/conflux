//! `update:*` channels and the `update:stateChanged` event (port of
//! `ipc/handlers/updateHandlers.ts`, `update/updateService.ts`, `update/updateBootstrap.ts`).
//!
//! Pipeline: check → download → verify → install, driven by `tauri-plugin-updater`.
//! Verification is the plugin's minisign signature check against the public key built into
//! the app, and is never weakened here: a build without an update endpoint and public key
//! (or with any `dangerous*` updater option) does not self-update at all and reports why.
//! Restarts never happen silently while Git or verification are busy (deployment.md #100).

use std::path::PathBuf;
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use once_cell::sync::Lazy;
use parking_lot::Mutex;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};
use tokio::task::AbortHandle;

use super::checks::opt_one_of;
use crate::error::{IpcError, IpcResult};
use crate::ipc::{Ctx, NoArgs, Registry};
use crate::services::tasks;

pub const ALL_CHANNELS: [&str; 3] = ["stable", "beta", "nightly"];
const MODES: [&str; 3] = ["automatic", "ask", "manual"];
const INITIAL_CHECK_DELAY: Duration = Duration::from_secs(15);
const CHECK_INTERVAL: Duration = Duration::from_secs(4 * 60 * 60);
const IDLE_POLL: Duration = Duration::from_secs(5);
const PROGRESS_EMIT_EVERY: Duration = Duration::from_millis(250);
const RELEASE_NOTES_MAX: usize = 4_000;
pub const NOT_CONFIGURED: &str =
    "Updates aren't configured for this build: it has no update endpoint or signing key. Install CONFLUX from a published release to receive updates.";

// ------------------------------------------------------------------ state shapes

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Settings {
    pub mode: String,
    pub channel: String,
}

impl Default for Settings {
    fn default() -> Self {
        Self { mode: "ask".into(), channel: "stable".into() }
    }
}

/// Organization override (TS `orgService` update policy; not ported yet, so always `None`).
#[derive(Debug, Clone, Default)]
pub struct Policy {
    pub enforced_mode: Option<String>,
    pub allowed_channels: Vec<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub percent: f64,
    pub transferred: f64,
    pub total: f64,
    pub bytes_per_second: f64,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct UpdateErr {
    pub code: &'static str,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Blocker {
    pub kind: &'static str,
    pub count: usize,
    pub label: &'static str,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PolicyView {
    pub enforced_mode: Option<String>,
    pub allowed_channels: Vec<String>,
}

/// Mirrors `updateStateSchema`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UpdateState {
    pub phase: &'static str,
    pub current_version: String,
    pub available_version: Option<String>,
    pub release_notes: Option<String>,
    pub release_date: Option<String>,
    pub progress: Option<Progress>,
    pub error: Option<UpdateErr>,
    pub unsupported_reason: Option<String>,
    pub last_checked_at: Option<i64>,
    pub settings: Settings,
    pub policy: PolicyView,
    pub restart_pending: bool,
    pub blockers: Vec<Blocker>,
}

// ------------------------------------------------------------------ pure helpers

/// Decides whether this build may self-update. Fails closed: no endpoint or no public key
/// means "not configured", and dangerous transport options are refused outright.
pub fn resolve_support(updater_config: Option<&Value>, is_release: bool, is_windows: bool) -> Result<(), String> {
    // A development build never self-updates, however it is configured: say so first, rather
    // than suggesting that adding an endpoint or key would help.
    if !is_release {
        return Err("Development build. Updates are delivered to installed releases only.".into());
    }
    let config = updater_config.cloned().unwrap_or(Value::Null);
    let pubkey = config.get("pubkey").and_then(Value::as_str).unwrap_or_default().trim().to_string();
    let endpoints = config.get("endpoints").and_then(Value::as_array).map(|e| e.len()).unwrap_or(0);
    if pubkey.is_empty() || endpoints == 0 {
        return Err(NOT_CONFIGURED.into());
    }
    let dangerous = ["dangerousInsecureTransportProtocol", "dangerousAcceptInvalidCerts", "dangerousAcceptInvalidHostnames"]
        .iter()
        .chain(["dangerous-insecure-transport-protocol", "dangerous-accept-invalid-certs", "dangerous-accept-invalid-hostnames"].iter())
        .any(|k| config.get(*k).and_then(Value::as_bool) == Some(true));
    if dangerous {
        return Err("The release feed for this build is misconfigured.".into());
    }
    if !is_windows {
        return Err("Automatic updates are available for the Windows installer only.".into());
    }
    Ok(())
}

/// Release notes are untrusted HTML/markdown from the release host; reduce them to plain text.
pub fn plain_release_notes(notes: Option<&str>) -> Option<String> {
    static SCRIPT: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?is)<\s*script[^>]*>.*?<\s*/\s*script\s*>").unwrap());
    static STYLE: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?is)<\s*style[^>]*>.*?<\s*/\s*style\s*>").unwrap());
    static BR: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)<\s*br\s*/?>").unwrap());
    static BLOCK_END: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)<\s*/\s*(p|div|li|h[1-6])\s*>").unwrap());
    static TAG: Lazy<Regex> = Lazy::new(|| Regex::new(r"<[^>]*>").unwrap());
    static BLANK_LINES: Lazy<Regex> = Lazy::new(|| Regex::new(r"\n{3,}").unwrap());
    let text = notes?;
    let text = SCRIPT.replace_all(text, "");
    let text = STYLE.replace_all(&text, "");
    let text = BR.replace_all(&text, "\n");
    let text = BLOCK_END.replace_all(&text, "\n");
    let text = TAG.replace_all(&text, "");
    let text = text
        .replace("&nbsp;", " ")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&amp;", "&");
    let text = BLANK_LINES.replace_all(&text, "\n\n").trim().to_string();
    if text.is_empty() {
        return None;
    }
    Some(match text.char_indices().nth(RELEASE_NOTES_MAX) {
        Some((i, _)) => format!("{}…", &text[..i]),
        None => text,
    })
}

pub fn resolve_effective(saved: &Settings, policy: Option<&Policy>) -> (Settings, Option<String>, Vec<String>) {
    let allowed: Vec<String> = match policy {
        Some(p) if !p.allowed_channels.is_empty() => p.allowed_channels.clone(),
        _ => ALL_CHANNELS.iter().map(|c| c.to_string()).collect(),
    };
    let enforced = policy.and_then(|p| p.enforced_mode.clone());
    let channel = if allowed.contains(&saved.channel) {
        saved.channel.clone()
    } else if allowed.iter().any(|c| c == "stable") {
        "stable".into()
    } else {
        allowed.first().cloned().unwrap_or_else(|| "stable".into())
    };
    (Settings { mode: enforced.clone().unwrap_or_else(|| saved.mode.clone()), channel }, enforced, allowed)
}

// ------------------------------------------------------------------ updater backend

#[derive(Debug, Clone, PartialEq)]
pub struct Available {
    pub version: String,
    pub notes: Option<String>,
    pub date: Option<String>,
}

/// A failure, already classified into the contract's error codes with a user-facing message.
#[derive(Debug, Clone, PartialEq)]
pub struct Failure {
    pub code: &'static str,
    pub message: String,
}

pub type ProgressFn = Box<dyn FnMut(u64, Option<u64>) + Send>;

#[async_trait]
pub trait Backend: Send + Sync {
    async fn check(&self, channel: &str) -> Result<Option<Available>, Failure>;
    /// Downloads and verifies the update found by the last `check`.
    async fn download(&self, progress: ProgressFn) -> Result<(), Failure>;
    /// Installs the verified download and restarts (on Windows the installer takes over).
    fn install(&self) -> Result<(), Failure>;
}

fn classify(e: &tauri_plugin_updater::Error) -> Failure {
    use tauri_plugin_updater::Error as E;
    let (code, message) = match e {
        E::Minisign(_) | E::Base64(_) | E::SignatureUtf8(_) | E::SignedVersionMismatch { .. } | E::MissingSignedVersion => (
            "signature",
            "The downloaded update is not signed by the CONFLUX publisher, so it was discarded. Nothing was installed.",
        ),
        E::Io(io) if io.kind() == std::io::ErrorKind::StorageFull => {
            ("disk_full", "Not enough disk space to download the update. Free some space and retry.")
        }
        E::Reqwest(_) | E::Network(_) => ("network", "Could not reach the update server. CONFLUX will retry later."),
        E::ReleaseNotFound
        | E::TargetNotFound(_)
        | E::TargetsNotFound(_)
        | E::Semver(_)
        | E::Serialization(_)
        | E::UnsupportedArch
        | E::UnsupportedOs
        | E::EmptyEndpoints
        | E::UrlParse(_)
        | E::InsecureTransportProtocol => ("metadata", "No valid release metadata was found for this update channel."),
        _ => ("unknown", "The update failed unexpectedly. CONFLUX will retry later."),
    };
    Failure { code, message: message.into() }
}

/// The real backend: `tauri-plugin-updater` with the configured endpoint and public key.
struct PluginBackend {
    app: AppHandle,
    pending: Mutex<Option<tauri_plugin_updater::Update>>,
    bytes: Mutex<Option<Vec<u8>>>,
}

#[async_trait]
impl Backend for PluginBackend {
    async fn check(&self, channel: &str) -> Result<Option<Available>, Failure> {
        use tauri_plugin_updater::UpdaterExt;
        let stable = channel == "stable";
        let updater = self
            .app
            .updater_builder()
            // Never offer an older (possibly vulnerable) build; stable never takes pre-releases.
            .version_comparator(move |current, release| release.version > current && (!stable || release.version.pre.is_empty()))
            .header("X-Conflux-Update-Channel", channel)
            .and_then(|b| b.build())
            .map_err(|e| classify(&e))?;
        let update = updater.check().await.map_err(|e| classify(&e))?;
        *self.bytes.lock() = None;
        let available = update.as_ref().map(|u| Available {
            version: u.version.clone(),
            notes: u.body.clone(),
            date: u
                .date
                .and_then(|d| chrono::DateTime::from_timestamp(d.unix_timestamp(), 0))
                .map(|d| d.to_rfc3339_opts(chrono::SecondsFormat::Secs, true)),
        });
        *self.pending.lock() = update;
        Ok(available)
    }

    async fn download(&self, mut progress: ProgressFn) -> Result<(), Failure> {
        let update = self.pending.lock().clone().ok_or(Failure { code: "metadata", message: "Check for updates first.".into() })?;
        // `download` verifies the signature before returning the bytes.
        let bytes = update.download(|chunk, total| progress(chunk as u64, total), || {}).await.map_err(|e| classify(&e))?;
        *self.bytes.lock() = Some(bytes);
        Ok(())
    }

    fn install(&self) -> Result<(), Failure> {
        let update = self.pending.lock().clone().ok_or(Failure { code: "unknown", message: "Nothing to install.".into() })?;
        let bytes = self.bytes.lock().clone().ok_or(Failure { code: "unknown", message: "Nothing to install.".into() })?;
        update.verify(&bytes).map_err(|e| classify(&e))?;
        // Persist shared documents, stop sockets and child processes before handing over.
        crate::domains::shutdown_all(&self.app);
        update.install(&bytes).map_err(|e| classify(&e))?;
        self.app.restart();
    }
}

// ------------------------------------------------------------------ service

pub type Probe = Box<dyn Fn() -> usize + Send + Sync>;
pub type StateListener = Arc<dyn Fn(&UpdateState) + Send + Sync>;
pub type AuditFn = Arc<dyn Fn(&str, &str, Value) + Send + Sync>;

struct Inner {
    phase: &'static str,
    current_version: String,
    available_version: Option<String>,
    release_notes: Option<String>,
    release_date: Option<String>,
    progress: Option<Progress>,
    error: Option<UpdateErr>,
    unsupported_reason: Option<String>,
    last_checked_at: Option<i64>,
    restart_pending: bool,
    saved: Settings,
    installing: bool,
}

#[derive(Default)]
struct Timers {
    schedule: Option<AbortHandle>,
    idle: Option<AbortHandle>,
    download: Option<AbortHandle>,
}

pub struct UpdateService {
    me: Weak<UpdateService>,
    inner: Mutex<Inner>,
    backend: Option<Arc<dyn Backend>>,
    settings_path: Option<PathBuf>,
    policy: Option<Policy>,
    probes: Vec<(&'static str, &'static str, Probe)>,
    listener: StateListener,
    audit: AuditFn,
    timers: Mutex<Timers>,
}

pub struct UpdateDeps {
    pub current_version: String,
    /// `Err(reason)` when this build must not self-update.
    pub support: Result<Arc<dyn Backend>, String>,
    pub settings_path: Option<PathBuf>,
    pub policy: Option<Policy>,
    pub probes: Vec<(&'static str, &'static str, Probe)>,
    pub listener: StateListener,
    pub audit: AuditFn,
}

impl UpdateService {
    pub fn new(deps: UpdateDeps) -> Arc<Self> {
        let saved = load_settings(deps.settings_path.as_ref());
        let (backend, phase, reason) = match deps.support {
            Ok(backend) => (Some(backend), "idle", None),
            Err(reason) => {
                log::info!("auto-update disabled: {reason}");
                (None, "unsupported", Some(reason))
            }
        };
        let service = Arc::new_cyclic(|me| UpdateService {
            me: me.clone(),
            inner: Mutex::new(Inner {
                phase,
                current_version: deps.current_version,
                available_version: None,
                release_notes: None,
                release_date: None,
                progress: None,
                error: None,
                unsupported_reason: reason,
                last_checked_at: None,
                restart_pending: false,
                saved,
                installing: false,
            }),
            backend,
            settings_path: deps.settings_path,
            policy: deps.policy,
            probes: deps.probes,
            listener: deps.listener,
            audit: deps.audit,
            timers: Mutex::new(Timers::default()),
        });
        service.schedule();
        service
    }

    fn effective(&self) -> (Settings, Option<String>, Vec<String>) {
        resolve_effective(&self.inner.lock().saved, self.policy.as_ref())
    }

    pub fn state(&self) -> UpdateState {
        let (settings, enforced, allowed) = self.effective();
        let blockers = self.blockers();
        let i = self.inner.lock();
        UpdateState {
            phase: i.phase,
            current_version: i.current_version.clone(),
            available_version: i.available_version.clone(),
            release_notes: i.release_notes.clone(),
            release_date: i.release_date.clone(),
            progress: i.progress.clone(),
            error: i.error.clone(),
            unsupported_reason: i.unsupported_reason.clone(),
            last_checked_at: i.last_checked_at,
            settings,
            policy: PolicyView { enforced_mode: enforced, allowed_channels: allowed },
            restart_pending: i.restart_pending,
            blockers,
        }
    }

    pub fn blockers(&self) -> Vec<Blocker> {
        self.probes.iter().map(|(kind, label, probe)| Blocker { kind: *kind, count: probe(), label: *label }).filter(|b| b.count > 0).collect()
    }

    fn emit(&self) {
        (self.listener)(&self.state());
    }

    fn set(&self, f: impl FnOnce(&mut Inner)) {
        f(&mut self.inner.lock());
        self.emit();
    }

    fn audit_meta(&self, extra: Value) -> Value {
        let (settings, _, _) = self.effective();
        let i = self.inner.lock();
        let mut meta = json!({ "currentVersion": i.current_version, "targetVersion": i.available_version, "channel": settings.channel });
        if let (Some(m), Some(e)) = (meta.as_object_mut(), extra.as_object()) {
            m.extend(e.clone());
        }
        meta
    }

    pub async fn check(&self) -> UpdateState {
        let Some(backend) = self.backend.clone() else { return self.state() };
        if matches!(self.inner.lock().phase, "checking" | "downloading" | "downloaded") {
            return self.state();
        }
        self.set(|i| {
            i.phase = "checking";
            i.error = None;
        });
        let channel = self.effective().0.channel;
        match backend.check(&channel).await {
            Ok(Some(available)) => {
                log::info!("update available: {}", available.version);
                self.set(|i| {
                    i.phase = "available";
                    i.available_version = Some(available.version);
                    i.release_notes = plain_release_notes(available.notes.as_deref());
                    i.release_date = available.date;
                    i.error = None;
                });
                if self.effective().0.mode == "automatic" {
                    let me = self.me.clone();
                    tasks::spawn(async move {
                        if let Some(this) = me.upgrade() {
                            this.download().await;
                        }
                    });
                }
            }
            Ok(None) => self.set(|i| {
                i.phase = "not-available";
                i.available_version = None;
                i.release_notes = None;
                i.release_date = None;
            }),
            Err(failure) => self.fail(failure),
        }
        self.set(|i| {
            i.last_checked_at = Some(crate::db::now_ms());
            if i.phase == "checking" {
                i.phase = "idle";
            }
        });
        self.state()
    }

    pub async fn download(&self) -> UpdateState {
        let Some(backend) = self.backend.clone() else { return self.state() };
        {
            let i = self.inner.lock();
            if i.available_version.is_none() || !matches!(i.phase, "available" | "error") {
                return self.state();
            }
        }
        self.set(|i| {
            i.phase = "downloading";
            i.error = None;
            i.progress = Some(Progress { percent: 0.0, transferred: 0.0, total: 0.0, bytes_per_second: 0.0 });
        });
        let (done_tx, done_rx) = tokio::sync::oneshot::channel();
        let me = self.me.clone();
        let handle = tasks::spawn(async move {
            let started = Instant::now();
            let mut transferred = 0u64;
            let mut last_emit = Instant::now().checked_sub(PROGRESS_EMIT_EVERY).unwrap_or_else(Instant::now);
            let progress_me = me.clone();
            let progress: ProgressFn = Box::new(move |chunk, total| {
                transferred += chunk;
                let Some(this) = progress_me.upgrade() else { return };
                let total = total.unwrap_or(0) as f64;
                let secs = started.elapsed().as_secs_f64().max(0.001);
                let percent = if total > 0.0 { (transferred as f64 / total * 100.0).clamp(0.0, 100.0) } else { 0.0 };
                this.inner.lock().progress = Some(Progress { percent, transferred: transferred as f64, total, bytes_per_second: transferred as f64 / secs });
                if last_emit.elapsed() >= PROGRESS_EMIT_EVERY {
                    last_emit = Instant::now();
                    this.emit();
                }
            });
            let result = backend.download(progress).await;
            let _ = done_tx.send(result);
        });
        self.timers.lock().download = Some(handle);
        let result = done_rx.await;
        self.timers.lock().download = None;
        match result {
            Ok(Ok(())) => {
                // The plugin only returns the bytes after the signature check passed.
                self.set(|i| {
                    i.phase = "downloaded";
                    i.progress = None;
                    i.error = None;
                });
                (self.audit)("update.downloaded", "success", self.audit_meta(json!({})));
            }
            Ok(Err(failure)) => self.fail(failure),
            // Cancelled (app exit).
            Err(_) => self.set(|i| {
                i.phase = "available";
                i.progress = None;
            }),
        }
        self.state()
    }

    /// Installs a verified download. Refuses while work is in flight unless `when_idle`, in
    /// which case the restart waits for the blockers to clear.
    pub fn restart(&self, when_idle: bool) -> (bool, Vec<Blocker>, UpdateState) {
        if self.inner.lock().phase != "downloaded" || self.backend.is_none() {
            return (false, vec![], self.state());
        }
        let blockers = self.blockers();
        if blockers.is_empty() {
            self.install("user");
            return (true, blockers, self.state());
        }
        let meta = self.audit_meta(json!({ "blockers": blockers }));
        if when_idle {
            self.schedule_idle_restart();
            (self.audit)("update.install.deferred", "success", meta);
            return (true, blockers, self.state());
        }
        (self.audit)("update.install.blocked", "denied", meta);
        (false, blockers, self.state())
    }

    pub fn cancel_pending_restart(&self) -> UpdateState {
        if let Some(idle) = self.timers.lock().idle.take() {
            idle.abort();
        }
        if self.inner.lock().restart_pending {
            self.set(|i| i.restart_pending = false);
        }
        self.state()
    }

    pub fn update_settings(&self, mode: Option<String>, channel: Option<String>) -> IpcResult<UpdateState> {
        let (previous, enforced, allowed) = self.effective();
        if let (Some(m), Some(e)) = (&mode, &enforced) {
            if m != e {
                return Err(IpcError::unauthorized("Your organization manages the update mode for this workspace."));
            }
        }
        if let Some(c) = &channel {
            if !allowed.contains(c) {
                return Err(IpcError::unauthorized(format!("Your organization does not allow the {c} update channel.")));
            }
        }
        {
            let mut i = self.inner.lock();
            if let Some(m) = mode {
                i.saved.mode = m;
            }
            if let Some(c) = channel {
                i.saved.channel = c;
            }
        }
        self.persist_settings();
        let next = self.effective().0;
        (self.audit)("update.settings.changed", "success", json!({ "from": previous, "to": next }));
        {
            let mut i = self.inner.lock();
            if next.channel != previous.channel && !matches!(i.phase, "downloading" | "downloaded") {
                // A different channel has different metadata; forget what the old one offered.
                i.available_version = None;
                i.release_notes = None;
                i.release_date = None;
                if self.backend.is_some() {
                    i.phase = "idle";
                }
            }
        }
        self.schedule();
        self.emit();
        Ok(self.state())
    }

    /// Stops background checks, a pending idle restart and any download (app exit).
    pub fn dispose(&self) {
        let mut timers = self.timers.lock();
        for handle in [timers.schedule.take(), timers.idle.take(), timers.download.take()].into_iter().flatten() {
            handle.abort();
        }
    }

    // ------------------------------------------------------------------ internals

    fn schedule(&self) {
        if let Some(old) = self.timers.lock().schedule.take() {
            old.abort();
        }
        if self.backend.is_none() || self.effective().0.mode == "manual" {
            return;
        }
        let me = self.me.clone();
        let handle = tasks::spawn(async move {
            tokio::time::sleep(INITIAL_CHECK_DELAY).await;
            loop {
                let Some(this) = me.upgrade() else { return };
                this.check().await;
                drop(this);
                tokio::time::sleep(CHECK_INTERVAL).await;
            }
        });
        self.timers.lock().schedule = Some(handle);
    }

    fn schedule_idle_restart(&self) {
        if let Some(old) = self.timers.lock().idle.take() {
            old.abort();
        }
        self.set(|i| i.restart_pending = true);
        let me = self.me.clone();
        let handle = tasks::spawn(async move {
            loop {
                tokio::time::sleep(IDLE_POLL).await;
                let Some(this) = me.upgrade() else { return };
                if this.inner.lock().phase != "downloaded" {
                    this.timers.lock().idle = None;
                    this.cancel_pending_restart();
                    return;
                }
                if this.blockers().is_empty() {
                    this.timers.lock().idle = None;
                    this.install("idle");
                    return;
                }
            }
        });
        self.timers.lock().idle = Some(handle);
    }

    fn install(&self, trigger: &str) {
        let Some(backend) = self.backend.clone() else { return };
        {
            let mut i = self.inner.lock();
            if i.installing {
                return;
            }
            i.installing = true;
            i.restart_pending = false;
        }
        (self.audit)("update.install.started", "success", self.audit_meta(json!({ "trigger": trigger })));
        self.emit();
        if let Err(failure) = backend.install() {
            self.inner.lock().installing = false;
            self.fail(failure);
        }
    }

    fn fail(&self, failure: Failure) {
        log::error!("update {}: {}", failure.code, failure.message);
        if failure.code == "signature" || failure.code == "integrity" {
            (self.audit)("update.verification.failed", "failure", self.audit_meta(json!({ "reason": failure.code })));
        }
        self.set(|i| {
            i.phase = "error";
            i.progress = None;
            i.error = Some(UpdateErr { code: failure.code, message: failure.message });
        });
    }

    fn persist_settings(&self) {
        let Some(path) = &self.settings_path else { return };
        let saved = self.inner.lock().saved.clone();
        let write = || -> std::io::Result<()> {
            if let Some(dir) = path.parent() {
                std::fs::create_dir_all(dir)?;
            }
            let tmp = path.with_extension("json.tmp");
            std::fs::write(&tmp, serde_json::to_vec_pretty(&saved).unwrap_or_default())?;
            std::fs::rename(&tmp, path)
        };
        if let Err(e) = write() {
            log::warn!("could not save update settings: {e}");
        }
    }
}

fn load_settings(path: Option<&PathBuf>) -> Settings {
    let raw: Value = path.and_then(|p| std::fs::read_to_string(p).ok()).and_then(|s| serde_json::from_str(&s).ok()).unwrap_or(Value::Null);
    let pick = |key: &str, allowed: &[&str], fallback: &str| {
        raw.get(key).and_then(Value::as_str).filter(|v| allowed.contains(v)).unwrap_or(fallback).to_string()
    };
    Settings { mode: pick("mode", &MODES, "ask"), channel: pick("channel", &ALL_CHANNELS, "stable") }
}

// ------------------------------------------------------------------ lifecycle

pub fn service(app: &AppHandle) -> Arc<UpdateService> {
    app.state::<Arc<UpdateService>>().inner().clone()
}

pub fn init(app: &AppHandle) {
    let core = app.state::<Arc<crate::state::Core>>().inner().clone();
    let config = app.config().plugins.0.get("updater").cloned();
    let support = resolve_support(config.as_ref(), !cfg!(debug_assertions), cfg!(windows)).map(|_| {
        let backend: Arc<dyn Backend> = Arc::new(PluginBackend { app: app.clone(), pending: Mutex::new(None), bytes: Mutex::new(None) });
        backend
    });
    let verification = app.clone();
    let agents = app.clone();
    let emitter = app.clone();
    let auditor = app.clone();
    let service = UpdateService::new(UpdateDeps {
        current_version: core.version.clone(),
        support,
        settings_path: Some(core.paths.data_dir.join("update-settings.json")),
        policy: None,
        probes: vec![
            (
                "agent_run",
                "Agent runs in progress",
                Box::new(move || agents.try_state::<Arc<super::agent::runtime::AgentRuntime>>().map(|r| r.active_run_count()).unwrap_or(0)) as Probe,
            ),
            ("git_operation", "Git operations in progress", Box::new(super::git::cli::commands_in_flight) as Probe),
            (
                "verification",
                "Verification running",
                Box::new(move || {
                    verification.try_state::<Arc<super::verification::VerificationService>>().map(|v| v.active_job_count()).unwrap_or(0)
                }) as Probe,
            ),
        ],
        listener: Arc::new(move |state: &UpdateState| {
            if let Err(e) = emitter.emit_to("main", "update:stateChanged", json!({ "state": state })) {
                log::warn!("emit update:stateChanged failed: {e}");
            }
        }),
        audit: Arc::new(move |action: &str, status: &str, metadata: Value| record_audit(&auditor, action, status, metadata)),
    });
    app.manage(service);
}

/// Update audit events belong to the app, not a project: they go into the open workspace's
/// chain when there is one (the audit table is workspace-scoped), and the log otherwise.
fn record_audit(app: &AppHandle, action: &str, status: &str, metadata: Value) {
    use crate::services::audit::{record_quiet, Actor, Record};
    let core = app.state::<Arc<crate::state::Core>>().inner().clone();
    let metadata = crate::services::redact::sanitize_json(&metadata);
    let Some(workspace) = core.workspace.active() else {
        log::info!("update audit: {action} ({status}) {metadata}");
        return;
    };
    let resource = metadata.get("targetVersion").and_then(Value::as_str).unwrap_or("unknown").to_string();
    let actor = if action == "update.install.started" { Actor::user(&core.policy_session.read().user_id) } else { Actor::system() };
    record_quiet(
        &core.db,
        Record {
            workspace_id: &workspace.workspace_id,
            category: "deployment",
            action,
            actor,
            status,
            resource_id: Some(&resource),
            resource_type: Some("desktop_update"),
            metadata,
        },
    );
}

pub fn shutdown(app: &AppHandle) {
    if let Some(s) = app.try_state::<Arc<UpdateService>>() {
        s.dispose();
    }
}

// ------------------------------------------------------------------ channels

#[derive(Serialize)]
struct StateResponse {
    state: UpdateState,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct RestartRequest {
    when_idle: Option<bool>,
}

#[derive(Serialize)]
struct RestartResponse {
    accepted: bool,
    blockers: Vec<Blocker>,
    state: UpdateState,
}

#[derive(Deserialize, Default)]
struct SettingsRequest {
    mode: Option<String>,
    channel: Option<String>,
}

pub fn register(r: &mut Registry) {
    r.add("update:getState", |ctx: Ctx, _: NoArgs| async move { Ok(StateResponse { state: service(&ctx.app).state() }) });
    r.add("update:check", |ctx: Ctx, _: NoArgs| async move { Ok(StateResponse { state: service(&ctx.app).check().await }) });
    r.add("update:download", |ctx: Ctx, _: NoArgs| async move { Ok(StateResponse { state: service(&ctx.app).download().await }) });
    r.add("update:restart", |ctx: Ctx, req: RestartRequest| async move {
        let (accepted, blockers, state) = service(&ctx.app).restart(req.when_idle == Some(true));
        Ok(RestartResponse { accepted, blockers, state })
    });
    r.add("update:cancelRestart", |ctx: Ctx, _: NoArgs| async move { Ok(StateResponse { state: service(&ctx.app).cancel_pending_restart() }) });
    r.add("update:updateSettings", |ctx: Ctx, req: SettingsRequest| async move {
        opt_one_of("mode", &req.mode, &MODES)?;
        opt_one_of("channel", &req.channel, &ALL_CHANNELS)?;
        Ok(StateResponse { state: service(&ctx.app).update_settings(req.mode, req.channel)? })
    });
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;

    #[derive(Default)]
    struct FakeBackend {
        available: Mutex<Option<Available>>,
        download_error: Mutex<Option<Failure>>,
        checks: AtomicUsize,
        downloads: AtomicUsize,
        installs: AtomicUsize,
    }

    #[async_trait]
    impl Backend for FakeBackend {
        async fn check(&self, _: &str) -> Result<Option<Available>, Failure> {
            self.checks.fetch_add(1, Ordering::SeqCst);
            Ok(self.available.lock().clone())
        }
        async fn download(&self, mut progress: ProgressFn) -> Result<(), Failure> {
            self.downloads.fetch_add(1, Ordering::SeqCst);
            progress(425, Some(1000));
            match self.download_error.lock().clone() {
                Some(f) => Err(f),
                None => Ok(()),
            }
        }
        fn install(&self) -> Result<(), Failure> {
            self.installs.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }
    }

    struct Fx {
        service: Arc<UpdateService>,
        backend: Arc<FakeBackend>,
        busy: Arc<AtomicUsize>,
        audits: Arc<Mutex<Vec<String>>>,
        path: PathBuf,
    }

    fn fx(mode: &str, policy: Option<Policy>) -> Fx {
        let dir = std::env::temp_dir().join(format!("conflux-update-{}", uuid::Uuid::new_v4()));
        let path = dir.join("update-settings.json");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(&path, json!({ "mode": mode, "channel": "stable" }).to_string()).unwrap();
        let backend = Arc::new(FakeBackend::default());
        *backend.available.lock() = Some(Available { version: "1.1.0".into(), notes: Some("<p>New <b>stuff</b></p><script>alert(1)</script>".into()), date: None });
        let busy = Arc::new(AtomicUsize::new(0));
        let audits = Arc::new(Mutex::new(Vec::new()));
        let (b, a) = (busy.clone(), audits.clone());
        let service = UpdateService::new(UpdateDeps {
            current_version: "1.0.0".into(),
            support: Ok(backend.clone()),
            settings_path: Some(path.clone()),
            policy,
            probes: vec![("git_operation", "Git operations in progress", Box::new(move || b.load(Ordering::SeqCst)) as Probe)],
            listener: Arc::new(|_| {}),
            audit: Arc::new(move |action, _, _| a.lock().push(action.to_string())),
        });
        Fx { service, backend, busy, audits, path }
    }

    #[test]
    fn refuses_builds_without_an_endpoint_and_key_or_with_dangerous_options() {
        assert_eq!(resolve_support(None, true, true).unwrap_err(), NOT_CONFIGURED);
        assert_eq!(resolve_support(Some(&json!({ "pubkey": "", "endpoints": [] })), true, true).unwrap_err(), NOT_CONFIGURED);
        assert_eq!(resolve_support(Some(&json!({ "pubkey": "key", "endpoints": [] })), true, true).unwrap_err(), NOT_CONFIGURED);
        let configured = json!({ "pubkey": "key", "endpoints": ["https://releases.example/{{target}}"] });
        assert!(resolve_support(Some(&configured), true, true).is_ok());
        assert!(resolve_support(Some(&configured), false, true).unwrap_err().starts_with("Development build"));
        assert!(resolve_support(None, false, true).unwrap_err().starts_with("Development build"));
        let mut insecure = configured.clone();
        insecure["dangerousInsecureTransportProtocol"] = json!(true);
        assert!(resolve_support(Some(&insecure), true, true).is_err());
    }

    #[tokio::test]
    async fn an_unconfigured_build_reports_why_and_never_checks() {
        let service = UpdateService::new(UpdateDeps {
            current_version: "1.0.0".into(),
            support: Err(NOT_CONFIGURED.into()),
            settings_path: None,
            policy: None,
            probes: vec![],
            listener: Arc::new(|_| {}),
            audit: Arc::new(|_, _, _| {}),
        });
        let state = service.check().await;
        assert_eq!((state.phase, state.unsupported_reason.as_deref()), ("unsupported", Some(NOT_CONFIGURED)));
        assert_eq!(service.download().await.phase, "unsupported");
        assert!(!service.restart(false).0);
    }

    #[tokio::test]
    async fn asks_before_downloading_and_strips_release_note_markup() {
        let f = fx("ask", None);
        let state = f.service.check().await;
        assert_eq!((state.phase, state.available_version.as_deref()), ("available", Some("1.1.0")));
        assert_eq!(state.release_notes.as_deref(), Some("New stuff"));
        assert!(state.last_checked_at.is_some());
        assert_eq!(f.backend.downloads.load(Ordering::SeqCst), 0);
        f.service.dispose();
    }

    #[tokio::test]
    async fn downloads_then_restarts_only_when_idle() {
        let f = fx("ask", None);
        f.service.check().await;
        let state = f.service.download().await;
        assert_eq!((state.phase, state.progress.is_none()), ("downloaded", true));
        assert!(f.audits.lock().contains(&"update.downloaded".to_string()));

        f.busy.store(2, Ordering::SeqCst);
        let (accepted, blockers, _) = f.service.restart(false);
        assert!(!accepted);
        assert_eq!(blockers, vec![Blocker { kind: "git_operation", count: 2, label: "Git operations in progress" }]);
        assert_eq!(f.backend.installs.load(Ordering::SeqCst), 0);

        let (accepted, _, state) = f.service.restart(true);
        assert!(accepted && state.restart_pending);
        assert!(!f.service.cancel_pending_restart().restart_pending);

        f.busy.store(0, Ordering::SeqCst);
        assert!(f.service.restart(false).0);
        assert_eq!(f.backend.installs.load(Ordering::SeqCst), 1);
        assert!(f.audits.lock().contains(&"update.install.started".to_string()));
        f.service.dispose();
    }

    #[tokio::test]
    async fn discards_an_update_whose_signature_does_not_verify() {
        let f = fx("ask", None);
        *f.backend.download_error.lock() = Some(Failure { code: "signature", message: "not signed".into() });
        f.service.check().await;
        let state = f.service.download().await;
        assert_eq!(state.phase, "error");
        assert_eq!(state.error.unwrap().code, "signature");
        assert!(f.audits.lock().contains(&"update.verification.failed".to_string()));
        assert!(!f.service.restart(false).0, "nothing to install");
        f.service.dispose();
    }

    #[tokio::test]
    async fn persists_settings_and_enforces_policy() {
        let f = fx("manual", None);
        let state = f.service.update_settings(None, Some("beta".into())).unwrap();
        assert_eq!(state.settings, Settings { mode: "manual".into(), channel: "beta".into() });
        let saved: Value = serde_json::from_str(&std::fs::read_to_string(&f.path).unwrap()).unwrap();
        assert_eq!(saved["channel"], "beta");
        std::fs::write(&f.path, "{ corrupt").unwrap();
        assert_eq!(load_settings(Some(&f.path)), Settings::default());

        let policy = Policy { enforced_mode: Some("automatic".into()), allowed_channels: vec!["stable".into()] };
        let g = fx("ask", Some(policy));
        assert_eq!(g.service.state().settings.mode, "automatic");
        assert_eq!(g.service.update_settings(Some("manual".into()), None).unwrap_err().code, "UNAUTHORIZED");
        assert_eq!(g.service.update_settings(None, Some("nightly".into())).unwrap_err().code, "UNAUTHORIZED");
        f.service.dispose();
        g.service.dispose();
    }
}
