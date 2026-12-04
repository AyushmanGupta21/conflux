//! Jira (REST v3 with v2 fallbacks) and Linear (GraphQL) issue-tracker clients (port of
//! `issues/jiraProvider.ts`, `linearProvider.ts`, `issueProviderRegistry.ts`).
//!
//! Both talk to the user-supplied `baseUrl` of the connection, so every request is
//! SSRF-checked ([`Target::User`]). The token only travels in the `Authorization` header and is
//! never formatted into a URL, an error or a log line. JSON mapping is pure and tested without
//! the network.

use base64::Engine;
use serde::Serialize;
use serde_json::{json, Map, Value};

use crate::domains::integrations::{
    at, encode_uri_component, is_truthy, items, now_iso, opt_string, safe_body, string, trim_slashes, truthy, HttpRequest, HttpResponse, Method,
    Target, Transport,
};
use crate::services::ssrf;

pub const PROVIDERS: [&str; 3] = ["jira", "linear", "github"];
pub const AUTH_TYPES: [&str; 3] = ["api_token", "pat", "oauth"];
pub const STATUSES: [&str; 6] = ["backlog", "todo", "in_progress", "in_review", "done", "cancelled"];
pub const PRIORITIES: [&str; 5] = ["lowest", "low", "medium", "high", "highest"];

const TARGET: Target = Target::User(ssrf::Options::STRICT);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProviderKind {
    Jira,
    Linear,
}

impl ProviderKind {
    /// `issueProviderRegistry.getProvider` (only Jira and Linear are registered).
    pub fn get(provider: &str) -> Result<Self, String> {
        match provider {
            "jira" => Ok(Self::Jira),
            "linear" => Ok(Self::Linear),
            other => Err(format!("Issue tracker provider \"{other}\" is not registered.")),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Jira => "jira",
            Self::Linear => "linear",
        }
    }
}

/// Credentials for one request. Deliberately not `Debug`: the token must never be formatted.
#[derive(Clone)]
pub struct Credentials {
    pub auth_type: String,
    pub base_url: String,
    pub token: String,
    pub email_or_username: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct TestResult {
    pub ok: bool,
    pub username: String,
    pub scopes: Vec<String>,
    pub avatar_url: Option<String>,
    pub message: Option<String>,
}

impl TestResult {
    fn failed(message: String) -> Self {
        Self { ok: false, username: String::new(), scopes: vec![], avatar_url: None, message: Some(message) }
    }
}

/// Mirrors `externalProjectSchema`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ExternalProject {
    pub id: String,
    pub key: String,
    pub name: String,
    pub description: Option<String>,
    pub provider: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon_url: Option<String>,
}

/// Mirrors `externalIssueSchema`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ExternalIssue {
    pub id: String,
    pub key: String,
    pub title: String,
    pub description: Option<String>,
    pub status: &'static str,
    pub status_raw: String,
    pub priority: &'static str,
    pub assignee: Option<String>,
    pub url: String,
    pub project_key: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Default)]
pub struct SearchOptions {
    pub query: Option<String>,
    pub project_key: Option<String>,
    pub status: Option<String>,
    pub limit: Option<i64>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct StatusUpdate {
    pub ok: bool,
    pub new_status: String,
    pub status_raw: String,
}

fn status_text(status: u16) -> &'static str {
    reqwest::StatusCode::from_u16(status).ok().and_then(|s| s.canonical_reason()).unwrap_or("")
}

fn non_blank(s: &Option<String>) -> Option<&str> {
    s.as_deref().map(str::trim).filter(|s| !s.is_empty())
}

// ------------------------------------------------------------------ Jira mapping (pure)

pub fn jira_status(raw: &str) -> &'static str {
    let s = raw.to_lowercase();
    let has = |words: &[&str]| words.iter().any(|w| s.contains(w));
    if has(&["done", "closed", "resolved", "complete"]) {
        "done"
    } else if has(&["review", "qa", "verify"]) {
        "in_review"
    } else if has(&["progress", "active", "doing", "started"]) {
        "in_progress"
    } else if has(&["backlog"]) {
        "backlog"
    } else if has(&["cancel", "won't", "rejected"]) {
        "cancelled"
    } else {
        "todo"
    }
}

/// Same check order as the TS (so "Lowest" maps to `low`, as it does there).
pub fn jira_priority(raw: &str) -> &'static str {
    let p = raw.to_lowercase();
    let has = |words: &[&str]| words.iter().any(|w| p.contains(w));
    if has(&["highest", "critical", "blocker", "p0"]) {
        "highest"
    } else if has(&["high", "major", "p1"]) {
        "high"
    } else if has(&["low", "minor", "p3"]) {
        "low"
    } else if has(&["lowest", "trivial", "p4"]) {
        "lowest"
    } else {
        "medium"
    }
}

/// Plain strings as-is; Atlassian Document Format paragraphs flattened to their text runs.
pub fn jira_description(desc: &Value) -> String {
    match desc {
        Value::String(s) => s.clone(),
        Value::Object(_) => {
            let mut parts = Vec::new();
            for block in items(at(desc, "/content")) {
                for item in items(at(block, "/content")) {
                    if let Some(text) = truthy(at(item, "/text")) {
                        parts.push(text);
                    }
                }
            }
            parts.join(" ")
        }
        _ => String::new(),
    }
}

/// `p.description ?? null`.
fn nullable_string(v: &Value) -> Option<String> {
    match v {
        Value::Null => None,
        other => Some(string(other)),
    }
}

pub fn map_jira_project(p: &Value) -> ExternalProject {
    ExternalProject {
        id: string(at(p, "/id")),
        key: string(at(p, "/key")),
        name: string(at(p, "/name")),
        description: nullable_string(at(p, "/description")),
        provider: "jira",
        icon_url: opt_string(at(p, "/avatarUrls/48x48")),
    }
}

/// Maps a Jira issue; `fallback_key` is the id/key used to fetch it (`getIssue`).
pub fn map_jira_issue(issue: &Value, base_url: &str, fallback_key: Option<&str>) -> ExternalIssue {
    let raw_status = truthy(at(issue, "/fields/status/name")).unwrap_or_default();
    let raw_priority = truthy(at(issue, "/fields/priority/name")).unwrap_or_default();
    let key = truthy(at(issue, "/key")).or_else(|| fallback_key.map(str::to_string)).unwrap_or_default();
    let id = opt_string(at(issue, "/id")).or_else(|| fallback_key.map(str::to_string)).unwrap_or_default();
    let project_key = truthy(at(issue, "/fields/project/key"))
        .or_else(|| key.split('-').next().filter(|s| !s.is_empty()).map(str::to_string))
        .unwrap_or_else(|| "PROJ".into());
    ExternalIssue {
        id,
        title: truthy(at(issue, "/fields/summary")).unwrap_or_else(|| key.clone()),
        description: Some(jira_description(at(issue, "/fields/description"))),
        status: jira_status(&raw_status),
        status_raw: raw_status,
        priority: jira_priority(&raw_priority),
        assignee: truthy(at(issue, "/fields/assignee/displayName")),
        url: format!("{base_url}/browse/{key}"),
        project_key,
        created_at: truthy(at(issue, "/fields/created")).unwrap_or_else(now_iso),
        updated_at: truthy(at(issue, "/fields/updated")).unwrap_or_else(now_iso),
        key,
    }
}

/// Escapes a value placed inside a double-quoted JQL string.
fn jql_quote(s: &str) -> String {
    s.replace('\\', "\\\\").replace('"', "\\\"")
}

pub fn jira_jql(o: &SearchOptions) -> String {
    let mut clauses = Vec::new();
    if let Some(p) = non_blank(&o.project_key) {
        clauses.push(format!("project = \"{}\"", jql_quote(p)));
    }
    if let Some(q) = non_blank(&o.query) {
        let q = jql_quote(q);
        clauses.push(format!("(summary ~ \"{q}\" OR text ~ \"{q}\")"));
    }
    if let Some(s) = non_blank(&o.status) {
        clauses.push(format!("status = \"{}\"", jql_quote(s)));
    }
    if clauses.is_empty() { "ORDER BY updated DESC".into() } else { clauses.join(" AND ") }
}

pub fn jira_auth_header(c: &Credentials) -> String {
    let token = c.token.trim();
    match non_blank(&c.email_or_username) {
        Some(user) => format!("Basic {}", base64::engine::general_purpose::STANDARD.encode(format!("{user}:{token}"))),
        None => format!("Bearer {token}"),
    }
}

// ------------------------------------------------------------------ Linear mapping (pure)

pub fn linear_state(state_type: &str, state_name: &str) -> &'static str {
    let name = state_name.to_lowercase();
    if name.contains("review") || name.contains("qa") {
        return "in_review";
    }
    match state_type.to_lowercase().as_str() {
        "completed" => "done",
        "canceled" => "cancelled",
        "started" => "in_progress",
        "unstarted" => "todo",
        "backlog" | "triage" => "backlog",
        _ => "todo",
    }
}

pub fn linear_priority(p: &Value) -> &'static str {
    match p.as_f64() {
        Some(x) if x == 1.0 => "highest",
        Some(x) if x == 2.0 => "high",
        Some(x) if x == 3.0 => "medium",
        Some(x) if x == 4.0 => "low",
        _ => "medium",
    }
}

pub fn map_linear_issue(node: &Value) -> ExternalIssue {
    let state_type = truthy(at(node, "/state/type")).unwrap_or_default();
    let state_name = truthy(at(node, "/state/name")).unwrap_or_default();
    let identifier = string(at(node, "/identifier"));
    let project_key = truthy(at(node, "/team/key"))
        .or_else(|| identifier.split('-').next().filter(|s| !s.is_empty()).map(str::to_string))
        .unwrap_or_else(|| "LIN".into());
    ExternalIssue {
        id: string(at(node, "/id")),
        title: string(at(node, "/title")),
        description: nullable_string(at(node, "/description")),
        status: linear_state(&state_type, &state_name),
        status_raw: if state_name.is_empty() { state_type.clone() } else { state_name.clone() },
        priority: linear_priority(at(node, "/priority")),
        assignee: truthy(at(node, "/assignee/name")),
        url: string(at(node, "/url")),
        project_key,
        created_at: truthy(at(node, "/createdAt")).unwrap_or_else(now_iso),
        updated_at: truthy(at(node, "/updatedAt")).unwrap_or_else(now_iso),
        key: identifier,
    }
}

pub fn linear_endpoint(base_url: &str) -> (String, Target) {
    let trimmed = trim_slashes(base_url);
    if trimmed.is_empty() {
        return ("https://api.linear.app/graphql".into(), Target::Fixed);
    }
    let endpoint = if trimmed.ends_with("/graphql") { trimmed } else { format!("{trimmed}/graphql") };
    (endpoint, TARGET)
}

pub fn linear_auth_header(c: &Credentials) -> String {
    let token = c.token.trim();
    if c.auth_type == "oauth" && !token.starts_with("Bearer ") { format!("Bearer {token}") } else { token.to_string() }
}

const LINEAR_VIEWER: &str = "query { viewer { id name email avatarUrl } }";
const LINEAR_PROJECTS: &str = "query { projects(first: 100) { nodes { id name description icon } } teams(first: 50) { nodes { id name key } } }";
const LINEAR_ISSUE_FIELDS: &str = "id identifier title description url createdAt updatedAt priority state { id name type } assignee { id name } team { id key }";
const LINEAR_TEAM_STATES: &str = "query GetTeamStates($id: String!) { issue(id: $id) { id team { states { nodes { id name type } } } } }";
const LINEAR_UPDATE_STATE: &str = "mutation UpdateLinearIssueState($id: String!, $stateId: String!) { issueUpdate(id: $id, input: { stateId: $stateId }) { success issue { id state { id name type } } } }";

pub fn linear_search_variables(o: &SearchOptions) -> Value {
    let mut filter = Map::new();
    if let Some(q) = non_blank(&o.query) {
        filter.insert("or".into(), json!([{ "title": { "containsIgnoreCase": q } }, { "description": { "containsIgnoreCase": q } }]));
    }
    if let Some(k) = non_blank(&o.project_key) {
        filter.insert("team".into(), json!({ "key": { "eq": k } }));
    }
    let mut vars = Map::new();
    vars.insert("first".into(), json!(o.limit.unwrap_or(50)));
    if !filter.is_empty() {
        vars.insert("filter".into(), Value::Object(filter));
    }
    Value::Object(vars)
}

// ------------------------------------------------------------------ requests

fn jira_request(method: Method, url: String, c: &Credentials) -> HttpRequest {
    HttpRequest::new(method, url, TARGET)
        .header("Authorization", jira_auth_header(c))
        .header("Accept", "application/json")
        .header("Content-Type", "application/json")
}

async fn jira_get(t: &dyn Transport, url: String, c: &Credentials) -> Result<HttpResponse, String> {
    t.send(jira_request(Method::Get, url, c)).await
}

async fn linear_query(t: &dyn Transport, c: &Credentials, query: &str, variables: Option<Value>) -> Result<Value, String> {
    let (endpoint, target) = linear_endpoint(&c.base_url);
    let mut body = Map::new();
    body.insert("query".into(), Value::String(query.into()));
    if let Some(v) = variables {
        body.insert("variables".into(), v);
    }
    let req = HttpRequest::new(Method::Post, endpoint, target)
        .header("Authorization", linear_auth_header(c))
        .header("Accept", "application/json")
        .json(&Value::Object(body));
    let res = t.send(req).await?;
    if !res.ok() {
        return Err(format!("Linear GraphQL request failed: {} {}", res.status, status_text(res.status)));
    }
    let json = res.json();
    let errors = items(at(&json, "/errors"));
    if !errors.is_empty() {
        let msg = errors.iter().map(|e| string(at(e, "/message"))).collect::<Vec<_>>().join("; ");
        return Err(format!("Linear GraphQL error: {}", safe_body(&msg)));
    }
    Ok(at(&json, "/data").clone())
}

impl ProviderKind {
    pub async fn test_connection(self, t: &dyn Transport, c: &Credentials) -> TestResult {
        match self {
            Self::Jira => {
                let base = trim_slashes(&c.base_url);
                let run = async {
                    let res = jira_get(t, format!("{base}/rest/api/3/myself"), c).await?;
                    let data = if res.ok() {
                        res.json()
                    } else {
                        let fallback = jira_get(t, format!("{base}/rest/api/2/myself"), c).await?;
                        if !fallback.ok() {
                            return Ok(TestResult::failed(format!("Jira authentication failed: {} {}", res.status, status_text(res.status))));
                        }
                        fallback.json()
                    };
                    let username = truthy(at(&data, "/displayName"))
                        .or_else(|| truthy(at(&data, "/name")))
                        .or_else(|| truthy(at(&data, "/emailAddress")))
                        .unwrap_or_else(|| "jira-user".into());
                    Ok::<_, String>(TestResult {
                        ok: true,
                        username,
                        scopes: vec!["jira:read".into(), "jira:write".into()],
                        avatar_url: opt_string(at(&data, "/avatarUrls/48x48")),
                        message: None,
                    })
                };
                run.await.unwrap_or_else(TestResult::failed)
            }
            Self::Linear => match linear_query(t, c, LINEAR_VIEWER, None).await {
                Err(e) => TestResult::failed(e),
                Ok(data) => {
                    let viewer = at(&data, "/viewer");
                    if !is_truthy(viewer) {
                        return TestResult::failed("Viewer not found".into());
                    }
                    TestResult {
                        ok: true,
                        username: truthy(at(viewer, "/name")).or_else(|| truthy(at(viewer, "/email"))).unwrap_or_else(|| "linear-user".into()),
                        scopes: vec!["read".into(), "write".into(), "issues:create".into()],
                        avatar_url: truthy(at(viewer, "/avatarUrl")),
                        message: None,
                    }
                }
            },
        }
    }

    pub async fn list_projects(self, t: &dyn Transport, c: &Credentials) -> Result<Vec<ExternalProject>, String> {
        match self {
            Self::Jira => {
                let base = trim_slashes(&c.base_url);
                let res = jira_get(t, format!("{base}/rest/api/3/project/search?maxResults=100"), c).await?;
                if !res.ok() {
                    let fallback = jira_get(t, format!("{base}/rest/api/2/project"), c).await?;
                    if !fallback.ok() {
                        return Err(format!("Failed to list Jira projects: {}", res.status));
                    }
                    return Ok(items(&fallback.json()).iter().map(map_jira_project).collect());
                }
                let data = res.json();
                let values = if data.get("values").is_some_and(is_truthy) { at(&data, "/values") } else { &data };
                Ok(items(values).iter().map(map_jira_project).collect())
            }
            Self::Linear => {
                let data = linear_query(t, c, LINEAR_PROJECTS, None).await?;
                let team_key = truthy(at(&data, "/teams/nodes/0/key")).unwrap_or_else(|| "LIN".into());
                Ok(items(at(&data, "/projects/nodes"))
                    .iter()
                    .map(|p| ExternalProject {
                        id: string(at(p, "/id")),
                        key: team_key.clone(),
                        name: string(at(p, "/name")),
                        description: nullable_string(at(p, "/description")),
                        provider: "linear",
                        icon_url: truthy(at(p, "/icon")),
                    })
                    .collect())
            }
        }
    }

    pub async fn search_issues(self, t: &dyn Transport, c: &Credentials, o: &SearchOptions) -> Result<(Vec<ExternalIssue>, u64), String> {
        match self {
            Self::Jira => {
                let base = trim_slashes(&c.base_url);
                let url = format!("{base}/rest/api/3/search?jql={}&maxResults={}", encode_uri_component(&jira_jql(o)), o.limit.unwrap_or(50));
                let res = jira_get(t, url, c).await?;
                if !res.ok() {
                    return Err(format!("Failed to search Jira issues: {} {}", res.status, status_text(res.status)));
                }
                let data = res.json();
                let raw = items(at(&data, "/issues"));
                let total = at(&data, "/total").as_u64().unwrap_or(raw.len() as u64);
                Ok((raw.iter().map(|i| map_jira_issue(i, &base, None)).collect(), total))
            }
            Self::Linear => {
                let query = format!(
                    "query SearchLinearIssues($first: Int, $filter: IssueFilter) {{ issues(first: $first, filter: $filter, orderBy: updatedAt) {{ nodes {{ {LINEAR_ISSUE_FIELDS} }} }} }}"
                );
                let data = linear_query(t, c, &query, Some(linear_search_variables(o))).await?;
                let issues: Vec<ExternalIssue> = items(at(&data, "/issues/nodes")).iter().map(map_linear_issue).collect();
                let total = issues.len() as u64;
                Ok((issues, total))
            }
        }
    }

    pub async fn get_issue(self, t: &dyn Transport, c: &Credentials, id_or_key: &str) -> Result<ExternalIssue, String> {
        match self {
            Self::Jira => {
                let base = trim_slashes(&c.base_url);
                let res = jira_get(t, format!("{base}/rest/api/3/issue/{}", encode_uri_component(id_or_key)), c).await?;
                if !res.ok() {
                    return Err(format!("Failed to fetch Jira issue {id_or_key}: {}", res.status));
                }
                Ok(map_jira_issue(&res.json(), &base, Some(id_or_key)))
            }
            Self::Linear => {
                let query = format!("query GetLinearIssue($id: String!) {{ issue(id: $id) {{ {LINEAR_ISSUE_FIELDS} }} }}");
                let data = linear_query(t, c, &query, Some(json!({ "id": id_or_key }))).await?;
                let node = at(&data, "/issue");
                if !is_truthy(node) {
                    return Err(format!("Linear issue not found: {id_or_key}"));
                }
                Ok(map_linear_issue(node))
            }
        }
    }

    pub async fn update_issue_status(self, t: &dyn Transport, c: &Credentials, id_or_key: &str, target: &str) -> Result<StatusUpdate, String> {
        match self {
            Self::Jira => {
                let base = trim_slashes(&c.base_url);
                let url = format!("{base}/rest/api/3/issue/{}/transitions", encode_uri_component(id_or_key));
                let res = jira_get(t, url.clone(), c).await?;
                if !res.ok() {
                    return Err(format!("Failed to get Jira transitions for {id_or_key}: {}", res.status));
                }
                let data = res.json();
                let transitions = items(at(&data, "/transitions"));
                let matched = transitions.iter().find(|tr| {
                    let name = truthy(at(tr, "/to/name")).or_else(|| truthy(at(tr, "/name"))).unwrap_or_default();
                    jira_status(&name) == target
                });
                let Some(matched) = matched else {
                    let raw = transitions.first().and_then(|tr| truthy(at(tr, "/name"))).unwrap_or_else(|| "Unknown".into());
                    return Ok(StatusUpdate { ok: false, new_status: target.into(), status_raw: raw });
                };
                let post = jira_request(Method::Post, url, c).json(&json!({ "transition": { "id": at(matched, "/id") } }));
                let res = t.send(post).await?;
                if !res.ok() {
                    return Err(format!("Failed to transition Jira issue {id_or_key}: {}", res.status));
                }
                Ok(StatusUpdate { ok: true, new_status: target.into(), status_raw: truthy(at(matched, "/name")).unwrap_or_else(|| target.into()) })
            }
            Self::Linear => {
                let data = linear_query(t, c, LINEAR_TEAM_STATES, Some(json!({ "id": id_or_key }))).await?;
                let states = items(at(&data, "/issue/team/states/nodes"));
                let matched = states.iter().find(|s| {
                    linear_state(&truthy(at(s, "/type")).unwrap_or_default(), &truthy(at(s, "/name")).unwrap_or_default()) == target
                });
                let Some(matched) = matched else {
                    let raw = states.first().and_then(|s| truthy(at(s, "/name"))).unwrap_or_else(|| "Unknown".into());
                    return Ok(StatusUpdate { ok: false, new_status: target.into(), status_raw: raw });
                };
                let data = linear_query(t, c, LINEAR_UPDATE_STATE, Some(json!({ "id": id_or_key, "stateId": at(matched, "/id") }))).await?;
                Ok(StatusUpdate {
                    ok: is_truthy(at(&data, "/issueUpdate/success")),
                    new_status: target.into(),
                    status_raw: string(at(matched, "/name")),
                })
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domains::integrations::MockTransport;

    fn creds(base: &str, user: Option<&str>) -> Credentials {
        Credentials { auth_type: "api_token".into(), base_url: base.into(), token: "secret-token".into(), email_or_username: user.map(Into::into) }
    }

    #[test]
    fn registry_knows_jira_and_linear_only() {
        assert_eq!(ProviderKind::get("jira").unwrap(), ProviderKind::Jira);
        assert_eq!(ProviderKind::get("linear").unwrap().as_str(), "linear");
        assert_eq!(ProviderKind::get("unsupported").unwrap_err(), "Issue tracker provider \"unsupported\" is not registered.");
        assert!(ProviderKind::get("github").is_err());
    }

    #[test]
    fn status_and_priority_mapping() {
        assert_eq!(jira_status("In Progress"), "in_progress");
        assert_eq!(jira_status("Code Review"), "in_review");
        assert_eq!(jira_status("Closed"), "done");
        assert_eq!(jira_status("Won't Do"), "cancelled");
        assert_eq!(jira_status("To Do"), "todo");
        assert_eq!(jira_priority("High"), "high");
        assert_eq!(jira_priority("Blocker"), "highest");
        assert_eq!(jira_priority("Trivial"), "lowest");
        assert_eq!(jira_priority("Lowest"), "low", "same check order as the TS");
        assert_eq!(linear_state("started", "In Progress"), "in_progress");
        assert_eq!(linear_state("started", "In Review"), "in_review");
        assert_eq!(linear_state("triage", ""), "backlog");
        assert_eq!(linear_priority(&json!(1)), "highest");
        assert_eq!(linear_priority(&json!(0)), "medium");
    }

    #[test]
    fn jql_is_built_and_quoted() {
        let o = SearchOptions { project_key: Some(" PROJ ".into()), query: Some("say \"hi\"".into()), ..Default::default() };
        assert_eq!(jira_jql(&o), "project = \"PROJ\" AND (summary ~ \"say \\\"hi\\\"\" OR text ~ \"say \\\"hi\\\"\")");
        assert_eq!(jira_jql(&SearchOptions::default()), "ORDER BY updated DESC");
    }

    #[tokio::test]
    async fn jira_authenticates_with_basic_auth() {
        let t = MockTransport::new().reply(
            200,
            json!({ "displayName": "Alice Engineer", "emailAddress": "alice@company.com", "avatarUrls": { "48x48": "https://avatar.example.com/alice.png" } }),
        );
        let res = ProviderKind::Jira.test_connection(&t, &creds("https://myteam.atlassian.net/", Some("alice@company.com"))).await;
        assert!(res.ok);
        assert_eq!(res.username, "Alice Engineer");
        assert_eq!(res.avatar_url.as_deref(), Some("https://avatar.example.com/alice.png"));
        let calls = t.requests();
        assert_eq!(calls[0].url, "https://myteam.atlassian.net/rest/api/3/myself");
        let auth = calls[0].header_value("authorization").unwrap();
        assert!(auth.starts_with("Basic "), "{auth}");
        assert!(!calls[0].url.contains("secret-token"));
    }

    #[tokio::test]
    async fn jira_falls_back_to_v2_and_reports_failures() {
        let t = MockTransport::new().reply(404, Value::Null).reply(200, json!({ "name": "legacy" }));
        let res = ProviderKind::Jira.test_connection(&t, &creds("https://jira.corp.example", None)).await;
        assert_eq!((res.ok, res.username.as_str()), (true, "legacy"));
        assert_eq!(t.requests()[0].header_value("authorization"), Some("Bearer secret-token"));
        assert_eq!(t.requests()[1].url, "https://jira.corp.example/rest/api/2/myself");

        let t = MockTransport::new().reply(401, Value::Null).reply(401, Value::Null);
        let res = ProviderKind::Jira.test_connection(&t, &creds("https://jira.corp.example", None)).await;
        assert_eq!(res.message.as_deref(), Some("Jira authentication failed: 401 Unauthorized"));
    }

    #[tokio::test]
    async fn private_instance_urls_are_blocked() {
        let t = MockTransport::new();
        let res = ProviderKind::Jira.test_connection(&t, &creds("http://169.254.169.254", None)).await;
        assert!(!res.ok);
        assert!(res.message.unwrap().contains("blocked"));
        assert!(t.requests().is_empty());
    }

    #[tokio::test]
    async fn jira_search_maps_issues() {
        let t = MockTransport::new().reply(
            200,
            json!({ "total": 1, "issues": [{
                "id": "10025", "key": "PROJ-42",
                "fields": {
                    "summary": "Implement distributed locks",
                    "description": { "type": "doc", "content": [{ "type": "paragraph", "content": [{ "type": "text", "text": "Prevent write race conditions" }] }] },
                    "status": { "name": "In Progress" }, "priority": { "name": "High" },
                    "assignee": { "displayName": "Alice Engineer" }, "project": { "key": "PROJ" },
                    "created": "2026-09-08T10:00:00.000Z", "updated": "2026-09-08T12:00:00.000Z"
                }
            }] }),
        );
        let o = SearchOptions { project_key: Some("PROJ".into()), query: Some("distributed".into()), ..Default::default() };
        let (issues, total) = ProviderKind::Jira.search_issues(&t, &creds("https://myteam.atlassian.net", None), &o).await.unwrap();
        assert_eq!(total, 1);
        let i = &issues[0];
        assert_eq!((i.key.as_str(), i.title.as_str(), i.status, i.priority), ("PROJ-42", "Implement distributed locks", "in_progress", "high"));
        assert_eq!(i.description.as_deref(), Some("Prevent write race conditions"));
        assert_eq!(i.url, "https://myteam.atlassian.net/browse/PROJ-42");
        assert!(t.requests()[0].url.contains("/rest/api/3/search?jql=project%20%3D%20%22PROJ%22%20AND"));
        assert!(t.requests()[0].url.ends_with("&maxResults=50"));
    }

    #[tokio::test]
    async fn jira_transitions_issue_status() {
        let t = MockTransport::new()
            .reply(200, json!({ "transitions": [{ "id": "31", "name": "Done", "to": { "name": "Done" } }, { "id": "21", "name": "In Review", "to": { "name": "In Review" } }] }))
            .reply(204, Value::Null);
        let res = ProviderKind::Jira.update_issue_status(&t, &creds("https://myteam.atlassian.net", None), "PROJ-42", "done").await.unwrap();
        assert!(res.ok);
        assert_eq!(res.new_status, "done");
        let post = &t.requests()[1];
        assert_eq!(post.method, Method::Post);
        assert_eq!(post.url, "https://myteam.atlassian.net/rest/api/3/issue/PROJ-42/transitions");
        assert_eq!(post.body.as_deref(), Some(r#"{"transition":{"id":"31"}}"#));

        let t = MockTransport::new().reply(200, json!({ "transitions": [{ "id": "1", "name": "Start" }] }));
        let res = ProviderKind::Jira.update_issue_status(&t, &creds("https://x.example", None), "P-1", "cancelled").await.unwrap();
        assert_eq!((res.ok, res.status_raw.as_str()), (false, "Start"));
    }

    #[tokio::test]
    async fn linear_authenticates_via_viewer_query() {
        let t = MockTransport::new().reply(
            200,
            json!({ "data": { "viewer": { "id": "usr-linear-1", "name": "Bob Linear", "email": "bob@linear.app", "avatarUrl": "https://avatar.example.com/bob.png" } } }),
        );
        let mut c = creds("https://api.linear.app/graphql", None);
        c.token = "lin_api_testtoken123".into();
        let res = ProviderKind::Linear.test_connection(&t, &c).await;
        assert!(res.ok);
        assert_eq!(res.username, "Bob Linear");
        let call = &t.requests()[0];
        assert_eq!((call.method, call.url.as_str()), (Method::Post, "https://api.linear.app/graphql"));
        assert_eq!(call.header_value("authorization"), Some("lin_api_testtoken123"));
        let body: Value = serde_json::from_str(call.body.as_deref().unwrap()).unwrap();
        assert!(body.get("variables").is_none());

        c.auth_type = "oauth".into();
        assert_eq!(linear_auth_header(&c), "Bearer lin_api_testtoken123");
        assert_eq!(linear_endpoint("https://api.linear.app/").0, "https://api.linear.app/graphql");
    }

    #[tokio::test]
    async fn linear_errors_are_redacted() {
        let t = MockTransport::new().reply(200, json!({ "errors": [{ "message": "bad token ghp_abcdefghijklmnopqrstuvwxyz0123456789AB" }] }));
        let res = ProviderKind::Linear.test_connection(&t, &creds("https://api.linear.app", None)).await;
        let msg = res.message.unwrap();
        assert!(msg.starts_with("Linear GraphQL error:") && !msg.contains("ghp_"), "{msg}");
    }

    #[tokio::test]
    async fn linear_search_maps_issues_and_filters() {
        let t = MockTransport::new().reply(
            200,
            json!({ "data": { "issues": { "nodes": [{
                "id": "lin-issue-100", "identifier": "ENG-101", "title": "Fix cache stampede in memory buffer",
                "description": "Use mutex locking", "url": "https://linear.app/team/issue/ENG-101",
                "createdAt": "2026-09-08T08:00:00Z", "updatedAt": "2026-09-08T09:00:00Z", "priority": 1,
                "state": { "id": "state-started", "name": "In Progress", "type": "started" },
                "assignee": { "id": "u-1", "name": "Bob Linear" }, "team": { "id": "t-eng", "key": "ENG" }
            }] } } }),
        );
        let o = SearchOptions { query: Some("cache stampede".into()), project_key: Some("ENG".into()), ..Default::default() };
        let (issues, total) = ProviderKind::Linear.search_issues(&t, &creds("https://api.linear.app/graphql", None), &o).await.unwrap();
        assert_eq!(total, 1);
        let i = &issues[0];
        assert_eq!((i.key.as_str(), i.status, i.priority, i.project_key.as_str()), ("ENG-101", "in_progress", "highest", "ENG"));
        assert_eq!(i.assignee.as_deref(), Some("Bob Linear"));
        let body: Value = serde_json::from_str(t.requests()[0].body.as_deref().unwrap()).unwrap();
        assert_eq!(body["variables"]["first"], 50);
        assert_eq!(body["variables"]["filter"]["team"]["key"]["eq"], "ENG");
    }

    #[tokio::test]
    async fn linear_updates_status_via_team_states() {
        let t = MockTransport::new()
            .reply(200, json!({ "data": { "issue": { "id": "lin-issue-100", "team": { "states": { "nodes": [
                { "id": "state-done", "name": "Completed", "type": "completed" },
                { "id": "state-progress", "name": "In Progress", "type": "started" }
            ] } } } } }))
            .reply(200, json!({ "data": { "issueUpdate": { "success": true } } }));
        let res = ProviderKind::Linear.update_issue_status(&t, &creds("https://api.linear.app", None), "lin-issue-100", "done").await.unwrap();
        assert_eq!((res.ok, res.status_raw.as_str()), (true, "Completed"));
        let body: Value = serde_json::from_str(t.requests()[1].body.as_deref().unwrap()).unwrap();
        assert_eq!(body["variables"], json!({ "id": "lin-issue-100", "stateId": "state-done" }));
    }
}
