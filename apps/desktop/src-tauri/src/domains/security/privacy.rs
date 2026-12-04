//! Privacy settings and the guards they switch (port of `security/clipboardGuard.ts`,
//! `security/notificationPrivacy.ts`, `security/crashDumpSecurity.ts` retention).
//!
//! The TS kept these settings in memory (reset on every start); here they persist in
//! `<data>/security/privacy.json` so a user's choice survives a restart.

use std::path::PathBuf;

use once_cell::sync::Lazy;
use parking_lot::RwLock;
use regex::Regex;
use serde::{Deserialize, Serialize};

use crate::error::{IpcError, IpcResult};
use crate::services::redact::{has_secrets, redact};

/// Mirrors `securityPrivacySettingsSchema`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct PrivacySettings {
    pub clipboard_protection_enabled: bool,
    pub notification_privacy_enabled: bool,
    pub crash_dump_retention_days: i64,
    /// Always on: child-process environments are always filtered.
    pub env_filtering_enabled: bool,
}

impl Default for PrivacySettings {
    fn default() -> Self {
        Self { clipboard_protection_enabled: true, notification_privacy_enabled: true, crash_dump_retention_days: 7, env_filtering_enabled: true }
    }
}

/// `securityPrivacySettingsSchema.partial()`.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrivacyPatch {
    pub clipboard_protection_enabled: Option<bool>,
    pub notification_privacy_enabled: Option<bool>,
    pub crash_dump_retention_days: Option<f64>,
    /// Accepted for contract parity; filtering cannot be switched off (as in the TS).
    #[allow(dead_code)]
    pub env_filtering_enabled: Option<bool>,
}

pub struct PrivacyStore {
    file: Option<PathBuf>,
    settings: RwLock<PrivacySettings>,
}

impl PrivacyStore {
    pub fn open(dir: PathBuf) -> Self {
        let _ = std::fs::create_dir_all(&dir);
        let file = dir.join("privacy.json");
        let mut settings: PrivacySettings = std::fs::read_to_string(&file).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
        settings.env_filtering_enabled = true;
        if settings.crash_dump_retention_days < 1 {
            settings.crash_dump_retention_days = PrivacySettings::default().crash_dump_retention_days;
        }
        Self { file: Some(file), settings: RwLock::new(settings) }
    }

    pub fn ephemeral() -> Self {
        Self { file: None, settings: RwLock::new(PrivacySettings::default()) }
    }

    pub fn get(&self) -> PrivacySettings {
        self.settings.read().clone()
    }

    /// Validates the whole patch before applying any of it.
    pub fn update(&self, patch: &PrivacyPatch) -> IpcResult<PrivacySettings> {
        let days = match patch.crash_dump_retention_days {
            Some(d) if !d.is_finite() || d.fract() != 0.0 || d < 1.0 => {
                return Err(IpcError::invalid("crashDumpRetentionDays must be a positive integer."));
            }
            Some(d) => Some(d as i64),
            None => None,
        };
        let mut s = self.settings.write();
        if let Some(v) = patch.clipboard_protection_enabled {
            s.clipboard_protection_enabled = v;
        }
        if let Some(v) = patch.notification_privacy_enabled {
            s.notification_privacy_enabled = v;
        }
        if let Some(d) = days {
            s.crash_dump_retention_days = d;
        }
        if let Some(file) = &self.file {
            let tmp = file.with_extension("json.tmp");
            let written = serde_json::to_vec_pretty(&*s).map_err(anyhow::Error::from).and_then(|bytes| {
                std::fs::write(&tmp, bytes)?;
                std::fs::rename(&tmp, file)?;
                Ok(())
            });
            if let Err(e) = written {
                log::error!("privacy settings not persisted: {e}");
            }
        }
        Ok(s.clone())
    }
}

// ------------------------------------------------------------------ clipboard guard

#[derive(Debug, Clone, PartialEq)]
pub struct ClipboardDecision {
    pub allowed: bool,
    pub reason: Option<&'static str>,
}

static SSH_KEY: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"(?i)ssh-(?:rsa|ed25519|dss)\s+[A-Za-z0-9+/=]+|BEGIN\s+(?:OPENSSH|RSA)\s+PRIVATE\s+KEY").expect("valid regex"));

/// Agents may not place credentials, tokens or SSH keys on the clipboard while protection is
/// on; direct user actions are never restricted.
pub fn guard_clipboard_write(protection_enabled: bool, source_is_agent: bool, content: &str) -> ClipboardDecision {
    if !source_is_agent || !protection_enabled {
        return ClipboardDecision { allowed: true, reason: None };
    }
    if has_secrets(content) {
        return ClipboardDecision {
            allowed: false,
            reason: Some("Agent clipboard write blocked: content contains sensitive credentials, tokens, or keys (exfiltration prevention)."),
        };
    }
    if SSH_KEY.is_match(content) {
        return ClipboardDecision { allowed: false, reason: Some("Agent clipboard write blocked: SSH key detected.") };
    }
    ClipboardDecision { allowed: true, reason: None }
}

/// Background clipboard reads are never allowed.
pub fn guard_clipboard_read(is_background: bool) -> ClipboardDecision {
    if is_background {
        return ClipboardDecision { allowed: false, reason: Some("Background clipboard reading is prohibited for privacy protection.") };
    }
    ClipboardDecision { allowed: true, reason: None }
}

// ------------------------------------------------------------------ notification privacy

#[derive(Debug, Clone, PartialEq)]
pub struct SanitizedNotification {
    pub title: String,
    pub body: String,
    pub redacted: bool,
}

static CODE_BLOCK: Lazy<Regex> = Lazy::new(|| Regex::new(r"```[\s\S]*?```").expect("valid regex"));
const MAX_BODY_CHARS: usize = 250;

/// What may appear on a lock screen / notification banner: secrets redacted, fenced code
/// collapsed to `[Code Snippet]`, the body capped at 250 characters.
pub fn sanitize_notification(privacy_enabled: bool, title: &str, body: &str) -> SanitizedNotification {
    if !privacy_enabled {
        return SanitizedNotification { title: title.into(), body: body.into(), redacted: false };
    }
    let mut redacted = false;
    let mut title = title.to_string();
    let mut body = body.to_string();
    if has_secrets(&title) {
        title = redact(&title);
        redacted = true;
    }
    if has_secrets(&body) {
        body = redact(&body);
        redacted = true;
    }
    if CODE_BLOCK.is_match(&body) {
        body = CODE_BLOCK.replace_all(&body, "[Code Snippet]").into_owned();
        redacted = true;
    }
    if body.chars().count() > MAX_BODY_CHARS {
        body = format!("{}...", body.chars().take(MAX_BODY_CHARS - 3).collect::<String>());
    }
    SanitizedNotification { title, body, redacted }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_validate_and_persist() {
        let dir = std::env::temp_dir().join(format!("conflux-privacy-{}", uuid::Uuid::new_v4()));
        let store = PrivacyStore::open(dir.clone());
        assert_eq!(store.get(), PrivacySettings::default());
        let bad = PrivacyPatch { crash_dump_retention_days: Some(0.0), clipboard_protection_enabled: Some(false), ..Default::default() };
        assert_eq!(store.update(&bad).unwrap_err().code, "INVALID_PAYLOAD");
        assert!(store.get().clipboard_protection_enabled, "a rejected patch changes nothing");
        assert!(store.update(&PrivacyPatch { crash_dump_retention_days: Some(2.5), ..Default::default() }).is_err());
        let s = store
            .update(&PrivacyPatch { crash_dump_retention_days: Some(30.0), notification_privacy_enabled: Some(false), env_filtering_enabled: Some(false), ..Default::default() })
            .unwrap();
        assert_eq!((s.crash_dump_retention_days, s.notification_privacy_enabled, s.env_filtering_enabled), (30, false, true));
        let reopened = PrivacyStore::open(dir.clone());
        assert_eq!(reopened.get(), s);
        let json = serde_json::to_value(reopened.get()).unwrap();
        assert_eq!(json["crashDumpRetentionDays"], 30);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn clipboard_guard_blocks_agent_exfiltration() {
        let token = "ghp_1234567890abcdef1234567890abcdef1234";
        assert!(!guard_clipboard_write(true, true, token).allowed);
        assert!(!guard_clipboard_write(true, true, "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI user@host").allowed);
        assert!(guard_clipboard_write(true, false, token).allowed, "user copies are not restricted");
        assert!(guard_clipboard_write(false, true, token).allowed);
        assert!(guard_clipboard_write(true, true, "hello").allowed);
        assert!(!guard_clipboard_read(true).allowed);
    }

    #[test]
    fn notifications_hide_secrets_and_code() {
        let n = sanitize_notification(true, "Deploy", "token ghp_1234567890abcdef1234567890abcdef1234 in ```let x = 1;```");
        assert!(n.redacted);
        assert!(n.body.contains("[REDACTED:GITHUB_TOKEN]") && n.body.contains("[Code Snippet]"));
        let long = sanitize_notification(true, "t", &"é".repeat(400));
        assert_eq!(long.body.chars().count(), 250);
        assert!(long.body.ends_with("..."));
        assert!(!sanitize_notification(true, "t", "plain").redacted);
        assert_eq!(sanitize_notification(false, "t", "ghp_1234567890abcdef1234567890abcdef1234").body, "ghp_1234567890abcdef1234567890abcdef1234");
    }
}
