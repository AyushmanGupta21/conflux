import { test, expect } from "@playwright/test";
import { launchApp } from "./helpers/launchApp";

test.describe("deep links", () => {
  test("a cold-start deep link is validated and delivered to the renderer", async () => {
    const { app, close } = await launchApp(["conflux://ping?message=hello-e2e"]);
    const window = await app.firstWindow();

    await expect(window.getByText("conflux://ping")).toBeVisible();
    await expect(window.getByText(/hello-e2e/)).toBeVisible();

    await close();
  });

  test("an invalid deep link is rejected and never reaches the renderer", async () => {
    const { app, close } = await launchApp(["conflux://delete-everything?path=/"]);
    const window = await app.firstWindow();
    await window.waitForLoadState("load");

    const hasDeepLinkText = await window.evaluate(() => document.body.innerText.includes("Last deep link"));
    expect(hasDeepLinkText).toBe(false);

    await close();
  });
});
