---
name: frontend-styling-and-theming
description: Styles CONFLUX renderer UI with Tailwind CSS v4 utilities mapped onto runtime CSS-variable design tokens (styles/tokens.css → styles.css @theme inline), dark/light themes via data-theme, density via data-density, and cn()/class-variance-authority for variants. Use when adding or changing colours, typography, spacing, radii, shadows, themes, density, or when replacing inline styles/hex colours with tokens.
---

# Frontend styling and theming

## Purpose

Every visual value in the renderer resolves to a token so dark/light themes, density and reduced
motion switch at runtime without regenerating CSS. This skill explains how to use, extend and
verify those tokens.

## When to use

- Styling a new component or migrating legacy CSS (`styles/legacy.css`) to utilities.
- Adding a token (new semantic colour, surface, size) or changing a theme value.
- Debugging a colour that is wrong in one theme only, or a utility that does not apply.

## Inputs needed

- The semantic meaning of the value (surface level, text emphasis, status meaning) — not a hex code.
- Both themes' intended appearance (dark is default; light mirrors VS Code Light Modern).
- Contrast requirement (status foregrounds are documented as ≥ 4.5:1 on their surfaces).

## Step-by-step procedure

1. **Read the token sources:** [styles/tokens.css](../../../apps/desktop/src/renderer/src/styles/tokens.css)
   (`:root` scales, `[data-theme="dark"]`, `[data-theme="light"]`, `[data-density]`, `[data-motion="reduced"]`)
   and the mapping in [styles.css](../../../apps/desktop/src/renderer/src/styles.css) (`@theme inline { --color-surface-base: var(--surface-base); … }`).
2. **Pick an existing utility first:** surfaces `bg-surface-{base,raised,sunken,floating,overlay,hover,active,selected,editor,terminal,input}`;
   text `text-fg`, `text-fg-{strong,muted,subtle,disabled,inverse,link}`; borders `border-border-subtle|border|border-strong|border-focus`;
   status pairs `text-{live,info,agent,warn,danger,success,neutral}` + `bg-*-bg`; primary `bg-primary text-primary-fg hover:bg-primary-hover`;
   type `text-2xs … text-display`, `font-mono`; custom utilities `text-label`, `text-heading`, `meta-mono`, `transition-ui`.
3. **If a token is genuinely missing:** add the raw variable to `tokens.css` in **both** theme blocks,
   then map it in the `@theme inline` block of `styles.css` (`--color-<name>: var(--<name>)`). Never add a
   value to only one theme.
4. **Variants** use `cva` (class-variance-authority) like
   [components/ui/button.tsx](../../../apps/desktop/src/renderer/src/components/ui/button.tsx); merge caller classes with
   `cn()` from [lib/cn.ts](../../../apps/desktop/src/renderer/src/lib/cn.ts) (clsx + tailwind-merge, later wins).
5. **Theme/density switching** goes through `useWorkbenchStore().setTheme("dark" | "light" | "system")`
   and `setDensity("compact" | "standard" | "comfortable")`, which set `data-theme`/`data-density` on
   `<html>`. Components never set these attributes themselves. Non-CSS consumers (xterm in
   `terminal/TerminalPane.tsx`) read `data-theme` from `document.documentElement`.
6. **Verify in both themes and at all three densities**; check contrast for any new foreground.
   Run `npx tsc --noEmit -p tsconfig.web.json` in `apps/desktop`; visual specs live in
   `tests/visualRegression.e2e.spec.ts` (with stored snapshots) — update snapshots only for intended changes.

## Project-specific conventions

- The look follows VS Code Dark Modern / Light Modern: neutral grey chrome, small radii, borders over shadows
  (`--shadow-panel: none`). Agent purple (`text-agent`) is reserved for agent identity.
- Fonts are bundled (Inter Variable, JetBrains Mono Variable via `@fontsource-variable`), so they work offline.
- Shell geometry is tokenised (`--shell-titlebar-height`, `--shell-sidebar-min`, `--shell-panel-header-height` …);
  use `h-[var(--shell-panel-header-height)]` rather than a magic number.
- Existing primitives use bracket sizes (`h-[26px]`, `text-[13px]`) to match VS Code metrics; match the
  neighbouring primitive rather than inventing a new size.
- Remote-teammate colours use `remote-hue-<n>` classes defined in `styles.css` (see `shared/teammateColor.ts`).
- Steering: [frontend-standards](../../steering/frontend-standards.md), [accessibility](../../steering/accessibility.md).

## Examples

Real token pair (from `tokens.css`, dark theme):

```css
--status-warn-fg: #e8a33d;
--status-warn-bg: rgba(232, 163, 61, 0.12);
```

Real usage (from `components/ui/button.tsx`):

```ts
danger: "bg-danger-bg text-danger border border-transparent hover:border-danger/50 active:bg-danger/20",
```

Illustrative (hypothetical) new semantic token added correctly:

```css
/* tokens.css — in BOTH [data-theme="dark"] and [data-theme="light"] blocks */
--status-review-fg: …;   /* value per theme, contrast-checked */
/* styles.css @theme inline */
--color-review: var(--status-review-fg);
```

## Checklist

- [ ] No hex/rgb literals or `style={{ color }}` in components.
- [ ] Any new token exists in dark **and** light blocks and is mapped in `@theme inline`.
- [ ] Status colours paired with icon/text; contrast checked in both themes.
- [ ] Checked at compact/standard/comfortable density.
- [ ] Classes merged with `cn()`; variants via `cva`.
- [ ] Visual regression snapshots updated only for intended changes (and stated in handoff).

## Common pitfalls

- Using Tailwind palette classes (`bg-blue-500`, `text-gray-400`): they bypass themes.
- Defining a token only in `:root` so light theme silently inherits the dark value.
- `docs/guides/11-design-system.md` quotes radius values (3/5/8) that differ from `tokens.css` (2/4/6/8);
  the CSS is authoritative.
- Overriding a primitive's internals with long `className` chains instead of adding a variant.

## Handoff notes

State which tokens/utilities were added or changed, screenshots or spec names verifying both themes,
and whether visual snapshots were regenerated. Use [HANDOFF_TEMPLATE.md](../../handoff/HANDOFF_TEMPLATE.md).
