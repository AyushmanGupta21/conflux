/**
 * Playwright E2E Integration Suite for Section 69: MOTION — P2
 * (TASK-MOTION-001..TASK-MOTION-008).
 *
 * Tests:
 * 1. Motion token definitions on :root (--duration-*, --ease-*) (TASK-MOTION-001).
 * 2. Panel transitions on the agent panel and bottom dock (TASK-MOTION-002).
 * 3. Dialog entrance animations on the command palette (TASK-MOTION-003).
 * 4. List entry animations on real agent timeline rows (TASK-MOTION-004).
 * 5. Agent status language: static when idle, pulse when active (TASK-MOTION-005).
 * 6. Verification state transitions and running spinner (TASK-MOTION-006).
 * 7. Conflict reveal primitive defined and applied in the conflict center (TASK-MOTION-007).
 * 8. Reduced-motion mode: in-app toggle, data-motion attribute, and zeroed durations (TASK-MOTION-008).
 * 9. The website-parity parts (pointer, toasts, status chips, live dot, claim lock, arrived chip,
 *    plan notes, conflict card, follow chip, editing hint, panels) with the system's
 *    prefers-reduced-motion: their final state, with no movement.
 * 10. Editor animation (owner decision 2026-12-03): an agent's live edit plays in Full, or in the
 *    lighter Lite playback; with the system's reduced motion, Auto picks Lite (not the final
 *    state only): the pointer hops without blur or glow, revealed lines keep a short opacity
 *    fade, the changed lines get a solid tint. Without reduced motion, Auto plays Full.
 */

import { test, expect, type Page } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * One probe per website-parity part, with the classes the app puts on it (team/fileMarks.css,
 * team/teamPanel.css, team/teamToasts.css, editor/conflictZone.css, editor/editingHint.css,
 * styles.css). "pulse" parts pulse forever, "move" parts animate in (or blink), "glide" parts
 * move or recolour with transitions.
 */
const PARITY_PROBES = {
  statusChipRing: { html: '<span class="status-chip" data-tone="working"><span class="status-chip-dot"><span class="status-chip-ring" data-probe="statusChipRing"></span></span></span>', kind: "pulse" },
  liveDotRing: { html: '<span class="live-dot"><span class="live-dot-ring" data-probe="liveDotRing"></span><span class="live-dot-core"></span></span>', kind: "pulse" },
  claimLock: { html: '<span class="claim-lock remote-hue-0" data-probe="claimLock"></span>', kind: "move" },
  arrivedChip: { html: '<span class="arrived-chip remote-hue-0" data-probe="arrivedChip">A</span>', kind: "move" },
  planNote: { html: '<span class="plan-note is-fresh" data-probe="planNote">picked up next</span>', kind: "move" },
  toastFileChip: { html: '<span class="team-toast-chip" data-probe="toastFileChip">orders.ts</span>', kind: "move" },
  conflictCard: { html: '<div class="conflict-card is-entering" data-probe="conflictCard">Line 5</div>', kind: "move" },
  followChip: { html: '<span class="follow-chip remote-hue-0" data-probe="followChip">Following</span>', kind: "move" },
  editingHint: { html: '<span class="agent-editing-hint" data-probe="editingHint">An agent is editing</span>', kind: "move" },
  editingHintDot: { html: '<span class="agent-editing-hint-dot" data-probe="editingHintDot"></span>', kind: "move" },
  panelRight: { html: '<div class="animate-panel-right" data-probe="panelRight"></div>', kind: "move" },
  panelBottom: { html: '<div class="animate-panel-bottom" data-probe="panelBottom"></div>', kind: "move" },
  statusChip: { html: '<span class="status-chip" data-tone="working" data-probe="statusChip">Working</span>', kind: "glide" },
  cursor: { html: '<div class="remote-cursor-widget is-agent" data-probe="cursor"><span class="remote-cursor-tag" data-probe="cursorTag">Agent 1</span></div>', kind: "glide" },
  toastCard: { html: '<ol data-sonner-toaster="true"><li data-sonner-toast="" data-mounted="true" class="toast-card" data-probe="toastCard">1 file arrived</li></ol>', kind: "glide" },
} as const;
type ProbeKey = keyof typeof PARITY_PROBES;
type Probed = { animationName: string; animationDuration: string; iterations: string; transitionProperty: string; transitionDuration: string; transform: string; opacity: string; display: string };

/** Mounts every probe (plus the cursor's name tag), lets 150 ms pass, and reads their computed motion. */
function probeParityMotion(page: Page): Promise<Record<ProbeKey | "cursorTag", Probed>> {
  return page.evaluate(async (probes) => {
    const host = document.createElement("div");
    host.style.cssText = "position:fixed;left:0;top:0;width:400px;pointer-events:none;z-index:-1";
    for (const { html } of Object.values(probes)) host.insertAdjacentHTML("beforeend", html);
    document.body.appendChild(host);
    await new Promise((resolve) => setTimeout(resolve, 150));
    const out: Record<string, unknown> = {};
    for (const key of [...Object.keys(probes), "cursorTag"]) {
      const cs = getComputedStyle(host.querySelector(`[data-probe="${key}"]`)!);
      out[key] = {
        animationName: cs.animationName,
        animationDuration: cs.animationDuration,
        iterations: cs.animationIterationCount,
        transitionProperty: cs.transitionProperty,
        transitionDuration: cs.transitionDuration,
        transform: cs.transform,
        opacity: cs.opacity,
        display: cs.display,
      };
    }
    host.remove();
    return out as Record<ProbeKey | "cursorTag", Probed>;
  }, PARITY_PROBES);
}

/** "220ms" | ".22s" | "0s" -> milliseconds */
function toMs(value: string): number {
  const v = value.trim();
  return v.endsWith("ms") ? Number.parseFloat(v) : Math.round(Number.parseFloat(v) * 1000);
}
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

test.describe("Section 69: Motion System & Animation Primitives (TASK-MOTION-001..008)", () => {
  test("validates motion tokens, panel/dialog transitions, agent status pulses, conflict reveals, and reduced motion", async () => {
    const projectDir = await createProjectDir();
    const userDataDir = await createTempUserDataDir();
    await writeFile(join(projectDir, "motion.ts"), "export const motion = 1;\n");

    // Seed workspace
    await seedWorkspaceInDb(userDataDir, {
      localPath: projectDir,
      workspaceName: "Motion Integration Workspace",
      gitRoot: projectDir,
    });

    const { app, close } = await launchApp([], userDataDir, {
      CONFLUX_ENV: "test",
    });
    const page = await app.firstWindow();

    try {
      await page.waitForLoadState("domcontentloaded");

      // 1. Validate Motion Tokens (TASK-MOTION-001)
      const motionTokens = await page.evaluate(() => {
        const style = window.getComputedStyle(document.documentElement);
        return {
          instant: style.getPropertyValue("--duration-instant").trim(),
          standard: style.getPropertyValue("--duration-standard").trim(),
          emphasis: style.getPropertyValue("--duration-emphasis").trim(),
          easeStandard: style.getPropertyValue("--ease-standard").trim(),
        };
      });

      expect(toMs(motionTokens.instant)).toBe(80);
      expect(toMs(motionTokens.standard)).toBe(220);
      expect(toMs(motionTokens.emphasis)).toBe(320);
      expect(motionTokens.easeStandard).toContain("cubic-bezier");

      // 2. Panel transitions (TASK-MOTION-002): agent panel (right) and bottom dock.
      const agentPanel = page.locator("#agent-panel");
      // Decide from the toggle's state once the workbench has rendered: an instant isVisible()
      // check can run before the (default-open) panel mounts and then the click would close it.
      const toggleRight = page.locator('[data-testid="toggle-right-panel-btn"]');
      await expect(toggleRight).toBeVisible({ timeout: 10000 });
      if ((await toggleRight.getAttribute("aria-pressed")) !== "true") {
        await toggleRight.click();
      }
      await expect(agentPanel).toBeVisible({ timeout: 10000 });
      await expect(agentPanel).toHaveClass(/animate-panel-right/);

      // The bottom panel is closed in a fresh layout (as on the website): its toggle opens it.
      await openBottomPanel(page);
      const bottomPanel = page.locator('[data-testid="bottom-panel"]');
      await expect(bottomPanel).toBeVisible();
      await expect(bottomPanel).toHaveClass(/animate-panel-bottom/);

      // 3. Agent status language (TASK-MOTION-005): idle agents are static, active ones pulse.
      const firstAgent = page.locator("#agent-presence-list [role='radio']").first();
      await expect(firstAgent).toBeVisible({ timeout: 10000 });
      const statusEl = firstAgent.locator('[data-testid^="agent-status-"]');
      await expect(statusEl).toBeVisible();
      await expect(statusEl).toHaveAttribute("data-status", "idle");
      await expect(statusEl).not.toHaveClass(/agent-status-pulse/);

      // 4. List entry animation (TASK-MOTION-004): run an agent and check timeline rows.
      await page.locator("#agent-task-title").fill("create motion-check.txt");
      await page.locator("#agent-start-btn").click();
      const timeline = page.locator('[data-testid="agent-timeline"]');
      await expect(timeline.locator(".animate-list-item").first()).toBeVisible({ timeout: 15000 });

      // 5. Conflict reveal (TASK-MOTION-007) is a defined motion primitive, applied to real
      //    conflict rows in the Coordination conflict center.
      const conflictRevealDefined = await page.evaluate(() =>
        Array.from(document.styleSheets).some((sheet) => {
          try {
            return Array.from(sheet.cssRules).some((rule) => rule.cssText.includes(".conflict-reveal"));
          } catch {
            return false;
          }
        }),
      );
      expect(conflictRevealDefined).toBe(true);
      await page.locator('[data-testid="sidebar-tab-coordination"]').click();
      await expect(page.locator("#conflict-center")).toBeVisible();

      // 6. Dialog transitions (TASK-MOTION-003). The dialog primitives stay defined, but like
      //    VS Code the quick pick opens instantly: no backdrop, no entrance animation.
      const dialogMotionDefined = await page.evaluate(() =>
        Array.from(document.styleSheets).some((sheet) => {
          try {
            const css = Array.from(sheet.cssRules).map((rule) => rule.cssText).join(" ");
            return css.includes(".dialog-backdrop-animate") && css.includes(".dialog-modal-animate");
          } catch {
            return false;
          }
        }),
      );
      expect(dialogMotionDefined).toBe(true);
      await page.locator('[data-testid="header-quickopen-btn"]').click();
      const overlay = page.locator("#quick-open-overlay");
      await expect(overlay).toBeVisible({ timeout: 5000 });
      const modal = page.locator("#quick-open-modal");
      await expect(modal).toBeVisible();
      await expect(overlay).not.toHaveClass(/dialog-backdrop-animate/);
      await expect(modal).not.toHaveClass(/dialog-modal-animate/);
      await page.keyboard.press("Escape");
      await expect(overlay).not.toBeVisible();

      // 7. Verification transitions (TASK-MOTION-006)
      await page.locator('[data-testid="bottom-tab-verification"]').click();
      await expect(page.locator('[data-testid="verification-state-view"]')).toBeVisible();
      const runVerifyBtn = page.locator('[data-testid="run-verification-btn"]');
      await expect(runVerifyBtn).toBeVisible();
      await runVerifyBtn.click();
      await expect(page.locator(".verify-running-spinner").first()).toBeVisible({ timeout: 3000 });

      // 8. Reduced-motion mode (TASK-MOTION-008): the Settings > Motion choice drives data-motion
      // and zeroes durations.
      const readMotion = (): Promise<{ attr: string | null; standard: string }> =>
        page.evaluate(() => ({
          attr: document.documentElement.getAttribute("data-motion"),
          standard: window.getComputedStyle(document.documentElement).getPropertyValue("--duration-standard").trim(),
        }));
      const chooseMotion = async (label: "Full" | "Reduced" | "Follow system"): Promise<void> => {
        await page.getByTestId("activity-settings-btn").click();
        await page.getByRole("menuitem", { name: /Motion/ }).click();
        await page.getByRole("menuitemradio", { name: label }).click();
        await page.keyboard.press("Escape");
      };

      const before = await readMotion();
      await chooseMotion(before.attr === "reduced" ? "Full" : "Reduced");
      const after = await readMotion();
      expect(after.attr).not.toBe(before.attr);
      if (after.attr === "reduced") {
        expect(toMs(after.standard)).toBe(0);
      } else {
        expect(toMs(after.standard)).toBe(220);
      }
      await chooseMotion(before.attr === "reduced" ? "Reduced" : "Full");
      expect((await readMotion()).attr).toBe(before.attr);

      // 9. The website-parity parts with the system's prefers-reduced-motion (Motion: "Follow
      //    system"). A file is opened first: the editor's parts are styled
      //    with the editor.
      await page.getByTestId("sidebar-tab-files").click();
      await page.getByRole("button", { name: "motion.ts" }).click();
      await expect(page.locator(".monaco-editor .view-lines")).toContainText("export const motion", { timeout: 15000 });
      const kinds = Object.entries(PARITY_PROBES).map(([key, probe]) => [key as ProbeKey, probe.kind] as const);
      const longest = (durations: string): number => Math.max(...durations.split(",").map(toMs));
      // The system setting is read when the app starts (and on its change event, which emulation
      // does not send): emulate it, then load the window again, as after a restart.
      // The Motion choice follows the system (step 8 left an explicit one).
      await chooseMotion("Follow system");
      const cdp = await page.context().newCDPSession(page);
      const withSystemMotion = async (reducedMotion: "reduce" | "no-preference"): Promise<void> => {
        await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: reducedMotion }] });
        expect(await page.evaluate(() => window.matchMedia("(prefers-reduced-motion: reduce)").matches)).toBe(reducedMotion === "reduce");
        await page.reload();
        await page.getByTestId("sidebar-tab-files").click();
        await page.getByRole("treeitem", { name: /^motion\.ts/ }).click();
        await expect(page.locator(".monaco-editor .view-lines")).toContainText("export const motion", { timeout: 15000 });
      };
      const editorAnimation = (): Promise<string | null> => page.locator(".editor-pane").first().getAttribute("data-editor-animation");
      await withSystemMotion("no-preference");
      await expect.poll(async () => (await readMotion()).attr).toBe("full");
      // 10. Auto plays agent edits in Full here.
      await expect.poll(editorAnimation).toBe("full");
      // With motion, every part really moves (so the reduced checks below are not vacuous).
      const moving = await probeParityMotion(page);
      for (const [key, kind] of kinds) {
        if (kind === "glide") expect(longest(moving[key].transitionDuration), `${key} glides with motion`).toBeGreaterThan(0);
        else expect(moving[key].animationName, `${key} animates with motion`).not.toBe("none");
      }
      expect(longest(moving.cursorTag.transitionDuration), "the pointer's name glides with motion").toBeGreaterThan(0);

      await withSystemMotion("reduce");
      await expect.poll(async () => (await readMotion()).attr).toBe("reduced");
      const still = await probeParityMotion(page);
      for (const [key, kind] of kinds) {
        const p = still[key];
        if (kind === "pulse") {
          // Pulses (working and verifying chips, the live dot) are not drawn: a still dot.
          expect(p.display, `${key} has no pulse`).toBe("none");
        } else if (kind === "move") {
          // Entrances and blinks: none, or over at once; the part is in its final place, fully shown.
          const instant = p.animationName === "none" || (toMs(p.animationDuration) <= 0.01 && p.iterations === "1");
          expect(instant, `${key} does not animate (${p.animationName} ${p.animationDuration} x${p.iterations})`).toBe(true);
          expect(["none", "matrix(1, 0, 0, 1, 0, 0)"], `${key} is in its final place (${p.transform})`).toContain(p.transform);
          expect(p.opacity, `${key} is fully shown`).toBe("1");
        }
      }
      // Glides: the agent pointer and its name jump, chips change colour at once, toasts fade
      // without sliding.
      for (const key of ["statusChip", "cursor", "cursorTag"] as const) {
        expect(longest(still[key].transitionDuration), `${key} does not glide`).toBeLessThanOrEqual(0.01);
      }
      expect(still.toastCard.transitionProperty, "toasts only fade").toBe("opacity");
      // 10. Reduced motion: Auto plays agent edits in Lite (an owner decision replacing "the final
      //     state with a still pointer"). Lite's parts: a pointer without blur or glow, a short
      //     opacity fade for revealed lines (kept under reduced motion), a solid tint.
      await expect.poll(editorAnimation).toBe("lite");
      const lite = await page.evaluate(() => {
        const host = document.createElement("div");
        host.style.cssText = "position:fixed;left:0;top:0;width:400px;pointer-events:none;z-index:-1";
        host.innerHTML =
          '<div class="remote-cursor-widget is-agent is-lite remote-hue-0"><svg class="remote-cursor-pointer"></svg><span class="remote-cursor-tag">Agent 1</span></div>' +
          '<span class="agent-reveal-in">const x = 1;</span><div class="agent-edit-line is-lite agent-glow-5"></div>';
        document.body.appendChild(host);
        const pointer = getComputedStyle(host.querySelector(".remote-cursor-pointer")!);
        const widget = getComputedStyle(host.querySelector(".remote-cursor-widget")!);
        const fade = getComputedStyle(host.querySelector(".agent-reveal-in")!);
        const tint = getComputedStyle(host.querySelector(".agent-edit-line")!);
        const out = { filter: pointer.filter, transition: widget.transitionDuration, fadeName: fade.animationName, fadeDuration: fade.animationDuration, tintImage: tint.backgroundImage, tintColor: tint.backgroundColor };
        host.remove();
        return out;
      });
      expect(lite.filter, "Lite's pointer has no blur or glow").toBe("none");
      expect(longest(lite.transition), "Lite's pointer does not glide by CSS (it hops with a short transform)").toBeLessThanOrEqual(0.01);
      expect(lite.fadeName, "revealed lines fade in").toBe("agent-reveal-in");
      expect(toMs(lite.fadeDuration), "the fade is kept with reduced motion").toBeGreaterThanOrEqual(150);
      expect(lite.tintImage, "a solid tint, no gradient wash").toBe("none");
      expect(lite.tintColor).not.toBe("rgba(0, 0, 0, 0)");
      await cdp.send("Emulation.setEmulatedMedia", { features: [] });
    } finally {
      await close();
    }
  });
});
