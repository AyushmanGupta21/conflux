# Prompt: Refactor

Copy, fill the `<…>` fields, and send. Suggested agent: `refactor-specialist` (review by `code-reviewer`).

---

Refactor **<module / files / pattern>** in CONFLUX.

- **Why:** <the concrete problem — duplication, a file too large to change safely, wrong layer, a hot path, an outdated pattern>
- **Target shape:** <what it should look like afterwards, if known>
- **Out of scope:** <what must not change>

Use [../skills/refactoring/SKILL.md](../skills/refactoring/SKILL.md) and the steering in `.kiro/steering/` (`coding-standards.md`, `structure.md`, and the area file for the code).

Rules:

1. **Behaviour stays identical.** No change to IPC channel names or schemas, API paths/envelopes/error codes, DB schema, event types, `data-testid`/`id`/`role`/`aria-*`, or user-visible text — unless I approve it explicitly as part of this task.
2. **Safety net first.** Identify the tests that cover the code (Vitest, API integration, Rust, E2E). If coverage is thin, add characterization tests *before* changing code and run them green.
3. **Small steps.** Make the change in reviewable increments; run the narrowest tests after each. Keep security checks (validation, authorization, policy, redaction, audit) in place and on the same paths.
4. **Respect boundaries.** Pure logic to `*Model.ts` / plain functions; I/O stays in stores, Rust handlers or route modules; shared contracts stay in `packages/*`. No new dependencies; no lockfile changes.
5. **No drive-by changes.** Do not reformat untouched code or fix unrelated issues — list them instead.
6. **Verify:** typecheck, all affected unit/integration/Rust suites, parity check if IPC code moved, relevant E2E specs. Report each result (pass / fail / not run + reason).
7. **Report:** what moved where, why, files, tests, any behaviour risk, follow-ups. Write a handoff per [../steering/handoff-protocol.md](../steering/handoff-protocol.md) if incomplete.

Commit only if I ask, using `refactor(<scope>): …` per [../steering/git-workflow.md](../steering/git-workflow.md).
