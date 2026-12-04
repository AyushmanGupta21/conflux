import { describe, expect, it } from "vitest";
import { COL_GAP, NODE_H, NODE_W, ROW_GAP, edgePath, layoutMap, neighbour, type LayoutNode } from "./layout";

const STEP = NODE_H + ROW_GAP;
const COL = NODE_W + COL_GAP;

/** project → w1 (s1 → a1, s2), w2 (no subtasks); a2 directly under the project. */
const TREE: LayoutNode[] = [
  { key: "project", parent: null, kind: "project" },
  { key: "work:w1", parent: "project", kind: "work" },
  { key: "task:s1", parent: "work:w1", kind: "subtask" },
  { key: "session:a1", parent: "task:s1", kind: "agent" },
  { key: "task:s2", parent: "work:w1", kind: "subtask" },
  { key: "work:w2", parent: "project", kind: "work" },
  { key: "session:a2", parent: "project", kind: "agent" },
];

describe("layoutMap", () => {
  it("puts each kind in its own column and every leaf on its own row", () => {
    const layout = layoutMap(TREE);
    const at = (key: string) => layout.boxes.get(key)!;
    expect(at("project").x).toBe(0);
    expect(at("work:w1").x).toBe(COL);
    expect(at("task:s1").x).toBe(2 * COL);
    expect(at("session:a1").x).toBe(3 * COL);
    // An agent straight under the project still sits in the agents column.
    expect(at("session:a2").x).toBe(3 * COL);

    expect(at("session:a1").y).toBe(0);
    expect(at("task:s1").y).toBe(0);
    expect(at("task:s2").y).toBe(STEP);
    expect(at("work:w1").y).toBe(STEP / 2);
    expect(at("work:w2").y).toBe(2 * STEP);
    expect(at("session:a2").y).toBe(3 * STEP);
    expect(at("project").y).toBe((STEP / 2 + 3 * STEP) / 2);

    expect(layout.width).toBe(3 * COL + NODE_W);
    expect(layout.height).toBe(4 * STEP - ROW_GAP);
    expect(layout.columns).toEqual([["project"], ["work:w1", "work:w2"], ["task:s1", "task:s2"], ["session:a1", "session:a2"]]);
  });

  it("skips kinds that are not on the map (local only: project → sessions)", () => {
    const layout = layoutMap([
      { key: "project", parent: null, kind: "project" },
      { key: "session:a1", parent: "project", kind: "agent" },
      { key: "session:a2", parent: "project", kind: "agent" },
    ]);
    expect(layout.boxes.get("session:a1")).toMatchObject({ x: COL, y: 0, column: 1 });
    expect(layout.boxes.get("session:a2")).toMatchObject({ x: COL, y: STEP, column: 1 });
    expect(layout.boxes.get("project")!.y).toBe(STEP / 2);
  });

  it("never overlaps two cards", () => {
    const layout = layoutMap(TREE);
    const boxes = [...layout.boxes.values()];
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        const a = boxes[i]!;
        const b = boxes[j]!;
        const overlap = a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
        expect(overlap).toBe(false);
      }
    }
  });

  it("is deterministic and depends on the tree only (same input, same positions)", () => {
    const a = layoutMap(TREE);
    const b = layoutMap(TREE.map((n) => ({ ...n })));
    expect([...b.boxes.entries()]).toEqual([...a.boxes.entries()]);
  });

  it("survives a missing parent or a cycle without losing nodes", () => {
    const layout = layoutMap([
      { key: "project", parent: null, kind: "project" },
      { key: "session:x", parent: "gone", kind: "agent" },
      { key: "task:a", parent: "task:b", kind: "subtask" },
      { key: "task:b", parent: "task:a", kind: "subtask" },
    ]);
    expect(layout.boxes.has("session:x")).toBe(true);
    expect(layout.boxes.size).toBe(4);
  });

  it("is empty for no nodes", () => {
    expect(layoutMap([])).toMatchObject({ width: 0, height: 0, columns: [] });
  });
});

describe("edgePath", () => {
  it("runs from the right edge of the parent to the left edge of the child", () => {
    const from = { x: 0, y: 0, w: NODE_W, h: NODE_H, column: 0 };
    const to = { x: COL, y: STEP, w: NODE_W, h: NODE_H, column: 1 };
    const d = edgePath(from, to);
    expect(d.startsWith(`M ${NODE_W} ${NODE_H / 2} C`)).toBe(true);
    expect(d.endsWith(`${COL} ${STEP + NODE_H / 2}`)).toBe(true);
  });

  it("loops out to the right between two cards of one column", () => {
    const a = { x: COL, y: 0, w: NODE_W, h: NODE_H, column: 1 };
    const b = { x: COL, y: STEP, w: NODE_W, h: NODE_H, column: 1 };
    const d = edgePath(a, b);
    expect(d.startsWith(`M ${COL + NODE_W} ${NODE_H / 2} C`)).toBe(true);
    expect(d.endsWith(`${COL + NODE_W} ${STEP + NODE_H / 2}`)).toBe(true);
    const bulge = Number(d.split(" C ")[1]!.split(" ")[0]);
    expect(bulge).toBeGreaterThan(COL + NODE_W);
    expect(bulge).toBeLessThanOrEqual(COL + NODE_W + COL_GAP);
  });

  it("enters from the left when the waiting task is in an earlier column", () => {
    const from = { x: 2 * COL, y: 0, w: NODE_W, h: NODE_H, column: 2 };
    const to = { x: COL, y: 0, w: NODE_W, h: NODE_H, column: 1 };
    expect(edgePath(from, to).startsWith(`M ${2 * COL} `)).toBe(true);
    expect(edgePath(from, to).endsWith(`${COL + NODE_W} ${NODE_H / 2}`)).toBe(true);
  });
});

describe("neighbour", () => {
  const layout = layoutMap(TREE);
  it("Up/Down move within a column and stop at its ends", () => {
    expect(neighbour(layout, TREE, "task:s1", "down")).toBe("task:s2");
    expect(neighbour(layout, TREE, "task:s2", "up")).toBe("task:s1");
    expect(neighbour(layout, TREE, "task:s1", "up")).toBeNull();
    expect(neighbour(layout, TREE, "session:a1", "down")).toBe("session:a2");
  });

  it("Left goes to the parent, Right to the first child", () => {
    expect(neighbour(layout, TREE, "session:a1", "left")).toBe("task:s1");
    expect(neighbour(layout, TREE, "session:a2", "left")).toBe("project");
    expect(neighbour(layout, TREE, "project", "right")).toBe("work:w1");
    expect(neighbour(layout, TREE, "task:s1", "right")).toBe("session:a1");
  });

  it("Right from a leaf goes to the nearest card in a later column", () => {
    expect(neighbour(layout, TREE, "task:s2", "right")).toBe("session:a1");
    expect(neighbour(layout, TREE, "session:a1", "right")).toBeNull();
    expect(neighbour(layout, TREE, "project", "left")).toBeNull();
  });

  it("is null for an unknown node", () => {
    expect(neighbour(layout, TREE, "nope", "down")).toBeNull();
  });
});
