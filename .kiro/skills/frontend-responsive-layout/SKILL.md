---
name: frontend-responsive-layout
description: Makes CONFLUX desktop renderer layouts adapt to window size, resizable panels, narrow side bars, density and zoom — using react-resizable-panels via components/ui/resizable, min/max panel sizes, persisted layouts in workbenchStore, and overflow/truncation rules. CONFLUX is a Windows desktop app (Tauri, minimum window 960×600) with no phone/tablet breakpoints. Use when a view breaks when its panel is narrow, when adding a resizable region, or when content overflows or truncates badly.
---

# Frontend responsive layout

## Purpose

In CONFLUX "responsive" means: a view stays usable from its panel's minimum width up to a maximised
window, survives sash dragging, collapsing, zen mode, density changes and text zoom. There are no
mobile layouts and no viewport breakpoint system — don't invent one.

## When to use

- A side-bar, aux-bar or panel view clips, wraps or overlaps when narrow.
- Adding a new resizable split or a new editor-group page.
- Sizing a dialog, toolbar or list row that must fit the minimum window.

## Inputs needed

- Which container hosts the view and its size limits (below).
- The view's minimum useful width (what must stay visible: name, status, primary action).
- Whether its split sizes should persist across restarts.

## Step-by-step procedure

1. **Know the real constraints** (from source):
   - Window minimum: `min_inner_size(960.0, 600.0)` in [src-tauri/src/lib.rs](../../../apps/desktop/src-tauri/src/lib.rs).
   - Workbench splits in [workbench/Workbench.tsx](../../../apps/desktop/src/renderer/src/workbench/Workbench.tsx):
     side bar `minSize={200}` `maxSize="45%"`; center `minSize={320}`; editors `minSize={120}`;
     preview `minSize={280}`; bottom panel `minSize={100}`.
   - Aux bar in [workbench/AuxBar.tsx](../../../apps/desktop/src/renderer/src/workbench/AuxBar.tsx):
     `AUX_TEAM_MIN = 240`, `AUX_AGENT_MIN = 300`, default width from `auxWidthFor(view, window.innerWidth)`.
   - Shell tokens in `styles/tokens.css`: `--shell-sidebar-min: 180px`, `--shell-activitybar-width: 48px`, etc.
2. **Build views as flex columns that can shrink:** root `flex h-full min-h-0 flex-col`, scroll body
   `min-h-0 flex-1 overflow-auto`, rows `flex items-center gap-2 min-w-0` with the label `truncate`
   and fixed-width items `shrink-0`. `min-w-0`/`min-h-0` are required or flex children refuse to shrink.
3. **New splits** use `ResizablePanelGroup` / `ResizablePanel` / `ResizableHandle` from
   [components/ui/resizable.tsx](../../../apps/desktop/src/renderer/src/components/ui/resizable.tsx).
   Give every panel an `id`, a `minSize`, and (for persistence) feed `defaultLayout={layouts[groupId]}` and
   save on `onLayoutChanged` only when `meta.isUserInteraction` via `useWorkbenchStore().setLayout(groupId, layout)`.
4. **Narrow widths:** at the panel minimum, hide secondary text before primary actions; move overflow
   actions into a `DropdownMenu` (the activity bar's "more" menu is the pattern); keep icon-only buttons
   labelled with `aria-label`/`Tooltip`.
5. **Long content:** ids, paths and hashes use `font-mono` + `truncate` with the full value in a `title`
   or `Tooltip`; message bodies use `whitespace-pre-wrap break-words` (as in `chat/ChatView.tsx`).
   Long lists virtualize (see `frontend-performance-optimization`).
6. **Dialogs** use `DialogContent size="sm|md|lg|xl|full"`; the body scrolls, the footer stays visible at 600px height.
7. **Density and zoom:** check `data-density` compact/standard/comfortable (`setDensity`). No app-wide UI zoom
   control exists in the renderer, and neither `tauri.conf.json` nor the window builder in `lib.rs` sets a
   WebView zoom option — `TODO: confirm` whether Ctrl +/− zoom is reachable. Either way, Windows display
   scaling (125–200%) applies, so avoid fixed pixel heights on text containers.
8. **Verify** by dragging each sash to its minimum, toggling side bar/aux bar/panel (Ctrl+B etc.), zen mode,
   and the 960×600 window. `tests/windowState.e2e.spec.ts` covers window size persistence.

## Project-specific conventions

- Layout state belongs in `workbenchStore` (`sidebarOpen`, `auxBarOpen`, `panelOpen`, `panelMaximized`,
  `zenMode`, `layouts`), never in component-local DOM measurements shared across components.
- Layouts persist under `conflux.workbench.v1` in `localStorage`; group ids are stable strings
  (`workbench-main`, `workbench-center`, `workbench-editor-preview`). Renaming one drops users' saved sizes.
- Each region is wrapped in `ErrorBoundary region="…"` so one crashing view does not blank the shell.
- Use `ResizeObserver` only when a component must compute geometry (examples: `agentsMap/AgentsMap.tsx`,
  `components/ui/toaster.tsx`), and disconnect it on unmount.
- Steering: [frontend-standards](../../steering/frontend-standards.md), [performance](../../steering/performance.md).

## Examples

Real persisted split (abridged from `Workbench.tsx`):

```tsx
<ResizablePanelGroup id="workbench-main" orientation="horizontal"
  defaultLayout={layouts["workbench-main"]}
  onLayoutChanged={(layout, meta) => { if (meta.isUserInteraction) setLayout("workbench-main", meta.requestedLayout ?? layout); }}>
  <ResizablePanel id="sidebar" defaultSize={300} minSize={200} maxSize="45%" className="bg-surface-raised">…</ResizablePanel>
  <ResizableHandle />
  <ResizablePanel id="center" minSize={320}>…</ResizablePanel>
</ResizablePanelGroup>
```

Illustrative (hypothetical) row that survives a 200px side bar:

```tsx
<div className="flex min-w-0 items-center gap-2 px-3">
  <StatusIcon status={s} className="shrink-0" />
  <span className="min-w-0 flex-1 truncate" title={name}>{name}</span>
  <Button size="icon-sm" variant="ghost" aria-label="More actions" className="shrink-0"><MoreHorizontal /></Button>
</div>
```

## Checklist

- [ ] View usable at its container's `minSize` and at the 960×600 window.
- [ ] Flex children have `min-w-0`/`min-h-0`; text truncates with the full value available.
- [ ] New panels have `id` + `minSize`; persisted layouts saved only on user interaction.
- [ ] Checked in all three densities and with side bar/aux bar/panel toggled and zen mode.
- [ ] No viewport breakpoints (`sm:`/`md:`/`lg:`) used as a substitute for container constraints.

## Common pitfalls

- Using Tailwind viewport breakpoints: they react to the window, not the panel the view lives in.
- Forgetting `min-h-0` on a flex column, so the scroll area grows instead of scrolling.
- Persisting layout on every programmatic resize, overwriting the person's saved sizes.
- Fixed `h-[NNpx]` on multi-line text that clips under OS scaling.

## Handoff notes

Report the widths/heights tested, any new panel ids or persisted group ids, and open zoom questions.
Use [HANDOFF_TEMPLATE.md](../../handoff/HANDOFF_TEMPLATE.md).
