import { describe, expect, it } from "vitest";
import type { AgentTimelineItem } from "./agentStore";
import {
  commandLineOf,
  commandResultOf,
  diffStatOf,
  FOLLOW_START,
  followOnGrowth,
  followOnScroll,
  formatDuration,
  groupConversation,
  isAtBottom,
  lineCount,
  rowItems,
  type ConversationRow,
} from "./conversationModel";

let n = 0;
function item(partial: Partial<AgentTimelineItem> & Pick<AgentTimelineItem, "type" | "title">): AgentTimelineItem {
  n += 1;
  return { id: `i${n}`, timestamp: 1_000 + n, ...partial };
}
const asked = (title: string) => item({ type: "user_task", title });
const started = () => item({ type: "run_status", title: "Run started", event: "run.started" });
const thought = (text: string) => item({ type: "thought", title: "Agent reasoning", detail: text, event: "thought.token" });
const tool = (toolName: string, input: Record<string, unknown>, extra: Partial<AgentTimelineItem> = {}) =>
  item({ type: "tool_call", title: "Tool call", toolName, toolCallId: `c${n}`, input, status: "completed", event: "tool.requested", ...extra });
const changed = (path: string, action: "created" | "modified" | "deleted") =>
  item({ type: "file_change", title: `File ${action}: ${path}`, detail: path, event: "file.changed" });
const completed = (summary: string, model?: string) =>
  item({ type: "run_status", title: "Run completed", detail: summary, event: "run.completed", ...(model ? { model } : {}) });

const kinds = (rows: ConversationRow[]) => rows.map((r) => r.kind);

/** The items behind the rows (an answer's run.completed item belongs to its end row). */
function covered(rows: ConversationRow[]): string[] {
  return rows.flatMap((r) => rowItems(r)).map((i) => i.id);
}

describe("conversation grouping", () => {
  it("reads a turn as prompt, reasoning, explored, edit, command, answer and end, losing no event", () => {
    const write = tool("write_file", { relativePath: "src/a.ts", content: "one\ntwo\nthree\n" });
    const items = [
      asked("Add a"),
      started(),
      thought("Looking at the code first."),
      tool("read_file", { relativePath: "src/a.ts" }),
      tool("list_files", { relativePath: "src" }),
      tool("search", { query: "export" }),
      tool("read_file", { relativePath: "src/a.ts" }),
      write,
      changed("src/a.ts", "created"),
      tool("run_command", { command: "npm", args: ["test"] }, { output: { exitCode: 0, stdout: "ok\n3 passed\n", stderr: "" }, startedAt: 2_000, completedAt: 3_820 }),
      thought("Added **a** and a test."),
      completed("Added **a** and a test.", "mock-v1"),
    ];
    const rows = groupConversation(items);
    expect(kinds(rows)).toEqual(["prompt", "reasoning", "explored", "edit", "command", "answer", "end"]);

    const prompt = rows[0] as Extract<ConversationRow, { kind: "prompt" }>;
    expect(prompt.started?.title).toBe("Run started");

    const explored = rows[2] as Extract<ConversationRow, { kind: "explored" }>;
    expect(explored.items).toHaveLength(4);
    expect(explored.targets).toEqual(["src/a.ts", "src/", "“export”"]);

    const edit = rows[3] as Extract<ConversationRow, { kind: "edit" }>;
    expect(edit.path).toBe("src/a.ts");
    expect(edit.change?.title).toBe("File created: src/a.ts");
    expect(edit.stat).toEqual({ added: 3, removed: 0 });

    const command = rows[4] as Extract<ConversationRow, { kind: "command" }>;
    expect(command.commandLine).toBe("npm test");
    expect(command.result).toBe("3 passed · 1.82s");

    // The final text is shown once, as the answer, from the full thought.
    const answer = rows[5] as Extract<ConversationRow, { kind: "answer" }>;
    expect(answer.text).toBe("Added **a** and a test.");
    expect(answer.item.model).toBe("mock-v1");
    expect(rows[6]).toMatchObject({ kind: "end", outcome: "completed" });

    // Every item is behind exactly one row: nothing the event log showed is lost.
    expect(covered(rows).sort()).toEqual(items.map((i) => i.id).sort());
  });

  it("uses the full final thought when the run summary was cut short", () => {
    const long = `${"word ".repeat(30)}end.`;
    const rows = groupConversation([asked("Explain"), thought(long), completed(`${long.slice(0, 40)}…`)]);
    expect(kinds(rows)).toEqual(["prompt", "answer", "end"]);
    expect((rows[1] as Extract<ConversationRow, { kind: "answer" }>).text).toBe(long.trim());
  });

  it("keeps reasoning that is not the answer, and shows the summary as the answer", () => {
    const rows = groupConversation([asked("Fix"), thought("Checking."), tool("git_status", {}), completed("Task completed.")]);
    expect(kinds(rows)).toEqual(["prompt", "reasoning", "explored", "answer", "end"]);
    expect((rows[3] as Extract<ConversationRow, { kind: "answer" }>).text).toBe("Task completed.");
  });

  it("marks only the last thought of a running turn as live", () => {
    const items = [asked("Go"), thought("first"), tool("read_file", { relativePath: "a" }), thought("stream")];
    expect(groupConversation(items, true).filter((r) => r.kind === "reasoning").map((r) => (r as { live: boolean }).live)).toEqual([false, true]);
    expect(groupConversation(items, false).some((r) => r.kind === "reasoning" && r.live)).toBe(false);
  });

  it("ends failed and stopped runs with a separator and no answer", () => {
    const failed = item({ type: "run_status", title: "Run failed", error: "Model unavailable", event: "run.failed" });
    const stopped = item({ type: "run_status", title: "Run stopped by user", event: "run.stopped" });
    const rows = groupConversation([asked("A"), failed, asked("B"), stopped]);
    expect(rows.map((r) => (r.kind === "end" ? r.outcome : r.kind))).toEqual(["prompt", "failed", "prompt", "stopped"]);
  });

  it("shows a human redirect as your message and everything else as a notice with its text", () => {
    const steer = item({ type: "run_status", title: "Human redirect sent", detail: "Also add a comment", event: "run.redirected" });
    const dependency = item({ type: "run_status", title: "Dependency redirect", detail: "API changed", event: "run.redirected" });
    const waiting = item({ type: "run_status", title: "Waiting for teammates", detail: "before taking “UI”", event: "agent.waiting" });
    const shared = item({ type: "file_change", title: "Shared live", detail: "teammates with notes.md open see this change", event: "file.shared" });
    const rows = groupConversation([asked("A"), steer, dependency, waiting, shared]);
    expect(kinds(rows)).toEqual(["prompt", "steer", "notice", "notice", "notice"]);
  });

  it("does not guess a diff for a rewrite, and reads counts from the tool output when present", () => {
    const rewrite = tool("write_file", { relativePath: "a.ts", content: "x\ny\n" });
    const rows = groupConversation([asked("A"), rewrite, changed("a.ts", "modified")]);
    expect(rows[1]).toMatchObject({ kind: "edit", stat: null });
    expect(diffStatOf(tool("write_file", { relativePath: "a.ts", content: "" }, { output: { linesAdded: 14, linesRemoved: 3 } }), null)).toEqual({ added: 14, removed: 3 });
    // A write still waiting for approval has no stat even if a later change shows up.
    expect(diffStatOf(tool("write_file", { relativePath: "a.ts", content: "x" }, { status: "pending" }), changed("a.ts", "created"))).toBeNull();
  });

  it("pairs each write with its own file change, never one from a later turn", () => {
    const first = tool("write_file", { relativePath: "a.ts", content: "a" }, { status: "failed", error: "refused" });
    const rows = groupConversation([asked("A"), first, completed("No."), asked("B"), changed("a.ts", "created")]);
    expect(rows.find((r) => r.kind === "edit")).toMatchObject({ change: null });
    expect(kinds(rows).at(-1)).toBe("notice");
  });

  it("starts a new explored row after any other event", () => {
    const rows = groupConversation([asked("A"), tool("read_file", { relativePath: "a" }), thought("hm"), tool("read_file", { relativePath: "b" })]);
    expect(kinds(rows)).toEqual(["prompt", "explored", "reasoning", "explored"]);
  });
});

describe("conversation helpers", () => {
  it("counts lines like an editor", () => {
    expect(lineCount("")).toBe(0);
    expect(lineCount("a")).toBe(1);
    expect(lineCount("a\n")).toBe(1);
    expect(lineCount("a\r\nb\r\n")).toBe(2);
    expect(lineCount("a\n\nb")).toBe(3);
  });

  it("formats durations", () => {
    expect(formatDuration(340)).toBe("340ms");
    expect(formatDuration(1_820)).toBe("1.82s");
    expect(formatDuration(125_000)).toBe("2m 05s");
    expect(formatDuration(-1)).toBe("");
  });

  it("summarizes a command's result: last output line, a failing exit code, the time", () => {
    expect(commandLineOf({ command: "git", args: ["status", 3, "-s"] })).toBe("git status -s");
    const failing = tool("run_command", { command: "npm" }, { output: { exitCode: 2, stdout: "running\n", stderr: "error: not found\n" }, completedAt: 1_200 });
    expect(commandResultOf({ ...failing, timestamp: 1_000 })).toBe("error: not found · exit 2 · 200ms");
    expect(commandResultOf(tool("run_command", { command: "x" }, { status: "running" }))).toBeNull();
  });
});

describe("following the conversation", () => {
  const at = (scrollTop: number) => ({ scrollTop, scrollHeight: 1_000, clientHeight: 400 });

  it("counts a few pixels from the bottom as the bottom", () => {
    expect(isAtBottom(at(600))).toBe(true);
    expect(isAtBottom(at(580))).toBe(true);
    expect(isAtBottom(at(500))).toBe(false);
  });

  it("scrolls along at the bottom; above it, keeps the view and offers the latest", () => {
    expect(followOnGrowth(FOLLOW_START)).toEqual({ state: FOLLOW_START, scroll: true });

    const reading = followOnScroll(FOLLOW_START, at(200));
    expect(reading).toEqual({ following: false, unseen: false });
    const grown = followOnGrowth(reading);
    expect(grown).toEqual({ state: { following: false, unseen: true }, scroll: false });
    // Same state object when nothing changes (no extra renders while streaming).
    expect(followOnGrowth(grown.state).state).toBe(grown.state);
    expect(followOnScroll(grown.state, at(300))).toBe(grown.state);

    // Back at the bottom: following again, the pill goes away.
    expect(followOnScroll(grown.state, at(600))).toEqual({ following: true, unseen: false });
  });
});
