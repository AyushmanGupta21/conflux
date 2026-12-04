import { describe, expect, it } from "vitest";
import {
  ipcChannels,
  ipcEvents,
  ipcOk,
  ipcErr,
  IpcHandlerError,
  agentEventDataSchema,
  teamStatusSchema,
  cloudPresenceMemberSchema,
  workspaceSummarySchema,
  dirEntrySchema,
  editorCursorSchema,
  editorSelectionSchema,
  agentSchema,
  agentIntentSchema,
  semanticConflictSchema,
  verificationJobSchema,
  approvalRecordSchema,
} from "../index";

describe("IPC Contracts & Envelopes Unit Tests (TASK-UNIT IPC contracts)", () => {
  describe("Result Envelope Helpers (ipcOk / ipcErr)", () => {
    it("creates a successful IpcResult envelope", () => {
      const payload = { workspaceId: "ws-100", active: true };
      const res = ipcOk(payload);

      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.data).toEqual(payload);
      }
    });

    it("creates a failure IpcResult envelope with standard error code", () => {
      const err = ipcErr("INVALID_PAYLOAD", "File path must not be empty");

      expect(err.ok).toBe(false);
      if (!err.ok) {
        expect(err.error.code).toBe("INVALID_PAYLOAD");
        expect(err.error.message).toBe("File path must not be empty");
      }
    });

    it("creates an IpcHandlerError with message and code", () => {
      const handlerErr = new IpcHandlerError("Resource not found", "NOT_FOUND");
      expect(handlerErr.name).toBe("IpcHandlerError");
      expect(handlerErr.code).toBe("NOT_FOUND");
      expect(handlerErr.message).toBe("Resource not found");
    });
  });

  describe("Request / Response Schemas", () => {
    it("validates valid workspace summary payloads", () => {
      const valid = {
        workspaceId: "ws-1",
        projectId: "proj-1",
        localPath: "/path/to/project",
        workspaceName: "My Project",
        gitRoot: "/path/to/project",
        lastOpenedAt: 1700000000000,
      };

      const parsed = workspaceSummarySchema.safeParse(valid);
      expect(parsed.success).toBe(true);
    });

    it("rejects invalid workspace summary missing required fields", () => {
      const invalid = {
        workspaceId: "",
        projectId: "proj-1",
      };

      const parsed = workspaceSummarySchema.safeParse(invalid);
      expect(parsed.success).toBe(false);
    });

    it("validates directory entry records", () => {
      const fileEntry = {
        name: "index.ts",
        isDirectory: false,
        isFile: true,
        isSymlink: false,
      };

      expect(dirEntrySchema.safeParse(fileEntry).success).toBe(true);

      const invalidEntry = {
        name: 123,
        isDirectory: false,
      };

      expect(dirEntrySchema.safeParse(invalidEntry).success).toBe(false);
    });

    it("validates editor cursor and selection coordinates", () => {
      const validCursor = { lineNumber: 42, column: 10 };
      expect(editorCursorSchema.safeParse(validCursor).success).toBe(true);

      // Line numbers must be positive integers
      const invalidCursor = { lineNumber: 0, column: -1 };
      expect(editorCursorSchema.safeParse(invalidCursor).success).toBe(false);

      const validSelection = {
        startLineNumber: 10,
        startColumn: 1,
        endLineNumber: 15,
        endColumn: 30,
      };
      expect(editorSelectionSchema.safeParse(validSelection).success).toBe(true);
    });

    it("validates agent schema with capabilities and status", () => {
      const validAgent = {
        agentId: "agent-1",
        projectId: "proj-1",
        name: "Architect",
        role: "backend",
        status: "idle",
        runtimeType: "local",
        capabilities: ["read_file", "write_file", "git_status"],
        permissions: {},
        currentTaskId: null,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };

      const parsed = agentSchema.safeParse(validAgent);
      expect(parsed.success).toBe(true);

      const invalidRole = {
        ...validAgent,
        role: "non-existent-role",
      };
      expect(agentSchema.safeParse(invalidRole).success).toBe(false);
    });

    it("validates coordination agent intent schema", () => {
      const validIntent = {
        intentId: "intent-1",
        projectId: "proj-1",
        agentId: "agent-1",
        agentRunId: "run-1",
        goal: "Refactor database migrations",
        scope: {
          files: ["src/db/migrations.ts"],
          symbols: ["runMigration"],
        },
        expectedOutputs: ["src/db/migrations.ts"],
        priority: "normal",
        status: "active",
        createdAt: Date.now(),
        updatedAt: Date.now(),
        completedAt: null,
      };

      expect(agentIntentSchema.safeParse(validIntent).success).toBe(true);
    });

    it("validates semantic conflict schema", () => {
      const validConflict = {
        conflictId: "conflict-1",
        projectId: "proj-1",
        conflictType: "ownership",
        resourceKey: "src/main.ts",
        summary: "Concurrent edit on main.ts",
        suggestion: null,
        involvedRunIds: ["run-1", "run-2"],
        status: "open",
        detectedAt: Date.now(),
        resolvedAt: null,
      };

      expect(semanticConflictSchema.safeParse(validConflict).success).toBe(true);
    });

    it("validates verification job schema with exit code and diagnostics", () => {
      const validJob = {
        jobId: "job-1",
        workspaceId: "ws-1",
        taskType: "test",
        command: "pnpm test",
        status: "passed",
        output: "All tests passed",
        exitCode: 0,
        startedAt: Date.now(),
        endedAt: Date.now(),
        diagnostics: [],
      };

      expect(verificationJobSchema.safeParse(validJob).success).toBe(true);
    });

    it("validates approval record schema with security risk classes", () => {
      const validApproval = {
        approvalId: "appr-1",
        workspaceId: "ws-1",
        runId: "run-1",
        agentId: "agent-1",
        toolName: "terminal_exec",
        parametersHash: "sha256-abc123",
        parameters: { command: "npm test" },
        riskClass: "high",
        decisionState: "REQUIRE_APPROVER",
        status: "pending",
        requestedAt: Date.now(),
        decidedAt: null,
        decidedBy: null,
        expiresAt: Date.now() + 60000,
      };

      expect(approvalRecordSchema.safeParse(validApproval).success).toBe(true);
    });
  });

  describe("Agent Event Data Discriminated Union (agentEventDataSchema)", () => {
    it("validates run.started event", () => {
      const event = {
        type: "run.started",
        timestamp: Date.now(),
      };
      expect(agentEventDataSchema.safeParse(event).success).toBe(true);
    });

    it("validates thought.token streaming event", () => {
      const event = {
        type: "thought.token",
        text: "Analyzing project dependencies...",
        timestamp: Date.now(),
      };
      expect(agentEventDataSchema.safeParse(event).success).toBe(true);
    });

    it("validates tool.requested and tool.completed events", () => {
      const requestEvent = {
        type: "tool.requested",
        toolCallId: "call-1",
        toolName: "read_file",
        input: { path: "package.json" },
        risk: "low",
        requiresApproval: false,
        timestamp: Date.now(),
      };
      expect(agentEventDataSchema.safeParse(requestEvent).success).toBe(true);

      const completeEvent = {
        type: "tool.completed",
        toolCallId: "call-1",
        toolName: "read_file",
        output: { content: "{}" },
        timestamp: Date.now(),
      };
      expect(agentEventDataSchema.safeParse(completeEvent).success).toBe(true);
    });

    it("validates conflict.detected and approval.requested events", () => {
      const conflictEvent = {
        type: "conflict.detected",
        conflictId: "c-1",
        conflictType: "dependency",
        resourceKey: "auth-module",
        summary: "Circular dependency detected",
        timestamp: Date.now(),
      };
      expect(agentEventDataSchema.safeParse(conflictEvent).success).toBe(true);

      const approvalEvent = {
        type: "approval.requested",
        approvalId: "appr-10",
        toolName: "shell_execute",
        parametersHash: "hash-99",
        riskClass: "critical",
        expiresAt: Date.now() + 30000,
        timestamp: Date.now(),
      };
      expect(agentEventDataSchema.safeParse(approvalEvent).success).toBe(true);
    });

    it("validates keep-working events: run.continued carries the new run, agent.idle says why", () => {
      const now = Date.now();
      const continued = {
        type: "run.continued",
        run: {
          runId: "run-2",
          agentId: "agent-1",
          projectId: "p1",
          taskId: "task-2",
          status: "running",
          modelProvider: "mock",
          modelName: "mock-v1",
          startedAt: now,
          endedAt: null,
          failureCode: null,
          failureMessage: null,
          keepWorking: { maxTasks: 5, step: 1 },
        },
        task: { taskId: "task-2", projectId: "p1", title: "Build the payments screen", description: "", status: "in_progress", assignedAgentId: "agent-1", createdAt: now, updatedAt: now },
        sharedTaskId: "task_01ARZ3NDEKTSV4RRFFQ69G5FAV",
        step: 1,
        maxSteps: 5,
        timestamp: now,
      };
      expect(agentEventDataSchema.safeParse(continued).success).toBe(true);
      expect(agentEventDataSchema.safeParse({ ...continued, sharedTaskId: "../tasks" }).success).toBe(false);
      expect(agentEventDataSchema.safeParse({ ...continued, run: { ...continued.run, keepWorking: { maxTasks: 99, step: 1 } } }).success).toBe(false);

      expect(agentEventDataSchema.safeParse({ type: "agent.idle", reason: "no_ready_task", message: "Nothing is ready.", timestamp: now }).success).toBe(true);
      expect(agentEventDataSchema.safeParse({ type: "agent.idle", reason: "whatever", message: "x", timestamp: now }).success).toBe(false);
    });

    it("validates live agent edits: file.shared says whether teammates saw the write, collab:remote names the agent", () => {
      const now = Date.now();
      const shared = { type: "file.shared", path: "src/orders.ts", outcome: "shared", message: "Shared live.", timestamp: now };
      expect(agentEventDataSchema.safeParse(shared).success).toBe(true);
      expect(agentEventDataSchema.safeParse({ ...shared, outcome: "skipped" }).success).toBe(true);
      expect(agentEventDataSchema.safeParse({ ...shared, outcome: "maybe" }).success).toBe(false);

      const remote = ipcEvents["collab:remote"].payload;
      const update = { documentId: "doc_01ARZ3NDEKTSV4RRFFQ69G5FAV", update: "AAA=" };
      expect(remote.safeParse(update).success).toBe(true);
      const agent = { agentId: "agt_01ARZ3NDEKTSV4RRFFQ69G5FAV", userId: "usr_01ARZ3NDEKTSV4RRFFQ69G5FAV" };
      expect(remote.safeParse({ ...update, agent }).success).toBe(true);
      expect(remote.safeParse({ ...update, agent: { ...agent, agentId: "agt_<b>" } }).success).toBe(false);
      expect(remote.safeParse({ ...update, agent: { ...agent, userId: "bob" } }).success).toBe(false);
    });

    it("validates shared work: team.context, team.message, agent.waiting, and the team write channels", () => {
      const now = Date.now();
      const context = { type: "team.context", workItem: "Add order discounts", upstream: [{ title: "Types", by: "Alice's agent \"Types\"", files: ["src/types.ts"] }], timestamp: now };
      expect(agentEventDataSchema.safeParse(context).success).toBe(true);
      expect(agentEventDataSchema.safeParse({ ...context, workItem: null, upstream: [] }).success).toBe(true);
      expect(agentEventDataSchema.safeParse({ ...context, upstream: [{ title: "x" }] }).success).toBe(false);
      const message = { type: "team.message", direction: "received", from: "Bob's agent \"API\"", to: "you", text: "GET /points", timestamp: now };
      expect(agentEventDataSchema.safeParse(message).success).toBe(true);
      expect(agentEventDataSchema.safeParse({ ...message, direction: "sent" }).success).toBe(true);
      expect(agentEventDataSchema.safeParse({ ...message, direction: "broadcast" }).success).toBe(false);
      const waiting = { type: "agent.waiting", message: "Waiting for “API” (in progress).", waitingFor: ["“API” (in progress)"], timestamp: now };
      expect(agentEventDataSchema.safeParse(waiting).success).toBe(true);
      expect(agentEventDataSchema.safeParse({ ...waiting, waitingFor: "API" }).success).toBe(false);

      const project = "proj_01ARZ3NDEKTSV4RRFFQ69G5FAV";
      const task = "task_01ARZ3NDEKTSV4RRFFQ69G5FAV";
      const send = ipcChannels["team:sendMessage"].request;
      expect(send.safeParse({ projectId: project, text: "Use the money formatter.", workTaskId: task }).success).toBe(true);
      expect(send.safeParse({ projectId: project, text: "hi", toAgentId: "agt_01ARZ3NDEKTSV4RRFFQ69G5FAV" }).success).toBe(true);
      expect(send.safeParse({ projectId: project, text: "to nobody" }).success).toBe(false);
      expect(send.safeParse({ projectId: project, text: "x".repeat(2001), workTaskId: task }).success).toBe(false);
      expect(send.safeParse({ projectId: project, text: "x", workTaskId: task, fromAgentId: "agt_01ARZ3NDEKTSV4RRFFQ69G5FAV" }).success).toBe(false);
      const add = ipcChannels["team:addSubtasks"].request;
      expect(add.safeParse({ projectId: project, parentTaskId: task, subtasks: [{ title: "Types", dependsOn: [task] }] }).success).toBe(true);
      expect(add.safeParse({ projectId: project, parentTaskId: task, subtasks: [] }).success).toBe(false);
      expect(add.safeParse({ projectId: project, parentTaskId: task, subtasks: Array.from({ length: 11 }, () => ({ title: "x" })) }).success).toBe(false);
      expect(add.safeParse({ projectId: project, parentTaskId: task, subtasks: [{ title: "x", dependsOn: ["../x"] }] }).success).toBe(false);
      expect(ipcChannels["team:createWorkItem"].request.safeParse({ projectId: project, title: " " }).success).toBe(false);
    });

    it("validates changesets between devices: team.changes, team:getChangeset, team:applyChanges (slice 7)", () => {
      const now = Date.now();
      const changes = {
        type: "team.changes",
        direction: "received",
        changesetId: "chs_01ARZ3NDEKTSV4RRFFQ69G5FAV",
        from: "Bob's agent \"API Agent\"",
        message: "Changes from Bob's agent on “API”: applied 1 file.",
        files: [{ path: "src/discount.ts", outcome: "applied" }, { path: ".env", outcome: "withheld", reason: "sensitive" }],
        timestamp: now,
      };
      expect(agentEventDataSchema.safeParse(changes).success).toBe(true);
      expect(agentEventDataSchema.safeParse({ ...changes, direction: "shared", changesetId: null, files: [{ path: "a.ts", outcome: "queued" }] }).success).toBe(true);
      expect(agentEventDataSchema.safeParse({ ...changes, direction: "sideways" }).success).toBe(false);
      expect(agentEventDataSchema.safeParse({ ...changes, files: [{ path: "a.ts", outcome: "overwritten" }] }).success).toBe(false);

      const project = "proj_01ARZ3NDEKTSV4RRFFQ69G5FAV";
      const changeset = "chs_01ARZ3NDEKTSV4RRFFQ69G5FAV";
      const get = ipcChannels["team:getChangeset"].request;
      expect(get.safeParse({ projectId: project, workspaceId: "ws-1", changesetId: changeset }).success).toBe(true);
      expect(get.safeParse({ projectId: project, workspaceId: "ws-1", changesetId: "../etc" }).success).toBe(false);
      expect(get.safeParse({ projectId: project, changesetId: changeset }).success).toBe(false);
      const apply = ipcChannels["team:applyChanges"].request;
      expect(apply.safeParse({ projectId: project, workspaceId: "ws-1", changesetId: changeset }).success).toBe(true);
      expect(apply.safeParse({ projectId: project, workspaceId: "ws-1", changesetId: changeset, confirmExecSensitive: true }).success).toBe(true);
      expect(apply.safeParse({ projectId: project, workspaceId: "ws-1", changesetId: changeset, files: ["a.ts"] }).success).toBe(false);
      const status = teamStatusSchema.parse({ project_id: project, agents: [], runs: [], claims: [], dependencies: [], ready_tasks: [] });
      expect(status.changesets).toEqual([]);
    });

    it("validates team:exportWorkBranch (slice 7, phase 5)", () => {
      const ch = ipcChannels["team:exportWorkBranch"];
      const base = { projectId: "proj_01ARZ3NDEKTSV4RRFFQ69G5FAV", workspaceId: "ws-1", workTaskId: "task_01ARZ3NDEKTSV4RRFFQ69G5FAV" };
      expect(ch.request.safeParse(base).success).toBe(true);
      expect(ch.request.safeParse({ ...base, branchName: "conflux/discounts", confirmExecSensitive: true }).success).toBe(true);
      expect(ch.request.safeParse({ ...base, workTaskId: "../../x" }).success).toBe(false);
      expect(ch.request.safeParse({ ...base, branchName: "" }).success).toBe(false);
      expect(ch.request.safeParse({ ...base, push: true }).success).toBe(false);
      const response = {
        branch: "conflux/discounts",
        branchName: "conflux/discounts",
        base: "abc",
        commits: [{ sha: "def", changesetId: "chs_01ARZ3NDEKTSV4RRFFQ69G5FAV", subject: "Add the discount API", files: 2 }],
        skipped: [{ path: ".env", changesetId: "chs_01ARZ3NDEKTSV4RRFFQ69G5FAV", reason: "sensitive" }],
        needsConfirmation: [],
        expired: [],
      };
      expect(ch.response.safeParse(response).success).toBe(true);
      expect(ch.response.safeParse({ ...response, branch: null, commits: [] }).success).toBe(true);
      expect(ch.response.safeParse({ ...response, skipped: [{ path: "a", changesetId: "c", reason: "pushed" }] }).success).toBe(false);
    });

    it("validates team:takeTheirs (a person writes a conflict's saved teammate version)", () => {
      const ch = ipcChannels["team:takeTheirs"];
      const req = { projectId: "proj_01ARZ3NDEKTSV4RRFFQ69G5FAV", workspaceId: "ws1", changesetId: "chs_01ARZ3NDEKTSV4RRFFQ69G5FAV", path: "src/a.ts" };
      expect(ch.request.safeParse(req).success).toBe(true);
      expect(ch.request.safeParse({ ...req, confirmExecSensitive: true }).success).toBe(true);
      expect(ch.request.safeParse({ ...req, path: "" }).success).toBe(false);
      expect(ch.request.safeParse({ ...req, changesetId: "../x" }).success).toBe(false);
      expect(ch.request.safeParse({ ...req, text: "injected" }).success).toBe(false);
      expect(ch.response.safeParse({ path: "src/a.ts", outcome: "applied", local: null }).success).toBe(true);
      expect(ch.response.safeParse({ path: "package.json", outcome: "needs_confirmation", local: null }).success).toBe(true);
      expect(ch.response.safeParse({ path: "src/a.ts", outcome: "merged", local: null }).success).toBe(false);
    });

    it("validates cloud:getRealtimeStatus (the window asks for the state it may have missed)", () => {
      const ch = ipcChannels["cloud:getRealtimeStatus"];
      expect(ch.request.safeParse({}).success).toBe(true);
      expect(ch.request.safeParse(undefined).success).toBe(true);
      expect(ch.response.safeParse({ status: "live" }).success).toBe(true);
      expect(ch.response.safeParse({ status: "online" }).success).toBe(false);
    });

    it("validates cloud:listInvitations / cloud:respondInvitation (you join only by accepting)", () => {
      const inv = {
        invitationId: "inv_01ARZ3NDEKTSV4RRFFQ69G5FAV",
        projectId: "proj_01ARZ3NDEKTSV4RRFFQ69G5FAV",
        projectName: "Demo",
        role: "developer",
        invitedByName: "Ayushman",
        createdAt: "2026-12-04T10:00:00.000Z",
        expiresAt: "2026-12-18T10:00:00.000Z",
      };
      const list = ipcChannels["cloud:listInvitations"];
      expect(list.request.safeParse({}).success).toBe(true);
      expect(list.response.safeParse({ invitations: [inv] }).success).toBe(true);
      expect(list.response.safeParse({ invitations: [{ ...inv, role: "superuser" }] }).success).toBe(false);
      expect(list.response.safeParse({ invitations: [{ ...inv, invitationId: "x" }] }).success).toBe(false);
      const respond = ipcChannels["cloud:respondInvitation"];
      expect(respond.request.safeParse({ invitationId: inv.invitationId, accept: true }).success).toBe(true);
      expect(respond.request.safeParse({ invitationId: "../x", accept: true }).success).toBe(false);
      expect(respond.request.safeParse({ invitationId: inv.invitationId }).success).toBe(false);
      expect(respond.request.safeParse({ invitationId: inv.invitationId, accept: true, role: "owner" }).success).toBe(false);
      expect(respond.response.safeParse({ projectId: inv.projectId }).success).toBe(true);
      expect(respond.response.safeParse({ projectId: null }).success).toBe(true);
    });

    it("validates team:listChat / team:sendChat / team:chatChanged (the team chat)", () => {
      const project = "proj_01ARZ3NDEKTSV4RRFFQ69G5FAV";
      const messageId = "cht_01ARZ3NDEKTSV4RRFFQ69G5FAV";
      const list = ipcChannels["team:listChat"];
      expect(list.request.safeParse({ projectId: project }).success).toBe(true);
      expect(list.request.safeParse({ projectId: project, before: messageId, limit: 50 }).success).toBe(true);
      expect(list.request.safeParse({ projectId: project, before: "../x" }).success).toBe(false);
      expect(list.request.safeParse({ projectId: project, limit: 500 }).success).toBe(false);
      expect(list.request.safeParse({ projectId: project, extra: 1 }).success).toBe(false);
      const message = { messageId, author: { userId: "usr_1", name: "Debjani" }, body: "hi", createdAt: "2026-12-04T10:00:00.000Z" };
      expect(list.response.safeParse({ messages: [message], hasMore: false }).success).toBe(true);
      expect(list.response.safeParse({ messages: [{ ...message, messageId: "msg_x" }], hasMore: false }).success).toBe(false);

      const send = ipcChannels["team:sendChat"];
      expect(send.request.safeParse({ projectId: project, text: "hello" }).success).toBe(true);
      expect(send.request.safeParse({ projectId: project, text: "   " }).success).toBe(false);
      expect(send.request.safeParse({ projectId: project, text: "x".repeat(4001) }).success).toBe(false);
      expect(send.response.safeParse({ message }).success).toBe(true);

      const changed = ipcEvents["team:chatChanged"].payload;
      expect(changed.safeParse({ projectId: project }).success).toBe(true);
      expect(changed.safeParse({}).success).toBe(false);
    });

    it("validates cloud:getSharing / cloud:setSharing (owners and admins share agents' changes)", () => {
      const project = "proj_01ARZ3NDEKTSV4RRFFQ69G5FAV";
      expect(ipcChannels["cloud:getSharing"].request.safeParse({ projectId: project }).success).toBe(true);
      expect(ipcChannels["cloud:setSharing"].request.safeParse({ projectId: project, enabled: false }).success).toBe(true);
      expect(ipcChannels["cloud:setSharing"].request.safeParse({ projectId: project, enabled: "no" }).success).toBe(false);
      expect(ipcChannels["cloud:setSharing"].request.safeParse({ projectId: "../x", enabled: true }).success).toBe(false);
      expect(ipcChannels["cloud:setSharing"].request.safeParse({ projectId: project, enabled: true, role: "owner" }).success).toBe(false);
      const res = ipcChannels["cloud:getSharing"].response;
      expect(res.safeParse({ sharing: { shareAgentChanges: true, canChange: false } }).success).toBe(true);
      expect(res.safeParse({ sharing: { shareAgentChanges: null, canChange: false } }).success).toBe(true);
    });

    it("validates collab:useDiskVersion (a person makes a drifted shared document the file on disk)", () => {
      const disk = ipcChannels["collab:useDiskVersion"];
      expect(disk.request.safeParse({ documentId: "doc_01ARZ3NDEKTSV4RRFFQ69G5FAV", workspaceId: "ws1" }).success).toBe(true);
      expect(disk.request.safeParse({ documentId: "../doc", workspaceId: "ws1" }).success).toBe(false);
      expect(disk.request.safeParse({ documentId: "doc_01ARZ3NDEKTSV4RRFFQ69G5FAV" }).success).toBe(false);
      expect(disk.response.safeParse({ replaced: true, edits: 2 }).success).toBe(true);
      expect(disk.response.safeParse({ replaced: true, edits: -1 }).success).toBe(false);
    });

    it("validates free model presets: provider ids, key providers, model lists, model.retrying", () => {
      const now = Date.now();
      const settings = ipcChannels["model:updateSettings"].request;
      for (const provider of ["auto", "mock", "anthropic", "groq", "openrouter", "nvidia", "ollama"]) {
        expect(settings.safeParse({ provider }).success).toBe(true);
      }
      expect(settings.safeParse({ provider: "openai" }).success).toBe(false);
      const setKey = ipcChannels["model:setApiKey"].request;
      expect(setKey.safeParse({ provider: "groq", apiKey: "gsk_0123456789" }).success).toBe(true);
      expect(setKey.safeParse({ provider: "openrouter", apiKey: "sk-or-v1-0123" }).success).toBe(true);
      expect(setKey.safeParse({ provider: "nvidia", apiKey: "nvapi-0123" }).success).toBe(true);
      // Ollama runs locally without a key; the mock has none either.
      expect(setKey.safeParse({ provider: "ollama", apiKey: "whatever-key" }).success).toBe(false);
      expect(ipcChannels["model:clearApiKey"].request.safeParse({ provider: "mock" }).success).toBe(false);
      expect(ipcChannels["model:clearApiKey"].request.safeParse({ provider: "groq" }).success).toBe(true);

      const list = ipcChannels["model:listModels"];
      expect(list.request.safeParse({ provider: "groq" }).success).toBe(true);
      expect(list.request.safeParse({ provider: "https://evil.example" }).success).toBe(false);
      const live = {
        models: [{ id: "openai/gpt-oss-120b", provider: "groq", displayName: "GPT-OSS 120B", description: "", recommended: true }],
        source: "live",
        message: null,
      };
      expect(list.response.safeParse(live).success).toBe(true);
      expect(list.response.safeParse({ ...live, source: "cache" }).success).toBe(false);
      expect(list.response.safeParse({ ...live, models: [], source: "builtin", message: "Ollama is not running on this computer." }).success).toBe(true);

      // Each agent's own model: both or neither (back to the global setting); known providers only.
      const own = ipcChannels["model:setAgentModel"];
      expect(own.request.safeParse({ agentId: "agent_1", provider: "nvidia", model: "nvidia/nemotron-3.5-bolt-e4b" }).success).toBe(true);
      expect(own.request.safeParse({ agentId: "agent_1", provider: null, model: null }).success).toBe(true);
      expect(own.request.safeParse({ agentId: "agent_1", provider: "groq", model: null }).success).toBe(false);
      expect(own.request.safeParse({ agentId: "agent_1", provider: "openai", model: "gpt-5" }).success).toBe(false);
      expect(own.request.safeParse({ agentId: "../agent", provider: null, model: null }).success).toBe(false);
      expect(own.response.safeParse({ agentId: "agent_1", choice: { provider: "groq", model: "qwen/qwen3.8-27b" } }).success).toBe(true);
      expect(own.response.safeParse({ agentId: "agent_1", choice: null }).success).toBe(true);
      const got = ipcChannels["model:getSettings"].response;
      const base = { settings: { provider: "groq", model: "openai/gpt-oss-120b", effort: "high", refusalFallback: true, maxTurns: 25 }, providers: [], catalog: [] };
      expect(got.safeParse({ ...base, agentModels: { agent_1: { provider: "nvidia", model: "nvidia/nemotron-3-ultra-550b-a55b" } } }).success).toBe(true);
      expect(got.safeParse({ ...base, agentModels: { agent_1: { provider: "evil", model: "m" } } }).success).toBe(false);

      const retrying = { type: "model.retrying", message: "Groq free tier limit reached; retrying in 12 s.", retryInMs: 12000, timestamp: now };
      expect(agentEventDataSchema.safeParse(retrying).success).toBe(true);
      expect(agentEventDataSchema.safeParse({ ...retrying, retryInMs: -1 }).success).toBe(false);
      expect(agentEventDataSchema.safeParse({ ...retrying, retryInMs: "12 s" }).success).toBe(false);
    });

    it("validates Auto: the auto provider and model, per agent, and the model.selected event", () => {
      const now = Date.now();
      expect(ipcChannels["model:updateSettings"].request.safeParse({ provider: "auto", model: "auto" }).success).toBe(true);
      const own = ipcChannels["model:setAgentModel"];
      expect(own.request.safeParse({ agentId: "agent_1", provider: "auto", model: "auto" }).success).toBe(true);
      expect(own.response.safeParse({ agentId: "agent_1", choice: { provider: "auto", model: "auto" } }).success).toBe(true);
      expect(ipcChannels["model:testConnection"].request.safeParse({ provider: "auto" }).success).toBe(true);
      expect(ipcChannels["model:listModels"].request.safeParse({ provider: "auto" }).success).toBe(true);
      // Auto never takes a key of its own.
      expect(ipcChannels["model:setApiKey"].request.safeParse({ provider: "auto", apiKey: "whatever-key" }).success).toBe(false);

      const selected = {
        type: "model.selected",
        provider: "groq",
        model: "openai/gpt-oss-120b",
        tier: "strong",
        reason: "Auto chose GPT-OSS 120B on Groq (strong model): the task mentions “refactor”.",
        offline: false,
        timestamp: now,
      };
      expect(agentEventDataSchema.safeParse(selected).success).toBe(true);
      expect(agentEventDataSchema.safeParse({ ...selected, provider: "mock", model: "mock-v1", offline: true }).success).toBe(true);
      expect(agentEventDataSchema.safeParse({ ...selected, tier: "medium" }).success).toBe(false);
      expect(agentEventDataSchema.safeParse({ ...selected, provider: "" }).success).toBe(false);
      expect(agentEventDataSchema.safeParse({ ...selected, offline: "no" }).success).toBe(false);
    });

    it("rejects unknown event types or missing discriminator", () => {
      const unknownType = {
        type: "unknown.type.event",
        timestamp: Date.now(),
      };
      expect(agentEventDataSchema.safeParse(unknownType).success).toBe(false);

      const missingType = {
        text: "missing type field",
        timestamp: Date.now(),
      };
      expect(agentEventDataSchema.safeParse(missingType).success).toBe(false);
    });
  });

  describe("website parity: core data (G2, G4-G9)", () => {
    const now = Date.now();

    it("verification.completed names its check and whether it ran (G8); old payloads still parse", () => {
      const done = { type: "verification.completed", status: "passed", output: "ok", timestamp: now };
      expect(agentEventDataSchema.safeParse(done).success).toBe(true);
      expect(agentEventDataSchema.safeParse({ ...done, taskType: "typecheck", ran: true }).success).toBe(true);
      expect(agentEventDataSchema.safeParse({ ...done, taskType: "test", ran: false }).success).toBe(true);
      expect(agentEventDataSchema.safeParse({ ...done, ran: "yes" }).success).toBe(false);
    });

    it("agent.waiting carries the task ids (G6) and run.continued a measured wake latency (G9)", () => {
      const api = "task_01ARZ3NDEKTSV4RRFFQ69G5FAV";
      const ui = "task_01ARZ3NDEKTSV4RRFFQ69G5FAW";
      const waiting = { type: "agent.waiting", message: "Waiting.", waitingFor: ["“API” (in progress)"], timestamp: now };
      expect(agentEventDataSchema.safeParse(waiting).success).toBe(true);
      expect(agentEventDataSchema.safeParse({ ...waiting, waitingForTaskIds: [api], targetTaskIds: [ui] }).success).toBe(true);
      expect(agentEventDataSchema.safeParse({ ...waiting, waitingForTaskIds: ["../x"], targetTaskIds: [ui] }).success).toBe(false);
      expect(agentEventDataSchema.safeParse({ ...waiting, targetTaskIds: api }).success).toBe(false);
      const run = {
        runId: "run-2",
        agentId: "agent-1",
        projectId: "p1",
        taskId: "task-2",
        status: "running",
        modelProvider: "mock",
        modelName: "mock-v1",
        startedAt: now,
        endedAt: null,
        failureCode: null,
        failureMessage: null,
        keepWorking: { maxTasks: 5, step: 1 },
      };
      const task = { taskId: "task-2", projectId: "p1", title: "UI", description: "", status: "in_progress", assignedAgentId: "agent-1", createdAt: now, updatedAt: now };
      const continued = { type: "run.continued", run, task, sharedTaskId: ui, step: 1, maxSteps: 5, timestamp: now };
      expect(agentEventDataSchema.safeParse(continued).success).toBe(true);
      expect(agentEventDataSchema.safeParse({ ...continued, wokeAfterMs: 612 }).success).toBe(true);
      expect(agentEventDataSchema.safeParse({ ...continued, wokeAfterMs: -1 }).success).toBe(false);
      expect(agentEventDataSchema.safeParse({ ...continued, wokeAfterMs: 1.5 }).success).toBe(false);
    });

    it("validates workspace:setUnsavedPaths (bounded list of project-relative paths)", () => {
      const ch = ipcChannels["workspace:setUnsavedPaths"];
      expect(ch.request.safeParse({ workspaceId: "ws1", paths: [] }).success).toBe(true);
      expect(ch.request.safeParse({ workspaceId: "ws1", paths: ["src/a.ts", "README.md"] }).success).toBe(true);
      expect(ch.request.safeParse({ workspaceId: "ws1", paths: Array(501).fill("a.ts") }).success).toBe(false);
      expect(ch.request.safeParse({ workspaceId: "ws1", paths: ["x".repeat(501)] }).success).toBe(false);
      expect(ch.request.safeParse({ workspaceId: "ws1", paths: [""] }).success).toBe(false);
      expect(ch.request.safeParse({ workspaceId: "", paths: [] }).success).toBe(false);
      expect(ch.request.safeParse({ workspaceId: "ws1", paths: [], extra: 1 }).success).toBe(false);
      expect(ch.request.safeParse({ workspaceId: "ws1", paths: ["a.ts"], bufferSha256: { "a.ts": "a".repeat(64) } }).success).toBe(true);
      expect(ch.request.safeParse({ workspaceId: "ws1", paths: ["a.ts"], bufferSha256: { "a.ts": "A".repeat(64) } }).success).toBe(false);
      expect(ch.request.safeParse({ workspaceId: "ws1", paths: ["a.ts"], bufferSha256: { "a.ts": "abc" } }).success).toBe(false);
      expect(ch.response.safeParse({ ok: true }).success).toBe(true);
    });

    it("validates the explorer's file actions (create file/folder, rename, delete)", () => {
      for (const channel of ["workspace:createFile", "workspace:createDirectory", "workspace:deletePath"] as const) {
        const ch = ipcChannels[channel];
        expect(ch.request.safeParse({ workspaceId: "ws1", relativePath: "src/components/card.js" }).success).toBe(true);
        // The root itself (an empty path) is never a target; the core refuses it too.
        expect(ch.request.safeParse({ workspaceId: "ws1", relativePath: "" }).success).toBe(false);
        expect(ch.request.safeParse({ workspaceId: "", relativePath: "a.ts" }).success).toBe(false);
        expect(ch.request.safeParse({ workspaceId: "ws1", relativePath: "x".repeat(4097) }).success).toBe(false);
        expect(ch.request.safeParse({ workspaceId: "ws1" }).success).toBe(false);
        // Strict: no smuggled options such as a recursive flag or an absolute target.
        expect(ch.request.safeParse({ workspaceId: "ws1", relativePath: "a.ts", recursive: true }).success).toBe(false);
      }
      expect(ipcChannels["workspace:createFile"].response.safeParse({ relativePath: "a.ts", modifiedAt: 1733200000000.5 }).success).toBe(true);
      expect(ipcChannels["workspace:createFile"].response.safeParse({ relativePath: "a.ts" }).success).toBe(false);
      expect(ipcChannels["workspace:createDirectory"].response.safeParse({ relativePath: "src/lib" }).success).toBe(true);
      expect(ipcChannels["workspace:deletePath"].response.safeParse({ relativePath: "src", isDirectory: true }).success).toBe(true);
      expect(ipcChannels["workspace:deletePath"].response.safeParse({ relativePath: "src" }).success).toBe(false);

      const rename = ipcChannels["workspace:renamePath"];
      expect(rename.request.safeParse({ workspaceId: "ws1", relativePath: "a.ts", newRelativePath: "src/b.ts" }).success).toBe(true);
      expect(rename.request.safeParse({ workspaceId: "ws1", relativePath: "a.ts", newRelativePath: "" }).success).toBe(false);
      expect(rename.request.safeParse({ workspaceId: "ws1", relativePath: "", newRelativePath: "b.ts" }).success).toBe(false);
      expect(rename.request.safeParse({ workspaceId: "ws1", relativePath: "a.ts" }).success).toBe(false);
      expect(rename.request.safeParse({ workspaceId: "ws1", relativePath: "a.ts", newRelativePath: "b.ts", overwrite: true }).success).toBe(false);
      expect(rename.response.safeParse({ relativePath: "a.ts", newRelativePath: "b.ts", isDirectory: false }).success).toBe(true);
      expect(rename.response.safeParse({ relativePath: "a.ts", newRelativePath: "b.ts" }).success).toBe(false);
    });

    it("validates automatic receive (G4): the mode channels and applyChanges.auto", () => {
      const project = "proj_01ARZ3NDEKTSV4RRFFQ69G5FAV";
      const get = ipcChannels["team:getAutoReceive"];
      const set = ipcChannels["team:setAutoReceive"];
      expect(get.request.safeParse({ projectId: project }).success).toBe(true);
      expect(get.request.safeParse({ projectId: "../x" }).success).toBe(false);
      for (const mode of ["ask", "on", "off"]) {
        expect(set.request.safeParse({ projectId: project, mode }).success).toBe(true);
        expect(get.response.safeParse({ mode }).success).toBe(true);
      }
      expect(set.request.safeParse({ projectId: project, mode: "always" }).success).toBe(false);
      expect(set.request.safeParse({ projectId: project, mode: "on", userId: "usr_x" }).success).toBe(false);
      const apply = ipcChannels["team:applyChanges"].request;
      const req = { projectId: project, workspaceId: "ws1", changesetId: "chs_01ARZ3NDEKTSV4RRFFQ69G5FAV" };
      expect(apply.safeParse({ ...req, auto: true }).success).toBe(true);
      expect(apply.safeParse({ ...req, auto: "yes" }).success).toBe(false);
    });

    it("validates the device label (G2): account channels and presence members", () => {
      const set = ipcChannels["account:setDeviceLabel"];
      expect(set.request.safeParse({ label: "Desktop · Bengaluru" }).success).toBe(true);
      expect(set.request.safeParse({ label: null }).success).toBe(true);
      expect(set.request.safeParse({ label: "x".repeat(33) }).success).toBe(false);
      expect(set.request.safeParse({ label: "Laptop", hostname: "PC-1" }).success).toBe(false);
      expect(set.response.safeParse({ label: null }).success).toBe(true);
      expect(ipcChannels["account:getDeviceLabel"].response.safeParse({ label: "Laptop" }).success).toBe(true);
      const member = {
        connection_id: "conn_0123456789ab_1",
        user_id: "usr_1",
        display_name: "Priya",
        project_id: "proj_01ARZ3NDEKTSV4RRFFQ69G5FAV",
        status: "active",
        active_file: null,
        cursor: null,
        selection: null,
        last_seen: "2026-12-03T00:00:00.000Z",
      };
      expect(cloudPresenceMemberSchema.safeParse(member).success).toBe(true);
      expect(cloudPresenceMemberSchema.safeParse({ ...member, device_label: null }).success).toBe(true);
      expect(cloudPresenceMemberSchema.parse({ ...member, device_label: "Laptop" }).device_label).toBe("Laptop");
      expect(cloudPresenceMemberSchema.safeParse({ ...member, device_label: 3 }).success).toBe(false);
    });

    it("validates team:keepMine like team:takeTheirs (G5)", () => {
      const ch = ipcChannels["team:keepMine"];
      const req = { projectId: "proj_01ARZ3NDEKTSV4RRFFQ69G5FAV", workspaceId: "ws1", changesetId: "chs_01ARZ3NDEKTSV4RRFFQ69G5FAV", path: "src/a.ts" };
      expect(ch.request.safeParse(req).success).toBe(true);
      expect(ch.request.safeParse({ ...req, path: "" }).success).toBe(false);
      expect(ch.request.safeParse({ ...req, path: "x".repeat(501) }).success).toBe(false);
      expect(ch.request.safeParse({ ...req, changesetId: "../x" }).success).toBe(false);
      expect(ch.request.safeParse({ ...req, projectId: "proj_x" }).success).toBe(false);
      expect(ch.request.safeParse({ ...req, confirmExecSensitive: true }).success).toBe(false);
      const local = { status: "done", applied: 1, merged: 0, already: 0, conflicts: 0, refused: 0, applied_at: now };
      expect(ch.response.safeParse({ path: "src/a.ts", outcome: "kept_local", local }).success).toBe(true);
      expect(ch.response.safeParse({ path: "src/a.ts", outcome: "kept_local", local: null }).success).toBe(true);
      expect(ch.response.safeParse({ path: "src/a.ts", outcome: "applied", local }).success).toBe(false);
      // A conflict of a project files import is settled the same way.
      expect(ch.request.safeParse({ ...req, changesetId: "snp_01ARZ3NDEKTSV4RRFFQ69G5FAV" }).success).toBe(true);
      expect(ipcChannels["team:takeTheirs"].request.safeParse({ ...req, changesetId: "snp_01ARZ3NDEKTSV4RRFFQ69G5FAV" }).success).toBe(true);
      expect(ch.request.safeParse({ ...req, changesetId: "xyz_01ARZ3NDEKTSV4RRFFQ69G5FAV" }).success).toBe(false);
    });

    it("validates project files from a teammate: list, publish, import, conflict copy, progress and team:changed", () => {
      const project = "proj_01ARZ3NDEKTSV4RRFFQ69G5FAV";
      const snapshotId = "snp_01ARZ3NDEKTSV4RRFFQ69G5FAV";
      const snap = {
        snapshotId,
        author: { userId: "usr_01ARZ3NDEKTSV4RRFFQ69G5BBB", name: "Bob" },
        fileCount: 12,
        totalBytes: 4096,
        withheldCount: 2,
        withheld: [
          { path: ".env", reason: "sensitive" },
          { path: "node_modules", reason: "ignored" },
        ],
        createdAt: "2026-12-04T10:00:00.000Z",
      };
      const local = { status: "incomplete", applied: 10, merged: 0, already: 1, conflicts: 1, refused: 0, applied_at: now };
      const list = ipcChannels["team:listSnapshots"];
      expect(list.request.safeParse({ projectId: project, workspaceId: "ws1" }).success).toBe(true);
      expect(list.request.safeParse({ projectId: project, workspaceId: "ws1", extra: 1 }).success).toBe(false);
      expect(list.request.safeParse({ projectId: "proj_x", workspaceId: "ws1" }).success).toBe(false);
      const synced = { snapshotId, upToDate: true, local, conflicts: ["src/a.ts"], needsConfirmation: ["package.json"] };
      expect(list.response.safeParse({ mine: null, teammates: [{ ...snap, synced }], localFiles: 0 }).success).toBe(true);
      expect(list.response.safeParse({ mine: snap, teammates: [{ ...snap, synced: null }], localFiles: 3 }).success).toBe(true);
      expect(list.response.safeParse({ mine: { ...snap, snapshotId: "chs_01ARZ3NDEKTSV4RRFFQ69G5FAV" }, teammates: [], localFiles: 0 }).success).toBe(false);

      const publish = ipcChannels["team:publishSnapshot"];
      expect(publish.request.safeParse({ projectId: project, workspaceId: "ws1" }).success).toBe(true);
      expect(publish.request.safeParse({ projectId: project, workspaceId: "ws1", authorUserId: "usr_x" }).success).toBe(false);
      expect(publish.response.safeParse({ snapshot: snap, uploaded: 3, unchanged: 9 }).success).toBe(true);

      const imp = ipcChannels["team:importSnapshot"];
      const req = { projectId: project, workspaceId: "ws1", snapshotId };
      expect(imp.request.safeParse(req).success).toBe(true);
      expect(imp.request.safeParse({ ...req, confirmExecSensitive: true }).success).toBe(true);
      expect(imp.request.safeParse({ ...req, snapshotId: "../x" }).success).toBe(false);
      expect(imp.request.safeParse({ ...req, changesetId: "chs_01ARZ3NDEKTSV4RRFFQ69G5FAV" }).success).toBe(false);
      const summary = { applied: 10, merged: 0, already: 1, deleted: 0, conflicts: ["src/a.ts"], refused: [{ path: "x.ts", reason: "policy" }], needsConfirmation: ["package.json"] };
      const response = {
        snapshotId,
        from: snap,
        summary,
        files: [
          { path: "src/b.ts", outcome: "applied", reason: null, execSensitive: false },
          { path: "package.json", outcome: "skipped", reason: "needs_confirmation", execSensitive: true },
        ],
        needsConfirmation: ["package.json"],
        withheld: snap.withheld,
        local,
      };
      expect(imp.response.safeParse(response).success).toBe(true);
      expect(imp.response.safeParse({ ...response, files: [{ path: "a", outcome: "exploded", reason: null, execSensitive: false }] }).success).toBe(false);

      const file = ipcChannels["team:getSnapshotFile"];
      expect(file.request.safeParse({ ...req, path: "src/a.ts" }).success).toBe(true);
      expect(file.request.safeParse({ ...req, path: "" }).success).toBe(false);
      expect(file.response.safeParse({ path: "src/a.ts", theirs: "export {};\n", execSensitive: false }).success).toBe(true);

      const progress = ipcEvents["team:snapshotProgress"].payload;
      expect(progress.safeParse({ projectId: project, operation: "import", phase: "writing", done: 3, total: 10 }).success).toBe(true);
      expect(progress.safeParse({ projectId: project, operation: "import", phase: "exploding", done: 3, total: 10 }).success).toBe(false);
      const changed = ipcEvents["team:changed"].payload;
      expect(changed.safeParse({ projectId: project, eventTypes: ["snapshot.published"], snapshots: [{ snapshotId, authorUserId: "usr_01ARZ3NDEKTSV4RRFFQ69G5BBB" }] }).success).toBe(true);
      expect(changed.safeParse({ projectId: project, eventTypes: ["snapshot.published"], snapshots: [{ snapshotId: "bad", authorUserId: "u" }] }).success).toBe(false);
    });
  });

  describe("IPC Channels Registry Verification", () => {
    it("ensures all registered channels have request and response schemas", () => {
      const channelNames = Object.keys(ipcChannels);
      expect(channelNames.length).toBeGreaterThan(15);

      for (const name of channelNames) {
        const channel = (ipcChannels as Record<string, any>)[name];
        expect(channel).toBeDefined();
        expect(channel.request).toBeDefined();
        expect(typeof channel.request.safeParse).toBe("function");
        expect(channel.response).toBeDefined();
        expect(typeof channel.response.safeParse).toBe("function");
      }
    });

    it("ensures all registered events have payload schemas", () => {
      const eventNames = Object.keys(ipcEvents);
      expect(eventNames.length).toBeGreaterThan(3);

      for (const name of eventNames) {
        const eventDef = (ipcEvents as Record<string, any>)[name];
        expect(eventDef).toBeDefined();
        expect(eventDef.payload).toBeDefined();
        expect(typeof eventDef.payload.safeParse).toBe("function");
      }
    });
  });
});
