import { describe, expect, it } from "vitest";
import { MAX_ZOOM, MIN_ZOOM, ZOOM_STEP, clampZoom, fitView, panBy, revealRect, wheelZoomFactor, zoomAt, zoomStep } from "./viewport";

describe("viewport", () => {
  it("clamps zoom", () => {
    expect(clampZoom(10)).toBe(MAX_ZOOM);
    expect(clampZoom(0.01)).toBe(MIN_ZOOM);
    expect(clampZoom(1.1)).toBe(1.1);
    expect(clampZoom(Number.NaN)).toBe(1);
  });

  it("zooms around a point, keeping the map point under it in place", () => {
    const view = { x: 10, y: 20, k: 1 };
    const next = zoomAt(view, 2, 110, 120);
    expect(next.k).toBe(2);
    // The map point (100, 100) was at (110, 120) and still is.
    expect(100 * next.k + next.x).toBe(110);
    expect(100 * next.k + next.y).toBe(120);
  });

  it("does not move at the zoom limits", () => {
    const view = { x: 5, y: 5, k: MAX_ZOOM };
    expect(zoomAt(view, MAX_ZOOM * 2, 0, 0)).toBe(view);
  });

  it("steps around the viewport centre", () => {
    const next = zoomStep({ x: 0, y: 0, k: 1 }, 1, { width: 200, height: 100 });
    expect(next.k).toBeCloseTo(ZOOM_STEP);
    expect(next.x).toBeCloseTo(100 - 100 * ZOOM_STEP);
    expect(zoomStep(next, -1, { width: 200, height: 100 }).k).toBeCloseTo(1);
  });

  it("pans", () => {
    expect(panBy({ x: 1, y: 2, k: 1.5 }, 10, -5)).toEqual({ x: 11, y: -3, k: 1.5 });
  });

  it("fits a large map inside the padding, centred", () => {
    const view = fitView({ width: 2000, height: 500 }, { width: 1096, height: 600 }, 48);
    expect(view.k).toBeCloseTo(0.5);
    expect(view.x).toBeCloseTo(48);
    expect(view.y).toBeCloseTo((600 - 250) / 2);
  });

  it("never blows a small map up past 100%, and never zooms out past the minimum", () => {
    expect(fitView({ width: 100, height: 50 }, { width: 1000, height: 800 }).k).toBe(1);
    expect(fitView({ width: 100_000, height: 50 }, { width: 1000, height: 800 }).k).toBe(MIN_ZOOM);
    expect(fitView({ width: 0, height: 0 }, { width: 1000, height: 800 })).toMatchObject({ k: 1 });
  });

  it("reveals a card off screen with the smallest pan, and leaves a visible one alone", () => {
    const view = { x: 0, y: 0, k: 1 };
    const size = { width: 800, height: 600 };
    expect(revealRect(view, { x: 100, y: 100, w: 200, h: 80 }, size)).toBe(view);
    const right = revealRect(view, { x: 900, y: 100, w: 200, h: 80 }, size, 32);
    expect(right).toEqual({ x: 800 - 32 - 1100, y: 0, k: 1 });
    const above = revealRect(view, { x: 100, y: -300, w: 200, h: 80 }, size, 32);
    expect(above).toEqual({ x: 0, y: 332, k: 1 });
  });

  it("turns wheel deltas into a bounded zoom factor (pinch is finer)", () => {
    expect(wheelZoomFactor(-100, 0, false)).toBeGreaterThan(1);
    expect(wheelZoomFactor(100, 0, false)).toBeLessThan(1);
    expect(wheelZoomFactor(-10, 0, true)).toBeGreaterThan(wheelZoomFactor(-10, 0, false));
    expect(wheelZoomFactor(3, 1, false)).toBeCloseTo(wheelZoomFactor(48, 0, false));
    expect(wheelZoomFactor(1e6, 0, false)).toBeCloseTo(wheelZoomFactor(240, 0, false));
  });
});
