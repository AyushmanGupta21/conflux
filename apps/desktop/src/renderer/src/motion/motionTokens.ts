/**
 * Conflux Motion Design System Tokens (TASK-MOTION-001)
 *
 * Implements canonical duration, easing, and transition tokens per docs/ui-ux.md#595..655, #4473..4491:
 * - Instant (80ms): micro-interactions, tooltip triggers, cursor focus.
 * - Micro (120ms): badge state, checkbox check, button press.
 * - Quick (160ms): tab switch, item dismiss, dropdown toggle.
 * - Standard (220ms): panel toggle, drawer slide, list reorder.
 * - Emphasis (320ms): modal entry, conflict reveal, dialog expand.
 * - Spatial (420ms): workspace layout reshape, major view transitions.
 */

export const MOTION_DURATIONS = {
  instant: "80ms",
  micro: "120ms",
  quick: "160ms",
  standard: "220ms",
  emphasis: "320ms",
  spatial: "420ms",
} as const;

export const MOTION_DURATIONS_MS = {
  instant: 80,
  micro: 120,
  quick: 160,
  standard: 220,
  emphasis: 320,
  spatial: 420,
} as const;

export const MOTION_EASINGS = {
  standard: "cubic-bezier(0.2, 0, 0, 1)",
  enter: "cubic-bezier(0, 0, 0.2, 1)",
  exit: "cubic-bezier(0.4, 0, 1, 1)",
  linear: "linear",
} as const;

export const REDUCED_MOTION_TOKENS = {
  instant: "0ms",
  micro: "0ms",
  quick: "0ms",
  standard: "0ms",
  emphasis: "0ms",
  spatial: "0ms",
} as const;

export type MotionDuration = keyof typeof MOTION_DURATIONS;
export type MotionEasing = keyof typeof MOTION_EASINGS;
