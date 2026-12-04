//! Project files from a teammate, for a person (docs/plans/multi-device-agents.md, "Project
//! snapshots"): `team:listSnapshots`, `team:publishSnapshot`, `team:importSnapshot`,
//! `team:getSnapshotFile`, and the `team:snapshotProgress` event. "Take theirs" / "keep mine"
//! of a conflicting file are `team:takeTheirs` / `team:keepMine` with the snapshot id.
//!
//! An import runs the changeset apply rules (`apply.rs`) on [`snapshot::to_changeset`]: the
//! project policy (a DENY skips the file), no write under another live agent's claim (fail
//! closed when claims cannot be checked), files that can run code only with the person's
//! explicit confirmation, never under unsaved edits, conflicts kept aside. Recorded per folder
//! (`team_applied_changesets`, keyed by the snapshot id) with the synced base, and audited as the
//! person (`team.snapshot_imported`; `team.snapshot_published`): paths, counts and reasons,
//! never contents.

use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::snapshot::{self, ImportSummary, SnapshotMeta, SyncBase};
use super::client::WithheldFile;
use super::{apply, changeset, linked_workspace, local_apply, team_client_for, to_ipc, ChangeFile, LocalApply, TeamClient, TeamError};
use crate::domains::auth;
use crate::error::IpcError;
use crate::ipc::{Ctx, Registry};

/// Files written per batch of an import (progress is reported between batches).
const WRITE_BATCH: usize = 100;
/// Paths listed per outcome in the audit record (counts are always complete).
const AUDIT_PATHS: usize = 100;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ListRequest {
    project_id: String,
    workspace_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PublishRequest {
    project_id: String,
    workspace_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ImportRequest {
    project_id: String,
    workspace_id: String,
    snapshot_id: String,
    #[serde(default)]
    confirm_exec_sensitive: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FileRequest {
    project_id: String,
    workspace_id: String,
    snapshot_id: String,
    path: String,
}

/// What this folder last got from a teammate.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SyncedView {
    snapshot_id: String,
    up_to_date: bool,
    local: Option<LocalApply>,
    conflicts: Vec<String>,
    needs_confirmation: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SnapshotView {
    #[serde(flatten)]
    meta: SnapshotMeta,
    synced: Option<SyncedView>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ListResponse {
    mine: Option<SnapshotMeta>,
    teammates: Vec<SnapshotView>,
    /// Shareable files in this folder (counted up to 50): how empty it is.
    local_files: u32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PublishResponse {
    snapshot: SnapshotMeta,
    uploaded: u32,
    unchanged: u32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct FileView {
    path: String,
    outcome: &'static str,
    reason: Option<String>,
    exec_sensitive: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ImportResponse {
    snapshot_id: String,
    from: SnapshotMeta,
    summary: ImportSummary,
    files: Vec<FileView>,
    needs_confirmation: Vec<String>,
    withheld: Vec<WithheldFile>,
    local: Option<LocalApply>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct FileResponse {
    path: String,
    /// Their version, kept aside when the file conflicted here.
    theirs: String,
    exec_sensitive: bool,
}

/// `team:takeTheirs` / `team:keepMine` act on a changeset or a snapshot import.
pub(super) fn changeset_or_snapshot(id: &str) -> Result<(), IpcError> {
    if id.starts_with("snp_") { auth::ulid_id("changesetId", id, "snp_") } else { auth::ulid_id("changesetId", id, "chs_") }
}

/// After "take theirs" or "keep mine" on a snapshot's conflict: the file is settled with their
/// version (`theirs`), which becomes its synced base, so the next sync does not ask again
/// unless they change it.
pub(super) fn settle(data_dir: &Path, project_id: &str, workspace_id: &str, id: &str, path: &str, theirs: Option<&str>) {
    let (Some(theirs), true) = (theirs, id.starts_with("snp_")) else { return };
    if let Some(mut base) = SyncBase::find(data_dir, project_id, workspace_id, id) {
        base.set(path, theirs);
        if let Err(e) = base.save() {
            log::warn!("updating the synced base failed: {e}");
        }
    }
}

/// Their kept-aside version of a snapshot's conflicting file (before "keep mine" deletes it).
pub(super) fn kept_text(data_dir: &Path, project_id: &str, id: &str, path: &str) -> Option<String> {
    if !id.starts_with("snp_") {
        return None;
    }
    let path = changeset::safe_path(path)?;
    apply::read_incoming(&apply::incoming_dir(data_dir, project_id, id), &path)
}

fn progress(ctx: &Ctx, project_id: &str, operation: &'static str) -> snapshot::Progress {
    let (ctx, project_id) = (ctx.clone(), project_id.to_string());
    std::sync::Arc::new(move |phase: &'static str, done: usize, total: usize| {
        ctx.emit("team:snapshotProgress", json!({ "projectId": project_id, "operation": operation, "phase": phase, "done": done, "total": total }));
    })
}

fn snapshot_error(e: TeamError) -> IpcError {
    match e {
        TeamError::Rejected { status: 404, .. } => IpcError::not_found("These project files are no longer shared (a newer version replaced them)."),
        TeamError::Rejected { status: 400 | 409 | 413, message, .. } => IpcError::invalid(message),
        TeamError::InvalidResponse(_) => IpcError::internal("The server sent project files that do not match their checksums; nothing was written."),
        other => to_ipc(other),
    }
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> Result<T, IpcError> {
    tokio::task::spawn_blocking(f).await.map_err(|e| IpcError::internal(e.to_string()))
}

fn current_user(ctx: &Ctx) -> String {
    auth::service(&ctx.app).current_user_id().unwrap_or_default()
}

/// `team:listSnapshots`: each teammate's latest shared project files, what this folder last got
/// from them, the person's own, and how many files this folder has.
async fn list(ctx: &Ctx, req: ListRequest) -> Result<ListResponse, IpcError> {
    let client = team_client_for(ctx, &req.project_id)?;
    let ws = linked_workspace(ctx, &req.project_id, &req.workspace_id)?;
    let all = snapshot::latest(&client).await.map_err(to_ipc)?;
    let me = current_user(ctx);
    let root = ws.root();
    let local_files = blocking(move || snapshot::count_files(&root, 50)).await? as u32;
    let mine = all.iter().find(|m| m.author.user_id == me).cloned();
    let mut teammates = Vec::new();
    for meta in all.into_iter().filter(|m| m.author.user_id != me) {
        let base = SyncBase::load(&ctx.core.paths.data_dir, &req.project_id, &ws.workspace_id, &meta.author.user_id);
        let synced = base.last_snapshot().map(|last| {
            let record = changeset::applied_get(&ctx.core.db, &ws.workspace_id, last).ok().flatten();
            let paths = |outcome: &str, reason: Option<&str>| -> Vec<String> {
                record
                    .as_ref()
                    .and_then(|r| r.files.as_array().cloned())
                    .unwrap_or_default()
                    .iter()
                    .filter(|f| f["outcome"] == outcome && reason.map_or(true, |r| f["reason"] == r))
                    .filter_map(|f| f["path"].as_str().map(str::to_string))
                    .take(200)
                    .collect()
            };
            SyncedView {
                snapshot_id: last.to_string(),
                up_to_date: last == meta.snapshot_id,
                local: record.as_ref().map(local_apply),
                conflicts: paths("conflict", None),
                needs_confirmation: paths("skipped", Some("needs_confirmation")),
            }
        });
        teammates.push(SnapshotView { meta, synced });
    }
    Ok(ListResponse { mine, teammates, local_files })
}

/// `team:publishSnapshot`: shares this folder's files with the project ("Share my project
/// files"); publishing again only uploads what changed. Audited as the person (counts and the
/// withheld list, never contents).
async fn publish(ctx: &Ctx, req: PublishRequest) -> Result<PublishResponse, IpcError> {
    let client = team_client_for(ctx, &req.project_id)?;
    let ws = linked_workspace(ctx, &req.project_id, &req.workspace_id)?;
    let result = snapshot::publish_folder(&client, ws.root(), progress(ctx, &req.project_id, "publish")).await;
    let user = current_user(ctx);
    let (status, metadata) = match &result {
        Ok(p) => (
            "success",
            json!({
                "projectId": req.project_id,
                "snapshotId": p.meta.snapshot_id,
                "fileCount": p.meta.file_count,
                "uploaded": p.uploaded,
                "unchanged": p.unchanged,
                "withheld": p.meta.withheld.iter().take(AUDIT_PATHS).map(|w| json!({ "path": w.path, "reason": w.reason })).collect::<Vec<_>>(),
                "withheldCount": p.meta.withheld.len(),
                "byPerson": true,
            }),
        ),
        Err(e) => ("failure", json!({ "projectId": req.project_id, "error": e.reason(), "byPerson": true })),
    };
    crate::services::audit::record_quiet(
        &ctx.core.db,
        crate::services::audit::Record {
            workspace_id: &ws.workspace_id,
            category: "coordination",
            action: "team.snapshot_published",
            actor: crate::services::audit::Actor::user(&user),
            status,
            resource_id: result.as_ref().ok().map(|p| p.meta.snapshot_id.as_str()),
            resource_type: Some("snapshot"),
            metadata,
        },
    );
    let p = result.map_err(snapshot_error)?;
    Ok(PublishResponse { snapshot: p.meta, uploaded: p.uploaded as u32, unchanged: p.unchanged as u32 })
}

/// The project policy for each file that would change this folder (a DENY refuses it), files
/// that can run code held back unless confirmed, and other agents' live claims (a conflict;
/// nothing is written when they cannot be read). Returns the files held back for confirmation.
async fn gate(ctx: &Ctx, client: &TeamClient, workspace_id: &str, root: &Path, id: &str, plans: &mut Vec<apply::FilePlan>, confirm_exec_sensitive: bool) -> Vec<String> {
    let policy = crate::domains::policy::state(&ctx.app);
    for p in plans.iter_mut().filter(|p| p.writes()) {
        let params = json!({ "relativePath": p.path, "snapshotId": id });
        let e = crate::domains::policy::evaluator::evaluate(
            &ctx.core.db,
            &policy.store,
            &crate::domains::policy::evaluator::EvaluationContext {
                workspace_id,
                workspace_path: Some(root),
                agent_id: "human",
                tool_name: crate::domains::agent::tools::TEAM_APPLY_TOOL,
                parameters: &params,
                tool_risk: Some(if p.exec_sensitive { "high" } else { "medium" }),
                task_type: None,
                resource_path: Some(&p.path),
            },
        );
        if e.decision == "DENY" {
            p.refuse("policy");
        }
    }
    let mut needs_confirmation = Vec::new();
    if !confirm_exec_sensitive {
        plans.retain(|p| {
            let wait = p.writes() && p.exec_sensitive;
            if wait {
                needs_confirmation.push(p.path.clone());
            }
            !wait
        });
    }
    if plans.iter().any(apply::FilePlan::writes) {
        match client.active_claims().await {
            Ok(claims) => {
                let held: std::collections::HashSet<String> = claims.iter().map(|c| c.resource_key.to_lowercase()).collect();
                for p in plans.iter_mut().filter(|p| p.writes() && held.contains(&p.path.to_lowercase())) {
                    p.conflict("claimed");
                }
            }
            Err(e) => {
                log::warn!("claims could not be checked before importing project files: {}", e.reason());
                for p in plans.iter_mut().filter(|p| p.writes()) {
                    p.refuse("unconfirmed");
                }
            }
        }
    }
    needs_confirmation
}

/// `team:importSnapshot`: "Get project files from Bob". An exact copy of the files they shared
/// (verified by sha256), never overwriting work here.
async fn import(ctx: &Ctx, req: ImportRequest) -> Result<ImportResponse, IpcError> {
    let client = team_client_for(ctx, &req.project_id)?;
    auth::ulid_id("snapshotId", &req.snapshot_id, "snp_")?;
    let ws = linked_workspace(ctx, &req.project_id, &req.workspace_id)?;
    let root = ws.root();
    let progress = progress(ctx, &req.project_id, "import");
    let (manifest, texts) = snapshot::fetch(&client, &req.snapshot_id, progress.clone()).await.map_err(snapshot_error)?;
    let (data_dir, project, ws_id, author) = (ctx.core.paths.data_dir.clone(), req.project_id.clone(), ws.workspace_id.clone(), manifest.meta.author.user_id.clone());
    let (mut base, cs, mut plans) = {
        let (root, manifest) = (root.clone(), manifest.clone());
        blocking(move || {
            let base = SyncBase::load(&data_dir, &project, &ws_id, &author);
            let cs = snapshot::to_changeset(&root, &manifest, &texts, &base);
            let plans = apply::plan_all(&root, &cs);
            (base, cs, plans)
        })
        .await?
    };
    let needs_confirmation = gate(ctx, &client, &ws.workspace_id, &root, &req.snapshot_id, &mut plans, req.confirm_exec_sensitive).await;
    let dir = apply::incoming_dir(&ctx.core.paths.data_dir, &req.project_id, &req.snapshot_id);
    // Files that can run code wait for the person: their version is kept aside for the review.
    keep_for_review(&dir, &cs, &needs_confirmation);
    let total = plans.len();
    let mut results = Vec::with_capacity(total);
    progress("writing", 0, total);
    let mut rest = plans;
    while !rest.is_empty() {
        let batch: Vec<apply::FilePlan> = rest.drain(..rest.len().min(WRITE_BATCH)).collect();
        let (root, dir, core, ws_id) = (root.clone(), dir.clone(), ctx.core.clone(), ws.workspace_id.clone());
        // Files with unsaved edits are local edits: never written under (asked at each write).
        results.extend(blocking(move || apply::execute_guarded(&root, &dir, batch, &|p, text| core.workspace.blocks_write(&ws_id, p, text))).await?);
        progress("writing", results.len(), total);
    }
    let summary = snapshot::summarize(&results, &needs_confirmation);
    let mut files: Vec<ChangeFile> = results.iter().map(|r| ChangeFile { path: r.path.clone(), outcome: r.outcome, reason: r.reason.map(str::to_string) }).collect();
    files.extend(needs_confirmation.iter().map(|p| ChangeFile { path: p.clone(), outcome: "skipped", reason: Some("needs_confirmation".into()) }));
    let retry = !needs_confirmation.is_empty() || results.iter().any(|r| matches!(r.reason, Some("unconfirmed" | "write_failed" | "claimed" | "changed_meanwhile" | "unsaved")));
    let record = changeset::AppliedRecord {
        changeset_id: req.snapshot_id.clone(),
        workspace_id: ws.workspace_id.clone(),
        project_id: req.project_id.clone(),
        status: if retry { "incomplete" } else { "done" }.into(),
        files: serde_json::to_value(&files).unwrap_or(Value::Array(vec![])),
        applied_at: crate::db::now_ms(),
    };
    if let Err(e) = changeset::applied_put(&ctx.core.db, &record) {
        log::warn!("recording an imported snapshot failed: {e}");
    }
    {
        let (cs, results) = (cs.clone(), results.clone());
        blocking(move || {
            base.record_import(&cs, &results);
            if let Err(e) = base.save() {
                log::warn!("saving the synced base failed: {e}");
            }
        })
        .await?;
    }
    let user = current_user(ctx);
    let list = |outcomes: &[&str]| -> Vec<Value> {
        results.iter().filter(|r| outcomes.contains(&r.outcome)).take(AUDIT_PATHS).map(|r| json!({ "path": r.path, "outcome": r.outcome, "reason": r.reason })).collect()
    };
    crate::services::audit::record_quiet(
        &ctx.core.db,
        crate::services::audit::Record {
            workspace_id: &ws.workspace_id,
            category: "coordination",
            action: "team.snapshot_imported",
            actor: crate::services::audit::Actor::user(&user),
            status: if summary.conflicts.is_empty() && summary.refused.is_empty() { "success" } else { "failure" },
            resource_id: Some(&req.snapshot_id),
            resource_type: Some("snapshot"),
            metadata: json!({
                "projectId": req.project_id,
                "snapshotId": req.snapshot_id,
                "from": manifest.meta.author.user_id,
                "counts": { "applied": summary.applied, "merged": summary.merged, "already": summary.already, "deleted": summary.deleted, "conflicts": summary.conflicts.len(), "refused": summary.refused.len() },
                "conflicts": list(&["conflict"]),
                "refused": list(&["refused"]),
                "waitingForConfirmation": needs_confirmation.iter().take(AUDIT_PATHS).collect::<Vec<_>>(),
                "withheldCount": manifest.meta.withheld.len(),
                "byPerson": true,
            }),
        },
    );
    let exec_of = |path: &str| cs.files.iter().any(|f| f.path == path && f.exec_sensitive);
    Ok(ImportResponse {
        snapshot_id: req.snapshot_id.clone(),
        files: files.iter().map(|f| FileView { path: f.path.clone(), outcome: f.outcome, reason: f.reason.clone(), exec_sensitive: exec_of(&f.path) }).collect(),
        withheld: manifest.meta.withheld.clone(),
        from: manifest.meta,
        summary,
        needs_confirmation,
        local: Some(local_apply(&record)),
    })
}

/// Keeps their version of each file waiting for the person's review outside the workspace.
pub(crate) fn keep_for_review(dir: &Path, cs: &super::IncomingChangeset, paths: &[String]) {
    for path in paths {
        if let Some(text) = cs.files.iter().find(|f| f.path == *path).and_then(|f| f.after_text.as_deref()) {
            apply::save_incoming(dir, path, text);
        }
    }
}

/// `team:getSnapshotFile`: their version of a file of this folder's import that conflicted, or
/// that can run code and waits for the person's review (kept outside the workspace).
async fn file(ctx: &Ctx, req: FileRequest) -> Result<FileResponse, IpcError> {
    team_client_for(ctx, &req.project_id)?;
    auth::ulid_id("snapshotId", &req.snapshot_id, "snp_")?;
    let ws = linked_workspace(ctx, &req.project_id, &req.workspace_id)?;
    let path = changeset::safe_path(&req.path).ok_or_else(|| IpcError::invalid("path must be a project-relative file path."))?;
    let record = changeset::applied_get(&ctx.core.db, &ws.workspace_id, &req.snapshot_id)
        .map_err(|e| IpcError::internal(e.to_string()))?
        .filter(|r| r.project_id == req.project_id)
        .ok_or_else(|| IpcError::invalid("These project files were not copied into this folder yet."))?;
    let listed = record.files.as_array().is_some_and(|files| {
        files.iter().any(|f| f["path"] == path.as_str() && (f["outcome"] == "conflict" || (f["outcome"] == "skipped" && f["reason"] == "needs_confirmation")))
    });
    if !listed {
        return Err(IpcError::invalid("Only a file that conflicted or waits for your review has their version kept."));
    }
    let dir = apply::incoming_dir(&ctx.core.paths.data_dir, &req.project_id, &req.snapshot_id);
    let theirs = apply::read_incoming(&dir, &path).ok_or_else(|| IpcError::not_found("Their version of this file is no longer kept here."))?;
    Ok(FileResponse { exec_sensitive: changeset::is_exec_sensitive(&path), path, theirs })
}

pub fn register(r: &mut Registry) {
    r.add("team:listSnapshots", |ctx: Ctx, req: ListRequest| async move { list(&ctx, req).await });
    r.add("team:publishSnapshot", |ctx: Ctx, req: PublishRequest| async move { publish(&ctx, req).await });
    r.add("team:importSnapshot", |ctx: Ctx, req: ImportRequest| async move { import(&ctx, req).await });
    r.add("team:getSnapshotFile", |ctx: Ctx, req: FileRequest| async move { file(&ctx, req).await });
}
