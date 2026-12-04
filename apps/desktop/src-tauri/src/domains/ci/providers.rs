//! GitHub Actions / GitLab CI REST clients (port of `ci/githubActionsProvider.ts`,
//! `ci/gitlabCiProvider.ts`, `ci/ciProviderRegistry.ts`).
//!
//! The token only travels in the `Authorization` / `PRIVATE-TOKEN` header. User-supplied
//! instance URLs (GitHub Enterprise, self-hosted GitLab) are SSRF-checked; the public hosts
//! are fixed. Path segments that come from the renderer or the database are percent-encoded so
//! they cannot change the request path. JSON mapping is pure so it is tested without a network.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::db::now_ms;
use crate::domains::checks::tail_chars;
use crate::domains::integrations::{at, encode_uri_component, is_truthy, items, json_ms, string, trim_slashes, truthy, HttpRequest, HttpResponse, Method, Target, Transport};
use crate::services::ssrf;

pub const PROVIDER_TYPES: [&str; 3] = ["github_actions", "gitlab_ci", "generic"];
/// Job logs keep the last 250 000 characters.
pub const MAX_LOG_LEN: usize = 250_000;

/// Mirrors `ciJobSchema`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CiJob {
    pub job_id: String,
    pub name: String,
    pub status: String,
    #[serde(default)]
    pub conclusion: Option<String>,
    #[serde(default)]
    pub started_at: Option<i64>,
    #[serde(default)]
    pub completed_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub html_url: Option<String>,
}

/// Mirrors `ciPipelineRunSchema`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CiPipelineRun {
    pub run_id: String,
    pub provider: String,
    pub pipeline_name: String,
    pub commit_sha: String,
    pub branch: String,
    pub status: String,
    pub conclusion: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub html_url: Option<String>,
    pub trigger_actor: Option<String>,
    pub started_at: i64,
    pub completed_at: Option<i64>,
    pub jobs: Vec<CiJob>,
}

/// Credentials for one call. Deliberately not `Debug`: the token must never be formatted.
pub struct CiCredentials {
    pub base_url: Option<String>,
    pub token: String,
    pub owner: Option<String>,
    pub repo: Option<String>,
    pub project_id: Option<String>,
}

pub struct TriggerParams<'a> {
    pub workflow_or_pipeline_id: &'a str,
    pub branch: &'a str,
    pub inputs: Option<&'a BTreeMap<String, String>>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct TriggerResult {
    pub external_run_id: String,
    pub html_url: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct JobLogs {
    pub content: String,
    pub is_truncated: bool,
    /// False when the provider refused (the content is then an explanatory message).
    pub fetched: bool,
}

#[derive(Debug, Clone, Default)]
pub struct ListOptions {
    pub branch: Option<String>,
    pub commit_sha: Option<String>,
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CiProvider {
    GithubActions,
    GitlabCi,
}

fn reason(status: u16) -> &'static str {
    reqwest::StatusCode::from_u16(status).ok().and_then(|s| s.canonical_reason()).unwrap_or("")
}

fn status_line(res: &HttpResponse) -> String {
    format!("{} {}", res.status, reason(res.status)).trim_end().to_string()
}

pub fn github_status(status: &str, conclusion: Option<&str>) -> &'static str {
    let s = status.to_lowercase();
    let c = conclusion.unwrap_or("").to_lowercase();
    match s.as_str() {
        "queued" | "waiting" | "requested" => "queued",
        "in_progress" => "in_progress",
        "completed" => match c.as_str() {
            "success" => "success",
            "cancelled" => "cancelled",
            "timed_out" => "timed_out",
            _ => "failure",
        },
        _ => "queued",
    }
}

pub fn gitlab_status(status: Option<&str>) -> &'static str {
    match status.unwrap_or("").to_lowercase().as_str() {
        "running" => "in_progress",
        "success" => "success",
        "failed" => "failure",
        "canceled" | "skipped" => "cancelled",
        _ => "queued",
    }
}

/// One URL path segment from an id or name: percent-encoded like `encodeURIComponent`, and
/// dot-only values (`.`/`..`, which URL parsers resolve as path navigation) are refused.
pub fn segment(s: &str) -> Result<String, String> {
    if !s.is_empty() && s.chars().all(|c| c == '.') {
        return Err("That identifier is not valid.".into());
    }
    Ok(encode_uri_component(s))
}

fn truncate_log(text: String) -> (String, bool) {
    if text.chars().count() > MAX_LOG_LEN { (tail_chars(&text, MAX_LOG_LEN).to_string(), true) } else { (text, false) }
}

// ------------------------------------------------------------------ mapping (pure)

pub fn map_github_job(j: &Value) -> CiJob {
    CiJob {
        job_id: string(at(j, "/id")),
        name: truthy(at(j, "/name")).unwrap_or_else(|| "Job".into()),
        status: github_status(at(j, "/status").as_str().unwrap_or(""), at(j, "/conclusion").as_str()).into(),
        conclusion: truthy(at(j, "/conclusion")),
        started_at: json_ms(at(j, "/started_at")),
        completed_at: json_ms(at(j, "/completed_at")),
        html_url: truthy(at(j, "/html_url")),
    }
}

/// `jobs` is empty for list results; `with_workflow_fallback` mirrors `getRun`'s
/// `name || workflow_id || "Workflow"` and its `triggering_actor` fallback.
pub fn map_github_run(r: &Value, jobs: Vec<CiJob>, detailed: bool) -> CiPipelineRun {
    let status = at(r, "/status").as_str().unwrap_or("");
    let mut pipeline_name = truthy(at(r, "/name"));
    let mut trigger_actor = truthy(at(r, "/actor/login"));
    if detailed {
        pipeline_name = pipeline_name.or_else(|| Some(at(r, "/workflow_id")).filter(|v| is_truthy(v)).map(string));
        trigger_actor = trigger_actor.or_else(|| truthy(at(r, "/triggering_actor/login")));
    }
    CiPipelineRun {
        run_id: string(at(r, "/id")),
        provider: "github_actions".into(),
        pipeline_name: pipeline_name.unwrap_or_else(|| "Workflow".into()),
        commit_sha: truthy(at(r, "/head_sha")).unwrap_or_else(|| "HEAD".into()),
        branch: truthy(at(r, "/head_branch")).unwrap_or_else(|| "main".into()),
        status: github_status(status, at(r, "/conclusion").as_str()).into(),
        conclusion: truthy(at(r, "/conclusion")),
        html_url: truthy(at(r, "/html_url")),
        trigger_actor,
        started_at: json_ms(at(r, "/run_started_at")).or_else(|| json_ms(at(r, "/created_at"))).unwrap_or_else(now_ms),
        completed_at: if status == "completed" { json_ms(at(r, "/updated_at")) } else { None },
        jobs,
    }
}

pub fn map_gitlab_job(j: &Value) -> CiJob {
    CiJob {
        job_id: string(at(j, "/id")),
        name: truthy(at(j, "/name")).or_else(|| truthy(at(j, "/stage"))).unwrap_or_else(|| "Job".into()),
        status: gitlab_status(at(j, "/status").as_str()).into(),
        conclusion: truthy(at(j, "/status")),
        started_at: json_ms(at(j, "/started_at")),
        completed_at: json_ms(at(j, "/finished_at")),
        html_url: truthy(at(j, "/web_url")),
    }
}

pub fn map_gitlab_pipeline(p: &Value, jobs: Vec<CiJob>, detailed: bool) -> CiPipelineRun {
    let status = at(p, "/status").as_str();
    let completed_at = if detailed {
        json_ms(at(p, "/finished_at"))
    } else if matches!(status, Some("success" | "failed")) {
        json_ms(at(p, "/updated_at"))
    } else {
        None
    };
    CiPipelineRun {
        run_id: string(at(p, "/id")),
        provider: "gitlab_ci".into(),
        pipeline_name: format!("Pipeline #{}", string(at(p, "/id"))),
        commit_sha: truthy(at(p, "/sha")).unwrap_or_else(|| "HEAD".into()),
        branch: truthy(at(p, "/ref")).unwrap_or_else(|| "main".into()),
        status: gitlab_status(status).into(),
        conclusion: truthy(at(p, "/status")),
        html_url: truthy(at(p, "/web_url")),
        trigger_actor: if detailed { truthy(at(p, "/user/name")).or_else(|| truthy(at(p, "/user/username"))) } else { None },
        started_at: json_ms(at(p, "/created_at")).unwrap_or_else(now_ms),
        completed_at,
        jobs,
    }
}

// ------------------------------------------------------------------ requests

impl CiProvider {
    /// `ciProviderRegistry.getProvider`.
    pub fn get(kind: &str) -> Result<Self, String> {
        match kind {
            "github_actions" => Ok(Self::GithubActions),
            "gitlab_ci" => Ok(Self::GitlabCi),
            other => Err(format!("Unsupported CI provider type: {other}")),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::GithubActions => "github_actions",
            Self::GitlabCi => "gitlab_ci",
        }
    }

    /// Base URL and how it may be reached: a configured instance URL is user-supplied.
    pub fn base(self, c: &CiCredentials) -> (String, Target) {
        match c.base_url.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(custom) => (trim_slashes(custom), Target::User(ssrf::Options::STRICT)),
            None => (
                match self {
                    Self::GithubActions => "https://api.github.com".into(),
                    Self::GitlabCi => "https://gitlab.com".into(),
                },
                Target::Fixed,
            ),
        }
    }

    fn request(self, c: &CiCredentials, method: Method, url: String, target: Target) -> HttpRequest {
        let req = HttpRequest::new(method, url, target).header("User-Agent", "Conflux-CI-Client/1.0");
        match self {
            Self::GithubActions => req
                .header("Accept", "application/vnd.github+json")
                .header("Authorization", format!("Bearer {}", c.token))
                .header("X-GitHub-Api-Version", "2022-11-28"),
            Self::GitlabCi => req.header("PRIVATE-TOKEN", c.token.clone()).header("Accept", "application/json"),
        }
    }

    /// `/repos/<owner>/<repo>` (GitHub) or `/api/v4/projects/<id>` (GitLab).
    fn repo_path(self, c: &CiCredentials) -> Result<String, String> {
        Ok(match self {
            Self::GithubActions => format!(
                "/repos/{}/{}",
                segment(c.owner.as_deref().filter(|s| !s.is_empty()).unwrap_or("unknown"))?,
                segment(c.repo.as_deref().filter(|s| !s.is_empty()).unwrap_or("unknown"))?
            ),
            Self::GitlabCi => {
                let id = match (&c.project_id, &c.owner, &c.repo) {
                    (Some(p), _, _) if !p.is_empty() => segment(p)?,
                    (_, Some(o), Some(r)) if !o.is_empty() && !r.is_empty() => segment(&format!("{o}/{r}"))?,
                    _ => "unknown".into(),
                };
                format!("/api/v4/projects/{id}")
            }
        })
    }

    fn url(self, c: &CiCredentials, suffix: &str) -> Result<(String, Target), String> {
        let (base, target) = self.base(c);
        Ok((format!("{base}{}{suffix}", self.repo_path(c)?), target))
    }

    pub async fn trigger_pipeline(self, t: &dyn Transport, c: &CiCredentials, p: &TriggerParams<'_>) -> Result<TriggerResult, String> {
        match self {
            Self::GithubActions => {
                let workflow = segment(p.workflow_or_pipeline_id)?;
                let (url, target) = self.url(c, &format!("/actions/workflows/{workflow}/dispatches"))?;
                let mut body = json!({ "ref": p.branch });
                if let Some(inputs) = p.inputs {
                    body["inputs"] = json!(inputs);
                }
                let res = t.send(self.request(c, Method::Post, url, target).json(&body)).await?;
                if !res.ok() {
                    return Err(format!("Failed to dispatch GitHub workflow {}: {}", p.workflow_or_pipeline_id, status_line(&res)));
                }
                // Look up the run the dispatch created (best effort).
                let (runs_url, target) = self.url(c, &format!("/actions/workflows/{workflow}/runs?branch={}&per_page=1", encode_uri_component(p.branch)))?;
                if let Ok(runs) = t.send(self.request(c, Method::Get, runs_url, target)).await {
                    if runs.ok() {
                        let data = runs.json();
                        if let Some(first) = items(at(&data, "/workflow_runs")).first() {
                            return Ok(TriggerResult { external_run_id: string(at(first, "/id")), html_url: truthy(at(first, "/html_url")) });
                        }
                    }
                }
                Ok(TriggerResult {
                    external_run_id: format!("gh-run-{}", now_ms()),
                    html_url: Some(format!(
                        "https://github.com/{}/{}/actions",
                        c.owner.as_deref().filter(|s| !s.is_empty()).unwrap_or("unknown"),
                        c.repo.as_deref().filter(|s| !s.is_empty()).unwrap_or("unknown")
                    )),
                })
            }
            Self::GitlabCi => {
                let (url, target) = self.url(c, "/pipeline")?;
                let mut body = json!({ "ref": p.branch });
                if let Some(inputs) = p.inputs {
                    body["variables"] = Value::Array(inputs.iter().map(|(k, v)| json!({ "key": k, "value": v })).collect());
                }
                let res = t.send(self.request(c, Method::Post, url, target).json(&body)).await?;
                if !res.ok() {
                    return Err(format!("Failed to trigger GitLab pipeline: {}", status_line(&res)));
                }
                let data = res.json();
                Ok(TriggerResult { external_run_id: string(at(&data, "/id")), html_url: truthy(at(&data, "/web_url")) })
            }
        }
    }

    pub async fn get_run(self, t: &dyn Transport, c: &CiCredentials, external_run_id: &str) -> Result<CiPipelineRun, String> {
        let id = segment(external_run_id)?;
        let (run_suffix, jobs_suffix) = match self {
            Self::GithubActions => (format!("/actions/runs/{id}"), format!("/actions/runs/{id}/jobs")),
            Self::GitlabCi => (format!("/pipelines/{id}"), format!("/pipelines/{id}/jobs")),
        };
        let (url, target) = self.url(c, &run_suffix)?;
        let res = t.send(self.request(c, Method::Get, url, target)).await?;
        if !res.ok() {
            return Err(match self {
                Self::GithubActions => format!("Failed to fetch GitHub Actions run {external_run_id}: {}", res.status),
                Self::GitlabCi => format!("Failed to fetch GitLab pipeline {external_run_id}: {}", res.status),
            });
        }
        let data = res.json();
        // Jobs are optional: a failure leaves the list empty.
        let (jobs_url, target) = self.url(c, &jobs_suffix)?;
        let jobs = match t.send(self.request(c, Method::Get, jobs_url, target)).await {
            Ok(jr) if jr.ok() => {
                let body = jr.json();
                match self {
                    Self::GithubActions => items(at(&body, "/jobs")).iter().map(map_github_job).collect(),
                    Self::GitlabCi => items(&body).iter().map(map_gitlab_job).collect(),
                }
            }
            _ => Vec::new(),
        };
        Ok(match self {
            Self::GithubActions => map_github_run(&data, jobs, true),
            Self::GitlabCi => map_gitlab_pipeline(&data, jobs, true),
        })
    }

    pub async fn cancel_run(self, t: &dyn Transport, c: &CiCredentials, external_run_id: &str) -> Result<bool, String> {
        let id = segment(external_run_id)?;
        let suffix = match self {
            Self::GithubActions => format!("/actions/runs/{id}/cancel"),
            Self::GitlabCi => format!("/pipelines/{id}/cancel"),
        };
        let (url, target) = self.url(c, &suffix)?;
        let res = t.send(self.request(c, Method::Post, url, target)).await?;
        Ok(res.ok())
    }

    pub async fn get_job_logs(self, t: &dyn Transport, c: &CiCredentials, job_id: &str) -> Result<JobLogs, String> {
        let id = segment(job_id)?;
        let suffix = match self {
            Self::GithubActions => format!("/actions/jobs/{id}/logs"),
            Self::GitlabCi => format!("/jobs/{id}/trace"),
        };
        let (url, target) = self.url(c, &suffix)?;
        let res = t.send(self.request(c, Method::Get, url, target)).await?;
        if !res.ok() {
            let content = match self {
                Self::GithubActions => format!("Could not fetch job logs: HTTP {}", res.status),
                Self::GitlabCi => format!("Could not fetch GitLab job trace: HTTP {}", res.status),
            };
            return Ok(JobLogs { content, is_truncated: false, fetched: false });
        }
        let (content, is_truncated) = truncate_log(res.body);
        Ok(JobLogs { content, is_truncated, fetched: true })
    }

    pub async fn list_runs(self, t: &dyn Transport, c: &CiCredentials, o: &ListOptions) -> Result<Vec<CiPipelineRun>, String> {
        let mut q = url::form_urlencoded::Serializer::new(String::new());
        q.append_pair("per_page", &o.limit.filter(|l| *l > 0).unwrap_or(20).to_string());
        let (branch_key, sha_key, suffix) = match self {
            Self::GithubActions => ("branch", "head_sha", "/actions/runs"),
            Self::GitlabCi => ("ref", "sha", "/pipelines"),
        };
        if let Some(b) = o.branch.as_deref().filter(|s| !s.is_empty()) {
            q.append_pair(branch_key, b);
        }
        if let Some(s) = o.commit_sha.as_deref().filter(|s| !s.is_empty()) {
            q.append_pair(sha_key, s);
        }
        let (url, target) = self.url(c, &format!("{suffix}?{}", q.finish()))?;
        let res = t.send(self.request(c, Method::Get, url, target)).await?;
        if !res.ok() {
            return Err(match self {
                Self::GithubActions => format!("Failed to list GitHub Actions runs: {}", res.status),
                Self::GitlabCi => format!("Failed to list GitLab pipelines: {}", res.status),
            });
        }
        let data = res.json();
        Ok(match self {
            Self::GithubActions => items(at(&data, "/workflow_runs")).iter().map(|r| map_github_run(r, vec![], false)).collect(),
            Self::GitlabCi => items(&data).iter().map(|p| map_gitlab_pipeline(p, vec![], false)).collect(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domains::integrations::MockTransport;

    fn gh_creds() -> CiCredentials {
        CiCredentials { base_url: None, token: "test-token".into(), owner: Some("test-owner".into()), repo: Some("test-repo".into()), project_id: None }
    }

    fn gl_creds(project: &str) -> CiCredentials {
        CiCredentials { base_url: None, token: "glpat-secret".into(), owner: None, repo: None, project_id: Some(project.into()) }
    }

    #[test]
    fn registry_supports_github_and_gitlab_only() {
        assert_eq!(CiProvider::get("github_actions").unwrap().as_str(), "github_actions");
        assert_eq!(CiProvider::get("gitlab_ci").unwrap().as_str(), "gitlab_ci");
        assert_eq!(CiProvider::get("generic").unwrap_err(), "Unsupported CI provider type: generic");
    }

    #[test]
    fn maps_statuses() {
        assert_eq!(github_status("queued", None), "queued");
        assert_eq!(github_status("waiting", None), "queued");
        assert_eq!(github_status("in_progress", None), "in_progress");
        assert_eq!(github_status("completed", Some("success")), "success");
        assert_eq!(github_status("completed", Some("cancelled")), "cancelled");
        assert_eq!(github_status("completed", Some("timed_out")), "timed_out");
        assert_eq!(github_status("completed", Some("neutral")), "failure");
        assert_eq!(github_status("weird", None), "queued");
        assert_eq!(gitlab_status(Some("running")), "in_progress");
        assert_eq!(gitlab_status(Some("failed")), "failure");
        assert_eq!(gitlab_status(Some("skipped")), "cancelled");
        assert_eq!(gitlab_status(Some("manual")), "queued");
        assert_eq!(gitlab_status(None), "queued");
    }

    #[tokio::test]
    async fn github_trigger_dispatches_and_finds_the_run() {
        let t = MockTransport::new()
            .reply_text(204, "")
            .reply(200, json!({ "workflow_runs": [{ "id": 1234567, "html_url": "https://github.com/owner/repo/actions/runs/1234567" }] }));
        let inputs = BTreeMap::from([("env".to_string(), "qa".to_string())]);
        let p = TriggerParams { workflow_or_pipeline_id: "ci.yml", branch: "feat/x", inputs: Some(&inputs) };
        let res = CiProvider::GithubActions.trigger_pipeline(&t, &gh_creds(), &p).await.unwrap();
        assert_eq!(res.external_run_id, "1234567");
        assert_eq!(res.html_url.as_deref(), Some("https://github.com/owner/repo/actions/runs/1234567"));

        let calls = t.requests();
        assert_eq!(calls[0].method, Method::Post);
        assert_eq!(calls[0].url, "https://api.github.com/repos/test-owner/test-repo/actions/workflows/ci.yml/dispatches");
        assert_eq!(calls[0].target, Target::Fixed);
        assert_eq!(calls[0].header_value("authorization"), Some("Bearer test-token"));
        let body: Value = serde_json::from_str(calls[0].body.as_deref().unwrap()).unwrap();
        assert_eq!(body, json!({ "ref": "feat/x", "inputs": { "env": "qa" } }));
        assert_eq!(calls[1].url, "https://api.github.com/repos/test-owner/test-repo/actions/workflows/ci.yml/runs?branch=feat%2Fx&per_page=1");
        assert!(calls.iter().all(|c| !c.url.contains("test-token")));
    }

    #[tokio::test]
    async fn github_trigger_failure_and_synthetic_fallback() {
        let t = MockTransport::new().reply_text(404, "{\"message\":\"Not Found\"}");
        let p = TriggerParams { workflow_or_pipeline_id: "ci.yml", branch: "main", inputs: None };
        let err = CiProvider::GithubActions.trigger_pipeline(&t, &gh_creds(), &p).await.unwrap_err();
        assert_eq!(err, "Failed to dispatch GitHub workflow ci.yml: 404 Not Found");

        let t = MockTransport::new().reply_text(204, "").reply(200, json!({ "workflow_runs": [] }));
        let res = CiProvider::GithubActions.trigger_pipeline(&t, &gh_creds(), &p).await.unwrap();
        assert!(res.external_run_id.starts_with("gh-run-"));
        assert_eq!(res.html_url.as_deref(), Some("https://github.com/test-owner/test-repo/actions"));
    }

    #[tokio::test]
    async fn github_run_details_and_jobs() {
        let t = MockTransport::new()
            .reply(200, json!({
                "id": 1234567, "name": "CI Pipeline", "head_sha": "abc123sha", "head_branch": "feat/remote-ci",
                "status": "completed", "conclusion": "success", "actor": { "login": "dev-user" },
                "created_at": "2026-09-08T10:00:00Z", "run_started_at": "2026-09-08T10:00:05Z", "updated_at": "2026-09-08T10:05:10Z",
                "html_url": "https://github.com/owner/repo/actions/runs/1234567"
            }))
            .reply(200, json!({ "jobs": [{ "id": 9988, "name": "test / unit", "status": "completed", "conclusion": "success",
                "started_at": "2026-09-08T10:00:00Z", "completed_at": "2026-09-08T10:05:00Z" }] }));
        let run = CiProvider::GithubActions.get_run(&t, &gh_creds(), "1234567").await.unwrap();
        assert_eq!((run.run_id.as_str(), run.pipeline_name.as_str(), run.status.as_str()), ("1234567", "CI Pipeline", "success"));
        assert_eq!((run.commit_sha.as_str(), run.branch.as_str()), ("abc123sha", "feat/remote-ci"));
        assert_eq!(run.trigger_actor.as_deref(), Some("dev-user"));
        assert_eq!(run.started_at, crate::domains::integrations::iso_ms("2026-09-08T10:00:05Z").unwrap());
        assert_eq!(run.completed_at, crate::domains::integrations::iso_ms("2026-09-08T10:05:10Z"));
        assert_eq!(run.jobs.len(), 1);
        assert_eq!((run.jobs[0].job_id.as_str(), run.jobs[0].name.as_str(), run.jobs[0].status.as_str()), ("9988", "test / unit", "success"));
        assert_eq!(t.requests()[1].url, "https://api.github.com/repos/test-owner/test-repo/actions/runs/1234567/jobs");

        // Serialized shape: nullable fields are null, optional ones omitted.
        let v = serde_json::to_value(&run).unwrap();
        assert!(v["jobs"][0].get("htmlUrl").is_none());
        assert!(v["jobs"][0]["completedAt"].is_number());

        let missing = MockTransport::new().reply_text(404, "");
        assert_eq!(CiProvider::GithubActions.get_run(&missing, &gh_creds(), "1").await.unwrap_err(), "Failed to fetch GitHub Actions run 1: 404");
    }

    #[tokio::test]
    async fn github_logs_are_truncated_to_the_tail() {
        let t = MockTransport::new().reply_text(200, "Step 1: Run tests\nAll 42 tests passed.\nDone in 4.2s.");
        let logs = CiProvider::GithubActions.get_job_logs(&t, &gh_creds(), "9988").await.unwrap();
        assert!(!logs.is_truncated && logs.fetched);
        assert!(logs.content.contains("All 42 tests passed."));
        assert_eq!(t.requests()[0].url, "https://api.github.com/repos/test-owner/test-repo/actions/jobs/9988/logs");

        let big = format!("{}END", "x".repeat(MAX_LOG_LEN + 10));
        let t = MockTransport::new().reply_text(200, &big);
        let logs = CiProvider::GithubActions.get_job_logs(&t, &gh_creds(), "1").await.unwrap();
        assert!(logs.is_truncated);
        assert_eq!(logs.content.chars().count(), MAX_LOG_LEN);
        assert!(logs.content.ends_with("END"));

        let t = MockTransport::new().reply_text(403, "");
        let logs = CiProvider::GithubActions.get_job_logs(&t, &gh_creds(), "1").await.unwrap();
        assert_eq!((logs.content.as_str(), logs.fetched), ("Could not fetch job logs: HTTP 403", false));
    }

    #[tokio::test]
    async fn gitlab_trigger_run_and_trace() {
        let t = MockTransport::new().reply(200, json!({ "id": 5544, "web_url": "https://gitlab.com/group/repo/-/pipelines/5544" }));
        let inputs = BTreeMap::from([("A".to_string(), "1".to_string())]);
        let p = TriggerParams { workflow_or_pipeline_id: "main", branch: "main", inputs: Some(&inputs) };
        let res = CiProvider::GitlabCi.trigger_pipeline(&t, &gl_creds("12345"), &p).await.unwrap();
        assert_eq!(res.external_run_id, "5544");
        assert_eq!(res.html_url.as_deref(), Some("https://gitlab.com/group/repo/-/pipelines/5544"));
        let call = &t.requests()[0];
        assert_eq!(call.url, "https://gitlab.com/api/v4/projects/12345/pipeline");
        assert_eq!(call.header_value("private-token"), Some("glpat-secret"));
        let body: Value = serde_json::from_str(call.body.as_deref().unwrap()).unwrap();
        assert_eq!(body, json!({ "ref": "main", "variables": [{ "key": "A", "value": "1" }] }));

        let t = MockTransport::new()
            .reply(200, json!({ "id": 5544, "sha": "sha5544", "ref": "main", "status": "running", "created_at": "2026-09-08T11:00:00Z", "user": { "name": "GitLab User" } }))
            .reply(200, json!([{ "id": 101, "name": "lint:typecheck", "status": "success", "started_at": "2026-09-08T11:00:00Z", "finished_at": "2026-09-08T11:02:00Z" }]));
        let run = CiProvider::GitlabCi.get_run(&t, &gl_creds("group/repo"), "5544").await.unwrap();
        assert_eq!((run.run_id.as_str(), run.status.as_str(), run.commit_sha.as_str()), ("5544", "in_progress", "sha5544"));
        assert_eq!(run.pipeline_name, "Pipeline #5544");
        assert_eq!(run.trigger_actor.as_deref(), Some("GitLab User"));
        assert_eq!(run.jobs[0].name, "lint:typecheck");
        assert_eq!(run.jobs[0].conclusion.as_deref(), Some("success"));
        assert_eq!(t.requests()[0].url, "https://gitlab.com/api/v4/projects/group%2Frepo/pipelines/5544");

        let t = MockTransport::new().reply_text(200, "Running with gitlab-runner 16.0\nJob succeeded");
        let logs = CiProvider::GitlabCi.get_job_logs(&t, &gl_creds("123"), "101").await.unwrap();
        assert!(!logs.is_truncated && logs.content.contains("Job succeeded"));
        assert_eq!(t.requests()[0].url, "https://gitlab.com/api/v4/projects/123/jobs/101/trace");
    }

    #[tokio::test]
    async fn cancel_and_list_runs() {
        let t = MockTransport::new().reply_text(202, "");
        assert!(CiProvider::GithubActions.cancel_run(&t, &gh_creds(), "77").await.unwrap());
        assert_eq!(t.requests()[0].url, "https://api.github.com/repos/test-owner/test-repo/actions/runs/77/cancel");
        let t = MockTransport::new().reply_text(409, "");
        assert!(!CiProvider::GitlabCi.cancel_run(&t, &gl_creds("1"), "77").await.unwrap());

        let t = MockTransport::new().reply(200, json!({ "workflow_runs": [{ "id": 1, "status": "in_progress", "created_at": "2026-01-01T00:00:00Z" }] }));
        let o = ListOptions { branch: Some("main".into()), commit_sha: Some("abc".into()), limit: Some(5) };
        let runs = CiProvider::GithubActions.list_runs(&t, &gh_creds(), &o).await.unwrap();
        assert_eq!((runs[0].status.as_str(), runs[0].pipeline_name.as_str(), runs[0].completed_at), ("in_progress", "Workflow", None));
        assert_eq!(t.requests()[0].url, "https://api.github.com/repos/test-owner/test-repo/actions/runs?per_page=5&branch=main&head_sha=abc");

        let t = MockTransport::new().reply(200, json!([{ "id": 9, "status": "failed", "updated_at": "2026-01-01T00:00:00Z" }]));
        let runs = CiProvider::GitlabCi.list_runs(&t, &gl_creds("1"), &ListOptions::default()).await.unwrap();
        assert_eq!((runs[0].status.as_str(), runs[0].completed_at.is_some(), runs[0].trigger_actor.clone()), ("failure", true, None));
    }

    #[tokio::test]
    async fn custom_instances_are_ssrf_checked_and_paths_encoded() {
        let mut c = gh_creds();
        c.base_url = Some("http://169.254.169.254/".into());
        let t = MockTransport::new();
        let err = CiProvider::GithubActions.get_run(&t, &c, "1").await.unwrap_err();
        assert!(err.contains("blocked"), "{err}");
        assert!(t.requests().is_empty());

        c.base_url = Some("https://ghe.corp.example/api/v3/".into());
        let t = MockTransport::new().reply_text(200, "ok");
        CiProvider::GithubActions.get_job_logs(&t, &c, "../../admin?x=1").await.unwrap();
        let call = &t.requests()[0];
        assert_eq!(call.target, Target::User(ssrf::Options::STRICT));
        assert_eq!(call.url, "https://ghe.corp.example/api/v3/repos/test-owner/test-repo/actions/jobs/..%2F..%2Fadmin%3Fx%3D1/logs");
    }
}
