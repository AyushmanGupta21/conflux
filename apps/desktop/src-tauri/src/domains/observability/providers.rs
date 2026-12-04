//! Sentry / Datadog / Grafana / PagerDuty REST clients (port of `observability/sentryProvider.ts`,
//! `datadogProvider.ts`, `grafanaProvider.ts`, `pagerdutyProvider.ts` and
//! `observabilityProviderRegistry.ts`).
//!
//! Instance URLs are user-supplied, so requests to them go through the SSRF guard
//! (`Target::User`); the default public hosts are fixed. Grafana's default is the local dev
//! instance (`http://localhost:3000`), so Grafana allows loopback (never private or link-local).
//! Tokens only travel in headers. Remote ids are percent-encoded before they enter a URL path.
//! JSON mapping is kept in pure functions so it can be tested without the network.

use std::collections::BTreeMap;

use serde::Serialize;
use serde_json::{json, Value};

use crate::domains::integrations::{
    at, encode_uri_component, is_truthy, items, json_ms, string, trim_slashes, truthy, HttpRequest, HttpResponse, Method, Target, Transport,
};
use crate::services::ssrf;

pub const PROVIDERS: [&str; 4] = ["sentry", "datadog", "grafana", "pagerduty"];
pub const SEVERITIES: [&str; 5] = ["critical", "high", "medium", "low", "info"];
pub const STATUSES: [&str; 3] = ["triggered", "acknowledged", "resolved"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Provider {
    Sentry,
    Datadog,
    Grafana,
    Pagerduty,
}

impl Provider {
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "sentry" => Some(Self::Sentry),
            "datadog" => Some(Self::Datadog),
            "grafana" => Some(Self::Grafana),
            "pagerduty" => Some(Self::Pagerduty),
            _ => None,
        }
    }

    /// `ObservabilityProviderRegistry.getProvider`.
    pub fn get(s: &str) -> Result<Self, String> {
        Self::parse(s).ok_or_else(|| format!("Observability provider not supported: {s}"))
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Sentry => "sentry",
            Self::Datadog => "datadog",
            Self::Grafana => "grafana",
            Self::Pagerduty => "pagerduty",
        }
    }

    fn default_base(self) -> &'static str {
        match self {
            Self::Sentry => "https://sentry.io",
            Self::Datadog => "https://api.datadoghq.com",
            Self::Grafana => "http://localhost:3000",
            Self::Pagerduty => "https://api.pagerduty.com",
        }
    }

    /// SSRF options for this provider's user-supplied instance URL.
    pub fn ssrf_options(self) -> ssrf::Options {
        match self {
            Self::Grafana => ssrf::Options::LOCAL_DEV,
            _ => ssrf::Options::STRICT,
        }
    }
}

/// Credentials for one request. Deliberately not `Debug`: the token must never be formatted.
pub struct Credentials {
    pub token: String,
    pub instance_url: Option<String>,
    pub organization: Option<String>,
    pub project: Option<String>,
}

/// Mirrors `observabilityIncidentSchema`.
#[derive(Debug, Clone, Serialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct Incident {
    pub incident_id: String,
    pub connection_id: String,
    pub workspace_id: String,
    pub provider: String,
    pub external_id: String,
    pub title: String,
    pub summary: String,
    pub severity: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub service_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub environment: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stack_trace: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub event_count: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub first_seen_at: Option<i64>,
    pub last_seen_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub external_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tags: Option<BTreeMap<String, String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub imported_task_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct TestResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

impl TestResult {
    fn ok(message: &str) -> Self {
        Self { ok: true, message: Some(message.to_string()) }
    }
    fn failed(message: String) -> Self {
        Self { ok: false, message: Some(message) }
    }
}

// ------------------------------------------------------------------ small helpers

fn now() -> i64 {
    crate::db::now_ms()
}

/// `HTTP <status> <statusText>`.
fn http_status(res: &HttpResponse) -> String {
    match reqwest::StatusCode::from_u16(res.status).ok().and_then(|c| c.canonical_reason()) {
        Some(reason) => format!("HTTP {} {reason}", res.status),
        None => format!("HTTP {}", res.status),
    }
}

/// `${value}` in a JS template literal (missing → `undefined`).
fn tpl(v: &Value) -> String {
    match v {
        Value::Null => "undefined".into(),
        other => string(other),
    }
}

fn lower(v: &Value) -> String {
    v.as_str().unwrap_or_default().to_lowercase()
}

/// `{ key: string }` records: string values kept as-is, scalars stringified, others dropped.
fn string_map(v: &Value) -> BTreeMap<String, String> {
    v.as_object()
        .map(|m| m.iter().filter(|(_, v)| !v.is_null() && !v.is_object() && !v.is_array()).map(|(k, v)| (k.clone(), string(v))).collect())
        .unwrap_or_default()
}

fn pdate(v: &Value) -> Option<i64> {
    if is_truthy(v) { json_ms(v) } else { None }
}

impl Provider {
    fn base_url(self, c: &Credentials) -> String {
        trim_slashes(c.instance_url.as_deref().filter(|u| !u.is_empty()).unwrap_or(self.default_base()))
    }

    fn target(self, c: &Credentials) -> Target {
        match (self, c.instance_url.as_deref().filter(|u| !u.trim().is_empty())) {
            (Self::Grafana, _) => Target::User(ssrf::Options::LOCAL_DEV),
            (_, Some(_)) => Target::User(self.ssrf_options()),
            (_, None) => Target::Fixed,
        }
    }

    fn request(self, method: Method, url: String, c: &Credentials) -> HttpRequest {
        let token = c.token.trim();
        let req = HttpRequest::new(method, url, self.target(c)).header("Content-Type", "application/json");
        match self {
            Self::Sentry | Self::Grafana => req.bearer(token).header("Accept", "application/json"),
            Self::Datadog => req.header("DD-API-KEY", token).bearer(token).header("Accept", "application/json"),
            Self::Pagerduty => req
                .header("Authorization", format!("Token token={token}"))
                .header("Accept", "application/vnd.pagerduty+json;version=2")
                .header("From", "engineer@conflux.dev"),
        }
    }

    async fn http_get(self, t: &dyn Transport, url: String, c: &Credentials) -> Result<HttpResponse, String> {
        t.send(self.request(Method::Get, url, c)).await
    }

    fn sentry_org_project(c: &Credentials) -> (String, String) {
        let org = c.organization.as_deref().filter(|s| !s.is_empty()).unwrap_or("my-org");
        let project = c.project.as_deref().filter(|s| !s.is_empty()).unwrap_or("my-project");
        (encode_uri_component(org), encode_uri_component(project))
    }

    // -------------------------------------------------------------- operations

    /// `testConnection`: network failures become `{ ok: false, message }`.
    pub async fn test_connection(self, t: &dyn Transport, c: &Credentials) -> TestResult {
        match self.test_inner(t, c).await {
            Ok(r) => r,
            Err(message) => TestResult::failed(message),
        }
    }

    async fn test_inner(self, t: &dyn Transport, c: &Credentials) -> Result<TestResult, String> {
        let base = self.base_url(c);
        Ok(match self {
            Self::Sentry => {
                let (org, project) = Self::sentry_org_project(c);
                let res = self.http_get(t, format!("{base}/api/0/projects/{org}/{project}/"), c).await?;
                if res.ok() {
                    return Ok(TestResult::ok("Connected to Sentry successfully"));
                }
                if self.http_get(t, format!("{base}/api/0/users/me/"), c).await?.ok() {
                    return Ok(TestResult::ok("Authenticated with Sentry token"));
                }
                TestResult::failed(format!("Sentry authentication failed: {}", http_status(&res)))
            }
            Self::Datadog => {
                let res = self.http_get(t, format!("{base}/api/v1/validate"), c).await?;
                if res.ok() {
                    return Ok(TestResult::ok("Connected to Datadog successfully"));
                }
                TestResult::failed(format!("Datadog validation failed: {}", http_status(&res)))
            }
            Self::Grafana => {
                let res = self.http_get(t, format!("{base}/api/health"), c).await?;
                if res.ok() {
                    return Ok(TestResult::ok("Connected to Grafana successfully"));
                }
                if self.http_get(t, format!("{base}/api/org"), c).await?.ok() {
                    return Ok(TestResult::ok("Connected to Grafana Org"));
                }
                TestResult::failed(format!("Grafana connection check failed: {}", http_status(&res)))
            }
            Self::Pagerduty => {
                let res = self.http_get(t, format!("{base}/users/me"), c).await?;
                if res.ok() {
                    let user = res.json();
                    let who = truthy(at(&user, "/user/name")).or_else(|| truthy(at(&user, "/user/email"))).unwrap_or_else(|| "PagerDuty User".into());
                    return Ok(TestResult { ok: true, message: Some(format!("Connected as {who}")) });
                }
                TestResult::failed(format!("PagerDuty connection failed: {}", http_status(&res)))
            }
        })
    }

    pub async fn list_incidents(self, t: &dyn Transport, c: &Credentials, query: Option<&str>) -> Result<Vec<Incident>, String> {
        let base = self.base_url(c);
        let query = query.filter(|q| !q.is_empty());
        match self {
            Self::Sentry => {
                let (org, project) = Self::sentry_org_project(c);
                let qp = query.map(|q| format!("?query={}", encode_uri_component(q))).unwrap_or_default();
                let res = self.http_get(t, format!("{base}/api/0/projects/{org}/{project}/issues/{qp}"), c).await?;
                if !res.ok() {
                    return Err(format!("Failed to list Sentry issues: {}", http_status(&res)));
                }
                Ok(items(&res.json()).iter().map(|i| map_sentry_issue(i, c)).collect())
            }
            Self::Datadog => {
                let qp = query.map(|q| format!("?name={}", encode_uri_component(q))).unwrap_or_default();
                let res = self.http_get(t, format!("{base}/api/v1/monitor{qp}"), c).await?;
                if !res.ok() {
                    return Err(format!("Failed to list Datadog monitors: {}", http_status(&res)));
                }
                Ok(items(&res.json()).iter().map(|m| map_datadog_monitor(m, &base)).collect())
            }
            Self::Grafana => {
                let res = self.http_get(t, format!("{base}/api/alertmanager/grafana/api/v2/alerts"), c).await?;
                if !res.ok() {
                    let rules = self.http_get(t, format!("{base}/api/v1/provisioning/alert-rules"), c).await?;
                    if rules.ok() {
                        return Ok(items(&rules.json()).iter().map(|r| map_grafana_rule(r, &base)).collect());
                    }
                    return Err(format!("Failed to list Grafana alerts: {}", http_status(&res)));
                }
                let mut incidents: Vec<Incident> = items(&res.json()).iter().map(|a| map_grafana_alert(a, &base)).collect();
                if let Some(q) = query {
                    let q = q.to_lowercase();
                    incidents.retain(|i| matches_query(i, &q));
                }
                Ok(incidents)
            }
            Self::Pagerduty => {
                let qp = query.map(|q| format!("&query={}", encode_uri_component(q))).unwrap_or_default();
                let res = self.http_get(t, format!("{base}/incidents?limit=25&total=false{qp}"), c).await?;
                if !res.ok() {
                    return Err(format!("Failed to list PagerDuty incidents: {}", http_status(&res)));
                }
                Ok(items(at(&res.json(), "/incidents")).iter().map(map_pagerduty_incident).collect())
            }
        }
    }

    pub async fn get_incident(self, t: &dyn Transport, c: &Credentials, external_id: &str) -> Result<Incident, String> {
        let base = self.base_url(c);
        let id = encode_uri_component(external_id);
        match self {
            Self::Sentry => {
                let res = self.http_get(t, format!("{base}/api/0/issues/{id}/"), c).await?;
                if !res.ok() {
                    return Err(format!("Failed to get Sentry issue {external_id}: HTTP {}", res.status));
                }
                let mut incident = map_sentry_issue(&res.json(), c);
                if let Ok(event) = self.http_get(t, format!("{base}/api/0/issues/{id}/events/latest/"), c).await {
                    if event.ok() {
                        if let Some(trace) = extract_sentry_stack_trace(&event.json()) {
                            incident.stack_trace = Some(trace);
                        }
                    }
                }
                Ok(incident)
            }
            Self::Datadog => {
                let res = self.http_get(t, format!("{base}/api/v1/monitor/{id}"), c).await?;
                if !res.ok() {
                    return Err(format!("Failed to get Datadog monitor {external_id}: HTTP {}", res.status));
                }
                Ok(map_datadog_monitor(&res.json(), &base))
            }
            Self::Grafana => {
                let incidents = self.list_incidents(t, c, None).await?;
                incidents.into_iter().find(|i| i.external_id == external_id).ok_or_else(|| format!("Grafana incident not found: {external_id}"))
            }
            Self::Pagerduty => {
                let res = self.http_get(t, format!("{base}/incidents/{id}"), c).await?;
                if !res.ok() {
                    return Err(format!("Failed to get PagerDuty incident {external_id}: HTTP {}", res.status));
                }
                let data = res.json();
                let inc = if is_truthy(at(&data, "/incident")) { at(&data, "/incident").clone() } else { data };
                let mut mapped = map_pagerduty_incident(&inc);
                if let Ok(logs) = self.http_get(t, format!("{base}/incidents/{id}/log_entries?limit=5"), c).await {
                    if logs.ok() {
                        let entries = pagerduty_log_lines(&logs.json());
                        if !entries.is_empty() {
                            mapped.stack_trace = Some(entries.join("\n"));
                        }
                    }
                }
                Ok(mapped)
            }
        }
    }

    /// Remote acknowledge/resolve; `Ok(false)` when the provider refused.
    pub async fn update_incident_status(self, t: &dyn Transport, c: &Credentials, external_id: &str, status: &str) -> Result<bool, String> {
        let base = self.base_url(c);
        let id = encode_uri_component(external_id);
        match self {
            Self::Sentry => {
                let s = match status {
                    "resolved" => "resolved",
                    "acknowledged" => "ignored",
                    _ => "unresolved",
                };
                let req = self.request(Method::Put, format!("{base}/api/0/issues/{id}/"), c).json(&json!({ "status": s }));
                Ok(t.send(req).await?.ok())
            }
            Self::Datadog => {
                let action = match status {
                    "acknowledged" => "mute",
                    "resolved" => "unmute",
                    _ => return Ok(true),
                };
                Ok(t.send(self.request(Method::Post, format!("{base}/api/v1/monitor/{id}/{action}"), c)).await?.ok())
            }
            Self::Grafana => {
                if status != "acknowledged" {
                    return Ok(true);
                }
                let req = self.request(Method::Post, format!("{base}/api/alertmanager/grafana/api/v2/silences"), c).json(&grafana_silence(external_id, chrono::Utc::now()));
                Ok(t.send(req).await?.ok())
            }
            Self::Pagerduty => {
                let s = match status {
                    "resolved" => "resolved",
                    "acknowledged" => "acknowledged",
                    _ => "triggered",
                };
                let req = self
                    .request(Method::Put, format!("{base}/incidents/{id}"), c)
                    .json(&json!({ "incident": { "type": "incident_reference", "status": s } }));
                Ok(t.send(req).await?.ok())
            }
        }
    }
}

/// Case-insensitive match on title, summary or service (query already lower-cased).
pub fn matches_query(i: &Incident, q: &str) -> bool {
    i.title.to_lowercase().contains(q) || i.summary.to_lowercase().contains(q) || i.service_name.as_deref().is_some_and(|s| s.to_lowercase().contains(q))
}

// ------------------------------------------------------------------ mapping (pure)

fn base_incident(provider: &str) -> Incident {
    Incident { provider: provider.into(), ..Default::default() }
}

pub fn sentry_severity(level: &str) -> &'static str {
    match level.to_lowercase().as_str() {
        "fatal" => "critical",
        "error" => "high",
        "warning" => "medium",
        "info" => "low",
        _ => "medium",
    }
}

pub fn sentry_status(status: &str) -> &'static str {
    match status.to_lowercase().as_str() {
        "resolved" => "resolved",
        "ignored" => "acknowledged",
        _ => "triggered",
    }
}

pub fn map_sentry_issue(issue: &Value, c: &Credentials) -> Incident {
    let mut tags = BTreeMap::new();
    for t in items(at(issue, "/tags")) {
        if is_truthy(at(t, "/key")) && is_truthy(at(t, "/value")) {
            tags.insert(string(at(t, "/key")), string(at(t, "/value")));
        }
    }
    let metadata_value = truthy(at(issue, "/metadata/value"));
    let count = at(issue, "/count");
    let event_count = match count {
        Value::String(s) => s.trim().parse::<i64>().ok().or_else(|| s.trim().split(|ch: char| !ch.is_ascii_digit()).next().and_then(|d| d.parse().ok())),
        Value::Number(n) => n.as_i64(),
        Value::Null => Some(1),
        _ => None,
    };
    Incident {
        external_id: string(at(issue, "/id")),
        title: truthy(at(issue, "/title")).or_else(|| truthy(at(issue, "/culprit"))).unwrap_or_else(|| "Sentry Error".into()),
        summary: metadata_value
            .clone()
            .or_else(|| truthy(at(issue, "/culprit")))
            .or_else(|| truthy(at(issue, "/type")))
            .unwrap_or_else(|| "Application error".into()),
        severity: sentry_severity(at(issue, "/level").as_str().unwrap_or_default()).into(),
        status: sentry_status(at(issue, "/status").as_str().unwrap_or_default()).into(),
        service_name: Some(c.project.clone().filter(|s| !s.is_empty()).or_else(|| c.organization.clone().filter(|s| !s.is_empty())).unwrap_or_else(|| "backend".into())),
        environment: Some(
            truthy(at(issue, "/metadata/environment"))
                .or_else(|| tags.get("environment").filter(|s| !s.is_empty()).cloned())
                .unwrap_or_else(|| "production".into()),
        ),
        stack_trace: metadata_value.map(|v| format!("{}\n{v}", tpl(at(issue, "/title")))),
        event_count,
        first_seen_at: pdate(at(issue, "/firstSeen")),
        last_seen_at: pdate(at(issue, "/lastSeen")).unwrap_or_else(now),
        external_url: at(issue, "/permalink").as_str().map(str::to_string),
        tags: Some(tags),
        ..base_incident("sentry")
    }
}

pub fn extract_sentry_stack_trace(event: &Value) -> Option<String> {
    for entry in items(at(event, "/entries")) {
        let values = at(entry, "/data/values");
        if at(entry, "/type").as_str() == Some("exception") && is_truthy(values) {
            let mut lines = Vec::new();
            for val in items(values) {
                lines.push(format!("{}: {}", tpl(at(val, "/type")), tpl(at(val, "/value"))));
                for frame in items(at(val, "/stacktrace/frames")) {
                    let function = truthy(at(frame, "/function")).unwrap_or_else(|| "?".into());
                    lines.push(format!("    at {function} ({}:{}:{})", tpl(at(frame, "/filename")), tpl(at(frame, "/lineNo")), tpl(at(frame, "/colNo"))));
                }
            }
            return Some(lines.join("\n"));
        }
    }
    None
}

pub fn datadog_severity(state: &str) -> &'static str {
    match state.to_lowercase().as_str() {
        "alert" => "critical",
        "warn" => "medium",
        "no data" => "low",
        "ok" => "info",
        _ => "high",
    }
}

pub fn datadog_status(state: &str) -> &'static str {
    if state.eq_ignore_ascii_case("ok") { "resolved" } else { "triggered" }
}

pub fn map_datadog_monitor(m: &Value, base: &str) -> Incident {
    let mut tags = BTreeMap::new();
    let (mut service_name, mut environment) = (None, None);
    for t in items(at(m, "/tags")) {
        let Some(t) = t.as_str().filter(|t| t.contains(':')) else { continue };
        // JS `t.split(":", 2)`: the first two pieces only.
        let mut parts = t.split(':');
        let (k, v) = (parts.next().unwrap_or_default(), parts.next().unwrap_or_default());
        if !k.is_empty() && !v.is_empty() {
            tags.insert(k.to_string(), v.to_string());
            if k == "service" {
                service_name = Some(v.to_string());
            }
            if k == "env" {
                environment = Some(v.to_string());
            }
        }
    }
    let state = at(m, "/overall_state").as_str().unwrap_or_default();
    let query = truthy(at(m, "/query"));
    Incident {
        external_id: string(at(m, "/id")),
        title: truthy(at(m, "/name")).unwrap_or_else(|| "Datadog Alert".into()),
        summary: truthy(at(m, "/message")).or_else(|| query.clone()).unwrap_or_else(|| "Monitor breached configured threshold".into()),
        severity: datadog_severity(state).into(),
        status: datadog_status(state).into(),
        service_name: Some(service_name.unwrap_or_else(|| "production-cluster".into())),
        environment: Some(environment.unwrap_or_else(|| "production".into())),
        stack_trace: query.map(|q| format!("Query: {q}\nMessage: {}", truthy(at(m, "/message")).unwrap_or_else(|| "No alert message".into()))),
        event_count: Some(1),
        last_seen_at: pdate(at(m, "/modified")).unwrap_or_else(now),
        external_url: Some(format!("{base}/monitors/{}", tpl(at(m, "/id")))),
        tags: Some(tags),
        ..base_incident("datadog")
    }
}

pub fn grafana_severity(sev: &str) -> &'static str {
    match sev.to_lowercase().as_str() {
        "critical" | "page" => "critical",
        "warning" | "warn" => "high",
        "info" => "low",
        _ => "medium",
    }
}

pub fn map_grafana_alert(a: &Value, base: &str) -> Incident {
    let labels = at(a, "/labels");
    let ann = at(a, "/annotations");
    let label = |k: &str| truthy(at(labels, &format!("/{k}")));
    let annotation = |k: &str| truthy(at(ann, &format!("/{k}")));
    let status = if at(a, "/status/state").as_str() == Some("suppressed") { "acknowledged" } else { "triggered" };
    Incident {
        external_id: truthy(at(a, "/fingerprint")).or_else(|| label("alertname")).unwrap_or_else(|| format!("grafana-{}", now())),
        title: label("alertname").or_else(|| annotation("summary")).unwrap_or_else(|| "Grafana Alert".into()),
        summary: annotation("description")
            .or_else(|| annotation("summary"))
            .or_else(|| annotation("message"))
            .unwrap_or_else(|| "Alert condition fired".into()),
        severity: grafana_severity(&lower(at(labels, "/severity"))).into(),
        status: status.into(),
        service_name: Some(label("service").or_else(|| label("job")).or_else(|| label("app")).unwrap_or_else(|| "grafana-monitored".into())),
        environment: Some(label("environment").or_else(|| label("env")).unwrap_or_else(|| "production".into())),
        stack_trace: annotation("runbook_url").map(|u| format!("Runbook: {u}")),
        event_count: Some(1),
        first_seen_at: pdate(at(a, "/startsAt")),
        last_seen_at: pdate(at(a, "/updatedAt")).unwrap_or_else(now),
        external_url: Some(truthy(at(a, "/generatorURL")).unwrap_or_else(|| format!("{base}/alerting/list"))),
        tags: Some(string_map(labels)),
        ..base_incident("grafana")
    }
}

pub fn map_grafana_rule(rule: &Value, base: &str) -> Incident {
    Incident {
        external_id: truthy(at(rule, "/uid")).unwrap_or_else(|| tpl(at(rule, "/id"))),
        title: truthy(at(rule, "/title")).unwrap_or_else(|| "Grafana Alert Rule".into()),
        summary: truthy(at(rule, "/condition")).unwrap_or_else(|| "Rule evaluation in progress".into()),
        severity: "medium".into(),
        status: "triggered".into(),
        service_name: Some("grafana-rules".into()),
        environment: Some("production".into()),
        event_count: Some(1),
        last_seen_at: now(),
        external_url: Some(format!("{base}/alerting/grafana/{}/view", tpl(at(rule, "/uid")))),
        tags: Some(string_map(at(rule, "/labels"))),
        ..base_incident("grafana")
    }
}

/// Alertmanager silence for 24 hours (`acknowledged`).
pub fn grafana_silence(external_id: &str, now: chrono::DateTime<chrono::Utc>) -> Value {
    let iso = |d: chrono::DateTime<chrono::Utc>| d.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    json!({
        "matchers": [{ "name": "alertname", "value": external_id, "isRegex": false, "isEqual": true }],
        "startsAt": iso(now),
        "endsAt": iso(now + chrono::Duration::hours(24)),
        "createdBy": "Conflux Workspace",
        "comment": "Acknowledged via Conflux Observability",
    })
}

pub fn map_pagerduty_incident(inc: &Value) -> Incident {
    let status = match at(inc, "/status").as_str() {
        Some("resolved") => "resolved",
        Some("acknowledged") => "acknowledged",
        _ => "triggered",
    };
    let severity = match at(inc, "/urgency").as_str() {
        Some("high") => "critical",
        Some("low") => "low",
        _ => "medium",
    };
    let number = at(inc, "/incident_number");
    let mut tags = BTreeMap::new();
    tags.insert("urgency".to_string(), truthy(at(inc, "/urgency")).unwrap_or_else(|| "high".into()));
    tags.insert("incidentNumber".to_string(), if is_truthy(number) { string(number) } else { tpl(at(inc, "/id")) });
    if let Some(policy) = truthy(at(inc, "/escalation_policy/summary")) {
        tags.insert("escalationPolicy".to_string(), policy);
    }
    Incident {
        external_id: string(at(inc, "/id")),
        title: truthy(at(inc, "/title"))
            .or_else(|| truthy(at(inc, "/summary")))
            .unwrap_or_else(|| format!("PagerDuty Incident #{}", tpl(number))),
        summary: truthy(at(inc, "/summary")).or_else(|| truthy(at(inc, "/description"))).unwrap_or_else(|| "Active production page".into()),
        severity: severity.into(),
        status: status.into(),
        service_name: Some(truthy(at(inc, "/service/summary")).unwrap_or_else(|| "core-service".into())),
        environment: Some("production".into()),
        event_count: Some(1),
        first_seen_at: pdate(at(inc, "/created_at")),
        last_seen_at: pdate(at(inc, "/last_status_change_at")).unwrap_or_else(now),
        external_url: at(inc, "/html_url").as_str().map(str::to_string),
        tags: Some(tags),
        ..base_incident("pagerduty")
    }
}

/// `<local time>: <summary || type>` for each log entry.
pub fn pagerduty_log_lines(data: &Value) -> Vec<String> {
    items(at(data, "/log_entries"))
        .iter()
        .map(|e| {
            let time = at(e, "/created_at")
                .as_str()
                .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
                .map(|d| d.with_timezone(&chrono::Local).format("%-I:%M:%S %p").to_string())
                .unwrap_or_else(|| "Invalid Date".into());
            let what = truthy(at(e, "/summary")).unwrap_or_else(|| tpl(at(e, "/type")));
            format!("{time}: {what}")
        })
        .collect()
}
