import { test, expect } from "@playwright/test";
import { launchApp } from "./helpers/launchApp";

test.describe("desktop security baseline", () => {
  test("renderer has no direct Node.js access", async () => {
    const { app, close } = await launchApp();
    const window = await app.firstWindow();

    const nodeGlobals = await window.evaluate(() => ({
      hasRequire: typeof (globalThis as Record<string, unknown>)["require"] !== "undefined",
      hasProcess: typeof (globalThis as Record<string, unknown>)["process"] !== "undefined",
    }));

    expect(nodeGlobals.hasRequire).toBe(false);
    expect(nodeGlobals.hasProcess).toBe(false);

    await close();
  });

  test("exposes only the narrow conflux bridge and completes an IPC round trip", async () => {
    const { app, close } = await launchApp();
    const window = await app.firstWindow();

    const bridgeShape = await window.evaluate(() =>
      Object.keys((globalThis as unknown as { conflux: object }).conflux ?? {}),
    );
    expect(bridgeShape.sort()).toEqual([
      // The person's own device label (G2): two typed invokeIpc channels, account:getDeviceLabel and account:setDeviceLabel.
      "account",
      "agent",
      "app",
      "approval",
      "audit",
      "auth",
      "authz",
      "brain",
      "ci",
      "claim",
      "cloud",
      "collab",
      "communication",
      "conflict",
      "cost",
      "dependency",
      "deployment",
      "ecosystem",
      "editor",
      "enterprise",
      "events",
      "execution",
      "git",
      "gitRemote",
      "intent",
      "issues",
      "mcp",
      "model",
      "observability",
      "offline",
      "performance",
      "permission",
      "platform",
      "policy",
      "provenance",
      "recovery",
      "remoteAgent",
      "resource",
      "search",
      "security",
      // Team coordination across devices (slice 2): typed invokeIpc channels only, RBAC-gated.
      "team",
      "telemetry",
      "terminal",
      "toolchain",
      "update",
      "verification",
      "window",
      "workspace",
      "wsl",
    ]);

    const pingResult = await window.evaluate(async () => {
      return (globalThis as unknown as { conflux: { app: { ping: (r: { message: string }) => Promise<unknown> } } })
        .conflux.app.ping({ message: "e2e" });
    });

    expect(pingResult).toMatchObject({ ok: true, data: { message: "e2e" } });

    await close();
  });
});
