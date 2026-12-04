# Requirements: <Feature name>

> Template. Replace every `<…>` placeholder. Leave `TODO: confirm` where a fact is unknown; do not guess.
> Source-of-truth docs to check first: `docs/idea.md`, `docs/project-status.md`, `docs/roadmap.md`, and the domain doc(s) (`collaboration.md`, `agent-system.md`, `context-engine.md`, `api.md`, `database.md`, `ui-ux.md`, `security.md`).

- **Spec folder:** `.kiro/specs/<feature-kebab>/`
- **Status:** Draft | In review | Approved
- **Related canonical docs:** <links>
- **Related existing code:** <repo-relative paths found while inspecting>

## 1. Overview

<One paragraph: what this adds to CONFLUX and which part of the loop See → Command → Collaborate → Coordinate → Intervene → Verify → Ship it strengthens.>

## 2. Problem

<What fails or is missing today, for whom, with evidence (limitation in `docs/project-status.md` §7, user report, failing scenario). Not a solution.>

## 3. Users and user stories

| ID | As a… | I want… | So that… |
|---|---|---|---|
| US-1 | <developer / technical lead / project member / agent operator> | <capability> | <outcome> |

## 4. Functional requirements (EARS)

Use EARS patterns. One behaviour per requirement; each must be testable.

- Ubiquitous: `THE SYSTEM SHALL <response>.`
- Event-driven: `WHEN <trigger>, THE SYSTEM SHALL <response>.`
- Unwanted behaviour: `IF <condition>, THEN THE SYSTEM SHALL <response>.`
- State-driven: `WHILE <state>, THE SYSTEM SHALL <response>.`
- Optional feature: `WHERE <feature/config is present>, THE SYSTEM SHALL <response>.`

| ID | Requirement | Story |
|---|---|---|
| FR-1 | WHEN <trigger>, THE SYSTEM SHALL <response>. | US-1 |
| FR-2 | IF <a non-member calls the operation>, THEN THE SYSTEM SHALL <respond NOT_FOUND and record nothing>. | US-1 |

### CONFLUX prompts — answer each or mark "not applicable" with a reason

- **Authorization:** which permission/role (`@conflux/permissions`) allows it? What does a non-member see? Which RLS-protected tables are read/written?
- **Agents vs humans:** can an agent trigger it? Does it need agent identity, run identity, a file claim, or human approval? Is any content teammate/model-provided (untrusted)?
- **Collaboration:** behaviour with two humans on two devices and multiple agents at once; ordering; what a late joiner sees; conflicts.
- **Offline / reconnect:** what happens offline, after reconnect, and after an app restart? What is queued, what is refetched?
- **Realtime:** which domain event (if any) notifies other devices? Payload ids only?
- **Audit / provenance:** what is recorded, by whom, and where is it visible?
- **UI states:** normal, loading, empty, error, disabled, success, keyboard/focus, reduced motion.
- **Limits:** size, rate and pagination limits (server-enforced).

## 5. Non-functional requirements

| ID | Category | Requirement (measurable) |
|---|---|---|
| NFR-1 | Security | <e.g. no secret leaves the device unredacted; verified by …> |
| NFR-2 | Performance | <e.g. p95 latency / render budget, with how it is measured> |
| NFR-3 | Accessibility | <keyboard path, labels, reduced motion> |
| NFR-4 | Reliability | <reconnect, idempotency, restart behaviour> |
| NFR-5 | Platform | Windows desktop (Tauri v2); <other constraints> |

## 6. Acceptance criteria

Each criterion is observable and maps to at least one test.

| ID | Given / When / Then | Covers | Verified by (unit / integration / E2E / Rust / manual) |
|---|---|---|---|
| AC-1 | Given <state>, when <action>, then <observable result>. | FR-1 | <test file or "new E2E spec"> |

## 7. Edge cases

- <Concurrent edits / two agents claiming the same file>
- <Revoked membership mid-operation>
- <Network drop during the operation; duplicate submit (idempotency)>
- <Empty / very large input; limits exceeded>
- <Malicious input: path traversal, injected instructions, oversized payload>

## 8. Constraints

- Must follow the steering in `.kiro/steering/` (security, API/IPC conventions, frontend standards).
- Reuse existing: <channels, routes, tables, stores, components> found in inspection.
- <Other technical, product or timeline constraints>

## 9. Dependencies

- <Other specs, migrations, infra (Postgres/NATS/Redis/Keycloak), providers, owner decisions>

## 10. Out of scope

- <Explicitly excluded behaviour, with reason>

## 11. Open questions

- TODO: confirm <question> — owner: <role>
