//! Team chat (`apps/api/src/chat/chatRoutes.ts`): the people of a shared project talk to each
//! other. `team:listChat` / `team:sendChat`, and the `team:chatChanged` wake signal.
//!
//! People only: nothing here is ever handed to an agent or a model, so a teammate's message is
//! never an instruction to anyone's agent. Server data is untrusted: ids are checked, lists
//! capped, text stripped of control characters and length-limited; the renderer shows it as
//! plain text. What the person writes is secret-redacted before it leaves the device.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::client::{clean_text, valid_id, TeamClient, TeamError, MAX_NAME, MAX_ROWS};
use super::{team_client_for, write_error};
use crate::domains::cloud::store::ServerEvent;
use crate::error::IpcError;
use crate::ipc::{Ctx, Registry};
use crate::services::redact;

/// Server limit on a message (characters).
pub const MAX_CHAT_MESSAGE: usize = 4_000;
/// Messages per page (the server's default).
pub const CHAT_PAGE: u32 = 50;

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ChatAuthor {
    #[serde(default, alias = "user_id")]
    pub user_id: String,
    #[serde(default)]
    pub name: Option<String>,
}

/// One message of the team chat (teammate data).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessage {
    #[serde(alias = "message_id")]
    pub message_id: String,
    #[serde(default)]
    pub author: ChatAuthor,
    #[serde(default)]
    pub body: String,
    #[serde(default, alias = "created_at")]
    pub created_at: String,
}

impl ChatMessage {
    fn clean(mut self) -> Option<Self> {
        if !valid_id(&self.message_id, "cht_") {
            return None;
        }
        self.author.user_id = clean_text(&self.author.user_id, 64, false);
        self.author.name = self.author.name.as_deref().map(|n| clean_text(n, MAX_NAME, false)).filter(|n| !n.is_empty());
        self.body = clean_text(&self.body, MAX_CHAT_MESSAGE, true);
        self.created_at = clean_text(&self.created_at, 40, false);
        (!self.body.trim().is_empty()).then_some(self)
    }
}

/// A page of the conversation, oldest first.
#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ChatPage {
    pub messages: Vec<ChatMessage>,
    pub has_more: bool,
}

/// Parses a page the server sent: malformed rows are dropped, the list is capped.
pub fn parse_page(data: Value) -> Result<ChatPage, TeamError> {
    let messages = match data.get("messages") {
        Some(Value::Array(items)) => items
            .iter()
            .take(MAX_ROWS)
            .filter_map(|v| serde_json::from_value::<ChatMessage>(v.clone()).ok())
            .filter_map(ChatMessage::clean)
            .collect(),
        _ => return Err(TeamError::InvalidResponse("chat")),
    };
    let has_more = data.get("has_more").and_then(Value::as_bool).unwrap_or(false);
    Ok(ChatPage { messages, has_more })
}

impl TeamClient {
    /// The newest page, or the page before `before` (scrolling back).
    pub async fn list_chat(&self, before: Option<&str>, limit: u32) -> Result<ChatPage, TeamError> {
        let limit = limit.clamp(1, 200);
        let mut suffix = format!("/chat?limit={limit}");
        if let Some(b) = before {
            if !valid_id(b, "cht_") {
                return Err(TeamError::InvalidResponse("id"));
            }
            suffix.push_str(&format!("&before={b}"));
        }
        parse_page(self.ok_data("GET", &suffix, None).await?)
    }

    /// Posts a message as the signed-in person (secret-redacted first).
    pub async fn send_chat(&self, text: &str) -> Result<ChatMessage, TeamError> {
        let text = outgoing_chat(text);
        if text.trim().is_empty() {
            return Err(TeamError::Rejected { status: 400, code: "VALIDATION_ERROR".into(), message: "The message is empty.".into() });
        }
        let data = self.ok_data("POST", "/chat", Some(json!({ "body": text }))).await?;
        serde_json::from_value::<ChatMessage>(data).ok().and_then(ChatMessage::clean).ok_or(TeamError::InvalidResponse("chat message"))
    }
}

/// What leaves the device: secrets redacted, control characters stripped, length-limited.
pub fn outgoing_chat(text: &str) -> String {
    clean_text(&redact::redact(text), MAX_CHAT_MESSAGE, true).trim().to_string()
}

/// The `team:chatChanged` payload when a batch of live events has a new chat message.
/// Only a wake signal: the window then asks the server for the messages.
pub fn chat_changed_payload(project_id: &str, events: &[ServerEvent]) -> Option<Value> {
    let ours = events.iter().any(|e| e.event_type == "chat.message" && (e.project_id.is_empty() || e.project_id == project_id));
    (ours && valid_id(project_id, "proj_")).then(|| json!({ "projectId": project_id }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ListRequest {
    project_id: String,
    #[serde(default)]
    before: Option<String>,
    #[serde(default)]
    limit: Option<u32>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SendRequest {
    project_id: String,
    text: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SendResponse {
    message: ChatMessage,
}

pub fn register(r: &mut Registry) {
    r.add("team:listChat", |ctx: Ctx, req: ListRequest| async move {
        let client = team_client_for(&ctx, &req.project_id)?;
        if let Some(b) = req.before.as_deref() {
            if !valid_id(b, "cht_") {
                return Err(IpcError::invalid("Invalid message id."));
            }
        }
        client.list_chat(req.before.as_deref(), req.limit.unwrap_or(CHAT_PAGE)).await.map_err(write_error)
    });
    r.add("team:sendChat", |ctx: Ctx, req: SendRequest| async move {
        let client = team_client_for(&ctx, &req.project_id)?;
        if req.text.trim().is_empty() || req.text.chars().count() > MAX_CHAT_MESSAGE {
            return Err(IpcError::invalid(format!("Write a message of 1 to {MAX_CHAT_MESSAGE} characters.")));
        }
        let message = client.send_chat(&req.text).await.map_err(write_error)?;
        Ok(SendResponse { message })
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event(kind: &str, project: &str) -> ServerEvent {
        ServerEvent { event_id: "evt_01ARZ3NDEKTSV4RRFFQ69G5FAV".into(), project_id: project.into(), sequence: 1, event_type: kind.into(), payload: json!({}) }
    }

    const P: &str = "proj_01ARZ3NDEKTSV4RRFFQ69G5FAV";

    #[test]
    fn a_page_from_the_server_is_cleaned_and_bad_rows_are_dropped() {
        let page = parse_page(json!({
            "messages": [
                { "message_id": "cht_01ARZ3NDEKTSV4RRFFQ69G5FAV", "author": { "user_id": "usr_1", "name": "Bob\u{1b}[31m" }, "body": "hi\u{0007} there\nsecond line", "created_at": "2026-12-04T10:00:00.000Z" },
                { "message_id": "../../etc", "author": { "user_id": "usr_1" }, "body": "bad id" },
                { "message_id": "cht_01ARZ3NDEKTSV4RRFFQ69G5FAW", "author": { "user_id": "usr_2" }, "body": "   " },
                "not an object"
            ],
            "has_more": true
        }))
        .unwrap();
        assert!(page.has_more);
        assert_eq!(page.messages.len(), 1);
        let m = &page.messages[0];
        // The control character is replaced (by a space), never kept.
        assert_eq!(m.body, "hi  there\nsecond line");
        assert!(!m.author.name.as_deref().unwrap().contains('\u{1b}'));
        assert!(parse_page(json!({ "nope": [] })).is_err());
    }

    #[test]
    fn secrets_are_redacted_before_a_message_leaves_the_device() {
        // A dummy key from scripts/scan-secrets.mjs's KNOWN_TEST_PLACEHOLDERS (any other literal
        // key-shaped string fails the secret scan).
        let out = outgoing_chat("  my key is sk-ant-api03-secret-key-value-0123456789abcdef ok  ");
        assert!(!out.contains("sk-ant-api03-secret"), "{out}");
        assert!(out.starts_with("my key is"));
        assert_eq!(outgoing_chat(&"x".repeat(MAX_CHAT_MESSAGE + 10)).chars().count(), MAX_CHAT_MESSAGE);
    }

    #[test]
    fn only_chat_events_of_this_project_wake_the_chat() {
        assert_eq!(chat_changed_payload(P, &[event("chat.message", P)]), Some(json!({ "projectId": P })));
        assert_eq!(chat_changed_payload(P, &[event("task.created", P)]), None);
        assert_eq!(chat_changed_payload(P, &[event("chat.message", "proj_01ARZ3NDEKTSV4RRFFQ69G5FAX")]), None);
        assert_eq!(chat_changed_payload("not-a-project", &[event("chat.message", "")]), None);
    }
}
