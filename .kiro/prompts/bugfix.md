# Prompt: Bug fix

Copy, fill the `<…>` fields, and send. Suggested agent: `debugger` (hand the fix's review to `code-reviewer`; anything touching auth, policy, paths, shell, secrets or tenant isolation also to `security-auditor`).

---

Fix this CONFLUX bug: **<one-line summary>**

- **Observed:** <what happens — exact error text, `code` (IpcResult / ApiError), screenshot description>
- **Expected:** <what should happen, with the doc/spec that says so if known>
- **Steps to reproduce:** <1, 2, 3 — include device count (one / two people), agents running, online/offline>
- **Where seen:** <dev build / installed version x.y.z / E2E spec name / CI job>
- **Logs:** <relevant lines with secrets removed>

Follow [../skills/debugging-playbook/SKILL.md](../skills/debugging-playbook/SKILL.md) and the steering in `.kiro/steering/` (`coding-standards.md`, `security.md`, `testing-standards.md`, plus the area file for the code involved).

1. **Reproduce first.** Find or write the narrowest failing test (Vitest model/store test, API `*.int.test.ts`, Rust `#[cfg(test)]`, or an E2E spec) that shows the bug. If you cannot reproduce it, stop and report what you tried.
2. **Locate the cause.** Trace across layers (renderer store → `bridge/confluxApi.ts` → Rust `domains/*` → API route → DB/events). State the root cause with file and line, not just the symptom.
3. **Fix minimally** at the layer that owns the defect. Do not weaken validation, authorization, policy, RLS or redaction to make it pass. Do not change unrelated code or reformat.
4. **Check siblings.** Search for the same pattern elsewhere and list other occurrences (fix only if in scope; otherwise report).
5. **Verify.** The new test fails before and passes after. Run the narrowest related suites, then typecheck; run the parity check if IPC changed. Never disable or skip a test.
6. **Report:** root cause, fix, files, tests run with results (and which were not run, with reasons), security impact, remaining risk. If anything is unfinished, write a handoff per [../steering/handoff-protocol.md](../steering/handoff-protocol.md).

Commit only if I ask, using a `fix(<scope>): …` message per [../steering/git-workflow.md](../steering/git-workflow.md).
