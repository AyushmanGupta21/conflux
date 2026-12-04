import { useSyncExternalStore } from "react";

/** Distinct, readable hues for teammates (index into the `.remote-hue-N` classes in styles.css). */
export const REMOTE_HUES = 6;

/**
 * The palette in the order members get it (G11): the first member to join is amber, then sky,
 * green, orchid, rose and periwinkle, as on the website (Priya, Jonas, Lena, Maya). Indexes are
 * the `.remote-hue-N` classes.
 */
export const JOIN_ORDER_HUES: readonly number[] = [0, 3, 1, 2, 4, 5];

/** A member as the server lists it: enough to order by joining. */
export interface HueMember {
  user_id: string;
  joined_at: string;
}

/**
 * Hues by member join order (G11): the n-th member to join gets the n-th colour, so the first
 * six people of a project never share one. Ties keep a stable order by user id. Pure.
 */
export function hueOrder(members: readonly HueMember[]): Map<string, number> {
  const sorted = [...members].sort((a, b) => a.joined_at.localeCompare(b.joined_at) || a.user_id.localeCompare(b.user_id));
  const out = new Map<string, number>();
  for (const m of sorted) {
    if (!out.has(m.user_id)) out.set(m.user_id, JOIN_ORDER_HUES[out.size % JOIN_ORDER_HUES.length]!);
  }
  return out;
}

function hashHue(userId: string): number {
  let h = 0;
  for (let i = 0; i < userId.length; i++) h = (h * 31 + userId.charCodeAt(i)) >>> 0;
  return h % REMOTE_HUES;
}

// The linked project's join order. One table for the window: every place that colours a person
// (avatars, cursors, the agent pointer, the Team panel) reads it through `teammateHue`.
let order: ReadonlyMap<string, number> = new Map();
let ranks: ReadonlyMap<string, number> = new Map();
let version = 0;
const listeners = new Set<() => void>();

/** Sets the members whose join order decides the colours (the linked project's; none: hashing). */
export function setTeammateHueMembers(members: readonly HueMember[] | null): void {
  const next = hueOrder(members ?? []);
  if (next.size === order.size && [...next].every(([id, hue]) => order.get(id) === hue)) return;
  order = next;
  ranks = new Map([...next.keys()].map((id, i) => [id, i]));
  version += 1;
  for (const listener of listeners) listener();
}

/** Whether `userId` has a join-order colour (a member of the linked project, as last listed). */
export function hasJoinOrderHue(userId: string): boolean {
  return order.has(userId);
}

/** A person's place in the join order (0 = joined first); people the list does not know sort after. */
export function teammateJoinRank(userId: string): number {
  return ranks.get(userId) ?? Number.MAX_SAFE_INTEGER;
}

/**
 * A teammate's stable colour: the same person keeps the same colour in every file and view. By
 * join order for members of the linked project (G11), else a hash of the id.
 */
export function teammateHue(userId: string): number {
  return order.get(userId) ?? hashHue(userId);
}

/** Re-renders when the join order changes (a member joined, another project was linked). */
export function useTeammateHueVersion(): number {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => version,
    () => version,
  );
}
