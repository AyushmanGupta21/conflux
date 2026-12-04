import type { AgentModel, ModelCatalogEntry, ModelProviderId, ModelProviderStatus, ModelSettings } from "@conflux/ipc";

/** The picker value for "use the global model setting". */
export const DEFAULT_CHOICE = "default";

/** Auto: the core picks a model for each task (provider and model `auto`). */
export const AUTO_CHOICE: AgentModel = { provider: "auto", model: "auto" };
export const AUTO_LABEL = "Auto";
export const AUTO_DESCRIPTION = "Picks a model for each task";

export function isAuto(choice: { provider: string } | null | undefined): boolean {
  return choice?.provider === "auto";
}

/** `provider` and `model` in one picker value (model ids contain `/` and `:`, never a newline). */
export function encodeChoice(choice: AgentModel | null | undefined): string {
  return choice ? `${choice.provider}\n${choice.model}` : DEFAULT_CHOICE;
}

export function decodeChoice(value: string): AgentModel | null {
  if (value === DEFAULT_CHOICE) return null;
  const at = value.indexOf("\n");
  if (at <= 0 || at === value.length - 1) return null;
  return { provider: value.slice(0, at) as ModelProviderId, model: value.slice(at + 1) };
}

export interface ChoiceGroup {
  provider: ModelProviderId;
  label: string;
  /** No key is configured for this provider: its models would be refused at run start. */
  needsKey: boolean;
  options: { value: string; label: string; description: string }[];
}

/**
 * The models an agent can run on, grouped by provider (catalog order). The agent's current
 * choice is always listed, even when it is not in the catalog (a live model of a free preset).
 * Auto is not a provider group: pickers offer it on its own, first.
 *
 * Only real choices are offered: the offline mock (Auto's fallback when no key is set) and
 * Ollama while it is not running on this computer are left out, unless the agent is already on
 * one of them, so it can be seen and changed.
 */
export function choiceGroups(catalog: ModelCatalogEntry[], providers: ModelProviderStatus[], current: AgentModel | null): ChoiceGroup[] {
  const groups: ChoiceGroup[] = [];
  const groupOf = (provider: ModelProviderId): ChoiceGroup => {
    let g = groups.find((x) => x.provider === provider);
    if (!g) {
      const status = providers.find((p) => p.id === provider);
      g = { provider, label: status?.displayName ?? provider, needsKey: !!status && status.requiresApiKey && !status.configured, options: [] };
      groups.push(g);
    }
    return g;
  };
  const hidden = (provider: ModelProviderId): boolean => {
    if (current && current.provider === provider) return false;
    if (provider === "mock") return true;
    if (provider === "ollama") return !providers.find((p) => p.id === "ollama")?.configured;
    return false;
  };
  for (const entry of catalog) {
    if (isAuto(entry) || hidden(entry.provider)) continue;
    groupOf(entry.provider).options.push({ value: encodeChoice({ provider: entry.provider, model: entry.id }), label: entry.displayName, description: entry.description });
  }
  if (current && !isAuto(current) && !catalog.some((e) => e.provider === current.provider && e.id === current.model)) {
    groupOf(current.provider).options.unshift({ value: encodeChoice(current), label: current.model, description: "" });
  }
  return groups;
}

/** What an agent runs on: its own choice, else the global setting (`null` before settings load). */
export function effectiveChoice(choice: AgentModel | null, settings: ModelSettings | null): AgentModel | null {
  return choice ?? (settings ? { provider: settings.provider, model: settings.model } : null);
}

/** "GPT-OSS 120B" (or "Auto"): the model's short name. */
export function modelName(choice: AgentModel, catalog: ModelCatalogEntry[]): string {
  if (isAuto(choice)) return AUTO_LABEL;
  return catalog.find((e) => e.provider === choice.provider && e.id === choice.model)?.displayName ?? choice.model;
}

/** "GPT-OSS 120B (Groq (free tier))", or "Auto": what an agent runs on, for its details line. */
export function describeChoice(choice: AgentModel | null, settings: ModelSettings | null, catalog: ModelCatalogEntry[], providers: ModelProviderStatus[]): string {
  const effective = effectiveChoice(choice, settings);
  if (!effective) return "";
  if (isAuto(effective)) return AUTO_LABEL;
  const name = modelName(effective, catalog);
  const provider = providers.find((p) => p.id === effective.provider)?.displayName ?? effective.provider;
  return `${name} (${provider})`;
}

/** Whether runs on `choice` would be refused for a missing key (Auto never is: it falls back). */
export function choiceNeedsKey(choice: AgentModel | null, providers: ModelProviderStatus[]): boolean {
  if (!choice || isAuto(choice)) return false;
  const status = providers.find((p) => p.id === choice.provider);
  return !!status && status.requiresApiKey && !status.configured;
}

/** What a compact model picker's button shows. */
export interface PickerView {
  kind: "loading" | "error" | "auto" | "model" | "needs-key";
  /** Short text on the button ("Auto", "GPT-OSS 120B"). */
  label: string;
  /** One sentence for the tooltip and the accessible description. */
  hint: string;
}

export function pickerView(
  choice: AgentModel | null,
  settings: ModelSettings | null,
  catalog: ModelCatalogEntry[],
  providers: ModelProviderStatus[],
  load: { isLoading: boolean; error: string | null },
): PickerView {
  if (!settings) {
    return load.isLoading || !load.error
      ? { kind: "loading", label: "Loading models…", hint: "Loading model settings." }
      : { kind: "error", label: "Models unavailable", hint: `Model settings could not be loaded: ${load.error}` };
  }
  const effective = effectiveChoice(choice, settings)!;
  const label = modelName(effective, catalog);
  const following = choice ? "" : " (the default for all agents)";
  if (isAuto(effective)) return { kind: "auto", label, hint: `Auto${following}: picks a model for each task from the providers you set up.` };
  if (choiceNeedsKey(effective, providers)) {
    const provider = providers.find((p) => p.id === effective.provider)?.displayName ?? effective.provider;
    return { kind: "needs-key", label, hint: `${provider} needs an API key: runs are refused until you add one in Manage models.` };
  }
  return { kind: "model", label, hint: `${describeChoice(effective, settings, catalog, providers)}${following}.` };
}
