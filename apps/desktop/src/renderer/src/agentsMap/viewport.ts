/**
 * Pan and zoom of the agents map, as plain math (unit tested). A view maps a point of the map
 * to the screen: `screen = map * k + (x, y)`, applied as one CSS transform.
 */

export interface View {
  x: number;
  y: number;
  k: number;
}

export interface Size {
  width: number;
  height: number;
}

export const MIN_ZOOM = 0.3;
export const MAX_ZOOM = 2;
/** One zoom step (buttons, + and -). */
export const ZOOM_STEP = 1.2;
export const FIT_PADDING = 48;

export function clampZoom(k: number): number {
  if (!Number.isFinite(k)) return 1;
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, k));
}

/** Zooms to `k` keeping the map point under the screen point `(px, py)` where it is. */
export function zoomAt(view: View, k: number, px: number, py: number): View {
  const next = clampZoom(k);
  if (next === view.k) return view;
  const wx = (px - view.x) / view.k;
  const wy = (py - view.y) / view.k;
  return { x: px - wx * next, y: py - wy * next, k: next };
}

/** Zooms by one step in (`+1`) or out (`-1`) around the centre of the viewport. */
export function zoomStep(view: View, direction: 1 | -1, viewport: Size): View {
  return zoomAt(view, view.k * (direction > 0 ? ZOOM_STEP : 1 / ZOOM_STEP), viewport.width / 2, viewport.height / 2);
}

export function panBy(view: View, dx: number, dy: number): View {
  return { ...view, x: view.x + dx, y: view.y + dy };
}

/** The whole map, centred, at most at 100% (a small map is not blown up). */
export function fitView(content: Size, viewport: Size, padding = FIT_PADDING): View {
  if (content.width <= 0 || content.height <= 0 || viewport.width <= 0 || viewport.height <= 0) return { x: padding, y: padding, k: 1 };
  const kx = (viewport.width - padding * 2) / content.width;
  const ky = (viewport.height - padding * 2) / content.height;
  const k = clampZoom(Math.min(1, kx, ky));
  return { x: (viewport.width - content.width * k) / 2, y: (viewport.height - content.height * k) / 2, k };
}

/** The smallest pan that brings a map rectangle fully into view (with a margin); unchanged when it is. */
export function revealRect(view: View, rect: { x: number; y: number; w: number; h: number }, viewport: Size, margin = 32): View {
  const left = rect.x * view.k + view.x;
  const top = rect.y * view.k + view.y;
  const right = left + rect.w * view.k;
  const bottom = top + rect.h * view.k;
  let dx = 0;
  let dy = 0;
  if (right > viewport.width - margin) dx = viewport.width - margin - right;
  if (left + dx < margin) dx = margin - left;
  if (bottom > viewport.height - margin) dy = viewport.height - margin - bottom;
  if (top + dy < margin) dy = margin - top;
  return dx === 0 && dy === 0 ? view : panBy(view, dx, dy);
}

/** Zoom factor for one wheel event: a pinch (ctrl + wheel) is finer-grained than a mouse wheel. */
export function wheelZoomFactor(deltaY: number, deltaMode: number, ctrlKey: boolean): number {
  const pixels = deltaMode === 1 ? deltaY * 16 : deltaMode === 2 ? deltaY * 400 : deltaY;
  const clamped = Math.max(-240, Math.min(240, pixels));
  return Math.exp(-clamped * (ctrlKey ? 0.01 : 0.0015));
}
