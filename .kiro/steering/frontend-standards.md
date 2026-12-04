---
inclusion: fileMatch
fileMatchPattern: ["apps/desktop/src/renderer/**/*.ts", "apps/desktop/src/renderer/**/*.tsx", "apps/desktop/src/renderer/**/*.css"]
---

# CONFLUX — Frontend Standards (renderer)

Scope: `apps/desktop/src/renderer/src`. The implementation contract for look and feel is [docs/guides/11-design-system.md](../../docs/guides/11-design-system.md) (tokens, primitives, layout, migration rules) — follow it; this file does not repeat it. Product source: [docs/ui-ux.md](../../docs/ui-ux.md). Accessibility: [accessibility.md](accessibility.md). Performance: [performance.md](performance.md).

## Boundaries

- The renderer is untrusted and has no Node.js. It reaches native code **only** through `window.conflux.*` defined in `bridge/confluxApi.ts`. There is no generic `invoke(channel)` escape hatch — add a named method per channel.
- Every bridge method returns `Promise<IpcResult<T>>`; it never throws. Handle `{ ok: false, error }` explicitly.
- Push events are subscribed through the bridge, which validates payloads with the `ipcEvents` zod schemas. Treat an event as a wake signal and refetch (pattern in `chat/chatStore.ts`).
- Teammate content (chat, names, file contents, agent output) is untrusted data: render as text, never `dangerouslySetInnerHTML`, never pass chat to an agent.

## Feature folder pattern

```text
<feature>/
  FeatureView.tsx       # rendering only; reads store via selectors
  featureStore.ts       # zustand: state + async actions that call window.conflux
  featureModel.ts       # pure functions (merge, sort, derive, validate)
  featureModel.test.ts  # Vitest, node environment
```

- Stores: `export const use<Feature>Store = create<…>(…)`. Select narrowly (`useChatStore((s) => s.byProject[id])`) to avoid re-renders. Keep per-entity state keyed by id (e.g. per project).
- Track `loading`, `error`, `loaded` and in-flight items explicitly in state (see `ProjectChat` in `chat/chatStore.ts`) so every UI state is renderable.
- Cross-store access via `useOtherStore.getState()` inside actions, not by importing components.
- Lazy-load rarely used or heavy modules with dynamic `import()` (Monaco via `editor/monacoModels`, `team/changesDialogHost`).

## Components and styling

- Build from `components/ui` (Button, Dialog, AlertDialog, DropdownMenu, Tooltip, Tabs, Select, Input, EmptyState, Skeleton*, StatusChip/AgentStatusChip, StatusIcon/StatusDot, Toaster…). Do not hand-roll overlays, menus or tooltips.
- Tailwind v4 utilities bound to tokens in `styles/tokens.css`; merge with `cn()` from `lib/cn.ts`; variants with class-variance-authority. No raw hex colours, no inline `style` for theming, no emoji/unicode glyph icons — use `lucide-react`.
- Colour never carries meaning alone: pair semantic tones (`text-agent`, `text-danger`, …) with an icon or label.
- Agent vs human identity must be visually distinct (`AgentMark` vs `HumanAvatar`).

## Required states

Every screen/component covers: normal · loading (`Skeleton*`) · empty (`EmptyState`) · error (`EmptyState tone="danger"` or `FieldError`, saying what failed and what to do) · disabled · success (toast or inline) · keyboard/focus. A PR that adds a list without an empty and error state is incomplete.

## Navigation (no router)

There is no URL router library. Navigation is:

- `workbench/workbenchStore.ts` — side-bar views (`SideBarView`), activity items, aux view, panels;
- command palette — register commands in `palette/commandRegistry.ts` (ids like `workspace.openFolder`);
- keyboard shortcuts — `shortcuts/shortcutRegistry.ts`;
- deep links — `conflux://` validated in Rust and delivered as `deepLink:received`.

New screens become a workbench view or dialog plus a palette command; do not introduce `react-router` or similar.

## Forms

No form library. Use local component state, controlled `Input`/`Textarea`/`Select`, and validate in a pure model function using the same limits as the contract (e.g. 1–4000 chars for chat). Disable submit while invalid or in flight; show `FieldError`. The Rust handler re-validates; client validation is UX only.

## Motion

Use Motion and the `animate-*` / `transition-ui` utilities with tokens from `motion/motionTokens.ts`. Reduced motion is global (`useMotionStore` sets `data-motion` on `<html>`); never add per-component `prefers-reduced-motion` checks. Editor agent playback has its own `auto | full | lite | off` setting (`editor/editorAnimation.ts`). Motion must communicate state, hierarchy, causality or focus — no decorative loops.

## Test hooks

Keep every existing `id`, `data-testid`, `role`, `aria-*` and asserted text when editing. Add a `data-testid` to new interactive elements an E2E spec will need. See [testing-standards.md](testing-standards.md).

## Verify

`pnpm --filter @conflux/desktop typecheck` and `pnpm --filter @conflux/desktop test`; for visual changes, the relevant `apps/desktop/tests/*.e2e.spec.ts` (including `visualRegression.e2e.spec.ts` baselines when layout changes).
