import * as Y from "yjs";
import { useCollabStatus } from "./collabStatus";
import { MonacoYBinding, type ChangedRange } from "./collabBinding";
import type { monaco } from "./monacoSetup";
import { normalizePath, sharedBuffers, useAgentEdits } from "./sharedBuffers";
import { useEditorStore } from "./editorStore";

/**
 * Collaborative sessions per open file (TASK-COLLAB-008/009). A session exists while a
 * file of a *linked* shared project is open; the renderer Y.Doc is bound to the file's
 * Monaco model and mirrors the main process document over IPC.
 *
 * Live agent edits (docs/plans/multi-device-agents.md, slice 5): an update that arrives
 * tagged with an agent is applied with an {@link AgentOrigin}, so the binding reports where
 * it landed and the editor can show who made it.
 */
export { useCollabStatus, type CollabFileStatus } from "./collabStatus";

/** Transaction origin of a remote change an agent made (never echoed back to the main process). */
export class AgentOrigin {
  public constructor(
    public readonly agentId: string,
    public readonly userId: string,
  ) {}
}

const isRemote = (origin: unknown): boolean => origin === "remote" || origin instanceof AgentOrigin;

interface Session {
  path: string;
  projectId: string;
  documentId: string;
  doc: Y.Doc;
  binding: MonacoYBinding | null;
}

interface PendingUpdate {
  update: string;
  agent?: { agentId: string; userId: string } | undefined;
}

const b64 = (u: Uint8Array): string => {
  let s = "";
  for (let i = 0; i < u.length; i += 1) s += String.fromCharCode(u[i]!);
  return btoa(s);
};
const unb64 = (s: string): Uint8Array => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

const sessions = new Map<string, Session>(); // by path
const byDocument = new Map<string, Session>();
const opening = new Map<string, Promise<Session | null>>();
/** Remote updates that arrive before the session finished opening (bounded). */
const early = new Map<string, PendingUpdate[]>();
const MAX_EARLY_UPDATES = 500;
let wired = false;

const originOf = (p: PendingUpdate): unknown => (p.agent ? new AgentOrigin(p.agent.agentId, p.agent.userId) : "remote");

function wireEvents(): void {
  if (wired) return;
  wired = true;
  window.conflux.events.onCollabRemote(({ documentId, update, agent }) => {
    const pending: PendingUpdate = { update, agent };
    const session = byDocument.get(documentId);
    if (!session) {
      const queue = early.get(documentId) ?? [];
      if (queue.length < MAX_EARLY_UPDATES) early.set(documentId, [...queue, pending]);
      return;
    }
    Y.applyUpdate(session.doc, unb64(update), originOf(pending));
  });
  window.conflux.events.onCollabStatus(({ documentId, live, canEdit }) => {
    const session = byDocument.get(documentId);
    if (session) useCollabStatus.getState().set(session.path, { documentId, live, canEdit });
  });
}

/**
 * Remote changes reach the tab state too (also for tabs in the background, whose model is
 * not the one the editor listens to), and agent changes are remembered for attribution.
 */
function remoteChangeListener(path: string, model: monaco.editor.ITextModel) {
  return (origin: unknown, ranges: ChangedRange[]): void => {
    const editor = useEditorStore.getState();
    const tab = editor.tabs.find((t) => normalizePath(t.relativePath) === path);
    if (tab) editor.updateContent(tab.relativePath, model.getValue());
    if (origin instanceof AgentOrigin) {
      useAgentEdits.getState().record({ path, agentId: origin.agentId, userId: origin.userId, ranges, at: Date.now() });
    }
  };
}

/**
 * Opens (or reuses) the shared session for `path` and binds it to `model`. Only the
 * document's creator seeds it with the local file content; everyone else adopts the
 * shared text.
 */
export async function attachCollaboration(projectId: string, path: string, model: monaco.editor.ITextModel): Promise<void> {
  wireEvents();
  const existing = sessions.get(path);
  if (existing && existing.projectId === projectId) {
    if (!existing.binding) existing.binding = new MonacoYBinding(existing.doc.getText("content"), model, remoteChangeListener(path, model));
    return;
  }
  if (existing) detachCollaboration(path);

  let pending = opening.get(path);
  if (!pending) {
    pending = openSession(projectId, path, model).finally(() => opening.delete(path));
    opening.set(path, pending);
  }
  await pending;
}

async function openSession(projectId: string, path: string, model: monaco.editor.ITextModel): Promise<Session | null> {
  const result = await window.conflux.collab.open({ projectId, path });
  if (!result.ok) return null;
  const { documentId, created, canEdit, live, state } = result.data;
  const doc = new Y.Doc();
  Y.applyUpdate(doc, unb64(state), "remote");
  for (const pending of early.get(documentId) ?? []) Y.applyUpdate(doc, unb64(pending.update), originOf(pending));
  early.delete(documentId);

  const text = doc.getText("content");
  if (created && text.length === 0 && canEdit) {
    // First opener seeds the shared document with the file as it is on disk.
    text.insert(0, model.getValue());
  }
  doc.on("update", (update: Uint8Array, origin: unknown) => {
    if (isRemote(origin)) return;
    void window.conflux.collab.update({ documentId, update: b64(update) });
  });
  if (created && canEdit) {
    // Push the seed (it happened before the listener was attached).
    void window.conflux.collab.update({ documentId, update: b64(Y.encodeStateAsUpdate(doc)) });
  }

  const session: Session = { path, projectId, documentId, doc, binding: new MonacoYBinding(text, model, remoteChangeListener(path, model)) };
  sessions.set(path, session);
  byDocument.set(documentId, session);
  sharedBuffers.add(path);
  useCollabStatus.getState().set(path, { documentId, live, canEdit });
  return session;
}

/** Called when a tab closes or the project is unlinked. */
export function detachCollaboration(path: string): void {
  const session = sessions.get(path);
  if (!session) return;
  session.binding?.destroy();
  session.doc.destroy();
  sessions.delete(path);
  byDocument.delete(session.documentId);
  sharedBuffers.delete(path);
  const mark = useAgentEdits.getState().byPath[path];
  if (mark) useAgentEdits.getState().clear(path, mark.id);
  useCollabStatus.getState().set(path, null);
  void window.conflux.collab.close({ documentId: session.documentId });
}

export function detachAll(except: Set<string> = new Set()): void {
  for (const path of [...sessions.keys()]) if (!except.has(path)) detachCollaboration(path);
}
