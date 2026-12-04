---
name: frontend-forms-and-validation
description: Builds forms in the CONFLUX desktop renderer without a form library — controlled React state, Input/Textarea/Label/FieldHint/FieldError/Select primitives, client-side checks that mirror the zod IPC request schema and the API limit, submit-in-flight and server-error handling via IpcResult. Use when adding a dialog or inline form (invite, create, rename, settings), adding validation to an input, or showing errors returned by IPC/API.
---

# Frontend forms and validation

## Purpose

Forms in CONFLUX are small, controlled and honest about limits. There is **no form library**
(no react-hook-form/formik) and none should be added for routine work. Validation exists in three
layers and the UI must agree with all of them:

1. Renderer: immediate feedback (empty, too long, wrong shape) and a disabled submit.
2. IPC: zod request schema in `packages/ipc/src/channels.ts` + strict serde structs (`deny_unknown_fields`) in Rust.
3. API: zod body/query schemas in the Fastify route + DB `CHECK` constraints.

The renderer check is for UX only; layers 2–3 are the security boundary.

## When to use

- New dialog/inline form, or a new field on an existing one.
- Mapping an `IpcResult` error to a field or form message.
- Changing a length/format limit (must change in every layer).

## Inputs needed

- The IPC channel the form submits to and its request schema.
- The API route's body schema and any DB constraint (see `api-design`, `database-schema-design`).
- The success outcome (close dialog, toast, inline confirmation an E2E test asserts on).

## Step-by-step procedure

1. **Find the limits** in all layers. Example (team chat): API `MAX_CHAT_MESSAGE = 4000` and
   `z.string().trim().min(1).max(MAX_CHAT_MESSAGE)` in `apps/api/src/chat/chatRoutes.ts`; IPC
   `text: z.string().trim().min(1).max(4000)` for `team:sendChat`; Rust `MAX_CHAT_MESSAGE: usize = 4_000`;
   renderer `MAX_CHAT_MESSAGE` in `chat/chatModel.ts`; DB `CHECK (char_length(body) BETWEEN 1 AND 4000)`.
   Export the renderer constant from the feature's `Model.ts` rather than repeating a literal.
2. **Controlled state** with `useState` per field, plus `busy` and `error: string | null` — see
   [shared/MembersDialog.tsx](../../../apps/desktop/src/renderer/src/shared/MembersDialog.tsx).
3. **Markup:** `<form onSubmit={(e) => { e.preventDefault(); … }}>`, `Label htmlFor` above the control,
   `Input`/`Textarea` (`invalid` prop sets `aria-invalid`), `FieldHint` for guidance, `FieldError`
   (`role="alert"`) for errors, `Select*` for enumerations. Imports from
   [components/ui/input.tsx](../../../apps/desktop/src/renderer/src/components/ui/input.tsx).
4. **Derived validity** computed each render (`const empty = text.trim().length === 0; const tooLong = length > MAX`).
   Submit is `disabled` when invalid; the reason is visible text (e.g. "12 characters over the limit."),
   linked with `aria-describedby`.
5. **Submit** calls a store action or `window.conflux.*` directly, sets `busy` (use `Button loading={busy}`),
   and on `!r.ok` shows `r.error.message` in `FieldError`. Server messages are written to be shown
   (Rust maps 400/409/429 API rejections to `IpcError::invalid(message)` in `domains/team/mod.rs` `write_error`).
6. **Keyboard:** Enter submits single-line forms; multi-line uses Enter/Shift+Enter (chat) or Ctrl+Enter
   (`sessions/NewSessionDialog.tsx`); respect `e.nativeEvent.isComposing` for IME input.
7. **Success:** reset fields, return focus sensibly, `toast.success(...)` or close the dialog.
8. **Tests:** unit-test any parsing/validation helper in `<feature>Model.test.ts`; E2E: fill, submit, assert
   the error text and the success path using the form's `data-testid`s.

## Project-specific conventions

- Trim before checking emptiness and before sending (`email.trim()`), matching zod `.trim()`.
- `maxLength` on inputs is fine as a hint but never the only check.
- Never put secrets into a form that goes to the API; credentials are entered in dedicated in-app
  flows handled by the Rust core (see [security](../../steering/security.md)).
- Error text: what failed + what to do; no codes or stack traces.
- Steering: [frontend-standards](../../steering/frontend-standards.md), [api-conventions](../../steering/api-conventions.md),
  [accessibility](../../steering/accessibility.md).

## Examples

Real derived validation and submit guard (from `chat/ChatView.tsx`):

```tsx
const tooLong = length > MAX_CHAT_MESSAGE;
const empty = text.trim().length === 0;
<Button type="submit" variant="primary" size="icon-sm" aria-label="Send" disabled={empty || tooLong} data-testid="chat-send">
```

Real error surface (from `shared/MembersDialog.tsx`):

```tsx
{error ? <FieldError data-testid="shared-members-error">{error}</FieldError> : null}
```

Illustrative (hypothetical) rename field:

```tsx
<Label htmlFor="rename-input">Name</Label>
<Input id="rename-input" value={name} invalid={!!nameError} aria-describedby="rename-hint"
  onChange={(e) => setName(e.target.value)} data-testid="rename-input" />
<FieldHint id="rename-hint">1 to 80 characters.</FieldHint>
{nameError ? <FieldError>{nameError}</FieldError> : null}
```

## Checklist

- [ ] Limits identical across renderer constant, IPC zod schema, Rust handler, API schema, DB constraint.
- [ ] Every control labelled; errors announced (`role="alert"`) and linked via `aria-describedby`.
- [ ] Submit disabled when invalid or busy; reason visible.
- [ ] `IpcResult` failure shown to the person; no unhandled promise.
- [ ] Enter/Shift+Enter/Ctrl+Enter behaviour consistent with similar forms.
- [ ] Tests for validation helper and E2E for error + success.

## Common pitfalls

- Validating only in the renderer and assuming the payload is safe.
- Showing a generic "Something went wrong" instead of the safe `error.message`.
- Changing a limit in one layer only (the DB `CHECK` then rejects with a 500-class error).
- Adding a form library or a new validation dependency for a single dialog.

## Handoff notes

List each field, its limits per layer, error messages, and tests. Use
[HANDOFF_TEMPLATE.md](../../handoff/HANDOFF_TEMPLATE.md).
