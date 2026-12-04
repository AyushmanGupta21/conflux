/**
 * Free models for testing (Groq, OpenRouter `:free`, local Ollama) in the Model dialog.
 *
 * No real key and no outbound call to a hosted provider: the hosted presets are checked in
 * their "no key" state (the live model list is not fetched without a key). Ollama is asked on
 * 127.0.0.1 only, where nothing listens on a test machine.
 *
 * CONFLUX_E2E_SHOTS=<dir> saves screenshots of the dialog (dark and light).
 */
import { test, expect, type Page } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createTempUserDataDir, launchApp } from "./helpers/launchApp";
import { openFromSettingsMenu } from "./helpers/settingsMenu";

const SHOTS = process.env["CONFLUX_E2E_SHOTS"];

async function setTheme(page: Page, theme: "dark" | "light"): Promise<void> {
  await page.getByTestId("activity-settings-btn").click();
  await page.getByRole("menuitem", { name: /Theme/ }).click();
  await page.getByRole("menuitemradio", { name: theme === "dark" ? /Dark/ : /Light/ }).click();
  await page.keyboard.press("Escape");
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
}

async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  await mkdir(SHOTS, { recursive: true });
  await page.mouse.move(-1, -1);
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(SHOTS, `${name}.png`) });
}

async function openModelDialog(page: Page): Promise<void> {
  await openFromSettingsMenu(page, "[data-testid='settings-model-item']");
  await expect(page.getByTestId("model-settings-dialog")).toBeVisible();
}

test("free model presets: provider rows, key entry, live list fallback, Ollama not running", async () => {
  test.setTimeout(120_000);
  const { app, close } = await launchApp([], await createTempUserDataDir());
  try {
    const page = await app.firstWindow();
    await page.setViewportSize({ width: 1280, height: 900 });
    await openModelDialog(page);
    const dialog = page.getByTestId("model-settings-dialog");

    // Every real provider is a row. Auto is the default: with no key it runs on the offline mock
    // (and says so), so a fresh install still spends nothing. Only real choices are offered
    // (owner decision, 0.1.4): no offline-mock row unless it is the current choice, and no Ollama
    // row while Ollama is not running on this computer (it is not, on the test machine).
    for (const id of ["auto", "anthropic", "groq", "openrouter", "nvidia"]) {
      await expect(dialog.getByTestId(`model-provider-${id}`)).toBeVisible();
    }
    await expect(dialog.getByTestId("model-provider-auto")).toHaveAttribute("aria-checked", "true");
    await expect(dialog.getByTestId("model-provider-auto")).toContainText("Offline mock until a key is set");
    await expect(dialog.getByTestId("model-provider-mock")).toHaveCount(0);
    await expect(dialog.getByTestId("model-provider-ollama")).toHaveCount(0);
    await expect(dialog.getByTestId("model-provider-note")).toContainText("With no key, runs use the offline mock");
    await expect(dialog.getByTestId("model-provider-groq")).toContainText("Free · No key");
    await expect(dialog.getByTestId("model-provider-groq")).toContainText("Free tier, open-source models. Fast; limited requests per minute.");
    await expect(dialog.getByTestId("model-provider-openrouter")).toContainText("Some free providers may log prompts.");
    await expect(dialog.getByTestId("model-provider-nvidia")).toContainText("Free · No key");
    await expect(dialog.getByTestId("model-provider-nvidia")).toContainText("Free for development; NVIDIA's Nemotron and other open models. About 40 requests a minute.");

    // Groq: a key field of its own, the default model, defaults until a key is set.
    await dialog.getByTestId("model-provider-groq").click();
    await expect(dialog.getByTestId("model-provider-groq")).toHaveAttribute("aria-checked", "true");
    await expect(dialog.getByText("Groq API key", { exact: true })).toBeVisible();
    await expect(dialog.getByTestId("model-api-key-input")).toHaveAttribute("placeholder", "gsk_…");
    await expect(dialog.getByText(/console\.groq\.com → API keys/)).toBeVisible();
    await expect(dialog.getByTestId("model-option-openai/gpt-oss-120b")).toHaveAttribute("aria-checked", "true");
    await expect(dialog.getByTestId("model-option-openai/gpt-oss-20b")).toBeVisible();
    await expect(dialog.getByTestId("model-list-message")).toContainText("No Groq API key is configured.");
    await expect(dialog.getByTestId("model-test-btn")).toBeDisabled();
    // Claude-only settings are hidden for the free presets.
    await expect(dialog.getByTestId("model-effort-high")).toHaveCount(0);
    await expect(dialog.getByTestId("model-fallback-switch")).toHaveCount(0);
    // The key never comes back to the renderer: settings carry only status fields.
    const state = await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const r = await (window as unknown as { conflux: any }).conflux.model.getSettings();
      return r.ok ? r.data : null;
    });
    expect(state?.settings).toMatchObject({ provider: "groq", model: "openai/gpt-oss-120b" });
    expect(state?.providers.find((p: { id: string }) => p.id === "groq")).toMatchObject({ requiresApiKey: true, configured: false, keyHint: null });
    await shot(page, "groq-dark");

    // The same dialog in the light theme.
    await page.keyboard.press("Escape");
    await setTheme(page, "light");
    await openModelDialog(page);
    await shot(page, "groq-light");

    // OpenRouter: free models only.
    await dialog.getByTestId("model-provider-openrouter").click();
    await expect(dialog.getByTestId("model-option-openai/gpt-oss-120b:free")).toHaveAttribute("aria-checked", "true");
    await expect(dialog.getByTestId("model-api-key-input")).toHaveAttribute("placeholder", "sk-or-v1-…");

    // The mock, when it is the current choice (set through the API, as tests and older profiles
    // do), is shown with its note so it can be seen and changed; then back to Auto.
    await page.keyboard.press("Escape");
    await setTheme(page, "dark");
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (window as unknown as { conflux: any }).conflux.model.updateSettings({ provider: "mock", model: "mock-v1" });
    });
    await openModelDialog(page);
    await expect(dialog.getByTestId("model-provider-mock")).toHaveAttribute("aria-checked", "true");
    await expect(dialog.getByTestId("model-provider-note")).toContainText("fixed script");
    await dialog.getByTestId("model-provider-auto").click();
    await expect(dialog.getByTestId("model-provider-auto")).toHaveAttribute("aria-checked", "true");
    // With Auto, keys are entered for the providers it may use (no outbound request is made).
    await expect(dialog.getByTestId("model-auto-key-groq")).toHaveAttribute("aria-checked", "true");
    await expect(dialog.getByText("Groq API key", { exact: true })).toBeVisible();
  } finally {
    await close();
  }
});
