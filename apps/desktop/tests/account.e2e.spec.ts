import { test, expect, type Page } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createTempUserDataDir, launchApp } from "./helpers/launchApp";
import { browserLogin, captureBrowser, deliverDeepLink, lastOpened } from "./helpers/backend";

/**
 * TASK-AUTH-001..007 end to end: Electron → system browser (captured) → real Keycloak
 * login → conflux://auth/callback delivered as Windows does (second-instance argv) →
 * CONFLUX API session → account UI → restart restores → sign out.
 *
 * Needs the local backend stack (`pnpm infra:up` + `pnpm db:migrate`). The spec starts
 * its own API process on port 4100. Opt in with CONFLUX_E2E_BACKEND=1.
 */
const BACKEND = process.env["CONFLUX_E2E_BACKEND"] === "1";
const API_PORT = 4100;
const API_URL = `http://127.0.0.1:${API_PORT}`;
const API_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "api");

let api: ChildProcess | undefined;

test.describe("account sign-in against the local backend", () => {
  test.skip(!BACKEND, "requires the local backend stack (set CONFLUX_E2E_BACKEND=1)");

  test.beforeAll(async () => {
    api = spawn(process.execPath, [join(API_DIR, "node_modules", "tsx", "dist", "cli.mjs"), "src/server.ts"], {
      cwd: API_DIR,
      // A clean environment: the test runner's NODE_OPTIONS/loaders must not leak into the server.
      env: Object.fromEntries(
        Object.entries({ ...process.env, API_PORT: String(API_PORT), LOG_LEVEL: "warn" }).filter(
          ([k]) => k !== "NODE_OPTIONS" && k !== "ELECTRON_RUN_AS_NODE" && !k.startsWith("PW_") && !k.startsWith("PLAYWRIGHT_"),
        ),
      ),
      stdio: ["ignore", "ignore", "pipe"],
    });
    api.stderr?.on("data", (chunk: Buffer) => process.stderr.write(`[api] ${chunk.toString()}`));
    await expect
      .poll(async () => (await fetch(`${API_URL}/readyz`).catch(() => null))?.status ?? 0, { timeout: 60_000 })
      .toBe(200);
    // Warm the identity-provider discovery so the first sign-in is not measured against a cold start.
    await fetch(`${API_URL}/api/v1/auth/config`);
  });

  test.afterAll(() => {
    api?.kill();
  });

  async function openAccount(window: Page): Promise<void> {
    await window.getByTestId("activity-account-btn").click();
    const signIn = window.getByTestId("account-signin-item");
    const manage = window.getByTestId("account-manage-item");
    await expect(signIn.or(manage)).toBeVisible();
    await (await signIn.isVisible() ? signIn : manage).click();
    await expect(window.getByTestId("account-dialog")).toBeVisible();
  }

  test("signs in through the browser, restores after restart, and signs out", async () => {
    test.setTimeout(180_000);
    const userDataDir = await createTempUserDataDir();
    const first = await launchApp([], userDataDir);
    let window = await first.app.firstWindow();
    await captureBrowser(first.app);

    await openAccount(window);
    await expect(window.getByTestId("account-signed-out")).toBeVisible();
    await window.getByRole("button", { name: /^Server:/ }).click();
    await window.getByTestId("account-server-url").fill(API_URL);
    await window.getByTestId("account-signin-btn").click();
    await expect(window.getByTestId("account-signing-in")).toBeVisible();

    const authorizeUrl = new URL(await lastOpened(first.app, userDataDir));
    expect(authorizeUrl.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authorizeUrl.searchParams.get("redirect_uri")).toBe("conflux://auth/callback");

    // A forged callback (wrong state) is ignored.
    await deliverDeepLink(first.app, "conflux://auth/callback?code=forged&state=forged-state-000000", userDataDir);
    await expect(window.getByTestId("account-signing-in")).toBeVisible();

    const callback = await browserLogin(authorizeUrl.toString(), "alice", "alice-local-dev");
    await deliverDeepLink(first.app, callback, userDataDir);

    await expect(window.getByTestId("account-email")).toHaveText("alice@conflux.local", { timeout: 20_000 });
    // Sessions load from the server right after sign-in; allow for a slow backend.
    await expect(window.getByTestId("account-sessions")).toContainText("this device", { timeout: 90_000 });

    // The renderer never sees tokens.
    const rendererState = await window.evaluate(async () => {
      const api = (globalThis as unknown as { conflux: { auth: { getState: () => Promise<unknown> } } }).conflux;
      return JSON.stringify(await api.auth.getState());
    });
    expect(rendererState).not.toMatch(/access_token|refresh_token|code_verifier/);
    await first.app.close();

    // Restart: the session is restored from the OS credential store.
    const second = await launchApp([], userDataDir);
    window = await second.app.firstWindow();
    await expect(window.getByTestId("activity-account-btn")).toHaveAttribute("aria-label", /Alice/, { timeout: 20_000 });
    await openAccount(window);
    await expect(window.getByTestId("account-email")).toHaveText("alice@conflux.local");

    await window.getByTestId("account-signout-btn").click();
    await expect(window.getByTestId("account-signed-out")).toBeVisible();
    await expect(window.getByTestId("activity-account-btn")).toHaveAttribute("aria-label", /signed out/);
    await second.close();
  });
});
