import { test, expect, type Locator, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTempUserDataDir, launchApp, type LaunchedApp } from "./helpers/launchApp";
import { seedWorkspaceInDb } from "./helpers/seedWorkspace";
import { cleanupProjectDirs, createProjectDir, resetProjectDirs } from "./helpers/projectDir";
import { trackTempDir } from "./helpers/tempCleanup";
import { ALICE, BACKEND_ENABLED, BOB, addMemberFromDialog, signInProgrammatically, signInThroughUi, startApi, type ApiProcess, type Participant } from "./helpers/backend";

/**
 * Website parity, the acceptance spec (docs/plans/website-parity.md, Phase 3): the website's IDE
 * demo, chapter by chapter, in the real app. Two app instances (two members, two checkouts, the
 * local backend, one linked shared project), driven with real actions; every chapter asserts what
 * is on screen and saves one screenshot, to compare with the website's frame of that chapter
 * (E:\conflux-tools\parity: capture-reference.mjs and compose.py).
 *
 * The cast. Bob is "you" (the website's Maya): every screenshot is his window. Alice is the
 * teammate whose agent works on her machine (the website's Priya; she also plays Jonas in 05).
 * Agents run on the deterministic mock model ("Write <file>" writes that file), so:
 *  - Both devices ask before an agent writes (the project policy in the app, ASK_USER on write_file):
 *    an agent stays Working until the spec approves the write, like a model still thinking.
 *    (Bob's agent, woken when #1 is done, waits for his approval until 06: in 04 the status bar
 *    is about Alice's #1, as on the website, where Maya's agent has not started yet.)
 *  - Each checkout's typecheck and test scripts wait while a hold file outside the checkout
 *    exists: an agent stays Verifying, holding its claims, until the spec lets the checks pass.
 *    The checks really run (npm run typecheck, npm test); only their duration is controlled.
 *
 * The plan ("Orders API"):          #1 Write orders.ts        urgent, Alice's agent
 *                                    #2 Write client.ts        Alice's agent (05: the conflict)
 *                                    #3 Write orders.test.ts   waits on #1, Bob's agent
 *                                    #4 Write README.md        high, Alice's agent ("picked up next")
 * #2 and #4 are assigned to Alice's agent so Bob's keep-working agent has nothing to take but #3,
 * which waits on #1 (the website's "Write tests · Maya is waiting on #1").
 *
 * Every chapter runs: its assertions are the acceptance criteria and must not be weakened to
 * pass. The steps they need for later chapters
 * run from whichever test comes first (`ensure*`), so 03 runs on its own today.
 *
 * Needs CONFLUX_E2E_BACKEND=1 (pnpm infra:up + db:migrate). Screenshots go to
 * CONFLUX_PARITY_OUT (default %TEMP%\cx\parity\chapter-N-app.png). The two instances are named
 * from CONFLUX_E2E_INSTANCE (letters and digits kept; default "parity") + "alice" / "bob".
 */
const PORT = Number(process.env["CONFLUX_PARITY_API_PORT"] ?? 4139);
const SERVER = { timeout: 90_000 };
/** Setup steps that wait on agent runs and their checks (npm start-up is slow on a loaded machine; the app allows 60 s per check). */
const RUN = { timeout: 300_000 };
const OUT = process.env["CONFLUX_PARITY_OUT"] ?? join(tmpdir(), "cx", "parity");
const PREFIX = (process.env["CONFLUX_E2E_INSTANCE"] ?? "parity").toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 11) || "parity";

/** The website's toast tones (`--toast-tone` on the card; IdeDemo.tsx TONE: info is the amber Clock3, warn the rose GitMerge). */
const TONE = { info: "#e8a33d", success: "#49b37c", warn: "#e06c75", agent: "#b180d7" } as const;

const SEED: Record<string, string> = {
  "orders.ts": [
    "import { db } from './db';",
    "import type { Order } from './types';",
    "",
    "export async function getOrders(userId: string) {",
    "  const rows = await db.query(sqlOrders, [userId]);",
    "  return rows.map((r: any) => toOrder(r));",
    "}",
    "",
    "export async function getOrder(id: string) {",
    "  const rows = await db.query(sqlOrder, [id]);",
    "  if (!rows.length) throw new Error('not found');",
    "  return toOrder(rows[0]);",
    "}",
    "",
  ].join("\n"),
  "client.ts": [
    "import { request } from './http';",
    "",
    "export const client = {",
    "  baseUrl: process.env.API_URL ?? '/api',",
    "  timeoutMs: 8_000,",
    "};",
    "",
    "export async function call<T>(path: string): Promise<T> {",
    "  const res = await request(client.baseUrl + path);",
    "  return res.json() as Promise<T>;",
    "}",
    "",
  ].join("\n"),
  "db.ts": "export const db = { query: async (_sql: string, _args: unknown[]) => [] as any[] };\n",
  "README.md": "# shop-api\n\nThe orders API.\n",
};
/** Bob's own edit to client.ts in 05 (line 5, the website's "slow staging" line). */
const BOBS_CLIENT = SEED["client.ts"]!.replace("  timeoutMs: 8_000,", "  timeoutMs: 15_000, // slow staging");

/** Waits while the hold file exists (at most 3 minutes), then passes. Lives outside the checkouts. */
const HOLD_SCRIPT = `const { existsSync } = require("node:fs");
const hold = process.argv[2];
const started = Date.now();
(function tick() {
  if (!existsSync(hold) || Date.now() - started > 180000) { console.log(process.argv[3] + ": ok"); process.exit(0); }
  setTimeout(tick, 100);
})();
`;

type Device = { name: "alice" | "bob"; launched: LaunchedApp; page: Page; dir: string; env: Record<string, string>; hold: string };

// ------------------------------------------------------------------------------------ helpers

async function shot(page: Page, name: string): Promise<void> {
  await mkdir(OUT, { recursive: true });
  await page.mouse.move(-1, -1);
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(OUT, `${name}.png`) });
}

/** Opens a top-level file from the explorer and waits until it is a shared buffer. */
async function openShared(page: Page, name: string): Promise<void> {
  await page.getByTestId("sidebar-tab-files").click();
  await page.getByRole("treeitem", { name: new RegExp(`^${name.replace(/\./g, "\\.")}`) }).click();
  await expect(page.getByTestId(`editor-tab-${name}`)).toBeVisible(SERVER);
  await expect(page.getByTestId("collab-status")).toHaveText("Live · shared", SERVER);
}

function treeItem(page: Page, name: string): Locator {
  return page.getByRole("treeitem", { name: new RegExp(`^${name.replace(/\./g, "\\.")}`) });
}

/**
 * Records, in the page, what appears only briefly: the editor's live layer (typing reveal, line
 * glow, agent pointer) and every toast (text, sonner type, tone colour), with a timestamp. Lets a
 * chapter assert a toast that was raised while an earlier chapter's step was running.
 */
async function installRecorder(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as { __parity?: unknown };
    if (w.__parity) return;
    const rec = {
      toasts: [] as Array<{ at: number; type: string | null; tone: string; text: string }>,
      notes: [] as Array<{ at: number; taskId: string; text: string; color: string }>,
      statusBar: [] as string[],
      /** Explorer arrived chips ("↓ A" shows for about 3.2 s): the file's row and the chip's text. */
      arrivedChips: [] as Array<{ at: number; row: string; text: string }>,
      /** What `team:changed` brought (for a failure's report): event types and verified tasks. */
      teamChanged: [] as Array<{ at: number; eventTypes: string[]; verified: unknown }>,
      seen: {} as Record<string, number>,
      gutterBar: "",
    };
    w.__parity = rec;
    const WATCH: Record<string, string> = {
      reveal: ".agent-reveal-hidden",
      glow: ".agent-edit-line[class*='agent-glow-']",
      gutter: ".agent-edit-gutter",
      pointer: '[data-testid="remote-cursor"][data-kind="agent"] .remote-cursor-pointer',
      bot: '[data-testid="remote-cursor"][data-kind="agent"] .remote-cursor-bot',
    };
    const scan = (): void => {
      for (const [key, selector] of Object.entries(WATCH)) if (!rec.seen[key] && document.querySelector(selector)) rec.seen[key] = Date.now();
      const gutter = rec.gutterBar ? null : document.querySelector(".agent-edit-gutter");
      if (gutter) rec.gutterBar = getComputedStyle(gutter, "::after").width;
      // The status bar's verify item ("✓ #1 verified" shows for a few seconds).
      const badge = document.getElementById("verification-badge-btn");
      const said = (badge?.textContent ?? "").replace(/\s+/g, " ").trim();
      if (said && rec.statusBar[rec.statusBar.length - 1] !== said) rec.statusBar.push(said);
      document.querySelectorAll<HTMLElement>('[data-testid="explorer-arrived-chip"]').forEach((el) => {
        const row = (el.closest('[role="treeitem"]')?.getAttribute("aria-label") ?? el.closest('[role="treeitem"]')?.textContent ?? "").trim();
        const text = (el.textContent ?? "").replace(/\s+/g, " ").trim();
        if (!rec.arrivedChips.some((c) => c.row === row && c.text === text)) rec.arrivedChips.push({ at: Date.now(), row, text });
      });
      // PLAN notes ("· picked up next" shows for about 3 s): which card, what text, its colour.
      document.querySelectorAll<HTMLElement>('[data-testid="plan-task-note"]').forEach((el) => {
        const text = (el.textContent ?? "").replace(/\s+/g, " ").trim();
        const card = el.closest<HTMLElement>('[data-testid^="plan-task-task_"]');
        const taskId = card ? (card.getAttribute("data-testid") ?? "").slice("plan-task-".length) : "";
        if (text && !rec.notes.some((n) => n.taskId === taskId && n.text === text)) rec.notes.push({ at: Date.now(), taskId, text, color: getComputedStyle(el).color });
      });
      document.querySelectorAll<HTMLElement>("[data-sonner-toast]").forEach((el) => {
        const text = (el.textContent ?? "").replace(/\s+/g, " ").trim();
        const node = el as HTMLElement & { __parityText?: string };
        if (!text || node.__parityText === text) return;
        node.__parityText = text;
        rec.toasts.push({ at: Date.now(), type: el.getAttribute("data-type"), tone: getComputedStyle(el).getPropertyValue("--toast-tone").trim().toLowerCase(), text });
      });
    };
    const bridge = (window as unknown as { conflux?: { events?: { onTeamChanged?: (cb: (p: { eventTypes: string[]; verified?: unknown }) => void) => unknown } } }).conflux;
    bridge?.events?.onTeamChanged?.((p) => rec.teamChanged.push({ at: Date.now(), eventTypes: p.eventTypes, verified: p.verified ?? null }));
    new MutationObserver(scan).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["class"] });
    scan();
  });
}

type Recorded = {
  toasts: Array<{ at: number; type: string | null; tone: string; text: string }>;
  notes: Array<{ at: number; taskId: string; text: string; color: string }>;
  statusBar: string[];
  arrivedChips: Array<{ at: number; row: string; text: string }>;
  teamChanged: Array<{ at: number; eventTypes: string[]; verified: unknown }>;
  seen: Record<string, number>;
  gutterBar: string;
};
const recorded = (page: Page): Promise<Recorded> => page.evaluate(() => (window as unknown as { __parity: Recorded }).__parity);

/** A toast in the website's style: the 310 px card, its tone, at the bottom right of the editor column. */
async function expectWebsiteToast(page: Page, toast: { title: RegExp; body?: RegExp; tone: keyof typeof TONE }): Promise<Locator> {
  // Matched on the card's title and description (not the card's whole text), so anchored patterns hold.
  const card = page.locator("[data-sonner-toast]").filter({ has: page.locator("[data-title]", { hasText: toast.title }) });
  await expect(card).toBeVisible(SERVER);
  // Pointing at a toast keeps it up (as for a person reading it), so it is measured, not lost.
  await card.hover();
  if (toast.body) await expect(card.locator("[data-description]")).toContainText(toast.body);
  await expect(card).toHaveClass(/toast-card/);
  expect(await card.evaluate((el) => getComputedStyle(el).getPropertyValue("--toast-tone").trim().toLowerCase())).toBe(TONE[toast.tone]);
  const box = (await card.boundingBox())!;
  expect(Math.round(box.width)).toBe(310);
  const column = await page.locator("[data-editor-column]").boundingBox();
  if (column) {
    expect(box.x + box.width).toBeLessThanOrEqual(column.x + column.width);
    expect(box.y + box.height).toBeLessThanOrEqual(column.y + column.height);
  }
  return card;
}

/** A recorded toast (it may have come and gone during an earlier step). */
async function expectRecordedToast(page: Page, title: RegExp, tone: keyof typeof TONE): Promise<string> {
  let text = "";
  await expect
    .poll(async () => {
      const hit = (await recorded(page)).toasts.find((t) => title.test(t.text));
      text = hit ? hit.text : "";
      return hit ? hit.tone : null;
    }, SERVER)
    .toBe(TONE[tone]);
  return text;
}

/** The PLAN card of a task in the TEAM tab of the right panel (the work item chosen when there are several). */
/** The PLAN and TEAM panel in the right bar (opened from the Team menu when the bar is closed). */
async function showTeam(page: Page): Promise<void> {
  const tab = page.getByTestId("aux-tab-team");
  if (await tab.isVisible()) await tab.click();
  else {
    await page.getByTestId("titlebar-team-menu").click();
    await page.getByTestId("team-menu-plan").click();
  }
  await expect(tab).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("plan-section")).toBeVisible(SERVER);
}

async function planCard(page: Page, workId: string, taskId: string): Promise<Locator> {
  await showTeam(page);
  const switcher = page.getByTestId("plan-switcher");
  if (await switcher.isVisible()) {
    const card = page.getByTestId(`plan-task-${taskId}`);
    if (!(await card.isVisible())) {
      await switcher.click();
      await page.getByTestId(`plan-switch-${workId}`).click();
    }
  }
  return page.getByTestId(`plan-task-${taskId}`);
}

async function setHold(d: Device, on: boolean): Promise<void> {
  if (on) await writeFile(d.hold, "hold\n");
  else await rm(d.hold, { force: true });
}

/** Starts the device's first agent with "When done, take the next ready task" (keep working). */
async function startKeepWorking(page: Page, title: string, max: number): Promise<void> {
  await page.getByTestId("sidebar-tab-agents").click();
  await page.locator("#agent-task-title").fill(title);
  await page.locator("#agent-details-btn").click();
  const keepWorking = page.locator("#agent-keep-working");
  await expect(keepWorking).toBeEnabled();
  if ((await keepWorking.getAttribute("data-state")) !== "checked") await keepWorking.click();
  await expect(keepWorking).toHaveAttribute("data-state", "checked");
  await page.locator("#agent-keep-working-max").fill(String(max));
  await page.locator("#agent-start-btn").click();
}

/** Alice approves her agent's write of `file` (her checkout asks before agent writes). */
async function approveWrite(page: Page, file: string): Promise<void> {
  await page.getByTestId("sidebar-tab-agents").click();
  await expect(page.locator("#agent-approval-card")).toBeVisible(SERVER);
  await expect(page.locator("#agent-active-file")).toContainText(file, SERVER);
  await page.locator("#agent-approve-btn").click();
  await expect(page.locator("#agent-approval-card")).toBeHidden(SERVER);
}

/**
 * Bob receives a teammate's finished changes the way the app offers them: automatically once
 * allowed ("Receive <Name>'s finished changes automatically?", asked once per project), or with
 * Apply on the "N files ready from <Name>'s machine" toast. Either way, a click by Bob.
 */
async function receiveChanges(page: Page): Promise<void> {
  const allow = page.getByTestId("team-autoreceive-allow");
  const ready = page.locator("[data-sonner-toast]").filter({ hasText: /ready from .*'s machine/ });
  const arrived = page.locator("[data-sonner-toast]").filter({ hasText: /arrived from .*'s machine|was kept safe/ });
  await expect(allow.or(ready).or(arrived).first()).toBeVisible(SERVER);
  if (await allow.isVisible()) await allow.click();
  else if (await ready.isVisible()) await ready.getByRole("button", { name: "Apply" }).click();
}

// --------------------------------------------------------------------------------------- spec

test.describe.serial("website parity: the IDE demo's six chapters in the app (two instances)", () => {
  test.skip(!BACKEND_ENABLED, "requires the local backend stack (set CONFLUX_E2E_BACKEND=1)");
  test.use({ actionTimeout: 30_000 });

  let api: ApiProcess;
  let observer: Participant;
  let alice: Device;
  let bob: Device;
  const devices: Device[] = [];
  let projectId = "";
  let workId = "";
  let aliceId = "";
  let bobId = "";
  const task: Record<1 | 2 | 3 | 4, string> = { 1: "", 2: "", 3: "", 4: "" };
  let aliceAgent = "";
  let bobAgent = "";
  const route = (suffix: string): string => `/projects/${projectId}${suffix}`;
  /** Alice's REST session for setup and checks; its access token is short-lived, so a 401 signs in again (5xx: tried again). */
  const call = async (method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<{ status: number; json: any }> => {
    let res = await observer.request(method, path, body, headers);
    // A busy local server can answer "unavailable" for a moment (its database connections are
    // recycled): the spec's own setup calls try again a few times.
    for (let attempt = 0; attempt < 5 && (res.status === 401 || res.status >= 500); attempt++) {
      if (res.status === 401) observer = await signInProgrammatically(api.url, ALICE);
      else await new Promise((resolve) => setTimeout(resolve, 1_000));
      res = await observer.request(method, path, body, headers);
    }
    return res;
  };
  /** A task's server status; a failed request reads "http <code>" so polls retry through a server hiccup. */
  const taskStatus = async (id: string): Promise<string> => {
    const res = await call("GET", route(`/tasks/${id}`));
    return res.status === 200 ? (res.json.data as { status: string }).status : `http ${res.status}`;
  };

  test.beforeAll(async () => {
    test.setTimeout(900_000);
    resetProjectDirs();
    api = await startApi(PORT);
    const holds = trackTempDir(await mkdtemp(join(tmpdir(), "conflux-e2e-parity-holds-")));
    const holdScript = join(holds, "hold.js").split("\\").join("/");
    await writeFile(holdScript, HOLD_SCRIPT);

    const launch = async (name: "alice" | "bob"): Promise<Device> => {
      const dataDir = await createTempUserDataDir();
      const dir = await createProjectDir();
      const hold = join(holds, `${name}.hold`).split("\\").join("/");
      for (const [path, content] of Object.entries(SEED)) await writeFile(join(dir, path), content);
      await writeFile(
        join(dir, "package.json"),
        `${JSON.stringify({ name: "shop-api", private: true, scripts: { typecheck: `node ${holdScript} ${hold} typecheck`, test: `node ${holdScript} ${hold} tests` } }, null, 2)}\n`,
      );
      const git = (...args: string[]): void => {
        execFileSync("git", ["-c", "user.name=Seed", "-c", "user.email=seed@conflux.local", ...args], { cwd: dir, stdio: "ignore" });
      };
      git("init", "-q", "-b", "main");
      git("add", ".");
      git("commit", "-q", "-m", "Seed shop-api");
      await seedWorkspaceInDb(dataDir, { localPath: dir, workspaceName: "shop-api", gitRoot: dir });
      // Agents ask before they write (the spec's way to keep one Working): the project policy as
      // a person saves it in the app (its trusted store in the app's data, not a file in the
      // checkout, so the Explorer shows only the project's own files).
      const db = new DatabaseSync(join(dataDir, "db", "conflux.sqlite"));
      const workspaceId = (db.prepare("SELECT workspace_id FROM project_workspaces LIMIT 1").get() as { workspace_id: string }).workspace_id;
      db.close();
      await mkdir(join(dataDir, "policies"), { recursive: true });
      await writeFile(
        join(dataDir, "policies", `${createHash("sha256").update(workspaceId).digest("hex")}.json`),
        JSON.stringify({
          version: "1.0.0",
          updatedAt: 0,
          rules: [{ ruleId: "parity-approval", name: "Approve writes", scope: "project", toolPattern: "write_file", effect: "ASK_USER", riskClass: "high" }],
        }),
      );
      const env = { CONFLUX_E2E_INSTANCE: `${PREFIX}${name}`.slice(0, 16) };
      const launched = await launchApp([], dataDir, env);
      const page = await launched.app.firstWindow();
      const d: Device = { name, launched, page, dir, env, hold };
      devices.push(d);
      return d;
    };
    alice = await launch("alice");
    bob = await launch("bob");
    const ap = alice.page;
    const bp = bob.page;
    await signInThroughUi(alice.launched.app, alice.launched.userDataDir, ap, api.url, ALICE, alice.env);
    await signInThroughUi(bob.launched.app, bob.launched.userDataDir, bp, api.url, BOB, bob.env);
    observer = await signInProgrammatically(api.url, ALICE);
    aliceId = observer.userId;
    bobId = (await signInProgrammatically(api.url, BOB)).userId;

    // ---- The shared project: Alice creates it, adds Bob; each links their own checkout.
    const projectName = `shop-api ${Date.now()}`;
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
    projectId = ((await call("GET", "/projects")).json.data as Array<{ project_id: string; name: string }>).find((p) => p.name === projectName)!.project_id;
    await bp.getByTestId("sidebar-tab-team").click();
    await bp.getByTestId("team-link-menu").click();
    await bp.getByTestId(`team-link-${projectId}`).click();
    await expect(bp.getByTestId("team-connection")).toHaveAttribute("data-status", "live", SERVER);

    // ---- The plan: one work item, four subtasks; #3 waits on #1.
    const work = await call("POST", route("/tasks"), { title: "Orders API", status: "backlog" }, { "idempotency-key": `parity-${Date.now()}-w` });
    expect(work.status, JSON.stringify(work.json)).toBe(201);
    workId = work.json.data.task_id as string;
    const made = await call(
      "POST",
      route(`/tasks/${workId}/subtasks`),
      {
        subtasks: [
          { title: "Write orders.ts", priority: "urgent" },
          { title: "Write client.ts" },
          { title: "Write orders.test.ts", depends_on: [0] },
          { title: "Write README.md", priority: "high" },
        ],
      },
      { "idempotency-key": `parity-${Date.now()}-s` },
    );
    expect(made.status, JSON.stringify(made.json)).toBe(201);
    [task[1], task[2], task[3], task[4]] = (made.json.data.subtasks as Array<{ task_id: string }>).map((t) => t.task_id) as [string, string, string, string];

    await installRecorder(bp);
  });

  test.afterAll(async () => {
    test.setTimeout(180_000);
    for (const d of devices) await setHold(d, false).catch(() => undefined);
    for (const d of devices) await d.launched.close().catch(() => undefined);
    await api?.stop();
    await cleanupProjectDirs();
  });

  /** Alice's agent takes #1 (keep working) and waits for her approval to write orders.ts: Working. */
  const ensureAliceOnFirstTask = async (): Promise<void> => {
    if (aliceAgent) return;
    const ap = alice.page;
    await setHold(alice, false);
    await startKeepWorking(ap, "Check the plan", 3);
    // Her first task is done (checks pass), then she takes #1 and asks before writing orders.ts.
    await expect(ap.locator("#agent-approval-card")).toBeVisible(RUN);
    await expect(ap.locator("#agent-active-file")).toContainText("orders.ts", SERVER);
    // Taken: any real status but "ready" (a failed request reads "http <code>" and is polled again).
    await expect.poll(() => taskStatus(task[1]), SERVER).toMatch(/^(?!ready$)(?!http )\w+$/);
    const agents = (await call("GET", route("/agents"))).json.data as Array<{ agent_id: string; name: string; owner: { user_id: string } }>;
    aliceAgent = agents.find((a) => a.owner.user_id === aliceId)!.agent_id;
    // #2 and #4 are for Alice's agent; Bob's agent only gets #3.
    for (const id of [task[2], task[4]]) {
      const r = await call("PATCH", route(`/tasks/${id}`), { assignee: { type: "agent", id: aliceAgent } });
      expect(r.status, JSON.stringify(r.json)).toBe(200);
    }
  };

  /** Bob's agent keeps working: nothing it may take is ready, so it waits on #1. Its checks then hold. */
  const ensureBobWaiting = async (): Promise<void> => {
    if (bobAgent) return;
    await ensureAliceOnFirstTask();
    const bp = bob.page;
    await setHold(bob, false);
    await startKeepWorking(bp, "Check the plan", 1);
    await expect(bp.locator("#agent-timeline")).toContainText("is waiting for", RUN);
    await setHold(bob, true);
    const agents = (await call("GET", route("/agents"))).json.data as Array<{ agent_id: string; owner: { user_id: string } }>;
    bobAgent = agents.find((a) => a.owner.user_id === bobId)!.agent_id;
  };

  /** Alice approves the write of orders.ts; her checks then hold, so she stays Verifying with the claim. */
  let firstWriteApproved = false;
  const ensureFirstWrite = async (): Promise<void> => {
    if (firstWriteApproved) return;
    await ensureAliceOnFirstTask();
    await setHold(alice, true);
    await approveWrite(alice.page, "orders.ts");
    firstWriteApproved = true;
  };

  /** Alice's checks pass: #1 is done (Bob's agent wakes and takes #3; Alice's takes #4). */
  let firstTaskDone = false;
  const ensureFirstTaskDone = async (): Promise<void> => {
    if (firstTaskDone) return;
    await ensureBobWaiting();
    await ensureFirstWrite();
    await setHold(alice, false);
    // Her checks run now (npm start-up on a loaded machine): the same allowance as the runs.
    await expect.poll(() => taskStatus(task[1]), RUN).toBe("done");
    firstTaskDone = true;
  };

  // ------------------------------------------------------------------------------- 01

  test("01 Plan together: the PLAN cards, x/n done, all Ready, an idle agent ready for work", async () => {
    test.setTimeout(300_000);
    const bp = bob.page;
    // Bob's agent has done one small thing ("Check the plan", nothing to write): it is known to
    // the team and idle. (The crew lists agents the server knows; an agent that never ran is not.)
    await bp.getByTestId("sidebar-tab-agents").click();
    await bp.locator("#agent-task-title").fill("Check the plan");
    await bp.locator("#agent-start-btn").click();
    await expect(bp.locator("#agent-timeline")).toContainText("Run completed", RUN);
    await expect(bp.locator("#agent-task-title")).toBeVisible(SERVER);
    await planCard(bp, workId, task[1]);
    await expect(bp.getByTestId("plan-progress")).toHaveText("0/4 done", SERVER);
    expect(await bp.getByTestId("plan-progress").evaluate((el) => getComputedStyle(el).fontFamily)).toMatch(/JetBrains Mono/);
    const titles = ["Write orders.ts", "Write client.ts", "Write orders.test.ts", "Write README.md"];
    for (const n of [1, 2, 3, 4] as const) {
      const card = await planCard(bp, workId, task[n]);
      await expect(card).toHaveAttribute("data-n", String(n), SERVER);
      await expect(card.getByTestId("plan-task-n")).toHaveText(`#${n}`);
      await expect(card.getByTestId("plan-task-title")).toHaveText(titles[n - 1]!);
      // Every task reads Ready, #3 too: it waits on #1, but no agent waits to take it yet (as on
      // the website; "Waiting · waits on #1" comes in 02, when Bob's agent waits for it).
      await expect(card.getByTestId("plan-task-status")).toHaveAttribute("data-tone", "ready");
      await expect(card.getByTestId("plan-task-status")).toHaveText("Ready");
      await expect(card.getByTestId("plan-task-note")).toHaveCount(0);
    }
    // "+" in the PLAN header offers new work.
    await bp.getByTestId("plan-add-btn").click();
    await expect(bp.getByTestId("plan-add-menu")).toBeVisible();
    await bp.keyboard.press("Escape");
    // TEAM: both online, Bob last, his agent idle and ready for work.
    await expect(bp.getByTestId("crew-online")).toContainText("2 online", SERVER);
    const people = bp.locator('[data-testid^="crew-person-"]');
    await expect(people).toHaveCount(2);
    await expect(people.last()).toHaveAttribute("data-testid", `crew-person-${bobId}`);
    await expect(people.last()).toContainText("(you)");
    await expect(people.last().getByTestId("crew-meta")).toHaveText("This machine");
    const bobsAgent = people.last().locator('[data-testid^="crew-agent-"]').first();
    await expect(bobsAgent).toContainText("Ready for work", SERVER);
    await expect(bobsAgent).toHaveAttribute("data-tone", "idle");
    await expect(bobsAgent.getByTestId("crew-agent-status")).toHaveText("Idle");
    // The website's frame: explorer, orders.ts open, PLAN and TEAM on the right.
    await openShared(bp, "orders.ts");
    await showTeam(bp);
    await shot(bp, "chapter-1-app");
  });

  // ------------------------------------------------------------------------------- 02

  test("02 Claim files: Working with an agent line, Waiting on #1 for Bob's agent", async () => {
    test.setTimeout(600_000);
    await ensureBobWaiting();
    const bp = bob.page;
    // #1: Alice's agent is on it (waiting for her approval to write: Working, pulsing).
    const first = await planCard(bp, workId, task[1]);
    await expect(first).toHaveAttribute("data-tone", "working", SERVER);
    const chip = first.getByTestId("plan-task-status");
    await expect(chip).toHaveText("Working");
    await expect(chip.locator(".status-chip-ring")).toHaveCount(1);
    expect(await chip.evaluate((el) => getComputedStyle(el).transitionDuration)).toMatch(/0\.3s/);
    await expect(first.getByTestId("plan-task-agent")).toHaveText(/^Agent 1 · Alice\b/);
    await expect(first.getByTestId("plan-task-agent")).not.toContainText("(you)");
    // #3: Bob's agent waits on #1.
    const third = await planCard(bp, workId, task[3]);
    await expect(third).toHaveAttribute("data-tone", "waiting", SERVER);
    await expect(third.getByTestId("plan-task-status")).toHaveText("Waiting");
    await expect(third.getByTestId("plan-task-agent")).toHaveText(/^Agent 1 · Bob\b.*\(you\)$/, SERVER);
    await expect(third.getByTestId("plan-task-note")).toHaveText("· waits on #1");
    expect(await third.getByTestId("plan-task-note").evaluate((el) => getComputedStyle(el).color)).toBe("rgb(239, 177, 93)");
    // TEAM: Bob's agent says what it waits for; Alice's is working.
    const bobsLine = bp.getByTestId(`crew-agent-${bobAgent}`);
    await expect(bobsLine).toContainText("Waiting on #1 · wakes when done", SERVER);
    await expect(bobsLine).toHaveAttribute("data-tone", "waiting");
    await expect(bp.getByTestId(`crew-agent-${aliceAgent}`)).toHaveAttribute("data-tone", "working", SERVER);
    await shot(bp, "chapter-2-app");
  });

  test("02 Claim files (toast): the waiting toast, once", async () => {
    await ensureBobWaiting();
    const bp = bob.page;
    await showTeam(bp);
    const text = await expectRecordedToast(bp, /Agent 1 · Bob is waiting on #1/, "info");
    expect(text).toMatch(/It wakes up by itself when #1 is done\./);
    expect((await recorded(bp)).toasts.filter((t) => /is waiting on #1/.test(t.text))).toHaveLength(1);
    // It was raised while ensureBobWaiting ran (in 02, a few seconds ago): when it is still up, it
    // is the website's card; the recorder above has its tone either way.
    const live = bp.locator("[data-sonner-toast]").filter({ hasText: /is waiting on #1/ });
    if (await live.isVisible()) {
      try {
        await expectWebsiteToast(bp, { title: /Agent 1 · Bob is waiting on #1/, body: /It wakes up by itself when #1 is done\./, tone: "info" });
        await shot(bp, "chapter-2-toast-app");
      } catch (error) {
        // Only when it timed out just now: then the recorder's check above is the one that counts.
        if ((await live.count()) > 0) throw error;
      }
    }
  });

  // ------------------------------------------------------------------------------- 03

  test("03 Watch agents edit: typing reveal, agent pointer, line glow, follow chip", async () => {
    test.setTimeout(600_000);
    await ensureAliceOnFirstTask();
    const bp = bob.page;
    // Bob has orders.ts open (a shared buffer) while Alice's agent is about to write it.
    await openShared(bp, "orders.ts");
    await expect(bp.locator(".monaco-editor .view-lines")).toContainText("export async function getOrders", SERVER);
    const before = (await recorded(bp)).seen;
    expect(before["reveal"], "no reveal before the agent writes").toBeUndefined();

    await ensureFirstWrite();

    // The change arrives live in Bob's editor, attributed to Alice's agent.
    const lines = bp.locator(".monaco-editor .view-lines");
    await expect(lines).toContainText("Generated by CONFLUX Agent for task: Write orders.ts", SERVER);
    await expect(bp.getByTestId("editor-agent-edit")).toHaveText(/Alice.*'s agent ‘Agent 1’ changed/, SERVER);
    // The agent's pointer: the owner-coloured arrow and a filled pill with a bot, "Agent · Owner".
    const pointer = bp.locator('[data-testid="remote-cursor"][data-kind="agent"]');
    await expect(pointer).toContainText(/Agent 1\s·\sAlice/, SERVER);
    await expect(pointer.locator(".remote-cursor-pointer")).toHaveCount(1);
    await expect(pointer.locator(".remote-cursor-bot")).toHaveCount(1);
    await expect(pointer.locator(".remote-cursor-bar")).toHaveCount(0);
    await shot(bp, "chapter-3-app");
    // The typing reveal and the changed-line glow (purple wash + 3 px gutter bar) were on screen.
    await expect.poll(async () => (await recorded(bp)).seen["reveal"] ?? 0, SERVER).toBeGreaterThan(0);
    const seen = (await recorded(bp)).seen;
    expect(seen["glow"], "changed-line glow").toBeGreaterThan(0);
    expect(seen["gutter"], "gutter bar").toBeGreaterThan(0);
    expect(seen["pointer"], "agent pointer").toBeGreaterThan(0);
    expect(seen["bot"], "bot in the pill").toBeGreaterThan(0);
    expect((await recorded(bp)).gutterBar, "the gutter bar is 3 px").toBe("3px");
    // Not written to Bob's disk: only his buffer has it until the changes arrive.
    expect(await readFile(join(bob.dir, "orders.ts"), "utf8")).toBe(SEED["orders.ts"]);

    // Alice's agent holds orders.ts while it verifies: Bob follows it from the breadcrumb row's
    // hint ("An agent is editing orders.ts · Follow"; who and the task are in its tooltip). The
    // chip that replaces it is in Alice's colour, with Esc; Esc stops following.
    const hint = bp.getByTestId("editor-agent-hint");
    await expect(hint).toContainText(/An agent is editing orders\.ts/, SERVER);
    await expect(hint).toHaveAttribute("data-agent", aliceAgent);
    const follow = hint.getByRole("button", { name: /^Follow Alice.*'s agent ‘Agent 1’$/ });
    await hint.hover();
    await expect(bp.getByRole("tooltip")).toContainText(/Alice.*'s agent ‘Agent 1’ is editing this file · Write orders\.ts/, SERVER);
    await follow.click();
    await expect(hint).toHaveCount(0);
    const chip = bp.getByTestId("follow-banner");
    await expect(chip).toHaveAttribute("data-agent", aliceAgent);
    await expect(chip).toContainText(/Following Agent 1 · Alice/);
    await expect(chip).toHaveClass(/remote-hue-\d/);
    await expect(bp.getByTestId("follow-stop")).toHaveText("Esc");
    await expect(bp.getByTestId("editor-breadcrumbs")).toContainText("orders.ts");
    await shot(bp, "chapter-3-follow-app");
    await bp.keyboard.press("Escape");
    await expect(chip).toHaveCount(0);
    await expect(follow).toBeVisible();
  });

  test("03b Watch agents edit (Phase 2): Verifying chip, status bar, live dot, editing hint, manual open stops following", async () => {
    test.setTimeout(300_000);
    await ensureFirstWrite();
    const bp = bob.page;
    // Alice's agent verifies #1 (G7): Bob sees it.
    const first = await planCard(bp, workId, task[1]);
    await expect(first).toHaveAttribute("data-tone", "verifying", SERVER);
    await expect(first.getByTestId("plan-task-status")).toHaveText("Verifying");
    await expect(bp.locator("#verification-badge-btn")).toHaveText(/Verifying #1…/, SERVER);
    // Following, then opening another file by hand: following stops and Bob stays there.
    await openShared(bp, "orders.ts");
    await bp.getByTestId("editor-agent-hint").getByRole("button", { name: /^Follow / }).click();
    await expect(bp.getByTestId("follow-banner")).toBeVisible();
    await openShared(bp, "README.md");
    await expect(bp.getByTestId("follow-banner")).toHaveCount(0);
    await bp.waitForTimeout(1_500);
    await expect(bp.getByTestId("editor-breadcrumbs")).toContainText("README.md");
    // The agent is on orders.ts, not the open file: a hint to follow it, and a live dot on its tab.
    const hint = bp.getByTestId("editor-agent-hint");
    await expect(hint).toContainText(/An agent is editing orders\.ts/, SERVER);
    await expect(hint.getByRole("button", { name: /Follow/ })).toBeVisible();
    await expect(bp.getByTestId("editor-tab-orders.ts").getByTestId("tab-live-dot")).toBeVisible();
    await shot(bp, "chapter-3b-app");
  });

  test("02b Claim files (after the first write): the claim lock in the explorer and on the tab", async () => {
    await ensureFirstWrite();
    const bp = bob.page;
    await bp.getByTestId("sidebar-tab-files").click();
    const lock = treeItem(bp, "orders.ts").getByTestId("explorer-claim-lock");
    await expect(lock).toBeVisible(SERVER);
    await lock.hover();
    await expect(bp.getByRole("tooltip")).toContainText(/Claimed by Agent 1 · Alice/, SERVER);
    await expect(treeItem(bp, "client.ts").getByTestId("explorer-claim-lock")).toHaveCount(0);
    await expect(bp.getByTestId("editor-tab-orders.ts").getByTestId("tab-claim-lock")).toBeVisible(SERVER);
    await shot(bp, "chapter-2b-app");
  });

  // ------------------------------------------------------------------------------- 04

  test("04 Changes arrive: #1 done, files arrive with the arrived chip and toast, picked up next", async () => {
    test.setTimeout(600_000);
    await ensureFirstTaskDone();
    const bp = bob.page;
    await receiveChanges(bp);
    const toast = await expectWebsiteToast(bp, { title: /^1 file arrived from Alice.*'s machine/, body: /Nothing of yours was touched|applied/i, tone: "success" });
    await expect(toast.getByTestId("toast-file-chip")).toHaveText(["orders.ts"]);
    expect((await readFile(join(bob.dir, "orders.ts"))).equals(await readFile(join(alice.dir, "orders.ts"))), "orders.ts byte-equal on both checkouts").toBe(true);
    await bp.getByTestId("sidebar-tab-files").click();
    const arrived = treeItem(bp, "orders.ts").getByTestId("explorer-arrived-chip");
    // The chip shows for about 3.2 s: read from the recorder, which saw it on orders.ts's row.
    await expect.poll(async () => (await recorded(bp)).arrivedChips.some((c) => /^orders\.ts/.test(c.row) && c.text === "↓ A"), SERVER).toBe(true);
    // #1 is done: muted, struck through, a Done chip with a check; the plan counts it.
    const first = await planCard(bp, workId, task[1]);
    await expect(first).toHaveAttribute("data-tone", "done", SERVER);
    await expect(first.getByTestId("plan-task-status")).toHaveText("Done");
    await expect(first.getByTestId("plan-task-status").locator(".status-chip-glyph")).toHaveCount(1);
    expect(await first.getByTestId("plan-task-title").evaluate((el) => getComputedStyle(el).textDecorationLine)).toContain("line-through");
    await expect(bp.getByTestId("plan-progress")).toHaveText("1/4 done");
    // Alice's agent took #4 next: the amber note under #4 (it shows for about 3 s, so it is read
    // from the recorder, which saw it on #4's card, like the toasts above).
    await planCard(bp, workId, task[4]);
    let pickedUp: Recorded["notes"][number] | undefined;
    await expect
      .poll(async () => {
        pickedUp = (await recorded(bp)).notes.find((n) => n.taskId === task[4] && n.text === "· picked up next");
        return pickedUp?.text ?? null;
      }, SERVER)
      .toBe("· picked up next")
      .catch(async (error: Error) => {
        const r = await recorded(bp);
        throw new Error([error.message, `notes: ${JSON.stringify(r.notes)}`, `team:changed: ${JSON.stringify(r.teamChanged.slice(-12))}`].join(" | "));
      });
    expect(pickedUp!.color).toBe("rgb(239, 177, 93)");
    // "✓ #1 verified" in the status bar for a few seconds (Alice's checks passed: G8, reported
    // with #1's completion), recorded as the transient toasts are; then no checks running.
    await expect
      .poll(async () => (await recorded(bp)).statusBar.some((t) => /#1 verified/.test(t)), SERVER)
      .toBe(true)
      .catch(async (error: Error) => {
        const r = await recorded(bp);
        throw new Error([error.message, `The status bar said: ${JSON.stringify(r.statusBar)}`, `team:changed: ${JSON.stringify(r.teamChanged.slice(-12))}`].join(" | "));
      });
    await shot(bp, "chapter-4-app");
    await expect(bp.locator("#verification-badge-btn")).toHaveText(/No checks running/, SERVER);
    await expect(arrived).toHaveCount(0, { timeout: 10_000 });
  });

  // ------------------------------------------------------------------------------- 06
  // Runs before 05: Bob's agent asked to write when it woke (in 04), and an approval request
  // lapses after 5 minutes; 05 (Alice's two tasks with their checks) takes longer than that.

  test("06 Verify, keep going: Bob's agent woke on #1, verifies #3, the verified toast, locks released", async () => {
    test.setTimeout(600_000);
    await ensureFirstTaskDone();
    const bp = bob.page;
    // Bob's agent woke the moment #1 was done (recorded: it may have shown during an earlier step).
    const wake = await expectRecordedToast(bp, /#1 is done · Agent 1 woke up/, "agent");
    if (/Picked up/.test(wake)) expect(wake).toMatch(/Picked up [\d.]+ s after/);
    // Bob watches his agent in the editor (the website's "Following Write tests · Maya (you)") and
    // approves its write (his device asks first); it writes orders.test.ts, which opens through
    // Watch with its lock, and verifies (its checks hold).
    await bp.getByTestId("sidebar-tab-agents").click();
    const watch = bp.getByRole("button", { name: /^Watch Agent 1 in the editor$/ });
    await watch.click();
    await expect(bp.getByRole("button", { name: /^Stop watching Agent 1$/ })).toHaveAttribute("aria-pressed", "true");
    await approveWrite(bp, "orders.test.ts");
    await expect(bp.getByTestId("editor-tab-orders.test.ts")).toBeVisible(SERVER);
    await expect(bp.getByTestId("editor-tab-orders.test.ts").getByTestId("tab-claim-lock")).toBeVisible(SERVER);
    const third = await planCard(bp, workId, task[3]);
    await expect(third.getByTestId("plan-task-note")).toHaveCount(0);
    await expect(third).toHaveAttribute("data-tone", "verifying", SERVER);
    // The checks pass: Done, the verified toast names exactly the checks that ran (both scripts
    // exist) and the next open task of the plan (#2; Alice's agent is on #4).
    await setHold(bob, false);
    await expectWebsiteToast(bp, { title: /^Verified: typecheck, tests$/, body: /^#3 is done\. The plan moves on to #2\.$/, tone: "success" });
    await expect(third).toHaveAttribute("data-tone", "done", SERVER);
    await expect(bp.getByTestId("plan-progress")).toHaveText("2/4 done", SERVER);
    await bp.getByTestId("sidebar-tab-files").click();
    await expect(bp.getByTestId("explorer-claim-lock")).toHaveCount(0, SERVER);
    await expect(bp.getByTestId("editor-tab-orders.test.ts").getByTestId("tab-claim-lock")).toHaveCount(0);
    await shot(bp, "chapter-6-app");
  });
  // ------------------------------------------------------------------------------- 05

  test("05 Conflicts stay safe: Bob's file is kept, the toast, the inline conflict card, Keep mine", async () => {
    test.setTimeout(600_000);
    await ensureFirstTaskDone();
    const ap = alice.page;
    const bp = bob.page;
    // Alice's agent finishes #4 (README.md), then takes #2 (client.ts).
    await approveWrite(ap, "README.md");
    await expect.poll(() => taskStatus(task[4]), RUN).toBe("done");
    // Meanwhile Bob changes line 5 of client.ts himself (not open in his editor).
    await writeFile(join(bob.dir, "client.ts"), BOBS_CLIENT);
    await approveWrite(ap, "client.ts");
    await expect.poll(() => taskStatus(task[2]), RUN).toBe("done");
    await receiveChanges(bp);
    const toast = await expectWebsiteToast(bp, {
      title: /^client\.ts was kept safe/,
      body: /Alice.*'s change overlaps your edit, so your file was not overwritten\./,
      tone: "warn",
    });
    await expect(toast.getByRole("button", { name: "Compare" })).toBeVisible();
    await expect(toast.getByRole("button", { name: "Take theirs" })).toBeVisible();
    await shot(bp, "chapter-5b-app");
    expect(await readFile(join(bob.dir, "client.ts"), "utf8"), "a conflict never overwrites").toBe(BOBS_CLIENT);

    // The inline conflict card on the line, with the rose line and gutter bar.
    await openShared(bp, "client.ts");
    const card = bp.getByTestId("conflict-card");
    await expect(card).toBeVisible(SERVER);
    await expect(card).toHaveCount(1);
    await expect(card.getByTestId("conflict-card-header")).toHaveText(/^Line \d+ · incoming from Alice.*'s machine, kept aside$/);
    await expect(card.getByTestId("conflict-card-yours")).toContainText("timeoutMs: 15_000, // slow staging");
    await expect(card.getByTestId("conflict-card-theirs")).toContainText("Generated by CONFLUX Agent for task: Write client.ts");
    for (const id of ["conflict-card-compare", "conflict-card-take-theirs", "conflict-card-keep-mine"]) await expect(card.getByTestId(id)).toBeVisible();
    const line = bp.locator(".monaco-editor .conflict-line").first();
    await expect(line).toBeVisible();
    expect(await line.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe("rgba(224, 108, 117, 0.12)");
    await expect(bp.locator(".monaco-editor .conflict-gutter").first()).toBeVisible();
    await shot(bp, "chapter-5-app");

    // Keep mine: the incoming copy goes, the file stays Bob's, the card closes.
    await card.getByTestId("conflict-card-keep-mine").click();
    await expect(card).toHaveCount(0, SERVER);
    await expect(bp.locator(".monaco-editor .conflict-line")).toHaveCount(0);
    expect(await readFile(join(bob.dir, "client.ts"), "utf8")).toBe(BOBS_CLIENT);
  });

});
