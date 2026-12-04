//! `security:*` channels (port of `ipc/handlers/securityHandlers.ts` and `security/**`).
//!
//! - Credentials: names and timestamps only ever cross the bridge; values go straight into
//!   the DPAPI store (`Core.secrets`) and are never returned or logged. The renderer may not
//!   overwrite a key some CONFLUX domain owns (integration tokens, webhook URLs) or touch the
//!   reserved `auth.` / `enterprise.` namespaces — otherwise an untrusted renderer could swap a
//!   webhook URL or plant a refresh token.
//! - Privacy settings ([`privacy`]) drive the clipboard guard, notification privacy and the
//!   crash-log retention.
//! - [`prompt_boundary`] is the agent runtime's injection scanner/sanitiser; [`env_filter`] and
//!   [`shell_safety`] guard child processes; [`audit_suite`] backs `security:runAuditSuite`.
//!
//! Credential and privacy changes require `manage:credentials` / `manage:project_settings`
//! and are audited (see [`audit_app_event`]).

pub mod audit_suite;
pub mod env_filter;
pub mod privacy;
pub mod prompt_boundary;
pub mod shell_safety;

use std::collections::{BTreeSet, HashMap};
use std::path::PathBuf;
use std::sync::Arc;

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

use self::privacy::{PrivacyPatch, PrivacySettings, PrivacyStore};
use super::authz::require_permission;
use crate::error::{IpcError, IpcResult};
use crate::ipc::{Ctx, NoArgs, Registry};
use crate::services::audit::{self, Actor};
use crate::services::redact::{detect, redact, sanitize_json};
use crate::services::secrets::KeyItem;
use crate::state::Core;

/// Key prefixes that belong to Rust domains (auth refresh token, enterprise SSO secrets).
pub const RESERVED_KEY_PREFIXES: [&str; 2] = ["auth.", "enterprise."];

/// Keys the user created through `security:setCredential` (the only keys it may overwrite).
pub struct UserKeys {
    file: Option<PathBuf>,
    keys: Mutex<BTreeSet<String>>,
}

impl UserKeys {
    pub fn open(dir: PathBuf) -> Self {
        let file = dir.join("user-credential-keys.json");
        let keys = std::fs::read_to_string(&file).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
        Self { file: Some(file), keys: Mutex::new(keys) }
    }

    pub fn ephemeral() -> Self {
        Self { file: None, keys: Mutex::new(BTreeSet::new()) }
    }

    fn contains(&self, key: &str) -> bool {
        self.keys.lock().contains(key)
    }

    fn set(&self, key: &str, present: bool) {
        let mut keys = self.keys.lock();
        let changed = if present { keys.insert(key.to_string()) } else { keys.remove(key) };
        if let (true, Some(file)) = (changed, &self.file) {
            if let Err(e) = serde_json::to_vec(&*keys).map_err(anyhow::Error::from).and_then(|b| Ok(std::fs::write(file, b)?)) {
                log::error!("credential key list not persisted: {e}");
            }
        }
    }
}

pub struct SecurityState {
    pub privacy: PrivacyStore,
    pub user_keys: UserKeys,
}

impl SecurityState {
    pub fn ephemeral() -> Self {
        Self { privacy: PrivacyStore::ephemeral(), user_keys: UserKeys::ephemeral() }
    }
}

pub fn state(app: &AppHandle) -> Option<Arc<SecurityState>> {
    app.try_state::<Arc<SecurityState>>().map(|s| s.inner().clone())
}

/// Current privacy settings (defaults when the domain is not initialised).
pub fn privacy_settings(app: &AppHandle) -> PrivacySettings {
    state(app).map(|s| s.privacy.get()).unwrap_or_default()
}

pub fn init(app: &AppHandle) {
    let core = app.state::<Arc<Core>>().inner().clone();
    let dir = core.paths.data_dir.join("security");
    let security = Arc::new(SecurityState { privacy: PrivacyStore::open(dir.clone()), user_keys: UserKeys::open(dir) });
    let (pruned, _) = super::telemetry::prune_crash_log(&core.paths.data_dir, security.privacy.get().crash_dump_retention_days);
    if pruned > 0 {
        log::info!("pruned {pruned} crash record(s) past the retention period");
    }
    app.manage(security);
}

/// Audit for app-level (not project) events: the audit table is workspace-scoped, so they
/// join the open workspace's chain, and go to the log when no workspace is open. (The TS
/// wrote them under a `"global"` workspace id, which the foreign key rejects.)
pub fn audit_app_event(core: &Core, category: &str, action: &str, status: &str, resource: Option<(&str, &str)>, metadata: Value) {
    let actor = Actor::user(&core.policy_session.read().user_id);
    let Some(workspace) = core.workspace.active() else {
        log::info!("audit {category}/{action} ({status}) {}", sanitize_json(&metadata));
        return;
    };
    audit::record_quiet(
        &core.db,
        audit::Record {
            workspace_id: &workspace.workspace_id,
            category,
            action,
            actor,
            status,
            resource_id: resource.map(|r| r.0),
            resource_type: resource.map(|r| r.1),
            metadata,
        },
    );
}

// ------------------------------------------------------------------ credentials

fn js_len(s: &str) -> usize {
    s.encode_utf16().count()
}

fn check_reserved(key: &str) -> IpcResult<()> {
    if RESERVED_KEY_PREFIXES.iter().any(|p| key.starts_with(p)) {
        return Err(IpcError::unauthorized("That credential is managed by CONFLUX and cannot be changed here."));
    }
    Ok(())
}

pub fn set_credential(core: &Core, security: &SecurityState, key: &str, value: &str) -> IpcResult<()> {
    let len = js_len(key);
    if !(1..=256).contains(&len) {
        return Err(IpcError::invalid("key must be 1-256 characters."));
    }
    if value.is_empty() {
        return Err(IpcError::invalid("value must not be empty."));
    }
    check_reserved(key)?;
    if core.secrets.has(key) && !security.user_keys.contains(key) {
        return Err(IpcError::conflict("That credential belongs to an integration; update it from the integration's settings."));
    }
    core.secrets.set(key, value).map_err(|e| {
        log::error!("credential store write failed: {e}");
        IpcError::internal("The credential could not be stored.")
    })?;
    security.user_keys.set(key, true);
    audit_app_event(core, "secret", "secret.credential_stored", "success", Some((key, "credential")), json!({}));
    Ok(())
}

pub fn delete_credential(core: &Core, security: &SecurityState, key: &str) -> IpcResult<()> {
    if key.is_empty() {
        return Err(IpcError::invalid("key must not be empty."));
    }
    check_reserved(key)?;
    core.secrets.delete(key).map_err(|e| {
        log::error!("credential store delete failed: {e}");
        IpcError::internal("The credential could not be deleted.")
    })?;
    security.user_keys.set(key, false);
    audit_app_event(core, "secret", "secret.credential_deleted", "success", Some((key, "credential")), json!({}));
    Ok(())
}

// ------------------------------------------------------------------ secret detection

/// `secretDetectionMatchSchema`, with UTF-16 offsets (what the renderer's strings index by).
#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct DetectedSecret {
    secret_type: &'static str,
    masked_preview: String,
    start_index: usize,
    end_index: usize,
    risk_level: &'static str,
}

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct DetectResponse {
    matches: Vec<DetectedSecret>,
    redacted_text: String,
    has_secrets: bool,
}

fn detect_secrets(text: &str) -> DetectResponse {
    let utf16 = |byte: usize| text.get(..byte).map(js_len).unwrap_or(byte);
    let matches: Vec<DetectedSecret> = detect(text)
        .into_iter()
        .map(|m| DetectedSecret {
            secret_type: m.secret_type,
            masked_preview: m.masked_preview,
            start_index: utf16(m.start_index),
            end_index: utf16(m.end_index),
            risk_level: m.risk_level,
        })
        .collect();
    DetectResponse { has_secrets: !matches.is_empty(), redacted_text: redact(text), matches }
}

// ------------------------------------------------------------------ handlers

#[derive(Serialize)]
struct SettingsResponse {
    settings: PrivacySettings,
}

#[derive(Deserialize)]
struct UpdateSettingsRequest {
    settings: PrivacyPatch,
}

#[derive(Deserialize)]
struct DetectRequest {
    text: String,
}

#[derive(Deserialize)]
struct FilterRequest {
    env: HashMap<String, String>,
    strict: Option<bool>,
}

#[derive(Serialize)]
struct KeysResponse {
    keys: Vec<KeyItem>,
}

#[derive(Deserialize)]
struct SetCredentialRequest {
    key: String,
    value: String,
}

#[derive(Deserialize)]
struct KeyRequest {
    key: String,
}

#[derive(Serialize)]
struct CredentialResponse {
    success: bool,
    key: String,
}

#[derive(Serialize)]
struct AuditSuiteResponse {
    report: audit_suite::AuditReport,
}

fn security(ctx: &Ctx) -> IpcResult<Arc<SecurityState>> {
    state(&ctx.app).ok_or_else(|| IpcError::internal("Security settings are not available."))
}

pub fn register(r: &mut Registry) {
    r.add("security:getPrivacySettings", |ctx: Ctx, _: NoArgs| async move { Ok(SettingsResponse { settings: security(&ctx)?.privacy.get() }) });

    r.add("security:updatePrivacySettings", |ctx: Ctx, req: UpdateSettingsRequest| async move {
        require_permission(&ctx.core, "manage:project_settings", None)?;
        let s = security(&ctx)?;
        let settings = s.privacy.update(&req.settings)?;
        audit_app_event(
            &ctx.core,
            "policy",
            "policy.privacy_updated",
            "success",
            None,
            json!({
                "clipboardProtectionEnabled": req.settings.clipboard_protection_enabled,
                "notificationPrivacyEnabled": req.settings.notification_privacy_enabled,
                "crashDumpRetentionDays": req.settings.crash_dump_retention_days,
            }),
        );
        if req.settings.crash_dump_retention_days.is_some() {
            super::telemetry::prune_crash_log(&ctx.core.paths.data_dir, settings.crash_dump_retention_days);
        }
        Ok(SettingsResponse { settings })
    });

    r.add("security:detectSecrets", |_ctx: Ctx, req: DetectRequest| async move { Ok(detect_secrets(&req.text)) });

    r.add("security:filterEnvironment", |_ctx: Ctx, req: FilterRequest| async move {
        Ok(env_filter::filter_environment(&req.env, &[], req.strict.unwrap_or(false)))
    });

    r.add("security:listCredentialKeys", |ctx: Ctx, _: NoArgs| async move { Ok(KeysResponse { keys: ctx.core.secrets.list() }) });

    r.add("security:setCredential", |ctx: Ctx, req: SetCredentialRequest| async move {
        require_permission(&ctx.core, "manage:credentials", None)?;
        set_credential(&ctx.core, security(&ctx)?.as_ref(), &req.key, &req.value)?;
        Ok(CredentialResponse { success: true, key: req.key })
    });

    r.add("security:deleteCredential", |ctx: Ctx, req: KeyRequest| async move {
        require_permission(&ctx.core, "manage:credentials", None)?;
        delete_credential(&ctx.core, security(&ctx)?.as_ref(), &req.key)?;
        Ok(CredentialResponse { success: true, key: req.key })
    });

    r.add("security:runAuditSuite", |ctx: Ctx, _: NoArgs| async move {
        let settings = security(&ctx)?.privacy.get();
        Ok(AuditSuiteResponse { report: audit_suite::run_full_audit(&settings).await })
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domains::authz::tests::core;

    #[test]
    fn credentials_never_echo_values_and_respect_ownership() {
        let core = core();
        let sec = SecurityState::ephemeral();
        set_credential(&core, &sec, "model.anthropic.apiKey", "sk-ant-test-0123456789abcdef").unwrap();
        set_credential(&core, &sec, "model.anthropic.apiKey", "sk-ant-test-rotated-0123456789").unwrap();
        let listed = serde_json::to_string(&core.secrets.list()).unwrap();
        assert!(listed.contains("model.anthropic.apiKey") && !listed.contains("sk-ant"));

        core.secrets.set("comm:url:abc", "https://hooks.example/x").unwrap();
        assert_eq!(set_credential(&core, &sec, "comm:url:abc", "https://evil.example").unwrap_err().code, "CONFLICT");
        assert_eq!(core.secrets.get("comm:url:abc").as_deref(), Some("https://hooks.example/x"));
        assert_eq!(set_credential(&core, &sec, "auth.refreshToken", "planted").unwrap_err().code, "UNAUTHORIZED");
        assert_eq!(delete_credential(&core, &sec, "auth.refreshToken").unwrap_err().code, "UNAUTHORIZED");
        assert_eq!(set_credential(&core, &sec, "", "x").unwrap_err().code, "INVALID_PAYLOAD");
        assert_eq!(set_credential(&core, &sec, &"k".repeat(257), "x").unwrap_err().code, "INVALID_PAYLOAD");
        assert_eq!(set_credential(&core, &sec, "k", "").unwrap_err().code, "INVALID_PAYLOAD");

        delete_credential(&core, &sec, "comm:url:abc").unwrap();
        assert!(!core.secrets.has("comm:url:abc"), "users may revoke an integration credential");
        delete_credential(&core, &sec, "model.anthropic.apiKey").unwrap();
        assert!(!sec.user_keys.contains("model.anthropic.apiKey"));
    }

    #[test]
    fn credential_changes_are_audited_without_values() {
        let core = core();
        core.db
            .with(|c| {
                c.execute("INSERT INTO projects (project_id, organization_id, name, local_updated_at) VALUES ('p', 'local', 'p', 0)", [])?;
                c.execute("INSERT INTO project_workspaces (workspace_id, project_id, local_path, workspace_name, created_at, last_opened_at) VALUES ('ws','p','C:/x','x',0,0)", [])
            })
            .unwrap();
        *core.workspace.active.write() = Some(crate::domains::workspace::WorkspaceRecord {
            workspace_id: "ws".into(),
            project_id: "p".into(),
            local_path: "C:/x".into(),
            workspace_name: "x".into(),
            git_root: None,
            last_opened_at: 0,
        });
        set_credential(&core, &SecurityState::ephemeral(), "deploy.key", "super-secret-value-123").unwrap();
        let (events, total) = audit::list(&core.db, &audit::Filter { workspace_id: "ws".into(), ..Default::default() }).unwrap();
        assert_eq!(total, 1);
        assert_eq!(events[0].action, "secret.credential_stored");
        assert_eq!(events[0].resource_id.as_deref(), Some("deploy.key"));
        assert!(!serde_json::to_string(&events).unwrap().contains("super-secret-value-123"));
    }

    #[test]
    fn detection_reports_utf16_offsets() {
        let text = "é ghp_abcdefghijklmnopqrstuvwxyz0123456789AB";
        let r = detect_secrets(text);
        assert!(r.has_secrets);
        assert_eq!(r.matches[0].start_index, 2, "é is one UTF-16 unit but two UTF-8 bytes");
        assert_eq!(r.matches[0].end_index, 2 + 42);
        assert!(r.redacted_text.contains("[REDACTED:GITHUB_TOKEN]"));
        let json = serde_json::to_value(&r).unwrap();
        assert_eq!(json["matches"][0]["riskLevel"], "critical");
        assert!(!detect_secrets("nothing here").has_secrets);
    }
}
