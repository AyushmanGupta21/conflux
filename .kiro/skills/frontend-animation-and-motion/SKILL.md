---
name: frontend-animation-and-motion
description: Adds purposeful, restrained motion to the CONFLUX desktop renderer using the tokenised CSS motion system (--duration-*/--ease-* in styles/tokens.css, animate-* and transition-ui utilities in styles.css, motion/motionTokens.ts), the app reduced-motion preference (motion/useMotionStore.ts → data-motion on <html>), and the Full/Lite/Off agent-edit playback (editor/editorAnimation.ts). Use when animating a state change, panel, dialog, list entry, status, or agent activity, or when fixing motion that ignores reduced motion.
---

# Frontend animation and motion

## Purpose

Motion in CONFLUX communicates state, hierarchy, causality and focus (agents.md §6) — never decoration.
It must collapse cleanly when the person or the OS asks for reduced motion, and must stay cheap on
slow machines.

## When to use

- A state change needs a cue (agent started/finished, verification passed, conflict appeared).
- A panel, dialog, toast or list entry appears/disappears.
- An animation runs while reduced motion is on, or janks on a slow machine.

## Inputs needed

- What the motion communicates, in one sentence (if you can't write it, don't animate).
- The relevant section of [docs/ui-ux.md](../../../docs/ui-ux.md) (§66 Reduced Motion; motion token
  sections referenced from `motion/motionTokens.ts`).
- Whether it is a one-shot transition (CSS) or continuous/JS-driven playback.

## Step-by-step procedure

1. **Read the system:** duration/easing tokens in
   [styles/tokens.css](../../../apps/desktop/src/renderer/src/styles/tokens.css)
   (`--duration-instant 80ms`, `micro 120`, `quick 160`, `standard 220`, `emphasis 320`, `spatial 420`;
   `--ease-standard|enter|exit|spring`), the same values in
   [motion/motionTokens.ts](../../../apps/desktop/src/renderer/src/motion/motionTokens.ts) for JS, and the
   utilities in [styles.css](../../../apps/desktop/src/renderer/src/styles.css).
2. **Pick an existing utility first:** `transition-ui` (colour/bg/border/shadow/opacity/transform at
   `--duration-quick`), `animate-fade-in`, `animate-scale-in` (dialogs/menus), `animate-slide-up|down|left|right`
   (panels/toasts), `animate-pulse-soft` (live/working only), `animate-spin-slow` (spinners),
   `animate-status-settle`, `animate-shimmer` (skeletons). Choose the duration by role:
   micro-interactions instant/micro, toggles quick, panels standard, dialogs/conflict reveal emphasis.
3. **If you need a new keyframe**, define `@keyframes cx-<name>` and an `@utility animate-<name>` in
   `styles.css` using `var(--duration-*)` and `var(--ease-*)` — never a literal like `0.3s` — and animate only
   `transform`/`opacity`.
4. **Reduced motion is global for CSS:** `useMotionStore` sets `data-motion="reduced"|"full"` on `<html>`;
   `tokens.css` zeroes every `--duration-*`, and `styles.css` forces `animation-duration: 0.01ms` /
   `iteration-count: 1` under `[data-motion="reduced"]`. Token-based CSS needs no per-component check.
5. **JS-driven motion** must read `useMotionStore((s) => s.isReducedMotion)` and skip or simplify
   (examples: `team/teamToasts.tsx`, `editor/conflictZone.tsx` drops the `is-entering` class when reduced).
6. **Continuous playback** (agent edits, cursors) follows [editor/editorAnimation.ts](../../../apps/desktop/src/renderer/src/editor/editorAnimation.ts):
   setting `auto|full|lite|off`; `chooseEditorAnimation` returns Lite when reduced motion is on or the
   session measured a slow machine. Reduced motion still conveys the change (final state + short fade), it
   doesn't hide it.
7. **Verify** with the app preference set to reduced (activity-bar settings menu, or
   `useMotionStore.getState().setPreference("reduced")`) and with OS reduced motion; run
   [tests/motionSystem.e2e.spec.ts](../../../apps/desktop/tests/motionSystem.e2e.spec.ts) and update it when
   you add a motion primitive. Update `motion/motionTokens.test.ts` if tokens change.

## Project-specific conventions

- The `motion` package (^14) is listed in `apps/desktop/package.json`, but no renderer source imports it
  today; all current motion is CSS plus small JS playback. Prefer CSS; adopting `motion/react` is a design
  decision to justify in the handoff.
- No decorative loops; `animate-pulse-soft` only for genuinely live/working states.
- Preference values: `"system" | "reduced" | "full"`, persisted in `localStorage` key `conflux_motion_preference`;
  `initSystemListener()` is started once in `workbench/Workbench.tsx`.
- Steering: [frontend-standards](../../steering/frontend-standards.md), [accessibility](../../steering/accessibility.md),
  [performance](../../steering/performance.md).

## Examples

Real utility definition (from `styles.css`):

```css
@utility animate-scale-in {
  animation: cx-scale-in var(--duration-standard) var(--ease-enter) both;
}
```

Real JS guard (from `editor/conflictZone.tsx`):

```tsx
const reduced = useMotionStore((s) => s.isReducedMotion);
<div className={cn("conflict-card", !reduced && "is-entering")}>…</div>
```

Illustrative (hypothetical) status cue on run completion:

```tsx
<StatusIcon status={run.status} className={cn(justFinished && "animate-status-settle")} />
```

## Checklist

- [ ] The motion has a stated purpose (state/hierarchy/causality/focus).
- [ ] Uses duration/easing tokens; no literal timings.
- [ ] Animates transform/opacity only.
- [ ] Works with app reduced motion and OS reduced motion; information still conveyed.
- [ ] JS-driven motion reads `isReducedMotion`.
- [ ] `motionSystem.e2e.spec.ts` (and token tests) updated/run.

## Common pitfalls

- Adding `@media (prefers-reduced-motion)` per component instead of relying on `data-motion` (the
  in-app preference would be ignored). A few legacy rules do both; new code shouldn't need either.
- Infinite animations on idle items (distracting, costs CPU).
- Using `setTimeout` choreography that blocks interaction until the animation ends.
- Hiding a state change entirely under reduced motion instead of showing the final state.

## Handoff notes

Describe each animation's purpose, tokens used, reduced-motion behaviour, and specs run.
Use [HANDOFF_TEMPLATE.md](../../handoff/HANDOFF_TEMPLATE.md).
