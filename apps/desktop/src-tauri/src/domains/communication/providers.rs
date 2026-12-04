//! Slack / Microsoft Teams / generic webhook notification providers (port of
//! `communication/slackProvider.ts`, `teamsProvider.ts`, `webhookProvider.ts`,
//! `communicationProviderRegistry.ts`).
//!
//! Webhook URLs are credentials (the path is the secret): they are only ever the request
//! target, never part of an error message or a log line. Every user-visible text is redacted
//! before it leaves the machine, and destinations are SSRF-checked on every send.

use serde::Serialize;
use serde_json::{json, Value};

use crate::domains::checks::truncate_chars;
use crate::domains::integrations::{safe_body, HttpRequest, Target, Transport};
use crate::services::redact::redact;
use crate::services::ssrf;

pub const PROVIDERS: [&str; 3] = ["slack", "teams", "webhook"];
pub const EVENT_TYPES: [&str; 5] = ["approval_required", "verification_failed", "verification_passed", "agent_completed", "agent_failed"];
pub const SEVERITIES: [&str; 4] = ["critical", "high", "medium", "low"];

/// Outbound webhooks are user-supplied endpoints: strict SSRF rules (no loopback).
pub const WEBHOOK_TARGET: Target = Target::User(ssrf::Options::STRICT);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProviderKind {
    Slack,
    Teams,
    Webhook,
}

impl ProviderKind {
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "slack" => Some(Self::Slack),
            "teams" => Some(Self::Teams),
            "webhook" => Some(Self::Webhook),
            _ => None,
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Slack => "Slack",
            Self::Teams => "Teams",
            Self::Webhook => "Webhook",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct NotificationField {
    pub label: String,
    pub value: String,
}

/// `NotificationPayload`; field order and omission match `JSON.stringify` of the TS object
/// (it is stored verbatim as `payloadJson`).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationPayload {
    pub event_type: String,
    pub workspace_name: String,
    pub title: String,
    pub description: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub severity: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fields: Option<Vec<NotificationField>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub action_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timestamp: Option<i64>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct SendResult {
    pub ok: bool,
    pub status_code: Option<u16>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct TestResult {
    pub ok: bool,
    pub message: Option<String>,
}

/// `new Date(ms).toUTCString()`.
pub fn utc_string(ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(ms)
        .unwrap_or_else(chrono::Utc::now)
        .format("%a, %d %b %Y %H:%M:%S GMT")
        .to_string()
}

fn timestamp_text(payload: &NotificationPayload) -> String {
    utc_string(payload.timestamp.filter(|t| *t != 0).unwrap_or_else(crate::db::now_ms))
}

fn slack_header(event_type: &str) -> &'static str {
    match event_type {
        "approval_required" => "⚠️  APPROVAL REQUIRED",
        "verification_failed" => "❌  VERIFICATION FAILED",
        "verification_passed" => "✅  VERIFICATION PASSED",
        "agent_completed" => "🎉  AGENT COMPLETED",
        "agent_failed" => "💥  AGENT FAILED",
        _ => "📢  CONFLUX NOTIFICATION",
    }
}

fn teams_header(event_type: &str) -> &'static str {
    match event_type {
        "approval_required" => "⚠️ APPROVAL REQUIRED",
        "verification_failed" => "❌ VERIFICATION FAILED",
        "verification_passed" => "✅ VERIFICATION PASSED",
        "agent_completed" => "🎉 AGENT COMPLETED",
        "agent_failed" => "💥 AGENT FAILED",
        _ => "CONFLUX NOTIFICATION",
    }
}

/// Slack Block Kit message (`SlackProvider.formatBlockKit`).
pub fn format_block_kit(payload: &NotificationPayload) -> Value {
    let title = redact(&payload.title);
    let description = redact(&payload.description);
    let workspace = redact(&payload.workspace_name);
    let header = slack_header(&payload.event_type);

    let mut blocks = vec![
        json!({ "type": "header", "text": { "type": "plain_text", "text": truncate_chars(header, 150), "emoji": true } }),
        json!({ "type": "section", "text": { "type": "mrkdwn", "text": truncate_chars(&format!("*{title}*\n{description}"), 3000) } }),
    ];

    let mut fields = vec![
        json!({ "type": "mrkdwn", "text": format!("*Workspace:*\n{workspace}") }),
        json!({ "type": "mrkdwn", "text": format!("*Event:*\n`{}`", payload.event_type) }),
    ];
    if let Some(severity) = payload.severity.as_deref().filter(|s| !s.is_empty()) {
        fields.push(json!({ "type": "mrkdwn", "text": format!("*Severity:*\n{}", severity.to_uppercase()) }));
    }
    for field in payload.fields.iter().flatten() {
        if fields.len() >= 10 {
            break;
        }
        let text = format!("*{}:*\n{}", redact(&field.label), redact(&field.value));
        fields.push(json!({ "type": "mrkdwn", "text": truncate_chars(&text, 2000) }));
    }
    blocks.push(json!({ "type": "section", "fields": fields }));

    if let Some(url) = payload.action_url.as_deref().filter(|u| !u.is_empty()) {
        blocks.push(json!({
            "type": "actions",
            "elements": [{
                "type": "button",
                "text": { "type": "plain_text", "text": "View in Conflux ↗", "emoji": true },
                "url": url,
                "action_id": "open_conflux_action",
            }],
        }));
    }

    blocks.push(json!({
        "type": "context",
        "elements": [{ "type": "mrkdwn", "text": format!("Conflux Dispatcher • {}", timestamp_text(payload)) }],
    }));

    json!({ "text": format!("{header}: {title}"), "blocks": blocks })
}

/// Microsoft Teams Adaptive Card (`TeamsProvider.formatAdaptiveCard`).
pub fn format_adaptive_card(payload: &NotificationPayload) -> Value {
    let title = redact(&payload.title);
    let description = redact(&payload.description);
    let workspace = redact(&payload.workspace_name);
    let attention = matches!(payload.event_type.as_str(), "approval_required" | "verification_failed" | "agent_failed");

    let mut facts = vec![json!({ "title": "Workspace", "value": workspace }), json!({ "title": "Event Type", "value": payload.event_type })];
    if let Some(severity) = payload.severity.as_deref().filter(|s| !s.is_empty()) {
        facts.push(json!({ "title": "Severity", "value": severity.to_uppercase() }));
    }
    for field in payload.fields.iter().flatten() {
        facts.push(json!({ "title": redact(&field.label), "value": redact(&field.value) }));
    }
    facts.push(json!({ "title": "Timestamp", "value": timestamp_text(payload) }));

    let body = json!([
        {
            "type": "Container",
            "items": [
                { "type": "TextBlock", "size": "Medium", "weight": "Bolder", "color": if attention { "Attention" } else { "Good" }, "text": teams_header(&payload.event_type) },
                { "type": "TextBlock", "size": "Large", "weight": "Bolder", "text": title, "wrap": true },
                { "type": "TextBlock", "text": description, "wrap": true, "spacing": "Medium" },
            ],
        },
        { "type": "FactSet", "facts": facts },
    ]);

    let mut content = json!({
        "$schema": "http://adaptivecards.io/schemas/adaptive-card.json",
        "type": "AdaptiveCard",
        "version": "1.4",
        "body": body,
    });
    if let Some(url) = payload.action_url.as_deref().filter(|u| !u.is_empty()) {
        content["actions"] = json!([{ "type": "Action.OpenUrl", "title": "View in Conflux ↗", "url": url }]);
    }

    json!({
        "type": "message",
        "attachments": [{ "contentType": "application/vnd.microsoft.card.adaptive", "contentUrl": null, "content": content }],
    })
}

/// Generic webhook body (`GenericWebhookProvider.sendNotification`): the sanitized payload.
pub fn format_webhook(payload: &NotificationPayload) -> Value {
    let sanitized = NotificationPayload {
        event_type: payload.event_type.clone(),
        workspace_name: redact(&payload.workspace_name),
        title: redact(&payload.title),
        description: redact(&payload.description),
        severity: payload.severity.clone(),
        fields: payload
            .fields
            .as_ref()
            .map(|fs| fs.iter().map(|f| NotificationField { label: redact(&f.label), value: redact(&f.value) }).collect()),
        action_url: payload.action_url.clone(),
        timestamp: Some(payload.timestamp.filter(|t| *t != 0).unwrap_or_else(crate::db::now_ms)),
    };
    serde_json::to_value(sanitized).unwrap_or(Value::Null)
}

impl ProviderKind {
    pub fn format(self, payload: &NotificationPayload) -> Value {
        match self {
            Self::Slack => format_block_kit(payload),
            Self::Teams => format_adaptive_card(payload),
            Self::Webhook => format_webhook(payload),
        }
    }

    /// POSTs the formatted payload. Never fails: errors come back in the result.
    pub async fn send_notification(self, transport: &dyn Transport, webhook_url: &str, payload: &NotificationPayload) -> SendResult {
        let mut req = HttpRequest::post(webhook_url, WEBHOOK_TARGET)
            .json(&self.format(payload))
            .header("Accept", "application/json, text/plain");
        if self == Self::Webhook {
            req = req.header("User-Agent", "Conflux-Webhook-Dispatcher/1.0");
        }
        match transport.send(req).await {
            Ok(res) if res.ok() => SendResult { ok: true, status_code: Some(res.status), error: None },
            Ok(res) => {
                let prefix = match self {
                    Self::Slack => "Slack responded with",
                    Self::Teams => "Teams responded with",
                    Self::Webhook => "Webhook returned",
                };
                let text = if res.body.trim().is_empty() { "Unknown HTTP error".to_string() } else { safe_body(&res.body) };
                SendResult { ok: false, status_code: Some(res.status), error: Some(format!("{prefix} HTTP {}: {text}", res.status)) }
            }
            Err(message) => SendResult { ok: false, status_code: None, error: Some(message) },
        }
    }

    /// Sends a low-severity test notification.
    pub async fn test_connection(self, transport: &dyn Transport, webhook_url: &str) -> TestResult {
        let field = |label: &str, value: String| NotificationField { label: label.into(), value };
        let (title, description, fields) = match self {
            Self::Slack => (
                "Conflux Slack Connection Test",
                "Webhook connectivity has been verified successfully from Conflux Desktop.",
                Some(vec![field("Status", "Verified".into()), field("Timestamp", crate::domains::integrations::now_iso())]),
            ),
            Self::Teams => (
                "Conflux Microsoft Teams Connection Test",
                "Adaptive Card connectivity verified successfully from Conflux Desktop.",
                Some(vec![field("Status", "Verified".into()), field("Provider", "Microsoft Teams".into())]),
            ),
            Self::Webhook => ("Conflux Webhook Ping Test", "Generic webhook connectivity verified successfully from Conflux Desktop.", None),
        };
        let payload = NotificationPayload {
            event_type: "verification_passed".into(),
            workspace_name: "Test Workspace".into(),
            title: title.into(),
            description: description.into(),
            severity: Some("low".into()),
            fields,
            action_url: None,
            timestamp: Some(crate::db::now_ms()),
        };
        let result = self.send_notification(transport, webhook_url, &payload).await;
        if result.ok {
            let message = match self {
                Self::Slack => "Slack webhook verified successfully!",
                Self::Teams => "Teams webhook verified successfully!",
                Self::Webhook => "Webhook endpoint verified successfully!",
            };
            return TestResult { ok: true, message: Some(message.into()) };
        }
        let fallback = match self {
            Self::Webhook => "Failed to reach webhook endpoint".to_string(),
            other => format!("Failed to reach {} webhook", other.label()),
        };
        TestResult { ok: false, message: Some(result.error.filter(|e| !e.is_empty()).unwrap_or(fallback)) }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domains::integrations::MockTransport;

    fn payload() -> NotificationPayload {
        NotificationPayload {
            event_type: "approval_required".into(),
            workspace_name: "Workspace Alpha".into(),
            title: "Agent wants to run cmd with ghp_abcdefghijklmnopqrstuvwxyz0123456789AB".into(),
            description: "Destructive file deletion requested".into(),
            severity: Some("high".into()),
            fields: Some(vec![
                NotificationField { label: "Tool".into(), value: "execute_command".into() },
                NotificationField { label: "Agent".into(), value: "backend-agent-1".into() },
            ]),
            action_url: Some("conflux://workspaces/alpha/approvals".into()),
            timestamp: Some(1_725_800_000_000),
        }
    }

    #[test]
    fn formats_slack_block_kit_and_redacts_secrets() {
        let formatted = format_block_kit(&payload());
        assert!(formatted["text"].as_str().unwrap().contains("APPROVAL REQUIRED"));
        let blocks = formatted["blocks"].as_array().unwrap();
        assert_eq!(blocks.len(), 5);
        assert_eq!(blocks[0]["type"], "header");
        let section = blocks[1]["text"]["text"].as_str().unwrap();
        assert!(!section.contains("ghp_") && section.contains("[REDACTED:GITHUB_TOKEN]"), "{section}");
        assert!(!formatted.to_string().contains("ghp_"));
        let fields: Vec<&str> = blocks[2]["fields"].as_array().unwrap().iter().map(|f| f["text"].as_str().unwrap()).collect();
        assert_eq!(fields[0], "*Workspace:*\nWorkspace Alpha");
        assert_eq!(fields[1], "*Event:*\n`approval_required`");
        assert!(fields.iter().any(|f| f.contains("HIGH")));
        assert!(fields.iter().any(|f| f.contains("execute_command")));
        assert_eq!(blocks[3]["type"], "actions");
        assert_eq!(blocks[3]["elements"][0]["url"], "conflux://workspaces/alpha/approvals");
        assert_eq!(blocks[4]["elements"][0]["text"], "Conflux Dispatcher • Sun, 08 Sep 2024 12:53:20 GMT");
    }

    #[test]
    fn slack_caps_fields_at_ten() {
        let mut p = payload();
        p.fields = Some((0..20).map(|i| NotificationField { label: format!("L{i}"), value: "v".into() }).collect());
        p.action_url = None;
        let formatted = format_block_kit(&p);
        let blocks = formatted["blocks"].as_array().unwrap();
        assert_eq!(blocks[2]["fields"].as_array().unwrap().len(), 10);
        assert!(blocks.iter().all(|b| b["type"] != "actions"));
    }

    #[test]
    fn formats_teams_adaptive_card() {
        let mut p = payload();
        p.event_type = "verification_failed".into();
        p.severity = Some("critical".into());
        let formatted = format_adaptive_card(&p);
        assert_eq!(formatted["type"], "message");
        let attachment = &formatted["attachments"][0];
        assert_eq!(attachment["contentType"], "application/vnd.microsoft.card.adaptive");
        assert!(attachment["contentUrl"].is_null());
        let card = &attachment["content"];
        assert_eq!(card["version"], "1.4");
        let items = &card["body"][0]["items"];
        assert_eq!(items[0]["color"], "Attention");
        assert!(items[0]["text"].as_str().unwrap().contains("VERIFICATION FAILED"));
        assert!(items[1]["text"].as_str().unwrap().contains("[REDACTED:GITHUB_TOKEN]"));
        let facts = card["body"][1]["facts"].as_array().unwrap();
        assert!(facts.iter().any(|f| f["title"] == "Severity" && f["value"] == "CRITICAL"));
        assert!(facts.iter().any(|f| f["title"] == "Tool" && f["value"] == "execute_command"));
        assert_eq!(facts.last().unwrap()["value"], "Sun, 08 Sep 2024 12:53:20 GMT");
        assert_eq!(card["actions"][0]["url"], "conflux://workspaces/alpha/approvals");

        p.event_type = "agent_completed".into();
        p.action_url = None;
        let ok = format_adaptive_card(&p);
        assert_eq!(ok["attachments"][0]["content"]["body"][0]["items"][0]["color"], "Good");
        assert!(ok["attachments"][0]["content"].get("actions").is_none());
    }

    #[test]
    fn formats_generic_webhook_payload_in_ts_key_order() {
        let mut p = payload();
        p.fields = None;
        let body = format_webhook(&p).to_string();
        assert!(!body.contains("ghp_"));
        let sanitized: NotificationPayload = NotificationPayload { title: redact(&p.title), ..p.clone() };
        assert_eq!(serde_json::to_value(&sanitized).unwrap(), format_webhook(&p));
        let ordered = serde_json::to_string(&sanitized).unwrap();
        assert!(ordered.starts_with(r#"{"eventType":"approval_required","workspaceName":"Workspace Alpha","title":"#), "{ordered}");
        assert!(!ordered.contains("\"fields\""), "absent fields are omitted");
    }

    #[tokio::test]
    async fn sends_with_post_json_and_reports_http_errors_without_the_url() {
        let url = "https://hooks.slack.com/services/T00/B00/SECRETPATH";
        let t = MockTransport::new().reply_text(200, "ok").reply_text(404, "channel_not_found token=xoxb-1234567890-1234567890-abcdefghijklmnopqrstuvwx");
        let ok = ProviderKind::Slack.send_notification(&t, url, &payload()).await;
        assert_eq!(ok, SendResult { ok: true, status_code: Some(200), error: None });
        let calls = t.requests();
        assert_eq!(calls[0].method.as_str(), "POST");
        assert_eq!(calls[0].url, url);
        assert_eq!(calls[0].header_value("content-type"), Some("application/json"));
        assert!(calls[0].body.as_deref().unwrap().contains("\"blocks\""));

        let failed = ProviderKind::Slack.send_notification(&t, url, &payload()).await;
        assert_eq!(failed.status_code, Some(404));
        let error = failed.error.unwrap();
        assert!(error.starts_with("Slack responded with HTTP 404: channel_not_found"), "{error}");
        assert!(!error.contains("SECRETPATH") && !error.contains("xoxb-"), "{error}");
    }

    #[tokio::test]
    async fn webhook_sets_user_agent_and_test_connection_messages() {
        let t = MockTransport::new().reply(204, Value::Null).reply_text(500, "");
        let ok = ProviderKind::Webhook.test_connection(&t, "https://example.com/hook").await;
        assert_eq!(ok, TestResult { ok: true, message: Some("Webhook endpoint verified successfully!".into()) });
        let req = &t.requests()[0];
        assert_eq!(req.header_value("user-agent"), Some("Conflux-Webhook-Dispatcher/1.0"));
        let body: Value = serde_json::from_str(req.body.as_deref().unwrap()).unwrap();
        assert_eq!(body["title"], "Conflux Webhook Ping Test");
        assert_eq!(body["severity"], "low");

        let failed = ProviderKind::Teams.test_connection(&t, "https://example.webhook.office.com/x").await;
        assert_eq!(failed.message.as_deref(), Some("Teams responded with HTTP 500: Unknown HTTP error"));
    }

    #[tokio::test]
    async fn private_destinations_are_blocked_on_send() {
        let t = MockTransport::new();
        for url in ["http://169.254.169.254/latest/meta-data/", "http://localhost:8080/hook", "http://10.0.0.8/hook"] {
            let r = ProviderKind::Webhook.send_notification(&t, url, &payload()).await;
            assert!(!r.ok && r.error.as_deref().unwrap().starts_with("Outbound request blocked"), "{url}");
        }
        assert!(t.requests().is_empty());
    }
}
