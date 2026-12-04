---
name: frontend-accessibility-audit
description: Audits and fixes accessibility in the CONFLUX desktop renderer — keyboard operation, visible focus, accessible names on icon-only buttons, Radix dialog focus trap/restore, tree/list roles, aria-live regions, colour-not-alone status, contrast in dark and light themes, and reduced motion — against docs/ui-ux.md §63–§72 and tests/accessibility.e2e.spec.ts. Use when reviewing a new or changed screen for accessibility, fixing an a11y bug, or before marking a UI task done.
---

# Frontend accessibility audit

## Purpose

CONFLUX is keyboard-first (docs/ui-ux.md §64) and must be usable with a screen reader, at high
contrast, and with reduced motion. This skill is a repeatable audit for one screen or component,
producing fixes plus evidence.

## When to use

- Before completing any renderer UI task (part of the definition of done).
- When a component adds icon-only buttons, custom keyboard handling, a list/tree, a dialog, or live updates.
- When restyling colours or status indicators.

## Inputs needed

- The component/screen and how to reach it (activity-bar item, command palette command, dialog trigger).
- Its `data-testid`s and the E2E spec that opens it, if any.
- Canonical rules: [docs/ui-ux.md](../../../docs/ui-ux.md) §63 Accessibility, §64 Keyboard-First, §65 Focus,
  §66 Reduced Motion, §67 Screen Reader Structure, §68 Tooltip Rules, §72 Error States.

## Step-by-step procedure

1. **Keyboard pass (no mouse).** Reach the screen via shortcut or command palette (Ctrl+Shift+P).
   Tab order is logical; every action is reachable; Enter/Space activate; Escape closes overlays and
   returns focus to the trigger; arrow keys move within trees/menus/tabs (Radix provides this for
   menus, tabs, selects). Shortcuts must be registered in `shortcuts/shortcutRegistry.ts` (which guards
   input targets) and listed in `workbench/ShortcutsDialog.tsx`.
2. **Focus visibility.** The global rule in `styles.css` (`:focus-visible { outline: 2px solid var(--border-focus) }`)
   must not be overridden with `outline-none` unless a replacement ring (`focus-visible:shadow-[var(--focus-ring)]`) is added.
3. **Names and roles.** Icon-only `Button`s have `aria-label` (and usually a `Tooltip`). Inputs have a
   `Label htmlFor` or `aria-label`. Trees use `role="tree"`/`treeitem` with roving tabindex
   (`workbench/ExplorerView.tsx`). Live regions: chat uses `role="log" aria-live="polite"`
   (`chat/ChatView.tsx`); status changes use `role="status"`; errors use `role="alert"` (`FieldError`,
   `EmptyState tone="danger"`). Decorative avatars/icons get `aria-hidden`.
4. **Dialogs.** Use `Dialog`/`AlertDialog` from `components/ui` (Radix: `role="dialog"`, `aria-modal`,
   focus trap, restore). Provide `DialogTitle` and `DialogDescription` (or `aria-describedby`).
5. **Colour and contrast.** Status is shown with icon + text, not colour alone (`StatusIcon`, `StatusChip`).
   Check text ≥ 4.5:1 in both `data-theme="dark"` and `"light"`; `tokens.css` documents the status
   foreground contrast targets. Switch themes via the settings menu or `useWorkbenchStore().setTheme`.
6. **Reduced motion.** Set the app preference to reduced (`useMotionStore().setPreference("reduced")`,
   exposed in the activity-bar settings menu) and with OS reduced motion; nothing essential may depend on
   animation (see `frontend-animation-and-motion`).
7. **States.** Loading uses `aria-busy="true"`; disabled controls use the `disabled` attribute (not just styling);
   error text says what failed and what to do.
8. **Automate what you found.** Extend [tests/accessibility.e2e.spec.ts](../../../apps/desktop/tests/accessibility.e2e.spec.ts)
   or the feature's spec with assertions like `getAttribute("aria-label")`, `toBeFocused()`, Escape → focus
   restored. No axe-core tooling is installed; don't add a dependency without agreement.
9. **Record results** per finding: element, rule, fix, evidence (spec name or manual step).

## Project-specific conventions

- Prefer Radix-backed primitives over custom keyboard code; custom handlers only for trees, the agents map
  (`agentsMap/AgentsMap.tsx` documents arrows/Enter/0) and editors.
- Tooltips are for icon-only actions, terms and shortcuts (§68), never the only place critical info lives.
- Teammate colours (`remote-hue-*`) always come with a name or avatar initial.
- Text is plain and specific; error copy follows §72.
- Steering: [accessibility](../../steering/accessibility.md), [frontend-standards](../../steering/frontend-standards.md),
  [testing-standards](../../steering/testing-standards.md).

## Examples

Real assertion pattern (from `accessibility.e2e.spec.ts`):

```ts
const sidebarToggle = page.locator('[data-testid="toggle-left-sidebar-btn"]');
const sidebarLabel = await sidebarToggle.getAttribute("aria-label");
expect(sidebarLabel).toContain("Sidebar");
```

Illustrative (hypothetical) audit finding written up for a handoff:

```text
[A11Y-1] deploy-row "Open" button — icon-only, no accessible name (§63).
Fix: aria-label={`Open ${d.name}`} + Tooltip. Evidence: deployIntegration spec asserts aria-label.
```

## Checklist

- [ ] Full keyboard path works; Escape restores focus to the trigger.
- [ ] Focus ring visible on every interactive element in both themes.
- [ ] Every icon-only control has an accessible name; inputs are labelled.
- [ ] Correct roles: dialog, tree/treeitem, log/status/alert where appropriate.
- [ ] Status never relies on colour alone; contrast ≥ 4.5:1 for text in dark and light.
- [ ] Reduced motion (app setting and OS) leaves everything usable.
- [ ] Findings automated in an E2E spec where feasible.

## Common pitfalls

- Adding `outline-none` for aesthetics and losing focus visibility.
- `div onClick` instead of `Button` (no keyboard, no role).
- `aria-live="assertive"` for routine updates (interrupts screen-reader users); use `polite`.
- Disabling a button with only `opacity-50`.
- Shortcuts that fire while typing in an input (register through `shortcutRegistry` which guards this).

## Handoff notes

List findings with status (fixed / deferred with reason), specs added or updated, and themes/modes
verified. Use [HANDOFF_TEMPLATE.md](../../handoff/HANDOFF_TEMPLATE.md).
