import { test, expect, type Page } from "@playwright/test";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createTempUserDataDir, launchApp, type LaunchedApp } from "./helpers/launchApp";
import { seedWorkspaceInDb } from "./helpers/seedWorkspace";
import { cleanupProjectDirs, createProjectDir, resetProjectDirs } from "./helpers/projectDir";
import { ALICE, BACKEND_ENABLED, BOB, addMemberFromDialog, signInProgrammatically, signInThroughUi, startApi, type ApiProcess, type Participant } from "./helpers/backend";

/**
 * Project files from a teammate (docs/plans/multi-device-agents.md, "Project snapshots"), end to
 * end against the local backend with TWO real app instances, one per member:
 *
 *  1. Bob's folder has the project; Alice's linked folder is empty.
 *  2. Bob shares his project files ("Share my project files"): secrets, dependency and build
 *     folders and .gitignore'd files are not shared, and the Team view lists why.
 *  3. Alice's Team view offers "Bob shared the project files. [Get files]". She gets them: every
 *     shared file is on her disk byte-equal (CRLF included), .env and node_modules are not, and
 *     package.json (it can run code) waits for her review, then is written when she confirms.
 *  4. Bob changes a file and adds one, and shares again; Alice tells her agent "Import the
 *     project from Bob": the app copies the change (the mock model only calls the tool).
 *
 * Needs CONFLUX_E2E_BACKEND=1. CONFLUX_E2E_SHOTS=<dir> saves screenshots (dark and light).
 */
const PORT = 4124;
const SERVER = { timeout: 90_000 };
const SHOTS = process.env["CONFLUX_E2E_SHOTS"];

const SHARED: Record<string, string> = {
  "src/index.ts": "export const total = (a: number, b: number) => a + b;\r\n// line endings stay CRLF\r\n",
  "src/util/format.ts": "export const money = (n: number) => `$${n.toFixed(2)}`;\n",
  "README.md": "# Shop\n\nRun `npm run dev`.\n",
  "package.json": '{ "name": "shop", "private": true, "scripts": { "dev": "vite" } }\n',
  ".gitignore": "*.log\n",
};
const NOT_SHARED: Record<string, string> = {
  ".env": "API_TOKEN=only-on-bobs-machine\n",
  "node_modules/left-pad/index.js": "module.exports = 1;\n",
  "dist/app.js": "// bundle\n",
  "debug.log": "noise\n",
};

type Device = { name: "alice" | "bob"; launched: LaunchedApp; page: Page; dir: string; env: Record<string, string> };

async function setTheme(page: Page, theme: "dark" | "light"): Promise<void> {
  await page.getByTestId("activity-settings-btn").click();
  await page.getByRole("menuitem", { name: /Theme/ }).click();
  await page.getByRole("menuitemradio", { name: theme === "dark" ? /Dark/ : /Light/ }).click();
  await page.keyboard.press("Escape");
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
}

async function shot(page: Page, name: string, both = true): Promise<void> {
  if (!SHOTS) return;
  await mkdir(SHOTS, { recursive: true });
  await page.mouse.move(-1, -1);
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(SHOTS, `${name}-dark.png`) });
  if (!both) return;
  await setTheme(page, "light");
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(SHOTS, `${name}-light.png`) });
  await setTheme(page, "dark");
}

async function put(dir: string, files: Record<string, string>): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), content);
  }
}

const exists = (path: string): Promise<boolean> =>
  access(path).then(
    () => true,
    () => false,
  );

test.describe("project files from a teammate (two app instances)", () => {
  test.skip(!BACKEND_ENABLED, "requires the local backend stack (set CONFLUX_E2E_BACKEND=1)");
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

  test("Bob shares his folder; Alice's empty folder gets it byte-equal, package.json after her review, then her agent syncs his update", async () => {
    test.setTimeout(900_000);
    const devices: Device[] = [];
    const launch = async (name: "alice" | "bob", files: Record<string, string>): Promise<Device> => {
      const dataDir = await createTempUserDataDir();
      const dir = await createProjectDir();
      await put(dir, files);
      await seedWorkspaceInDb(dataDir, { localPath: dir, workspaceName: "shop", gitRoot: null });
      const env = { CONFLUX_E2E_INSTANCE: `snap${name}` };
      const launched = await launchApp([], dataDir, env);
      const page = await launched.app.firstWindow();
      const d: Device = { name, launched, page, dir, env };
      devices.push(d);
      return d;
    };
    try {
      const bob = await launch("bob", { ...SHARED, ...NOT_SHARED });
      const alice = await launch("alice", {});
      const ap = alice.page;
      const bp = bob.page;
      await signInThroughUi(alice.launched.app, alice.launched.userDataDir, ap, api.url, ALICE, alice.env);
      await signInThroughUi(bob.launched.app, bob.launched.userDataDir, bp, api.url, BOB, bob.env);
      const observer: Participant = await signInProgrammatically(api.url, ALICE);

      // ---- A shared project with Bob; each links their own folder.
      const projectName = `Project files ${Date.now()}`;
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
      const projectId = ((await observer.request("GET", "/projects")).json.data as Array<{ project_id: string; name: string }>).find((p) => p.name === projectName)!.project_id;
      await bp.getByTestId("sidebar-tab-team").click();
      // His only project is suggested; with others (earlier runs), it is in the menu.
      const suggested = bp.getByTestId("team-link-suggested");
      const menu = bp.getByTestId("team-link-menu");
      await expect(suggested.or(menu).first()).toBeVisible(SERVER);
      if (await menu.isVisible()) {
        await menu.click();
        await bp.getByTestId(`team-link-${projectId}`).click();
      } else {
        await expect(suggested).toContainText(projectName);
        await suggested.click();
      }
      await expect(bp.getByTestId("team-connection")).toHaveAttribute("data-status", "live", SERVER);

      // ---- Nothing shared yet: both see the empty state.
      await expect(ap.getByTestId("project-files-empty")).toBeVisible(SERVER);
      await expect(bp.getByTestId("project-files-mine-line")).toContainText("Not shared yet", SERVER);
      await shot(bp, "01-bob-project-files-empty");

      // ---- Bob shares his project files.
      await bp.getByTestId("project-files-share").click();
      await expect(bp.getByTestId("project-files-mine-line")).toHaveText(/^Shared just now · 5 files · [34] not shared$/, SERVER);
      await expect(bp.getByTestId("project-files-share")).toHaveText(/Update shared files/);
      await bp.getByTestId("project-files-withheld-toggle").click();
      const withheld = bp.getByTestId("project-files-withheld");
      await expect(withheld).toContainText("secrets and keys (.env, keys, credentials)");
      await expect(withheld).toContainText(".env");
      await expect(withheld).toContainText("build, dependency and repository folders");
      await expect(withheld).toContainText("node_modules");
      await expect(withheld).not.toContainText("debug.log");
      await shot(bp, "02-bob-shared-project-files");

      // ---- Alice's empty folder: the banner offers Bob's files (realtime, or a refresh).
      const banner = ap.getByTestId("project-files-banner");
      await expect
        .poll(
          async () => {
            if (await banner.isVisible()) return true;
            await ap.getByTestId("project-files-refresh").click();
            return banner.isVisible();
          },
          SERVER,
        )
        .toBe(true);
      await expect(banner).toContainText("Bob shared the project files.");
      await shot(ap, "03-alice-banner");
      await ap.getByTestId("project-files-banner-get").click();

      // package.json can run code: everything else is written, it waits for her review.
      const dialog = ap.getByTestId("project-files-dialog");
      await expect(dialog).toBeVisible(SERVER);
      await expect(ap.getByTestId("project-files-confirm")).toContainText("package.json");
      await expect(ap.getByTestId("project-files-file-package.json")).toHaveAttribute("data-outcome", "skipped");
      await expect(ap.getByTestId("project-files-diff-label")).toContainText("can run code");
      await expect(ap.getByTestId("project-files-compare").locator(".monaco-diff-editor")).toBeVisible(SERVER);
      for (const [path, content] of Object.entries(SHARED)) {
        if (path === "package.json") continue;
        expect((await readFile(join(alice.dir, path))).equals(Buffer.from(content, "utf8")), `${path} is byte-equal`).toBe(true);
      }
      expect(await exists(join(alice.dir, "package.json")), "package.json waits for the review").toBe(false);
      for (const path of Object.keys(NOT_SHARED)) expect(await exists(join(alice.dir, path)), `${path} is never copied`).toBe(false);
      await shot(ap, "04-alice-review-package-json", false);

      await ap.getByTestId("project-files-confirm-write").click();
      await expect(ap.getByTestId("project-files-confirm")).toHaveCount(0, SERVER);
      await expect.poll(async () => (await exists(join(alice.dir, "package.json"))) && (await readFile(join(alice.dir, "package.json"), "utf8")), SERVER).toBe(SHARED["package.json"]);
      await ap.getByTestId("project-files-dialog-close").click();
      await expect(dialog).toBeHidden();
      await expect(banner).toHaveCount(0, SERVER);
      const bobId = await bobUserId(observer, projectId);
      await expect(ap.getByTestId(`project-files-status-${bobId}`)).toHaveText("Up to date", SERVER);
      await shot(ap, "05-alice-up-to-date");

      // ---- Bob changes a file and adds one, and shares again; Alice's agent imports it.
      const FORMAT_V2 = "export const money = (n: number) => `$${n.toFixed(2)} USD`;\n";
      const NEW_FILE = "export const tax = (n: number) => n * 0.2;\n";
      await put(bob.dir, { "src/util/format.ts": FORMAT_V2, "src/tax.ts": NEW_FILE });
      await bp.getByTestId("project-files-share").click();
      await expect(bp.getByTestId("project-files-mine-line")).toHaveText(/^Shared just now · 6 files · [34] not shared$/, SERVER);

      await ap.getByTestId("sidebar-tab-agents").click();
      await ap.locator("#agent-task-title").fill("Import the project from Bob");
      await ap.locator("#agent-start-btn").click();
      await expect(ap.locator("#agent-timeline")).toContainText("Copied Bob's project files", SERVER);
      await expect.poll(async () => (await exists(join(alice.dir, "src/tax.ts"))) && (await readFile(join(alice.dir, "src/tax.ts"), "utf8")), SERVER).toBe(NEW_FILE);
      expect(await readFile(join(alice.dir, "src/util/format.ts"), "utf8")).toBe(FORMAT_V2);
      expect((await readFile(join(alice.dir, "src/index.ts"))).equals(Buffer.from(SHARED["src/index.ts"]!, "utf8"))).toBe(true);
      // The Team view follows the agent's import.
      await expect(ap.getByTestId(`project-files-status-${bobId}`)).toHaveText("Up to date", SERVER);
      await shot(ap, "06-alice-agent-imported", false);
    } finally {
      for (const d of devices) await d.launched.close();
    }
  });
});

async function bobUserId(observer: Participant, projectId: string): Promise<string> {
  const members = (await observer.request("GET", `/projects/${projectId}/members`)).json.data as Array<{ user_id: string; email?: string; display_name?: string }>;
  const bob = members.find((m) => (m.email ?? "").startsWith("bob") || (m.display_name ?? "").startsWith("Bob"));
  if (!bob) throw new Error(`Bob is not a member: ${JSON.stringify(members)}`);
  return bob.user_id;
}
