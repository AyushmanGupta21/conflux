import { test, expect, type Page } from "@playwright/test";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { createTempUserDataDir, launchApp, type LaunchedApp } from "./helpers/launchApp";
import { seedWorkspaceInDb } from "./helpers/seedWorkspace";
import { cleanupProjectDirs, createProjectDir, resetProjectDirs } from "./helpers/projectDir";
import { ALICE, BACKEND_ENABLED, BOB, addMemberFromDialog, signInProgrammatically, signInThroughUi, startApi, type ApiProcess, type Participant } from "./helpers/backend";

/**
 * LIVE multi-person, multi-agent test with real open models (Groq free tier, NVIDIA NIM's free
 * development endpoint). Opt-in and manual: it spends free-tier tokens and takes 10-40 minutes.
 *
 * Two members on two "devices" on this computer: two real app instances (`CONFLUX_E2E_INSTANCE`
 * gives each its own single-instance identity), each with its own data folder and its own
 * checkout of the same seed repo. Each person opens two agent sessions (Agent 1, Agent 2): every
 * session is a general agent, and what it does is up to the task it is given. By default
 * Alice's device is on Groq and Bob's on NVIDIA, so one team mixes
 * providers (free-tier limits are per provider and model). Alice's agent plans "Add order
 * discounts" with `team_plan` (a person approves it); the coding agents keep working on the
 * subtasks and Alice's second session picks up the review. A scripted "person" answers approvals: plans
 * and plain test or read-only commands are approved, anything else is rejected.
 *
 * The test is an observation harness first: it records what happened (tasks, runs, summaries,
 * messages, retries, files on each disk, tests run on each disk, token use) into
 * `<CONFLUX_E2E_SHOTS>/report.json` with screenshots, then asserts the coordination invariants.
 *
 *   pnpm infra:up && pnpm db:migrate && pnpm --filter @conflux/desktop build:e2e
 *   cd apps/desktop
 *   env -u ELECTRON_RUN_AS_NODE CONFLUX_E2E_BACKEND=1 CONFLUX_LIVE_GROQ=1 \
 *     CONFLUX_GROQ_API_KEY=<groq key> CONFLUX_NVIDIA_API_KEY=<nvidia key> \
 *     CONFLUX_E2E_SHOTS=../../.shots/live-team npx playwright test liveTeam
 *
 * Optional: CONFLUX_LIVE_ALICE_PROVIDER / CONFLUX_LIVE_BOB_PROVIDER (`groq` or `nvidia`; defaults
 * groq and nvidia), CONFLUX_LIVE_ALICE_MODEL / CONFLUX_LIVE_BOB_MODEL (default: the provider's
 * default model), CONFLUX_LIVE_MINUTES (overall limit, default 40).
 * Keys are read from the environment only and handed to the two app processes as GROQ_API_KEY /
 * NVIDIA_API_KEY (the app's developer fallbacks); they are never written to disk.
 */
const LIVE = process.env["CONFLUX_LIVE_GROQ"] === "1";
const KEYS: Record<string, string> = {
  groq: (process.env["CONFLUX_GROQ_API_KEY"] ?? process.env["GROQ_API_KEY"] ?? "").trim(),
  nvidia: (process.env["CONFLUX_NVIDIA_API_KEY"] ?? process.env["NVIDIA_API_KEY"] ?? "").trim(),
};
// `auto`: Auto picks the model for each task from the providers with a key (both keys are given).
const DEFAULT_MODEL: Record<string, string> = { groq: "openai/gpt-oss-120b", nvidia: "nvidia/nemotron-3-ultra-550b-a55b", auto: "auto" };
const ALICE_PROVIDER = process.env["CONFLUX_LIVE_ALICE_PROVIDER"] ?? "groq";
const BOB_PROVIDER = process.env["CONFLUX_LIVE_BOB_PROVIDER"] ?? "nvidia";
const ALICE_MODEL = process.env["CONFLUX_LIVE_ALICE_MODEL"] ?? DEFAULT_MODEL[ALICE_PROVIDER]!;
const BOB_MODEL = process.env["CONFLUX_LIVE_BOB_MODEL"] ?? DEFAULT_MODEL[BOB_PROVIDER]!;
const SECRETS = Object.values(KEYS).filter((k) => k.length >= 8);
const MINUTES = Number(process.env["CONFLUX_LIVE_MINUTES"] ?? "40");
const SHOTS = process.env["CONFLUX_E2E_SHOTS"];
const PORT = 4121;
const SERVER = { timeout: 90_000 };

/** Removes the key (and anything shaped like a Groq key) from text we keep. */
function redact(text: string): string {
  let out = text.replace(/gsk_[A-Za-z0-9]{8,}/g, "gsk_[REDACTED]").replace(/nvapi-[A-Za-z0-9_-]{8,}/g, "nvapi-[REDACTED]");
  for (const key of SECRETS) out = out.split(key).join("[REDACTED]");
  return out;
}

/** The seed repo: a tiny TypeScript shop that Node runs directly (type stripping, node:test). */
const SEED: Record<string, string> = {
  "package.json": `${JSON.stringify(
    {
      name: "shop",
      private: true,
      type: "module",
      scripts: { test: 'node --experimental-strip-types --no-warnings --test "test/**/*.test.ts"' },
    },
    null,
    2,
  )}\n`,
  "README.md": [
    "# Shop",
    "",
    "Order totals for a small shop. Plain TypeScript, run directly by Node 22 (type stripping), no build step and no dependencies.",
    "",
    "- Source in `src/`, tests in `test/` (`node:test` + `node:assert/strict`).",
    "- Import local files with the `.ts` extension (`import { total } from \"../src/orders.ts\"`) and use `import type` for types.",
    "- Type stripping does not support enums, namespaces or parameter properties.",
    "- Run the tests with `npm test`.",
    "",
  ].join("\n"),
  "src/orders.ts": [
    "export interface OrderLine {",
    "  sku: string;",
    "  unitPrice: number;",
    "  quantity: number;",
    "}",
    "",
    "export interface Order {",
    "  id: string;",
    "  lines: OrderLine[];",
    "}",
    "",
    "/** Sum of unit price × quantity over all lines. */",
    "export function total(order: Order): number {",
    "  return order.lines.reduce((sum, line) => sum + line.unitPrice * line.quantity, 0);",
    "}",
    "",
  ].join("\n"),
  "test/orders.test.ts": [
    'import { test } from "node:test";',
    'import assert from "node:assert/strict";',
    'import { total } from "../src/orders.ts";',
    "",
    'test("total sums unit price times quantity", () => {',
    '  assert.equal(total({ id: "o1", lines: [{ sku: "a", unitPrice: 2.5, quantity: 2 }, { sku: "b", unitPrice: 1, quantity: 3 }] }), 8);',
    "});",
    "",
  ].join("\n"),
};

async function seedRepo(dir: string): Promise<void> {
  for (const [path, content] of Object.entries(SEED)) {
    await mkdir(join(dir, path, ".."), { recursive: true });
    await writeFile(join(dir, path), content);
  }
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Seed", "-c", "user.email=seed@conflux.local", ...args], { cwd: dir, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("commit", "-q", "-m", "Seed shop");
}

function listFiles(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (name === ".git" || name === "node_modules" || name === ".conflux") continue;
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else out[relative(root, full).replace(/\\/g, "/")] = readFileSync(full, "utf8").slice(0, 6_000);
    }
  };
  walk(root);
  return out;
}

function npmTest(dir: string): { status: number | null; output: string } {
  const r = spawnSync("npm test", { cwd: dir, shell: true, encoding: "utf8", timeout: 60_000, env: { ...process.env, GROQ_API_KEY: "", CONFLUX_GROQ_API_KEY: "", NVIDIA_API_KEY: "", CONFLUX_NVIDIA_API_KEY: "" } });
  return { status: r.status, output: redact(`${r.stdout ?? ""}${r.stderr ?? ""}`).slice(-3_000) };
}

/** Files under `root` whose bytes contain `needle` (any file under 50 MB). */
function filesContaining(root: string, needle: string): string[] {
  if (!needle || !existsSync(root)) return [];
  const hits: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) walk(full);
      else if (st.size < 50_000_000) {
        try {
          if (readFileSync(full).includes(needle)) hits.push(relative(root, full));
        } catch {
          // locked or vanished
        }
      }
    }
  };
  walk(root);
  return hits;
}

type LiveEvent = { runId: string; agentId: string; at: number; data: Record<string, unknown> & { type: string } };
type Device = {
  name: "alice" | "bob";
  launched: LaunchedApp;
  page: Page;
  dir: string;
  workspaceId: string;
  /** The person's two agent sessions on this device. */
  agents: { agent1: string; agent2: string };
  decided: Set<string>;
};

/** Installs an agent event recorder in the renderer (thought tokens are kept per run). */
async function recordEvents(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as { conflux: any; __live?: { events: unknown[]; thoughts: Record<string, string> } };
    if (w.__live) return;
    const live = { events: [] as unknown[], thoughts: {} as Record<string, string> };
    w.__live = live;
    w.conflux.events.onAgentEvent((e: { runId: string; agentId: string; data: { type: string; text?: string } }) => {
      if (e.data.type === "thought.token") live.thoughts[e.runId] = (live.thoughts[e.runId] ?? "") + (e.data.text ?? "");
      else live.events.push({ ...e, at: Date.now() });
    });
  });
}

async function liveState(page: Page): Promise<{ events: LiveEvent[]; thoughts: Record<string, string> }> {
  return page.evaluate(() => (window as unknown as { __live: { events: LiveEvent[]; thoughts: Record<string, string> } }).__live);
}

async function bridge<T>(page: Page, path: string, request: unknown): Promise<T> {
  const result = await page.evaluate(
    async ([p, req]) => {
      const [ns, fn] = (p as string).split(".");
      const api = (window as unknown as { conflux: Record<string, Record<string, (r: unknown) => Promise<unknown>>> }).conflux;
      return api[ns!]![fn!]!(req);
    },
    [path, request] as const,
  );
  const r = result as { ok: boolean; data?: T; error?: { message: string } };
  if (!r.ok) throw new Error(`${path}: ${r.error?.message}`);
  return r.data as T;
}

/** The scripted person's approval rule: plans and plain test/read-only commands only. */
function approves(toolName: string, input: Record<string, unknown>): { approved: boolean; why: string } {
  if (toolName === "team_plan") return { approved: true, why: "plan" };
  if (toolName === "run_command") {
    const args = Array.isArray(input["args"]) ? (input["args"] as unknown[]).map(String) : [];
    const line = [String(input["command"] ?? ""), ...args].join(" ").trim();
    if (/[;&|<>`$]/.test(line)) return { approved: false, why: `shell operators: ${line}` };
    if (/^npm (test|run test)\b/.test(line) || /^node (--experimental-strip-types )?(--no-warnings )?(--test\b|test\/)/.test(line)) return { approved: true, why: `test: ${line}` };
    if (/^git (status|diff|log|show)\b/.test(line)) return { approved: true, why: `git read: ${line}` };
    if (/^(ls|dir|cat|type)\b/.test(line)) return { approved: true, why: `read-only: ${line}` };
    return { approved: false, why: `not a test command: ${line}` };
  }
  return { approved: true, why: toolName };
}

async function setTheme(page: Page, theme: "dark" | "light"): Promise<void> {
  await page.getByTestId("activity-settings-btn").click();
  await page.getByRole("menuitem", { name: /Theme/ }).click();
  await page.getByRole("menuitemradio", { name: theme === "dark" ? /Dark/ : /Light/ }).click();
  await page.keyboard.press("Escape");
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
}

const taken = new Set<string>();
async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS || taken.has(name)) return;
  taken.add(name);
  await mkdir(SHOTS, { recursive: true });
  await page.mouse.move(-1, -1);
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(SHOTS, `${name}.png`) });
}

test.describe("live: two people, four agents, real models (Groq and NVIDIA free tiers)", () => {
  test.skip(!BACKEND_ENABLED || !LIVE, "opt-in: set CONFLUX_E2E_BACKEND=1 and CONFLUX_LIVE_GROQ=1 (and the providers' keys)");
  // A UI step that cannot happen must fail the run, not wait for the overall limit.
  test.use({ actionTimeout: 30_000 });

  let api: ApiProcess;
  test.beforeAll(async () => {
    api = await startApi(PORT);
  });
  test.afterAll(async () => {
    await api?.stop();
    await cleanupProjectDirs();
  });
  test.beforeEach(() => resetProjectDirs());

  test("“Add order discounts”: planned by an agent, built by four agents on two devices", async () => {
    for (const provider of new Set([ALICE_PROVIDER, BOB_PROVIDER])) {
      if (provider === "auto") {
        expect(KEYS["groq"] || KEYS["nvidia"], "Auto needs a Groq or NVIDIA key").toBeTruthy();
        continue;
      }
      expect(KEYS[provider], `set CONFLUX_${provider.toUpperCase()}_API_KEY (or ${provider.toUpperCase()}_API_KEY)`).toBeTruthy();
    }
    test.setTimeout((MINUTES + 10) * 60_000);
    const started = Date.now();
    const env = (instance: string): Record<string, string> => ({
      CONFLUX_E2E_INSTANCE: instance,
      GROQ_API_KEY: KEYS["groq"]!,
      NVIDIA_API_KEY: KEYS["nvidia"]!,
      CONFLUX_GROQ_API_KEY: "",
      CONFLUX_NVIDIA_API_KEY: "",
    });

    const devices: Device[] = [];
    const launch = async (name: "alice" | "bob"): Promise<Device> => {
      const dataDir = await createTempUserDataDir();
      const dir = await createProjectDir();
      await seedRepo(dir);
      await seedWorkspaceInDb(dataDir, { localPath: dir, workspaceName: "shop", gitRoot: dir });
      const launched = await launchApp([], dataDir, env(name));
      const page = await launched.app.firstWindow();
      await setTheme(page, "dark");
      const d: Device = { name, launched, page, dir, workspaceId: "", agents: { agent1: "", agent2: "" }, decided: new Set() };
      devices.push(d);
      return d;
    };

    const report: Record<string, unknown> = {
      alice: { provider: ALICE_PROVIDER, model: ALICE_MODEL },
      bob: { provider: BOB_PROVIDER, model: BOB_MODEL },
      startedAt: new Date(started).toISOString(),
    };
    const notes: string[] = [];
    const note = (text: string) => {
      const line = `[+${Math.round((Date.now() - started) / 1000)}s] ${redact(text)}`;
      notes.push(line);
      console.log(`[liveTeam] ${line}`);
    };

    try {
      const alice = await launch("alice");
      const bob = await launch("bob");
      await signInThroughUi(alice.launched.app, alice.launched.userDataDir, alice.page, api.url, ALICE, env("alice"));
      await signInThroughUi(bob.launched.app, bob.launched.userDataDir, bob.page, api.url, BOB, env("bob"));
      // A REST observer (Alice's account, its own session) reads the shared state for the report.
      // Its access token expires during a long run: sign in again on 401.
      let observer: Participant = await signInProgrammatically(api.url, ALICE);
      const observe = async (route: string): Promise<{ status: number; json: any }> => {
        let r = await observer.request("GET", route);
        if (r.status === 401) {
          observer = await signInProgrammatically(api.url, ALICE);
          r = await observer.request("GET", route);
        }
        return r;
      };

      // ---- Each device on Groq, on its own model (the key comes from the app's environment).
      for (const [d, provider, model] of [
        [alice, ALICE_PROVIDER, ALICE_MODEL],
        [bob, BOB_PROVIDER, BOB_MODEL],
      ] as const) {
        await bridge(d.page, "model.updateSettings", { provider, model });
        const settings = await bridge<{ settings: { provider: string; model: string } }>(d.page, "model.getSettings", {});
        expect(settings.settings).toMatchObject({ provider, model });
        d.workspaceId = (await bridge<{ workspace: { workspaceId: string } }>(d.page, "workspace.getActive", undefined)).workspace.workspaceId;
        // Two agent sessions, the second opened from the panel like a person would.
        await d.page.getByTestId("sidebar-tab-agents").click();
        await expect(d.page.getByTestId("agent-session")).toHaveCount(1);
        await d.page.locator("#agent-new-session-btn").click();
        await expect(d.page.getByTestId("agent-session")).toHaveCount(2);
        const agents = (await bridge<{ agents: Array<{ agentId: string; name: string }> }>(d.page, "agent.listAgents", { workspaceId: d.workspaceId })).agents;
        d.agents = { agent1: agents.find((a) => a.name === "Agent 1")!.agentId, agent2: agents.find((a) => a.name === "Agent 2")!.agentId };
        await recordEvents(d.page);
      }

      // ---- A shared project with Bob; each links their own checkout.
      const projectName = `Live discounts ${Date.now()}`;
      const ap = alice.page;
      await ap.getByTestId("sidebar-tab-shared").click();
      await ap.getByTestId("shared-new-project-btn").click();
      await ap.getByTestId("shared-new-project-name").fill(projectName);
      await ap.getByTestId("shared-new-project-create").click();
      await expect(ap.getByTestId("shared-project-name")).toHaveText(projectName, SERVER);
      await ap.getByTestId("shared-members-btn").click();
      await addMemberFromDialog(ap, "bob@conflux.local", { apiUrl: api.url, user: BOB });
      await ap.keyboard.press("Escape");
      await ap.getByTestId("sidebar-tab-team").click();
      await ap.getByTestId("team-link-suggested").click();
      await expect(ap.getByTestId("team-connection")).toHaveAttribute("data-status", "live", SERVER);
      const projectId = ((await observe("/projects")).json.data as Array<{ project_id: string; name: string }>).find((p) => p.name === projectName)!.project_id;
      const bp = bob.page;
      // Bob was added after he signed in: the Team view asks for his projects again, so Alice's
      // is in its list (he may be in other projects from earlier runs) for his own checkout.
      await bp.getByTestId("sidebar-tab-team").click();
      await bp.getByTestId("team-link-menu").click();
      await bp.getByTestId(`team-link-${projectId}`).click();
      await expect(bp.getByTestId("team-connection")).toHaveAttribute("data-status", "live", SERVER);
      note(`project ${projectId} linked on both devices`);

      // ---- Live agent edits (slice 5): each person keeps src/orders.ts open, so an agent of the
      // other device that writes it shows up live in their editor, attributed to that agent.
      const openShared = async (d: Device, folder: string, file: string) => {
        await d.page.getByTestId("sidebar-tab-files").click();
        const fileItem = d.page.getByRole("treeitem", { name: new RegExp(`^${file.replace(".", "\\.")}`) });
        if (!(await fileItem.isVisible())) await d.page.getByRole("treeitem", { name: new RegExp(`^${folder}`) }).click();
        await fileItem.click();
        await expect(d.page.getByTestId("collab-status")).toHaveText("Live · shared", SERVER);
      };
      for (const d of [alice, bob]) await openShared(d, "src", "orders.ts");
      const liveEdits: Array<{ device: string; text: string; agent: string | null }> = [];
      /** Records the attribution a device's editor shows for a live agent edit (once per text). */
      const watchLiveEdits = async () => {
        for (const d of devices) {
          const edit = d.page.getByTestId("editor-agent-edit");
          if ((await edit.count()) === 0) continue;
          // The notice is transient: it may be gone by the time it is read.
          const text = await edit.first().textContent({ timeout: 1_000 }).catch(() => null);
          if (!text) continue;
          if (liveEdits.some((x) => x.device === d.name && x.text === text)) continue;
          liveEdits.push({ device: d.name, text, agent: await edit.first().getAttribute("data-agent", { timeout: 1_000 }).catch(() => null) });
          note(`${d.name}'s editor: ${text}`);
          await shot(d.page, `10-${d.name}-live-agent-edit-${liveEdits.length}`);
        }
      };

      const route = (suffix: string): string => `/projects/${projectId}${suffix}`;
      // The observer's own reads: a passing server error (the dev database stalls under load on
      // this machine) is read again, up to 3 times, and noted; the apps are not involved.
      const get = async <T,>(suffix: string): Promise<T> => {
        let r = await observe(route(suffix));
        for (let attempt = 1; r.status >= 500 && attempt <= 3; attempt++) {
          note(`observer: GET ${suffix} answered ${r.status}; reading again (${attempt}/3)`);
          await new Promise((done) => setTimeout(done, 3_000 * attempt));
          r = await observe(route(suffix));
        }
        if (r.status !== 200) throw new Error(`GET ${suffix}: ${r.status} ${JSON.stringify(r.json).slice(0, 300)}`);
        return r.json.data as T;
      };
      type Task = { task_id: string; title: string; status: string; parent_task_id: string | null; completed_at: string | null };
      type Run = { run_id: string; agent_id: string; task_id: string; status: string; summary: string | null; handoff_note: string | null; failure_message: string | null; started_at: string; ended_at: string | null };
      type ServerAgent = { agent_id: string; name: string; status: string; owner: { display_name: string }; device_id: string; current_task_id: string | null };

      // ---- Composer helper (the real UI): pick the agent, describe the task, keep working.
      /** `more` = keep working for up to that many more tasks; 0 = this task only. */
      const startFromComposer = async (d: Device, role: "agent1" | "agent2", title: string, description: string, more: number) => {
        await d.page.getByTestId("sidebar-tab-agents").click();
        await d.page.locator(`#select-agent-${d.agents[role]}`).click();
        await d.page.locator("#agent-task-title").fill(title);
        const details = d.page.locator("#agent-details-btn");
        if ((await details.getAttribute("aria-expanded")) !== "true") await details.click();
        await d.page.locator("#agent-task-description").fill(description, { timeout: 15_000 });
        const kw = d.page.locator("#agent-keep-working");
        await expect(kw).toBeEnabled();
        if (((await kw.getAttribute("data-state")) === "checked") !== more > 0) await kw.click();
        if (more > 0) await d.page.locator("#agent-keep-working-max").fill(String(more));
        await d.page.locator("#agent-start-btn").click();
        await expect(d.page.getByTestId("agent-active-task")).toContainText(title, SERVER);
        note(`${d.name}/${role} started “${title}” (keep working, up to ${more} more)`);
      };

      // ---- The scripted person: answers approvals on both devices, by the rule above.
      const answerApprovals = async () => {
        for (const d of devices) {
          const { events } = await liveState(d.page);
          const requested = events.filter((e) => e.data.type === "tool.requested" && e.data["requiresApproval"] === true);
          for (const e of requested) {
            const callId = String(e.data["toolCallId"]);
            if (d.decided.has(callId)) continue;
            const asked = events.some((x) => x.runId === e.runId && x.data.type === "approval.requested" && x.at >= e.at);
            if (!asked) continue;
            d.decided.add(callId);
            const verdict = approves(String(e.data["toolName"]), (e.data["input"] ?? {}) as Record<string, unknown>);
            if (String(e.data["toolName"]) === "team_plan" && d === alice && !taken.has("02-approval-team-plan")) {
              // The first plan is approved in the UI, as a person would.
              await ap.getByTestId("sidebar-tab-agents").click();
              await ap.locator(`#select-agent-${alice.agents.agent1}`).click();
              await expect(ap.locator("#agent-approval-card")).toBeVisible(SERVER);
              await shot(ap, "02-approval-team-plan");
              await ap.locator("#agent-approve-btn").click();
            } else {
              await bridge(d.page, "agent.approveToolCall", { workspaceId: d.workspaceId, runId: e.runId, toolCallId: callId, approved: verdict.approved, reason: verdict.why });
            }
            note(`${d.name}: ${verdict.approved ? "approved" : "rejected"} ${String(e.data["toolName"])} (${verdict.why}) input=${JSON.stringify(e.data["input"]).slice(0, 300)}`);
          }
        }
      };

      // ---- 1. Alice's agent plans the work with team_plan.
      await startFromComposer(
        alice,
        "agent1",
        "Add order discounts",
        [
          "Orders (src/orders.ts) need discounts: a percentage off or a fixed amount off, never taking an order total below zero, and the discount must show in a plain-text order summary.",
          "Do not implement this yourself. Split it into about 5 subtasks for the team with team_plan, with dependencies: the Discount type first, then the discount logic, then tests and the order summary (these two can run in parallel), then a read-only review of the whole feature.",
          "Each subtask must say which file it creates or changes. Then reply with a one-line summary.",
        ].join("\n"),
        2,
      );
      let workItem: Task | undefined;
      let subtasks: Task[] = [];
      const deadlinePlan = Date.now() + 10 * 60_000;
      while (Date.now() < deadlinePlan) {
        await answerApprovals();
        const tasks = await get<Task[]>("/tasks?limit=200");
        workItem = tasks.find((t) => t.title === "Add order discounts");
        subtasks = workItem ? tasks.filter((t) => t.parent_task_id === workItem!.task_id) : [];
        if (subtasks.length > 0) break;
        const failed = (await liveState(ap)).events.find((e) => e.data.type === "run.failed" || e.data.type === "agent.idle");
        if (failed) {
          note(`planning ended without subtasks: ${JSON.stringify(failed.data)}`);
          break;
        }
        await ap.waitForTimeout(3_000);
      }
      note(`plan: ${subtasks.length} subtasks: ${subtasks.map((t) => t.title).join(" | ")}`);
      expect(subtasks.length, "the planning agent created subtasks with team_plan").toBeGreaterThan(0);
      await ap.getByTestId("sidebar-tab-team").click();
      await expect(ap.getByTestId(`team-work-${workItem!.task_id}`)).toBeVisible(SERVER);
      await shot(ap, "03-alice-team-work-planned");

      // ---- 2. The other three agents start with a short warm-up and keep working.
      const warmUp = "Read README.md and reply with one sentence about what this project is. Do not change any files.";
      // Every session is a general agent: both of Bob's sessions keep working on the ready
      // subtasks (two sessions of one device sharing the work), and Alice's second session picks
      // up the review from the Team view when it is ready, as a person would.
      await startFromComposer(bob, "agent1", "Get to know the shop repo", warmUp, 3);
      await startFromComposer(bob, "agent2", "Get to know the shop repo", warmUp, 2);
      await startFromComposer(alice, "agent2", "Get to know the shop repo", warmUp, 0);
      let reviewPickedUp = false;
      await ap.getByTestId("sidebar-tab-team").click();
      await bp.getByTestId("sidebar-tab-team").click();

      // ---- 3. Watch until the work is done, nobody is working any more, or time runs out.
      const deadline = started + MINUTES * 60_000;
      let quietSince: number | null = null;
      let maxWorking = 0;
      while (Date.now() < deadline) {
        await answerApprovals();
        await watchLiveEdits();
        const tasks = await get<Task[]>("/tasks?limit=200");
        subtasks = tasks.filter((t) => t.parent_task_id === workItem!.task_id);
        const agents = await get<ServerAgent[]>("/agents");
        const working = agents.filter((a) => a.status === "working").length;
        if (working > maxWorking) {
          maxWorking = working;
          note(`${working} agents working at once`);
        }
        // Screenshots once each: re-taking them every loop kept a starved UI busy.
        if (working >= 3 && !taken.has("04-alice-team-agents-working")) {
          await ap.getByTestId("sidebar-tab-team").click();
          await shot(ap, "04-alice-team-agents-working");
          await shot(bp, "05-bob-team-agents-working");
        }
        const [ae, be] = [(await liveState(ap)).events, (await liveState(bp)).events];
        const all = [...ae.map((e) => ["alice", e] as const), ...be.map((e) => ["bob", e] as const)];
        if (all.some(([, e]) => e.data.type === "team.message") && !taken.has("06-alice-team-message")) {
          await ap.getByTestId("sidebar-tab-team").click();
          await shot(ap, "06-alice-team-message");
        }
        const retry = all.find(([, e]) => e.data.type === "model.retrying");
        if (retry && !taken.has("07-timeline-rate-limit-retry")) {
          const d = retry[0] === "alice" ? alice : bob;
          await d.page.getByTestId("sidebar-tab-agents").click();
          await d.page.locator(`#select-agent-${retry[1].agentId === d.agents.agent1 ? d.agents.agent1 : d.agents.agent2}`).click();
          await d.page.waitForTimeout(500);
          await shot(d.page, "07-timeline-rate-limit-retry");
          await d.page.getByTestId("sidebar-tab-team").click();
        }
        // Alice's second session picks up the review from the Team view once it is ready.
        const review = subtasks.find((t) => /review/i.test(t.title) && t.status !== "done");
        if (review && !reviewPickedUp) {
          await ap.getByTestId("sidebar-tab-team").click();
          const row = ap.getByTestId(`team-subtask-${review.task_id}`);
          if ((await row.count()) > 0 && (await row.getAttribute("data-state")) === "ready") {
            await row.hover();
            await ap.getByTestId(`team-pickup-${review.task_id}`).click();
            await ap.getByTestId(`team-pickup-${review.task_id}-menu`).getByRole("menuitem", { name: /Agent 2/ }).click();
            reviewPickedUp = true;
            note(`alice/agent2 picked up “${review.title}” from the Team view`);
          }
        }
        const allDone = subtasks.length > 0 && subtasks.every((t) => t.status === "done");
        const busy = agents.some((a) => a.status === "working" || a.status === "waiting_approval");
        const pendingApproval = all.some(([, e]) => e.data.type === "approval.requested" && !all.some(([, x]) => x.data.type === "approval.decided" && x.data["approvalId"] === e.data["approvalId"]));
        if (allDone) {
          note("all subtasks done");
          break;
        }
        quietSince = busy || pendingApproval ? null : (quietSince ?? Date.now());
        if (quietSince && Date.now() - quietSince > 120_000) {
          note("no agent has worked for 2 minutes; stopping the observation");
          break;
        }
        await ap.waitForTimeout(5_000);
      }

      // ---- Live agent edits, both directions, on purpose: each agent adds one comment line to
      // src/orders.ts while the other person has it open. On different lines (Alice's at the end,
      // Bob's at the top): the first edit is in Bob's buffer but not on his disk, so two agents
      // changing the same lines is a conflict, which the shared document never merges.
      const liveEditFrom = async (writer: Device, viewer: Device, ownerPattern: RegExp, line: string, where: "end" | "top") => {
        await openShared(viewer, "src", "orders.ts");
        const place = where === "end" ? "Append exactly this line at the very end of src/orders.ts" : "Insert exactly this line as the very first line of src/orders.ts";
        await startFromComposer(writer, "agent1", `Live edit check (${writer.name})`, `${place} with write_file, keeping everything else in the file exactly as it is: ${line}\nDo not change any other file. Then reply with one sentence.`, 0);
        const until = Date.now() + 6 * 60_000;
        const edit = viewer.page.getByTestId("editor-agent-edit");
        let seen = "";
        while (Date.now() < until) {
          await answerApprovals();
          if ((await edit.count()) > 0) {
            seen = (await edit.first().textContent()) ?? "";
            if (ownerPattern.test(seen)) break;
          }
          await viewer.page.waitForTimeout(1_000);
        }
        note(`${viewer.name} saw: ${seen || "(no live agent edit)"}`);
        // Monaco renders only the visible lines: bring the edited line into view.
        await viewer.page.locator(".monaco-editor textarea").first().focus();
        await viewer.page.keyboard.press(where === "end" ? "Control+End" : "Control+Home");
        await shot(viewer.page, `11-${viewer.name}-sees-${writer.name}s-agent-live`);
        expect.soft(seen, `${viewer.name}'s editor shows ${writer.name}'s agent's edit live, attributed`).toMatch(ownerPattern);
        await expect.soft(viewer.page.locator(".monaco-editor .view-lines")).toContainText(line, { timeout: 30_000 });
      };
      await liveEditFrom(alice, bob, /Alice.*'s agent ‘Agent 1’/, "// Checked by Alice's agent", "end");
      await liveEditFrom(bob, alice, /Bob.*'s agent ‘Agent 1’/, "// Checked by Bob's agent", "top");
      report["liveEdits"] = liveEdits;

      for (const d of devices) {
        await d.page.getByTestId("sidebar-tab-team").click();
        await d.page.waitForTimeout(1_500);
        await shot(d.page, `08-${d.name}-team-final`);
        await d.page.getByTestId("sidebar-tab-agents").click();
        await d.page.locator(`#select-agent-${d.agents.agent1}`).click();
        await d.page.waitForTimeout(500);
        await shot(d.page, `09-${d.name}-agent1-timeline-final`);
      }

      // ---- 4. Evidence.
      const tasks = await get<Task[]>("/tasks?limit=200");
      const runs = await get<Run[]>("/agent-runs?limit=200");
      const agents = await get<ServerAgent[]>("/agents");
      const messages = await get<unknown[]>(`/messages?work_task_id=${workItem!.task_id}`);
      const name = (id: string) => {
        const a = agents.find((x) => x.agent_id === id);
        return a ? `${a.owner.display_name}/${a.name}` : id;
      };
      const title = (id: string) => tasks.find((t) => t.task_id === id)?.title ?? id;
      report["workItem"] = workItem;
      report["subtasks"] = subtasks;
      report["runs"] = runs.map((r) => ({ ...r, agent: name(r.agent_id), task: title(r.task_id) }));
      report["messages"] = messages;
      for (const d of devices) {
        const { events, thoughts } = await liveState(d.page);
        const usage = await bridge<{ summary: unknown }>(d.page, "cost.getUsageSummary", {});
        report[d.name] = {
          usage: usage.summary,
          events: events.map((e) => ({ ...e, data: Object.fromEntries(Object.entries(e.data).map(([k, v]) => [k, typeof v === "string" ? v.slice(0, 1_500) : v])) })),
          thoughtsTail: Object.fromEntries(Object.entries(thoughts).map(([k, v]) => [k, v.slice(-1_500)])),
          files: listFiles(d.dir),
          npmTest: npmTest(d.dir),
        };
      }
      // Slice 7: code between devices. What each device received, and whether the teammate's
      // bytes are on its disk (the latest changeset of a file, applied or already there, not
      // changed again on that device afterwards).
      type ChangesFile = { path: string; outcome: string; reason?: string };
      const changesets = (await get<Array<{ changeset_id: string; task_id: string; created_at: string }>>("/changesets?limit=200")).sort((x, y) => x.created_at.localeCompare(y.created_at));
      const contents: Record<string, Array<{ path: string; op: string; after_text: string | null }>> = {};
      for (const c of changesets) contents[c.changeset_id] = ((await observe(route(`/changesets/${c.changeset_id}`))).json.data?.files ?? []) as Array<{ path: string; op: string; after_text: string | null }>;
      const latestFor = (path: string): string | undefined => [...changesets].reverse().find((c) => contents[c.changeset_id]!.some((f) => f.path === path))?.changeset_id;
      const codeChecks: Array<Record<string, unknown>> = [];
      for (const d of devices) {
        const events = (await liveState(d.page)).events.filter((e) => e.data.type === "team.changes");
        for (const e of events.filter((x) => x.data["direction"] === "received")) {
          const id = e.data["changesetId"] as string | null;
          for (const f of (e.data["files"] as ChangesFile[]) ?? []) {
            const check: Record<string, unknown> = { device: d.name, changeset: id, path: f.path, outcome: f.outcome, reason: f.reason ?? null };
            const file = id ? contents[id]?.find((x) => x.path === f.path) : undefined;
            const changedLaterHere = events.some((x) => x.data["direction"] === "shared" && x.at > e.at && ((x.data["files"] as ChangesFile[]) ?? []).some((y) => y.path === f.path));
            if (id && file && file.after_text !== null && latestFor(f.path) === id && (f.outcome === "applied" || f.outcome === "already") && !changedLaterHere) {
              const onDisk = existsSync(join(d.dir, f.path)) ? readFileSync(join(d.dir, f.path), "utf8") : null;
              check["byteEqual"] = onDisk === file.after_text;
              expect.soft(onDisk, `${f.path} on ${d.name}'s disk equals the teammate's shared version`).toBe(file.after_text);
            }
            expect.soft(["sha_mismatch", "unsafe_path", "link", "malformed"], `${f.path} on ${d.name} was refused for integrity`).not.toContain(f.reason ?? "");
            codeChecks.push(check);
          }
          expect.soft(id !== null || !String(e.data["message"]).includes("could not be downloaded"), `a changeset could not be downloaded on ${d.name}`).toBe(true);
        }
      }
      report["changesets"] = changesets;
      report["codeChecks"] = codeChecks;
      note(`changesets: ${changesets.length}; files received: ${codeChecks.length}; byte-equal checks: ${codeChecks.filter((c) => c["byteEqual"] === true).length}/${codeChecks.filter((c) => "byteEqual" in c).length}`);
      report["notes"] = notes;
      report["endedAt"] = new Date().toISOString();
      const serialized = redact(JSON.stringify(report, null, 2));
      if (SHOTS) {
        await mkdir(SHOTS, { recursive: true });
        await writeFile(join(SHOTS, "report.json"), serialized);
      }
      for (const d of devices) {
        const u = (report[d.name] as { usage: { totalPromptTokens: number; totalCompletionTokens: number } }).usage;
        note(`${d.name}: ${u.totalPromptTokens} prompt + ${u.totalCompletionTokens} completion tokens`);
      }

      // ---- 5. Invariants that must hold with real models too.
      // The key never shows up in anything the app sent to the renderer.
      for (const key of SECRETS) expect(JSON.stringify(report).includes(key)).toBe(false);
      // Order: no subtask run started before what it waits on was done.
      const deps = await get<Array<{ source_task_id: string; target_task_id: string }>>("/dependencies");
      for (const dep of deps) {
        const upstreamDone = tasks.find((t) => t.task_id === dep.target_task_id)?.completed_at;
        for (const r of runs.filter((x) => x.task_id === dep.source_task_id)) {
          expect.soft(upstreamDone !== null && upstreamDone !== undefined && Date.parse(r.started_at) >= Date.parse(upstreamDone), `${title(r.task_id)} started after ${title(dep.target_task_id)}`).toBe(true);
        }
      }
      // The work got done.
      expect(subtasks.length).toBeGreaterThan(0);
      expect(subtasks.filter((t) => t.status !== "done").map((t) => `${t.title}: ${t.status}`), "every subtask done").toEqual([]);
    } finally {
      // A run that stopped early still leaves its evidence (events, thoughts, usage, files).
      if (SHOTS && !existsSync(join(SHOTS, "report.json"))) {
        try {
          for (const d of devices) {
            const { events, thoughts } = await liveState(d.page);
            const usage = await bridge<{ summary: unknown }>(d.page, "cost.getUsageSummary", {}).catch(() => null);
            report[d.name] = { usage: usage?.summary, events, thoughtsTail: Object.fromEntries(Object.entries(thoughts).map(([k, v]) => [k, v.slice(-1_500)])), files: listFiles(d.dir) };
          }
          report["notes"] = notes;
          report["partial"] = true;
          await mkdir(SHOTS, { recursive: true });
          await writeFile(join(SHOTS, "report.json"), redact(JSON.stringify(report, null, 2)));
        } catch (error) {
          console.log(`[liveTeam] could not save the partial report: ${(error as Error).message}`);
        }
      }
      for (const d of devices) await d.launched.app.close();
      // The key must not have been written into either device's data folder or checkout.
      try {
        for (const d of devices) {
          for (const root of [d.launched.userDataDir, d.dir]) for (const key of SECRETS) expect(filesContaining(root, key), `a key found under ${root}`).toEqual([]);
        }
      } finally {
        for (const d of devices) await d.launched.close();
      }
    }
  });
});
