---
inclusion: always
---

# CONFLUX — Product

> A real-time multiplayer engineering workspace where humans and AI coding agents work together around one persistent project state.

Mental model: **One project. Many humans. Many AI agents. Shared live context.**

North-star loop: **See → Command → Collaborate → Coordinate → Intervene → Verify → Ship.**

The repository's own agent contracts are [CLAUDE.md](../../CLAUDE.md) and [agents.md](../../agents.md); this file does not replace them. Current product truth lives in [docs/project-status.md](../../docs/project-status.md); the long-form vision in [docs/idea.md](../../docs/idea.md).

## Problem

Teams have strong tools for editing, version control, review, AI generation and CI/CD, but no shared **coordination layer** for human + AI engineering teams. Several disconnected AI sessions edit the same codebase, nobody sees what an agent is doing or what it might affect, and collisions surface late as merge conflicts.

## Vision

CONFLUX sits between people/agents and the project: the editor is the visible surface, the coordination system is the product. Every human, agent, file, task, intent, ownership claim, dependency, decision, verification result and change belongs to one persistent project.

## Target users (docs/idea.md §4)

| User | Core need |
|---|---|
| Developer | Build quickly without losing awareness of the project |
| Technical lead | Know what is happening across the project; approve and see risk |
| AI-native engineering team | Run multiple agents without losing project control |
| Startup engineering team | More throughput without more coordination cost |

## User needs (the four jobs)

1. Know what my agent is doing and what it might affect, and intervene early.
2. Learn about changes I depend on during the flow of work, not via a late merge conflict.
3. One trustworthy project view instead of several disconnected AI sessions.
4. Trace a failure back to the task, decision and change that caused it.

## Core features (shipped)

- **Shared projects** with email invitations that must be accepted (14-day expiry).
- **Team chat** per project: secret-redacted on the device, never given to agents, 30 messages/min per member, 4000 chars.
- **Live collaborative editing** (Yjs CRDT) with teammates' cursors.
- **AI agent sessions** on each device, with a live named **agent pointer** replaying edits in open files.
- **File claims**: an agent must claim a file before writing; claims are exclusive, 120 s TTL refreshed while working, released at run end. A second agent gets `CONFLICT` "X is editing <file>".
- **Changesets**: finished agent changes are server-relayed to teammates' devices, three-way merged; conflicts are kept aside with Compare / Take theirs / Keep mine; executable files always need approval.
- **Approvals** for shell/install actions (policy-driven).
- **Model gateway**: Groq, NVIDIA NIM, OpenAI, Anthropic, OpenRouter, Ollama, plus an "Auto" mode.
- **Windows installer** with signed in-app updates.

## Main journeys

- **Join a team**: sign in → accept invitation → project appears → open folder → teammates' presence and cursors.
- **Run an agent**: start a session → agent claims files → edits stream live (agent pointer) → approval card for risky actions → run finishes → changeset sent to teammates.
- **Receive work**: teammate's changeset arrives → applied with 3-way merge → conflicts surfaced for Compare / Take theirs / Keep mine.
- **Coordinate**: Team view, Agents map and People page show who/what is working on which task and file; "Follow" a person or agent.
- **Verify and ship**: verification jobs (test/lint/typecheck/build) → status → Git commit/push.

## Goals

- Every privileged action is visible, attributable (agent identity + run identity) and auditable.
- Collisions between agents are prevented (claims), not cleaned up afterwards.
- Code reaches every device without silent overwrites.
- Safe by default: content from repositories, models and teammates is untrusted data.

## Non-goals

- Not a chatbot, not a generic dashboard, not a collection of AI cards.
- Do not build features that bypass shared project state, ownership, provenance or verification.
- Scope expansions beyond [docs/roadmap.md](../../docs/roadmap.md) need an explicit product decision. Note: [docs/product-mvp.md](../../docs/product-mvp.md) describes the early single-user MVP; several of its listed non-goals have since shipped — check `project-status.md` first.

## Existing limitations (docs/project-status.md §7)

- Files changed by `run_command` or MCP tools are detected and claimed after the fact, not prevented; only `write_file` edits play live.
- Only agents' changes travel as changesets; hand edits reach teammates live only while the file is open.
- No one-click "sync everything" for a newly joined device.
- Conflicts are resolved by hand. Steering a teammate's agent is not built.
- Free model tiers are small; no context compaction yet.
- Installer is not code-signed (SmartScreen warning expected); Windows only.

## Constraints

- Desktop is Windows-first (Tauri v2, NSIS installer). See [tech.md](tech.md).
- Security outranks features: see [security.md](security.md). Doc-conflict order (from agents.md): security → architecture/contracts → product → UI details → implementation preference.
- A feature is incomplete until every affected layer is connected and verified ([CLAUDE.md §7](../../CLAUDE.md)).
