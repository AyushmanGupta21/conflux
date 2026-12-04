import { describe, expect, it, vi } from "vitest";
import type { ModelCatalogEntry, ModelProviderStatus } from "@conflux/ipc";
import { AUTO_CHOICE, DEFAULT_CHOICE, choiceGroups, choiceNeedsKey, decodeChoice, describeChoice, encodeChoice, pickerView } from "./agentModelChoice";

const setAgentModel = vi.fn();
(globalThis as unknown as { window: unknown }).window = { conflux: { model: { setAgentModel } } };
const { useModelStore } = await import("./modelStore");

const catalog: ModelCatalogEntry[] = [
  { id: "openai/gpt-oss-120b", provider: "groq", displayName: "GPT-OSS 120B", description: "Default.", recommended: true },
  { id: "qwen/qwen3.8-27b", provider: "groq", displayName: "Qwen3.8 27B", description: "131K context.", recommended: false },
  { id: "nvidia/nemotron-3-ultra-550b-a55b", provider: "nvidia", displayName: "Nemotron 3 Ultra", description: "", recommended: true },
];
const providers: ModelProviderStatus[] = [
  { id: "groq", displayName: "Groq (free tier)", requiresApiKey: true, configured: true, keyHint: "6789", keySource: "secret-store" },
  { id: "nvidia", displayName: "NVIDIA NIM (free for development)", requiresApiKey: true, configured: false, keyHint: null, keySource: "none" },
];

describe("an agent's own model", () => {
  it("round-trips provider and model through one picker value", () => {
    expect(encodeChoice(null)).toBe(DEFAULT_CHOICE);
    expect(decodeChoice(DEFAULT_CHOICE)).toBeNull();
    const choice = { provider: "openrouter" as const, model: "qwen/qwen3-coder:free" };
    expect(decodeChoice(encodeChoice(choice))).toEqual(choice);
    expect(decodeChoice("groq\n")).toBeNull();
    expect(decodeChoice("\nmodel")).toBeNull();
  });

  it("groups models by provider, flags providers without a key, and keeps a live choice listed", () => {
    const groups = choiceGroups(catalog, providers, { provider: "groq", model: "llama-3.3-70b-versatile" });
    expect(groups.map((g) => [g.provider, g.needsKey, g.options.length])).toEqual([
      ["groq", false, 3],
      ["nvidia", true, 1],
    ]);
    expect(groups[0]!.options[0]!.label).toBe("llama-3.3-70b-versatile");
    expect(choiceGroups(catalog, providers, null)[0]!.options.map((o) => o.label)).toEqual(["GPT-OSS 120B", "Qwen3.8 27B"]);
  });

  it("offers only real choices: no offline mock, and Ollama only while it runs here", () => {
    const withLocal: ModelCatalogEntry[] = [
      ...catalog,
      { id: "qwen2.5-coder:7b", provider: "ollama", displayName: "Qwen2.5 Coder 7B", description: "", recommended: false },
      { id: "mock-v1", provider: "mock", displayName: "Deterministic mock", description: "", recommended: false },
    ];
    const ollama = (running: boolean): ModelProviderStatus => ({ id: "ollama", displayName: "Ollama (this computer)", requiresApiKey: false, configured: running, keyHint: null, keySource: "none" });
    const mock: ModelProviderStatus = { id: "mock", displayName: "Offline mock", requiresApiKey: false, configured: true, keyHint: null, keySource: "none" };
    const ids = (running: boolean, current: Parameters<typeof choiceGroups>[2] = null) => choiceGroups(withLocal, [...providers, ollama(running), mock], current).map((g) => g.provider);
    expect(ids(false)).toEqual(["groq", "nvidia"]);
    expect(ids(true)).toEqual(["groq", "nvidia", "ollama"]);
    // An agent already on one of them still sees it, so it can switch away.
    expect(ids(false, { provider: "mock", model: "mock-v1" })).toEqual(["groq", "nvidia", "mock"]);
    expect(ids(false, { provider: "ollama", model: "qwen2.5-coder:7b" })).toEqual(["groq", "nvidia", "ollama"]);
  });

  it("describes what the agent runs on: its own model, else the global setting", () => {
    const settings = { provider: "groq" as const, model: "openai/gpt-oss-120b", effort: "high" as const, refusalFallback: true, maxTurns: 25 };
    expect(describeChoice(null, settings, catalog, providers)).toBe("GPT-OSS 120B (Groq (free tier))");
    expect(describeChoice({ provider: "nvidia", model: "nvidia/nemotron-3-ultra-550b-a55b" }, settings, catalog, providers)).toBe("Nemotron 3 Ultra (NVIDIA NIM (free for development))");
    expect(describeChoice(null, null, catalog, providers)).toBe("");
  });

  it("offers Auto on its own: never as a provider group, and never as needing a key", () => {
    const withAuto: ModelCatalogEntry[] = [{ id: "auto", provider: "auto", displayName: "Auto", description: "Picks a model for each task", recommended: true }, ...catalog];
    expect(decodeChoice(encodeChoice(AUTO_CHOICE))).toEqual(AUTO_CHOICE);
    expect(choiceGroups(withAuto, providers, AUTO_CHOICE).map((g) => g.provider)).toEqual(["groq", "nvidia"]);
    const settings = { provider: "auto" as const, model: "auto", effort: "high" as const, refusalFallback: true, maxTurns: 25 };
    expect(describeChoice(null, settings, withAuto, providers)).toBe("Auto");
    expect(describeChoice(AUTO_CHOICE, null, withAuto, providers)).toBe("Auto");
    expect(choiceNeedsKey(AUTO_CHOICE, providers)).toBe(false);
    expect(choiceNeedsKey({ provider: "nvidia", model: "nvidia/nemotron-3-ultra-550b-a55b" }, providers)).toBe(true);
    expect(choiceNeedsKey({ provider: "groq", model: "openai/gpt-oss-120b" }, providers)).toBe(false);
  });

  it("the compact picker's button: loading, error, Auto, a model, and a model that needs a key", () => {
    const withAuto: ModelCatalogEntry[] = [{ id: "auto", provider: "auto", displayName: "Auto", description: "", recommended: true }, ...catalog];
    const auto = { provider: "auto" as const, model: "auto", effort: "high" as const, refusalFallback: true, maxTurns: 25 };
    const idle = { isLoading: false, error: null };
    expect(pickerView(null, null, [], [], { isLoading: true, error: null })).toMatchObject({ kind: "loading", label: "Loading models…" });
    expect(pickerView(null, null, [], [], { isLoading: false, error: "IPC down" })).toMatchObject({ kind: "error", label: "Models unavailable", hint: "Model settings could not be loaded: IPC down" });
    // Following the global Auto default, or Auto chosen for this agent.
    expect(pickerView(null, auto, withAuto, providers, idle)).toMatchObject({ kind: "auto", label: "Auto" });
    expect(pickerView(null, auto, withAuto, providers, idle).hint).toContain("the default for all agents");
    expect(pickerView(AUTO_CHOICE, { ...auto, provider: "groq", model: "openai/gpt-oss-120b" }, withAuto, providers, idle).hint).not.toContain("default");
    // An explicit model, and one whose provider has no key.
    expect(pickerView({ provider: "groq", model: "qwen/qwen3.8-27b" }, auto, withAuto, providers, idle)).toEqual({
      kind: "model",
      label: "Qwen3.8 27B",
      hint: "Qwen3.8 27B (Groq (free tier)).",
    });
    const needsKey = pickerView({ provider: "nvidia", model: "nvidia/nemotron-3-ultra-550b-a55b" }, auto, withAuto, providers, idle);
    expect(needsKey).toMatchObject({ kind: "needs-key", label: "Nemotron 3 Ultra" });
    expect(needsKey.hint).toContain("NVIDIA NIM (free for development) needs an API key");
  });

  it("saves through model:setAgentModel and keeps the last good choice on failure", async () => {
    useModelStore.setState({ agentModels: {}, savingAgent: null, error: null });
    setAgentModel.mockResolvedValueOnce({ ok: true, data: { agentId: "agent_1", choice: { provider: "groq", model: "qwen/qwen3.8-27b" } } });
    expect(await useModelStore.getState().setAgentModel("agent_1", { provider: "groq", model: "qwen/qwen3.8-27b" })).toBe(true);
    expect(setAgentModel).toHaveBeenLastCalledWith({ agentId: "agent_1", provider: "groq", model: "qwen/qwen3.8-27b" });
    expect(useModelStore.getState().agentModels).toEqual({ agent_1: { provider: "groq", model: "qwen/qwen3.8-27b" } });

    setAgentModel.mockResolvedValueOnce({ ok: false, error: { code: "VALIDATION_ERROR", message: "\"x\" is not a model of groq." } });
    expect(await useModelStore.getState().setAgentModel("agent_1", { provider: "groq", model: "x" })).toBe(false);
    expect(useModelStore.getState().agentModels.agent_1?.model).toBe("qwen/qwen3.8-27b");
    expect(useModelStore.getState().error).toBe("\"x\" is not a model of groq.");
    expect(useModelStore.getState().savingAgent).toBeNull();

    setAgentModel.mockResolvedValueOnce({ ok: true, data: { agentId: "agent_1", choice: null } });
    expect(await useModelStore.getState().setAgentModel("agent_1", null)).toBe(true);
    expect(setAgentModel).toHaveBeenLastCalledWith({ agentId: "agent_1", provider: null, model: null });
    expect(useModelStore.getState().agentModels).toEqual({});
  });
});
