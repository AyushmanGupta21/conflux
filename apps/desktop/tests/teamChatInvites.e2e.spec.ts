import { test, expect } from "@playwright/test";
import { createTempUserDataDir, launchApp } from "./helpers/launchApp";
import { ALICE, BACKEND_ENABLED, BOB, signInProgrammatically, signInThroughUi, startApi, type ApiProcess } from "./helpers/backend";

/**
 * Invitations and the team chat, end to end. Alice uses the real desktop app; Bob is a second
 * real participant (Keycloak sign-in, CONFLUX session, REST).
 *
 * 1. Bob invites Alice to his project: she is not a member and does not see it until she
 *    accepts the invitation in Shared Projects; then the project is in her list.
 * 2. Team chat: Bob writes, Alice's Team Chat badge counts it and the message appears live;
 *    Alice answers from the app and Bob reads it back from the server.
 *
 * Needs the local backend (CONFLUX_E2E_BACKEND=1).
 */
const PORT = 4131;
const SERVER = { timeout: 90_000 };

test.describe("invitations and team chat", () => {
  test.skip(!BACKEND_ENABLED, "requires the local backend stack (set CONFLUX_E2E_BACKEND=1)");

  let api: ApiProcess;
  test.beforeAll(async () => {
    api = await startApi(PORT);
  });
  test.afterAll(async () => {
    await api?.stop();
  });

  test("Alice accepts Bob's invitation in the app, then they chat live", async () => {
    test.setTimeout(600_000);
    const a = await launchApp([], await createTempUserDataDir());
    const aw = await a.app.firstWindow();
    await signInThroughUi(a.app, a.userDataDir, aw, api.url, ALICE);
    const bob = await signInProgrammatically(api.url, BOB);
    const alice = await signInProgrammatically(api.url, ALICE);

    // Bob creates a project and invites Alice by email.
    const projectName = `Chat ${Date.now()}`;
    const created = await bob.request("POST", "/projects", { name: projectName }, { "idempotency-key": `op_e2e_chat_${Date.now()}` });
    expect(created.status).toBe(201);
    const projectId = created.json.data.project_id as string;
    const invited = await bob.request("POST", `/projects/${projectId}/members`, { email: "alice@conflux.local", role: "developer" });
    expect(invited.status).toBe(201);
    expect(invited.json.data.status).toBe("invited");

    // Not a member until she accepts.
    expect((await alice.request("GET", `/projects/${projectId}`)).status).toBe(404);

    // Her app shows the invitation; she accepts it there.
    await aw.getByTestId("sidebar-tab-shared").click();
    const invitation = aw.getByTestId("shared-invitations");
    await expect(invitation).toContainText(`invited you to ${projectName}`, SERVER);
    await invitation.getByTestId("shared-invitation-accept").click();
    await expect(aw.getByTestId("shared-project-list")).toContainText(projectName, SERVER);
    await expect(invitation).toHaveCount(0);
    expect((await alice.request("GET", `/projects/${projectId}`)).json.data.your_role).toBe("developer");

    // Team chat: Alice opens it on Bob's project.
    await aw.getByTestId("sidebar-tab-chat").click();
    const select = aw.getByTestId("chat-project-select");
    if (await select.isVisible()) {
      await select.click();
      await aw.getByRole("option", { name: new RegExp(projectName) }).click();
    }
    await expect(aw.getByTestId("chat-empty")).toBeVisible(SERVER);

    // Bob writes; it appears in Alice's chat without a refresh.
    const said = await bob.request("POST", `/projects/${projectId}/chat`, { body: "Hi Alice, I'll take the checkout API." });
    expect(said.status).toBe(201);
    await expect(aw.getByTestId("chat-messages")).toContainText("Hi Alice, I'll take the checkout API.", SERVER);
    await expect(aw.getByTestId("chat-messages")).toContainText("Bob", SERVER);

    // Alice answers from the app (Enter sends); Bob reads it from the server.
    await aw.getByTestId("chat-input").fill("Great, I'm on the board UI.");
    await aw.getByTestId("chat-input").press("Enter");
    await expect(aw.getByTestId("chat-input")).toHaveValue("");
    await expect(aw.getByTestId("chat-messages")).toContainText("Great, I'm on the board UI.", SERVER);
    await expect
      .poll(async () => JSON.stringify((await bob.request("GET", `/projects/${projectId}/chat`)).json.data.messages), SERVER)
      .toContain("Great, I'm on the board UI.");

    // While Alice looks elsewhere, Bob's next message shows on the Team Chat badge.
    await aw.getByTestId("sidebar-tab-files").click();
    expect((await bob.request("POST", `/projects/${projectId}/chat`, { body: "Pushed the API." })).status).toBe(201);
    await expect(aw.getByTestId("sidebar-tab-chat")).toContainText("1", SERVER);
    await aw.getByTestId("sidebar-tab-chat").click();
    await expect(aw.getByTestId("chat-messages")).toContainText("Pushed the API.", SERVER);
    await expect(aw.getByTestId("sidebar-tab-chat")).not.toContainText("1", SERVER);

    await a.app.close();
  });
});
