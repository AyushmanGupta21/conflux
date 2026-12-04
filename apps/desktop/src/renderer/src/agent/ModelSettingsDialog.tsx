import * as React from "react";
import { useEffect, useState } from "react";
import { KeyRound, Cpu, CheckCircle2, XCircle, Trash2, PlugZap, ShieldCheck, Info } from "lucide-react";
import type { ModelCatalogEntry, ModelEffort, ModelKeyProviderId, ModelProviderId, ModelProviderStatus } from "@conflux/ipc";
import { cn } from "../lib/cn";
import { Button } from "../components/ui/button";
import { Input, Label, FieldHint, FieldError } from "../components/ui/input";
import { Switch } from "../components/ui/switch";
import { SkeletonLines } from "../components/ui/skeleton";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../components/ui/dialog";
import { toast } from "../components/ui/toaster";
import { isKeyProvider, useModelStore } from "./modelStore";

const EFFORTS: Array<{ id: ModelEffort; label: string; hint: string }> = [
  { id: "low", label: "Low", hint: "Fastest, cheapest; simple edits." },
  { id: "medium", label: "Medium", hint: "Balanced for routine work." },
  { id: "high", label: "High", hint: "Recommended for agentic coding." },
  { id: "xhigh", label: "X-High", hint: "Deeper reasoning on hard tasks." },
  { id: "max", label: "Max", hint: "Most thorough, most expensive." },
];

interface ProviderInfo {
  id: ModelProviderId;
  label: string;
  description: string;
  /** Free for testing: no bill (Groq free tier, OpenRouter `:free` models, NVIDIA's free development endpoint, local Ollama). */
  free: boolean;
  keyPlaceholder?: string;
  /** Where a key comes from, shown under the key field. */
  keyHelp?: string;
  envVar?: string;
}

/** Auto first, then production, then the free presets for testing, then the offline mock. */
const PROVIDERS: ProviderInfo[] = [
  {
    id: "auto",
    label: "Auto",
    description: "Picks a model for each task from the providers that have a key. Free models first; Claude only with its key.",
    free: false,
  },
  {
    id: "anthropic",
    label: "Anthropic (Claude)",
    description: "Real agent reasoning with Claude models. Uses your API key and is billed by Anthropic.",
    free: false,
    keyPlaceholder: "sk-ant-…",
    envVar: "ANTHROPIC_API_KEY",
  },
  {
    id: "groq",
    label: "Groq",
    description: "Free tier, open-source models. Fast; limited requests per minute.",
    free: true,
    keyPlaceholder: "gsk_…",
    keyHelp: "Free key, no card: console.groq.com → API keys → Create API key.",
    envVar: "GROQ_API_KEY",
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    description: "Free models; 50 requests a day. Some free providers may log prompts.",
    free: true,
    keyPlaceholder: "sk-or-v1-…",
    keyHelp: "Free key: openrouter.ai → Keys → Create key. Only models ending in :free are used.",
    envVar: "OPENROUTER_API_KEY",
  },
  {
    id: "nvidia",
    label: "NVIDIA",
    description: "Free for development; NVIDIA's Nemotron and other open models. About 40 requests a minute.",
    free: true,
    keyPlaceholder: "nvapi-…",
    keyHelp: "Free key: build.nvidia.com → sign in → Get API Key.",
    envVar: "NVIDIA_API_KEY",
  },
  {
    id: "ollama",
    label: "Ollama",
    description: "Runs on this computer. Needs Ollama installed.",
    free: true,
  },
  {
    id: "mock",
    label: "Offline mock",
    description: "Deterministic scripted responses for tests and offline demos. It cannot actually solve tasks.",
    free: false,
  },
];

/** Providers a key can be entered for while Auto is selected (free ones first). */
const AUTO_KEY_PROVIDERS: ModelKeyProviderId[] = ["groq", "nvidia", "openrouter", "anthropic"];

/** The quiet state after a provider's name. */
function providerState(info: ProviderInfo, status: ModelProviderStatus | undefined, all: ModelProviderStatus[]): { text: string; warn: boolean } {
  if (info.id === "auto") {
    const keyed = all.filter((p) => p.requiresApiKey && p.configured).length;
    return keyed > 0 ? { text: `Recommended · ${keyed} key${keyed === 1 ? "" : "s"} set`, warn: false } : { text: "Recommended · Offline mock until a key is set", warn: true };
  }
  if (info.id === "mock") return { text: "No reasoning", warn: false };
  if (info.id === "ollama") return { text: "Free · Local", warn: false };
  const key = status?.configured ? "Key set" : "No key";
  return { text: info.free ? `Free · ${key}` : key, warn: !status?.configured };
}

/** VS Code-style radio glyph for list rows (the row itself is the `role="radio"` control). */
function RadioMark({ checked }: { checked: boolean }): JSX.Element {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "mt-[3px] flex size-3.5 shrink-0 items-center justify-center rounded-pill border",
        checked ? "border-primary" : "border-border-strong",
      )}
    >
      {checked ? <span className="size-1.5 rounded-pill bg-primary" /> : null}
    </span>
  );
}

const ROW_CLASS =
  "flex w-full items-start gap-2.5 rounded-sm px-2 py-1.5 text-left transition-ui outline-none hover:bg-surface-hover focus-visible:shadow-[var(--focus-ring)] disabled:opacity-60";

/**
 * Model gateway settings (docs/agent-system.md #48-#49): provider, model, effort,
 * refusal fallback, turn limit, and the provider API key. The key is write-only from
 * the renderer's perspective: it is sent once, stored encrypted by the Rust core, and
 * only its last four characters are ever shown back. The free presets (Groq, OpenRouter,
 * Ollama) are for testing agents without a bill; their model lists come live from the
 * provider through the core (the renderer never calls them).
 */
export function ModelSettingsDialog(): JSX.Element {
  const {
    settings,
    providers,
    catalog,
    providerModels,
    loadingModels,
    isLoading,
    isSaving,
    error,
    dialogOpen,
    setDialogOpen,
    load,
    update,
    setApiKey,
    clearApiKey,
    testConnection,
    loadModels,
  } = useModelStore();
  const ollamaRunning = !!providers.find((p) => p.id === "ollama")?.configured;
  const [keyInput, setKeyInput] = useState("");
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string; latencyMs: number } | null>(null);
  const [testing, setTesting] = useState(false);
  // Auto has no key of its own: keys of the providers it may use are entered here.
  const [autoKeyTarget, setAutoKeyTarget] = useState<ModelKeyProviderId>("groq");

  useEffect(() => {
    if (dialogOpen) {
      void load();
      setTestResult(null);
      setKeyInput("");
    }
  }, [dialogOpen, load]);

  const providerId = settings?.provider;
  const isAutoSelected = providerId === "auto";
  const info = PROVIDERS.find((p) => p.id === providerId);
  const status = providers.find((p) => p.id === providerId);
  const usesLiveList = !!info?.free;
  // The provider whose key the key field edits: the selected one, or (Auto) the one picked.
  const keyProvider: ModelKeyProviderId | null = isAutoSelected ? autoKeyTarget : isKeyProvider(providerId) ? providerId : null;
  const keyInfo = PROVIDERS.find((p) => p.id === keyProvider);
  const keyStatus = providers.find((p) => p.id === keyProvider);

  // The free presets list their models live (re-fetched when the key changes).
  useEffect(() => {
    if (dialogOpen && providerId && usesLiveList) void loadModels(providerId);
  }, [dialogOpen, providerId, usesLiveList, status?.configured, loadModels]);

  const live = providerId ? providerModels[providerId] : undefined;
  const builtin = catalog.filter((m) => m.provider === providerId);
  let models: ModelCatalogEntry[] = usesLiveList && live ? live.models : builtin;
  if (settings && providerId && !models.some((m) => m.id === settings.model)) {
    // Keep the chosen model visible even when the list no longer offers it.
    models = [{ id: settings.model, provider: providerId, displayName: settings.model, description: "Not in the current model list.", recommended: false }, ...models];
  }

  const selectProvider = async (id: ModelProviderId): Promise<void> => {
    setTestResult(null);
    setKeyInput("");
    await update({ provider: id });
  };

  const saveKey = async (): Promise<void> => {
    if (!keyInput.trim() || !keyProvider) return;
    if (await setApiKey(keyInput.trim(), keyProvider)) {
      setKeyInput("");
      toast.success("API key saved", { description: "Stored encrypted with the OS credential store." });
    }
  };

  const runTest = async (): Promise<void> => {
    setTesting(true);
    setTestResult(await testConnection());
    setTesting(false);
  };

  const renderProviderRow = (p: ProviderInfo): JSX.Element => {
    const rowStatus = providers.find((s) => s.id === p.id);
    const selected = settings?.provider === p.id;
    const state = providerState(p, rowStatus, providers);
    return (
      <button
        key={p.id}
        type="button"
        role="radio"
        aria-checked={selected}
        data-testid={`model-provider-${p.id}`}
        onClick={() => void selectProvider(p.id)}
        disabled={isSaving}
        className={ROW_CLASS}
      >
        <RadioMark checked={selected} />
        <span className="min-w-0 flex-1">
          <span className="flex items-baseline gap-2">
            <span className="text-[13px] text-fg">{p.label}</span>
            <span className={cn("text-xs", state.warn ? "text-warn" : "text-fg-muted")}>{state.text}</span>
          </span>
          <span className="block text-xs text-fg-muted">{p.description}</span>
        </span>
      </button>
    );
  };

  return (
    <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
      <DialogContent size="lg" data-testid="model-settings-dialog" aria-describedby="model-settings-desc">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Cpu className="size-4 text-agent" aria-hidden="true" /> Model
          </DialogTitle>
          <DialogDescription id="model-settings-desc">
            Choose which model powers agent runs. Every tool call still passes CONFLUX policy and approval, whatever the model.
          </DialogDescription>
        </DialogHeader>

        <DialogBody className="flex flex-col gap-5">
          {isLoading && !settings ? (
            <SkeletonLines lines={6} />
          ) : !settings ? (
            <FieldError>{error ?? "Could not load model settings."}</FieldError>
          ) : (
            <>
              {/* Provider */}
              <section className="flex flex-col gap-2" aria-labelledby="model-provider-label">
                <span id="model-provider-label" className="text-heading">
                  Provider
                </span>
                <div className="-mx-2 flex flex-col" role="radiogroup" aria-labelledby="model-provider-label">
                  {renderProviderRow(PROVIDERS.find((p) => p.id === "auto")!)}
                  {renderProviderRow(PROVIDERS.find((p) => p.id === "anthropic")!)}
                  <span className="px-2 pb-0.5 pt-2 text-xs text-fg-subtle" aria-hidden="true">
                    Free, for testing
                  </span>
                  {/* Only real choices: Ollama while it runs on this computer, and the offline
                      mock (Auto's no-key fallback) only when it is the current choice. */}
                  {PROVIDERS.filter((p) => p.free && (p.id !== "ollama" || ollamaRunning || settings?.provider === "ollama")).map(renderProviderRow)}
                  {settings?.provider === "mock" ? (
                    <>
                      <span className="px-2 pb-0.5 pt-2 text-xs text-fg-subtle" aria-hidden="true">
                        Offline
                      </span>
                      {renderProviderRow(PROVIDERS.find((p) => p.id === "mock")!)}
                    </>
                  ) : null}
                </div>
              </section>

              {/* API key */}
              {keyInfo && keyProvider ? (
                <section className="flex flex-col gap-2" aria-labelledby="model-key-label">
                  {isAutoSelected ? (
                    <div className="flex flex-col gap-1.5">
                      <span id="model-auto-keys-label" className="text-heading">
                        Keys Auto can use
                      </span>
                      <div className="flex flex-wrap gap-1" role="radiogroup" aria-labelledby="model-auto-keys-label">
                        {AUTO_KEY_PROVIDERS.map((id) => {
                          const p = PROVIDERS.find((x) => x.id === id)!;
                          const set = !!providers.find((s) => s.id === id)?.configured;
                          return (
                            <button
                              key={id}
                              type="button"
                              role="radio"
                              aria-checked={autoKeyTarget === id}
                              data-testid={`model-auto-key-${id}`}
                              onClick={() => {
                                setAutoKeyTarget(id);
                                setKeyInput("");
                              }}
                              className={cn(
                                "flex h-6 items-center gap-1.5 rounded-sm border px-2 text-xs transition-ui outline-none focus-visible:shadow-[var(--focus-ring)]",
                                autoKeyTarget === id ? "border-primary text-fg" : "border-border text-fg-muted hover:text-fg",
                              )}
                            >
                              {set ? <CheckCircle2 className="size-3 text-success" aria-hidden="true" /> : null}
                              {id === "anthropic" ? "Anthropic" : p.label}
                              <span className="sr-only">{set ? ", key set" : ", no key"}</span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  ) : null}
                  <Label id="model-key-label" htmlFor="model-api-key-input" className={isAutoSelected ? "text-[13px] text-fg" : "text-heading"}>
                    {keyInfo.id === "anthropic" ? "Anthropic" : keyInfo.label} API key
                  </Label>
                  {keyStatus?.configured ? (
                    <div className="flex items-center gap-2 text-[13px]">
                      <ShieldCheck className="size-3.5 text-success" aria-hidden="true" />
                      <span className="text-fg">
                        Key ending in <code className="font-mono">…{keyStatus.keyHint}</code>
                      </span>
                      <span className="text-xs text-fg-muted">
                        {keyStatus.keySource === "environment" ? `from ${keyInfo.envVar}` : "Stored encrypted"}
                      </span>
                      {keyStatus.keySource === "secret-store" ? (
                        <Button variant="ghost" size="xs" className="ml-auto" onClick={() => void clearApiKey(keyProvider)} disabled={isSaving} data-testid="model-clear-key-btn">
                          <Trash2 /> Remove
                        </Button>
                      ) : null}
                    </div>
                  ) : null}
                  <form
                    className="flex items-center gap-2"
                    onSubmit={(e) => {
                      e.preventDefault();
                      void saveKey();
                    }}
                  >
                    <Input
                      id="model-api-key-input"
                      data-testid="model-api-key-input"
                      type="password"
                      autoComplete="off"
                      spellCheck={false}
                      placeholder={keyStatus?.configured ? `Replace key (${keyInfo.keyPlaceholder ?? ""})` : keyInfo.keyPlaceholder}
                      value={keyInput}
                      onChange={(e) => setKeyInput(e.target.value)}
                      leading={<KeyRound />}
                    />
                    <Button type="submit" variant="primary" disabled={!keyInput.trim() || isSaving} loading={isSaving} data-testid="model-save-key-btn">
                      Save key
                    </Button>
                  </form>
                  <FieldHint>
                    {keyInfo.keyHelp ? `${keyInfo.keyHelp} ` : ""}Stored with the OS credential store and never shown again. Agent shells never receive it.
                  </FieldHint>
                </section>
              ) : null}

              {/* Model (Auto picks one per run) */}
              {isAutoSelected ? null : (
                <section className="flex flex-col gap-2" aria-labelledby="model-model-label">
                  <span id="model-model-label" className="flex items-baseline gap-2">
                    <span className="text-heading">Model</span>
                    {usesLiveList ? (
                      <span className="text-xs text-fg-muted" data-testid="model-list-source">
                        {loadingModels === providerId ? "Loading models…" : live?.source === "live" ? `${live.models.length} available` : "Defaults"}
                      </span>
                    ) : null}
                  </span>
                  <ul
                    className={cn("-mx-2 flex flex-col", usesLiveList && "max-h-56 overflow-y-auto")}
                    role="radiogroup"
                    aria-labelledby="model-model-label"
                    aria-busy={loadingModels === providerId}
                  >
                    {models.map((m) => {
                      const selected = settings.model === m.id;
                      return (
                        <li key={m.id}>
                          <button
                            type="button"
                            role="radio"
                            aria-checked={selected}
                            data-testid={`model-option-${m.id}`}
                            onClick={() => void update({ model: m.id })}
                            disabled={isSaving}
                            className={ROW_CLASS}
                          >
                            <RadioMark checked={selected} />
                            <span className="min-w-0 flex-1">
                              <span className="flex items-baseline gap-2">
                                <span className="truncate text-[13px] text-fg">{m.displayName}</span>
                                {m.recommended ? <span className="shrink-0 text-xs text-fg-muted">Recommended</span> : null}
                                {m.displayName !== m.id ? <code className="ml-auto shrink-0 font-mono text-[11px] text-fg-subtle">{m.id}</code> : null}
                              </span>
                              {m.description ? <span className="block text-xs text-fg-muted">{m.description}</span> : null}
                            </span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                  {usesLiveList && live?.source === "builtin" && live.message ? (
                    <FieldHint data-testid="model-list-message">Showing defaults. {live.message}</FieldHint>
                  ) : null}
                </section>
              )}

              {settings.provider === "anthropic" ? (
                <>
                  {/* Effort */}
                  <section className="flex flex-col gap-2" aria-labelledby="model-effort-label">
                    <span id="model-effort-label" className="text-heading">
                      Reasoning effort
                    </span>
                    <div className="grid grid-cols-5 gap-1 rounded-md bg-surface-sunken p-1" role="radiogroup" aria-labelledby="model-effort-label">
                      {EFFORTS.map((e) => (
                        <button
                          key={e.id}
                          type="button"
                          role="radio"
                          aria-checked={settings.effort === e.id}
                          title={e.hint}
                          data-testid={`model-effort-${e.id}`}
                          onClick={() => void update({ effort: e.id })}
                          disabled={isSaving}
                          className={cn(
                            "h-7 rounded-sm text-xs font-medium transition-ui outline-none focus-visible:shadow-[var(--focus-ring)]",
                            settings.effort === e.id ? "bg-surface-floating text-fg shadow-subtle" : "text-fg-muted hover:text-fg",
                          )}
                        >
                          {e.label}
                        </button>
                      ))}
                    </div>
                    <FieldHint>{EFFORTS.find((e) => e.id === settings.effort)?.hint} Higher effort costs more tokens per turn.</FieldHint>
                  </section>

                  {/* Fallback */}
                  <label className="flex items-start gap-3">
                    <Switch
                      checked={settings.refusalFallback}
                      onCheckedChange={(v) => void update({ refusalFallback: v })}
                      disabled={isSaving}
                      data-testid="model-fallback-switch"
                      className="mt-0.5"
                    />
                    <span className="flex flex-col">
                      <span className="text-[13px] text-fg">Automatic refusal fallback</span>
                      <span className="text-xs text-fg-muted">
                        If the model declines a request on safety grounds, Anthropic retries it on a suitable fallback model in the same call. The served model is recorded on the run.
                      </span>
                    </span>
                  </label>
                </>
              ) : (
                <p className="flex items-start gap-2 text-xs text-fg-muted" data-testid="model-provider-note">
                  <Info className={cn("mt-px size-3.5 shrink-0", settings.provider === "mock" ? "text-warn" : "text-fg-subtle")} aria-hidden="true" />
                  {isAutoSelected
                    ? "Auto picks a strong model for planning, refactors, debugging and long tasks, and a fast one for small edits, renames and reviews. Free models come first, Claude only with its key. When a model hits a limit or is down, the turn continues on another one and the timeline says so. With no key, runs use the offline mock, and the timeline says that too."
                    : settings.provider === "mock"
                    ? "The offline mock follows a fixed script. Switch to Claude, or a free model, for agents that actually read, plan and change your code."
                    : settings.provider === "ollama"
                      ? "Install Ollama from ollama.com, then download a model, for example: ollama pull qwen2.5-coder:7b. Runs are recorded at $0."
                      : "For testing. Free limits are small: when one is reached, the agent waits and retries, and the timeline says so. Runs are recorded at $0."}
                </p>
              )}

              {/* Turn limit */}
              <section className="flex items-center gap-3">
                <Label htmlFor="model-max-turns-input" className="text-heading whitespace-nowrap">
                  Turn limit per run
                </Label>
                <Input
                  id="model-max-turns-input"
                  data-testid="model-max-turns-input"
                  type="number"
                  size="sm"
                  min={1}
                  max={100}
                  className="w-20"
                  defaultValue={settings.maxTurns}
                  key={settings.maxTurns}
                  onBlur={(e) => {
                    const value = Number.parseInt(e.target.value, 10);
                    if (Number.isFinite(value) && value >= 1 && value <= 100 && value !== settings.maxTurns) void update({ maxTurns: value });
                  }}
                />
                <FieldHint>A run that reaches the limit stops and reports it instead of looping.</FieldHint>
              </section>

              {error ? <FieldError>{error}</FieldError> : null}

              {testResult ? (
                <p
                  role="status"
                  data-testid="model-test-result"
                  className={cn("flex items-center gap-2 text-xs", testResult.ok ? "text-success" : "text-danger")}
                >
                  {testResult.ok ? <CheckCircle2 className="size-3.5" aria-hidden="true" /> : <XCircle className="size-3.5" aria-hidden="true" />}
                  <span className="text-fg">{testResult.message}</span>
                  {testResult.latencyMs > 0 ? <span className="ml-auto font-mono tabular-nums text-fg-subtle">{testResult.latencyMs}ms</span> : null}
                </p>
              ) : null}
            </>
          )}
        </DialogBody>

        <DialogFooter>
          <Button
            variant="secondary"
            onClick={() => void runTest()}
            loading={testing}
            disabled={!settings || testing || (isKeyProvider(settings.provider) && !status?.configured)}
            data-testid="model-test-btn"
          >
            <PlugZap /> Test connection
          </Button>
          <Button variant="primary" onClick={() => setDialogOpen(false)}>
            Done
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
