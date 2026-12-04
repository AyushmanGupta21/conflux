//! GitHub / GitLab / Bitbucket REST clients (port of `git/remote/githubProvider.ts`,
//! `gitlabProvider.ts`, `bitbucketProvider.ts`, `gitProviderRegistry.ts`).
//!
//! Requests go through the shared rustls client. The token only ever appears in the
//! `Authorization` / `PRIVATE-TOKEN` header (reqwest drops it on cross-host redirects); it is
//! never put in a URL, an error message or a log line. JSON mapping is kept in pure functions
//! so it can be tested without the network.

use std::time::Duration;

use base64::Engine;
use serde::Serialize;
use serde_json::Value;

use crate::services::{http, redact};

const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProviderKind {
    Github,
    Gitlab,
    Bitbucket,
}

impl ProviderKind {
    pub const ALL: [&'static str; 3] = ["github", "gitlab", "bitbucket"];

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "github" => Some(Self::Github),
            "gitlab" => Some(Self::Gitlab),
            "bitbucket" => Some(Self::Bitbucket),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Github => "github",
            Self::Gitlab => "gitlab",
            Self::Bitbucket => "bitbucket",
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Github => "GitHub",
            Self::Gitlab => "GitLab",
            Self::Bitbucket => "Bitbucket",
        }
    }
}

/// Credentials for one request. Deliberately not `Debug`: the token must never be formatted.
pub struct Credentials {
    pub auth_type: String,
    pub token: String,
    pub username: Option<String>,
    pub instance_url: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct DiscoveryOptions {
    pub query: Option<String>,
    pub visibility: Option<String>,
    pub page: Option<u32>,
    pub per_page: Option<u32>,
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

/// Mirrors `gitRemoteRepositorySchema`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RemoteRepository {
    pub id: String,
    pub provider: &'static str,
    pub connection_id: String,
    pub full_name: String,
    pub name: String,
    pub owner: String,
    pub description: Option<String>,
    pub is_private: bool,
    pub default_branch: String,
    pub clone_url_http: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub clone_url_ssh: Option<String>,
    pub web_url: String,
    pub stars_count: u64,
    pub forks_count: u64,
    pub open_issues_count: u64,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct RemoteBranch {
    pub name: String,
    pub commit_sha: String,
    pub is_protected: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct RemotePullRequest {
    pub id: String,
    pub number: i64,
    pub title: String,
    pub description: String,
    pub status: &'static str,
    pub source_branch: String,
    pub target_branch: String,
    pub author: String,
    pub web_url: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct RemoteCheck {
    pub id: String,
    pub name: String,
    pub status: &'static str,
    pub conclusion: Option<&'static str>,
    pub details_url: Option<String>,
    pub started_at: Option<String>,
    pub completed_at: Option<String>,
}

// ------------------------------------------------------------------ JS-like JSON helpers

fn at<'a>(v: &'a Value, pointer: &str) -> &'a Value {
    v.pointer(pointer).unwrap_or(&Value::Null)
}

/// `value || undefined` for strings.
fn truthy(v: &Value) -> Option<String> {
    v.as_str().filter(|s| !s.is_empty()).map(str::to_string)
}

fn str_or(v: &Value, default: &str) -> String {
    truthy(v).unwrap_or_else(|| default.to_string())
}

fn string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        Value::Bool(b) => b.to_string(),
        _ => String::new(),
    }
}

fn opt_string(v: &Value) -> Option<String> {
    v.as_str().map(str::to_string)
}

fn count(v: &Value) -> u64 {
    v.as_u64().or_else(|| v.as_f64().filter(|f| *f > 0.0).map(|f| f as u64)).unwrap_or(0)
}

fn is_truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

fn items(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or(&[])
}

/// JavaScript `encodeURIComponent`.
pub fn encode_uri_component(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

// ------------------------------------------------------------------ mapping (pure)

pub fn map_github_repo(r: &Value) -> RemoteRepository {
    let full_name = string(at(r, "/full_name"));
    let owner = truthy(at(r, "/owner/login"))
        .unwrap_or_else(|| if full_name.is_empty() { "unknown".into() } else { full_name.split('/').next().unwrap_or("").to_string() });
    RemoteRepository {
        id: string(at(r, "/id")),
        provider: "github",
        connection_id: String::new(),
        name: string(at(r, "/name")),
        full_name,
        owner,
        description: opt_string(at(r, "/description")),
        is_private: is_truthy(at(r, "/private")),
        default_branch: str_or(at(r, "/default_branch"), "main"),
        clone_url_http: string(at(r, "/clone_url")),
        clone_url_ssh: opt_string(at(r, "/ssh_url")),
        web_url: string(at(r, "/html_url")),
        stars_count: count(at(r, "/stargazers_count")),
        forks_count: count(at(r, "/forks_count")),
        open_issues_count: count(at(r, "/open_issues_count")),
        updated_at: truthy(at(r, "/updated_at")).unwrap_or_else(now_iso),
    }
}

pub fn map_gitlab_repo(p: &Value) -> RemoteRepository {
    RemoteRepository {
        id: string(at(p, "/id")),
        provider: "gitlab",
        connection_id: String::new(),
        full_name: string(at(p, "/path_with_namespace")),
        name: string(at(p, "/name")),
        owner: str_or(at(p, "/namespace/path"), ""),
        description: opt_string(at(p, "/description")),
        is_private: at(p, "/visibility").as_str() == Some("private"),
        default_branch: str_or(at(p, "/default_branch"), "main"),
        clone_url_http: string(at(p, "/http_url_to_repo")),
        clone_url_ssh: opt_string(at(p, "/ssh_url_to_repo")),
        web_url: string(at(p, "/web_url")),
        stars_count: count(at(p, "/star_count")),
        forks_count: count(at(p, "/forks_count")),
        open_issues_count: count(at(p, "/open_issues_count")),
        updated_at: truthy(at(p, "/last_activity_at")).unwrap_or_else(now_iso),
    }
}

pub fn map_bitbucket_repo(r: &Value) -> RemoteRepository {
    let clone_link = |name: &str| items(at(r, "/links/clone")).iter().find(|c| at(c, "/name").as_str() == Some(name)).and_then(|c| truthy(at(c, "/href")));
    RemoteRepository {
        id: truthy(at(r, "/uuid")).unwrap_or_else(|| string(at(r, "/full_name"))),
        provider: "bitbucket",
        connection_id: String::new(),
        full_name: string(at(r, "/full_name")),
        name: string(at(r, "/name")),
        owner: truthy(at(r, "/owner/username")).or_else(|| truthy(at(r, "/workspace/slug"))).unwrap_or_default(),
        description: opt_string(at(r, "/description")),
        is_private: is_truthy(at(r, "/is_private")),
        default_branch: str_or(at(r, "/mainbranch/name"), "main"),
        clone_url_http: clone_link("https").unwrap_or_default(),
        clone_url_ssh: clone_link("ssh"),
        web_url: str_or(at(r, "/links/html/href"), ""),
        stars_count: 0,
        forks_count: 0,
        open_issues_count: 0,
        updated_at: truthy(at(r, "/updated_on")).unwrap_or_else(now_iso),
    }
}

pub fn map_github_pr(pr: &Value) -> RemotePullRequest {
    let status = if is_truthy(at(pr, "/merged_at")) {
        "merged"
    } else if at(pr, "/state").as_str() == Some("closed") {
        "closed"
    } else if is_truthy(at(pr, "/draft")) {
        "draft"
    } else {
        "open"
    };
    RemotePullRequest {
        id: string(at(pr, "/id")),
        number: at(pr, "/number").as_i64().unwrap_or(0),
        title: string(at(pr, "/title")),
        description: str_or(at(pr, "/body"), ""),
        status,
        source_branch: str_or(at(pr, "/head/ref"), ""),
        target_branch: str_or(at(pr, "/base/ref"), "main"),
        author: str_or(at(pr, "/user/login"), "unknown"),
        web_url: string(at(pr, "/html_url")),
        created_at: string(at(pr, "/created_at")),
        updated_at: string(at(pr, "/updated_at")),
    }
}

pub fn map_gitlab_mr(mr: &Value) -> RemotePullRequest {
    let status = match at(mr, "/state").as_str() {
        Some("merged") => "merged",
        Some("closed") => "closed",
        _ if is_truthy(at(mr, "/work_in_progress")) || is_truthy(at(mr, "/draft")) => "draft",
        _ => "open",
    };
    RemotePullRequest {
        id: string(at(mr, "/id")),
        number: at(mr, "/iid").as_i64().unwrap_or(0),
        title: string(at(mr, "/title")),
        description: str_or(at(mr, "/description"), ""),
        status,
        source_branch: str_or(at(mr, "/source_branch"), ""),
        target_branch: str_or(at(mr, "/target_branch"), "main"),
        author: str_or(at(mr, "/author/username"), "unknown"),
        web_url: string(at(mr, "/web_url")),
        created_at: string(at(mr, "/created_at")),
        updated_at: string(at(mr, "/updated_at")),
    }
}

pub fn map_bitbucket_pr(pr: &Value) -> RemotePullRequest {
    let status = match at(pr, "/state").as_str() {
        Some("MERGED") => "merged",
        Some("DECLINED") => "closed",
        _ => "open",
    };
    RemotePullRequest {
        id: string(at(pr, "/id")),
        number: at(pr, "/id").as_i64().unwrap_or(0),
        title: string(at(pr, "/title")),
        description: str_or(at(pr, "/description"), ""),
        status,
        source_branch: str_or(at(pr, "/source/branch/name"), ""),
        target_branch: str_or(at(pr, "/destination/branch/name"), "main"),
        author: truthy(at(pr, "/author/display_name")).or_else(|| truthy(at(pr, "/author/username"))).unwrap_or_else(|| "unknown".into()),
        web_url: str_or(at(pr, "/links/html/href"), ""),
        created_at: string(at(pr, "/created_on")),
        updated_at: string(at(pr, "/updated_on")),
    }
}

pub fn map_github_check(c: &Value) -> RemoteCheck {
    let status = match at(c, "/status").as_str() {
        Some("queued") => "queued",
        Some("in_progress") => "in_progress",
        _ => "completed",
    };
    let conclusion = match at(c, "/conclusion").as_str() {
        Some("success") => Some("success"),
        Some("failure") => Some("failure"),
        Some("neutral") => Some("neutral"),
        Some("cancelled") => Some("cancelled"),
        Some("timed_out") => Some("timed_out"),
        _ => None,
    };
    RemoteCheck {
        id: string(at(c, "/id")),
        name: string(at(c, "/name")),
        status,
        conclusion,
        details_url: opt_string(at(c, "/html_url")),
        started_at: opt_string(at(c, "/started_at")),
        completed_at: opt_string(at(c, "/completed_at")),
    }
}

pub fn map_gitlab_status(s: &Value) -> RemoteCheck {
    let raw = at(s, "/status").as_str();
    let status = match raw {
        Some("pending" | "created") => "queued",
        Some("running") => "in_progress",
        _ => "completed",
    };
    let conclusion = match raw {
        Some("success") => Some("success"),
        Some("failed") => Some("failure"),
        Some("canceled") => Some("cancelled"),
        _ => None,
    };
    RemoteCheck {
        id: string(at(s, "/id")),
        name: string(at(s, "/name")),
        status,
        conclusion,
        details_url: opt_string(at(s, "/target_url")),
        started_at: opt_string(at(s, "/started_at")),
        completed_at: opt_string(at(s, "/finished_at")),
    }
}

pub fn map_bitbucket_status(s: &Value) -> RemoteCheck {
    let state = at(s, "/state").as_str();
    let conclusion = match state {
        Some("SUCCESSFUL") => Some("success"),
        Some("FAILED") => Some("failure"),
        Some("STOPPED") => Some("cancelled"),
        _ => None,
    };
    RemoteCheck {
        id: truthy(at(s, "/key")).or_else(|| truthy(at(s, "/uuid"))).unwrap_or_else(|| string(at(s, "/name"))),
        name: truthy(at(s, "/name")).unwrap_or_else(|| string(at(s, "/key"))),
        status: if state == Some("INPROGRESS") { "in_progress" } else { "completed" },
        conclusion,
        details_url: opt_string(at(s, "/url")),
        started_at: opt_string(at(s, "/created_on")),
        completed_at: opt_string(at(s, "/updated_on")),
    }
}

// ------------------------------------------------------------------ requests

impl ProviderKind {
    pub fn base_url(self, instance_url: Option<&str>) -> String {
        let custom = instance_url.map(str::trim).filter(|u| !u.is_empty()).map(|u| u.trim_end_matches('/').to_string());
        match (self, custom) {
            (Self::Github, Some(u)) if u.ends_with("/api/v3") => u,
            (Self::Github, Some(u)) => format!("{u}/api/v3"),
            (Self::Github, None) => "https://api.github.com".into(),
            (Self::Gitlab, Some(u)) if u.ends_with("/api/v4") => u,
            (Self::Gitlab, Some(u)) => format!("{u}/api/v4"),
            (Self::Gitlab, None) => "https://gitlab.com/api/v4".into(),
            (Self::Bitbucket, Some(u)) => u,
            (Self::Bitbucket, None) => "https://api.bitbucket.org/2.0".into(),
        }
    }

    pub fn auth_headers(self, c: &Credentials) -> Vec<(&'static str, String)> {
        let token = c.token.trim();
        match self {
            Self::Github => vec![
                ("Accept", "application/vnd.github.v3+json".into()),
                ("Authorization", format!("Bearer {token}")),
                ("User-Agent", "CONFLUX-Desktop".into()),
            ],
            _ if c.auth_type == "oauth" => vec![("Authorization", format!("Bearer {token}")), ("Accept", "application/json".into())],
            Self::Gitlab => vec![("PRIVATE-TOKEN", token.to_string()), ("Accept", "application/json".into())],
            Self::Bitbucket => {
                let user = c.username.as_deref().map(str::trim).filter(|u| !u.is_empty()).unwrap_or("user");
                let encoded = base64::engine::general_purpose::STANDARD.encode(format!("{user}:{token}"));
                vec![("Authorization", format!("Basic {encoded}")), ("Accept", "application/json".into())]
            }
        }
    }

    pub fn repositories_url(self, base: &str, o: &DiscoveryOptions) -> String {
        let per_page = o.per_page.unwrap_or(30);
        let page = o.page.unwrap_or(1);
        let query = o.query.as_deref().map(str::trim).filter(|q| !q.is_empty());
        let visibility = o.visibility.as_deref().filter(|v| !v.is_empty() && *v != "all");
        match self {
            Self::Github => match query {
                Some(q) => format!("{base}/search/repositories?q={}&per_page={per_page}&page={page}", encode_uri_component(&format!("{q} in:name"))),
                None => {
                    let vis = visibility.map(|v| format!("&visibility={v}")).unwrap_or_default();
                    format!("{base}/user/repos?sort=updated&per_page={per_page}&page={page}{vis}")
                }
            },
            Self::Gitlab => {
                let mut url = format!("{base}/projects?membership=true&order_by=updated_at&sort=desc&per_page={per_page}&page={page}");
                if let Some(q) = query {
                    url.push_str(&format!("&search={}", encode_uri_component(q)));
                }
                if let Some(v) = visibility {
                    url.push_str(&format!("&visibility={v}"));
                }
                url
            }
            Self::Bitbucket => {
                let mut url = format!("{base}/repositories?role=member&sort=-updated_on&pagelen={per_page}&page={page}");
                if let Some(q) = query {
                    url.push_str(&format!("&q=name ~ \"{}\"", encode_uri_component(q)));
                }
                match visibility {
                    Some("private") => url.push_str("&q=is_private=true"),
                    Some("public") => url.push_str("&q=is_private=false"),
                    _ => {}
                }
                url
            }
        }
    }

    fn repo_path(self, base: &str, full_name: &str) -> String {
        match self {
            Self::Github => format!("{base}/repos/{full_name}"),
            Self::Gitlab => format!("{base}/projects/{}", encode_uri_component(full_name)),
            Self::Bitbucket => format!("{base}/repositories/{full_name}"),
        }
    }

    async fn get(self, url: &str, c: &Credentials) -> Result<reqwest::Response, String> {
        let mut req = http::client().get(url).timeout(REQUEST_TIMEOUT);
        for (k, v) in self.auth_headers(c) {
            req = req.header(k, v);
        }
        req.send().await.map_err(|e| redact::redact(&e.without_url().to_string()))
    }

    async fn get_json(self, url: &str, c: &Credentials, failure: impl FnOnce(reqwest::StatusCode) -> String) -> Result<(Value, reqwest::header::HeaderMap), String> {
        let res = self.get(url, c).await?;
        if !res.status().is_success() {
            return Err(failure(res.status()));
        }
        let headers = res.headers().clone();
        let body = res.json::<Value>().await.map_err(|e| format!("{} returned an unreadable response: {}", self.label(), e.without_url()))?;
        Ok((body, headers))
    }

    pub async fn test_connection(self, c: &Credentials) -> TestResult {
        let url = format!("{}/user", self.base_url(c.instance_url.as_deref()));
        let res = match self.get(&url, c).await {
            Ok(res) => res,
            Err(e) => return TestResult::failed(e),
        };
        let status = res.status();
        if !status.is_success() {
            let text: String = res.text().await.unwrap_or_default().chars().take(500).collect();
            return TestResult::failed(format!("{} returned status {}: {}", self.label(), status.as_u16(), redact::redact(&text)));
        }
        let scopes_header = res.headers().get("x-oauth-scopes").and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
        let data = match res.json::<Value>().await {
            Ok(d) => d,
            Err(e) => return TestResult::failed(e.without_url().to_string()),
        };
        match self {
            Self::Github => TestResult {
                ok: true,
                username: string(at(&data, "/login")),
                scopes: if scopes_header.is_empty() {
                    vec!["repo".into()]
                } else {
                    scopes_header.split(',').map(str::trim).filter(|s| !s.is_empty()).map(str::to_string).collect()
                },
                avatar_url: truthy(at(&data, "/avatar_url")),
                message: None,
            },
            Self::Gitlab => TestResult {
                ok: true,
                username: string(at(&data, "/username")),
                scopes: vec!["api".into(), "read_repository".into(), "write_repository".into()],
                avatar_url: truthy(at(&data, "/avatar_url")),
                message: None,
            },
            Self::Bitbucket => TestResult {
                ok: true,
                username: truthy(at(&data, "/username"))
                    .or_else(|| truthy(at(&data, "/display_name")))
                    .or_else(|| c.username.clone().filter(|u| !u.is_empty()))
                    .unwrap_or_else(|| "bitbucket-user".into()),
                scopes: vec!["repository".into(), "pullrequest".into()],
                avatar_url: truthy(at(&data, "/links/avatar/href")),
                message: None,
            },
        }
    }

    pub async fn list_repositories(self, c: &Credentials, o: &DiscoveryOptions) -> Result<(Vec<RemoteRepository>, u64), String> {
        let url = self.repositories_url(&self.base_url(c.instance_url.as_deref()), o);
        let what = match self {
            Self::Github => "GitHub repositories",
            Self::Gitlab => "GitLab projects",
            Self::Bitbucket => "Bitbucket repositories",
        };
        let (data, headers) = self
            .get_json(&url, c, |s| format!("Failed to list {what}: {} {}", s.as_u16(), s.canonical_reason().unwrap_or("")))
            .await?;
        Ok(match self {
            Self::Github => {
                let raw = if data.is_array() { items(&data) } else { items(at(&data, "/items")) };
                let total = if data.is_array() { raw.len() as u64 } else { at(&data, "/total_count").as_u64().unwrap_or(raw.len() as u64) };
                (raw.iter().map(map_github_repo).collect(), total)
            }
            Self::Gitlab => {
                let raw = items(&data);
                let total = headers.get("x-total").and_then(|v| v.to_str().ok()).and_then(|v| v.trim().parse().ok()).unwrap_or(raw.len() as u64);
                (raw.iter().map(map_gitlab_repo).collect(), total)
            }
            Self::Bitbucket => {
                let raw = items(at(&data, "/values"));
                let total = at(&data, "/size").as_u64().unwrap_or(raw.len() as u64);
                (raw.iter().map(map_bitbucket_repo).collect(), total)
            }
        })
    }

    pub async fn get_repository(self, c: &Credentials, full_name: &str) -> Result<RemoteRepository, String> {
        let url = self.repo_path(&self.base_url(c.instance_url.as_deref()), full_name);
        let label = match self {
            Self::Gitlab => "GitLab project".to_string(),
            _ => format!("{} repository", self.label()),
        };
        let (data, _) = self.get_json(&url, c, |s| format!("Failed to fetch {label} {full_name}: {}", s.as_u16())).await?;
        Ok(match self {
            Self::Github => map_github_repo(&data),
            Self::Gitlab => map_gitlab_repo(&data),
            Self::Bitbucket => map_bitbucket_repo(&data),
        })
    }

    pub async fn list_branches(self, c: &Credentials, full_name: &str) -> Result<Vec<RemoteBranch>, String> {
        let repo = self.repo_path(&self.base_url(c.instance_url.as_deref()), full_name);
        let url = match self {
            Self::Github => format!("{repo}/branches?per_page=100"),
            Self::Gitlab => format!("{repo}/repository/branches?per_page=100"),
            Self::Bitbucket => format!("{repo}/refs/branches?pagelen=100"),
        };
        let (data, _) = self.get_json(&url, c, |s| format!("Failed to list branches for {full_name}: {}", s.as_u16())).await?;
        Ok(match self {
            Self::Github => items(&data)
                .iter()
                .map(|b| RemoteBranch { name: string(at(b, "/name")), commit_sha: string(at(b, "/commit/sha")), is_protected: is_truthy(at(b, "/protected")) })
                .collect(),
            Self::Gitlab => items(&data)
                .iter()
                .map(|b| RemoteBranch { name: string(at(b, "/name")), commit_sha: string(at(b, "/commit/id")), is_protected: is_truthy(at(b, "/protected")) })
                .collect(),
            Self::Bitbucket => items(at(&data, "/values"))
                .iter()
                .map(|b| RemoteBranch { name: string(at(b, "/name")), commit_sha: str_or(at(b, "/target/hash"), ""), is_protected: false })
                .collect(),
        })
    }

    pub async fn list_pull_requests(self, c: &Credentials, full_name: &str, status: &str) -> Result<Vec<RemotePullRequest>, String> {
        let repo = self.repo_path(&self.base_url(c.instance_url.as_deref()), full_name);
        let url = match self {
            Self::Github => {
                let state = match status {
                    "all" => "all",
                    "closed" => "closed",
                    _ => "open",
                };
                format!("{repo}/pulls?state={state}&per_page=50")
            }
            Self::Gitlab => {
                let state = match status {
                    "all" => "all",
                    "closed" => "closed",
                    "merged" => "merged",
                    _ => "opened",
                };
                format!("{repo}/merge_requests?state={state}&per_page=50")
            }
            Self::Bitbucket => match status {
                "all" => format!("{repo}/pullrequests"),
                "closed" => format!("{repo}/pullrequests?state=DECLINED"),
                "merged" => format!("{repo}/pullrequests?state=MERGED"),
                _ => format!("{repo}/pullrequests?state=OPEN"),
            },
        };
        let (data, _) = self.get_json(&url, c, |s| format!("Failed to list pull requests for {full_name}: {}", s.as_u16())).await?;
        Ok(match self {
            Self::Github => items(&data).iter().map(map_github_pr).collect(),
            Self::Gitlab => items(&data).iter().map(map_gitlab_mr).collect(),
            Self::Bitbucket => items(at(&data, "/values")).iter().map(map_bitbucket_pr).collect(),
        })
    }

    pub async fn list_checks(self, c: &Credentials, full_name: &str, git_ref: &str) -> Result<Vec<RemoteCheck>, String> {
        let repo = self.repo_path(&self.base_url(c.instance_url.as_deref()), full_name);
        let r = encode_uri_component(git_ref);
        let url = match self {
            Self::Github => format!("{repo}/commits/{r}/check-runs"),
            Self::Gitlab => format!("{repo}/repository/commits/{r}/statuses"),
            Self::Bitbucket => format!("{repo}/commit/{r}/statuses"),
        };
        let (data, _) = self.get_json(&url, c, |s| format!("Failed to list check runs for {full_name}@{git_ref}: {}", s.as_u16())).await?;
        Ok(match self {
            Self::Github => items(at(&data, "/check_runs")).iter().map(map_github_check).collect(),
            Self::Gitlab => items(&data).iter().map(map_gitlab_status).collect(),
            Self::Bitbucket => items(at(&data, "/values")).iter().map(map_bitbucket_status).collect(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn creds(auth: &str, user: Option<&str>, instance: Option<&str>) -> Credentials {
        Credentials { auth_type: auth.into(), token: " tok-123 ".into(), username: user.map(Into::into), instance_url: instance.map(Into::into) }
    }

    #[test]
    fn registry_parses_known_providers_only() {
        for p in ProviderKind::ALL {
            assert_eq!(ProviderKind::parse(p).map(ProviderKind::as_str), Some(p));
        }
        assert_eq!(ProviderKind::parse("gitea"), None);
    }

    #[test]
    fn base_urls_and_auth_headers() {
        assert_eq!(ProviderKind::Github.base_url(None), "https://api.github.com");
        assert_eq!(ProviderKind::Github.base_url(Some("https://ghe.corp/")), "https://ghe.corp/api/v3");
        assert_eq!(ProviderKind::Github.base_url(Some("https://ghe.corp/api/v3")), "https://ghe.corp/api/v3");
        assert_eq!(ProviderKind::Gitlab.base_url(Some("https://gl.corp")), "https://gl.corp/api/v4");
        assert_eq!(ProviderKind::Bitbucket.base_url(Some(" ")), "https://api.bitbucket.org/2.0");

        let gh = ProviderKind::Github.auth_headers(&creds("pat", None, None));
        assert!(gh.contains(&("Authorization", "Bearer tok-123".into())));
        let gl = ProviderKind::Gitlab.auth_headers(&creds("pat", None, None));
        assert!(gl.contains(&("PRIVATE-TOKEN", "tok-123".into())));
        let gl_oauth = ProviderKind::Gitlab.auth_headers(&creds("oauth", None, None));
        assert!(gl_oauth.contains(&("Authorization", "Bearer tok-123".into())));
        let bb = ProviderKind::Bitbucket.auth_headers(&creds("app", Some("alice"), None));
        let expected = base64::engine::general_purpose::STANDARD.encode("alice:tok-123");
        assert!(bb.contains(&("Authorization", format!("Basic {expected}"))));
    }

    #[test]
    fn discovery_urls() {
        let o = DiscoveryOptions { query: Some(" my repo ".into()), ..Default::default() };
        assert_eq!(
            ProviderKind::Github.repositories_url("https://api.github.com", &o),
            "https://api.github.com/search/repositories?q=my%20repo%20in%3Aname&per_page=30&page=1"
        );
        let o = DiscoveryOptions { visibility: Some("private".into()), page: Some(2), per_page: Some(10), ..Default::default() };
        assert_eq!(ProviderKind::Github.repositories_url("B", &o), "B/user/repos?sort=updated&per_page=10&page=2&visibility=private");
        assert!(ProviderKind::Gitlab.repositories_url("B", &o).ends_with("&visibility=private"));
        assert!(ProviderKind::Bitbucket.repositories_url("B", &o).ends_with("&q=is_private=true"));
        assert_eq!(ProviderKind::Gitlab.repo_path("B", "group/sub/proj"), "B/projects/group%2Fsub%2Fproj");
    }

    #[test]
    fn maps_repositories() {
        let gh = map_github_repo(&json!({
            "id": 42, "full_name": "acme/api", "name": "api", "owner": { "login": "acme" }, "description": null,
            "private": true, "default_branch": "develop", "clone_url": "https://github.com/acme/api.git",
            "ssh_url": "git@github.com:acme/api.git", "html_url": "https://github.com/acme/api", "stargazers_count": 5,
            "updated_at": "2026-01-02T00:00:00Z"
        }));
        assert_eq!((gh.id.as_str(), gh.owner.as_str(), gh.is_private, gh.default_branch.as_str(), gh.stars_count), ("42", "acme", true, "develop", 5));
        assert_eq!(gh.description, None);
        let v = serde_json::to_value(&gh).unwrap();
        assert!(v["description"].is_null());
        assert_eq!(v["cloneUrlSsh"], "git@github.com:acme/api.git");

        let no_owner = map_github_repo(&json!({ "id": 1, "full_name": "org/x", "name": "x" }));
        assert_eq!((no_owner.owner.as_str(), no_owner.default_branch.as_str()), ("org", "main"));

        let gl = map_gitlab_repo(&json!({ "id": 7, "path_with_namespace": "g/p", "name": "p", "namespace": { "path": "g" }, "visibility": "private", "star_count": 3 }));
        assert_eq!((gl.full_name.as_str(), gl.owner.as_str(), gl.is_private, gl.stars_count), ("g/p", "g", true, 3));

        let bb = map_bitbucket_repo(&json!({
            "uuid": "{u}", "full_name": "team/r", "name": "r", "workspace": { "slug": "team" }, "is_private": false,
            "links": { "clone": [{ "name": "https", "href": "https://bb.org/team/r.git" }, { "name": "ssh", "href": "git@bb.org:team/r.git" }], "html": { "href": "https://bb.org/team/r" } }
        }));
        assert_eq!((bb.id.as_str(), bb.owner.as_str(), bb.clone_url_http.as_str()), ("{u}", "team", "https://bb.org/team/r.git"));
        assert_eq!(bb.clone_url_ssh.as_deref(), Some("git@bb.org:team/r.git"));
    }

    #[test]
    fn maps_pull_requests_and_checks() {
        assert_eq!(map_github_pr(&json!({ "id": 1, "number": 3, "merged_at": "x", "state": "closed" })).status, "merged");
        assert_eq!(map_github_pr(&json!({ "state": "closed" })).status, "closed");
        let draft = map_github_pr(&json!({ "state": "open", "draft": true, "head": { "ref": "feat" }, "user": { "login": "bob" } }));
        assert_eq!((draft.status, draft.source_branch.as_str(), draft.target_branch.as_str(), draft.author.as_str()), ("draft", "feat", "main", "bob"));

        assert_eq!(map_gitlab_mr(&json!({ "state": "opened", "work_in_progress": true, "iid": 9 })).status, "draft");
        assert_eq!(map_gitlab_mr(&json!({ "state": "merged", "iid": 9 })).number, 9);
        assert_eq!(map_bitbucket_pr(&json!({ "id": 4, "state": "DECLINED" })).status, "closed");

        let c = map_github_check(&json!({ "id": 5, "name": "ci", "status": "completed", "conclusion": "timed_out" }));
        assert_eq!((c.status, c.conclusion), ("completed", Some("timed_out")));
        let s = map_gitlab_status(&json!({ "id": 6, "name": "build", "status": "failed" }));
        assert_eq!((s.status, s.conclusion), ("completed", Some("failure")));
        assert_eq!(map_gitlab_status(&json!({ "status": "running" })).status, "in_progress");
        let b = map_bitbucket_status(&json!({ "key": "k", "state": "INPROGRESS" }));
        assert_eq!((b.id.as_str(), b.name.as_str(), b.status, b.conclusion), ("k", "k", "in_progress", None));
    }

    #[test]
    fn encodes_like_javascript() {
        assert_eq!(encode_uri_component("a b/c?d=é"), "a%20b%2Fc%3Fd%3D%C3%A9");
        assert_eq!(encode_uri_component("A-z_0.!~*'()"), "A-z_0.!~*'()");
    }
}
