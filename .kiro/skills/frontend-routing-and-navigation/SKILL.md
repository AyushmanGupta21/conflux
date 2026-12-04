---
name: frontend-routing-and-navigation
description: Adds or changes navigation in the CONFLUX desktop renderer, which has NO URL router — views are selected through workbench/workbenchStore.ts (SideBarView / ActivityItem unions, activate, showSidebarView, editor-group pages), surfaced via ActivityBar.tsx, SideBar.tsx, command palette commands (palette/commandRegistry.ts), keyboard shortcuts (shortcuts/shortcutRegistry.ts, ShortcutsDialog.tsx) and an allowlisted conflux:// deep-link path in Rust (domains/deeplink.rs). Use when adding a new view or page, a "go to X" action, a shortcut, a palette command, or a deep link.
---

# Frontend routing and navigation

## Purpose

Navigation in CONFLUX is application state, not URLs. A "route" is a value in `workbenchStore`;
links are store actions; deep links are validated in Rust before the renderer hears about them.
Do not add react-router or hash routing — the shell (VS Code-style workbench) depends on several
regions being visible at once.

## When to use

- Adding a side-bar view, aux-bar tab, panel tab, or editor-group page (like Sessions, Agents Map, People).
- Adding "open X" from a toast, notification, command or shortcut.
- Adding or changing a `conflux://` deep link.

## Inputs needed

- Which region the view belongs to: side bar (`SideBarView`), aux bar (`AuxView` "team" | "agent"),
  bottom panel (`PanelTab`), or editor group (`sessionsOpen` / `agentsMapOpen` / `peopleOpen`).
- Whether it needs an open folder (most side-bar views do; `files`, `search`, `shared`, `chat` don't).
- Label, Lucide icon, optional shortcut, and whether it belongs in the "More views" overflow.

## Step-by-step procedure

1. **Read** [workbench/workbenchStore.ts](../../../apps/desktop/src/renderer/src/workbench/workbenchStore.ts),
   [workbench/ActivityBar.tsx](../../../apps/desktop/src/renderer/src/workbench/ActivityBar.tsx),
   [workbench/SideBar.tsx](../../../apps/desktop/src/renderer/src/workbench/SideBar.tsx),
   [palette/commandRegistry.ts](../../../apps/desktop/src/renderer/src/palette/commandRegistry.ts).
2. **Add the view id** to the `SideBarView` union (or `ActivityItem` for editor-group/aux items). If it should
   persist across restarts it already does via `sidebarView` in `conflux.workbench.v1`; editor-group pages
   are deliberately not persisted.
3. **Render it** in `SideBar.tsx` (before the `!workspace` guard if it works without a folder; otherwise
   in the `switch`) and add its title to `TITLES`. Wrap nothing extra: `Workbench.tsx` already wraps the
   side bar in `ErrorBoundary`.
4. **Activity bar entry** in `PRIMARY` with `{ id, label, icon, testId: "sidebar-tab-<id>", overflow? }`.
   E2E helper `openSidebarView(page, view)` in `tests/helpers/settingsMenu.ts` relies on this testId
   pattern and on the overflow menu's `activity-more-<id>`.
5. **Command palette:** add a `CommandItem` (`id: "view.show<Name>"`, `title`, `category: "View"`,
   `run: () => useWorkbenchStore.getState().activate("<id>")`, `global: true` if usable without a folder).
   The palette shows "View: <title>" and renders `data-testid="command-<id>"`. If you route through
   `ctx.setSidebarTab`, extend the `CommandContext.setSidebarTab` union too.
6. **Shortcut (optional):** register in the `Workbench.tsx` shortcut effect via
   `shortcutRegistry.register({ id, label, key, ctrlOrMeta, shift, handler })`, check for conflicts
   (the registry detects them), add it to the static list in `workbench/ShortcutsDialog.tsx`, and set
   `shortcut` on the activity/command entry so tooltips show it.
7. **Navigate from code** (toast action, notification) with store actions only, as `chatStore.ts` does:
   `get().select(projectId); useWorkbenchStore.getState().showSidebarView("chat");`.
8. **Deep links (only if truly needed):** the Rust allowlist in
   [src-tauri/src/domains/deeplink.rs](../../../apps/desktop/src-tauri/src/domains/deeplink.rs) currently
   accepts only `conflux://ping` and `conflux://auth/callback` (the latter never reaches the renderer).
   A new route needs: a strict parser + param validator there, Rust tests, the `deepLink:received` payload
   in `packages/ipc/src/events.ts` (already `{ route, params }`), and a renderer handler. The renderer
   currently only shows a toast for `onDeepLink` (`Workbench.tsx`) — mapping routes to views is not built yet.
   Treat this as a security change (see [security](../../steering/security.md)).
9. **Test:** unit-test store transitions (`palette/commandRegistry.test.ts` imports the store and asserts
   state); E2E: click `sidebar-tab-<id>` / run the palette command and assert the view's root testid.

## Project-specific conventions

- Activity-bar items reveal, never toggle off; hiding is explicit (Ctrl+B, panel close).
- Editor-group pages are mutually exclusive and hidden when a file opens.
- View ids are camelCase strings; testIds are `sidebar-tab-<kebab or id>` (check neighbours: `sidebar-tab-agents-map`).
- There is no browser history/back button; "back" means re-selecting the previous view explicitly.
- Steering: [frontend-standards](../../steering/frontend-standards.md), [structure](../../steering/structure.md).

## Examples

Real view activation (from `commandRegistry.ts`):

```ts
{ id: "view.showPeople", global: true, title: "Show People", category: "View",
  run: () => useWorkbenchStore.getState().activate("people") },
```

Illustrative (hypothetical) new side-bar view "releases":

```ts
// workbenchStore.ts
export type SideBarView = /* … */ | "audit" | "releases";
// ActivityBar.tsx PRIMARY
{ id: "releases", label: "Releases", icon: Rocket, testId: "sidebar-tab-releases", overflow: true },
// SideBar.tsx switch
case "releases": return <ReleasesView workspaceId={workspaceId} />;
```

## Checklist

- [ ] View id added to the correct union; rendered in the right region with a title.
- [ ] Activity entry with `sidebar-tab-<id>` testId (or overflow) and Lucide icon.
- [ ] Palette command added; `setSidebarTab` union extended if used.
- [ ] Shortcut registered, conflict-free, and listed in `ShortcutsDialog.tsx`.
- [ ] Works (or shows the "Open a folder" empty state) with no workspace.
- [ ] Deep-link changes validated in Rust with tests; nothing sensitive forwarded.

## Common pitfalls

- Introducing a URL router or `window.location` navigation.
- Adding a view to the union but not to `SideBar.tsx` (it falls through to the default/empty state).
- Forgetting the overflow menu path in E2E (`activity-more-<id>`).
- Passing deep-link params straight into IPC calls or file paths without validation.

## Handoff notes

List new view ids, testIds, commands, shortcuts, and any deep-link routes with their validators.
Use [HANDOFF_TEMPLATE.md](../../handoff/HANDOFF_TEMPLATE.md).
