import { and, asc, eq, inArray } from "drizzle-orm";
import * as Y from "yjs";
import { collabDocumentUpdates, collabDocuments, newId, withTenantTx, type Database, type Tx } from "@conflux/db";
import { ApiError } from "../errors";

/**
 * Server side of collaborative editing (TASK-COLLAB-008, collaboration.md #207-#208).
 *
 * - One Yjs document per (project, project-relative path).
 * - Every update is appended to Postgres *before* it is applied in memory, acknowledged
 *   or broadcast, so an acknowledged edit is durable.
 * - Joining uses the Yjs state-vector exchange: the server sends what the client lacks,
 *   the client sends what the server lacks, so offline edits merge on reconnect.
 * - Compaction folds the update log into one snapshot row once it grows long.
 * - Several API instances may hold the same document in memory. Only the instance that
 *   accepted an update persists it; the others apply it in memory (`applyRemote`) and can
 *   reload from Postgres (`refresh`) when they may have missed some. Compaction therefore
 *   folds what is *stored* (never one instance's in-memory copy) and deletes exactly the
 *   rows it folded, under a row lock on the document.
 */
export const MAX_UPDATE_BYTES = 1024 * 1024;
export const COMPACT_AFTER_UPDATES = 200;

interface LoadedDoc {
  id: string;
  organizationId: string;
  projectId: string;
  path: string;
  doc: Y.Doc;
  updatesSinceSnapshot: number;
  /** Serialises writes per document. */
  queue: Promise<unknown>;
  lastUsed: number;
}

export function normaliseDocPath(path: string): string {
  const p = path.replace(/\\/g, "/").replace(/^\.\/+/, "");
  if (!p || p.startsWith("/") || /^[a-zA-Z]:/.test(p) || p.split("/").some((seg) => seg === ".." || seg === "")) {
    throw new ApiError("VALIDATION_ERROR", "Documents use project-relative paths.", { field: "path" });
  }
  if (p.length > 500) throw new ApiError("VALIDATION_ERROR", "The path is too long.", { field: "path" });
  return p;
}

/** Every stored row of a document (snapshot and unfolded updates), oldest first. */
async function storedUpdates(tx: Tx, documentId: string) {
  return tx
    .select({ seq: collabDocumentUpdates.seq, update: collabDocumentUpdates.update, isSnapshot: collabDocumentUpdates.isSnapshot })
    .from(collabDocumentUpdates)
    .where(eq(collabDocumentUpdates.documentId, documentId))
    .orderBy(asc(collabDocumentUpdates.seq));
}

export class CollabService {
  private readonly docs = new Map<string, LoadedDoc>();
  private readonly loading = new Map<string, Promise<LoadedDoc>>();

  public constructor(private readonly db: Database) {}

  /** Get-or-create the document for a path. Only the creator should seed initial text. */
  public async resolve(
    scope: { orgIds: string[]; userId: string },
    project: { id: string; organizationId: string },
    path: string,
  ): Promise<{ documentId: string; created: boolean }> {
    const clean = normaliseDocPath(path);
    return withTenantTx(this.db, scope, async (tx) => {
      const inserted = await tx
        .insert(collabDocuments)
        .values({ id: newId("document"), organizationId: project.organizationId, projectId: project.id, path: clean, createdBy: scope.userId })
        .onConflictDoNothing()
        .returning({ id: collabDocuments.id });
      if (inserted[0]) return { documentId: inserted[0].id, created: true };
      const [existing] = await tx
        .select({ id: collabDocuments.id })
        .from(collabDocuments)
        .where(and(eq(collabDocuments.projectId, project.id), eq(collabDocuments.path, clean)))
        .limit(1);
      if (!existing) throw new ApiError("CONFLICT", "The document could not be created. Retry.");
      return { documentId: existing.id, created: false };
    });
  }

  /** Loads (once) and returns the live document; the caller has already authorized access. */
  public async load(scope: { orgIds: string[]; userId: string }, documentId: string): Promise<LoadedDoc> {
    const cached = this.docs.get(documentId);
    if (cached) {
      cached.lastUsed = Date.now();
      return cached;
    }
    let pending = this.loading.get(documentId);
    if (!pending) {
      pending = this.doLoad(scope, documentId).finally(() => this.loading.delete(documentId));
      this.loading.set(documentId, pending);
    }
    return pending;
  }

  private async doLoad(scope: { orgIds: string[]; userId: string }, documentId: string): Promise<LoadedDoc> {
    const loaded = await withTenantTx(this.db, scope, async (tx) => {
      const [meta] = await tx.select().from(collabDocuments).where(eq(collabDocuments.id, documentId)).limit(1);
      if (!meta) throw new ApiError("NOT_FOUND");
      const rows = await storedUpdates(tx, documentId);
      return { meta, rows };
    });
    const doc = new Y.Doc({ gc: true });
    for (const row of loaded.rows) Y.applyUpdate(doc, row.update);
    const entry: LoadedDoc = {
      id: documentId,
      organizationId: loaded.meta.organizationId,
      projectId: loaded.meta.projectId,
      path: loaded.meta.path,
      doc,
      updatesSinceSnapshot: loaded.rows.filter((r) => !r.isSnapshot).length,
      queue: Promise.resolve(),
      lastUsed: Date.now(),
    };
    this.docs.set(documentId, entry);
    return entry;
  }

  /** What the client lacks, given its state vector. */
  public diffFor(entry: LoadedDoc, clientStateVector: Uint8Array | null): { update: Uint8Array; stateVector: Uint8Array } {
    return {
      update: clientStateVector ? Y.encodeStateAsUpdate(entry.doc, clientStateVector) : Y.encodeStateAsUpdate(entry.doc),
      stateVector: Y.encodeStateVector(entry.doc),
    };
  }

  /**
   * Persists then applies an update; returns the stored sequence.
   */
  public apply(entry: LoadedDoc, update: Uint8Array, actorId: string): Promise<{ seq: number | null }> {
    if (update.byteLength === 0 || update.byteLength > MAX_UPDATE_BYTES) {
      return Promise.reject(new ApiError("VALIDATION_ERROR", "The update is empty or too large."));
    }
    const run = entry.queue.then(async () => {
      // Reject malformed updates before they reach the log (applying is idempotent, so
      // re-sent updates are harmless and compaction folds duplicates away).
      try {
        Y.decodeUpdate(update);
      } catch {
        throw new ApiError("VALIDATION_ERROR", "The update is not a valid Yjs update.");
      }
      const [row] = await withTenantTx(this.db, { orgIds: [entry.organizationId] }, (tx) =>
        tx
          .insert(collabDocumentUpdates)
          .values({ documentId: entry.id, organizationId: entry.organizationId, update, actorId })
          .returning({ seq: collabDocumentUpdates.seq }),
      );
      Y.applyUpdate(entry.doc, update);
      entry.updatesSinceSnapshot += 1;
      entry.lastUsed = Date.now();
      if (entry.updatesSinceSnapshot >= COMPACT_AFTER_UPDATES) await this.compact(entry);
      return { seq: row?.seq ?? null };
    });
    entry.queue = run.catch(() => undefined);
    return run;
  }

  /**
   * Folds the stored log into a snapshot row and deletes the rows it folded
   * (collaboration.md #208). Built from Postgres, not from this instance's in-memory copy,
   * so updates persisted by another API instance that have not reached this one yet are
   * never lost; rows inserted meanwhile are not deleted (they stay for the next fold).
   */
  public async compact(entry: LoadedDoc): Promise<void> {
    const snapshot = await withTenantTx(this.db, { orgIds: [entry.organizationId] }, async (tx) => {
      // One compaction per document at a time across instances.
      await tx.select({ id: collabDocuments.id }).from(collabDocuments).where(eq(collabDocuments.id, entry.id)).for("update");
      const rows = await storedUpdates(tx, entry.id);
      const folded = new Y.Doc({ gc: true });
      for (const row of rows) Y.applyUpdate(folded, row.update);
      const state = Y.encodeStateAsUpdate(folded);
      folded.destroy();
      await tx
        .insert(collabDocumentUpdates)
        .values({ documentId: entry.id, organizationId: entry.organizationId, update: state, actorId: "system", isSnapshot: true });
      const seqs = rows.map((r) => r.seq);
      for (let i = 0; i < seqs.length; i += 1_000) {
        await tx
          .delete(collabDocumentUpdates)
          .where(and(eq(collabDocumentUpdates.documentId, entry.id), inArray(collabDocumentUpdates.seq, seqs.slice(i, i + 1_000))));
      }
      await tx.update(collabDocuments).set({ updatedAt: new Date() }).where(eq(collabDocuments.id, entry.id));
      return state;
    });
    // Anything another instance stored that this copy had not seen yet.
    Y.applyUpdate(entry.doc, snapshot, "remote");
    entry.updatesSinceSnapshot = 0;
  }

  /** The in-memory copy if this instance has the document loaded (or is loading it). */
  private async loaded(documentId: string): Promise<LoadedDoc | null> {
    const cached = this.docs.get(documentId);
    if (cached) return cached;
    const pending = this.loading.get(documentId);
    return pending ? pending.catch(() => null) : null;
  }

  /**
   * Applies an update another API instance already authorized and persisted, to this
   * instance's in-memory copy (if loaded; otherwise the next load reads it from Postgres).
   * Never persisted again. Ordered with this instance's own writes to the document.
   */
  public async applyRemote(documentId: string, update: Uint8Array): Promise<boolean> {
    const entry = await this.loaded(documentId);
    if (!entry) return false;
    const run = entry.queue.then(() => {
      Y.applyUpdate(entry.doc, update, "remote");
      entry.lastUsed = Date.now();
    });
    entry.queue = run.catch(() => undefined);
    await run;
    return true;
  }

  /**
   * Re-reads the stored log into the in-memory copy (after a NATS outage, or when another
   * instance announces a change too large to relay). Returns what the copy gained, encoded
   * as one update, or null when nothing was missing / the document is not loaded.
   */
  public async refresh(documentId: string): Promise<Uint8Array | null> {
    const entry = await this.loaded(documentId);
    if (!entry) return null;
    const run = entry.queue.then(async () => {
      const rows = await withTenantTx(this.db, { orgIds: [entry.organizationId] }, (tx) => storedUpdates(tx, documentId));
      // Collect exactly what changed (inserts and deletions) while merging.
      const gained: Uint8Array[] = [];
      const collect = (update: Uint8Array) => gained.push(update);
      entry.doc.on("update", collect);
      try {
        for (const row of rows) Y.applyUpdate(entry.doc, row.update, "remote");
      } finally {
        entry.doc.off("update", collect);
      }
      return gained.length === 0 ? null : Y.mergeUpdates(gained);
    });
    entry.queue = run.catch(() => undefined);
    return run;
  }

  /** Ids of the documents this instance holds in memory. */
  public loadedIds(): string[] {
    return [...this.docs.keys()];
  }

  /** Drops one document from memory (it reloads from Postgres on next use). */
  public evict(documentId: string): void {
    const entry = this.docs.get(documentId);
    if (!entry) return;
    entry.doc.destroy();
    this.docs.delete(documentId);
  }

  /** Drops idle documents from memory (they reload from Postgres on next join). */
  public evictIdle(maxIdleMs = 10 * 60_000, isJoined: (documentId: string) => boolean = () => false): void {
    const cutoff = Date.now() - maxIdleMs;
    for (const [id, entry] of this.docs) {
      if (entry.lastUsed < cutoff && !isJoined(id)) {
        entry.doc.destroy();
        this.docs.delete(id);
      }
    }
  }
}
