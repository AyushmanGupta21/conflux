import * as React from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { GitMerge, X } from "lucide-react";
import { monaco } from "./monacoSetup";
import { cn } from "../lib/cn";
import { toast } from "../components/ui/toaster";
import { useEditorStore } from "./editorStore";
import { useAccountStore } from "../account/accountStore";
import { useMotionStore } from "../motion/useMotionStore";
import { useTeamStore } from "../team/teamStore";
import { useTeamSignals } from "../team/teamSignals";
import { conflictCards, type ConflictCard as Card } from "../team/conflictModel";
import { useFileConflicts } from "../team/fileConflicts";
import { useChangesDialogHost } from "../team/changesDialogHost";
import { basename, cap, describeChangeset, LIMITS } from "../team/teamModel";
import "./conflictZone.css";

/**
 * Conflicts kept aside, inline in the editor (docs/plans/website-parity.md, chapter 05): the
 * conflicting lines get a rose background and gutter bar, and under them a card in a Monaco view
 * zone: "Line n · incoming from X's machine, kept aside", your line and theirs, and
 * [Compare] [Take theirs] [Keep mine]. At most three cards, then "+n more". A card stays while
 * the teammate's copy is kept (it goes when you take theirs or keep yours) and can be dismissed.
 * With unsaved edits in the file, Take theirs and Keep mine wait until you save or discard.
 */
const CARD_HEIGHT = 118;

const dismissedCards = new Set<string>();

export function useConflictZones(editorRef: React.MutableRefObject<monaco.editor.IStandaloneCodeEditor | null>, path: string | null, modelVersion: number): JSX.Element | null {
  const conflicts = useFileConflicts(path);
  const [textVersion, setTextVersion] = useState(0);
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(() => new Set(dismissedCards));
  const [nodes, setNodes] = useState<Array<{ card: Card; node: HTMLElement }>>([]);
  const decorations = useRef<monaco.editor.IEditorDecorationsCollection | null>(null);

  // Your text changes the hunks: recompute shortly after typing stops.
  useEffect(() => {
    const model = editorRef.current?.getModel();
    if (!model || conflicts.length === 0) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const sub = model.onDidChangeContent(() => {
      clearTimeout(timer);
      timer = setTimeout(() => setTextVersion((v) => v + 1), 300);
    });
    return () => {
      clearTimeout(timer);
      sub.dispose();
    };
  }, [editorRef, modelVersion, conflicts.length]);

  const cards = useMemo(() => {
    const model = editorRef.current?.getModel();
    if (!model || conflicts.length === 0) return [];
    return conflictCards(conflicts, model.getValue(), dismissed);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conflicts, dismissed, textVersion, modelVersion]);

  useEffect(() => {
    const editor = editorRef.current;
    const model = editor?.getModel();
    if (!editor || !model) return undefined;
    decorations.current ??= editor.createDecorationsCollection();
    const lineCount = model.getLineCount();
    decorations.current.set(
      cards.map((c) => {
        const first = Math.min(Math.max(1, c.hunk.mineLine), lineCount);
        const last = Math.min(lineCount, first + Math.max(1, c.hunk.mine.length) - 1);
        return { range: new monaco.Range(first, 1, last, 1), options: { isWholeLine: true, className: "conflict-line", linesDecorationsClassName: "conflict-gutter" } };
      }),
    );
    const ids: string[] = [];
    const placed: Array<{ card: Card; node: HTMLElement }> = [];
    editor.changeViewZones((accessor) => {
      for (const card of cards) {
        const node = document.createElement("div");
        node.className = "conflict-zone";
        const after = Math.min(lineCount, Math.max(1, card.hunk.mineLine) + Math.max(1, card.hunk.mine.length) - 1);
        ids.push(accessor.addZone({ afterLineNumber: after, heightInPx: CARD_HEIGHT + (card.more ? 18 : 0), domNode: node, suppressMouseDown: false }));
        placed.push({ card, node });
      }
    });
    setNodes(placed);
    return () => {
      editor.changeViewZones((accessor) => ids.forEach((id) => accessor.removeZone(id)));
      decorations.current?.clear();
    };
  }, [cards, editorRef]);

  if (nodes.length === 0) return null;
  return (
    <>
      {nodes.map(({ card, node }) =>
        createPortal(
          <ConflictCard
            key={card.id}
            card={card}
            onDismiss={() => {
              dismissedCards.add(`${card.conflict.changesetId}:${card.conflict.path}`);
              setDismissed(new Set(dismissedCards));
            }}
          />,
          node,
        ),
      )}
    </>
  );
}

function ConflictCard({ card, onDismiss }: { card: Card; onDismiss: () => void }): JSX.Element {
  const { conflict, hunk } = card;
  const reduced = useMotionStore((s) => s.isReducedMotion);
  const dirty = useEditorStore((s) => s.tabs.some((t) => t.relativePath.replace(/\\/g, "/") === conflict.path && t.isDirty));
  const focusKey = `${conflict.changesetId}:${conflict.path}`;
  const askTheirs = useTeamSignals((s) => s.conflictFocus === focusKey);
  const [confirming, setConfirming] = useState(askTheirs);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (askTheirs) {
      setConfirming(true);
      useTeamSignals.getState().setConflictFocus(null);
    }
  }, [askTheirs]);
  const name = basename(conflict.path);
  const blockedTitle = dirty ? "Save or discard your unsaved edits to this file first" : undefined;

  const compare = (): void => {
    const me = useAccountStore.getState().state?.user?.id ?? null;
    useChangesDialogHost.getState().open({ changeset: describeChangeset(conflict.changeset, me), title: name, compare: true, path: conflict.path });
  };
  const takeTheirs = async (): Promise<void> => {
    setBusy(true);
    const r = await useTeamStore.getState().takeTheirs(conflict.changesetId, conflict.path, conflict.execSensitive);
    setBusy(false);
    setConfirming(false);
    if (!r.ok) toast.error("Could not use their version", { description: r.error });
    else if (r.data.outcome === "applied") {
      toast.success(`${name} now has ${conflict.fromName}'s version`);
      void useEditorStore.getState().reloadFromDisk(conflict.path);
    }
  };
  const keepMine = async (): Promise<void> => {
    setBusy(true);
    const r = await useTeamStore.getState().keepMine(conflict.changesetId, conflict.path);
    setBusy(false);
    if (!r.ok) toast.error("Could not keep your version", { description: r.error });
    else toast.success(`Kept your version of ${name}`, { description: `${conflict.fromName}'s copy was removed. Nothing in your file changed.` });
  };

  const mineLine = hunk.mine[0] ?? "";
  const theirLine = conflict.theirs === null ? "(they deleted this file)" : (hunk.theirs[0] ?? "(they removed these lines)");
  return (
    <div
      className={cn("conflict-card", !reduced && "is-entering")}
      role="group"
      aria-label={`Conflict in ${name}, line ${hunk.mineLine}`}
      data-testid="conflict-card"
      data-path={conflict.path}
      // Keep the editor from moving the caret under the card.
      onMouseDown={(e) => e.stopPropagation()}
    >
      <div className="flex items-center gap-2 text-[11.5px] font-semibold text-[#f0b3b8]" data-testid="conflict-card-header">
        <GitMerge className="size-3.5 shrink-0" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">
          Line {hunk.mineLine} · incoming from {cap(conflict.fromName, LIMITS.name)}&apos;s machine, kept aside
          {conflict.reason === "unsaved" ? " (you had unsaved edits)" : conflict.reason === "claimed" ? " (an agent was editing it)" : ""}
        </span>
        <button type="button" className="conflict-card-close" onClick={onDismiss} aria-label="Dismiss" title="Dismiss">
          <X className="size-3" aria-hidden="true" />
        </button>
      </div>
      <div className="conflict-card-diff">
        <div className="is-yours" title={mineLine} data-testid="conflict-card-yours">
          <span className="conflict-card-side">yours </span>
          {mineLine.trim() || "(empty line)"}
        </div>
        <div className="is-theirs" title={theirLine} data-testid="conflict-card-theirs">
          <span className="conflict-card-side">theirs</span> {theirLine.trim() || "(empty line)"}
        </div>
      </div>
      {confirming ? (
        <div className="mt-2 flex items-center gap-1.5 text-[10.5px]">
          <span className="min-w-0 flex-1 truncate text-fg">
            Replace your {name} with {conflict.fromName}&apos;s{conflict.execSensitive ? " (this file can run code)" : ""}?
          </span>
          <button type="button" className="conflict-card-btn is-primary" disabled={busy || dirty} title={blockedTitle} onClick={() => void takeTheirs()} data-testid="conflict-card-confirm">
            Replace
          </button>
          <button type="button" className="conflict-card-btn" onClick={() => setConfirming(false)}>
            Cancel
          </button>
        </div>
      ) : (
        <div className="mt-2 flex items-center gap-1.5 text-[10.5px]">
          <button type="button" className="conflict-card-btn is-primary" onClick={compare} data-testid="conflict-card-compare">
            Compare
          </button>
          <button type="button" className="conflict-card-btn" disabled={busy || dirty} title={blockedTitle} onClick={() => setConfirming(true)} data-testid="conflict-card-take-theirs">
            Take theirs
          </button>
          <button type="button" className="conflict-card-btn" disabled={busy || dirty} title={blockedTitle} onClick={() => void keepMine()} data-testid="conflict-card-keep-mine">
            Keep mine
          </button>
          {dirty ? <span className="truncate text-fg-muted">Save first to choose</span> : null}
        </div>
      )}
      {card.more > 0 ? <div className="mt-1.5 text-[10.5px] text-fg-muted">+{card.more} more</div> : null}
    </div>
  );
}
