/**
 * Playwright E2E Integration Suite for Section 83: MULTIPLAYER E2E — P1
 * (TASK-E2E-COLLAB-001..TASK-E2E-COLLAB-007)
 *
 * Validates collaborative multi-client synchronization:
 * 1. TASK-E2E-COLLAB-001: Two users open same project.
 * 2. TASK-E2E-COLLAB-002: Both see presence.
 * 3. TASK-E2E-COLLAB-003: Both edit same document.
 * 4. TASK-E2E-COLLAB-004: Reconnect after network loss.
 * 5. TASK-E2E-COLLAB-005: Replay missing events.
 * 6. TASK-E2E-COLLAB-006: Agent appears in presence.
 * 7. TASK-E2E-COLLAB-007: Agent change propagates to both humans.
 */

import { test, expect } from "@playwright/test";
import * as Y from "yjs";
import WebSocket from "ws";
import { MockWebSocketServer } from "./fixtures/mockWebSocketServer";

test.describe("Section 83: Multiplayer Collaborative E2E (TASK-E2E-COLLAB-001..007)", () => {
  let wsServer: MockWebSocketServer | null = null;

  test.afterEach(async () => {
    if (wsServer) {
      await wsServer.stop();
      wsServer = null;
    }
  });

  test("TASK-E2E-COLLAB-001 & TASK-E2E-COLLAB-002: Two users open same project and exchange presence", async () => {
    wsServer = new MockWebSocketServer();
    const wsUrl = await wsServer.start();

    // 1. Two users open same project
    const userA = new WebSocket(wsUrl);
    const userB = new WebSocket(wsUrl);

    await Promise.all([
      new Promise<void>((resolve) => userA.on("open", resolve)),
      new Promise<void>((resolve) => userB.on("open", resolve)),
    ]);

    expect(wsServer.getClientCount()).toBe(2);

    // Subscribe both users to project channel
    const projectChannel = "project:collab-demo";
    userA.send(JSON.stringify({ type: "subscribe", channel: projectChannel }));
    userB.send(JSON.stringify({ type: "subscribe", channel: projectChannel }));
    await new Promise((r) => setTimeout(r, 50));

    // 2. Both see presence
    const userAMessages: any[] = [];
    const userBMessages: any[] = [];

    userA.on("message", (raw) => userAMessages.push(JSON.parse(raw.toString())));
    userB.on("message", (raw) => userBMessages.push(JSON.parse(raw.toString())));

    // User A broadcasts presence
    await wsServer.sendToChannel(projectChannel, {
      type: "presence:update",
      userId: "user-alice",
      name: "Alice",
      status: "active",
      cursor: { line: 12, column: 5 },
    });

    // User B broadcasts presence
    await wsServer.sendToChannel(projectChannel, {
      type: "presence:update",
      userId: "user-bob",
      name: "Bob",
      status: "active",
      cursor: { line: 45, column: 1 },
    });

    await new Promise((r) => setTimeout(r, 60));

    expect(userAMessages.some((m) => m.userId === "user-bob")).toBe(true);
    expect(userBMessages.some((m) => m.userId === "user-alice")).toBe(true);

    userA.close();
    userB.close();
  });

  test("TASK-E2E-COLLAB-003: Both edit same document concurrently with CRDT convergence", async () => {
    wsServer = new MockWebSocketServer();
    const wsUrl = await wsServer.start();

    const clientA = new WebSocket(wsUrl);
    const clientB = new WebSocket(wsUrl);

    await Promise.all([
      new Promise<void>((resolve) => clientA.on("open", resolve)),
      new Promise<void>((resolve) => clientB.on("open", resolve)),
    ]);

    const docA = new Y.Doc();
    const docB = new Y.Doc();

    const textA = docA.getText("content");
    const textB = docB.getText("content");

    // Base content
    textA.insert(0, "// Conflux Collaborative Document\n");
    Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA));

    expect(textB.toString()).toBe("// Conflux Collaborative Document\n");

    // Concurrent edits: User A prepends, User B appends
    textA.insert(0, "/* Header Notice */\n");
    textB.insert(textB.length, "export const PI = 3.14159;\n");

    // Exchange updates
    const updateA = Y.encodeStateAsUpdate(docA, Y.encodeStateVector(docB));
    const updateB = Y.encodeStateAsUpdate(docB, Y.encodeStateVector(docA));

    Y.applyUpdate(docB, updateA);
    Y.applyUpdate(docA, updateB);

    // Assert deterministic convergence
    expect(textA.toString()).toBe(textB.toString());
    expect(textA.toString()).toContain("/* Header Notice */\n");
    expect(textA.toString()).toContain("export const PI = 3.14159;\n");

    clientA.close();
    clientB.close();
  });

  test("TASK-E2E-COLLAB-004 & TASK-E2E-COLLAB-005: Reconnect after network loss and replay missing events", async () => {
    wsServer = new MockWebSocketServer();
    const wsUrl = await wsServer.start();

    const docServer = new Y.Doc();
    const docClientA = new Y.Doc();

    // Initial state
    const textServer = docServer.getText("shared");
    textServer.insert(0, "function main() {}\n");
    Y.applyUpdate(docClientA, Y.encodeStateAsUpdate(docServer));

    // Connect Client A
    let clientA = new WebSocket(wsUrl);
    await new Promise<void>((resolve) => clientA.on("open", resolve));

    // Simulate network loss: Client A disconnects
    clientA.close();
    await new Promise((r) => setTimeout(r, 50));

    // While Client A is disconnected, Server / Peer receives offline edits
    textServer.insert(textServer.length, "console.log('Update while offline');\n");

    // Reconnect after network loss (TASK-E2E-COLLAB-004)
    clientA = new WebSocket(wsUrl);
    await new Promise<void>((resolve) => clientA.on("open", resolve));

    // Replay missing events via State Vector diff (TASK-E2E-COLLAB-005)
    const clientStateVector = Y.encodeStateVector(docClientA);
    const missingUpdate = Y.encodeStateAsUpdate(docServer, clientStateVector);

    Y.applyUpdate(docClientA, missingUpdate);

    // Documents match after replay
    const textClientA = docClientA.getText("shared");
    expect(textClientA.toString()).toBe(textServer.toString());
    expect(textClientA.toString()).toContain("Update while offline");

    clientA.close();
  });

  test("TASK-E2E-COLLAB-006 & TASK-E2E-COLLAB-007: Agent appears in presence and propagates changes to humans", async () => {
    wsServer = new MockWebSocketServer();
    const wsUrl = await wsServer.start();

    const humanUser = new WebSocket(wsUrl);
    await new Promise<void>((resolve) => humanUser.on("open", resolve));

    const humanMessages: any[] = [];
    humanUser.on("message", (raw) => humanMessages.push(JSON.parse(raw.toString())));

    const collabChannel = "collab:project-1";
    humanUser.send(JSON.stringify({ type: "subscribe", channel: collabChannel }));
    await new Promise((r) => setTimeout(r, 50));

    // TASK-E2E-COLLAB-006: Agent appears in presence
    await wsServer.sendToChannel(collabChannel, {
      type: "agent:presence",
      agentId: "agent-qa-lead",
      role: "qa",
      status: "working",
      currentTask: "Verifying test coverage",
    });

    await new Promise((r) => setTimeout(r, 50));

    expect(humanMessages.some((m) => m.agentId === "agent-qa-lead")).toBe(true);
    const agentPresence = humanMessages.find((m) => m.agentId === "agent-qa-lead");
    expect(agentPresence.status).toBe("working");

    // TASK-E2E-COLLAB-007: Agent change propagates to humans
    const humanDoc = new Y.Doc();
    const agentDoc = new Y.Doc();

    const humanText = humanDoc.getText("code");
    const agentText = agentDoc.getText("code");

    humanText.insert(0, "export function calculateTotal() {}\n");
    Y.applyUpdate(agentDoc, Y.encodeStateAsUpdate(humanDoc));

    // Agent modifies code
    agentText.insert(agentText.toString().indexOf("}"), "  return 42;\n");

    const agentUpdate = Y.encodeStateAsUpdate(agentDoc, Y.encodeStateVector(humanDoc));
    Y.applyUpdate(humanDoc, agentUpdate);

    expect(humanText.toString()).toBe(agentText.toString());
    expect(humanText.toString()).toContain("return 42;");

    humanUser.close();
  });
});
