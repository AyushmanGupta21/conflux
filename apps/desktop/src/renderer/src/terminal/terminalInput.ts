/**
 * Ordered terminal input. Each `terminal:write` is its own IPC call and the backend may run
 * concurrent calls in any order, so fire-and-forget writes can reach the shell scrambled
 * ("echo ok" arriving as "ecoh ko"). Input for a session is therefore sent one call at a time;
 * keystrokes typed while a call is in flight are coalesced into the next one.
 */

/** Matches the `terminal:write` request limit (UTF-16 code units). */
const MAX_CHUNK = 1024 * 1024;

interface SessionQueue {
  pending: string;
  sending: boolean;
}

const queues = new Map<string, SessionQueue>();

async function drain(sessionId: string, queue: SessionQueue): Promise<void> {
  queue.sending = true;
  try {
    while (queue.pending) {
      const chunk = queue.pending.slice(0, MAX_CHUNK);
      queue.pending = queue.pending.slice(chunk.length);
      await window.conflux.terminal.write({ sessionId, data: chunk });
    }
  } finally {
    queue.sending = false;
    if (!queue.pending) queues.delete(sessionId);
  }
}

/** Queues `data` for `sessionId`, preserving the order in which input was produced. */
export function writeTerminalInput(sessionId: string, data: string): void {
  if (!data) return;
  let queue = queues.get(sessionId);
  if (!queue) {
    queue = { pending: "", sending: false };
    queues.set(sessionId, queue);
  }
  queue.pending += data;
  if (!queue.sending) void drain(sessionId, queue);
}
