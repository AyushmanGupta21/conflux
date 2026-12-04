//! Port of `ecosystemService.test.ts` plus signature compatibility with the Node implementation
//! and refusal of revoked agents/tools.

use serde_json::{json, Value};

use super::parse_revoked_versions;
use super::service::*;

fn svc() -> EcosystemService {
    EcosystemService::new("test-secret-key")
}

fn secure_agent() -> Value {
    json!({
        "id": "agent-secure",
        "name": "Security Auditing Agent",
        "version": "1.0.0",
        "author": "Conflux SecOps",
        "description": "Performs automated static security analysis",
        "permissions": [{ "scope": "fs:read", "description": "Reads codebase", "risk": "low" }],
    })
}

#[test]
fn publishes_and_discovers_agents() {
    let s = svc();
    let published = s
        .publish_agent(&json!({
            "id": "agent-doc-writer",
            "name": "Documentation Specialist",
            "version": "1.0.0",
            "author": "Conflux Team",
            "description": "Generates project documentation and API guides",
            "tags": ["docs", "ai"],
        }))
        .unwrap();
    assert_eq!(published.id, "agent-doc-writer");
    assert!(published.signature.is_some());
    assert!(published.published_at.is_some());
    assert_eq!(s.get_agent("agent-doc-writer", None).unwrap().name, "Documentation Specialist");
    let list = s.list_agents(Some("docs"), None);
    assert_eq!(list.len(), 1);
    assert!(s.list_agents(Some("nope"), None).is_empty());
    assert_eq!(s.list_agents(None, Some("Conflux Team")).len(), 1);

    // Response shape: defaults filled, optional fields omitted.
    let v = serde_json::to_value(&published).unwrap();
    assert_eq!(v["permissions"], json!([]));
    assert_eq!(v["isDeprecated"], false);
    assert!(v.get("deprecationReason").is_none());
}

#[test]
fn signatures_match_the_node_implementation_and_detect_tampering() {
    let s = svc();
    let agent = s.publish_agent(&secure_agent()).unwrap();
    // HMAC-SHA256("test-secret-key", JSON.stringify({id,version,author,permissions})) from Node.
    assert_eq!(agent.signature.as_deref(), Some("b022e8b3d5cee9fc325547cce89e50d42b00b1b9f0968f838c742f056ae7c706"));
    assert_eq!(
        signing_payload(&secure_agent()),
        r#"{"id":"agent-secure","version":"1.0.0","author":"Conflux SecOps","permissions":[{"scope":"fs:read","description":"Reads codebase","risk":"low"}]}"#
    );
    assert!(s.verify_agent(&agent));

    let mut raw = serde_json::to_value(&agent).unwrap();
    // Description is not signed (same as the TS).
    raw["description"] = json!("Tampered malicious description");
    assert!(s.verify_value(&raw));
    raw["author"] = json!("Malicious Actor");
    assert!(!s.verify_value(&raw));

    let mut unsigned = secure_agent();
    assert!(!s.verify_value(&unsigned), "no signature → false");
    unsigned["signature"] = json!("");
    assert!(!s.verify_value(&unsigned));
    unsigned["signature"] = json!(42);
    assert!(!s.verify_value(&unsigned));

    // Another signing secret never verifies.
    assert!(!EcosystemService::default().verify_agent(&agent));
}

#[test]
fn publishing_a_bad_signature_is_refused() {
    let s = svc();
    let mut raw = secure_agent();
    raw["signature"] = json!("deadbeef");
    assert!(matches!(s.publish_agent(&raw), Err(PublishError::BadSignature(_))));
    raw["signature"] = json!("b022e8b3d5cee9fc325547cce89e50d42b00b1b9f0968f838c742f056ae7c706");
    assert!(s.publish_agent(&raw).is_ok(), "a correct publisher signature is kept");
}

#[test]
fn manages_semver_versions_and_deprecation() {
    let s = svc();
    for v in ["1.0.0", "1.10.0", "1.2.0"] {
        s.publish_agent(&json!({ "id": "agent-x", "name": "X", "version": v, "author": "a", "description": "d" })).unwrap();
    }
    assert_eq!(s.get_agent("agent-x", None).unwrap().version, "1.10.0");
    assert_eq!(s.get_agent("agent-x", Some("1.2.0")).unwrap().version, "1.2.0");
    assert!(s.get_agent("agent-x", Some("9.9.9")).is_none());
    assert!(s.deprecate_agent("agent-x", "1.0.0", "superseded"));
    let old = s.get_agent("agent-x", Some("1.0.0")).unwrap();
    assert!(old.is_deprecated);
    assert_eq!(old.deprecation_reason.as_deref(), Some("superseded"));
    assert_eq!(s.list_agents(None, None).len(), 1);

    let err = s.publish_agent(&json!({ "id": "agent-x", "name": "X", "version": "1.0", "author": "a", "description": "d" })).unwrap_err();
    assert_eq!(err, PublishError::Invalid(vec!["version".into()]));
}

#[test]
fn computes_risk_scores() {
    let perms = |risks: &[&str]| -> Vec<AgentPermission> {
        risks.iter().map(|r| AgentPermission { scope: "s".into(), description: "d".into(), risk: (*r).into() }).collect()
    };
    assert_eq!(calculate_risk_score(&perms(&["low", "medium"])), (40.0, "medium"));
    assert_eq!(calculate_risk_score(&perms(&["high", "low"])), (70.0, "high"));
    assert_eq!(calculate_risk_score(&perms(&["critical", "high"])), (160.0, "critical"));
    assert_eq!(calculate_risk_score(&[]), (0.0, "low"));
}

#[test]
fn revocation_kill_switch_refuses_revoked_agents() {
    let s = svc();
    s.publish_agent(&secure_agent()).unwrap();
    assert!(s.ensure_agent_allowed("agent-secure", None).is_ok());

    s.revoke_agent("agent-secure", RevokedVersions::Some(vec!["1.0.0".into()]), "CVE-2026-1");
    let status = s.is_agent_revoked("agent-secure", "1.0.0");
    assert!(status.revoked);
    assert_eq!(status.reason.as_deref(), Some("CVE-2026-1"));
    assert!(!s.is_agent_revoked("agent-secure", "2.0.0").revoked);
    assert_eq!(serde_json::to_value(s.is_agent_revoked("agent-secure", "2.0.0")).unwrap(), json!({ "revoked": false }));

    let err = s.ensure_agent_allowed("agent-secure", Some("1.0.0")).unwrap_err();
    assert!(err.contains("revoked"), "{err}");
    assert!(matches!(s.publish_agent(&secure_agent()), Err(PublishError::Revoked(_))));

    s.revoke_agent("agent-secure", RevokedVersions::All, "kill switch");
    assert!(s.is_agent_revoked("agent-secure", "7.0.0").revoked);
    assert_eq!(s.revocation_list().len(), 1, "a new record replaces the old one");

    let report = s.review_extension(&secure_agent(), "agent");
    assert_eq!(report.verdict, "rejected");
    assert!(report.findings[0].starts_with("Agent is on revocation list: kill switch"));

    assert_eq!(parse_revoked_versions(&json!("all")).unwrap(), RevokedVersions::All);
    assert!(parse_revoked_versions(&json!("some")).is_err());
    assert!(parse_revoked_versions(&json!([1])).is_err());
}

#[test]
fn tool_registry_and_revoked_tools_are_refused() {
    let s = svc();
    let tool = s.publish_tool(&json!({ "name": "lint", "version": "1.0.0", "author": "a", "description": "Lints code" })).unwrap();
    assert_eq!(tool.risk_tier, "low");
    assert!(!tool.requires_approval);
    s.publish_tool(&json!({ "name": "lint", "version": "2.0.0", "author": "a", "description": "Lints code", "riskTier": "high", "permissions": ["fs:read"] }))
        .unwrap();
    assert_eq!(s.get_tool("lint", None).unwrap().version, "2.0.0");
    assert_eq!(s.list_tools().len(), 1);
    assert!(s.ensure_tool_allowed("lint", None).is_ok());

    s.revoke_tool("lint", RevokedVersions::Some(vec!["2.0.0".into()]), "malicious update");
    assert!(s.ensure_tool_allowed("lint", None).unwrap_err().contains("revoked"));
    assert!(s.ensure_tool_allowed("lint", Some("1.0.0")).is_ok());
    assert!(matches!(
        s.publish_tool(&json!({ "name": "lint", "version": "2.0.0", "author": "a", "description": "again" })),
        Err(PublishError::Revoked(_))
    ));
    let report = s.review_extension(&json!({ "name": "lint", "version": "2.0.0", "author": "a", "description": "d" }), "tool");
    assert_eq!(report.verdict, "rejected");

    assert!(matches!(s.publish_tool(&json!({ "name": "x", "version": "1.0.0", "author": "a", "description": "d", "riskTier": "extreme" })), Err(PublishError::Invalid(_))));
}

#[test]
fn review_pipeline_verdicts() {
    let s = svc();
    let clean = s.review_extension(&secure_agent(), "agent");
    assert_eq!((clean.verdict.as_str(), clean.risk_score), ("approved", 10.0));
    assert_eq!(clean.findings, vec!["Static audit passed cleanly: no anomalous permissions or signature defects".to_string()]);

    let mut critical = secure_agent();
    critical["permissions"] = json!([{ "scope": "shell", "description": "Runs commands", "risk": "critical" }]);
    assert_eq!(s.review_extension(&critical, "agent").verdict, "flagged");

    let mut high = secure_agent();
    high["permissions"] = json!([
        { "scope": "a", "description": "d", "risk": "high" },
        { "scope": "b", "description": "d", "risk": "high" }
    ]);
    assert_eq!(s.review_extension(&high, "agent").verdict, "flagged", "score 120 > 100");

    let mut tampered = secure_agent();
    tampered["signature"] = json!("bad");
    assert_eq!(s.review_extension(&tampered, "agent").verdict, "rejected");

    let invalid = s.review_extension(&json!({ "id": "x", "version": "abc", "permissions": [{ "scope": "", "risk": "x" }] }), "agent");
    assert_eq!((invalid.extension_id.as_str(), invalid.verdict.as_str(), invalid.risk_score), ("unknown", "rejected", 999.0));
    assert!(invalid.findings.contains(&"Schema violation: version".to_string()));
    assert!(invalid.findings.contains(&"Schema violation: permissions.0.scope".to_string()));

    let tool = s.review_extension(&json!({ "name": "t", "version": "1.0.0", "author": "a", "description": "d", "riskTier": "critical" }), "tool");
    assert_eq!((tool.verdict.as_str(), tool.risk_score), ("flagged", 100.0));
    let medium = s.review_extension(&json!({ "name": "t", "version": "1.0.0", "author": "a", "description": "d", "riskTier": "medium" }), "tool");
    assert_eq!((medium.verdict.as_str(), medium.risk_score), ("approved", 30.0));
}

#[test]
fn provenance_hashes_match_node() {
    let data = json!({ "a": 1, "b": [1, "x"] });
    assert_eq!(compute_sha256(&data), "677ba3966fe15b482a9751f84bc33a0571252aae740dd82f55c8b9dcc2554334");
    let out = json!({ "ok": true });
    assert!(verify_result_provenance(&compute_sha256(&data), &compute_sha256(&out), &data, &out));
    assert!(!verify_result_provenance(&compute_sha256(&data), &compute_sha256(&out), &data, &json!({ "ok": false })));
}
