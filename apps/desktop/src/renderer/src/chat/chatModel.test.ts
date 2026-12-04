import { describe, expect, it } from "vitest";
import type { TeamChatMessage } from "@conflux/ipc";
import { GROUP_WINDOW_MS, MAX_KEPT, groupMessages, mergeMessages, newestId, preview, unreadCount } from "./chatModel";

const ulid = (n: number) => `cht_01ARZ3NDEKTSV4RRFFQ69G${String(n).padStart(4, "0")}`;
const base = Date.parse("2026-12-04T10:00:00Z");
const msg = (n: number, user: string, at = base + n * 1000, body = `m${n}`): TeamChatMessage => ({
  messageId: ulid(n),
  author: { userId: user, name: user.toUpperCase() },
  body,
  createdAt: new Date(at).toISOString(),
});

describe("team chat model", () => {
  it("merges pages by id, oldest first, without duplicates", () => {
    const merged = mergeMessages([msg(3, "a"), msg(1, "a")], [msg(2, "b"), { ...msg(3, "a"), body: "edited" }]);
    expect(merged.map((m) => m.messageId)).toEqual([ulid(1), ulid(2), ulid(3)]);
    expect(merged[2]!.body).toBe("edited");
    expect(newestId(merged)).toBe(ulid(3));
    expect(newestId([])).toBeNull();
  });

  it("keeps only the newest messages in memory", () => {
    const many = Array.from({ length: MAX_KEPT + 5 }, (_, i) => msg(i, "a"));
    const merged = mergeMessages([], many);
    expect(merged).toHaveLength(MAX_KEPT);
    expect(merged[0]!.messageId).toBe(ulid(5));
  });

  it("counts teammates' messages after the last read one; your own never count", () => {
    const list = [msg(1, "me"), msg(2, "deb"), msg(3, "me"), msg(4, "deb")];
    expect(unreadCount(list, null, "me")).toBe(2);
    expect(unreadCount(list, ulid(2), "me")).toBe(1);
    expect(unreadCount(list, ulid(4), "me")).toBe(0);
  });

  it("groups one person's consecutive messages; a pause, another person or a new day starts a group", () => {
    const groups = groupMessages(
      [msg(1, "deb"), msg(2, "deb"), msg(3, "me"), msg(4, "deb", base + 4000), msg(5, "deb", base + 4000 + GROUP_WINDOW_MS + 1), msg(6, "deb", base + 2 * 24 * 3600_000)],
      "me",
    );
    expect(groups.map((g) => [g.authorId, g.messages.length])).toEqual([
      ["deb", 2],
      ["me", 1],
      ["deb", 1],
      ["deb", 1],
      ["deb", 1],
    ]);
    expect(groups[1]!.mine).toBe(true);
    expect(groups[0]!.startsDay).toBe(true);
    expect(groups[1]!.startsDay).toBe(false);
    expect(groups[4]!.startsDay).toBe(true);
  });

  it("previews a message on one line", () => {
    expect(preview("hi\n\nthere   you")).toBe("hi there you");
    expect(preview("x".repeat(200), 10)).toBe(`${"x".repeat(9)}…`);
  });
});
