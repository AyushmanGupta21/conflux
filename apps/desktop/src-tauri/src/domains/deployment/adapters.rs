//! Deployment provider adapters (port of `deployment/adapters/{vercel,netlify,aws,gcp,azure}Adapter.ts`
//! and `deploymentProviderRegistry.ts`).
//!
//! Hosts are fixed per provider (`Target::Fixed`). The token only travels in the
//! `Authorization` header; every value placed in a URL path is percent-encoded with
//! [`path_seg`], so a project id or provider-supplied id cannot change the request path.
//! Provider error bodies are redacted and truncated ([`safe_body`]) before they are stored or
//! returned.

use serde_json::{json, Map, Value};

use crate::domains::integrations::{at, encode_uri_component, items, safe_body, truthy, HttpRequest, HttpResponse, Method, Target, Transport};
use crate::services::{http, ssrf};

pub const PROVIDERS: [&str; 5] = ["vercel", "netlify", "aws", "gcp", "azure"];
pub const ENVIRONMENTS: [&str; 3] = ["preview", "staging", "production"];

const MOCK_URL_ENV: &str = "CONFLUX_DEPLOYMENT_MOCK_URL";
const AWS_BASE: &str = "https://amplify.us-east-1.amazonaws.com";
const AZURE_BASE: &str = "https://management.azure.com/providers/Microsoft.Web/staticSites";
const AZURE_API_VERSION: &str = "api-version=2022-03-01";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProviderKind {
    Vercel,
    Netlify,
    Aws,
    Gcp,
    Azure,
}

/// Credentials for one call. Deliberately not `Debug`: the token must never be formatted.
pub struct Credentials {
    pub token: String,
    pub project_id_or_site_id: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct TestResult {
    pub ok: bool,
    pub message: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct DeployResult {
    pub external_id: Option<String>,
    pub status: &'static str,
    pub preview_url: Option<String>,
    pub production_url: Option<String>,
    pub error_message: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct StatusResult {
    pub status: &'static str,
    pub preview_url: Option<String>,
    pub production_url: Option<String>,
    pub error_message: Option<String>,
}

fn now_ms() -> i64 {
    crate::db::now_ms()
}

impl DeployResult {
    fn failed(prefix: &str, message: String) -> Self {
        Self { external_id: Some(format!("{prefix}-{}", now_ms())), status: "error", preview_url: None, production_url: None, error_message: Some(message) }
    }
}

impl StatusResult {
    fn failed(message: String) -> Self {
        Self { status: "error", preview_url: None, production_url: None, error_message: Some(message) }
    }
}

/// `encodeURIComponent`, plus `.`/`..` encoded so a segment can never be a dot-segment
/// (URL parsers would otherwise collapse `/apps/..` into the parent path).
pub fn path_seg(s: &str) -> String {
    match s {
        "." => "%2E".into(),
        ".." => "%2E%2E".into(),
        other => encode_uri_component(other),
    }
}

/// `https://` prefix unless the value already starts with `http` (Vercel URLs / aliases).
fn with_scheme(u: &str) -> String {
    if u.starts_with("http") { u.to_string() } else { format!("https://{u}") }
}

fn status_text(status: u16) -> &'static str {
    reqwest::StatusCode::from_u16(status).ok().and_then(|s| s.canonical_reason()).unwrap_or("")
}

/// The base URL for Vercel/Netlify: the E2E override `CONFLUX_DEPLOYMENT_MOCK_URL` is honoured
/// only when it is a loopback http(s) URL; anything else is ignored.
pub fn base_url_from(override_url: Option<&str>, default: &str) -> String {
    match override_url.map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) if http::is_loopback(raw) && ssrf::validate_target(raw, ssrf::Options::LOCAL_DEV).is_ok() => raw.trim_end_matches('/').to_string(),
        Some(_) => {
            log::warn!("{MOCK_URL_ENV} ignored: only loopback URLs are accepted");
            default.to_string()
        }
        None => default.to_string(),
    }
}

fn mock_base(default: &str) -> String {
    base_url_from(std::env::var(MOCK_URL_ENV).ok().as_deref(), default)
}

fn upper(v: &Value) -> String {
    v.as_str().unwrap_or_default().to_uppercase()
}

pub fn map_vercel_status(ready_state: &str) -> &'static str {
    match ready_state.to_uppercase().as_str() {
        "INITIALIZING" | "ANALYZING" | "BUILDING" => "building",
        "READY" => "ready",
        "ERROR" => "error",
        "CANCELED" => "cancelled",
        _ => "queued",
    }
}

pub fn map_netlify_status(state: &str) -> &'static str {
    match state.to_lowercase().as_str() {
        "enqueued" | "building" | "processing" | "uploading" => "building",
        "ready" => "ready",
        "error" => "error",
        "canceled" => "cancelled",
        _ => "queued",
    }
}

pub fn map_aws_status(status: &str) -> &'static str {
    match status.to_uppercase().as_str() {
        "PENDING" => "queued",
        "RUNNING" | "PROVISIONING" => "building",
        "SUCCEED" | "SUCCESS" => "ready",
        "FAILED" => "error",
        "CANCELLED" | "CANCELED" => "cancelled",
        _ => "queued",
    }
}

pub fn map_gcp_status(status: &str) -> &'static str {
    match status.to_uppercase().as_str() {
        "QUEUED" => "queued",
        "WORKING" | "BUILDING" => "building",
        "SUCCESS" | "READY" => "ready",
        "FAILURE" | "ERROR" => "error",
        "CANCELLED" | "TIMEOUT" => "cancelled",
        _ => "queued",
    }
}

pub fn map_azure_status(status: &str) -> &'static str {
    match status.to_uppercase().as_str() {
        "WAITING" | "QUEUED" => "queued",
        "UPLOADING" | "DEPLOYING" | "BUILDING" => "building",
        "READY" | "SUCCEEDED" => "ready",
        "FAILED" | "ERROR" => "error",
        "CANCELLED" | "CANCELED" => "cancelled",
        _ => "queued",
    }
}

fn is_prod_branch(branch: &str) -> bool {
    matches!(branch, "main" | "master" | "production")
}

/// `await res.json()`: a body that is not JSON is a failure (the TS catch path).
fn parse(res: &HttpResponse) -> Result<Value, String> {
    serde_json::from_str(&res.body).map_err(|_| "The provider returned an invalid JSON response.".to_string())
}

fn vercel_alias(data: &Value) -> Option<String> {
    items(at(data, "/alias")).first().and_then(truthy).map(|a| with_scheme(&a))
}

impl ProviderKind {
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "vercel" => Some(Self::Vercel),
            "netlify" => Some(Self::Netlify),
            "aws" => Some(Self::Aws),
            "gcp" => Some(Self::Gcp),
            "azure" => Some(Self::Azure),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Vercel => "vercel",
            Self::Netlify => "netlify",
            Self::Aws => "aws",
            Self::Gcp => "gcp",
            Self::Azure => "azure",
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Vercel => "Vercel",
            Self::Netlify => "Netlify",
            Self::Aws => "AWS",
            Self::Gcp => "GCP",
            Self::Azure => "Azure",
        }
    }

    async fn call(t: &dyn Transport, method: Method, url: String, token: &str, body: Option<Value>) -> Result<HttpResponse, String> {
        let mut req = HttpRequest::new(method, url, Target::Fixed).bearer(token).header("Content-Type", "application/json");
        if let Some(body) = body {
            req = req.json(&body);
        }
        t.send(req).await
    }

    fn test_url(self, project: &str) -> String {
        let p = path_seg(project);
        match self {
            Self::Vercel => format!("{}/v9/projects/{p}", mock_base("https://api.vercel.com")),
            Self::Netlify => format!("{}/api/v1/sites/{p}", mock_base("https://api.netlify.com")),
            Self::Aws => format!("{AWS_BASE}/apps/{p}"),
            Self::Gcp => format!("https://cloudresourcemanager.googleapis.com/v1/projects/{p}"),
            Self::Azure => format!("{AZURE_BASE}/{p}?{AZURE_API_VERSION}"),
        }
    }

    pub async fn test_connection(self, t: &dyn Transport, c: &Credentials) -> TestResult {
        match Self::call(t, Method::Get, self.test_url(&c.project_id_or_site_id), &c.token, None).await {
            Ok(res) if res.ok() => TestResult { ok: true, message: None },
            Ok(res) => TestResult { ok: false, message: Some(format!("{} API returned HTTP {}: {}", self.label(), res.status, status_text(res.status))) },
            Err(e) => TestResult { ok: false, message: Some(e) },
        }
    }

    /// Starts a deployment. Failures come back as an `error` result, never as `Err`.
    pub async fn trigger_deploy(self, t: &dyn Transport, c: &Credentials, environment: &str, branch: &str, commit_sha: Option<&str>) -> DeployResult {
        let prefix = self.as_str();
        let is_prod = environment == "production";
        let project = &c.project_id_or_site_id;
        let (url, body, failure) = match self {
            Self::Vercel => {
                let mut git = Map::new();
                git.insert("type".into(), json!("github"));
                git.insert("ref".into(), json!(branch));
                if let Some(sha) = commit_sha.filter(|s| !s.is_empty()) {
                    git.insert("sha".into(), json!(sha));
                }
                let mut payload = Map::new();
                payload.insert("name".into(), json!(project));
                payload.insert("project".into(), json!(project));
                payload.insert("gitSource".into(), Value::Object(git));
                if is_prod {
                    payload.insert("target".into(), json!("production"));
                }
                (format!("{}/v13/deployments", mock_base("https://api.vercel.com")), Value::Object(payload), "Vercel deploy failed")
            }
            Self::Netlify => (
                format!("{}/api/v1/sites/{}/builds", mock_base("https://api.netlify.com"), path_seg(project)),
                json!({ "clear_cache": false, "branch": branch, "title": format!("Conflux {environment} deploy ({branch})") }),
                "Netlify deploy trigger failed",
            ),
            Self::Aws => {
                let mut body = json!({ "jobType": "RELEASE", "jobReason": format!("Conflux {environment} deployment") });
                if let Some(sha) = commit_sha {
                    body["commitId"] = json!(sha);
                }
                (format!("{AWS_BASE}/apps/{}/branches/{}/jobs", path_seg(project), path_seg(branch)), body, "AWS Amplify job start failed")
            }
            Self::Gcp => {
                let mut repo = json!({ "branchName": branch });
                if let Some(sha) = commit_sha {
                    repo["commitSha"] = json!(sha);
                }
                (
                    format!("https://cloudbuild.googleapis.com/v1/projects/{}/builds", path_seg(project)),
                    json!({ "source": { "repoSource": repo }, "tags": [environment, branch] }),
                    "GCP build trigger failed",
                )
            }
            Self::Azure => {
                let mut props = json!({ "sourceBranch": branch, "environmentName": environment });
                if let Some(sha) = commit_sha {
                    props["commitId"] = json!(sha);
                }
                (format!("{AZURE_BASE}/{}/builds?{AZURE_API_VERSION}", path_seg(project)), json!({ "properties": props }), "Azure deploy trigger failed")
            }
        };
        let res = match Self::call(t, Method::Post, url, &c.token, Some(body)).await {
            Ok(res) => res,
            Err(e) => return DeployResult::failed(&format!("{prefix}-err"), e),
        };
        if !res.ok() {
            return DeployResult::failed(&format!("{prefix}-failed"), format!("{failure} HTTP {}: {}", res.status, safe_body(&res.body)));
        }
        match parse(&res) {
            Ok(data) => self.map_trigger(&data, c, environment, branch),
            Err(e) => DeployResult::failed(&format!("{prefix}-err"), e),
        }
    }

    /// Pure mapping of a successful trigger response (tested without the network).
    pub fn map_trigger(self, data: &Value, c: &Credentials, environment: &str, branch: &str) -> DeployResult {
        let is_prod = environment == "production";
        let project = &c.project_id_or_site_id;
        let now = now_ms();
        match self {
            Self::Vercel => {
                let preview = truthy(at(data, "/url")).map(|u| with_scheme(&u));
                let production = if is_prod { vercel_alias(data).or_else(|| preview.clone()) } else { None };
                DeployResult {
                    external_id: truthy(at(data, "/id")),
                    status: map_vercel_status(at(data, "/readyState").as_str().unwrap_or_default()),
                    preview_url: preview,
                    production_url: production,
                    error_message: None,
                }
            }
            Self::Netlify => DeployResult {
                external_id: Some(truthy(at(data, "/deploy_id")).or_else(|| truthy(at(data, "/id"))).unwrap_or_else(|| format!("netlify-deploy-{now}"))),
                status: map_netlify_status(at(data, "/state").as_str().unwrap_or_default()),
                preview_url: truthy(at(data, "/deploy_ssl_url")).or_else(|| truthy(at(data, "/deploy_url"))).or_else(|| truthy(at(data, "/url"))),
                production_url: if is_prod { truthy(at(data, "/ssl_url")).or_else(|| truthy(at(data, "/url"))) } else { None },
                error_message: None,
            },
            Self::Aws => DeployResult {
                external_id: Some(truthy(at(data, "/jobSummary/jobId")).or_else(|| truthy(at(data, "/jobId"))).unwrap_or_else(|| format!("aws-job-{now}"))),
                status: map_aws_status(
                    &truthy(at(data, "/jobSummary/status")).or_else(|| truthy(at(data, "/status"))).unwrap_or_else(|| "RUNNING".into()),
                ),
                preview_url: Some(format!("https://{branch}.{project}.amplifyapp.com")),
                production_url: is_prod.then(|| format!("https://main.{project}.amplifyapp.com")),
                error_message: None,
            },
            Self::Gcp => DeployResult {
                external_id: Some(truthy(at(data, "/metadata/build/id")).or_else(|| truthy(at(data, "/id"))).unwrap_or_else(|| format!("gcp-build-{now}"))),
                status: map_gcp_status(
                    &truthy(at(data, "/metadata/build/status")).or_else(|| truthy(at(data, "/status"))).unwrap_or_else(|| "WORKING".into()),
                ),
                preview_url: Some(format!("https://{branch}--{project}.web.app")),
                production_url: is_prod.then(|| format!("https://{project}.web.app")),
                error_message: None,
            },
            Self::Azure => {
                let site = project.to_lowercase();
                DeployResult {
                    external_id: Some(truthy(at(data, "/name")).or_else(|| truthy(at(data, "/id"))).unwrap_or_else(|| format!("azure-build-{now}"))),
                    status: map_azure_status(&truthy(at(data, "/properties/status")).unwrap_or_else(|| "DEPLOYING".into())),
                    preview_url: Some(match truthy(at(data, "/properties/hostname")) {
                        Some(host) => format!("https://{host}"),
                        None => format!("https://{branch}-{site}.azurestaticapps.net"),
                    }),
                    production_url: is_prod.then(|| format!("https://{site}.azurestaticapps.net")),
                    error_message: None,
                }
            }
        }
    }

    /// Current status of a deployment (not used by a channel yet; kept for parity with the TS adapters).
    pub async fn get_deploy_status(self, t: &dyn Transport, c: &Credentials, external_id: &str) -> StatusResult {
        let project = &c.project_id_or_site_id;
        let (p, e) = (path_seg(project), path_seg(external_id));
        let url = match self {
            Self::Vercel => format!("{}/v13/deployments/{e}", mock_base("https://api.vercel.com")),
            Self::Netlify => format!("{}/api/v1/sites/{p}/deploys/{e}", mock_base("https://api.netlify.com")),
            Self::Aws => format!("{AWS_BASE}/apps/{p}/jobs/{e}"),
            Self::Gcp => format!("https://cloudbuild.googleapis.com/v1/projects/{p}/builds/{e}"),
            Self::Azure => format!("{AZURE_BASE}/{p}/builds/{e}?{AZURE_API_VERSION}"),
        };
        let res = match Self::call(t, Method::Get, url, &c.token, None).await {
            Ok(res) => res,
            Err(e) => return StatusResult::failed(e),
        };
        if !res.ok() {
            return StatusResult::failed(format!("{} status fetch failed HTTP {}: {}", self.label(), res.status, status_text(res.status)));
        }
        match parse(&res) {
            Ok(data) => self.map_status(&data, project),
            Err(e) => StatusResult::failed(e),
        }
    }

    pub fn map_status(self, data: &Value, project: &str) -> StatusResult {
        match self {
            Self::Vercel => {
                let preview = truthy(at(data, "/url")).map(|u| with_scheme(&u));
                let is_prod = at(data, "/target").as_str() == Some("production");
                StatusResult {
                    status: map_vercel_status(at(data, "/readyState").as_str().unwrap_or_default()),
                    production_url: if is_prod { vercel_alias(data).or_else(|| preview.clone()) } else { None },
                    preview_url: preview,
                    error_message: None,
                }
            }
            Self::Netlify => StatusResult {
                status: map_netlify_status(at(data, "/state").as_str().unwrap_or_default()),
                preview_url: truthy(at(data, "/deploy_ssl_url")).or_else(|| truthy(at(data, "/deploy_url"))).or_else(|| truthy(at(data, "/url"))),
                production_url: if at(data, "/context").as_str() == Some("production") {
                    truthy(at(data, "/ssl_url")).or_else(|| truthy(at(data, "/url")))
                } else {
                    None
                },
                error_message: at(data, "/error_message").as_str().map(|m| safe_body(m)),
            },
            Self::Aws => {
                let raw = truthy(at(data, "/job/summary/status")).or_else(|| truthy(at(data, "/status"))).unwrap_or_default();
                let branch = truthy(at(data, "/job/branchName")).unwrap_or_else(|| "main".into());
                StatusResult {
                    status: map_aws_status(&raw),
                    preview_url: Some(format!("https://{branch}.{project}.amplifyapp.com")),
                    production_url: is_prod_branch(&branch).then(|| format!("https://main.{project}.amplifyapp.com")),
                    error_message: None,
                }
            }
            Self::Gcp => {
                let branch = truthy(at(data, "/substitutions/BRANCH_NAME")).unwrap_or_else(|| "main".into());
                StatusResult {
                    status: map_gcp_status(&upper(at(data, "/status"))),
                    preview_url: Some(format!("https://{branch}--{project}.web.app")),
                    production_url: is_prod_branch(&branch).then(|| format!("https://{project}.web.app")),
                    error_message: None,
                }
            }
            Self::Azure => {
                let site = project.to_lowercase();
                let branch = truthy(at(data, "/properties/sourceBranch")).unwrap_or_else(|| "main".into());
                StatusResult {
                    status: map_azure_status(&upper(at(data, "/properties/status"))),
                    preview_url: Some(match truthy(at(data, "/properties/hostname")) {
                        Some(host) => format!("https://{host}"),
                        None => format!("https://{branch}-{site}.azurestaticapps.net"),
                    }),
                    production_url: is_prod_branch(&branch).then(|| format!("https://{site}.azurestaticapps.net")),
                    error_message: None,
                }
            }
        }
    }

    /// Rolls the environment back to `target_external_id`. Failures come back as an `error` result.
    pub async fn rollback(self, t: &dyn Transport, c: &Credentials, target_external_id: &str) -> DeployResult {
        let prefix = self.as_str();
        let project = &c.project_id_or_site_id;
        let (p, e) = (path_seg(project), path_seg(target_external_id));
        let (url, body, failure) = match self {
            Self::Vercel => (format!("{}/v9/projects/{p}/rollback/{e}", mock_base("https://api.vercel.com")), None, "Vercel rollback failed"),
            Self::Netlify => (format!("{}/api/v1/sites/{p}/deploys/{e}/restore", mock_base("https://api.netlify.com")), None, "Netlify restore failed"),
            Self::Aws => (format!("{AWS_BASE}/apps/{p}/jobs/{e}/rollback"), None, "AWS rollback failed"),
            Self::Gcp => (
                format!("https://run.googleapis.com/v1/namespaces/{p}/services/default/traffic"),
                Some(json!({ "percent": 100, "revisionName": target_external_id })),
                "GCP rollback failed",
            ),
            Self::Azure => (format!("{AZURE_BASE}/{p}/builds/{e}/reset?{AZURE_API_VERSION}"), None, "Azure rollback failed"),
        };
        let res = match Self::call(t, Method::Post, url, &c.token, body).await {
            Ok(res) => res,
            Err(e) => return DeployResult::failed(&format!("{prefix}-rollback-err"), e),
        };
        if !res.ok() {
            return DeployResult::failed(&format!("{prefix}-rollback-fail"), format!("{failure} HTTP {}: {}", res.status, safe_body(&res.body)));
        }
        // GCP and Azure do not read the response body.
        let data = match self {
            Self::Gcp | Self::Azure => Value::Null,
            _ => match parse(&res) {
                Ok(data) => data,
                Err(e) => return DeployResult::failed(&format!("{prefix}-rollback-err"), e),
            },
        };
        self.map_rollback(&data, project, target_external_id)
    }

    pub fn map_rollback(self, data: &Value, project: &str, target_external_id: &str) -> DeployResult {
        let target = || target_external_id.to_string();
        match self {
            Self::Vercel => {
                let preview = truthy(at(data, "/url")).map(|u| with_scheme(&u));
                DeployResult {
                    external_id: Some(truthy(at(data, "/id")).unwrap_or_else(target)),
                    status: map_vercel_status(&truthy(at(data, "/readyState")).unwrap_or_else(|| "READY".into())),
                    production_url: vercel_alias(data).or_else(|| preview.clone()),
                    preview_url: preview,
                    error_message: None,
                }
            }
            Self::Netlify => DeployResult {
                external_id: Some(truthy(at(data, "/id")).unwrap_or_else(target)),
                status: map_netlify_status(&truthy(at(data, "/state")).unwrap_or_else(|| "ready".into())),
                preview_url: truthy(at(data, "/deploy_ssl_url")).or_else(|| truthy(at(data, "/deploy_url"))).or_else(|| truthy(at(data, "/url"))),
                production_url: truthy(at(data, "/ssl_url")).or_else(|| truthy(at(data, "/url"))),
                error_message: None,
            },
            Self::Aws => {
                let production = format!("https://main.{project}.amplifyapp.com");
                DeployResult {
                    external_id: Some(truthy(at(data, "/jobId")).unwrap_or_else(target)),
                    status: map_aws_status(&truthy(at(data, "/status")).unwrap_or_else(|| "SUCCEED".into())),
                    preview_url: Some(production.clone()),
                    production_url: Some(production),
                    error_message: None,
                }
            }
            Self::Gcp => {
                let production = format!("https://{project}.web.app");
                DeployResult { external_id: Some(target()), status: "ready", preview_url: Some(production.clone()), production_url: Some(production), error_message: None }
            }
            Self::Azure => {
                let production = format!("https://{}.azurestaticapps.net", project.to_lowercase());
                DeployResult { external_id: Some(target()), status: "ready", preview_url: Some(production.clone()), production_url: Some(production), error_message: None }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domains::integrations::MockTransport;

    fn creds(project: &str) -> Credentials {
        Credentials { token: "tok_secret_123".into(), project_id_or_site_id: project.into() }
    }

    #[test]
    fn registry_and_status_maps() {
        for p in PROVIDERS {
            assert_eq!(ProviderKind::parse(p).unwrap().as_str(), p);
        }
        assert_eq!(ProviderKind::parse("heroku"), None);
        assert_eq!(map_vercel_status("analyzing"), "building");
        assert_eq!(map_vercel_status("CANCELED"), "cancelled");
        assert_eq!(map_vercel_status(""), "queued");
        assert_eq!(map_netlify_status("uploading"), "building");
        assert_eq!(map_aws_status("SUCCEED"), "ready");
        assert_eq!(map_aws_status("PENDING"), "queued");
        assert_eq!(map_gcp_status("timeout"), "cancelled");
        assert_eq!(map_azure_status("Succeeded"), "ready");
    }

    #[test]
    fn mock_base_url_only_accepts_loopback() {
        let d = "https://api.vercel.com";
        assert_eq!(base_url_from(None, d), d);
        assert_eq!(base_url_from(Some("http://127.0.0.1:4010/"), d), "http://127.0.0.1:4010");
        assert_eq!(base_url_from(Some("http://localhost:4010"), d), "http://localhost:4010");
        assert_eq!(base_url_from(Some("https://evil.example.com"), d), d);
        assert_eq!(base_url_from(Some("http://169.254.169.254"), d), d);
        assert_eq!(base_url_from(Some("file:///etc/passwd"), d), d);
    }

    #[test]
    fn path_segments_cannot_escape() {
        assert_eq!(path_seg("my app/../x?y"), "my%20app%2F..%2Fx%3Fy");
        assert_eq!(path_seg(".."), "%2E%2E");
        assert_eq!(path_seg("."), "%2E");
    }

    #[tokio::test]
    async fn vercel_test_connection_sends_bearer_and_reports_status() {
        let t = MockTransport::new().reply(200, json!({})).reply(403, json!({ "error": "forbidden" }));
        let ok = ProviderKind::Vercel.test_connection(&t, &creds("my-prj")).await;
        assert_eq!(ok, TestResult { ok: true, message: None });
        let req = &t.requests()[0];
        assert!(req.url.ends_with("/v9/projects/my-prj"), "{}", req.url);
        assert_eq!(req.method, Method::Get);
        assert_eq!(req.header_value("authorization"), Some("Bearer tok_secret_123"));
        assert!(!req.url.contains("tok_secret"));

        let bad = ProviderKind::Vercel.test_connection(&t, &creds("my-prj")).await;
        assert!(!bad.ok);
        assert_eq!(bad.message.as_deref(), Some("Vercel API returned HTTP 403: Forbidden"));

        let t = MockTransport::new().fail("Network error: connection failed");
        let net = ProviderKind::Gcp.test_connection(&t, &creds("p")).await;
        assert_eq!(net.message.as_deref(), Some("Network error: connection failed"));
    }

    #[tokio::test]
    async fn vercel_preview_and_production_triggers() {
        let t = MockTransport::new()
            .reply(200, json!({ "id": "dpl_preview_123", "readyState": "BUILDING", "url": "my-app-git-feature.vercel.app" }))
            .reply(200, json!({ "id": "dpl_prod_123", "readyState": "READY", "url": "my-app-xyz.vercel.app", "alias": ["my-app.vercel.app"] }));
        let preview = ProviderKind::Vercel.trigger_deploy(&t, &creds("my-app"), "preview", "feature", None).await;
        assert_eq!(preview.external_id.as_deref(), Some("dpl_preview_123"));
        assert_eq!(preview.status, "building");
        assert_eq!(preview.preview_url.as_deref(), Some("https://my-app-git-feature.vercel.app"));
        assert_eq!(preview.production_url, None);
        let body: Value = serde_json::from_str(t.requests()[0].body.as_deref().unwrap()).unwrap();
        assert_eq!(body, json!({ "name": "my-app", "project": "my-app", "gitSource": { "type": "github", "ref": "feature" } }));

        let prod = ProviderKind::Vercel.trigger_deploy(&t, &creds("my-app"), "production", "main", Some("abc")).await;
        assert_eq!(prod.external_id.as_deref(), Some("dpl_prod_123"));
        assert_eq!(prod.status, "ready");
        assert_eq!(prod.production_url.as_deref(), Some("https://my-app.vercel.app"));
        let body: Value = serde_json::from_str(t.requests()[1].body.as_deref().unwrap()).unwrap();
        assert_eq!(body["target"], "production");
        assert_eq!(body["gitSource"]["sha"], "abc");
    }

    #[tokio::test]
    async fn trigger_failure_bodies_are_redacted() {
        let t = MockTransport::new().reply_text(401, "bad credentials ghp_abcdefghijklmnopqrstuvwxyz0123456789AB");
        let r = ProviderKind::Netlify.trigger_deploy(&t, &creds("site"), "preview", "dev", None).await;
        assert_eq!(r.status, "error");
        assert!(r.external_id.unwrap().starts_with("netlify-failed-"));
        let msg = r.error_message.unwrap();
        assert!(msg.starts_with("Netlify deploy trigger failed HTTP 401: bad credentials"), "{msg}");
        assert!(!msg.contains("ghp_"), "{msg}");

        let t = MockTransport::new().reply_text(200, "<html>not json</html>");
        let r = ProviderKind::Vercel.trigger_deploy(&t, &creds("p"), "preview", "dev", None).await;
        assert_eq!(r.status, "error");
        assert!(r.external_id.unwrap().starts_with("vercel-err-"));
    }

    #[tokio::test]
    async fn aws_jobs_and_rollback() {
        let t = MockTransport::new()
            .reply(200, json!({ "jobSummary": { "jobId": "job_001", "status": "RUNNING" } }))
            .reply(200, json!({ "jobSummary": { "jobId": "job_002", "status": "SUCCEED" } }))
            .reply(200, json!({ "jobId": "job_prev_000", "status": "SUCCEED" }));
        let app = creds("d12345678abcdef");
        let preview = ProviderKind::Aws.trigger_deploy(&t, &app, "staging", "staging", None).await;
        assert_eq!((preview.external_id.as_deref(), preview.status), (Some("job_001"), "building"));
        assert_eq!(preview.preview_url.as_deref(), Some("https://staging.d12345678abcdef.amplifyapp.com"));
        assert_eq!(preview.production_url, None);
        assert_eq!(t.requests()[0].url, "https://amplify.us-east-1.amazonaws.com/apps/d12345678abcdef/branches/staging/jobs");
        let prod = ProviderKind::Aws.trigger_deploy(&t, &app, "production", "main", Some("c1")).await;
        assert_eq!(prod.status, "ready");
        assert_eq!(prod.production_url.as_deref(), Some("https://main.d12345678abcdef.amplifyapp.com"));
        let body: Value = serde_json::from_str(t.requests()[1].body.as_deref().unwrap()).unwrap();
        assert_eq!(body["commitId"], "c1");
        let rb = ProviderKind::Aws.rollback(&t, &app, "job_prev_000").await;
        assert_eq!((rb.external_id.as_deref(), rb.status), (Some("job_prev_000"), "ready"));
        assert_eq!(rb.production_url.as_deref(), Some("https://main.d12345678abcdef.amplifyapp.com"));
        assert!(t.requests()[2].url.ends_with("/apps/d12345678abcdef/jobs/job_prev_000/rollback"));
    }

    #[tokio::test]
    async fn netlify_gcp_azure_mapping() {
        let t = MockTransport::new()
            .reply(200, json!({ "deploy_id": "d1", "state": "enqueued", "deploy_ssl_url": "https://d1--site.netlify.app", "ssl_url": "https://site.netlify.app" }))
            .reply(200, json!({ "metadata": { "build": { "id": "b1", "status": "QUEUED" } } }))
            .reply(200, json!({ "name": "build-7", "properties": { "status": "Ready", "hostname": "x.azurestaticapps.net" } }))
            .reply(200, json!({}))
            .reply(200, json!({}));
        let n = ProviderKind::Netlify.trigger_deploy(&t, &creds("site"), "production", "main", None).await;
        assert_eq!((n.external_id.as_deref(), n.status), (Some("d1"), "building"));
        assert_eq!(n.production_url.as_deref(), Some("https://site.netlify.app"));
        let g = ProviderKind::Gcp.trigger_deploy(&t, &creds("proj"), "preview", "feat", Some("s1")).await;
        assert_eq!((g.external_id.as_deref(), g.status), (Some("b1"), "queued"));
        assert_eq!(g.preview_url.as_deref(), Some("https://feat--proj.web.app"));
        let body: Value = serde_json::from_str(t.requests()[1].body.as_deref().unwrap()).unwrap();
        assert_eq!(body, json!({ "source": { "repoSource": { "branchName": "feat", "commitSha": "s1" } }, "tags": ["preview", "feat"] }));
        let a = ProviderKind::Azure.trigger_deploy(&t, &creds("MySite"), "production", "main", None).await;
        assert_eq!((a.external_id.as_deref(), a.status), (Some("build-7"), "ready"));
        assert_eq!(a.preview_url.as_deref(), Some("https://x.azurestaticapps.net"));
        assert_eq!(a.production_url.as_deref(), Some("https://mysite.azurestaticapps.net"));
        assert!(t.requests()[2].url.ends_with("/staticSites/MySite/builds?api-version=2022-03-01"));
        let gr = ProviderKind::Gcp.rollback(&t, &creds("proj"), "rev-1").await;
        assert_eq!((gr.external_id.as_deref(), gr.production_url.as_deref()), (Some("rev-1"), Some("https://proj.web.app")));
        assert_eq!(serde_json::from_str::<Value>(t.requests()[3].body.as_deref().unwrap()).unwrap(), json!({ "percent": 100, "revisionName": "rev-1" }));
        let ar = ProviderKind::Azure.rollback(&t, &creds("MySite"), "b 1").await;
        assert!(t.requests()[4].url.ends_with("/staticSites/MySite/builds/b%201/reset?api-version=2022-03-01"));
        assert_eq!(ar.status, "ready");
    }

    #[test]
    fn status_and_rollback_mapping() {
        let v = ProviderKind::Vercel.map_status(&json!({ "readyState": "READY", "url": "preview.vercel.app", "target": "production" }), "p");
        assert_eq!(v.preview_url.as_deref(), Some("https://preview.vercel.app"));
        assert_eq!(v.production_url.as_deref(), Some("https://preview.vercel.app"));
        let a = ProviderKind::Aws.map_status(&json!({ "job": { "summary": { "status": "SUCCEED" }, "branchName": "main" } }), "d12345678abcdef");
        assert_eq!((a.status, a.production_url.as_deref()), ("ready", Some("https://main.d12345678abcdef.amplifyapp.com")));
        let rb = ProviderKind::Vercel.map_rollback(&json!({ "alias": ["my-app.vercel.app"] }), "p", "dpl_target_999");
        assert_eq!((rb.external_id.as_deref(), rb.status), (Some("dpl_target_999"), "ready"));
        assert_eq!(rb.production_url.as_deref(), Some("https://my-app.vercel.app"));
    }
}
