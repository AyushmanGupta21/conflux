import { test, expect } from "@playwright/test";
import { createTempUserDataDir, launchApp } from "./helpers/launchApp";
import { seedWorkspaceInDb } from "./helpers/seedWorkspace";
import { cleanupProjectDirs, createProjectDir, resetProjectDirs } from "./helpers/projectDir";
import { openBottomPanel } from "./helpers/settingsMenu";

test.beforeEach(() => {
  resetProjectDirs();
});

test.afterEach(async () => {
  await cleanupProjectDirs();
});

test.describe("terminal", () => {
  test("mounts terminal container and opens a new shell session", async () => {
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();
    await seedWorkspaceInDb(userDataDir, { localPath: projectDir, workspaceName: "demo", gitRoot: null });

    const { app, close } = await launchApp([], userDataDir);
    const window = await app.firstWindow();
    // The bottom panel is closed in a fresh layout (as on the website): open it, as a person would.
    await openBottomPanel(window);

    const terminalContainer = window.locator("[data-testid='terminal-container']");
    await expect(terminalContainer).toBeVisible();

    // Click the New button to open a terminal
    const newButton = window.locator(".terminal-new-button");
    await expect(newButton).toBeVisible();
    await newButton.click();

    // Verify a terminal tab appears
    const terminalTab = window.locator(".terminal-tab");
    await expect(terminalTab).toBeVisible();

    // Verify xterm container is rendered
    const xtermElement = window.locator(".terminal-pane .xterm");
    await expect(xtermElement).toBeVisible();

    // Type a test echo command into the active terminal
    await window.keyboard.type("echo conflux-term-ok\r\n");

    // Wait for the echo output to appear in the terminal rows
    await expect
      .poll(
        async () => {
          return await window.locator(".terminal-pane .xterm-rows").innerText();
        },
        { timeout: 10000, intervals: [250, 500] },
      )
      .toContain("conflux-term-ok");

    await close();
  });

  test("empty, several and exited terminals: a centred empty state, editor-sized tabs, keyboard and restart", async () => {
    test.setTimeout(90_000);
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();
    await seedWorkspaceInDb(userDataDir, { localPath: projectDir, workspaceName: "demo", gitRoot: null });

    const { app, close } = await launchApp([], userDataDir);
    try {
      const window = await app.firstWindow();
      await openBottomPanel(window);

      // Empty: centred both ways in the panel body, with a quiet (secondary) button and the shortcut.
      const empty = window.getByTestId("terminal-empty");
      await expect(empty).toBeVisible();
      await expect(empty).toContainText("Ctrl");
      const body = await window.locator(".terminal-body").boundingBox();
      const button = await window.getByTestId("terminal-empty-new-btn").boundingBox();
      expect(body && button).toBeTruthy();
      const dx = Math.abs(button!.x + button!.width / 2 - (body!.x + body!.width / 2));
      expect(dx).toBeLessThan(4);
      const content = await empty.locator(":scope > *").evaluateAll((els) => {
        const rects = els.map((e) => e.getBoundingClientRect());
        return { top: Math.min(...rects.map((r) => r.top)), bottom: Math.max(...rects.map((r) => r.bottom)) };
      });
      const dy = Math.abs((content.top + content.bottom) / 2 - (body!.y + body!.height / 2));
      expect(dy).toBeLessThan(4);

      // One terminal, then two: tabs as tall as the editor's, the newest active.
      await window.getByTestId("terminal-empty-new-btn").click();
      await expect(window.locator(".terminal-tab")).toHaveCount(1);
      await window.locator(".terminal-new-button").click();
      const tabs = window.locator(".terminal-tab");
      await expect(tabs).toHaveCount(2);
      await expect(tabs.nth(1)).toHaveClass(/terminal-tab-active/);
      const tabBox = await tabs.nth(0).boundingBox();
      const tabHeight = await window.evaluate(() => parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--shell-tab-height")));
      // (Within rounding at a fractional display scale.)
      expect(Math.abs(tabBox!.height - tabHeight)).toBeLessThanOrEqual(2);

      // Keyboard: one tab stop; arrows move and activate; Delete closes.
      await tabs.nth(1).focus();
      await window.keyboard.press("ArrowLeft");
      await expect(tabs.nth(0)).toHaveClass(/terminal-tab-active/);
      await expect(tabs.nth(0)).toBeFocused();
      await expect(tabs.nth(1)).toHaveAttribute("tabindex", "-1");
      await window.keyboard.press("Delete");
      await expect(tabs).toHaveCount(1);

      // A terminal whose process ended: the tab says so, and Restart starts it again in place.
      await window.locator(".terminal-pane .xterm").first().click();
      await window.keyboard.type("exit");
      await window.keyboard.press("Enter");
      await expect(tabs.first()).toHaveAttribute("data-state", "exited", { timeout: 15_000 });
      await expect(window.locator(".terminal-tab-exited")).toBeVisible();
      await expect(window.getByTestId("terminal-exited-bar")).toBeVisible();
      await window.getByTestId("terminal-restart-btn").click();
      await expect(tabs).toHaveCount(1);
      await expect(tabs.first()).toHaveAttribute("data-state", "running");
      await expect(window.getByTestId("terminal-exited-bar")).toHaveCount(0);

      // Closing the last one brings the empty state back.
      await tabs.first().hover();
      await tabs.first().locator(".terminal-tab-close").click();
      await expect(empty).toBeVisible();
    } finally {
      await close();
    }
  });

  test("opens a WSL terminal in the selected distribution when WSL is available", async () => {
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();
    await seedWorkspaceInDb(userDataDir, { localPath: projectDir, workspaceName: "demo", gitRoot: null });

    const { app, close } = await launchApp([], userDataDir);
    const window = await app.firstWindow();
    // The bottom panel is closed in a fresh layout (as on the website): open it, as a person would.
    await openBottomPanel(window);

    const terminalContainer = window.locator("[data-testid='terminal-container']");
    await expect(terminalContainer).toBeVisible();

    // WSL distributions are listed in the launch-profile menu only when the host
    // actually has WSL with at least one distribution — skip gracefully otherwise.
    await window.getByTestId("terminal-profile-menu").click();
    const wslItems = window.locator("[data-testid^='terminal-profile-wsl-']");
    const hasWsl = await wslItems.count().then((n) => n > 0);
    if (!hasWsl) {
      // Close the app before skipping, or it outlives the test and the next launch collides with it.
      await close();
      test.skip(true, "WSL is not installed/configured on this machine");
    }

    await wslItems.first().click();

    const terminalTab = window.locator(".terminal-tab-title", { hasText: "WSL:" });
    await expect(terminalTab).toBeVisible();

    await close();
  });

  test("finds a match with Ctrl+F search and closes with Escape", async () => {
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();
    await seedWorkspaceInDb(userDataDir, { localPath: projectDir, workspaceName: "demo", gitRoot: null });

    const { app, close } = await launchApp([], userDataDir);
    const window = await app.firstWindow();
    // The bottom panel is closed in a fresh layout (as on the website): open it, as a person would.
    await openBottomPanel(window);

    await window.locator(".terminal-new-button").click();
    await expect(window.locator(".terminal-pane .xterm")).toBeVisible();

    await window.keyboard.type("echo conflux-search-target\r\n");
    await expect
      .poll(async () => window.locator(".terminal-pane .xterm-rows").innerText(), {
        timeout: 10000,
        intervals: [250, 500],
      })
      .toContain("conflux-search-target");

    await window.keyboard.press("Control+f");
    const searchBar = window.locator("[data-testid='terminal-search-bar']");
    await expect(searchBar).toBeVisible();

    const searchInput = searchBar.locator("input");
    await expect(searchInput).toBeFocused();
    await searchInput.fill("conflux-search-target");

    // A match count of the form "N/M" confirms the search addon actually found the text.
    await expect(searchBar.getByText(/\d+\/\d+/)).toBeVisible({ timeout: 5000 });

    await searchInput.press("Escape");
    await expect(searchBar).not.toBeVisible();

    await close();
  });

  test("interrupts a long-running process via the Interrupt button", async () => {
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();
    await seedWorkspaceInDb(userDataDir, { localPath: projectDir, workspaceName: "demo", gitRoot: null });

    const { app, close } = await launchApp([], userDataDir);
    const window = await app.firstWindow();
    // The bottom panel is closed in a fresh layout (as on the website): open it, as a person would.
    await openBottomPanel(window);

    await window.locator(".terminal-new-button").click();
    await expect(window.locator(".terminal-pane .xterm")).toBeVisible();

    const interruptButton = window.locator("[data-testid='terminal-interrupt-button']");
    await expect(interruptButton).toBeEnabled();

    // `ping -t` runs indefinitely, printing one reply roughly every second,
    // regardless of which shell is the default — a reliable way to prove a
    // real process is interrupted rather than just Ctrl+C being echoed.
    await window.keyboard.type("ping -t 127.0.0.1\r\n");

    const countReplies = async () => {
      const text = await window.locator(".terminal-pane .xterm-rows").innerText();
      return (text.match(/Reply from/g) ?? []).length;
    };

    await expect.poll(countReplies, { timeout: 10000, intervals: [250, 500] }).toBeGreaterThanOrEqual(2);

    await interruptButton.click();
    await window.waitForTimeout(500);
    const countAfterInterrupt = await countReplies();

    await window.waitForTimeout(2500);
    const countAfterWait = await countReplies();

    expect(countAfterWait).toBe(countAfterInterrupt);

    await close();
  });

  test("restores terminal tabs and the active tab after restart", async () => {
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();
    await seedWorkspaceInDb(userDataDir, { localPath: projectDir, workspaceName: "demo", gitRoot: null });

    const first = await launchApp([], userDataDir);
    const firstWindow = await first.app.firstWindow();
    // The bottom panel is closed in a fresh layout (as on the website): open it, as a person would.
    await openBottomPanel(firstWindow);

    const newButton = firstWindow.locator(".terminal-new-button");
    await expect(newButton).toBeVisible();
    await newButton.click();
    await expect(firstWindow.locator(".terminal-tab")).toHaveCount(1);
    await newButton.click();
    await expect(firstWindow.locator(".terminal-tab")).toHaveCount(2);

    // Second tab (just created) is active — let the debounced terminal-state save land before closing.
    await new Promise((resolve) => setTimeout(resolve, 800));
    await first.app.close();

    const second = await launchApp([], userDataDir);
    const secondWindow = await second.app.firstWindow();

    await expect(secondWindow.locator(".terminal-tab")).toHaveCount(2, { timeout: 10000 });
    await expect(secondWindow.locator(".terminal-tab").nth(1)).toHaveClass(/terminal-tab-active/);

    await second.close();
  });
});
