import { expect, type Page } from "@playwright/test";
import { readFileSync, existsSync } from "node:fs";
import { appExe, type TauriApp } from "./launchApp";
import { spawn, type ChildProcess } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Helpers for E2E specs that run against the local backend stack
 * (`pnpm infra:up` + `pnpm db:migrate`). Opt in with CONFLUX_E2E_BACKEND=1.
 */
export const BACKEND_ENABLED = process.env["CONFLUX_E2E_BACKEND"] === "1";
const API_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "api");

export interface ApiProcess {
  url: string;
  stop: () => Promise<void>;
}

export async function startApi(port: number): Promise<ApiProcess> {
  // Debug aid: reuse an API you started yourself (e.g. to watch its logs).
  const external = process.env["CONFLUX_E2E_API_URL"];
  if (external) return { url: external, stop: async () => undefined };
  const child: ChildProcess = spawn(process.execPath, [join(API_DIR, "node_modules", "tsx", "dist", "cli.mjs"), "src/server.ts"], {
    cwd: API_DIR,
    // A clean environment: the test runner's NODE_OPTIONS/loaders must not leak into the server.
    env: Object.fromEntries(
      Object.entries({ ...process.env, API_PORT: String(port), LOG_LEVEL: process.env["CONFLUX_E2E_API_LOG"] ?? "warn" }).filter(
        ([k]) => k !== "NODE_OPTIONS" && k !== "ELECTRON_RUN_AS_NODE" && !k.startsWith("PW_") && !k.startsWith("PLAYWRIGHT_"),
      ),
    ),
    stdio: ["ignore", process.env["CONFLUX_E2E_API_LOG"] ? "pipe" : "ignore", "pipe"],
  });
  child.stderr?.on("data", (chunk: Buffer) => process.stderr.write(`[api:${port}] ${chunk.toString()}`));
  child.stdout?.on("data", (chunk: Buffer) => process.stderr.write(`[api:${port}] ${chunk.toString()}`));
  const url = `http://127.0.0.1:${port}`;
  await expect
    .poll(async () => (await fetch(`${url}/readyz`).catch(() => null))?.status ?? 0, { timeout: 60_000 })
    .toBe(200);
  await fetch(`${url}/api/v1/auth/config`); // warm IdP discovery
  return {
    url,
    stop: async () => {
      if (child.exitCode !== null) return;
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill();
      await exited;
    },
  };
}

/**
 * URLs the app asked the system browser to open. Debug builds honour
 * `CONFLUX_E2E_OPEN_EXTERNAL_LOG`: instead of launching a browser they append the URL to that
 * file. `launchApp` sets it to `<data dir>/opened-urls.txt` for every E2E launch.
 */
export function openedUrlsFile(userDataDir: string): string {
  return join(userDataDir, "opened-urls.txt");
}

/** Kept for spec compatibility: capture is always on in E2E launches. */
export async function captureBrowser(_app: TauriApp): Promise<void> {}

export async function lastOpened(_app: TauriApp, userDataDir: string): Promise<string> {
  const file = openedUrlsFile(userDataDir);
  const read = (): string[] => (existsSync(file) ? readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean) : []);
  await expect.poll(() => read().length, { timeout: 90_000 }).toBeGreaterThan(0);
  return read().at(-1)!;
}

/** The user's browser: submit Keycloak's login form, return the conflux:// redirect. */
export async function browserLogin(url: string, username: string, password: string): Promise<string> {
  const page = await fetch(url, { redirect: "manual" });
  const cookies = page.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const action = /<form[^>]*id="kc-form-login"[^>]*action="([^"]+)"/.exec(await page.text())?.[1];
  expect(action, "Keycloak login form").toBeTruthy();
  const post = await fetch(action!.replace(/&amp;/g, "&"), {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie: cookies },
    body: new URLSearchParams({ username, password, credentialId: "" }).toString(),
  });
  const location = post.headers.get("location") ?? "";
  expect(location).toMatch(/^conflux:\/\/auth\/callback\?/);
  return location;
}

/**
 * Delivers a deep link exactly the way Windows does for a running app: a second launch with the
 * URL as an argument, which the single-instance handler forwards to the first instance.
 */
export async function deliverDeepLink(_app: TauriApp, url: string, userDataDir: string, env: Record<string, string> = {}): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const second = spawn(appExe, [url], { env: { ...process.env, ...env, CONFLUX_DATA_DIR: userDataDir }, stdio: "ignore" });
    second.once("error", reject);
    second.once("exit", () => resolve());
  });
}

export async function openAccountDialog(window: Page): Promise<void> {
  await window.getByTestId("activity-account-btn").click();
  const signIn = window.getByTestId("account-signin-item");
  const manage = window.getByTestId("account-manage-item");
  await expect(signIn.or(manage)).toBeVisible();
  await ((await signIn.isVisible()) ? signIn : manage).click();
  await expect(window.getByTestId("account-dialog")).toBeVisible();
}

/**
 * Full UI sign-in against the local Keycloak; leaves the account dialog closed. `env` is the
 * launch environment that selects the app instance (`CONFLUX_E2E_INSTANCE`), so the callback
 * reaches the right one when two test devices run side by side.
 */
export async function signInThroughUi(
  app: TauriApp,
  userDataDir: string,
  window: Page,
  apiUrl: string,
  user: { username: string; password: string },
  env: Record<string, string> = {},
): Promise<void> {
  await captureBrowser(app);
  await openAccountDialog(window);
  await window.getByRole("button", { name: /^Server:/ }).click();
  await window.getByTestId("account-server-url").fill(apiUrl);
  await window.getByTestId("account-signin-btn").click();
  const authorizeUrl = await lastOpened(app, userDataDir);
  const callback = await browserLogin(authorizeUrl, user.username, user.password);
  await deliverDeepLink(app, callback, userDataDir, env);
  await expect(window.getByTestId("account-email")).toBeVisible({ timeout: 90_000 });
  await window.keyboard.press("Escape");
  await expect(window.getByTestId("account-dialog")).toBeHidden();
}

export const ALICE = { username: "alice", password: "alice-local-dev" };
export const BOB = { username: "bob", password: "bob-local-dev" };

/**
 * A second participant without a second Electron app: real Keycloak sign-in (PKCE) and a
 * real CONFLUX session, used through the REST API and the realtime socket.
 */
export interface Participant {
  token: string;
  userId: string;
  request: (method: string, route: string, body?: unknown, headers?: Record<string, string>) => Promise<{ status: number; json: any }>;
}

export async function signInProgrammatically(apiUrl: string, user: { username: string; password: string }): Promise<Participant> {
  const { createHash, randomBytes } = await import("node:crypto");
  const config = (await (await fetch(`${apiUrl}/api/v1/auth/config`)).json()).data as {
    authorization_endpoint: string;
    client_id: string;
    redirect_uri: string;
    scopes: string;
  };
  const verifier = randomBytes(32).toString("base64url");
  const state = randomBytes(16).toString("base64url");
  const nonce = randomBytes(16).toString("base64url");
  const url = new URL(config.authorization_endpoint);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: config.client_id,
    redirect_uri: config.redirect_uri,
    scope: config.scopes,
    state,
    nonce,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
  }).toString();
  const callback = new URL(await browserLogin(url.toString(), user.username, user.password));
  const deviceId = `dev-e2e-${randomBytes(6).toString("hex")}`;
  const res = await fetch(`${apiUrl}/api/v1/auth/sessions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      code: callback.searchParams.get("code"),
      code_verifier: verifier,
      nonce,
      iss: callback.searchParams.get("iss") ?? undefined,
      device_id: deviceId,
      device_name: "E2E participant",
    }),
  });
  expect(res.status).toBe(201);
  const session = (await res.json()).data as { access_token: string; user: { id: string } };
  const request = async (method: string, route: string, body?: unknown, headers: Record<string, string> = {}) => {
    const r = await fetch(`${apiUrl}/api/v1${route}`, {
      method,
      headers: { authorization: `Bearer ${session.access_token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: r.status, json: await r.json().catch(() => null) };
  };
  return { token: session.access_token, userId: session.user.id, request };
}

/** Opens the realtime socket as a participant and joins a project (presence + events). */
export async function joinRealtime(apiUrl: string, participant: Participant, projectId: string) {
  const { default: WebSocket } = await import("ws");
  const ws = new WebSocket(`${apiUrl.replace(/^http/, "ws")}/realtime`);
  const received: Array<Record<string, unknown>> = [];
  ws.on("message", (d) => received.push(JSON.parse(d.toString()) as Record<string, unknown>));
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  const send = (m: Record<string, unknown>) => ws.send(JSON.stringify(m));
  send({ type: "hello", protocol_version: 1, client_version: "e2e", access_token: participant.token });
  await expect.poll(() => received.some((m) => m["type"] === "auth.ok"), { timeout: 30_000 }).toBe(true);
  send({ type: "subscribe", channel: `project:${projectId}` });
  await expect.poll(() => received.some((m) => m["type"] === "subscribe.ok"), { timeout: 30_000 }).toBe(true);
  send({ type: "sync.resume", project_id: projectId, after_sequence: 0 });
  return {
    received,
    presence: (
      activeFile: string | null,
      agents?: Array<{ agent_id: string; current_file?: string | null; current_tool?: string | null }>,
    ) => send({ type: "presence.update", project_id: projectId, status: "active", active_file: activeFile, ...(agents ? { agents } : {}) }),
    close: () => ws.close(),
  };
}


/**
 * Invites a teammate from the open Members dialog, then accepts as them (adding someone is an
 * invitation: they join only by accepting, as their app's Accept does). If the server reports
 * a transient failure (the dialog shows an error), clicks Send invite again as a user would.
 * On this dev host the Docker VM can freeze for 10-45 s under load; the app surfaces that as
 * an error instead of hanging.
 */
export async function addMemberFromDialog(
  page: Page,
  email: string,
  acceptAs: { apiUrl: string; user: { username: string; password: string } },
  timeoutMs = 90_000,
): Promise<void> {
  const row = page.getByTestId(`shared-member-${email}`);
  const failure = page.getByTestId("shared-members-error");
  const deadline = Date.now() + timeoutMs;
  for (let attempt = 1; ; attempt += 1) {
    await page.getByTestId("shared-member-email").fill(email);
    await page.getByTestId("shared-member-add-btn").click();
    const remaining = Math.max(1_000, deadline - Date.now());
    const outcome = await Promise.race([
      row.waitFor({ timeout: remaining }).then(() => "added" as const),
      failure.waitFor({ timeout: remaining }).then(() => "failed" as const),
    ]);
    if (outcome === "added") break;
    if (attempt >= 3 || Date.now() >= deadline) {
      throw new Error(`Inviting ${email} failed ${attempt} times: ${await failure.innerText()}`);
    }
  }
  await expect(row).toHaveAttribute("data-status", "invited");
  const invitee = await signInProgrammatically(acceptAs.apiUrl, acceptAs.user);
  const mine = await invitee.request("GET", "/me/invitations");
  expect(mine.status).toBe(200);
  const newest = (mine.json.data as Array<{ invitation_id: string }>)[0];
  if (!newest) throw new Error(`No invitation reached ${email}`);
  const accepted = await invitee.request("POST", `/me/invitations/${newest.invitation_id}/accept`, {});
  expect(accepted.status).toBe(200);
}
