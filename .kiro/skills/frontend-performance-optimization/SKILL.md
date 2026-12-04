---
name: frontend-performance-optimization
description: Finds and fixes renderer performance problems in the CONFLUX desktop app — long lists (@tanstack/react-virtual), zustand selector re-renders, memoised rows, capped in-memory collections, Monaco/xterm cost, expensive animation on slow machines, and IPC chattiness — and verifies with the in-app benchmark suite (performance:runBenchmarks) and tests/performanceBenchmarks.e2e.spec.ts. Use when a view is slow, janky, re-renders too often, or when building a list/feed that can grow large.
---

# Frontend performance optimization

## Purpose

Keep the workbench responsive while agents, teammates and large repositories push updates into
it. Measure first, change the smallest thing, and prove the improvement.

## When to use

- A list, tree, feed or log can exceed a few hundred items.
- Typing, scrolling or sash dragging stutters; React DevTools shows broad re-renders.
- A feature subscribes to high-frequency events (agent output, terminal data, presence, file changes).
- Before shipping a new always-visible surface (activity bar badges, status bar, aux bar).

## Inputs needed

- Reproduction: workspace size, number of items/events, which panel is open.
- A measurement: benchmark result, frame timing, or a render count — not an impression.
- The store(s) feeding the slow component.

## Step-by-step procedure

1. **Measure.** Use the in-app benchmarks (Observability → Performance; `performance:runBenchmarks`
   via `performance/performanceStore.ts`) and/or the React profiler in the dev build (`pnpm dev:desktop`).
   For large-repo behaviour see `tests/largeRepoMonorepo.e2e.spec.ts` and its fixture.
2. **Re-renders first.** Components must select narrowly from zustand
   (`useStore((s) => s.items[id])`), not whole objects; never build new arrays/objects inside a
   selector. Move derived data into a pure `<feature>Model.ts` function and compute it once per change.
3. **Lists.** Anything unbounded virtualizes with `useVirtualizer` from `@tanstack/react-virtual`, as in
   [workbench/ExplorerView.tsx](../../../apps/desktop/src/renderer/src/workbench/ExplorerView.tsx)
   (`count`, `getScrollElement`, `estimateSize: () => ROW_HEIGHT`). Rows are `React.memo` components with
   stable props (examples: `agent/Conversation.tsx` `Row`, `sessions/SessionsHome.tsx` `SessionCardView`).
4. **Cap memory.** Keep a bounded window and re-fetch older pages on demand, as
   [chat/chatModel.ts](../../../apps/desktop/src/renderer/src/chat/chatModel.ts) does with `MAX_KEPT = 1000`
   and `mergeMessages`. Rust handlers also cap list sizes (`MAX_ROWS` in `domains/team/client.rs`).
5. **Events.** Treat high-frequency IPC events as signals; coalesce bursts (one re-fetch per batch, as
   `team:chatChanged` does) instead of one state update per event. Unsubscribe on unmount.
6. **Heavy widgets.** Monaco is imported through `editor/monacoSetup.ts` (ESM `editor.api` entry with
   `?worker` workers); xterm through `terminal/`. Create them once per pane, dispose on unmount, and don't
   remount on unrelated state changes. No `React.lazy` code-splitting exists in the renderer today —
   introducing it is a design change to record in the handoff.
7. **Animation cost.** Agent edit playback chooses Full/Lite/Off in
   [editor/editorAnimation.ts](../../../apps/desktop/src/renderer/src/editor/editorAnimation.ts):
   `chooseEditorAnimation` picks Lite when reduced motion is on or the session measured a slow machine.
   Follow that pattern for any new continuous animation; prefer CSS `transform`/`opacity`.
8. **Verify.** Re-run the same measurement; add a unit test for any new model function; run
   `tests/performanceBenchmarks.e2e.spec.ts` if benchmarks or their UI changed.

## Project-specific conventions

- Pure, tested helpers own expensive transforms; stores call them; components render results.
- Per-feature caps are constants with a doc comment explaining why (`MAX_KEPT`, `CHAT_PAGE_SIZE_DEFAULT`).
- Don't add a performance library without agreement (no reselect/immer/useShallow is used today).
- Background polling must stop when the view is hidden or the person is signed out.
- Steering: [performance](../../steering/performance.md), [frontend-standards](../../steering/frontend-standards.md).

## Examples

Real virtualizer setup (abridged from `ExplorerView.tsx`):

```ts
const virtualizer = useVirtualizer({
  count: displayRows.length,
  getScrollElement: () => scrollRef.current,
  estimateSize: () => ROW_HEIGHT,
});
```

Real bounded merge (from `chatModel.ts`):

```ts
return all.length > MAX_KEPT ? all.slice(all.length - MAX_KEPT) : all;
```

Illustrative (hypothetical) fix for a badge that re-rendered the whole activity bar:

```ts
// before: const { runs } = useRunStore();             // re-renders on any store change
const failing = useRunStore((s) => s.failingCount);      // after: one number
```

## Checklist

- [ ] Baseline and after measurements recorded (same scenario).
- [ ] Selectors are narrow; no new objects created in selectors.
- [ ] Lists that can grow are virtualized and rows memoised.
- [ ] Collections in memory are capped; older data re-fetched on demand.
- [ ] Event bursts coalesced; subscriptions cleaned up.
- [ ] Reduced-motion and slow-machine paths still correct.
- [ ] Unit tests for new model functions; perf E2E run if relevant.

## Common pitfalls

- Optimising without a measurement, or measuring the dev server and reporting it as production.
- `useMemo` around a selector that already returns a fresh array each time.
- Virtualizing without a fixed/estimated row height, causing scroll jumps.
- Re-creating Monaco or xterm instances on tab switch.
- Animating `height`/`width`/`top` on large subtrees.

## Handoff notes

Include the scenario, before/after numbers, files changed, and anything not measured.
Use [HANDOFF_TEMPLATE.md](../../handoff/HANDOFF_TEMPLATE.md).
