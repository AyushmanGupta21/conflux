---
name: frontend-component-design
description: Designs and builds React components for the CONFLUX desktop renderer (apps/desktop/src/renderer/src) from the existing shadcn-style primitives in components/ui, Radix, Tailwind token utilities and Lucide icons, with every state covered (normal, loading, empty, error, disabled, success, keyboard/focus) and stable data-testid hooks. Use when creating a new panel, side-bar view, dialog or widget, or when restructuring an existing renderer component.
---

# Frontend component design

## Purpose

Produce renderer components that look and behave like the rest of the CONFLUX workbench:
composed from `components/ui` primitives, bound to design tokens, driven by a zustand store,
and complete in every state. A component that only renders the happy path is not done.

## When to use

- Adding a side-bar view, aux-bar tab, dialog, or editor-group page (e.g. a new `<Feature>View.tsx`).
- Splitting an oversized component or extracting a reusable piece.
- Restyling a legacy panel onto the design system (also see `frontend-design-system`).

Not for: new primitives in `components/ui` (use `frontend-design-system`), state shape
(`frontend-state-management`), or IPC wiring (`api-integration`).

## Inputs needed

- The feature's canonical requirement (`docs/ui-ux.md` section, `docs/tasks.md` task id, or the user request).
- Where it lives in the shell: side-bar view, aux bar, panel tab, dialog, or editor-group page (see `frontend-routing-and-navigation`).
- The store that owns its data (existing `<feature>Store.ts` or a new one).
- Which E2E specs already target the area (search `apps/desktop/tests` for its `data-testid`s).

## Step-by-step procedure

1. **Read before writing.** Open [docs/guides/11-design-system.md](../../../docs/guides/11-design-system.md),
   the closest reference component, and the primitives you will use. Good references:
   [chat/ChatView.tsx](../../../apps/desktop/src/renderer/src/chat/ChatView.tsx) (all states, `role="log"`),
   [shared/MembersDialog.tsx](../../../apps/desktop/src/renderer/src/shared/MembersDialog.tsx) (dialog + form),
   [workbench/ExplorerView.tsx](../../../apps/desktop/src/renderer/src/workbench/ExplorerView.tsx) (virtualized tree).
2. **Search for an existing component** (`grep` the renderer for the noun). Extend rather than duplicate.
3. **Split logic from view.** Pure transforms (grouping, sorting, counting, formatting) go in
   `<feature>Model.ts` with a colocated `<feature>Model.test.ts`; I/O and shared state go in
   `<feature>Store.ts`; the `.tsx` file renders and dispatches.
4. **Compose primitives** from `../components/ui/*` (or the `index.ts` barrel): `Button`, `Input`,
   `Dialog*`, `Select*`, `Tabs*`, `Tooltip`, `EmptyState`, `SkeletonLines`/`SkeletonRows`,
   `PanelHeader`, `StatusIcon`/`StatusChip`, `Badge`, `Kbd`. Merge classes with `cn()` from `lib/cn.ts`.
5. **Lay out with the shell convention** for side-bar views:
   `flex h-full min-h-0 flex-col` → `PanelHeader` → body `min-h-0 flex-1 overflow-auto`.
6. **Cover every state explicitly** (order of checks as in `ChatView.tsx`):
   not-signed-in / precondition → loading (`SkeletonLines`, `aria-busy="true"`) → error
   (`EmptyState tone="danger"` with what failed and what to do) → empty (`EmptyState`) → normal.
   Disabled controls use the `disabled` prop; in-flight actions use `Button loading`.
   Success is a `toast` from `components/ui/toaster` or an inline confirmation an E2E test asserts on.
7. **Keyboard and focus:** native `<button>`/`Button` for actions, `aria-label` on icon-only
   buttons, Radix primitives for menus/dialogs (focus trap + restore come free), no removal of
   the global `:focus-visible` outline.
8. **Add `data-testid`** on the root (`<feature>-view`), lists, rows (`<feature>-row-<id>`), inputs and
   primary buttons. Never rename existing ones without updating every spec that uses them.
9. **Wire it into the shell** if it is a new surface (see `frontend-routing-and-navigation`).
10. **Verify:** `cd apps/desktop && npx tsc --noEmit -p tsconfig.web.json`, `pnpm --filter @conflux/desktop test`,
    and the relevant `*.e2e.spec.ts` (see `frontend-testing`).

## Project-specific conventions

- Text is plain, specific and sentence case: "No messages yet.", "Not sent: <reason>". No marketing tone.
- Lucide icons only (`lucide-react`); no emoji, unicode glyphs or inline `<svg>` for UI icons.
- Colours only through token utilities (`bg-surface-raised`, `text-fg-muted`, `text-danger`, …); never hex.
- Status is never colour alone: pair `text-warn`/`text-danger`/`text-success` with an icon or word.
- Destructive buttons use `variant="danger"` and sit apart (`ml-auto`) from other actions.
- Teammate- or server-provided text is rendered as plain text (React escaping), never `dangerouslySetInnerHTML`.
- Components read stores through selectors: `useChatStore((s) => s.chats[id])`, not the whole store.
- Steering: [frontend-standards](../../steering/frontend-standards.md), [accessibility](../../steering/accessibility.md), [coding-standards](../../steering/coding-standards.md).

## Examples

Real state ladder (abridged from `chat/ChatView.tsx`):

```tsx
if (!chat || (!chat.loaded && chat.loading) || (!chat.loaded && !chat.error)) {
  return <div className="min-h-0 flex-1 px-4 py-3" aria-busy="true"><SkeletonLines lines={5} /></div>;
}
if (!chat.loaded && chat.error) {
  return <EmptyState tone="danger" title="…" description={chat.error} action={/* Retry */} />;
}
```

Illustrative (hypothetical) row for a new list, following the same conventions:

```tsx
<li data-testid={`deploy-row-${d.id}`} className="flex h-[26px] items-center gap-2 px-3 hover:bg-surface-hover">
  <StatusIcon status={d.status} />
  <span className="truncate text-fg">{d.name}</span>
  <Button variant="ghost" size="icon-sm" aria-label={`Open ${d.name}`} className="ml-auto"><ExternalLink /></Button>
</li>
```

## Checklist

- [ ] Reused existing primitives; no new UI library added.
- [ ] Loading, empty, error, disabled, success and focus states all reachable and visually distinct.
- [ ] Icon-only buttons have `aria-label`; dialogs have a title and description.
- [ ] No hex colours, inline `style` colours, or emoji.
- [ ] Pure logic extracted to `<feature>Model.ts` with tests.
- [ ] `data-testid` hooks added; existing ids/labels unchanged.
- [ ] Typecheck and unit tests pass; relevant E2E spec run or explicitly listed as not run.

## Common pitfalls

- Rendering "empty" while the first load is still in flight (check `loaded`, not just `length === 0`).
- Collapsing an error into an empty state, hiding the failure from the person.
- `docs/guides/11-design-system.md` lists radius sizes and an "uppercase" `EmptyState` title that differ
  from the current source (`styles/tokens.css` radii 2/4/6/8 px; `empty-state.tsx` says sentence case).
  Follow the source files; flag the doc drift in the handoff.
- Changing visible text an E2E spec asserts on.

## Handoff notes

Record in [the handoff template](../../handoff/HANDOFF_TEMPLATE.md): new/changed components and their
`data-testid`s, which states were verified and how, checks run (and not run), and any doc drift found.
Follow [handoff-protocol](../../steering/handoff-protocol.md).
