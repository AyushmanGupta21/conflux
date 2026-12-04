---
inclusion: fileMatch
fileMatchPattern: ["apps/desktop/src/renderer/**/*.tsx", "apps/desktop/src/renderer/**/*.css"]
---

# CONFLUX — Accessibility

Canonical: [docs/ui-ux.md](../../docs/ui-ux.md) §63–66 and §344–347 (target: WCAG-conscious contrast, keyboard navigation, screen-reader labels, visible focus, reduced motion, clear status text). Token and primitive details: [docs/guides/11-design-system.md](../../docs/guides/11-design-system.md). General renderer rules: [frontend-standards.md](frontend-standards.md).

## Existing guardrail

`apps/desktop/tests/accessibility.e2e.spec.ts` checks icon-button `aria-label`s (e.g. `toggle-left-sidebar-btn` contains "Sidebar"), focus-ring visibility, dialog focus trapping and restoration, file-tree arrow-key navigation, and contrast. `motionSystem.e2e.spec.ts` covers motion behaviour. Run them when you touch the shell, dialogs, the explorer or motion; do not change the labels they assert.

## Semantics and labels

- Use Radix-based primitives from `components/ui` for dialogs, alert dialogs, menus, context menus, popovers, selects, tabs, switches, checkboxes and tooltips — they provide roles, `aria-*`, focus management and Escape handling. Do not re-implement them with `div`s.
- Icon-only buttons need an `aria-label` describing the action (and usually a `Tooltip` with the shortcut). Lucide icons next to text are decorative (`aria-hidden`).
- Every dialog has a `DialogTitle` (and `DialogDescription` when useful). Destructive confirmation uses `AlertDialog`.
- Form controls have a visible `Label`; errors use `FieldError` and are associated with the control (`aria-invalid`, `aria-describedby`).
- Lists use `<ul>/<li>` or the appropriate role; trees use tree semantics with arrow-key navigation as in `workbench/ExplorerView.tsx`.
- Status is never colour-only: agent/run status uses `StatusIcon`/`StatusChip` (icon + colour + label). Live changes that matter (agent waiting for approval, conflict arrived, invitation received) are announced via toast/`aria-live`, not only a colour change.
- Distinguish humans from agents in accessible names too (e.g. "Agent <name> is editing <file>"), not only by avatar shape.

## Keyboard and focus

- Every action reachable by mouse is reachable by keyboard; important actions get a palette command (`palette/commandRegistry.ts`) and, where appropriate, a shortcut in `shortcuts/shortcutRegistry.ts` (central map — do not bind ad-hoc global key listeners).
- Never remove focus indicators. Use the global `:focus-visible` outline or `outline-none focus-visible:shadow-[var(--focus-ring)]`.
- Opening a dialog/popover moves focus into it; closing restores focus to the trigger (Radix does this — don't break it with manual `focus()` calls).
- Escape closes the topmost overlay only. Tab order follows visual order; avoid positive `tabIndex`.
- Monaco and xterm own their own keyboard handling; do not intercept their keys from parent components except through the existing shortcut registry.

## Reduced motion

- `motion/useMotionStore.ts` resolves `system | reduced | full` (honouring `prefers-reduced-motion`) and sets `data-motion` on `<html>`; global CSS in `styles/tokens.css` and `styles.css` disables non-essential motion. Never add per-component `prefers-reduced-motion` checks or bypass the store.
- Editor agent playback uses `editor/editorAnimation.ts` (`auto` picks `lite` under reduced motion or on slow machines). New live/animated indicators must have a non-animated equivalent (static icon + text).
- No looping decorative animation; pulses (`animate-pulse-soft`) only for genuinely live/working states.

## Contrast and text

- Use the semantic tokens (`text-fg`, `text-fg-muted`, tone pairs) — they are tuned for contrast on their surfaces. Do not lower contrast with opacity hacks or raw colours.
- `text-fg-subtle`/`text-2xs` are for secondary metadata only, never for the only copy of essential information.
- Error and empty states say what happened and what the user can do, in text.

## Checklist for a UI change

1. Keyboard-only walkthrough of the new flow (Tab, Shift+Tab, Enter, Space, Escape, arrows).
2. Focus visible at every step; focus restored after dialogs.
3. Icon-only controls labelled; status not colour-only.
4. Reduced motion set to "reduced": flow still understandable, nothing essential hidden.
5. Loading/empty/error states readable and announced where they appear asynchronously.
6. Existing `aria-*`, `role`, `data-testid` preserved; relevant E2E specs re-run.

Deeper audit procedure: [../skills/frontend-accessibility-audit/SKILL.md](../skills/frontend-accessibility-audit/SKILL.md).
