//! `audit:*` channels (port of `ipc/handlers/auditHandlers.ts`) over the tamper-evident log
//! in `services::audit`.
//!
//! Reads are scoped to the open workspace (`workspace::require_active`) and need
//! `read:audit`; an event id from another workspace reads as `null`.

use serde::{Deserialize, Serialize};

use super::authz::require_permission;
use super::checks::{int_in, opt_one_of, required};
use super::workspace::require_active;
use crate::error::{IpcError, IpcResult};
use crate::ipc::{Ctx, Registry};
use crate::services::audit::{self, AuditEvent, ChainResult, Filter};

const CATEGORIES: [&str; 8] = ["auth", "policy", "approval", "tool", "git", "deployment", "secret", "agent"];
const ACTOR_TYPES: [&str; 3] = ["user", "agent", "system"];
const STATUSES: [&str; 3] = ["success", "denied", "failure"];

/// `auditQueryFilterSchema` (+ `format` for exports).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FilterRequest {
    workspace_id: String,
    category: Option<String>,
    action: Option<String>,
    actor_type: Option<String>,
    status: Option<String>,
    query: Option<String>,
    from_timestamp: Option<f64>,
    to_timestamp: Option<f64>,
    limit: Option<f64>,
    offset: Option<f64>,
    format: Option<String>,
}

fn parse_filter(req: FilterRequest) -> IpcResult<(Filter, Option<String>)> {
    required("workspaceId", &req.workspace_id)?;
    opt_one_of("category", &req.category, &CATEGORIES)?;
    opt_one_of("actorType", &req.actor_type, &ACTOR_TYPES)?;
    opt_one_of("status", &req.status, &STATUSES)?;
    let ts = |field: &str, v: Option<f64>| v.map(|v| int_in(field, v, Some(0.0), None)).transpose();
    let filter = Filter {
        workspace_id: req.workspace_id,
        category: req.category,
        action: req.action,
        actor_type: req.actor_type,
        status: req.status,
        query: req.query,
        from_timestamp: ts("fromTimestamp", req.from_timestamp)?,
        to_timestamp: ts("toTimestamp", req.to_timestamp)?,
        limit: req.limit.map(|v| int_in("limit", v, Some(1.0), Some(500.0))).transpose()?.map(|v| v as u32),
        offset: req.offset.map(|v| int_in("offset", v, Some(0.0), Some(f64::from(u32::MAX)))).transpose()?.map(|v| v as u32),
    };
    Ok((filter, req.format))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ListResponse {
    events: Vec<AuditEvent>,
    total_count: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GetRequest {
    event_id: String,
}

#[derive(Serialize)]
struct GetResponse {
    event: Option<AuditEvent>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ExportResponse {
    data: String,
    mime_type: &'static str,
    filename: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct VerifyRequest {
    workspace_id: String,
}

fn read_scope(ctx: &Ctx, workspace_id: &str) -> IpcResult<()> {
    require_active(ctx, workspace_id)?;
    let project = ctx.core.workspace.active().map(|w| w.project_id);
    require_permission(&ctx.core, "read:audit", project.as_deref())
}

pub fn register(r: &mut Registry) {
    r.add("audit:listEvents", |ctx: Ctx, req: FilterRequest| async move {
        let (filter, _) = parse_filter(req)?;
        read_scope(&ctx, &filter.workspace_id)?;
        let (events, total_count) = audit::list(&ctx.core.db, &filter)?;
        Ok(ListResponse { events, total_count })
    });

    r.add("audit:getEvent", |ctx: Ctx, req: GetRequest| async move {
        required("eventId", &req.event_id)?;
        let Some(active) = ctx.core.workspace.active() else { return Ok(GetResponse { event: None }) };
        require_permission(&ctx.core, "read:audit", Some(&active.project_id))?;
        let event = audit::get(&ctx.core.db, &req.event_id)?.filter(|e| e.workspace_id == active.workspace_id);
        Ok(GetResponse { event })
    });

    r.add("audit:exportEvents", |ctx: Ctx, req: FilterRequest| async move {
        let (filter, format) = parse_filter(req)?;
        let format = format.ok_or_else(|| IpcError::invalid("format is required."))?;
        if !matches!(format.as_str(), "json" | "csv") {
            return Err(IpcError::invalid("format must be one of: json, csv."));
        }
        read_scope(&ctx, &filter.workspace_id)?;
        let (data, mime_type, filename) = audit::export(&ctx.core.db, &filter, &format)?;
        Ok(ExportResponse { data, mime_type, filename })
    });

    r.add("audit:verifyChain", |ctx: Ctx, req: VerifyRequest| async move {
        required("workspaceId", &req.workspace_id)?;
        read_scope(&ctx, &req.workspace_id)?;
        let result: ChainResult = audit::verify_chain(&ctx.core.db, &req.workspace_id)?;
        Ok(result)
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn parse(v: serde_json::Value) -> IpcResult<(Filter, Option<String>)> {
        parse_filter(serde_json::from_value(v).unwrap())
    }

    #[test]
    fn filter_refinements() {
        let (f, format) = parse(json!({ "workspaceId": "ws", "category": "git", "limit": 500, "offset": 0, "fromTimestamp": 1, "format": "csv" })).unwrap();
        assert_eq!((f.limit, f.offset, f.from_timestamp, format.as_deref()), (Some(500), Some(0), Some(1), Some("csv")));
        for bad in [
            json!({ "workspaceId": "" }),
            json!({ "workspaceId": "ws", "category": "billing" }),
            json!({ "workspaceId": "ws", "actorType": "robot" }),
            json!({ "workspaceId": "ws", "status": "ok" }),
            json!({ "workspaceId": "ws", "limit": 0 }),
            json!({ "workspaceId": "ws", "limit": 501 }),
            json!({ "workspaceId": "ws", "limit": 1.5 }),
            json!({ "workspaceId": "ws", "offset": -1 }),
            json!({ "workspaceId": "ws", "toTimestamp": -5 }),
        ] {
            assert_eq!(parse(bad.clone()).unwrap_err().code, "INVALID_PAYLOAD", "{bad}");
        }
    }
}
