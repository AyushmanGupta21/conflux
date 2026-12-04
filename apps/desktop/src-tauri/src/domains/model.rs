//! `model:*` channels and the model gateway settings (port of `ipc/handlers/modelHandlers.ts`,
//! `agent/modelSettingsService.ts` and `agent/modelGateway.ts`).
//!
//! - Non-secret settings (provider, model, effort, refusal fallback, turn cap) persist as JSON
//!   in `<data>/model-settings.json`.
//! - The Anthropic API key lives only in the DPAPI secret store (`core.secrets`, key
//!   [`ANTHROPIC_KEY_SECRET`]). It is never returned to the renderer — `model:getSettings`
//!   reports only whether a key is set, its source and a four-character hint — never logged,
//!   and never passed to agent-run commands (`process::agent_env` strips model credentials).
//! - `ANTHROPIC_API_KEY` in the app's own environment is honoured as a fallback source for
//!   developers and reported as such.
//! - The free open-model presets for testing (`groq`, `openrouter`, `ollama`; see
//!   `provider::openai_compat`) work the same way: one secret per provider
//!   (`model.groq.apiKey`, `model.openrouter.apiKey`; Ollama needs none), developer fallbacks
//!   `GROQ_API_KEY` / `OPENROUTER_API_KEY`, never returned to the renderer. Their model lists
//!   come live from the provider (`model:listModels`), so any valid id of that provider is a
//!   coherent setting (OpenRouter: only `:free` models).
//!
//! Key changes are audited (metadata only).
//!
//! `auto` (provider and model) is the default: each run gets a concrete provider and model
//! from the router in [`auto`] (what is configured, the task, model health), and the run
//! record stores what was actually used.

pub mod auto;

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::json;
use tauri::{AppHandle, Manager};

use super::agent::provider::anthropic::{AnthropicProvider, KeyResolver, ANTHROPIC_DEFAULT_MODEL};
use super::agent::provider::openai_compat::{self, OpenAiCompatProvider};
use super::agent::provider::{ModelProvider, ProviderRegistry};
use super::checks::{int_in, one_of, required};
use super::enterprise::model::PolicySettings;
use crate::error::{IpcError, IpcResult};
use crate::ipc::{Ctx, NoArgs, Registry};
use crate::state::Core;

pub const ANTHROPIC_KEY_SECRET: &str = "model.anthropic.apiKey";
/// `auto` is not a provider of its own: it picks one of the others for each run.
pub const PROVIDER_IDS: [&str; 7] = ["auto", "mock", "anthropic", "groq", "openrouter", "nvidia", "ollama"];
/// Providers whose API key the user enters (Ollama runs locally without one).
pub const KEY_PROVIDER_IDS: [&str; 4] = ["anthropic", "groq", "openrouter", "nvidia"];
pub const EFFORTS: [&str; 5] = ["low", "medium", "high", "xhigh", "max"];

/// Mirrors `modelSettingsSchema`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ModelSettings {
    pub provider: String,
    pub model: String,
    pub effort: String,
    pub refusal_fallback: bool,
    pub max_turns: i64,
}

impl Default for ModelSettings {
    fn default() -> Self {
        // Auto: with no key set it runs on the offline mock (and says so), so a fresh install
        // still spends nothing.
        Self { provider: auto::AUTO.into(), model: auto::AUTO.into(), effort: "high".into(), refusal_fallback: true, max_turns: 25 }
    }
}

impl ModelSettings {
    fn validate(&self) -> Result<(), String> {
        if !PROVIDER_IDS.contains(&self.provider.as_str()) {
            return Err(format!("provider must be one of: {}.", PROVIDER_IDS.join(", ")));
        }
        if self.model.is_empty() {
            return Err("model must not be empty.".into());
        }
        if !EFFORTS.contains(&self.effort.as_str()) {
            return Err(format!("effort must be one of: {}.", EFFORTS.join(", ")));
        }
        if !(1..=100).contains(&self.max_turns) {
            return Err("maxTurns must be between 1 and 100.".into());
        }
        Ok(())
    }
}

/// Mirrors `modelCatalogEntrySchema`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CatalogEntry {
    pub id: &'static str,
    pub provider: &'static str,
    pub display_name: &'static str,
    pub description: &'static str,
    pub recommended: bool,
}

pub const MODEL_CATALOG: [CatalogEntry; 19] = [
    CatalogEntry {
        id: auto::AUTO,
        provider: auto::AUTO,
        display_name: "Auto",
        description: "Picks a model for each task",
        recommended: true,
    },
    CatalogEntry {
        id: "claude-opus-5-5",
        provider: "anthropic",
        display_name: "Claude Opus 5.5",
        description: "Default. Strongest general model for agentic coding.",
        recommended: true,
    },
    CatalogEntry {
        id: "claude-sonnet-5-5",
        provider: "anthropic",
        display_name: "Claude Sonnet 5.5",
        description: "Faster and cheaper for everyday coding and agent work.",
        recommended: false,
    },
    CatalogEntry {
        id: "claude-haiku-5-5",
        provider: "anthropic",
        display_name: "Claude Haiku 5.5",
        description: "Fastest and cheapest, for simple tasks.",
        recommended: false,
    },
    CatalogEntry {
        id: "claude-fable-5-1",
        provider: "anthropic",
        display_name: "Claude Fable 5.1",
        description: "Most capable model for the hardest long-horizon work. Highest price.",
        recommended: false,
    },
    // Free open models for testing. The live list (`model:listModels`) is the source of truth;
    // these are the defaults shown before it loads, or when it cannot be fetched.
    CatalogEntry {
        id: "openai/gpt-oss-120b",
        provider: "groq",
        display_name: "GPT-OSS 120B",
        description: "Default. OpenAI's open-weight model; good at tool use.",
        recommended: true,
    },
    CatalogEntry {
        id: "openai/gpt-oss-20b",
        provider: "groq",
        display_name: "GPT-OSS 20B",
        description: "Smaller and faster. Continues a turn when the 120B model's free limit runs out.",
        recommended: false,
    },
    CatalogEntry {
        id: "qwen/qwen3.8-27b",
        provider: "groq",
        display_name: "Qwen3.8 27B",
        description: "Qwen's model with a 131K context and tool use. Last in the free fallback chain.",
        recommended: false,
    },
    CatalogEntry {
        id: "openai/gpt-oss-120b:free",
        provider: "openrouter",
        display_name: "GPT-OSS 120B (free)",
        description: "Default. OpenAI's open-weight model from OpenRouter's free pool.",
        recommended: true,
    },
    CatalogEntry {
        id: "qwen/qwen3-coder:free",
        provider: "openrouter",
        display_name: "Qwen3 Coder (free)",
        description: "Qwen's coding model from OpenRouter's free pool.",
        recommended: false,
    },
    CatalogEntry {
        id: "nvidia/nemotron-3-ultra-550b-a55b",
        provider: "nvidia",
        display_name: "Nemotron 3 Ultra",
        description: "Default. NVIDIA's largest open model; best quality, slower.",
        recommended: true,
    },
    CatalogEntry {
        id: "nvidia/nemotron-3.5-super-vl-120b-a12b",
        provider: "nvidia",
        display_name: "Nemotron 3.5 Super 120B",
        description: "Faster. Continues a turn when the Ultra model's limit runs out.",
        recommended: false,
    },
    CatalogEntry {
        id: "nvidia/nemotron-3.5-lightning-30b-a3b",
        provider: "nvidia",
        display_name: "Nemotron 3.5 Lightning 30B",
        description: "Small and fast; good for simple tasks.",
        recommended: false,
    },
    CatalogEntry {
        id: "nvidia/nemotron-3.5-bolt-e4b",
        provider: "nvidia",
        display_name: "Nemotron 3.5 Bolt",
        description: "Smallest and quickest. Weaker on long multi-step tasks.",
        recommended: false,
    },
    CatalogEntry {
        id: "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
        provider: "nvidia",
        display_name: "Nemotron 3 Nano Omni 30B (reasoning)",
        description: "Small reasoning model; thinks before it answers.",
        recommended: false,
    },
    CatalogEntry {
        id: "mistralai/mistral-large-4-1t-a52b",
        provider: "nvidia",
        display_name: "Mistral Large 4",
        description: "Mistral's open model, hosted by NVIDIA. Slower (about 10 s a turn).",
        recommended: false,
    },
    CatalogEntry {
        id: "qwen2.5-coder:7b",
        provider: "ollama",
        display_name: "Qwen2.5 Coder 7B",
        description: "Default. Needs about 5 GB of free memory. Install: ollama pull qwen2.5-coder:7b",
        recommended: true,
    },
    CatalogEntry {
        id: "llama3.2:3b",
        provider: "ollama",
        display_name: "Llama 3.2 3B",
        description: "Smaller, for computers with little memory. Weaker at tool use.",
        recommended: false,
    },
    CatalogEntry {
        id: "mock-v1",
        provider: "mock",
        display_name: "Deterministic mock",
        description: "Offline scripted provider for tests and demos. No real reasoning.",
        recommended: false,
    },
];

/// Mirrors `modelProviderStatusSchema` (never carries the key itself).
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProviderStatus {
    pub id: &'static str,
    pub display_name: &'static str,
    pub requires_api_key: bool,
    pub configured: bool,
    pub key_hint: Option<String>,
    pub key_source: &'static str,
}

#[derive(Debug, Clone, Default)]
pub struct SettingsPatch {
    pub provider: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub refusal_fallback: Option<bool>,
    pub max_turns: Option<i64>,
}

pub struct ModelSettingsService {
    file: Option<PathBuf>,
    settings: Mutex<ModelSettings>,
    /// `<dir>/agent-models.json`: each agent's own provider and model (agent id -> choice).
    agents_file: Option<PathBuf>,
    agent_models: Mutex<BTreeMap<String, AgentModel>>,
    /// Auto's model health (kept in `auto-health.json`) and Ollama probe (in memory).
    pub router: Arc<auto::AutoRouter>,
}

/// One agent's own provider and model (mirrors `agentModelSchema`). Runs of that agent use it
/// instead of the global setting; effort, refusal fallback and turn limit stay global.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AgentModel {
    pub provider: String,
    pub model: String,
}

/// Most agents with their own model (the file stays small).
const MAX_AGENT_MODELS: usize = 500;

/// Local agent ids: `agent_<uuid>`-like, printable, no path characters.
fn valid_agent_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 128 && id.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.' | ':'))
}

impl AgentModel {
    /// A provider this app knows and a model id that provider can serve (a catalog model, or
    /// any well-formed id of a free preset, which lists its models live). Never substituted.
    fn validate(&self) -> Result<(), String> {
        if !PROVIDER_IDS.contains(&self.provider.as_str()) {
            return Err(format!("provider must be one of: {}.", PROVIDER_IDS.join(", ")));
        }
        if self.model.trim().is_empty() || self.model.len() > 200 {
            return Err("model must be between 1 and 200 characters.".into());
        }
        let ok = match openai_compat::preset(&self.provider) {
            Some(p) => openai_compat::validate_model(p, &self.model).is_ok(),
            None => MODEL_CATALOG.iter().any(|m| m.id == self.model && m.provider == self.provider),
        };
        if ok {
            Ok(())
        } else {
            Err(format!("\"{}\" is not a model of {}.", self.model, self.provider))
        }
    }
}

impl ModelSettingsService {
    /// Settings bound to `<dir>/model-settings.json` (a corrupt file keeps the defaults).
    pub fn open(dir: Option<PathBuf>) -> Self {
        let file = dir.map(|d| d.join("model-settings.json"));
        let loaded = file
            .as_ref()
            .and_then(|f| std::fs::read_to_string(f).ok())
            .and_then(|raw| serde_json::from_str::<ModelSettings>(&raw).ok())
            .filter(|s| s.validate().is_ok());
        let agents_file = file.as_ref().and_then(|f| f.parent()).map(|d| d.join("agent-models.json"));
        // A corrupt file, or an entry that no longer validates, falls back to the global setting.
        let agent_models = agents_file
            .as_ref()
            .and_then(|f| std::fs::read_to_string(f).ok())
            .and_then(|raw| serde_json::from_str::<BTreeMap<String, AgentModel>>(&raw).ok())
            .unwrap_or_default()
            .into_iter()
            .filter(|(id, m)| valid_agent_id(id) && m.validate().is_ok())
            .take(MAX_AGENT_MODELS)
            .collect();
        // Auto's model health sits next to the settings, so cooldowns outlive a restart.
        let router = match file.as_ref().and_then(|f| f.parent()) {
            Some(d) => Arc::new(auto::AutoRouter::with_health_file(d.join("auto-health.json"))),
            None => Arc::default(),
        };
        Self { file, settings: Mutex::new(loaded.unwrap_or_default()), agents_file, agent_models: Mutex::new(agent_models), router }
    }

    /// Every agent's own model.
    pub fn agent_models(&self) -> BTreeMap<String, AgentModel> {
        self.agent_models.lock().clone()
    }

    /// `agent_id`'s own model, if it has one.
    pub fn agent_model(&self, agent_id: &str) -> Option<AgentModel> {
        self.agent_models.lock().get(agent_id).cloned()
    }

    /// Gives `agent_id` its own model (`Some`), or back to the global setting (`None`).
    pub fn set_agent_model(&self, agent_id: &str, choice: Option<AgentModel>) -> Result<Option<AgentModel>, String> {
        if !valid_agent_id(agent_id) {
            return Err("agentId is not a valid agent id.".into());
        }
        if let Some(c) = &choice {
            c.validate()?;
        }
        let mut guard = self.agent_models.lock();
        let mut next = guard.clone();
        match &choice {
            Some(c) => {
                if !next.contains_key(agent_id) && next.len() >= MAX_AGENT_MODELS {
                    return Err("Too many agents have their own model.".into());
                }
                next.insert(agent_id.to_string(), c.clone());
            }
            None => {
                next.remove(agent_id);
            }
        }
        if let Some(file) = &self.agents_file {
            if let Some(parent) = file.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            let raw = serde_json::to_string_pretty(&next).map_err(|e| e.to_string())?;
            std::fs::write(file, raw).map_err(|e| format!("Could not save the agent's model: {e}"))?;
        }
        *guard = next;
        Ok(choice)
    }

    /// The settings a run of `agent_id` uses: the global ones, with the agent's own provider
    /// and model when it has one.
    pub fn for_agent(&self, agent_id: &str) -> ModelSettings {
        let mut settings = self.get();
        if let Some(own) = self.agent_model(agent_id) {
            settings.provider = own.provider;
            settings.model = own.model;
        }
        settings
    }

    pub fn get(&self) -> ModelSettings {
        self.settings.lock().clone()
    }

    pub fn update(&self, patch: SettingsPatch) -> Result<ModelSettings, String> {
        let mut guard = self.settings.lock();
        let mut next = guard.clone();
        let provider_changed = patch.provider.as_ref().is_some_and(|p| *p != guard.provider);
        let model_given = patch.model.is_some();
        if let Some(v) = patch.provider {
            next.provider = v;
        }
        if let Some(v) = patch.model {
            next.model = v;
        }
        if let Some(v) = patch.effort {
            next.effort = v;
        }
        if let Some(v) = patch.refusal_fallback {
            next.refusal_fallback = v;
        }
        if let Some(v) = patch.max_turns {
            next.max_turns = v;
        }
        next.validate()?;
        // Keep provider and model coherent: switching provider resets to its default model.
        // Free presets list their models live, so any valid id of that provider is coherent.
        let live_id = (model_given || !provider_changed) && openai_compat::preset(&next.provider).is_some_and(|p| openai_compat::validate_model(p, &next.model).is_ok());
        let coherent = live_id || MODEL_CATALOG.iter().any(|m| m.id == next.model && m.provider == next.provider);
        if !coherent {
            let fallback = MODEL_CATALOG
                .iter()
                .find(|m| m.provider == next.provider && m.recommended)
                .or_else(|| MODEL_CATALOG.iter().find(|m| m.provider == next.provider))
                .ok_or_else(|| format!("No models available for provider \"{}\".", next.provider))?;
            next.model = fallback.id.into();
        }
        if let Some(file) = &self.file {
            if let Some(parent) = file.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            let raw = serde_json::to_string_pretty(&next).map_err(|e| e.to_string())?;
            std::fs::write(file, raw).map_err(|e| format!("Could not save model settings: {e}"))?;
        }
        *guard = next.clone();
        Ok(next)
    }
}

/// A provider's key slots: (secret-store key, developer environment variable).
fn key_slots(provider: &str) -> Option<(&'static str, &'static str)> {
    if provider == "anthropic" {
        return Some((ANTHROPIC_KEY_SECRET, "ANTHROPIC_API_KEY"));
    }
    let p = openai_compat::preset(provider)?;
    Some((p.key_secret?, p.key_env?))
}

/// A provider's key and where it came from: the secret store first, then the environment
/// (`GROQ_API_KEY`, or the same name with a `CONFLUX_` prefix). Agent shells get neither.
pub fn provider_key(core: &Core, provider: &str) -> Option<(String, &'static str)> {
    let (secret, env) = key_slots(provider)?;
    if let Some(stored) = core.secrets.get(secret).filter(|k| !k.trim().is_empty()) {
        return Some((stored, "secret-store"));
    }
    [env.to_string(), format!("CONFLUX_{env}")]
        .iter()
        .find_map(|name| std::env::var(name).ok().map(|k| k.trim().to_string()).filter(|k| !k.is_empty()))
        .map(|k| (k, "environment"))
}

/// The Anthropic key and where it came from: the secret store first, then the environment.
pub fn anthropic_key(core: &Core) -> Option<(String, &'static str)> {
    provider_key(core, "anthropic")
}

/// Resolver handed to the provider: reads the key at call time, never caches it.
pub fn key_resolver(core: Arc<Core>) -> KeyResolver {
    key_resolver_for(core, "anthropic")
}

/// [`key_resolver`] for any provider (each reads only its own secret).
pub fn key_resolver_for(core: Arc<Core>, provider: &'static str) -> KeyResolver {
    Arc::new(move || provider_key(&core, provider).map(|(k, _)| k))
}

/// The OpenAI-compatible presets on their production endpoints.
pub fn compat_providers(core: &Arc<Core>) -> Vec<Arc<dyn ModelProvider>> {
    openai_compat::PRESETS
        .into_iter()
        .map(|p| Arc::new(OpenAiCompatProvider::new(p, key_resolver_for(core.clone(), p.id))) as Arc<dyn ModelProvider>)
        .collect()
}

/// The model a provider uses when none is chosen for it.
pub fn default_model_for(provider: &str) -> &'static str {
    match provider {
        "mock" => "mock-v1",
        p => openai_compat::preset(p).map(|p| p.default_model).unwrap_or(ANTHROPIC_DEFAULT_MODEL),
    }
}

fn hint(key: &str) -> String {
    let chars: Vec<char> = key.chars().collect();
    chars[chars.len().saturating_sub(4)..].iter().collect()
}

fn keyed_status(core: &Core, id: &'static str, display_name: &'static str) -> ProviderStatus {
    let key = provider_key(core, id);
    ProviderStatus {
        id,
        display_name,
        requires_api_key: true,
        configured: key.is_some(),
        key_hint: key.as_ref().map(|(k, _)| hint(k)),
        key_source: key.as_ref().map(|(_, s)| *s).unwrap_or("none"),
    }
}

pub fn provider_statuses(core: &Core) -> Vec<ProviderStatus> {
    let mut out = vec![keyed_status(core, "anthropic", "Anthropic (Claude)")];
    for p in openai_compat::PRESETS {
        out.push(if p.key_secret.is_some() {
            keyed_status(core, p.id, p.display_name)
        } else {
            ProviderStatus { id: p.id, display_name: p.display_name, requires_api_key: false, configured: true, key_hint: None, key_source: "none" }
        });
    }
    out.push(ProviderStatus { id: "mock", display_name: "Offline mock", requires_api_key: false, configured: true, key_hint: None, key_source: "none" });
    out
}

pub fn provider_status(core: &Core, id: &str) -> ProviderStatus {
    provider_statuses(core).into_iter().find(|s| s.id == id).expect("known provider")
}

/// What a run uses (`ResolvedRunModel`).
#[derive(Clone)]
pub struct ResolvedRunModel {
    pub provider: Arc<dyn ModelProvider>,
    pub provider_id: String,
    pub model: String,
    pub effort: String,
    pub refusal_fallback: bool,
    pub max_turns: i64,
    /// Set when Auto chose this model: the tier it routes in, and what the timeline says.
    pub auto: Option<AutoChoice>,
}

/// Why Auto chose a run's model (for the timeline and later fallbacks).
#[derive(Debug, Clone, PartialEq)]
pub struct AutoChoice {
    pub tier: auto::Tier,
    /// "GPT-OSS 120B on Groq" (or "the offline mock").
    pub label: String,
    /// One sentence for the timeline: what Auto chose and why.
    pub reason: String,
    /// No model could be used, so the run is on the offline mock.
    pub offline: bool,
}

/// Whether `c` can serve a run right now: its provider is registered, has a key (Ollama:
/// answered with the model installed), and the organisation's policy allows it.
fn auto_usable(c: &auto::Candidate, registered: &dyn Fn(&str) -> bool, core: &Core, router: &auto::AutoRouter, org_policy: Option<&PolicySettings>) -> bool {
    if auto::excluded(c.model) || !registered(c.provider) {
        return false;
    }
    let configured = match c.provider {
        "ollama" => router.ollama_has(c.model),
        p => provider_key(core, p).is_some(),
    };
    configured && org_policy.is_none_or(|policy| super::enterprise::policy::is_model_allowed(&policy.approved_models, c.provider, c.model, false).allowed)
}

/// Whether any real provider is set up (a key, or a running Ollama), allowed or not.
fn any_provider_configured(core: &Core, router: &auto::AutoRouter) -> bool {
    router.ollama_running() || KEY_PROVIDER_IDS.iter().any(|p| provider_key(core, p).is_some())
}

/// The next model for an Auto run whose turn failed on everything in `tried` (provider,
/// model), along the cross-provider chain of `tier`; `None` when the chain is exhausted.
pub fn auto_next(
    tier: auto::Tier,
    tried: &[(String, String)],
    providers: &ProviderRegistry,
    core: &Core,
    router: &auto::AutoRouter,
    org_policy: Option<&PolicySettings>,
) -> Option<(auto::Candidate, Arc<dyn ModelProvider>)> {
    let registered = |p: &str| providers.resolve(p).is_some();
    let next = auto::next(tier, |c| auto_usable(c, &registered, core, router, org_policy), &router.health, tried, std::time::Instant::now())?;
    providers.resolve(next.provider).map(|p| (next, p))
}

/// What Auto would choose for each tier right now (the Model dialog's "Test connection").
pub fn auto_preview(core: &Core, router: &auto::AutoRouter) -> (bool, String) {
    let now = std::time::Instant::now();
    let usable = |c: &auto::Candidate| auto_usable(c, &|_| true, core, router, None);
    let strong = auto::chain(auto::Tier::Strong, usable, &router.health, now).first().copied();
    let fast = auto::chain(auto::Tier::Fast, usable, &router.health, now).first().copied();
    match (strong, fast) {
        (Some(s), Some(f)) if s == f => (true, format!("Auto uses {} for every task with the keys you have.", s.label)),
        (Some(s), Some(f)) => (true, format!("Auto uses {} for bigger tasks and {} for simple ones.", s.label, f.label)),
        _ => (false, auto::NO_KEY_NOTE.into()),
    }
}

/// Auto: a concrete provider and model for this task (see [`auto`]). With no usable model
/// it is the offline mock, said plainly; with models set up but none allowed, an error.
fn resolve_auto(
    settings: &ModelSettings,
    providers: &ProviderRegistry,
    core: &Core,
    org_policy: Option<&PolicySettings>,
    router: &auto::AutoRouter,
    signals: &auto::TaskSignals<'_>,
) -> Result<ResolvedRunModel, String> {
    let class = auto::classify(signals);
    let resolved = |provider: Arc<dyn ModelProvider>, provider_id: &str, model: &str, choice: AutoChoice| ResolvedRunModel {
        provider,
        provider_id: provider_id.into(),
        model: model.into(),
        effort: settings.effort.clone(),
        refusal_fallback: settings.refusal_fallback,
        max_turns: settings.max_turns,
        auto: Some(choice),
    };
    if let Some((c, provider)) = auto_next(class.tier, &[], providers, core, router, org_policy) {
        let reason = format!("Auto chose {} ({} model): {}.", c.label, class.tier.label(), class.reason);
        return Ok(resolved(provider, c.provider, c.model, AutoChoice { tier: class.tier, label: c.label.into(), reason, offline: false }));
    }
    let configured = any_provider_configured(core, router);
    if configured && org_policy.is_some() {
        return Err("Auto found no model your organization allows among the providers you set up. Pick an approved model in Agent settings → Model.".into());
    }
    let mock = providers.resolve("mock").ok_or("The offline mock is not available.")?;
    if let Some(policy) = org_policy {
        let check = super::enterprise::policy::is_model_allowed(&policy.approved_models, "mock", "mock-v1", false);
        if !check.allowed {
            return Err(check.reason);
        }
    }
    let reason = if configured { auto::NOTHING_USABLE_NOTE } else { auto::NO_KEY_NOTE };
    let choice = AutoChoice { tier: class.tier, label: "the offline mock".into(), reason: reason.into(), offline: true };
    Ok(resolved(mock, "mock", "mock-v1", choice))
}

/// `resolveRunModel`: never silently substitutes a provider — an unknown, unconfigured or
/// policy-blocked choice is an explicit error. `auto` resolves through the router with no
/// task signals (see [`resolve_run_model_for`]).
pub fn resolve_run_model(
    settings: &ModelSettings,
    providers: &ProviderRegistry,
    core: &Core,
    override_provider: Option<&str>,
    org_policy: Option<&PolicySettings>,
) -> Result<ResolvedRunModel, String> {
    resolve_run_model_for(settings, providers, core, override_provider, org_policy, &auto::AutoRouter::default(), &auto::TaskSignals::default())
}

/// [`resolve_run_model`] for a run: Auto uses the router's health and the task's signals.
pub fn resolve_run_model_for(
    settings: &ModelSettings,
    providers: &ProviderRegistry,
    core: &Core,
    override_provider: Option<&str>,
    org_policy: Option<&PolicySettings>,
    router: &auto::AutoRouter,
    signals: &auto::TaskSignals<'_>,
) -> Result<ResolvedRunModel, String> {
    let provider_id = override_provider.filter(|p| !p.is_empty()).unwrap_or(&settings.provider).to_string();
    if provider_id == auto::AUTO {
        return resolve_auto(settings, providers, core, org_policy, router, signals);
    }
    let provider = providers.resolve(&provider_id).ok_or_else(|| format!("Model provider \"{provider_id}\" is not available."))?;
    let model = if provider_id == settings.provider {
        settings.model.clone()
    } else {
        // The TS reused the settings model here, which sent `mock-v1` to Claude.
        default_model_for(&provider_id).to_string()
    };
    if provider_id == "anthropic" && anthropic_key(core).is_none() {
        return Err("Claude is selected but no Anthropic API key is configured. Add a key in Agent settings → Model, or switch to the offline mock.".into());
    }
    if let Some(p) = openai_compat::preset(&provider_id).filter(|p| p.key_secret.is_some()) {
        if provider_key(core, p.id).is_none() {
            return Err(format!("{} is selected but no {} API key is configured. Add a free key in Agent settings → Model, or switch to the offline mock.", p.label, p.label));
        }
    }
    // Approved-model policy (TASK-ENT-008); no organisation policy means no restriction.
    if let Some(policy) = org_policy {
        let check = super::enterprise::policy::is_model_allowed(&policy.approved_models, &provider_id, &model, false);
        if !check.allowed {
            return Err(check.reason);
        }
    }
    Ok(ResolvedRunModel {
        provider,
        provider_id,
        model,
        effort: settings.effort.clone(),
        refusal_fallback: settings.refusal_fallback,
        max_turns: settings.max_turns,
        auto: None,
    })
}

pub fn init(app: &AppHandle) {
    let core = app.state::<Arc<Core>>().inner().clone();
    let svc = Arc::new(ModelSettingsService::open(Some(core.paths.data_dir.clone())));
    // Auto counts a local Ollama only once it answered: ask it now, in the background.
    svc.router.refresh_ollama();
    app.manage(svc);
}

pub fn service(app: &AppHandle) -> Arc<ModelSettingsService> {
    app.state::<Arc<ModelSettingsService>>().inner().clone()
}

// ------------------------------------------------------------------ channels

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct GetSettingsResponse {
    settings: ModelSettings,
    providers: Vec<ProviderStatus>,
    catalog: Vec<CatalogEntry>,
    agent_models: BTreeMap<String, AgentModel>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetAgentModelRequest {
    agent_id: String,
    /// `None` (with `model` `None`): the agent uses the global setting again.
    provider: Option<String>,
    model: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SetAgentModelResponse {
    agent_id: String,
    choice: Option<AgentModel>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateSettingsRequest {
    provider: Option<String>,
    model: Option<String>,
    effort: Option<String>,
    refusal_fallback: Option<bool>,
    max_turns: Option<f64>,
}

impl UpdateSettingsRequest {
    fn patch(self) -> IpcResult<SettingsPatch> {
        if let Some(p) = &self.provider {
            one_of("provider", p, &PROVIDER_IDS)?;
        }
        if let Some(m) = &self.model {
            required("model", m)?;
        }
        if let Some(e) = &self.effort {
            one_of("effort", e, &EFFORTS)?;
        }
        let max_turns = self.max_turns.map(|t| int_in("maxTurns", t, Some(1.0), Some(100.0))).transpose()?;
        Ok(SettingsPatch { provider: self.provider, model: self.model, effort: self.effort, refusal_fallback: self.refusal_fallback, max_turns })
    }
}

#[derive(Serialize)]
struct SettingsResponse {
    settings: ModelSettings,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetApiKeyRequest {
    provider: String,
    api_key: String,
}

#[derive(Deserialize)]
struct ProviderRequest {
    provider: String,
}

#[derive(Serialize)]
struct ProviderResponse {
    provider: ProviderStatus,
}

#[derive(Deserialize)]
struct TestConnectionRequest {
    provider: String,
    model: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TestConnectionResponse {
    ok: bool,
    message: String,
    latency_ms: i64,
}

/// The secret slot of a provider the user enters a key for.
fn key_provider(provider: &str) -> IpcResult<&'static str> {
    one_of("provider", provider, &KEY_PROVIDER_IDS)?;
    key_slots(provider).map(|(secret, _)| secret).ok_or_else(|| IpcError::invalid("provider has no API key."))
}

/// Pasted keys for the free presets: printable ASCII without spaces (they travel in a header).
fn header_safe(key: &str) -> bool {
    key.chars().all(|c| c.is_ascii_graphic())
}

#[derive(Deserialize)]
struct ListModelsRequest {
    provider: String,
}

/// A model the picker offers (the catalog entry shape, with owned strings).
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ModelOption {
    pub id: String,
    pub provider: String,
    pub display_name: String,
    pub description: String,
    pub recommended: bool,
}

#[derive(Serialize)]
struct ListModelsResponse {
    models: Vec<ModelOption>,
    /// `live` (asked the provider) or `builtin` (the catalog defaults).
    source: &'static str,
    /// Why the live list could not be fetched.
    message: Option<String>,
}

fn builtin_options(provider: &str) -> Vec<ModelOption> {
    MODEL_CATALOG
        .iter()
        .filter(|m| m.provider == provider)
        .map(|m| ModelOption { id: m.id.into(), provider: m.provider.into(), display_name: m.display_name.into(), description: m.description.into(), recommended: m.recommended })
        .collect()
}

/// Live models → picker options: catalog names where known, the default first.
pub fn live_options(preset: &openai_compat::Preset, models: &[openai_compat::RemoteModel]) -> Vec<ModelOption> {
    let rank = |id: &str| MODEL_CATALOG.iter().filter(|c| c.provider == preset.id).position(|c| c.id == id).unwrap_or(usize::MAX);
    let mut out: Vec<ModelOption> = models
        .iter()
        .map(|m| {
            let known = MODEL_CATALOG.iter().find(|c| c.provider == preset.id && c.id == m.id);
            let context = m.context_window.filter(|c| *c > 0).map(|c| format!("{}K context.", c / 1024)).unwrap_or_default();
            ModelOption {
                id: m.id.clone(),
                provider: preset.id.into(),
                display_name: known.map(|c| c.display_name.to_string()).unwrap_or_else(|| m.id.clone()),
                description: known.map(|c| c.description.to_string()).unwrap_or(context),
                recommended: m.id == preset.default_model,
            }
        })
        .collect();
    out.sort_by_key(|o| (!o.recommended, rank(&o.id), o.id.clone()));
    out
}

fn record_key_audit(core: &Core, action: &str, provider: &str) {
    super::security::audit_app_event(core, "secret", action, "success", Some((provider, "model_provider_credential")), json!({ "provider": provider }));
}

pub fn register(r: &mut Registry) {
    r.add("model:getSettings", |ctx: Ctx, _: NoArgs| async move {
        let svc = service(&ctx.app);
        // Ollama is offered only while it runs on this computer (the last probe found a model);
        // a new probe runs in the background for the next look.
        svc.router.refresh_ollama();
        let ollama_running = svc.router.ollama_running();
        let providers = provider_statuses(&ctx.core)
            .into_iter()
            .map(|mut p| {
                if p.id == "ollama" {
                    p.configured = ollama_running;
                }
                p
            })
            .collect();
        Ok(GetSettingsResponse { settings: svc.get(), providers, catalog: MODEL_CATALOG.to_vec(), agent_models: svc.agent_models() })
    });

    // Each agent's own provider and model (falls back to the global setting when cleared).
    r.add("model:setAgentModel", |ctx: Ctx, req: SetAgentModelRequest| async move {
        if !valid_agent_id(&req.agent_id) {
            return Err(IpcError::invalid("agentId is not a valid agent id."));
        }
        let exists = crate::domains::agent::repo::get_agent(&ctx.core.db, &req.agent_id).map_err(|e| IpcError::internal(e.to_string()))?.is_some();
        if !exists {
            return Err(IpcError::not_found(format!("Agent not found: {}", req.agent_id)));
        }
        let choice = match (req.provider, req.model) {
            (None, None) => None,
            (Some(provider), Some(model)) => Some(AgentModel { provider, model }),
            _ => return Err(IpcError::invalid("provider and model are given together, or neither (to use the global setting).")),
        };
        let choice = service(&ctx.app).set_agent_model(&req.agent_id, choice).map_err(IpcError::invalid)?;
        super::security::audit_app_event(
            &ctx.core,
            "agent",
            "agent.model.set",
            "success",
            Some((&req.agent_id, "agent")),
            json!({ "provider": choice.as_ref().map(|c| c.provider.clone()), "model": choice.as_ref().map(|c| c.model.clone()) }),
        );
        Ok(SetAgentModelResponse { agent_id: req.agent_id, choice })
    });

    r.add("model:updateSettings", |ctx: Ctx, req: UpdateSettingsRequest| async move {
        let patch = req.patch()?;
        let settings = service(&ctx.app).update(patch).map_err(IpcError::invalid)?;
        Ok(SettingsResponse { settings })
    });

    r.add("model:setApiKey", |ctx: Ctx, req: SetApiKeyRequest| async move {
        let secret = key_provider(&req.provider)?;
        let len = req.api_key.encode_utf16().count();
        if !(8..=512).contains(&len) {
            return Err(IpcError::invalid("apiKey must be between 8 and 512 characters."));
        }
        if req.provider != "anthropic" && !header_safe(req.api_key.trim()) {
            return Err(IpcError::invalid("apiKey must not contain spaces or special characters."));
        }
        ctx.core.secrets.set(secret, req.api_key.trim()).map_err(|_| IpcError::internal("Could not store the API key securely."))?;
        record_key_audit(&ctx.core, "model.apiKey.set", &req.provider);
        Ok(ProviderResponse { provider: provider_status(&ctx.core, &req.provider) })
    });

    r.add("model:clearApiKey", |ctx: Ctx, req: ProviderRequest| async move {
        let secret = key_provider(&req.provider)?;
        ctx.core.secrets.delete(secret).map_err(|_| IpcError::internal("Could not remove the stored API key."))?;
        record_key_audit(&ctx.core, "model.apiKey.cleared", &req.provider);
        Ok(ProviderResponse { provider: provider_status(&ctx.core, &req.provider) })
    });

    r.add("model:listModels", |ctx: Ctx, req: ListModelsRequest| async move {
        one_of("provider", &req.provider, &PROVIDER_IDS)?;
        let Some(preset) = openai_compat::preset(&req.provider) else {
            return Ok(ListModelsResponse { models: builtin_options(&req.provider), source: "builtin", message: None });
        };
        let provider = OpenAiCompatProvider::new(preset, key_resolver_for(ctx.core.clone(), preset.id));
        Ok(match provider.list_models().await {
            Ok(models) if !models.is_empty() => ListModelsResponse { models: live_options(preset, &models), source: "live", message: None },
            Ok(_) => ListModelsResponse { models: builtin_options(preset.id), source: "builtin", message: Some(format!("{} returned no usable models.", preset.label)) },
            Err(message) => ListModelsResponse { models: builtin_options(preset.id), source: "builtin", message: Some(message) },
        })
    });

    r.add("model:testConnection", |ctx: Ctx, req: TestConnectionRequest| async move {
        one_of("provider", &req.provider, &PROVIDER_IDS)?;
        if let Some(m) = &req.model {
            required("model", m)?;
        }
        if req.provider == "mock" {
            return Ok(TestConnectionResponse { ok: true, message: "The offline mock provider is always available.".into(), latency_ms: 0 });
        }
        if req.provider == auto::AUTO {
            // No request is made: what Auto would choose with the keys that are set now.
            let svc = service(&ctx.app);
            svc.router.refresh_ollama();
            let (ok, message) = auto_preview(&ctx.core, &svc.router);
            return Ok(TestConnectionResponse { ok, message, latency_ms: 0 });
        }
        let settings = service(&ctx.app).get();
        if let Some(preset) = openai_compat::preset(&req.provider) {
            let model = req.model.unwrap_or_else(|| if settings.provider == preset.id { settings.model } else { preset.default_model.into() });
            let provider = OpenAiCompatProvider::new(preset, key_resolver_for(ctx.core.clone(), preset.id));
            let (ok, message, latency_ms) = provider.test_connection(&model).await;
            return Ok(TestConnectionResponse { ok, message, latency_ms });
        }
        let model = req.model.unwrap_or(settings.model);
        let provider = AnthropicProvider::new(key_resolver(ctx.core.clone()));
        let (ok, message, latency_ms) = provider.test_connection(&model).await;
        Ok(TestConnectionResponse { ok, message, latency_ms })
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domains::agent::provider::MockProvider;

    fn temp() -> PathBuf {
        crate::domains::checks::testing::temp_dir("conflux-model")
    }

    #[test]
    fn defaults_persist_and_stay_coherent() {
        let dir = temp();
        let svc = ModelSettingsService::open(Some(dir.clone()));
        assert_eq!(svc.get(), ModelSettings::default());
        let s = svc.update(SettingsPatch { provider: Some("anthropic".into()), ..Default::default() }).unwrap();
        assert_eq!(s.model, "claude-opus-5-5"); // switching provider picks its recommended model
        svc.update(SettingsPatch { model: Some("claude-haiku-5-5".into()), effort: Some("max".into()), max_turns: Some(40), ..Default::default() }).unwrap();
        let reloaded = ModelSettingsService::open(Some(dir));
        assert_eq!(reloaded.get().model, "claude-haiku-5-5");
        assert_eq!(reloaded.get().max_turns, 40);
        assert!(svc.update(SettingsPatch { max_turns: Some(0), ..Default::default() }).is_err());
        assert!(svc.update(SettingsPatch { effort: Some("extreme".into()), ..Default::default() }).is_err());
        // An unknown model id for the provider is replaced by the recommended one.
        assert_eq!(svc.update(SettingsPatch { model: Some("mock-v1".into()), ..Default::default() }).unwrap().model, "claude-opus-5-5");
        let json = serde_json::to_value(svc.get()).unwrap();
        assert!(json.get("refusalFallback").is_some() && json.get("maxTurns").is_some());
    }

    #[test]
    fn resolution_never_falls_back_silently_and_hides_the_key() {
        let core = crate::domains::authz::tests::core();
        let mut providers = ProviderRegistry::default();
        providers.register(Arc::new(MockProvider::default()));
        providers.register(Arc::new(AnthropicProvider::new(key_resolver(Arc::new(crate::domains::authz::tests::core())))));
        // The mock chosen explicitly (the default is Auto, covered below; with a developer's
        // key in the environment Auto would not be on the mock).
        let settings = ModelSettings { provider: "mock".into(), model: "mock-v1".into(), ..ModelSettings::default() };
        let m = resolve_run_model(&settings, &providers, &core, None, None).unwrap();
        assert_eq!((m.provider_id.as_str(), m.model.as_str()), ("mock", "mock-v1"));
        if std::env::var("ANTHROPIC_API_KEY").map(|k| k.trim().is_empty()).unwrap_or(true) {
            let err = resolve_run_model(&settings, &providers, &core, Some("anthropic"), None).err().unwrap();
            assert!(err.contains("no Anthropic API key is configured"));
        }
        assert!(resolve_run_model(&settings, &providers, &core, Some("openai"), None).err().unwrap().contains("is not available"));

        let key = "sk-ant-api03-secret-key-value-0123456789abcdef";
        core.secrets.set(ANTHROPIC_KEY_SECRET, key).unwrap();
        let m = resolve_run_model(&settings, &providers, &core, Some("anthropic"), None).unwrap();
        assert_eq!(m.model, ANTHROPIC_DEFAULT_MODEL);
        let statuses = provider_statuses(&core);
        assert_eq!(statuses[0].key_hint.as_deref(), Some("cdef"));
        assert_eq!(statuses[0].key_source, "secret-store");
        assert!(!serde_json::to_string(&statuses).unwrap().contains(key));

        let mut policy = PolicySettings::default();
        policy.approved_models.allowed_providers = vec!["anthropic".into()];
        assert!(resolve_run_model(&settings, &providers, &core, None, Some(&policy)).err().unwrap().contains("approved provider list"));
    }

    #[test]
    fn free_presets_keep_live_model_ids_and_their_own_keys() {
        let svc = ModelSettingsService::open(Some(temp()));
        // Switching to a free preset picks its default; any valid live id then stays.
        assert_eq!(svc.update(SettingsPatch { provider: Some("groq".into()), ..Default::default() }).unwrap().model, "openai/gpt-oss-120b");
        assert_eq!(svc.update(SettingsPatch { model: Some("qwen/qwen3.8-27b".into()), ..Default::default() }).unwrap().model, "qwen/qwen3.8-27b");
        assert_eq!(svc.update(SettingsPatch { effort: Some("low".into()), ..Default::default() }).unwrap().model, "qwen/qwen3.8-27b");
        // An invalid id, or a paid OpenRouter model, falls back to the preset's default.
        assert_eq!(svc.update(SettingsPatch { model: Some("../etc".into()), ..Default::default() }).unwrap().model, "openai/gpt-oss-120b");
        let s = svc.update(SettingsPatch { provider: Some("openrouter".into()), model: Some("openai/gpt-oss-120b".into()), ..Default::default() }).unwrap();
        assert_eq!(s.model, "openai/gpt-oss-120b:free");
        // Switching provider never carries the previous provider's model over.
        assert_eq!(svc.update(SettingsPatch { provider: Some("ollama".into()), ..Default::default() }).unwrap().model, "qwen2.5-coder:7b");
        assert_eq!(svc.update(SettingsPatch { provider: Some("anthropic".into()), ..Default::default() }).unwrap().model, "claude-opus-5-5");
        assert!(svc.update(SettingsPatch { provider: Some("openai".into()), ..Default::default() }).is_err());
        // NVIDIA: its own default, and any valid live id (no suffix rule).
        assert_eq!(svc.update(SettingsPatch { provider: Some("nvidia".into()), ..Default::default() }).unwrap().model, "nvidia/nemotron-3-ultra-550b-a55b");
        assert_eq!(svc.update(SettingsPatch { model: Some("mistralai/mistral-large-4-1t-a52b".into()), ..Default::default() }).unwrap().model, "mistralai/mistral-large-4-1t-a52b");

        let core = crate::domains::authz::tests::core();
        let mut providers = ProviderRegistry::default();
        for p in compat_providers(&Arc::new(crate::domains::authz::tests::core())) {
            providers.register(p);
        }
        let groq = ModelSettings { provider: "groq".into(), model: "openai/gpt-oss-20b".into(), ..ModelSettings::default() };
        if ["GROQ_API_KEY", "CONFLUX_GROQ_API_KEY"].iter().all(|v| std::env::var(v).map(|k| k.trim().is_empty()).unwrap_or(true)) {
            assert!(resolve_run_model(&groq, &providers, &core, None, None).err().unwrap().contains("no Groq API key is configured"));
        }
        // Ollama needs no key; an override uses the provider's default model.
        let m = resolve_run_model(&groq, &providers, &core, Some("ollama"), None).unwrap();
        assert_eq!((m.provider_id.as_str(), m.model.as_str()), ("ollama", "qwen2.5-coder:7b"));
        let key = "gsk_conflux0test0key0abcdefghijklmnopqrstuvwxyz0123456789";
        core.secrets.set("model.groq.apiKey", key).unwrap();
        let m = resolve_run_model(&groq, &providers, &core, None, None).unwrap();
        assert_eq!((m.provider_id.as_str(), m.model.as_str(), m.provider.id()), ("groq", "openai/gpt-oss-20b", "groq"));
        // Each provider reads only its own secret, and statuses never carry the key.
        assert_eq!(provider_key(&core, "groq").map(|(_, s)| s), Some("secret-store"));
        if std::env::var("ANTHROPIC_API_KEY").map(|k| k.trim().is_empty()).unwrap_or(true) {
            assert!(anthropic_key(&core).is_none());
        }
        assert!(provider_key(&core, "ollama").is_none() && provider_key(&core, "mock").is_none());
        let statuses = provider_statuses(&core);
        let ids: Vec<&str> = statuses.iter().map(|s| s.id).collect();
        assert_eq!(ids, vec!["anthropic", "groq", "openrouter", "nvidia", "ollama", "mock"]);
        let groq_status = statuses.iter().find(|s| s.id == "groq").unwrap();
        assert_eq!((groq_status.configured, groq_status.key_hint.as_deref(), groq_status.requires_api_key), (true, Some("6789"), true));
        let ollama = statuses.iter().find(|s| s.id == "ollama").unwrap();
        assert_eq!((ollama.requires_api_key, ollama.configured), (false, true));
        assert!(!serde_json::to_string(&statuses).unwrap().contains(key));
        // NVIDIA has its own slot: its key never answers for Groq, and never leaves in a status.
        let nv_key = "nvapi-conflux0test0key0abcdefghijklmnopqrstuvwxyz0123456789_ABC-DEF";
        core.secrets.set("model.nvidia.apiKey", nv_key).unwrap();
        let statuses = provider_statuses(&core);
        let nv = statuses.iter().find(|s| s.id == "nvidia").unwrap();
        assert_eq!((nv.configured, nv.key_hint.as_deref(), nv.key_source, nv.display_name), (true, Some("-DEF"), "secret-store", "NVIDIA NIM (free for development)"));
        assert_eq!(provider_key(&core, "groq").unwrap().0, key);
        assert!(!serde_json::to_string(&statuses).unwrap().contains(nv_key));
        let nvidia = ModelSettings { provider: "nvidia".into(), model: "nvidia/nemotron-3-ultra-550b-a55b".into(), ..ModelSettings::default() };
        let m = resolve_run_model(&nvidia, &providers, &core, None, None).unwrap();
        assert_eq!((m.provider_id.as_str(), m.provider.id()), ("nvidia", "nvidia"));
        // Key slots: only the providers that take a key.
        assert_eq!(key_provider("groq").unwrap(), "model.groq.apiKey");
        assert_eq!(key_provider("nvidia").unwrap(), "model.nvidia.apiKey");
        assert_eq!(key_provider("anthropic").unwrap(), ANTHROPIC_KEY_SECRET);
        assert!(key_provider("ollama").is_err() && key_provider("mock").is_err());
        assert!(header_safe("gsk_abc123") && !header_safe("gsk abc") && !header_safe("gsk\nabc"));
    }

    #[test]
    fn live_model_lists_become_picker_options() {
        use crate::domains::agent::provider::openai_compat::{RemoteModel, GROQ};
        let live = vec![
            RemoteModel { id: "qwen/qwen3.8-27b".into(), context_window: Some(131_072) },
            RemoteModel { id: "openai/gpt-oss-20b".into(), context_window: Some(131_072) },
            RemoteModel { id: "openai/gpt-oss-120b".into(), context_window: None },
            RemoteModel { id: "llama-3.3-70b-versatile".into(), context_window: Some(131_072) },
        ];
        let options = live_options(&GROQ, &live);
        let ids: Vec<&str> = options.iter().map(|o| o.id.as_str()).collect();
        assert_eq!(ids, vec!["openai/gpt-oss-120b", "openai/gpt-oss-20b", "qwen/qwen3.8-27b", "llama-3.3-70b-versatile"]);
        assert!(options[0].recommended && options[0].display_name == "GPT-OSS 120B");
        // Catalog models keep their names; others are named by id with their context size.
        assert_eq!(
            (options[2].display_name.as_str(), options[2].description.as_str()),
            ("Qwen3.8 27B", "Qwen's model with a 131K context and tool use. Last in the free fallback chain.")
        );
        assert_eq!((options[3].display_name.as_str(), options[3].description.as_str()), ("llama-3.3-70b-versatile", "128K context."));
        let json = serde_json::to_value(&options[0]).unwrap();
        assert!(json.get("displayName").is_some() && json["provider"] == "groq");
        assert_eq!(builtin_options("groq").len(), 3);
        assert_eq!(builtin_options("mock")[0].id, "mock-v1");
    }

    #[test]
    fn each_agent_can_have_its_own_model_which_persists() {
        let dir = temp();
        let svc = ModelSettingsService::open(Some(dir.clone()));
        svc.update(SettingsPatch { provider: Some("groq".into()), ..Default::default() }).unwrap();
        assert_eq!(svc.for_agent("agent_a").provider, "groq", "no own model: the global setting");
        let own = AgentModel { provider: "nvidia".into(), model: "nvidia/nemotron-3.5-lightning-30b-a3b".into() };
        assert_eq!(svc.set_agent_model("agent_a", Some(own.clone())).unwrap(), Some(own.clone()));
        let s = svc.for_agent("agent_a");
        assert_eq!((s.provider.as_str(), s.model.as_str(), s.effort.as_str()), ("nvidia", "nvidia/nemotron-3.5-lightning-30b-a3b", "high"));
        assert_eq!(svc.for_agent("agent_b").provider, "groq");
        // Persisted next to the global settings; a corrupt entry is dropped on load.
        let reloaded = ModelSettingsService::open(Some(dir.clone()));
        assert_eq!(reloaded.agent_model("agent_a"), Some(own));
        // Never substituted: an unknown provider or model, or a bad id, is refused.
        for bad in [
            AgentModel { provider: "openai".into(), model: "gpt-5".into() },
            AgentModel { provider: "anthropic".into(), model: "mock-v1".into() },
            AgentModel { provider: "openrouter".into(), model: "openai/gpt-oss-120b".into() },
            AgentModel { provider: "groq".into(), model: "../../etc".into() },
        ] {
            assert!(svc.set_agent_model("agent_a", Some(bad.clone())).is_err(), "{bad:?}");
        }
        assert!(svc.set_agent_model("../agent", None).is_err());
        assert_eq!(svc.agent_model("agent_a").unwrap().provider, "nvidia", "a refused change keeps the last choice");
        assert_eq!(svc.set_agent_model("agent_a", None).unwrap(), None);
        assert_eq!(svc.for_agent("agent_a").provider, "groq");
        assert!(ModelSettingsService::open(Some(dir.clone())).agent_models().is_empty());
        std::fs::write(dir.join("agent-models.json"), r#"{"agent_x":{"provider":"evil","model":"m"},"agent_y":{"provider":"mock","model":"mock-v1"}}"#).unwrap();
        let loaded = ModelSettingsService::open(Some(dir)).agent_models();
        assert_eq!(loaded.keys().collect::<Vec<_>>(), ["agent_y"]);
    }

    /// No model key in this process's environment (a developer's key would be a real source).
    fn no_model_keys_in_env() -> bool {
        ["ANTHROPIC_API_KEY", "GROQ_API_KEY", "OPENROUTER_API_KEY", "NVIDIA_API_KEY"]
            .iter()
            .all(|v| [v.to_string(), format!("CONFLUX_{v}")].iter().all(|n| std::env::var(n).map(|k| k.trim().is_empty()).unwrap_or(true)))
    }

    fn all_providers() -> ProviderRegistry {
        let mut providers = ProviderRegistry::default();
        providers.register(Arc::new(MockProvider::default()));
        providers.register(Arc::new(AnthropicProvider::new(key_resolver(Arc::new(crate::domains::authz::tests::core())))));
        for p in compat_providers(&Arc::new(crate::domains::authz::tests::core())) {
            providers.register(p);
        }
        providers
    }

    #[test]
    fn auto_is_the_default_and_a_valid_choice_globally_and_per_agent() {
        let dir = temp();
        let svc = ModelSettingsService::open(Some(dir.clone()));
        let s = svc.get();
        assert_eq!((s.provider.as_str(), s.model.as_str()), ("auto", "auto"));
        // Switching to Auto picks its only model; another provider's model never sticks to it.
        svc.update(SettingsPatch { provider: Some("groq".into()), ..Default::default() }).unwrap();
        assert_eq!(svc.update(SettingsPatch { provider: Some("auto".into()), ..Default::default() }).unwrap().model, "auto");
        assert_eq!(svc.update(SettingsPatch { model: Some("openai/gpt-oss-120b".into()), ..Default::default() }).unwrap().model, "auto");
        assert_eq!(ModelSettingsService::open(Some(dir.clone())).get().provider, "auto");
        // Per agent: Auto for one agent while the global setting is the mock.
        svc.update(SettingsPatch { provider: Some("mock".into()), ..Default::default() }).unwrap();
        svc.set_agent_model("agent_a", Some(AgentModel { provider: "auto".into(), model: "auto".into() })).unwrap();
        assert_eq!((svc.for_agent("agent_a").provider.as_str(), svc.for_agent("agent_b").provider.as_str()), ("auto", "mock"));
        assert!(svc.set_agent_model("agent_a", Some(AgentModel { provider: "auto".into(), model: "openai/gpt-oss-120b".into() })).is_err());
        assert_eq!(ModelSettingsService::open(Some(dir)).agent_model("agent_a").unwrap().model, "auto");
        // The IPC request takes it; Auto has no key slot of its own.
        assert!(serde_json::from_value::<UpdateSettingsRequest>(json!({ "provider": "auto", "model": "auto" })).unwrap().patch().is_ok());
        assert!(key_provider("auto").is_err());
        let options = builtin_options("auto");
        assert_eq!((options[0].display_name.as_str(), options[0].description.as_str()), ("Auto", "Picks a model for each task"));
        // Provider statuses are unchanged: Auto is not a provider with a key.
        assert!(!provider_statuses(&crate::domains::authz::tests::core()).iter().any(|p| p.id == "auto"));
    }

    #[test]
    fn auto_resolves_to_a_concrete_model_and_says_why() {
        let core = crate::domains::authz::tests::core();
        let providers = all_providers();
        let router = auto::AutoRouter::default();
        let settings = ModelSettings::default();
        let refactor = auto::TaskSignals { title: "Refactor the store", description: "", plans_shared_work: false };
        let rename = auto::TaskSignals { title: "Rename a variable", description: "", plans_shared_work: false };
        let resolve = |s: &auto::TaskSignals<'_>, org: Option<&PolicySettings>| resolve_run_model_for(&settings, &providers, &core, None, org, &router, s);

        if no_model_keys_in_env() {
            // Nothing set up: the offline mock, said plainly.
            let m = resolve(&refactor, None).unwrap();
            assert_eq!((m.provider_id.as_str(), m.model.as_str(), m.provider.id()), ("mock", "mock-v1", "mock"));
            let choice = m.auto.unwrap();
            assert!(choice.offline);
            assert!(choice.reason.starts_with("No model key is set, so Auto is using the offline mock."), "{}", choice.reason);
            assert_eq!(resolve_run_model(&settings, &providers, &core, None, None).unwrap().provider_id, "mock");
            assert_eq!(auto_preview(&core, &router), (false, auto::NO_KEY_NOTE.to_string()));
            // Claude only with its key, and then for everything (it is the only usable provider).
            let claude = crate::domains::authz::tests::core();
            claude.secrets.set(ANTHROPIC_KEY_SECRET, "sk-ant-api03-auto-test-key-0123456789").unwrap();
            let m = resolve_run_model_for(&settings, &providers, &claude, None, None, &router, &refactor).unwrap();
            assert_eq!((m.provider_id.as_str(), m.model.as_str()), ("anthropic", "claude-opus-5-5"));
            let m = resolve_run_model_for(&settings, &providers, &claude, None, None, &router, &rename).unwrap();
            assert_eq!((m.provider_id.as_str(), m.model.as_str()), ("anthropic", "claude-haiku-5-5"));
            // Ollama counts once it answered with the model installed (no key needed).
            let local = auto::AutoRouter::default();
            local.set_ollama_models(vec!["qwen2.5-coder:7b".into()]);
            let m = resolve_run_model_for(&settings, &providers, &core, None, None, &local, &rename).unwrap();
            assert_eq!((m.provider_id.as_str(), m.model.as_str()), ("ollama", "qwen2.5-coder:7b"));
            // Ollama running without the model: not usable, and the note says why not a key.
            local.set_ollama_models(vec!["llama3.2:3b".into()]);
            let m = resolve_run_model_for(&settings, &providers, &core, None, None, &local, &rename).unwrap();
            assert_eq!((m.provider_id.as_str(), m.auto.unwrap().reason.as_str()), ("mock", auto::NOTHING_USABLE_NOTE));
        }

        // A Groq key: its strong model for a refactor, its fast model for a rename.
        // Built at run time so the repository's secret scan never sees a key-shaped literal.
        let key = format!("gsk_{}", "conflux0auto0key0abcdefghijklmnopqrstuvwxyz0123456789");
        let key = key.as_str();
        core.secrets.set("model.groq.apiKey", key).unwrap();
        let m = resolve(&refactor, None).unwrap();
        assert_eq!((m.provider_id.as_str(), m.model.as_str(), m.provider.id()), ("groq", "openai/gpt-oss-120b", "groq"));
        let choice = m.auto.clone().unwrap();
        assert_eq!(choice.reason, "Auto chose GPT-OSS 120B on Groq (strong model): the task mentions “refactor”.");
        assert_eq!((choice.tier, choice.offline), (auto::Tier::Strong, false));
        assert_eq!(resolve(&rename, None).unwrap().model, "openai/gpt-oss-20b");
        let planning = auto::TaskSignals { title: "Rename a variable", description: "", plans_shared_work: true };
        assert_eq!(resolve(&planning, None).unwrap().model, "openai/gpt-oss-120b");
        // Effort, refusal fallback and the turn limit stay the global settings.
        assert_eq!((m.effort.as_str(), m.refusal_fallback, m.max_turns), ("high", true, 25));

        // Health: a rate-limited model is routed around until it cools down or serves again.
        router.health.record_failure("groq", "openai/gpt-oss-120b", "rate_limited", std::time::Instant::now());
        assert_ne!(resolve(&refactor, None).unwrap().model, "openai/gpt-oss-120b");
        router.health.record_success("groq", "openai/gpt-oss-120b");
        assert_eq!(resolve(&refactor, None).unwrap().model, "openai/gpt-oss-120b");
        // A failing turn moves on to a model it has not tried, with its provider.
        let tried = vec![("groq".to_string(), "openai/gpt-oss-120b".to_string())];
        let (next, provider) = auto_next(auto::Tier::Strong, &tried, &providers, &core, &router, None).unwrap();
        assert!(next.model != "openai/gpt-oss-120b" && provider.id() == next.provider);

        // A provider named for the run still wins over Auto.
        let m = resolve_run_model_for(&settings, &providers, &core, Some("mock"), None, &router, &refactor).unwrap();
        assert!(m.auto.is_none() && m.provider_id == "mock");
        // Organisation policy: only allowed models; none allowed is an error, never a silent mock.
        let mut policy = PolicySettings::default();
        policy.approved_models.allowed_providers = vec!["openai".into()];
        let err = resolve(&refactor, Some(&policy)).err().unwrap();
        assert!(err.starts_with("Auto found no model your organization allows"), "{err}");
        policy.approved_models.allowed_providers = vec!["groq".into()];
        policy.approved_models.allowed_models = vec!["openai/gpt-oss-20b".into()];
        assert_eq!(resolve(&refactor, Some(&policy)).unwrap().model, "openai/gpt-oss-20b");

        // The preview names models, never keys.
        let (ok, preview) = auto_preview(&core, &router);
        assert!(ok && preview.contains("GPT-OSS 120B on Groq"), "{preview}");
        assert!(!preview.contains(key) && !format!("{:?}", m.auto).contains(key));
    }

    #[test]
    fn update_request_refinements() {
        let parse = |v: serde_json::Value| serde_json::from_value::<UpdateSettingsRequest>(v).unwrap().patch();
        assert!(parse(json!({ "maxTurns": 10 })).is_ok());
        assert!(parse(json!({ "maxTurns": 10.5 })).is_err());
        assert!(parse(json!({ "maxTurns": 101 })).is_err());
        assert!(parse(json!({ "provider": "openai" })).is_err());
        assert!(parse(json!({ "model": "" })).is_err());
        assert!(parse(json!({})).is_ok());
    }
}
