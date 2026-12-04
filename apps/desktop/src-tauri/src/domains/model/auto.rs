//! Auto model selection: the `auto` provider/model picks a concrete model for each run.
//!
//! - **Candidates** ([`CANDIDATES`]): known tool-call-capable models, the free presets first
//!   (Groq, NVIDIA, OpenRouter `:free`, a local Ollama model), Claude last. A candidate is
//!   usable only when its provider can serve it right now: a key is configured, or (Ollama)
//!   the local server answered and has the model installed. Kimi and GLM are never used
//!   (they time out on the free endpoints).
//! - **Tier** ([`classify`]): a strong model for planning, long or multi-step work,
//!   refactors, architecture and debugging; a fast model for short or simple edits, read-only
//!   reviews, renames and comments. Deterministic keyword and size rules over the task the
//!   person wrote (never over repository content or model output).
//! - **Health** ([`Health`]): rate limits, timeouts, 5xx and rejected keys are remembered per
//!   provider/model with a cooldown (kept in `auto-health.json`, so a restart does not send the
//!   next run straight back to a rate-limited model). Cooling models go to the end of the chain.
//! - **Chain** ([`chain`]): the preferred tier's free models, then the other tier's, then
//!   Claude. A failing turn moves along it and never tries a model twice.
//!
//! Nothing here sees a key: usability comes in as a predicate from the caller.

use std::collections::HashMap;
use std::path::PathBuf;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

/// The provider id and model id of the Auto choice (`model-settings.json`, IPC).
pub const AUTO: &str = "auto";

/// What the timeline says when no model key is set (Auto never falls back silently).
pub const NO_KEY_NOTE: &str = "No model key is set, so Auto is using the offline mock. Add a free key (Groq or NVIDIA) in Model settings for real agent work.";
/// A provider is set up, but none of the models Auto uses is available on it.
pub const NOTHING_USABLE_NOTE: &str =
    "None of the models Auto uses is available with your setup, so Auto is using the offline mock. Add a free key (Groq or NVIDIA) in Model settings, or install qwen2.5-coder:7b in Ollama.";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tier {
    /// Planning, long or multi-step work, refactors, architecture, debugging.
    Strong,
    /// Short or simple edits, read-only reviews, renames, comments.
    Fast,
}

impl Tier {
    pub fn label(self) -> &'static str {
        match self {
            Tier::Strong => "strong",
            Tier::Fast => "fast",
        }
    }
}

/// A model Auto may choose.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Candidate {
    pub provider: &'static str,
    pub model: &'static str,
    pub tier: Tier,
    /// "GPT-OSS 120B on Groq".
    pub label: &'static str,
    /// Billed per token (Claude); free candidates always come first.
    pub paid: bool,
}

const fn c(provider: &'static str, model: &'static str, tier: Tier, label: &'static str, paid: bool) -> Candidate {
    Candidate { provider, model, tier, label, paid }
}

/// Ranked within each tier (best first). Only models known to call tools reliably.
/// NVIDIA's Nemotron models lead each tier (owner decision, 2026-12-03): in live multi-agent runs
/// they finished more work than GPT-OSS, and NVIDIA's free tier is not held back by Groq's
/// 8K-tokens-per-minute limit. GPT-OSS on Groq stays next, so Auto still works with only a Groq key.
pub const CANDIDATES: [Candidate; 12] = [
    c("nvidia", "nvidia/nemotron-3-ultra-550b-a55b", Tier::Strong, "Nemotron 3 Ultra on NVIDIA", false),
    c("nvidia", "nvidia/nemotron-3.5-super-vl-120b-a12b", Tier::Strong, "Nemotron 3.5 Super 120B on NVIDIA", false),
    c("groq", "openai/gpt-oss-120b", Tier::Strong, "GPT-OSS 120B on Groq", false),
    c("openrouter", "openai/gpt-oss-120b:free", Tier::Strong, "GPT-OSS 120B (free) on OpenRouter", false),
    c("nvidia", "mistralai/mistral-large-4-1t-a52b", Tier::Strong, "Mistral Large 4 on NVIDIA", false),
    c("nvidia", "nvidia/nemotron-3.5-lightning-30b-a3b", Tier::Fast, "Nemotron 3.5 Lightning 30B on NVIDIA", false),
    c("groq", "openai/gpt-oss-20b", Tier::Fast, "GPT-OSS 20B on Groq", false),
    c("groq", "qwen/qwen3.8-27b", Tier::Fast, "Qwen3.8 27B on Groq", false),
    c("openrouter", "qwen/qwen3-coder:free", Tier::Fast, "Qwen3 Coder (free) on OpenRouter", false),
    c("ollama", "qwen2.5-coder:7b", Tier::Fast, "Qwen2.5 Coder 7B on Ollama", false),
    c("anthropic", "claude-opus-5-5", Tier::Strong, "Claude Opus 5.5", true),
    c("anthropic", "claude-haiku-5-5", Tier::Fast, "Claude Haiku 5.5", true),
];

/// Models Auto never uses, whatever a list offers: Kimi and GLM time out on the free endpoints.
pub fn excluded(model: &str) -> bool {
    let m = model.to_ascii_lowercase();
    m.contains("kimi") || m.contains("glm")
}

/// The candidate for `provider`/`model`, if Auto knows it.
pub fn candidate(provider: &str, model: &str) -> Option<Candidate> {
    CANDIDATES.iter().copied().find(|c| c.provider == provider && c.model == model)
}

// ------------------------------------------------------------------ task signals

/// What the run is about (the person's task; never repository text or model output).
#[derive(Debug, Clone, Copy, Default)]
pub struct TaskSignals<'a> {
    pub title: &'a str,
    pub description: &'a str,
    /// The run can plan shared work for the team (`team_plan` is offered).
    pub plans_shared_work: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Classified {
    pub tier: Tier,
    /// Why, for the timeline ("the task mentions “refactor”").
    pub reason: String,
}

/// Word stems that call for a strong model (prefix match on whole words).
const STRONG_STEMS: [&str; 22] = [
    "refactor", "architect", "debug", "investigat", "diagnos", "migrat", "rewrit", "redesign", "implement", "optimi", "performance", "secur", "vulnerab",
    "concurren", "deadlock", "crash", "bug", "regression", "leak", "overhaul", "restructur", "design",
];
/// Whole words that call for a strong model.
const STRONG_WORDS: [&str; 6] = ["plan", "plans", "planning", "failing", "fails", "flaky"];
/// Word stems of simple work (prefix match on whole words).
const FAST_STEMS: [&str; 14] = ["rename", "comment", "typo", "docstring", "spelling", "readme", "format", "lint", "review", "explain", "summar", "wording", "changelog", "bump"];

/// A description this long is treated as a big task.
const LONG_WORDS: usize = 80;
/// Several list items (or "then"s) make a task multi-step.
const MULTI_STEP_ITEMS: usize = 3;
/// At most this many words, without a strong signal, is a short task.
const SHORT_WORDS: usize = 12;

fn words(text: &str) -> Vec<String> {
    text.split(|c: char| !c.is_alphanumeric()).filter(|w| !w.is_empty()).map(|w| w.to_lowercase()).collect()
}

fn list_items(text: &str) -> usize {
    text.lines()
        .map(str::trim_start)
        .filter(|l| {
            l.starts_with("- ") || l.starts_with("* ") || {
                let digits = l.chars().take_while(char::is_ascii_digit).count();
                digits > 0 && digits < 3 && matches!(l[digits..].chars().next(), Some('.' | ')'))
            }
        })
        .count()
}

/// Shown in a reason: a word of the person's own task, capped (plain text in the timeline).
fn quoted(word: &str) -> String {
    format!("“{}”", word.chars().take(24).collect::<String>())
}

/// The tier a task needs, and why. Deterministic: the same task always gets the same tier.
pub fn classify(s: &TaskSignals<'_>) -> Classified {
    let strong = |reason: String| Classified { tier: Tier::Strong, reason };
    let fast = |reason: String| Classified { tier: Tier::Fast, reason };
    if s.plans_shared_work {
        return strong("it may plan shared work for the team".into());
    }
    let all = words(&format!("{}\n{}", s.title, s.description));
    if let Some(w) = all.iter().find(|w| STRONG_WORDS.contains(&w.as_str()) || STRONG_STEMS.iter().any(|stem| w.starts_with(stem))) {
        return strong(format!("the task mentions {}", quoted(w)));
    }
    if words(s.description).len() > LONG_WORDS {
        return strong("it has a long description".into());
    }
    let thens = all.iter().filter(|w| w.as_str() == "then").count();
    if list_items(s.description) >= MULTI_STEP_ITEMS || thens >= 2 {
        return strong("it has several steps".into());
    }
    if let Some(w) = all.iter().find(|w| FAST_STEMS.iter().any(|stem| w.starts_with(stem))) {
        return fast(format!("it is a simple edit or review ({})", quoted(w)));
    }
    if all.len() <= SHORT_WORDS {
        return fast("it is a short task".into());
    }
    strong("it is a general task".into())
}

// ------------------------------------------------------------------ health

/// Failures Auto routes around: the model's limit, its servers, or the provider's key.
pub fn routes_around(code: &str) -> bool {
    matches!(code, "rate_limited" | "timeout" | "provider_unavailable" | "network_failure" | "authentication")
}

/// How long a failure keeps a model (or, for a rejected key, its provider) at the back.
pub fn cooldown(code: &str) -> Option<Duration> {
    Some(Duration::from_secs(match code {
        "rate_limited" | "timeout" => 120,
        "provider_unavailable" | "network_failure" => 60,
        "authentication" => 600,
        _ => return None,
    }))
}

/// A whole provider is cooling (its key was rejected).
const ANY_MODEL: &str = "*";

#[derive(Debug, Clone, Copy)]
struct Cooling {
    until: Instant,
    code: &'static str,
}

/// The failure codes Auto keeps (as `&'static str`, so nothing from a file is kept verbatim).
const HEALTH_CODES: [&str; 5] = ["rate_limited", "timeout", "provider_unavailable", "network_failure", "authentication"];
/// The longest cooldown: a saved entry is never trusted for longer than this.
const MAX_COOLDOWN: Duration = Duration::from_secs(600);
/// Most entries kept in the file (there are a dozen candidates; this only bounds a bad file).
const MAX_SAVED: usize = 64;

/// One cooling model in `auto-health.json` (wall-clock expiry, so it survives a restart).
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SavedCooling {
    provider: String,
    model: String,
    code: String,
    until_ms: u64,
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// Health per provider/model. With a file, cooldowns are kept across restarts (limits outlive
/// the app: a model rate-limited a minute ago is still limited after a restart).
#[derive(Default)]
pub struct Health {
    entries: Mutex<HashMap<(String, String), Cooling>>,
    file: Option<PathBuf>,
}

impl Health {
    /// Health kept in `file`. Expired, unknown or malformed entries are dropped, and a saved
    /// expiry is capped at [`MAX_COOLDOWN`] from now (a hand-edited file cannot bench a model).
    pub fn open(file: PathBuf) -> Self {
        let saved: Vec<SavedCooling> = std::fs::read_to_string(&file).ok().and_then(|raw| serde_json::from_str(&raw).ok()).unwrap_or_default();
        let (now, wall) = (Instant::now(), now_ms());
        let entries = saved
            .into_iter()
            .take(MAX_SAVED)
            .filter_map(|s| {
                let code = HEALTH_CODES.into_iter().find(|c| *c == s.code)?;
                let ok = |v: &str| !v.is_empty() && v.len() <= 200;
                if !ok(&s.provider) || !ok(&s.model) || s.until_ms <= wall {
                    return None;
                }
                let left = Duration::from_millis(s.until_ms - wall).min(MAX_COOLDOWN);
                Some(((s.provider, s.model), Cooling { until: now + left, code }))
            })
            .collect();
        Self { entries: Mutex::new(entries), file: Some(file) }
    }

    /// Writes the cooling entries (best effort: health is advice, a failed write loses nothing
    /// but the hint).
    fn save(&self, entries: &HashMap<(String, String), Cooling>) {
        let Some(file) = &self.file else { return };
        let (now, wall) = (Instant::now(), now_ms());
        let saved: Vec<SavedCooling> = entries
            .iter()
            .filter(|(_, c)| c.until > now)
            .take(MAX_SAVED)
            .map(|((provider, model), c)| SavedCooling {
                provider: provider.clone(),
                model: model.clone(),
                code: c.code.to_string(),
                until_ms: wall + (c.until - now).as_millis() as u64,
            })
            .collect();
        if let Ok(raw) = serde_json::to_string(&saved) {
            let _ = std::fs::write(file, raw);
        }
    }

    /// Remembers a failure (only those Auto routes around).
    pub fn record_failure(&self, provider: &str, model: &str, code: &str, now: Instant) {
        let Some(wait) = cooldown(code) else { return };
        let code = HEALTH_CODES.into_iter().find(|c| *c == code).unwrap_or("unknown");
        let model = if code == "authentication" { ANY_MODEL } else { model };
        let mut entries = self.entries.lock();
        entries.insert((provider.to_string(), model.to_string()), Cooling { until: now + wait, code });
        self.save(&entries);
    }

    /// A turn the model served: it is healthy again.
    pub fn record_success(&self, provider: &str, model: &str) {
        let mut entries = self.entries.lock();
        let a = entries.remove(&(provider.to_string(), model.to_string()));
        let b = entries.remove(&(provider.to_string(), ANY_MODEL.to_string()));
        if a.is_some() || b.is_some() {
            self.save(&entries);
        }
    }

    /// Until when `provider`/`model` is cooling down, and why (`None` = healthy).
    pub fn cooling(&self, provider: &str, model: &str, now: Instant) -> Option<(Instant, &'static str)> {
        let entries = self.entries.lock();
        [model, ANY_MODEL]
            .iter()
            .filter_map(|m| entries.get(&(provider.to_string(), m.to_string())))
            .filter(|c| c.until > now)
            .max_by_key(|c| c.until)
            .map(|c| (c.until, c.code))
    }
}

// ------------------------------------------------------------------ chain

/// Every usable candidate in the order Auto tries them for `tier`: the tier's free models,
/// the other tier's free models, then Claude (the tier's model first). Healthy models keep
/// that order; cooling ones go last, the soonest to recover first.
pub fn chain(tier: Tier, usable: impl Fn(&Candidate) -> bool, health: &Health, now: Instant) -> Vec<Candidate> {
    let rank = |c: &Candidate| (c.paid, c.tier != tier);
    let mut ordered: Vec<(usize, Candidate)> = CANDIDATES.iter().copied().enumerate().filter(|(_, c)| !excluded(c.model) && usable(c)).collect();
    ordered.sort_by_key(|(i, c)| (rank(c), *i));
    let (healthy, mut cooling): (Vec<_>, Vec<_>) = ordered.into_iter().map(|(_, c)| (health.cooling(c.provider, c.model, now).map(|(u, _)| u), c)).partition(|(u, _)| u.is_none());
    cooling.sort_by_key(|(u, _)| *u);
    healthy.into_iter().chain(cooling).map(|(_, c)| c).collect()
}

/// The first model of the chain this turn has not tried (`tried`: provider, model).
pub fn next(tier: Tier, usable: impl Fn(&Candidate) -> bool, health: &Health, tried: &[(String, String)], now: Instant) -> Option<Candidate> {
    chain(tier, usable, health, now).into_iter().find(|c| !tried.iter().any(|(p, m)| p == c.provider && m == c.model))
}

// ------------------------------------------------------------------ router state

/// How long an Ollama probe is trusted.
const OLLAMA_FRESH: Duration = Duration::from_secs(60);
/// A probe never holds anything up for longer.
const OLLAMA_PROBE_TIMEOUT: Duration = Duration::from_secs(3);

#[derive(Default)]
struct OllamaProbe {
    checked_at: Option<Instant>,
    probing: bool,
    /// Installed models (ids), empty when Ollama is not running.
    models: Vec<String>,
}

/// Auto's shared state: model health, and what the local Ollama has installed.
#[derive(Default)]
pub struct AutoRouter {
    pub health: Health,
    ollama: Mutex<OllamaProbe>,
}

impl AutoRouter {
    /// A router whose model health is kept in `file` across restarts.
    pub fn with_health_file(file: PathBuf) -> Self {
        Self { health: Health::open(file), ollama: Mutex::default() }
    }

    /// Whether the local Ollama answered with `model` installed (as last probed).
    pub fn ollama_has(&self, model: &str) -> bool {
        self.ollama.lock().models.iter().any(|m| m == model)
    }

    /// Whether the last probe found Ollama running with any model.
    pub fn ollama_running(&self) -> bool {
        !self.ollama.lock().models.is_empty()
    }

    pub fn set_ollama_models(&self, models: Vec<String>) {
        let mut probe = self.ollama.lock();
        probe.models = models;
        probe.checked_at = Some(Instant::now());
        probe.probing = false;
    }

    /// Claims the next probe when the last one is stale and none is running.
    fn claim_probe(&self) -> bool {
        let mut probe = self.ollama.lock();
        let stale = probe.checked_at.is_none_or(|t| t.elapsed() >= OLLAMA_FRESH);
        if stale && !probe.probing {
            probe.probing = true;
            return true;
        }
        false
    }

    /// Asks the local Ollama which models it has, in the background, when the last answer is
    /// stale. A run that starts meanwhile uses the last answer (Ollama is never waited for).
    pub fn refresh_ollama(self: &std::sync::Arc<Self>) {
        if !self.claim_probe() {
            return;
        }
        let this = self.clone();
        crate::services::tasks::spawn(async move {
            use crate::domains::agent::provider::openai_compat::{OpenAiCompatProvider, OLLAMA};
            let provider = OpenAiCompatProvider::new(&OLLAMA, std::sync::Arc::new(|| None));
            let models = match tokio::time::timeout(OLLAMA_PROBE_TIMEOUT, provider.list_models()).await {
                Ok(Ok(list)) => list.into_iter().map(|m| m.id).collect(),
                _ => Vec::new(),
            };
            this.set_ollama_models(models);
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tier(title: &str, description: &str) -> (Tier, String) {
        let c = classify(&TaskSignals { title, description, plans_shared_work: false });
        (c.tier, c.reason)
    }

    #[test]
    fn strong_tasks_get_the_strong_tier() {
        assert_eq!(tier("Refactor the auth module", ""), (Tier::Strong, "the task mentions “refactor”".into()));
        assert_eq!(tier("Debugging the login flow", "").1, "the task mentions “debugging”");
        assert_eq!(tier("Why does the build crash on Windows?", "").0, Tier::Strong);
        assert_eq!(tier("Propose an architecture for sync", "").0, Tier::Strong);
        assert_eq!(tier("Fix the failing test", "").1, "the task mentions “failing”");
        // Strong words win over simple ones.
        assert_eq!(tier("Rename and refactor the parser", "").0, Tier::Strong);
        // Planning shared work is always strong.
        let plan = classify(&TaskSignals { title: "Rename a variable", description: "", plans_shared_work: true });
        assert_eq!((plan.tier, plan.reason.as_str()), (Tier::Strong, "it may plan shared work for the team"));
        // Long and multi-step descriptions.
        let long = "word ".repeat(LONG_WORDS + 1);
        assert_eq!(tier("Update the page", &long), (Tier::Strong, "it has a long description".into()));
        assert_eq!(tier("Update the page", "1. add a header\n2. add a footer\n3) add a sidebar").1, "it has several steps");
        assert_eq!(tier("Update the page", "- a\n* b\n- c").1, "it has several steps");
        assert_eq!(tier("Update the page", "add a header then a footer then a sidebar").1, "it has several steps");
    }

    #[test]
    fn simple_tasks_get_the_fast_tier() {
        assert_eq!(tier("Rename getUser to fetchUser", ""), (Tier::Fast, "it is a simple edit or review (“rename”)".into()));
        assert_eq!(tier("Add comments to utils.ts", "").0, Tier::Fast);
        assert_eq!(tier("Fix a typo in the README", "").0, Tier::Fast);
        assert_eq!(tier("Review the changes in api.ts and tell me what you think about naming and structure overall please", "").0, Tier::Fast);
        assert_eq!(tier("Create hello.ts", ""), (Tier::Fast, "it is a short task".into()));
        // Whole words only: "planet" is not "plan".
        assert_eq!(tier("Add a planet prefix", "").0, Tier::Fast);
        // No signal and not short: strong, to be safe.
        let general = tier("Add a settings page with a form for the user's display name and email and save it to the store", "");
        assert_eq!(general, (Tier::Strong, "it is a general task".into()));
    }

    #[test]
    fn the_same_task_always_gets_the_same_tier() {
        for _ in 0..3 {
            assert_eq!(tier("Refactor x", "y"), tier("Refactor x", "y"));
        }
        // Reasons quote at most 24 characters of the person's word.
        let (_, reason) = tier(&format!("refactor{}", "x".repeat(100)), "");
        assert_eq!(reason.chars().count(), "the task mentions “”".chars().count() + 24);
    }

    #[test]
    fn chains_prefer_free_models_of_the_tier_and_never_kimi_or_glm() {
        let health = Health::default();
        let now = Instant::now();
        let all = |_: &Candidate| true;
        let strong: Vec<&str> = chain(Tier::Strong, all, &health, now).iter().map(|c| c.model).collect();
        // Nemotron leads each tier (owner decision, 2026-12-03); GPT-OSS on Groq follows.
        assert_eq!(strong[0], "nvidia/nemotron-3-ultra-550b-a55b");
        assert_eq!(strong[1], "nvidia/nemotron-3.5-super-vl-120b-a12b");
        assert_eq!(strong[2], "openai/gpt-oss-120b");
        assert_eq!(&strong[strong.len() - 2..], ["claude-opus-5-5", "claude-haiku-5-5"]);
        let fast: Vec<&str> = chain(Tier::Fast, all, &health, now).iter().map(|c| c.model).collect();
        assert_eq!(fast[0], "nvidia/nemotron-3.5-lightning-30b-a3b");
        assert_eq!(fast[1], "openai/gpt-oss-20b");
        // With only a Groq key, Auto still works and starts with GPT-OSS.
        let groq_only = |c: &Candidate| c.provider == "groq";
        assert_eq!(chain(Tier::Strong, groq_only, &health, now)[0].model, "openai/gpt-oss-120b");
        assert_eq!(&fast[fast.len() - 2..], ["claude-haiku-5-5", "claude-opus-5-5"]);
        // Every candidate exactly once.
        let mut sorted = strong.clone();
        sorted.sort();
        sorted.dedup();
        assert_eq!(sorted.len(), CANDIDATES.len());
        assert!(CANDIDATES.iter().all(|c| !excluded(c.model)));
        assert!(excluded("moonshotai/kimi-k2-instruct") && excluded("zai/GLM-4.6") && !excluded("openai/gpt-oss-120b"));

        // Only usable providers: Claude only with a key.
        let nvidia_only = |c: &Candidate| c.provider == "nvidia";
        let ids: Vec<&str> = chain(Tier::Fast, nvidia_only, &health, now).iter().map(|c| c.model).collect();
        assert_eq!(ids[0], "nvidia/nemotron-3.5-lightning-30b-a3b");
        assert!(ids.iter().all(|m| m.starts_with("nvidia/") || m.starts_with("mistralai/")));
        let claude_only = |c: &Candidate| c.provider == "anthropic";
        assert_eq!(chain(Tier::Strong, claude_only, &health, now)[0].model, "claude-opus-5-5");
        assert!(chain(Tier::Strong, |_: &Candidate| false, &health, now).is_empty());
    }

    #[test]
    fn health_routes_around_failing_models_until_they_cool_down() {
        let health = Health::default();
        let now = Instant::now();
        let free = |c: &Candidate| !c.paid;
        health.record_failure("nvidia", "nvidia/nemotron-3-ultra-550b-a55b", "rate_limited", now);
        let order: Vec<&str> = chain(Tier::Strong, free, &health, now).iter().map(|c| c.model).collect();
        assert_eq!(order[0], "nvidia/nemotron-3.5-super-vl-120b-a12b");
        assert_eq!(*order.last().unwrap(), "nvidia/nemotron-3-ultra-550b-a55b", "cooling models go last, never vanish");
        assert_eq!(health.cooling("nvidia", "nvidia/nemotron-3-ultra-550b-a55b", now).map(|(_, c)| c), Some("rate_limited"));
        // Cooled down: back in its place.
        assert_eq!(chain(Tier::Strong, free, &health, now + Duration::from_secs(121))[0].model, "nvidia/nemotron-3-ultra-550b-a55b");
        // A success clears it at once.
        health.record_success("nvidia", "nvidia/nemotron-3-ultra-550b-a55b");
        assert!(health.cooling("nvidia", "nvidia/nemotron-3-ultra-550b-a55b", now).is_none());
        // A rejected key cools the whole provider; request errors are not remembered.
        health.record_failure("nvidia", "nvidia/nemotron-3-ultra-550b-a55b", "authentication", now);
        assert!(health.cooling("nvidia", "mistralai/mistral-large-4-1t-a52b", now).is_some());
        health.record_failure("groq", "openai/gpt-oss-20b", "invalid_request", now);
        assert!(health.cooling("groq", "openai/gpt-oss-20b", now).is_none());
        assert!(routes_around("timeout") && routes_around("provider_unavailable") && !routes_around("context_too_large") && !routes_around("safety_refusal"));
    }

    #[test]
    fn a_failing_turn_never_tries_a_model_twice() {
        let health = Health::default();
        let now = Instant::now();
        let free = |c: &Candidate| !c.paid && c.provider != "ollama";
        let mut tried: Vec<(String, String)> = Vec::new();
        let mut seen = Vec::new();
        while let Some(c) = next(Tier::Strong, free, &health, &tried, now) {
            health.record_failure(c.provider, c.model, "provider_unavailable", now);
            tried.push((c.provider.into(), c.model.into()));
            seen.push(c.model);
        }
        let mut unique = seen.clone();
        unique.sort();
        unique.dedup();
        assert_eq!(unique.len(), seen.len());
        assert_eq!(seen.len(), CANDIDATES.iter().filter(|c| free(c)).count());
        // NVIDIA's Nemotron first, then Groq, then OpenRouter.
        assert_eq!(&seen[..4], ["nvidia/nemotron-3-ultra-550b-a55b", "nvidia/nemotron-3.5-super-vl-120b-a12b", "openai/gpt-oss-120b", "openai/gpt-oss-120b:free"]);
    }

    #[test]
    fn ollama_counts_only_with_the_model_installed() {
        let router = AutoRouter::default();
        assert!(!router.ollama_has("qwen2.5-coder:7b") && !router.ollama_running());
        router.set_ollama_models(vec!["llama3.2:3b".into()]);
        assert!(router.ollama_running() && !router.ollama_has("qwen2.5-coder:7b"));
        router.set_ollama_models(vec!["qwen2.5-coder:7b".into()]);
        assert!(router.ollama_has("qwen2.5-coder:7b"));
        // Fresh: no second probe is claimed.
        assert!(!router.claim_probe());
    }

    #[test]
    fn health_survives_a_restart_and_a_bad_file_cannot_bench_a_model() {
        let dir = std::env::temp_dir().join(format!("conflux-auto-health-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("auto-health.json");

        // A rate limit is still remembered after the app restarts.
        let before = Health::open(file.clone());
        before.record_failure("groq", "openai/gpt-oss-120b", "rate_limited", Instant::now());
        drop(before);
        let after = Health::open(file.clone());
        let (until, code) = after.cooling("groq", "openai/gpt-oss-120b", Instant::now()).expect("still cooling");
        assert_eq!(code, "rate_limited");
        assert!(until <= Instant::now() + Duration::from_secs(120));
        // A served turn clears it, on disk too.
        after.record_success("groq", "openai/gpt-oss-120b");
        assert!(Health::open(file.clone()).cooling("groq", "openai/gpt-oss-120b", Instant::now()).is_none());

        // Hand-edited or stale entries: far-future expiry is capped, unknown codes and expired
        // or malformed entries are dropped, and a corrupt file means "all healthy".
        let far = now_ms() + 365 * 24 * 3600 * 1000;
        let past = now_ms().saturating_sub(1000);
        std::fs::write(
            &file,
            format!(
                r#"[{{"provider":"nvidia","model":"m1","code":"timeout","untilMs":{far}}},
                    {{"provider":"nvidia","model":"m2","code":"made_up","untilMs":{far}}},
                    {{"provider":"nvidia","model":"m3","code":"timeout","untilMs":{past}}},
                    {{"provider":"","model":"m4","code":"timeout","untilMs":{far}}}]"#
            ),
        )
        .unwrap();
        let loaded = Health::open(file.clone());
        let now = Instant::now();
        let (until, _) = loaded.cooling("nvidia", "m1", now).expect("capped, not dropped");
        assert!(until <= now + MAX_COOLDOWN);
        for m in ["m2", "m3", "m4"] {
            assert!(loaded.cooling("nvidia", m, now).is_none(), "{m} should be dropped");
        }
        std::fs::write(&file, "not json").unwrap();
        assert!(Health::open(file).cooling("nvidia", "m1", Instant::now()).is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
