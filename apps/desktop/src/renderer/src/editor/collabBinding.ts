import * as Y from "yjs";
import type { monaco } from "./monacoSetup";

/**
 * Two-way binding between a Monaco text model and a Y.Text (TASK-COLLAB-009).
 *
 * Local edits become one Yjs transaction per Monaco change event (origin "monaco");
 * remote Yjs changes are applied to the model as minimal edits, muted so they are not
 * echoed back. Changes in one Monaco event refer to pre-change offsets, so they are applied
 * from the highest offset down.
 *
 * `onRemoteChange` hears where every remote change landed (model ranges after the change;
 * deletions are empty ranges), with the transaction origin, so the editor can show who made
 * it (live agent edits, docs/plans/multi-device-agents.md slice 5).
 */
export interface ChangedRange {
  startLineNumber: number;
  startColumn: number;
  endLineNumber: number;
  endColumn: number;
}

export type RemoteChangeListener = (origin: unknown, ranges: ChangedRange[]) => void;

export class MonacoYBinding {
  private muted = false;
  private readonly disposeModelListener: () => void;
  private readonly observer: (event: Y.YTextEvent, tr: Y.Transaction) => void;

  public constructor(
    private readonly ytext: Y.Text,
    private readonly model: monaco.editor.ITextModel,
    private readonly onRemoteChange?: RemoteChangeListener,
  ) {
    // The shared text is the source of truth once bound.
    const shared = ytext.toString();
    if (model.getValue() !== shared) this.withMute(() => model.setValue(shared));

    const sub = model.onDidChangeContent((event) => {
      if (this.muted) return;
      const doc = ytext.doc;
      if (!doc) return;
      const changes = [...event.changes].sort((a, b) => b.rangeOffset - a.rangeOffset);
      doc.transact(() => {
        for (const change of changes) {
          if (change.rangeLength > 0) ytext.delete(change.rangeOffset, change.rangeLength);
          if (change.text) ytext.insert(change.rangeOffset, change.text);
        }
      }, "monaco");
    });
    this.disposeModelListener = () => sub.dispose();

    this.observer = (event, tr) => {
      if (tr.origin === "monaco") return;
      const changed: ChangedRange[] = [];
      this.withMute(() => {
        // Delta offsets already include the effect of earlier ops in the same delta, so
        // applying each op immediately keeps model positions correct (and the ranges of
        // earlier ops stay valid: later ops only touch text after them).
        let offset = 0;
        for (const op of event.delta) {
          if (op.retain !== undefined) {
            offset += op.retain;
          } else if (op.insert !== undefined) {
            const text = typeof op.insert === "string" ? op.insert : "";
            const at = this.model.getPositionAt(offset);
            this.model.applyEdits([{ range: { startLineNumber: at.lineNumber, startColumn: at.column, endLineNumber: at.lineNumber, endColumn: at.column }, text }]);
            const end = this.model.getPositionAt(offset + text.length);
            changed.push({ startLineNumber: at.lineNumber, startColumn: at.column, endLineNumber: end.lineNumber, endColumn: end.column });
            offset += text.length;
          } else if (op.delete !== undefined) {
            const from = this.model.getPositionAt(offset);
            const to = this.model.getPositionAt(offset + op.delete);
            this.model.applyEdits([{ range: { startLineNumber: from.lineNumber, startColumn: from.column, endLineNumber: to.lineNumber, endColumn: to.column }, text: "" }]);
            const at = this.model.getPositionAt(offset);
            changed.push({ startLineNumber: at.lineNumber, startColumn: at.column, endLineNumber: at.lineNumber, endColumn: at.column });
          }
        }
        // Safety net: if anything drifted, converge on the shared text.
        if (this.model.getValue() !== ytext.toString()) this.model.setValue(ytext.toString());
      });
      if (changed.length > 0) this.onRemoteChange?.(tr.origin, changed);
    };
    ytext.observe(this.observer);
  }

  public destroy(): void {
    this.disposeModelListener();
    this.ytext.unobserve(this.observer);
  }

  private withMute(fn: () => void): void {
    this.muted = true;
    try {
      fn();
    } finally {
      this.muted = false;
    }
  }
}
