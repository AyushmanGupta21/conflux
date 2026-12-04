import type { MapNodeKind } from "./mapModel";

/**
 * Deterministic layered layout for the agents map (design plan phase E). Columns by kind
 * (project → shared work → subtasks → agents, empty kinds skipped), rows by a tidy tree: every
 * leaf takes the next row slot and a parent sits centred on its children. Positions depend only
 * on the tree (parents and sibling order), never on status or text, and every card has the same
 * fixed size, so live updates never move a node unless the tree itself changes.
 */

export const NODE_W = 248;
export const NODE_H = 84;
export const COL_GAP = 88;
export const ROW_GAP = 14;

export interface LayoutNode {
  key: string;
  parent: string | null;
  kind: MapNodeKind;
}

export interface NodeBox {
  x: number;
  y: number;
  w: number;
  h: number;
  column: number;
}

export interface MapLayout {
  boxes: Map<string, NodeBox>;
  width: number;
  height: number;
  /** Node keys per column, top to bottom. */
  columns: string[][];
}

const KIND_LAYER: Record<MapNodeKind, number> = { project: 0, work: 1, subtask: 2, agent: 3 };

export function layoutMap(nodes: readonly LayoutNode[]): MapLayout {
  const byKey = new Map(nodes.map((n) => [n.key, n]));
  const present = [...new Set(nodes.map((n) => KIND_LAYER[n.kind]))].sort((a, b) => a - b);
  const columnOfKind = new Map(present.map((layer, i) => [layer, i]));
  const children = new Map<string, LayoutNode[]>();
  const roots: LayoutNode[] = [];
  for (const n of nodes) {
    if (n.parent && n.parent !== n.key && byKey.has(n.parent)) children.set(n.parent, [...(children.get(n.parent) ?? []), n]);
    else roots.push(n);
  }

  const boxes = new Map<string, NodeBox>();
  let cursor = 0;
  const visiting = new Set<string>();
  const place = (node: LayoutNode, parentColumn: number): number => {
    if (boxes.has(node.key) || visiting.has(node.key)) return boxes.get(node.key)?.y ?? cursor;
    visiting.add(node.key);
    const column = Math.max(columnOfKind.get(KIND_LAYER[node.kind]) ?? 0, parentColumn + 1);
    const kids = children.get(node.key) ?? [];
    let y: number;
    if (kids.length === 0) {
      y = cursor;
      cursor += NODE_H + ROW_GAP;
    } else {
      const ys = kids.map((k) => place(k, column));
      y = (ys[0]! + ys[ys.length - 1]!) / 2;
    }
    boxes.set(node.key, { x: column * (NODE_W + COL_GAP), y, w: NODE_W, h: NODE_H, column });
    visiting.delete(node.key);
    return y;
  };
  for (const root of roots) place(root, -1);
  // Defence in depth: a cycle has no root; its nodes still get a place.
  for (const n of nodes) if (!boxes.has(n.key)) place(n, -1);

  const columns: string[][] = [];
  let maxX = 0;
  for (const [key, box] of boxes) {
    (columns[box.column] ??= []).push(key);
    maxX = Math.max(maxX, box.x + box.w);
  }
  for (let i = 0; i < columns.length; i++) {
    columns[i] = (columns[i] ?? []).sort((a, b) => boxes.get(a)!.y - boxes.get(b)!.y);
  }
  return { boxes, width: maxX, height: Math.max(0, cursor - ROW_GAP), columns };
}

/**
 * The SVG path of an edge. Left to right: from the right edge of `from` to the left edge of `to`.
 * Within one column (a dependency between sibling tasks): a loop out to the right.
 */
export function edgePath(from: NodeBox, to: NodeBox): string {
  const fy = from.y + from.h / 2;
  const ty = to.y + to.h / 2;
  if (to.x > from.x) {
    const sx = from.x + from.w;
    const ex = to.x;
    const dx = Math.max(24, (ex - sx) / 2);
    return `M ${sx} ${fy} C ${sx + dx} ${fy}, ${ex - dx} ${ty}, ${ex} ${ty}`;
  }
  if (to.x < from.x) {
    // Backwards (a task waiting on one in a later column): leave and enter on the left.
    const sx = from.x;
    const ex = to.x + to.w;
    const dx = Math.max(24, (sx - ex) / 2);
    return `M ${sx} ${fy} C ${sx - dx} ${fy}, ${ex + dx} ${ty}, ${ex} ${ty}`;
  }
  const x = from.x + from.w;
  const bulge = Math.min(COL_GAP * 0.6, 24 + Math.abs(ty - fy) * 0.12);
  return `M ${x} ${fy} C ${x + bulge} ${fy}, ${x + bulge} ${ty}, ${x} ${ty}`;
}

export type Direction = "up" | "down" | "left" | "right";

/**
 * Arrow-key navigation: Up/Down move within a column, Left goes to the node it hangs from
 * (else the nearest node in the column to the left), Right to its first child (else the nearest
 * node in the next column to the right). Null when there is nowhere to go.
 */
export function neighbour(layout: MapLayout, nodes: readonly LayoutNode[], key: string, direction: Direction): string | null {
  const box = layout.boxes.get(key);
  if (!box) return null;
  const column = layout.columns[box.column] ?? [];
  const nearestIn = (keys: readonly string[]): string | null => {
    let best: string | null = null;
    let bestDy = Infinity;
    for (const k of keys) {
      const dy = Math.abs(layout.boxes.get(k)!.y - box.y);
      if (dy < bestDy) {
        best = k;
        bestDy = dy;
      }
    }
    return best;
  };
  switch (direction) {
    case "up":
    case "down": {
      const i = column.indexOf(key) + (direction === "up" ? -1 : 1);
      return column[i] ?? null;
    }
    case "left": {
      const parent = nodes.find((n) => n.key === key)?.parent;
      if (parent && layout.boxes.has(parent)) return parent;
      for (let c = box.column - 1; c >= 0; c--) {
        const hit = nearestIn(layout.columns[c] ?? []);
        if (hit) return hit;
      }
      return null;
    }
    case "right": {
      const child = nodes.find((n) => n.parent === key && layout.boxes.has(n.key));
      if (child) return child.key;
      for (let c = box.column + 1; c < layout.columns.length; c++) {
        const hit = nearestIn(layout.columns[c] ?? []);
        if (hit) return hit;
      }
      return null;
    }
    default:
      return null;
  }
}
