//! `communication:*` channels (port of `ipc/handlers/communicationHandlers.ts` and
//! `communication/**`): Slack / Teams / generic webhook channels and notification dispatch.
//!
//! Other domains notify through [`dispatch_notification`] (awaitable) or [`spawn_dispatch`]
//! (fire-and-forget, the TS `void communicationService.dispatchNotification(...).catch(() => {})`
//! used by the agent runtime, approvals and verification).

pub mod providers;
pub mod service;

#[cfg(test)]
mod tests;

use std::sync::Arc;

use serde::{Deserialize, Serialize};

pub use self::providers::NotificationField;
pub use self::service::{Channel, DispatchLog, DispatchResult, Notification};
use self::providers::{EVENT_TYPES, PROVIDERS, SEVERITIES};
use crate::domains::checks::{int_in, one_of, opt_one_of, required};
use crate::domains::integrations::LiveTransport;
use crate::domains::workspace::require_active;
use crate::error::{IpcError, IpcResult};
use crate::ipc::{Ctx, Registry};
use crate::state::Core;

const CHANNEL_STATUSES: [&str; 3] = ["active", "failing", "disabled"];

/// Sends `n` to the workspace's subscribed channels over the network (see
/// [`service::dispatch_notification`]).
pub async fn dispatch_notification(core: &Core, workspace_id: &str, n: Notification) -> Result<DispatchResult, String> {
    service::dispatch_notification(&core.db, &core.secrets, &LiveTransport, workspace_id, n).await
}

/// Fire-and-forget dispatch: failures are logged (without destinations), never surfaced.
pub fn spawn_dispatch(core: Arc<Core>, workspace_id: String, n: Notification) {
    crate::services::tasks::spawn(async move {
        if let Err(e) = dispatch_notification(&core, &workspace_id, n).await {
            log::warn!("notification dispatch failed: {e}");
        }
    });
}

fn internal(message: String) -> IpcError {
    IpcError::internal(message)
}

fn user_id(ctx: &Ctx) -> String {
    ctx.core.policy_session.read().user_id.clone()
}

fn check_events(events: &[String]) -> IpcResult<()> {
    events.iter().try_for_each(|e| one_of("enabledEvents", e, &EVENT_TYPES))
}

/// URL refusals are request problems; everything else keeps the TS `INTERNAL_ERROR`.
fn service_error(message: String) -> IpcError {
    if message.starts_with("Destination URL is not allowed") { IpcError::invalid(message) } else { internal(message) }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceReq {
    workspace_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateChannelReq {
    workspace_id: String,
    provider: String,
    name: String,
    destination_url: String,
    enabled_events: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateChannelReq {
    workspace_id: String,
    channel_id: String,
    name: Option<String>,
    destination_url: Option<String>,
    enabled_events: Option<Vec<String>>,
    status: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ChannelReq {
    workspace_id: String,
    channel_id: String,
}

#[derive(Debug, Deserialize)]
struct FieldReq {
    label: String,
    value: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DispatchReq {
    workspace_id: String,
    event_type: String,
    title: String,
    description: String,
    severity: Option<String>,
    fields: Option<Vec<FieldReq>>,
    action_url: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListDispatchesReq {
    workspace_id: String,
    channel_id: Option<String>,
    limit: Option<f64>,
}

#[derive(Serialize)]
struct ChannelsResp {
    channels: Vec<Channel>,
}

#[derive(Serialize)]
struct ChannelResp {
    channel: Channel,
}

#[derive(Serialize)]
struct SuccessResp {
    success: bool,
}

#[derive(Serialize)]
struct TestResp {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<String>,
}

#[derive(Serialize)]
struct DispatchesResp {
    dispatches: Vec<DispatchLog>,
}

pub fn register(r: &mut Registry) {
    r.add("communication:listChannels", |ctx: Ctx, req: WorkspaceReq| async move {
        required("workspaceId", &req.workspace_id)?;
        require_active(&ctx, &req.workspace_id)?;
        let channels = service::list_channels(&ctx.core.db, &req.workspace_id).map_err(internal)?;
        Ok(ChannelsResp { channels })
    });

    r.add("communication:createChannel", |ctx: Ctx, req: CreateChannelReq| async move {
        required("workspaceId", &req.workspace_id)?;
        one_of("provider", &req.provider, &PROVIDERS)?;
        required("name", &req.name)?;
        required("destinationUrl", &req.destination_url)?;
        check_events(&req.enabled_events)?;
        require_active(&ctx, &req.workspace_id)?;
        let params = service::CreateParams { provider: req.provider, name: req.name, destination_url: req.destination_url, enabled_events: req.enabled_events };
        let channel = service::create_channel(&ctx.core.db, &ctx.core.secrets, &user_id(&ctx), &req.workspace_id, params).map_err(service_error)?;
        Ok(ChannelResp { channel })
    });

    r.add("communication:updateChannel", |ctx: Ctx, req: UpdateChannelReq| async move {
        required("workspaceId", &req.workspace_id)?;
        required("channelId", &req.channel_id)?;
        if let Some(name) = &req.name {
            required("name", name)?;
        }
        if let Some(url) = &req.destination_url {
            required("destinationUrl", url)?;
        }
        if let Some(events) = &req.enabled_events {
            check_events(events)?;
        }
        opt_one_of("status", &req.status, &CHANNEL_STATUSES)?;
        require_active(&ctx, &req.workspace_id)?;
        let updates = service::UpdateParams { name: req.name, destination_url: req.destination_url, enabled_events: req.enabled_events, status: req.status };
        let channel =
            service::update_channel(&ctx.core.db, &ctx.core.secrets, &user_id(&ctx), &req.workspace_id, &req.channel_id, updates).map_err(service_error)?;
        Ok(ChannelResp { channel })
    });

    r.add("communication:deleteChannel", |ctx: Ctx, req: ChannelReq| async move {
        required("workspaceId", &req.workspace_id)?;
        required("channelId", &req.channel_id)?;
        require_active(&ctx, &req.workspace_id)?;
        let success = service::delete_channel(&ctx.core.db, &ctx.core.secrets, &user_id(&ctx), &req.workspace_id, &req.channel_id).map_err(internal)?;
        Ok(SuccessResp { success })
    });

    r.add("communication:testChannel", |ctx: Ctx, req: ChannelReq| async move {
        required("workspaceId", &req.workspace_id)?;
        required("channelId", &req.channel_id)?;
        require_active(&ctx, &req.workspace_id)?;
        let result = service::test_channel(&ctx.core.db, &ctx.core.secrets, &LiveTransport, &req.workspace_id, &req.channel_id).await.map_err(internal)?;
        Ok(TestResp { ok: result.ok, message: result.message })
    });

    r.add("communication:dispatchNotification", |ctx: Ctx, req: DispatchReq| async move {
        required("workspaceId", &req.workspace_id)?;
        one_of("eventType", &req.event_type, &EVENT_TYPES)?;
        required("title", &req.title)?;
        required("description", &req.description)?;
        opt_one_of("severity", &req.severity, &SEVERITIES)?;
        require_active(&ctx, &req.workspace_id)?;
        let n = Notification {
            event_type: req.event_type,
            title: req.title,
            description: req.description,
            severity: req.severity,
            fields: req.fields.map(|fs| fs.into_iter().map(|f| NotificationField { label: f.label, value: f.value }).collect()),
            action_url: req.action_url,
        };
        dispatch_notification(&ctx.core, &req.workspace_id, n).await.map_err(internal)
    });

    r.add("communication:listDispatches", |ctx: Ctx, req: ListDispatchesReq| async move {
        required("workspaceId", &req.workspace_id)?;
        let limit = match req.limit {
            Some(l) => int_in("limit", l, Some(1.0), None)?,
            None => 50,
        };
        require_active(&ctx, &req.workspace_id)?;
        let channel_id = req.channel_id.as_deref().filter(|c| !c.is_empty());
        let dispatches = service::list_dispatches(&ctx.core.db, &req.workspace_id, channel_id, limit).map_err(internal)?;
        Ok(DispatchesResp { dispatches })
    });
}
