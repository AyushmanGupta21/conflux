---
name: frontend-state-management
description: Designs renderer state for the CONFLUX desktop app with zustand v5 stores (<feature>Store.ts), pure tested model functions (<feature>Model.ts), IPC-backed loading/error flags, event subscriptions that return unsubscribe functions, and best-effort localStorage persistence. Use when adding or changing a feature store, wiring IPC events into UI state, adding optimistic/pending UI, or persisting a user preference in the renderer.
---

# Frontend state management

## Purpose

Keep renderer state predictable: one zustand store per feature that owns I/O through
`window.conflux.*`, pure functions for every non-trivial transform, and components that only
select and dispatch. The renderer is untrusted and holds no secrets; canonical state lives in
the Rust core (local SQLite) or the API.

## When to use

- New feature needs shared state across components or with IPC events.
- A store grows ad-hoc logic that should be a tested pure function.
- Adding pending/optimistic items, pagination, unread counts, or a persisted preference.

## Inputs needed

- The IPC channels and events the feature uses (`packages/ipc/src/channels.ts`, `events.ts`).
- Which state is per-entity (keyed by project/workspace id) vs global.
- What must survive restart (and whether it may live in `localStorage`; secrets never may).

## Step-by-step procedure

1. **Read the patterns:** [chat/chatStore.ts](../../../apps/desktop/src/renderer/src/chat/chatStore.ts),
   [chat/chatModel.ts](../../../apps/desktop/src/renderer/src/chat/chatModel.ts),
   [workbench/workbenchStore.ts](../../../apps/desktop/src/renderer/src/workbench/workbenchStore.ts),
   [shared/invitationsStore.ts](../../../apps/desktop/src/renderer/src/shared/invitationsStore.ts).
2. **Define the state type** with explicit status fields rather than inferring from data:
   `loaded`, `loading`, `error: string | null`, plus action-specific flags (`loadingOlder`, `busy`).
   Key per-entity state by id: `chats: Record<projectId, ProjectChat>` with an `EMPTY` default.
3. **Put transforms in `<feature>Model.ts`** (merge, dedupe, sort, group, count) as pure functions
   with no zustand, DOM or `window` access, and test them in `<feature>Model.test.ts`.
4. **Write actions** that call the bridge and branch on `IpcResult`:
   `const r = await window.conflux.team.listChat({...}); if (!r.ok) { patch(id, { loading: false, error: r.error.message }); return; }`.
   Guard re-entrancy (`if (get().chats[id]?.loading) return;`).
5. **Subscribe to events in an `init()` action** that returns a single cleanup function; guard with a
   module-level `initialized` flag; call it from a component `useEffect` (e.g. `Workbench.tsx`).
   Treat events as wake signals and re-fetch (the `team:chatChanged` pattern), and re-fetch on
   reconnect (`onCloudRealtimeStatus` → `"live"`).
6. **Cross-store reads** use `useOtherStore.getState()` inside actions; cross-store reactions use
   `useOtherStore.subscribe((s, prev) => …)` inside `init()`. Clear user data on sign-out.
7. **Persist only preferences/UI layout**, best-effort, validated on read (see `loadLastRead` in
   `chatStore.ts`, which drops values not matching `^cht_[0-9A-Z]{26}$`, and `readPersisted` in
   `workbenchStore.ts`). Use a namespaced, versioned key (`conflux.workbench.v1`).
8. **Test the store** with Vitest: mock `window.conflux` on `globalThis`, reset with
   `useXStore.setState(...)` in `beforeEach`, mock `components/ui/toaster` with `vi.hoisted` (see
   [shared/invitationsStore.test.ts](../../../apps/desktop/src/renderer/src/shared/invitationsStore.test.ts)).

## Project-specific conventions

- File names: `<feature>Store.ts` exporting `use<Feature>Store`; `<feature>Model.ts` for pure logic.
- zustand v5 `create<State>((set, get) => ({ ... }))`; no middleware (persist/immer) is used today, so
  don't introduce it without a reason recorded in the handoff.
- A `patch(id, change)` helper merges per-entity updates immutably (see `chatStore.ts`).
- Components select narrowly: `useChatStore((s) => s.chats[projectId])`. Avoid returning new
  objects/arrays from selectors (causes re-renders every change).
- Pending/optimistic items carry a local id that is never sent (`PendingChat.localId`) and a
  `state: "sending" | "failed"` with an error for retry/discard.
- Server-provided ids are validated before use as keys or persisted values.
- Steering: [frontend-standards](../../steering/frontend-standards.md), [security](../../steering/security.md).

## Examples

Real: event subscription with one cleanup (abridged from `chatStore.ts`):

```ts
init: () => {
  if (initialized) return () => undefined;
  initialized = true;
  const offChat = window.conflux.events.onTeamChatChanged(({ projectId }) => void get().load(projectId));
  return () => { initialized = false; offChat(); };
},
```

Illustrative (hypothetical) selector usage in a component:

```tsx
const chat = useChatStore((s) => (projectId ? s.chats[projectId] : undefined));
const load = useChatStore((s) => s.load);
```

## Checklist

- [ ] Explicit `loading` / `loaded` / `error` per entity; no "empty means loading" ambiguity.
- [ ] Every event subscription is released by the cleanup returned from `init()`.
- [ ] Pure logic lives in `<feature>Model.ts` with tests; store has a test with a mocked bridge.
- [ ] Reconnect and sign-out paths handled (re-fetch / clear).
- [ ] Nothing secret or token-like is persisted to `localStorage`.
- [ ] Persisted values are validated on read and versioned by key.

## Common pitfalls

- Trusting an event payload as data instead of a signal, then drifting from the server.
- Forgetting the `initialized` guard so React StrictMode double-mounts double-subscribe.
- Calling `window.conflux` at module import time (breaks Vitest's `node` environment and tests that
  install the mock in `beforeEach`).
- Selecting the whole store in a hot component (chat list, explorer) and re-rendering on every keystroke.

## Handoff notes

List the store(s) touched, state shape changes, events subscribed, persisted keys (and their
versions), and tests added. Use [HANDOFF_TEMPLATE.md](../../handoff/HANDOFF_TEMPLATE.md) per
[handoff-protocol](../../steering/handoff-protocol.md).
