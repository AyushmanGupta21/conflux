//! `cost:*` channels (port of `ipc/handlers/costHandlers.ts`, `cost/pricingMatrix.ts`,
//! `cost/usageMeterService.ts`, `cost/budgetService.ts`).
//!
//! Usage records and budgets live in memory for the session, as in the TS. The agent runtime
//! meters every model turn through [`CostState::record_usage`] and, unlike the Electron
//! runtime (which only recorded spend), refuses to start another model turn once a project,
//! team or run budget is exhausted ([`CostState::exhausted_budget`]).

use std::collections::HashMap;
use std::sync::Arc;

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tauri::{AppHandle, Manager};

use super::checks::{int_in, one_of, opt_one_of, required};
use crate::db::now_ms;
use crate::error::{IpcError, IpcResult};
use crate::ipc::{Ctx, Registry};

pub const BUDGET_SCOPES: [&str; 3] = ["project", "team", "run"];
pub const BUDGET_PERIODS: [&str; 2] = ["monthly", "total"];

// ------------------------------------------------------------------ pricing (TASK-COST-002)

/// USD per 1M tokens.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Pricing {
    pub input: f64,
    pub output: f64,
}

const PRICING: [(&str, Pricing); 26] = [
    // Anthropic — current generation (first-party API rates)
    ("claude-fable-5-1", Pricing { input: 10.0, output: 50.0 }),
    ("claude-fable-5", Pricing { input: 10.0, output: 50.0 }),
    ("claude-opus-5-5", Pricing { input: 4.0, output: 20.0 }),
    ("claude-opus-5", Pricing { input: 5.0, output: 25.0 }),
    ("claude-opus-4-8", Pricing { input: 5.0, output: 25.0 }),
    ("claude-sonnet-5-5", Pricing { input: 2.0, output: 10.0 }),
    ("claude-sonnet-5", Pricing { input: 2.0, output: 10.0 }),
    ("claude-haiku-5-5", Pricing { input: 0.1, output: 0.5 }),
    ("claude-haiku-4-5", Pricing { input: 1.0, output: 5.0 }),
    // Anthropic — legacy
    ("claude-3-7-sonnet", Pricing { input: 3.0, output: 15.0 }),
    ("claude-3-5-sonnet", Pricing { input: 3.0, output: 15.0 }),
    ("claude-3-5-haiku", Pricing { input: 0.8, output: 4.0 }),
    ("claude-3-opus", Pricing { input: 15.0, output: 75.0 }),
    // OpenAI
    ("gpt-4o", Pricing { input: 2.5, output: 10.0 }),
    ("gpt-4o-mini", Pricing { input: 0.15, output: 0.6 }),
    ("o1", Pricing { input: 15.0, output: 60.0 }),
    ("o3-mini", Pricing { input: 1.1, output: 4.4 }),
    // Google
    ("gemini-2-5-pro", Pricing { input: 1.25, output: 5.0 }),
    ("gemini-2-0-flash", Pricing { input: 0.1, output: 0.4 }),
    // DeepSeek
    ("deepseek-r1", Pricing { input: 0.55, output: 2.19 }),
    ("deepseek-v3", Pricing { input: 0.27, output: 1.1 }),
    // Local / self-hosted
    ("ollama", Pricing { input: 0.0, output: 0.0 }),
    ("local", Pricing { input: 0.0, output: 0.0 }),
    ("llama3", Pricing { input: 0.0, output: 0.0 }),
    ("qwen", Pricing { input: 0.0, output: 0.0 }),
    ("mistral-local", Pricing { input: 0.0, output: 0.0 }),
];

pub const DEFAULT_FALLBACK_PRICING: Pricing = Pricing { input: 1.0, output: 3.0 };

pub fn model_pricing(provider: &str, model: &str) -> Pricing {
    let provider = provider.to_lowercase();
    let model = model.to_lowercase();
    // Free presets: Groq's free tier, NVIDIA's free development endpoint and OpenRouter's `:free`
    // models (the only ones that preset accepts) cost nothing, like local models.
    let free_preset = provider == "groq" || provider == "nvidia" || (provider == "openrouter" && model.ends_with(":free"));
    if free_preset || provider == "ollama" || provider == "local" || provider == "mock" || provider.contains("local") {
        return Pricing { input: 0.0, output: 0.0 };
    }
    if let Some((_, p)) = PRICING.iter().find(|(k, _)| *k == model) {
        return *p;
    }
    // Partial match in table order (as `Object.entries` iterates the TS matrix).
    if let Some((_, p)) = PRICING.iter().find(|(k, _)| model.contains(k)) {
        return *p;
    }
    DEFAULT_FALLBACK_PRICING
}

pub fn round6(x: f64) -> f64 {
    (x * 1_000_000.0).round() / 1_000_000.0
}

pub fn estimated_cost_usd(provider: &str, model: &str, prompt_tokens: i64, completion_tokens: i64) -> f64 {
    let p = model_pricing(provider, model);
    round6(prompt_tokens as f64 / 1_000_000.0 * p.input + completion_tokens as f64 / 1_000_000.0 * p.output)
}

// ------------------------------------------------------------------ records and budgets

/// Mirrors `usageRecordSchema`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UsageRecord {
    pub record_id: String,
    pub run_id: String,
    pub agent_id: String,
    pub agent_role: String,
    pub project_id: String,
    pub team_id: String,
    pub org_id: String,
    pub model: String,
    pub provider: String,
    pub prompt_tokens: i64,
    pub completion_tokens: i64,
    pub total_tokens: i64,
    pub duration_ms: i64,
    pub estimated_cost_usd: f64,
    pub timestamp: i64,
}

#[derive(Debug, Clone, Serialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct Bucket {
    pub runs: i64,
    pub tokens: i64,
    pub cost_usd: f64,
}

/// Mirrors `usageSummarySchema`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UsageSummary {
    pub total_runs: i64,
    pub total_prompt_tokens: i64,
    pub total_completion_tokens: i64,
    pub total_tokens: i64,
    pub total_duration_ms: i64,
    pub total_cost_usd: f64,
    pub by_model: Map<String, Value>,
    pub by_agent: Map<String, Value>,
}

/// Mirrors `budgetLimitSchema`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BudgetLimit {
    pub budget_id: String,
    pub scope: String,
    pub scope_id: String,
    pub max_cost_usd: f64,
    pub max_tokens: i64,
    pub warning_threshold_percent: f64,
    pub current_cost_usd: f64,
    pub current_tokens: i64,
    pub period: String,
}

/// Mirrors `costWarningEventSchema`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CostWarning {
    pub scope: String,
    pub scope_id: String,
    pub current_cost_usd: f64,
    pub limit_usd: f64,
    pub percent_used: f64,
    pub message: String,
    pub is_exceeded: bool,
}

#[derive(Debug, Clone, Default)]
pub struct UsageInput {
    pub run_id: String,
    pub agent_id: String,
    pub agent_role: Option<String>,
    pub project_id: String,
    pub team_id: Option<String>,
    pub org_id: Option<String>,
    pub model: String,
    pub provider: String,
    pub prompt_tokens: i64,
    pub completion_tokens: i64,
    pub duration_ms: i64,
    pub estimated_cost_usd: Option<f64>,
}

#[derive(Debug, Clone, Default)]
pub struct SummaryFilter {
    pub project_id: Option<String>,
    pub team_id: Option<String>,
    pub org_id: Option<String>,
    pub agent_id: Option<String>,
}

#[derive(Debug, Clone)]
pub struct BudgetInput {
    pub scope: String,
    pub scope_id: String,
    pub max_cost_usd: f64,
    pub max_tokens: Option<i64>,
    pub warning_threshold_percent: Option<f64>,
    pub period: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct BudgetCheck {
    pub allowed: bool,
    pub reason: Option<String>,
    pub warning: Option<CostWarning>,
}

fn short_id(len: usize) -> String {
    uuid::Uuid::new_v4().simple().to_string()[..len].to_string()
}

/// JS `toFixed(2)`.
fn usd(x: f64) -> String {
    format!("{x:.2}")
}

fn build_warning(b: &BudgetLimit, is_exceeded: bool) -> CostWarning {
    let percent_used = (b.current_cost_usd / b.max_cost_usd * 100.0).round();
    let message = if is_exceeded {
        format!(
            "Budget exceeded for {} \"{}\": spent ${} of ${} ({percent_used}%).",
            b.scope,
            b.scope_id,
            usd(b.current_cost_usd),
            usd(b.max_cost_usd)
        )
    } else {
        format!(
            "Cost warning for {} \"{}\": spent ${} of ${} ({percent_used}%).",
            b.scope,
            b.scope_id,
            usd(b.current_cost_usd),
            usd(b.max_cost_usd)
        )
    };
    CostWarning {
        scope: b.scope.clone(),
        scope_id: b.scope_id.clone(),
        current_cost_usd: b.current_cost_usd,
        limit_usd: b.max_cost_usd,
        percent_used,
        message,
        is_exceeded,
    }
}

fn evaluate_threshold(b: &BudgetLimit) -> Option<CostWarning> {
    let percent = b.current_cost_usd / b.max_cost_usd * 100.0;
    if percent >= 100.0 {
        Some(build_warning(b, true))
    } else if percent >= b.warning_threshold_percent {
        Some(build_warning(b, false))
    } else {
        None
    }
}

/// Session-scoped meter and budgets (`usageMeterService` + `budgetService`).
#[derive(Default)]
pub struct CostState {
    records: Mutex<Vec<UsageRecord>>,
    /// `<scope>:<scopeId>` → budget.
    budgets: Mutex<HashMap<String, BudgetLimit>>,
}

fn key(scope: &str, scope_id: &str) -> String {
    format!("{scope}:{scope_id}")
}

impl CostState {
    /// TASK-COST-001..003: records one metered operation and applies it to the budgets.
    pub fn record_usage(&self, input: UsageInput) -> (UsageRecord, Option<CostWarning>) {
        let prompt = input.prompt_tokens.max(0);
        let completion = input.completion_tokens.max(0);
        let cost = input.estimated_cost_usd.unwrap_or_else(|| estimated_cost_usd(&input.provider, &input.model, prompt, completion));
        let record = UsageRecord {
            record_id: format!("rec-{}-{}", now_ms(), short_id(6)),
            run_id: input.run_id,
            agent_id: input.agent_id,
            agent_role: input.agent_role.unwrap_or_else(|| "assistant".into()),
            project_id: input.project_id,
            team_id: input.team_id.unwrap_or_else(|| "team-default".into()),
            org_id: input.org_id.unwrap_or_else(|| "org-default".into()),
            model: input.model,
            provider: input.provider,
            prompt_tokens: prompt,
            completion_tokens: completion,
            total_tokens: prompt + completion,
            duration_ms: input.duration_ms.max(0),
            estimated_cost_usd: cost,
            timestamp: now_ms(),
        };
        self.records.lock().push(record.clone());
        let warning = self.record_spend(&record);
        (record, warning)
    }

    fn record_spend(&self, r: &UsageRecord) -> Option<CostWarning> {
        let mut budgets = self.budgets.lock();
        let mut warning = None;
        let mut apply = |k: String| {
            if let Some(b) = budgets.get_mut(&k) {
                b.current_cost_usd = round6(b.current_cost_usd + r.estimated_cost_usd);
                b.current_tokens += r.total_tokens;
                if let Some(w) = evaluate_threshold(b) {
                    warning = Some(w);
                }
            }
        };
        apply(key("project", &r.project_id));
        if !r.team_id.is_empty() {
            apply(key("team", &r.team_id));
        }
        apply(key("run", &r.run_id));
        warning
    }

    pub fn summary(&self, f: &SummaryFilter) -> UsageSummary {
        let records = self.records.lock();
        let keep = |v: &Option<String>, actual: &str| v.as_deref().filter(|s| !s.is_empty()).is_none_or(|s| s == actual);
        let matched: Vec<&UsageRecord> = records
            .iter()
            .filter(|r| keep(&f.project_id, &r.project_id) && keep(&f.team_id, &r.team_id) && keep(&f.org_id, &r.org_id) && keep(&f.agent_id, &r.agent_id))
            .collect();
        let mut by_model: Vec<(String, Bucket)> = Vec::new();
        let mut by_agent: Vec<(String, Bucket)> = Vec::new();
        let add = |list: &mut Vec<(String, Bucket)>, k: &str, r: &UsageRecord| {
            let idx = match list.iter().position(|(name, _)| name == k) {
                Some(i) => i,
                None => {
                    list.push((k.to_string(), Bucket::default()));
                    list.len() - 1
                }
            };
            let b = &mut list[idx].1;
            b.runs += 1;
            b.tokens += r.total_tokens;
            b.cost_usd = round6(b.cost_usd + r.estimated_cost_usd);
        };
        let (mut prompt, mut completion, mut total, mut duration, mut cost) = (0, 0, 0, 0, 0.0);
        for r in &matched {
            prompt += r.prompt_tokens;
            completion += r.completion_tokens;
            total += r.total_tokens;
            duration += r.duration_ms;
            cost += r.estimated_cost_usd;
            add(&mut by_model, &r.model, r);
            add(&mut by_agent, &r.agent_id, r);
        }
        let to_map = |list: Vec<(String, Bucket)>| list.into_iter().map(|(k, b)| (k, serde_json::to_value(b).unwrap_or(Value::Null))).collect();
        UsageSummary {
            total_runs: matched.len() as i64,
            total_prompt_tokens: prompt,
            total_completion_tokens: completion,
            total_tokens: total,
            total_duration_ms: duration,
            total_cost_usd: round6(cost),
            by_model: to_map(by_model),
            by_agent: to_map(by_agent),
        }
    }

    pub fn set_budget(&self, input: BudgetInput) -> BudgetLimit {
        let mut budgets = self.budgets.lock();
        let k = key(&input.scope, &input.scope_id);
        let existing = budgets.get(&k).cloned();
        let budget = BudgetLimit {
            budget_id: existing.as_ref().map(|b| b.budget_id.clone()).unwrap_or_else(|| format!("bgt-{}-{}", now_ms(), short_id(5))),
            scope: input.scope,
            scope_id: input.scope_id,
            max_cost_usd: input.max_cost_usd,
            max_tokens: input.max_tokens.or(existing.as_ref().map(|b| b.max_tokens)).unwrap_or(10_000_000),
            warning_threshold_percent: input.warning_threshold_percent.or(existing.as_ref().map(|b| b.warning_threshold_percent)).unwrap_or(80.0),
            current_cost_usd: existing.as_ref().map(|b| b.current_cost_usd).unwrap_or(0.0),
            current_tokens: existing.as_ref().map(|b| b.current_tokens).unwrap_or(0),
            period: input.period.or(existing.map(|b| b.period)).unwrap_or_else(|| "monthly".into()),
        };
        budgets.insert(k, budget.clone());
        budget
    }

    pub fn get_budget(&self, scope: &str, scope_id: &str) -> Option<BudgetLimit> {
        self.budgets.lock().get(&key(scope, scope_id)).cloned()
    }

    /// TASK-COST-006: headroom check before a run starts.
    pub fn check_run_budget(&self, project_id: &str, team_id: Option<&str>, estimated_cost_usd: Option<f64>) -> BudgetCheck {
        let estimated = estimated_cost_usd.unwrap_or(0.1);
        if let Some(b) = self.get_budget("project", project_id) {
            if b.current_cost_usd + estimated > b.max_cost_usd {
                return BudgetCheck {
                    allowed: false,
                    reason: Some(format!(
                        "Project budget exceeded: current spend (${}) + estimated (${}) exceeds project limit (${}).",
                        usd(b.current_cost_usd),
                        usd(estimated),
                        usd(b.max_cost_usd)
                    )),
                    warning: Some(build_warning(&b, true)),
                };
            }
            let projected = (b.current_cost_usd + estimated) / b.max_cost_usd * 100.0;
            if projected >= b.warning_threshold_percent {
                return BudgetCheck { allowed: true, reason: None, warning: Some(build_warning(&b, false)) };
            }
        }
        if let Some(team) = team_id.filter(|t| !t.is_empty()) {
            if let Some(b) = self.get_budget("team", team) {
                if b.current_cost_usd + estimated > b.max_cost_usd {
                    return BudgetCheck {
                        allowed: false,
                        reason: Some(format!(
                            "Team budget exceeded: current spend (${}) + estimated (${}) exceeds team limit (${}).",
                            usd(b.current_cost_usd),
                            usd(estimated),
                            usd(b.max_cost_usd)
                        )),
                        warning: Some(build_warning(&b, true)),
                    };
                }
            }
        }
        BudgetCheck { allowed: true, reason: None, warning: None }
    }

    /// Runtime gate (runaway protection): the message of the first exhausted project, team
    /// or run budget (spend or tokens at or over the limit).
    pub fn exhausted_budget(&self, project_id: &str, team_id: &str, run_id: &str) -> Option<String> {
        let budgets = self.budgets.lock();
        [key("project", project_id), key("team", team_id), key("run", run_id)].iter().find_map(|k| {
            budgets
                .get(k)
                .filter(|b| b.current_cost_usd >= b.max_cost_usd || b.current_tokens >= b.max_tokens)
                .map(|b| build_warning(b, true).message)
        })
    }
}

pub fn init(app: &AppHandle) {
    app.manage(Arc::new(CostState::default()));
}

pub fn state(app: &AppHandle) -> Arc<CostState> {
    app.state::<Arc<CostState>>().inner().clone()
}

// ------------------------------------------------------------------ channels

fn nonneg(field: &str, v: f64) -> IpcResult<f64> {
    if !v.is_finite() || v < 0.0 {
        return Err(IpcError::invalid(format!("{field} must be a non-negative number.")));
    }
    Ok(v)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RecordUsageRequest {
    run_id: String,
    agent_id: String,
    agent_role: Option<String>,
    project_id: String,
    team_id: Option<String>,
    org_id: Option<String>,
    model: String,
    provider: String,
    prompt_tokens: f64,
    completion_tokens: f64,
    duration_ms: f64,
    estimated_cost_usd: Option<f64>,
}

impl RecordUsageRequest {
    fn into_input(self) -> IpcResult<UsageInput> {
        required("runId", &self.run_id)?;
        required("agentId", &self.agent_id)?;
        required("projectId", &self.project_id)?;
        required("model", &self.model)?;
        required("provider", &self.provider)?;
        let prompt = int_in("promptTokens", self.prompt_tokens, Some(0.0), None)?;
        let completion = int_in("completionTokens", self.completion_tokens, Some(0.0), None)?;
        let duration = int_in("durationMs", self.duration_ms, Some(0.0), None)?;
        let cost = self.estimated_cost_usd.map(|c| nonneg("estimatedCostUsd", c)).transpose()?;
        Ok(UsageInput {
            run_id: self.run_id,
            agent_id: self.agent_id,
            agent_role: self.agent_role,
            project_id: self.project_id,
            team_id: self.team_id,
            org_id: self.org_id,
            model: self.model,
            provider: self.provider,
            prompt_tokens: prompt,
            completion_tokens: completion,
            duration_ms: duration,
            estimated_cost_usd: cost,
        })
    }
}

#[derive(Serialize)]
struct RecordUsageResponse {
    record: UsageRecord,
    warning: Option<CostWarning>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SummaryRequest {
    project_id: Option<String>,
    team_id: Option<String>,
    org_id: Option<String>,
    agent_id: Option<String>,
}

#[derive(Serialize)]
struct SummaryResponse {
    summary: UsageSummary,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetBudgetRequest {
    scope: String,
    scope_id: String,
    max_cost_usd: f64,
    max_tokens: Option<f64>,
    warning_threshold_percent: Option<f64>,
    period: Option<String>,
}

impl SetBudgetRequest {
    fn into_input(self) -> IpcResult<BudgetInput> {
        one_of("scope", &self.scope, &BUDGET_SCOPES)?;
        required("scopeId", &self.scope_id)?;
        if !self.max_cost_usd.is_finite() || self.max_cost_usd <= 0.0 {
            return Err(IpcError::invalid("maxCostUsd must be a positive number."));
        }
        let max_tokens = self.max_tokens.map(|t| int_in("maxTokens", t, Some(1.0), None)).transpose()?;
        if let Some(w) = self.warning_threshold_percent {
            if !w.is_finite() || !(1.0..=100.0).contains(&w) {
                return Err(IpcError::invalid("warningThresholdPercent must be between 1 and 100."));
            }
        }
        opt_one_of("period", &self.period, &BUDGET_PERIODS)?;
        Ok(BudgetInput {
            scope: self.scope,
            scope_id: self.scope_id,
            max_cost_usd: self.max_cost_usd,
            max_tokens,
            warning_threshold_percent: self.warning_threshold_percent,
            period: self.period,
        })
    }
}

#[derive(Serialize)]
struct BudgetResponse {
    budget: BudgetLimit,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GetBudgetRequest {
    scope: String,
    scope_id: String,
}

#[derive(Serialize)]
struct GetBudgetResponse {
    budget: Option<BudgetLimit>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CheckRunBudgetRequest {
    project_id: String,
    team_id: Option<String>,
    estimated_cost_usd: Option<f64>,
    estimated_tokens: Option<f64>,
}

#[derive(Serialize)]
struct CheckRunBudgetResponse {
    allowed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<String>,
    warning: Option<CostWarning>,
}

pub fn register(r: &mut Registry) {
    r.add("cost:recordUsage", |ctx: Ctx, req: RecordUsageRequest| async move {
        let input = req.into_input()?;
        let (record, warning) = state(&ctx.app).record_usage(input);
        Ok(RecordUsageResponse { record, warning })
    });

    r.add("cost:getUsageSummary", |ctx: Ctx, req: SummaryRequest| async move {
        let filter = SummaryFilter { project_id: req.project_id, team_id: req.team_id, org_id: req.org_id, agent_id: req.agent_id };
        Ok(SummaryResponse { summary: state(&ctx.app).summary(&filter) })
    });

    r.add("cost:setBudget", |ctx: Ctx, req: SetBudgetRequest| async move {
        let input = req.into_input()?;
        Ok(BudgetResponse { budget: state(&ctx.app).set_budget(input) })
    });

    r.add("cost:getBudget", |ctx: Ctx, req: GetBudgetRequest| async move {
        one_of("scope", &req.scope, &BUDGET_SCOPES)?;
        required("scopeId", &req.scope_id)?;
        Ok(GetBudgetResponse { budget: state(&ctx.app).get_budget(&req.scope, &req.scope_id) })
    });

    r.add("cost:checkRunBudget", |ctx: Ctx, req: CheckRunBudgetRequest| async move {
        required("projectId", &req.project_id)?;
        let estimated = req.estimated_cost_usd.map(|c| nonneg("estimatedCostUsd", c)).transpose()?;
        if let Some(t) = req.estimated_tokens {
            int_in("estimatedTokens", t, Some(0.0), None)?;
        }
        let check = state(&ctx.app).check_run_budget(&req.project_id, req.team_id.as_deref(), estimated);
        Ok(CheckRunBudgetResponse { allowed: check.allowed, reason: check.reason, warning: check.warning })
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn usage(project: &str, model: &str, prompt: i64, completion: i64, cost: Option<f64>) -> UsageInput {
        UsageInput {
            run_id: "run-1".into(),
            agent_id: "agent-1".into(),
            agent_role: Some("backend".into()),
            project_id: project.into(),
            model: model.into(),
            provider: "anthropic".into(),
            prompt_tokens: prompt,
            completion_tokens: completion,
            duration_ms: 1500,
            estimated_cost_usd: cost,
            ..Default::default()
        }
    }

    #[test]
    fn pricing_matrix() {
        assert_eq!(estimated_cost_usd("anthropic", "claude-3-7-sonnet", 1_000_000, 1_000_000), 18.0);
        assert_eq!(estimated_cost_usd("openai", "gpt-4o", 1_000_000, 1_000_000), 12.5);
        assert_eq!(estimated_cost_usd("ollama", "llama3", 5_000_000, 5_000_000), 0.0);
        assert_eq!(estimated_cost_usd("mock", "claude-opus-5-5", 5_000_000, 5_000_000), 0.0);
        assert_eq!(estimated_cost_usd("unknown", "mystery-model", 1_000_000, 1_000_000), 4.0);
        // Exact first, then a partial match in table order.
        assert_eq!(model_pricing("anthropic", "claude-opus-5-5").input, 4.0);
        // The free presets record $0; a paid OpenRouter model would not be free.
        assert_eq!(estimated_cost_usd("groq", "openai/gpt-oss-120b", 1_000_000, 1_000_000), 0.0);
        assert_eq!(estimated_cost_usd("nvidia", "nvidia/nemotron-3-ultra-550b-a55b", 1_000_000, 1_000_000), 0.0);
        assert_eq!(estimated_cost_usd("openrouter", "openai/gpt-oss-120b:free", 1_000_000, 1_000_000), 0.0);
        assert_eq!(estimated_cost_usd("ollama", "qwen2.5-coder:7b", 1_000_000, 1_000_000), 0.0);
        assert!(estimated_cost_usd("openrouter", "openai/gpt-oss-120b", 1_000_000, 1_000_000) > 0.0);
        assert_eq!(model_pricing("anthropic", "Claude-Sonnet-5-5-preview").input, 2.0);
    }

    #[test]
    fn meter_attributes_and_summarises() {
        let s = CostState::default();
        let (r, w) = s.record_usage(usage("p1", "gpt-4o", 1000, 500, None));
        assert!(w.is_none());
        assert_eq!(r.agent_role, "backend");
        assert_eq!(r.team_id, "team-default");
        assert_eq!(r.total_tokens, 1500);
        assert_eq!(r.estimated_cost_usd, 0.0075);
        s.record_usage(usage("p1", "claude-opus-5-5", 2000, 1000, Some(0.5)));
        s.record_usage(usage("p2", "gpt-4o", 10, 10, None));
        let sum = s.summary(&SummaryFilter { project_id: Some("p1".into()), ..Default::default() });
        assert_eq!(sum.total_runs, 2);
        assert_eq!(sum.total_tokens, 4500);
        assert_eq!(sum.total_cost_usd, 0.5075);
        assert_eq!(sum.by_model["gpt-4o"]["runs"], 1);
        assert_eq!(sum.by_agent["agent-1"]["tokens"], 4500);
        let json = serde_json::to_value(&sum).unwrap();
        assert!(json.get("byModel").is_some() && json.get("totalCostUsd").is_some());
    }

    #[test]
    fn budgets_warn_and_exhaust() {
        let s = CostState::default();
        let b = s.set_budget(BudgetInput { scope: "project".into(), scope_id: "p1".into(), max_cost_usd: 1.0, max_tokens: None, warning_threshold_percent: None, period: None });
        assert_eq!((b.max_tokens, b.warning_threshold_percent, b.period.as_str()), (10_000_000, 80.0, "monthly"));
        let (_, w) = s.record_usage(usage("p1", "x", 0, 0, Some(0.85)));
        let w = w.unwrap();
        assert!(!w.is_exceeded);
        assert_eq!(w.percent_used, 85.0);
        assert_eq!(w.message, "Cost warning for project \"p1\": spent $0.85 of $1.00 (85%).");
        assert!(s.exhausted_budget("p1", "team-default", "run-1").is_none());
        let (_, w) = s.record_usage(usage("p1", "x", 0, 0, Some(0.2)));
        assert!(w.unwrap().is_exceeded);
        assert_eq!(s.exhausted_budget("p1", "team-default", "run-1").unwrap(), "Budget exceeded for project \"p1\": spent $1.05 of $1.00 (105%).");
        // Re-setting keeps the spend.
        let again = s.set_budget(BudgetInput { scope: "project".into(), scope_id: "p1".into(), max_cost_usd: 5.0, max_tokens: None, warning_threshold_percent: Some(50.0), period: None });
        assert_eq!((again.budget_id, again.current_cost_usd), (b.budget_id, 1.05));
    }

    #[test]
    fn run_budget_headroom() {
        let s = CostState::default();
        assert!(s.check_run_budget("p1", None, None).allowed);
        s.set_budget(BudgetInput { scope: "project".into(), scope_id: "p1".into(), max_cost_usd: 1.0, max_tokens: None, warning_threshold_percent: None, period: None });
        s.record_usage(usage("p1", "x", 0, 0, Some(0.75)));
        let c = s.check_run_budget("p1", None, Some(0.1));
        assert!(c.allowed && c.warning.is_some());
        let c = s.check_run_budget("p1", None, Some(0.5));
        assert!(!c.allowed);
        assert_eq!(c.reason.unwrap(), "Project budget exceeded: current spend ($0.75) + estimated ($0.50) exceeds project limit ($1.00).");
        s.set_budget(BudgetInput { scope: "team".into(), scope_id: "t1".into(), max_cost_usd: 0.01, max_tokens: None, warning_threshold_percent: None, period: None });
        assert!(!s.check_run_budget("p2", Some("t1"), Some(0.05)).allowed);
    }

    #[test]
    fn request_refinements() {
        let parse = |v: Value| serde_json::from_value::<SetBudgetRequest>(v).unwrap().into_input();
        assert!(parse(serde_json::json!({ "scope": "project", "scopeId": "p", "maxCostUsd": 1 })).is_ok());
        assert!(parse(serde_json::json!({ "scope": "org", "scopeId": "p", "maxCostUsd": 1 })).is_err());
        assert!(parse(serde_json::json!({ "scope": "run", "scopeId": "p", "maxCostUsd": 0 })).is_err());
        assert!(parse(serde_json::json!({ "scope": "run", "scopeId": "p", "maxCostUsd": 1, "maxTokens": 1.5 })).is_err());
        assert!(parse(serde_json::json!({ "scope": "run", "scopeId": "p", "maxCostUsd": 1, "warningThresholdPercent": 0 })).is_err());
        let rec = |v: Value| serde_json::from_value::<RecordUsageRequest>(v).unwrap().into_input();
        let ok = serde_json::json!({ "runId": "r", "agentId": "a", "projectId": "p", "model": "m", "provider": "x", "promptTokens": 1, "completionTokens": 2, "durationMs": 3 });
        assert!(rec(ok.clone()).is_ok());
        let mut bad = ok;
        bad["promptTokens"] = serde_json::json!(-1);
        assert!(rec(bad).is_err());
    }
}
