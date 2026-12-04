---
name: frontend-design-system
description: Maintains and extends the CONFLUX renderer design system — shadcn-style primitives in apps/desktop/src/renderer/src/components/ui built on Radix + class-variance-authority + cn(), the components/ui/index.ts barrel, token-backed variants, and the canonical guide docs/guides/11-design-system.md / docs/ui-ux.md. Use when adding a new primitive or variant, changing an existing primitive's API or look, migrating a legacy panel onto primitives, or deciding whether something belongs in components/ui at all.
---

# Frontend design system

## Purpose

`components/ui` is the single vocabulary for the workbench. Changes there ripple through every
panel and many E2E specs, so primitives are added rarely, kept small, token-driven and
accessible by construction (Radix underneath).

## When to use

- Two or more features need the same widget and no primitive exists.
- A primitive needs a new variant/size (e.g. a new `Button` variant, a `Badge` tone).
- Migrating a legacy panel (`styles/legacy.css` classes, raw `<button>`, inline styles) to primitives.

Not for: one-off feature components (use `frontend-component-design`).

## Inputs needed

- The canonical description in [docs/ui-ux.md](../../../docs/ui-ux.md) (e.g. §58 Badge System, §62 Status
  Color System, §69–§72 states) and [docs/guides/11-design-system.md](../../../docs/guides/11-design-system.md).
- At least two concrete call sites that need it.
- Whether a Radix primitive already provides the behaviour (`@radix-ui/react-*` packages already in
  `apps/desktop/package.json`: alert-dialog, avatar, checkbox, context-menu, dialog, dropdown-menu, popover,
  progress, scroll-area, select, separator, slot, switch, tabs, tooltip).

## Step-by-step procedure

1. **Search first:** list `components/ui/` and grep for similar markup. Existing primitives: `Button`, `Badge`/
   `CountBadge`, `Tooltip`, `Kbd`, `Dialog*`, `AlertDialog*`, `DropdownMenu*`, `ContextMenu*`, `Popover*`,
   `Tabs*`, `Switch`, `Checkbox`, `Progress`, `Select*`, `ScrollArea`, `Separator`, `Input`/`Textarea`/`Label`/
   `FieldHint`/`FieldError`, `Skeleton`/`SkeletonLines`/`SkeletonRows`, `EmptyState`, `Resizable*` + `PanelHeader`,
   `Toaster`/`toast`, `StatusIcon`/`StatusDot`/`toVisualStatus`, `StatusChip`/`AgentStatusChip`, `Avatar*`, `agent-arrow`.
2. **Prefer a variant over a new component.** Add it to the `cva` config like
   [button.tsx](../../../apps/desktop/src/renderer/src/components/ui/button.tsx) (`variants.variant`, `variants.size`,
   `defaultVariants`), naming by product meaning (`danger`, `success`), not colour.
3. **New primitive shape** (follow [switch.tsx](../../../apps/desktop/src/renderer/src/components/ui/switch.tsx)):
   kebab-case file in `components/ui/`, `React.forwardRef` over the Radix part, props typed from
   `React.ComponentPropsWithoutRef<typeof X.Root>`, classes via `cn(base, className)`, `displayName` set,
   state styling through Radix data attributes (`data-[state=checked]:…`), token utilities only.
4. **Bake in accessibility:** focusable, labelled API (`aria-label` passthrough), `disabled` honoured,
   `aria-busy` for loading, roles from Radix. Never strip the focus ring.
5. **Export** from [components/ui/index.ts](../../../apps/desktop/src/renderer/src/components/ui/index.ts) (note:
   `status-chip` and `agent-arrow` are currently imported by path, not via the barrel — keep existing imports working).
6. **Document** the primitive/variant in `docs/guides/11-design-system.md` §3 in the same change.
7. **Migrate call sites** carefully (guide §6): keep every `id`, `data-testid`, `role`, `aria-*`, visible text and
   handler; keep a raw `<select>` if an E2E test uses `selectOption` on it.
8. **Verify:** `cd apps/desktop && npx tsc --noEmit -p tsconfig.web.json`; run the E2E specs for migrated screens
   plus `visualRegression.e2e.spec.ts`, `accessibility.e2e.spec.ts`, `uiMaturity.e2e.spec.ts`.

## Project-specific conventions

- Look: VS Code Dark/Light Modern — compact controls (`h-[22px]`–`h-[32px]`), `rounded-[2px]` buttons,
  borders over shadows, one primary action per surface.
- Icons: `lucide-react` only, sized by the primitive (`[&_svg]:size-4`).
- Toasts: `toast` from `components/ui/toaster` (sonner) — not ad-hoc banners unless a spec asserts one.
- Don't add UI dependencies; compose Radix + Tailwind (CLAUDE.md §6).
- Where `11-design-system.md` and source disagree (radius values, `EmptyState` title casing), source wins;
  fix the doc in the same change if you touch that area.
- Steering: [frontend-standards](../../steering/frontend-standards.md), [accessibility](../../steering/accessibility.md).

## Examples

Real variant table excerpt (from `button.tsx`):

```ts
size: {
  xs: "h-[22px] px-2 text-[12px] [&_svg]:size-3.5",
  icon: "h-[26px] w-[26px] p-0 [&_svg]:size-4",
},
```

Illustrative (hypothetical) new `Badge` tone added by meaning:

```ts
tone: { /* existing … */, review: "bg-agent-bg text-agent" }
// docs/guides/11-design-system.md §3: "Badge tones … review (awaiting human review)"
```

## Checklist

- [ ] Searched; no existing primitive/variant covers it; ≥2 call sites.
- [ ] Radix underneath for interactive behaviour; `forwardRef`, `displayName`, `cn`.
- [ ] Token utilities only; works in dark/light and all densities.
- [ ] Keyboard/focus/disabled/loading handled in the primitive.
- [ ] Exported from the barrel; documented in the design-system guide.
- [ ] Migrated call sites keep testids/text; visual + a11y specs run.

## Common pitfalls

- Creating feature-specific primitives (`DeployButton`) in `components/ui`.
- Changing a default variant or size, silently restyling every screen.
- Breaking `asChild` (Radix Slot needs exactly one child — see the comment in `button.tsx`).
- Re-implementing menus/dialogs by hand and losing focus management.

## Handoff notes

List primitives/variants added or changed, call sites migrated, doc sections updated, and specs run.
Use [HANDOFF_TEMPLATE.md](../../handoff/HANDOFF_TEMPLATE.md).
