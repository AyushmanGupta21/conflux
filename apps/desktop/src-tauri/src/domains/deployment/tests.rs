//! Service tests (port of `deploymentService.test.ts`): connections, preview deploys, the
//! production approval gate, rejection, rollback and the audit trails. No real network.

use serde_json::{json, Value};

use super::adapters::ProviderKind;
use super::service::{ConnectParams, CreateParams, Service};
use crate::db::Db;
use crate::domains::checks::testing::seed;
use crate::domains::integrations::MockTransport;
use crate::services::audit;
use crate::services::secrets::SecretStore;

const WS: &str = "ws1";

fn setup() -> (Db, SecretStore) {
    let db = Db::memory().unwrap();
    seed(&db, "C:/Workspace/DeployTest");
    (db, SecretStore::ephemeral())
}

fn svc<'a>(db: &'a Db, secrets: &'a SecretStore, t: &'a MockTransport) -> Service<'a> {
    Service { db, secrets, transport: t, user_id: "local-dev-user" }
}

fn connect(s: &Service<'_>, token: &str, project: &str) -> String {
    s.connect_account(WS, ConnectParams { provider: ProviderKind::Vercel, name: " Prod Account ".into(), token: format!(" {token} "), project_id_or_site_id: project.into() })
        .unwrap()
        .connection_id
}

fn create(env: &str, branch: &str, sha: Option<&str>, conn: &str) -> CreateParams {
    CreateParams { connection_id: conn.into(), environment: env.into(), branch: branch.into(), commit_sha: sha.map(Into::into) }
}

fn actions(s: &Service<'_>, deployment_id: &str) -> Vec<String> {
    s.list_audit_logs(WS, Some(deployment_id), None).unwrap().into_iter().map(|a| a.action).collect()
}

fn central_actions(db: &Db) -> Vec<String> {
    let filter = audit::Filter { workspace_id: WS.into(), category: Some("deployment".into()), ..Default::default() };
    audit::list(db, &filter).unwrap().0.into_iter().map(|e| e.action).collect()
}

#[tokio::test]
async fn connects_lists_tests_and_disconnects_without_exposing_tokens() {
    let (db, secrets) = setup();
    let t = MockTransport::new().reply(200, json!({})).reply(401, json!({}));
    let s = svc(&db, &secrets, &t);
    let conn = s
        .connect_account(WS, ConnectParams { provider: ProviderKind::Vercel, name: " Production Vercel Account ".into(), token: "secret_token_123".into(), project_id_or_site_id: " my-vercel-prj ".into() })
        .unwrap();
    assert_eq!((conn.name.as_str(), conn.status.as_str(), conn.project_id_or_site_id.as_str()), ("Production Vercel Account", "connected", "my-vercel-prj"));
    assert_eq!(secrets.get(&format!("deploy:token:{}", conn.connection_id)).as_deref(), Some("secret_token_123"));

    let list = s.list_connections(WS).unwrap();
    assert_eq!(list, vec![conn.clone()]);
    let json = serde_json::to_string(&list).unwrap();
    assert!(!json.contains("secret_token") && !json.contains("deploy:token"), "{json}");
    assert_eq!(
        serde_json::to_value(&conn).unwrap().as_object().unwrap().keys().cloned().collect::<Vec<_>>(),
        ["connectionId", "createdAt", "name", "projectIdOrSiteId", "provider", "status", "updatedAt", "workspaceId"]
    );

    let ok = s.test_connection(WS, &conn.connection_id).await.unwrap();
    assert!(ok.ok);
    assert_eq!(t.requests()[0].header_value("authorization"), Some("Bearer secret_token_123"));
    assert!(!t.requests()[0].url.contains("secret_token"));
    let bad = s.test_connection(WS, &conn.connection_id).await.unwrap();
    assert!(!bad.ok);
    assert_eq!(s.list_connections(WS).unwrap()[0].status, "error");

    let missing = s.test_connection(WS, "nope").await.unwrap();
    assert_eq!(missing.message.as_deref(), Some("Deployment connection not found: nope"));

    assert!(s.disconnect_account(WS, &conn.connection_id).unwrap());
    assert!(s.list_connections(WS).unwrap().is_empty());
    assert!(!secrets.has(&format!("deploy:token:{}", conn.connection_id)));
    assert!(!s.disconnect_account(WS, &conn.connection_id).unwrap());
}

#[tokio::test]
async fn preview_deploys_immediately_without_approval() {
    let (db, secrets) = setup();
    let t = MockTransport::new().reply(200, json!({ "id": "mock-ext-123", "readyState": "READY", "url": "preview.mock.app" }));
    let s = svc(&db, &secrets, &t);
    let conn = connect(&s, "token_123", "preview-prj");
    let (dep, requires_approval) = s.create_deployment(WS, create("preview", "feat-auth", Some("sha123"), &conn)).await.unwrap();
    assert!(!requires_approval);
    assert_eq!((dep.approval_status.as_str(), dep.status.as_str()), ("not_required", "ready"));
    assert_eq!(dep.preview_url.as_deref(), Some("https://preview.mock.app"));
    assert_eq!(dep.name, "Prod Account [preview]");
    assert_eq!(t.requests().len(), 1);

    let mut audits = actions(&s, &dep.deployment_id);
    audits.sort();
    assert_eq!(audits, ["deployed", "requested"]);
    let requested = s.list_audit_logs(WS, Some(&dep.deployment_id), None).unwrap().into_iter().find(|a| a.action == "requested").unwrap();
    let details: Value = serde_json::from_str(&requested.details_json).unwrap();
    assert_eq!(details, json!({ "environment": "preview", "branch": "feat-auth", "commitSha": "sha123", "requiresApproval": false }));
    assert_eq!(requested.actor, "user");

    // Optional fields are omitted (never null) to match `deploymentRecordSchema`.
    let v = serde_json::to_value(&dep).unwrap();
    assert!(v.get("approvedBy").is_none() && v.get("rollbackOfDeploymentId").is_none(), "{v}");
}

#[tokio::test]
async fn production_requires_approval_before_any_provider_call() {
    let (db, secrets) = setup();
    let t = MockTransport::new().reply(200, json!({ "id": "mock-ext-123", "readyState": "READY", "url": "x.vercel.app", "alias": ["mock.app"] }));
    let s = svc(&db, &secrets, &t);
    let conn = connect(&s, "token_prod", "prod-prj");

    let (dep, requires_approval) = s.create_deployment(WS, create("production", "main", Some("sha_prod"), &conn)).await.unwrap();
    assert!(requires_approval);
    assert_eq!((dep.status.as_str(), dep.approval_status.as_str()), ("queued", "pending"));
    assert!(t.requests().is_empty(), "the provider is not called before approval");

    // A rollback of an undeployed record is refused (no external id) and reaches no provider.
    assert_eq!(s.rollback(WS, &dep.deployment_id).await.unwrap_err(), "Cannot rollback deployment without external ID");
    assert!(t.requests().is_empty());

    let approved = s.approve_production_deployment(WS, &dep.deployment_id, "approved", "LeadEngineer", Some("Ready for launch")).await.unwrap();
    assert_eq!(approved.approval_status, "approved");
    assert_eq!(approved.approved_by.as_deref(), Some("LeadEngineer"));
    assert!(approved.approved_at.is_some());
    assert_eq!(approved.production_url.as_deref(), Some("https://mock.app"));
    assert_eq!(approved.external_id.as_deref(), Some("mock-ext-123"));
    let reqs = t.requests();
    assert_eq!(reqs.len(), 1);
    let body: Value = serde_json::from_str(reqs[0].body.as_deref().unwrap()).unwrap();
    assert_eq!((body["target"].as_str(), body["gitSource"]["ref"].as_str()), (Some("production"), Some("main")));

    let mut audits = actions(&s, &dep.deployment_id);
    audits.sort();
    assert_eq!(audits, ["approved", "deployed", "requested"]);

    // Deciding twice is refused and never deploys again.
    let again = s.approve_production_deployment(WS, &dep.deployment_id, "approved", "LeadEngineer", None).await.unwrap_err();
    assert_eq!(again, "Deployment is not awaiting approval (current: approved)");
    assert_eq!(t.requests().len(), 1);

    let mut central = central_actions(&db);
    central.sort();
    assert_eq!(central, ["deployment.approved", "deployment.deployed", "deployment.requested"]);
}

#[tokio::test]
async fn rejection_cancels_and_is_audited() {
    let (db, secrets) = setup();
    let t = MockTransport::new();
    let s = svc(&db, &secrets, &t);
    let conn = connect(&s, "token_prod2", "prod-prj2");
    let (dep, _) = s.create_deployment(WS, create("production", "main", None, &conn)).await.unwrap();
    let rejected = s.approve_production_deployment(WS, &dep.deployment_id, "rejected", "QAEngineer", Some("Regression detected in checkout")).await.unwrap();
    assert_eq!((rejected.approval_status.as_str(), rejected.status.as_str()), ("rejected", "cancelled"));
    assert!(rejected.error_message.unwrap().contains("Regression detected"));
    assert!(t.requests().is_empty());
    assert!(actions(&s, &dep.deployment_id).contains(&"rejected".to_string()));
    let audit = s.list_audit_logs(WS, Some(&dep.deployment_id), Some(1)).unwrap();
    assert_eq!((audit[0].action.as_str(), audit[0].actor.as_str()), ("rejected", "QAEngineer"));

    // Approving after a rejection is refused.
    let err = s.approve_production_deployment(WS, &dep.deployment_id, "approved", "Lead", None).await.unwrap_err();
    assert!(err.contains("current: rejected"), "{err}");
    assert!(t.requests().is_empty());

    let (preview, _) = {
        let t2 = MockTransport::new();
        let s2 = svc(&db, &secrets, &t2);
        s2.create_deployment(WS, create("preview", "dev", None, &conn)).await.unwrap()
    };
    let err = s.approve_production_deployment(WS, &preview.deployment_id, "approved", "Lead", None).await.unwrap_err();
    assert_eq!(err, "Deployment is not a production environment deployment");
}

#[tokio::test]
async fn rollback_creates_pointer_record_and_is_audited() {
    let (db, secrets) = setup();
    let t = MockTransport::new()
        .reply(200, json!({ "id": "mock-ext-123", "readyState": "READY", "url": "x.vercel.app" }))
        .reply(200, json!({ "id": "mock-rollback-999", "readyState": "READY", "alias": ["mock.app"] }));
    let s = svc(&db, &secrets, &t);
    let conn = connect(&s, "token_prod3", "prod-prj3");
    let (dep, _) = s.create_deployment(WS, create("production", "main", None, &conn)).await.unwrap();
    s.approve_production_deployment(WS, &dep.deployment_id, "approved", "LeadEngineer", None).await.unwrap();

    let rb = s.rollback(WS, &dep.deployment_id).await.unwrap();
    assert_eq!(rb.rollback_of_deployment_id.as_deref(), Some(dep.deployment_id.as_str()));
    assert_eq!(rb.production_url.as_deref(), Some("https://mock.app"));
    assert_eq!(rb.external_id.as_deref(), Some("mock-rollback-999"));
    assert_eq!(rb.approval_status, "not_required");
    assert_eq!(rb.name, "Prod Account [production] (Rollback)");
    assert!(t.requests()[1].url.ends_with("/v9/projects/prod-prj3/rollback/mock-ext-123"), "{}", t.requests()[1].url);

    let audit = s.list_audit_logs(WS, Some(&rb.deployment_id), None).unwrap();
    assert_eq!(audit.len(), 1);
    assert_eq!(audit[0].action, "rollback");
    let details: Value = serde_json::from_str(&audit[0].details_json).unwrap();
    assert_eq!(details, json!({ "rollbackOfDeploymentId": dep.deployment_id, "targetExternalId": "mock-ext-123" }));
    assert!(central_actions(&db).contains(&"deployment.rollback".to_string()));

    assert_eq!(s.list_deployments(WS, Some("production"), None).unwrap().len(), 2);
    assert_eq!(s.list_deployments(WS, None, Some(1)).unwrap().len(), 1);
    assert!(s.list_deployments(WS, Some("staging"), None).unwrap().is_empty());
    assert_eq!(s.list_audit_logs(WS, None, None).unwrap().len(), 4);
}

#[tokio::test]
async fn missing_records_connections_and_tokens_fail_cleanly() {
    let (db, secrets) = setup();
    let t = MockTransport::new();
    let s = svc(&db, &secrets, &t);
    assert_eq!(s.get_deployment(WS, "nope").unwrap_err(), "Deployment record not found: nope");
    assert_eq!(s.create_deployment(WS, create("preview", "dev", None, "c-x")).await.unwrap_err(), "Deployment connection not found: c-x");

    let conn = connect(&s, "tok", "p");
    secrets.delete(&format!("deploy:token:{conn}")).unwrap();
    let missing = s.test_connection(WS, &conn).await.unwrap();
    assert_eq!(missing.message.as_deref(), Some("Authentication credentials not found in secret store"));
    let err = s.create_deployment(WS, create("preview", "dev", None, &conn)).await.unwrap_err();
    assert_eq!(err, "Missing authentication credentials for deployment");
    let (prod, _) = s.create_deployment(WS, create("production", "main", None, &conn)).await.unwrap();
    let err = s.approve_production_deployment(WS, &prod.deployment_id, "approved", "Lead", None).await.unwrap_err();
    assert_eq!(err, "Missing deployment credentials");
    assert!(t.requests().is_empty());
}
