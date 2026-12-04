import * as React from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { monaco } from "./monacoSetup";
import { getOrCreateModel, getViewState, saveViewState } from "./monacoModels";
import { useEditorStore } from "./editorStore";
import { ensureMonacoThemes, monacoThemeFor } from "./monacoTheme";
import { useWorkbenchStore } from "../workbench/workbenchStore";
import { useAccountStore } from "../account/accountStore";
import { useLinkedProjectId, useTeammates } from "../shared/presence";
import { attachCollaboration, detachAll, useCollabStatus } from "./collabSessions";
import { AGENT_EDIT_VISIBLE_MS, normalizePath, useAgentEdits } from "./sharedBuffers";
import { useTeamStore } from "../team/teamStore";
import { useSharedStore } from "../shared/sharedStore";
import { agentEditAuthor, agentEditText, agentPhrase, describeMark, localAgentEditAuthor, othersMarkOn } from "../team/teamModel";
import { Tooltip } from "../components/ui/tooltip";
import { RemoteCursorLayer, teammateHue } from "./remoteCursors";
import {
  AGENT_GLOW_FADE_MS,
  AGENT_REVEAL_BLOCK_LINES,
  LITE_TICK_MS,
  agentCursorStops,
  agentRevealPlan,
  liteShownLines,
  pointerTarget,
  regionGlow,
  revealFraction,
} from "./agentCursor";
import { sampleFirstPlaybackFrames, useEditorAnimationMode, type EditorAnimationMode } from "./editorAnimation";
import { Crosshair } from "lucide-react";
import { cn } from "../lib/cn";
import { toast } from "../components/ui/toaster";
import { agentFollowPath, followStep, useFollowStore } from "../shared/followStore";
import { useTeamModel } from "../team/useTeam";
import { useConflictZones } from "./conflictZone";
import { useExternalReloads } from "./externalReloads";
import { useTeamSignals } from "../team/teamSignals";
import "./editingHint.css";


import { useAgentStore } from "../agent/agentStore";
import { publishEditorScroll, usePreviewStore } from "./preview/previewStore";

/** A reload and a teammate's arrival this close together are the same change (either can come first). */
const ARRIVAL_PAIR_MS = 10_000;
/** An agent's edit this recent is still to be played when its file is shown (see `isFreshAgentEdit`). */
const FRESH_AGENT_EDIT_MS = 4_000;

/**
 * When each agent edit's playback started (by edit id). A fresh edit plays from when it is
 * first shown (a file opened for it is typed in from the start, not from when it was recorded,
 * which was before its text loaded); re-renders and switching back to the file continue it.
 */
const playOrigins = new Map<number, number>();
function playOrigin(id: number, at: number): number {
  let origin = playOrigins.get(id);
  if (origin === undefined) {
    const now = Date.now();
    origin = now - at < FRESH_AGENT_EDIT_MS ? now : at;
    playOrigins.set(id, origin);
    // Only recent edits matter; keep the map small.
    if (playOrigins.size > 64) playOrigins.delete(playOrigins.keys().next().value!);
  }
  return origin;
}

/** Whether `path` has an agent edit that arrived moments ago (its playback has not run yet). */
function isFreshAgentEdit(path: string): boolean {
  const mark = useAgentEdits.getState().byPath[normalizePath(path)];
  return mark !== undefined && Date.now() - mark.at < FRESH_AGENT_EDIT_MS;
}

/**
 * The editor surface comes in when the file shown changes while you watch or follow an agent,
 * or for a file an agent just wrote: a quick fade (Full: with a short rise), instead of the new
 * text popping in. Web Animations, so it is independent of CSS transitions and never delays
 * anything (the model is already attached).
 */
function playFileSwitch(node: HTMLElement | null, mode: EditorAnimationMode): void {
  if (!node || mode === "off" || typeof node.animate !== "function") return;
  node.getAnimations?.().forEach((a) => a.cancel());
  if (mode === "lite") {
    node.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 120, easing: "ease-out" });
    return;
  }
  node.animate(
    [
      { opacity: 0, transform: "translateY(6px)" },
      { opacity: 0, transform: "translateY(6px)", offset: 0.12 },
      { opacity: 1, transform: "none" },
    ],
    { duration: 220, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" },
  );
}

const EDITOR_FONT_FAMILY = "'JetBrains Mono Variable', 'Cascadia Code', Consolas, 'Courier New', monospace";

export function EditorPane(): JSX.Element {
  const containerRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);

  const activeRelativePath = useEditorStore((state) => state.activeRelativePath);
  const activeTab = useEditorStore((state) => state.tabs.find((tab) => tab.relativePath === state.activeRelativePath));
  const updateContent = useEditorStore((state) => state.updateContent);
  const updateCursor = useEditorStore((state) => state.updateCursor);
  const save = useEditorStore((state) => state.save);
  const resolvedTheme = useWorkbenchStore((state) => state.resolvedTheme);
  const linkedProjectId = useLinkedProjectId();
  const signedIn = useAccountStore((state) => state.state?.status === "signed_in");
  const openPaths = useEditorStore((state) => state.tabs.map((t) => t.relativePath).join("\n"));
  const collabStatus = useCollabStatus((state) => (activeRelativePath ? state.byPath[activeRelativePath] : undefined));
  const teammates = useTeammates(linkedProjectId);
  const decorationsRef = useRef<string[]>([]);
  const agentDecorationsRef = useRef<monaco.editor.IEditorDecorationsCollection | null>(null);
  const arrivalDecorationsRef = useRef<monaco.editor.IEditorDecorationsCollection | null>(null);
  const cursorLayerRef = useRef<RemoteCursorLayer | null>(null);
  const agentCursorLayerRef = useRef<RemoteCursorLayer | null>(null);
  /** An agent edit's text, hidden the moment it is recorded until its playback paints (no flash of the whole change). */
  const pendingHideRef = useRef<monaco.editor.IEditorDecorationsCollection | null>(null);
  // How agent edits play here (Full / Lite / Off, editor/editorAnimation.ts).
  const animationMode = useEditorAnimationMode();
  const animationModeRef = useRef(animationMode);
  animationModeRef.current = animationMode;

  // Live agent edits (docs/plans/multi-device-agents.md, slice 5): the latest change an agent
  // made to this file, attributed only if the team registry says the agent is the sender's.
  const activeShared = activeRelativePath ? normalizePath(activeRelativePath) : null;
  const agentEdit = useAgentEdits((state) => (activeShared ? state.byPath[activeShared] : undefined));
  const teamStatus = useTeamStore((state) => (state.projectId === linkedProjectId ? state.status : null));
  const presence = useSharedStore((state) => (linkedProjectId ? state.presence[linkedProjectId] : undefined));
  const me = useAccountStore((state) => state.state?.user?.id ?? null);
  const agentAuthor = useMemo(
    () =>
      agentEdit?.local
        ? localAgentEditAuthor(agentEdit.agentId, agentEdit.local.name)
        : agentEdit && teamStatus
          ? agentEditAuthor(teamStatus, presence ?? [], agentEdit, me)
          : null,
    [agentEdit, teamStatus, presence, me],
  );
  const agentEditLines = useMemo(() => {
    if (!agentEdit || agentEdit.ranges.length === 0) return null;
    const first = Math.min(...agentEdit.ranges.map((r) => r.startLineNumber));
    const last = Math.max(...agentEdit.ranges.map((r) => (r.endColumn === 1 && r.endLineNumber > r.startLineNumber ? r.endLineNumber - 1 : r.endLineNumber)));
    return { first, last: Math.max(first, last) };
  }, [agentEdit]);

  // Follow the workbench theme.
  useEffect(() => {
    ensureMonacoThemes();
    monaco.editor.setTheme(monacoThemeFor(resolvedTheme));
  }, [resolvedTheme]);

  // Create the editor instance once.
  useEffect(() => {
    if (!containerRef.current) return;

    ensureMonacoThemes();
    const editor = monaco.editor.create(containerRef.current, {
      automaticLayout: true,
      theme: monacoThemeFor(useWorkbenchStore.getState().resolvedTheme),
      minimap: { enabled: true, renderCharacters: false, scale: 1 },
      fontSize: 13,
      lineHeight: 21,
      // JetBrains Mono (bundled, see main.tsx) with its ligatures, as on the website.
      fontFamily: EDITOR_FONT_FAMILY,
      fontLigatures: true,
      readOnly: false,
      scrollBeyondLastLine: false,
      smoothScrolling: false,
      cursorBlinking: "blink",
      cursorSmoothCaretAnimation: "off",
      renderLineHighlight: "line",
      padding: { top: 0 },
      scrollbar: { verticalScrollbarSize: 14, horizontalScrollbarSize: 10 },
      bracketPairColorization: { enabled: true },
      guides: { bracketPairs: false, indentation: true },
    });
    editorRef.current = editor;
    // Monaco measures its font when created; once the bundled font has loaded, measure again
    // so the caret, selections and teammates' cursors line up with the glyphs.
    void document.fonts?.load(`13px ${EDITOR_FONT_FAMILY.split(",")[0]}`).then(() => monaco.editor.remeasureFonts(), () => undefined);
    cursorLayerRef.current = new RemoteCursorLayer(editor);
    agentCursorLayerRef.current = new RemoteCursorLayer(editor);
    agentDecorationsRef.current = editor.createDecorationsCollection();
    arrivalDecorationsRef.current = editor.createDecorationsCollection();
    pendingHideRef.current = editor.createDecorationsCollection();

    const contentSub = editor.onDidChangeModelContent(() => {
      const path = useEditorStore.getState().activeRelativePath;
      if (path) updateContent(path, editor.getValue());
    });

    const selectionSub = editor.onDidChangeCursorSelection((event) => {
      const selection = event.selection;
      updateCursor(
        { lineNumber: selection.positionLineNumber, column: selection.positionColumn },
        selection.isEmpty()
          ? null
          : {
              startLineNumber: selection.startLineNumber,
              startColumn: selection.startColumn,
              endLineNumber: selection.endLineNumber,
              endColumn: selection.endColumn,
            },
      );
    });

    // eslint-disable-next-line no-bitwise
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
      const path = useEditorStore.getState().activeRelativePath;
      if (path) void save(path);
    });

    // Ctrl+K V: open the Markdown/HTML preview to the side (VS Code's chord).
    editor.addCommand(
      // eslint-disable-next-line no-bitwise
      monaco.KeyMod.chord(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyK, monaco.KeyCode.KeyV),
      () => {
        if (!usePreviewStore.getState().openForActive()) toast.info("Preview is available for Markdown, HTML and SVG files.");
      },
    );

    // Editor → preview scroll sync: the (fractional) line at the top of the viewport.
    const scrollSub = editor.onDidScrollChange((event) => {
      if (!event.scrollTopChanged) return;
      const path = useEditorStore.getState().activeRelativePath;
      if (!path || !editor.getModel()) return;
      const start = editor.getVisibleRanges()[0]?.startLineNumber ?? 1;
      const lineHeight = editor.getOption(monaco.editor.EditorOption.lineHeight);
      const offset = (editor.getScrollTop() - editor.getTopForLineNumber(start)) / lineHeight;
      publishEditorScroll(path, start + Math.max(0, Math.min(1, offset)));
    });

    return () => {
      scrollSub.dispose();
      contentSub.dispose();
      selectionSub.dispose();
      cursorLayerRef.current?.dispose();
      cursorLayerRef.current = null;
      agentCursorLayerRef.current?.dispose();
      agentCursorLayerRef.current = null;
      agentDecorationsRef.current = null;
      arrivalDecorationsRef.current = null;
      pendingHideRef.current = null;
      editor.dispose();
      editorRef.current = null;
    };
  }, [updateContent, updateCursor, save]);

  // Swap the attached model when the active tab changes.
  useEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;

    const previousModel = editor.getModel();
    if (previousModel) {
      const previousPath = previousModel.uri.path.replace(/^\//, "");
      saveViewState(previousPath, editor.saveViewState());
    }

    if (!activeTab || activeTab.loadState !== "ready") {
      editor.setModel(null);
      return;
    }

    const model = getOrCreateModel(activeTab.relativePath, activeTab.content);
    if (model !== previousModel) {
      const f = useFollowStore.getState();
      // Started before the model is attached, so the new text never shows before it fades in.
      if (f.following || f.followingAgent || f.watchingLocal || isFreshAgentEdit(activeTab.relativePath)) playFileSwitch(containerRef.current, animationModeRef.current);
    }
    editor.setModel(model);

    const savedViewState = getViewState(activeTab.relativePath);
    if (savedViewState) editor.restoreViewState(savedViewState);
    editor.focus();

    // Shared editing for files of the shared project linked to this folder (COLLAB-009).
    if (linkedProjectId && signedIn) {
      void attachCollaboration(linkedProjectId, activeTab.relativePath.replace(/\\/g, "/"), model);
    }
  }, [activeRelativePath, activeTab?.loadState, linkedProjectId, signedIn]);

  // Leave sessions for closed tabs, or all of them when the folder is unlinked / signed out.
  useEffect(() => {
    const open = new Set(openPaths ? openPaths.split("\n").map((p) => p.replace(/\\/g, "/")) : []);
    detachAll(linkedProjectId && signedIn ? open : new Set());
  }, [openPaths, linkedProjectId, signedIn]);

  // View-only members cannot type into a shared document.
  useEffect(() => {
    editorRef.current?.updateOptions({ readOnly: collabStatus ? !collabStatus.canEdit : false });
  }, [collabStatus?.canEdit, collabStatus]);

  // Teammates' cursors and selections in this file (PRESENCE-004/005). Re-applied when
  // the attached model changes (tab switch, shared text replacing local text).
  const [modelVersion, setModelVersion] = useState(0);
  useEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;
    const sub = editor.onDidChangeModel(() => setModelVersion((v) => v + 1));
    return () => sub.dispose();
  }, []);
  useEffect(() => {
    const editor = editorRef.current;
    if (!editor || !editor.getModel()) return;
    const path = activeRelativePath?.split(String.fromCharCode(92)).join("/");
    const here = teammates.filter((m) => path && m.active_file === path);
    const decorations: monaco.editor.IModelDeltaDecoration[] = [];
    for (const m of here) {
      // The same colour for a person everywhere (cursor, selection, avatar ring, follow frame).
      const tone = `remote-hue-${teammateHue(m.user_id)}`;
      if (m.selection) {
        decorations.push({
          range: new monaco.Range(m.selection.start_line, m.selection.start_column, m.selection.end_line, m.selection.end_column),
          options: { className: `remote-selection ${tone}`, stickiness: 1, hoverMessage: { value: m.display_name } },
        });
      }
    }
    decorationsRef.current = editor.deltaDecorations(decorationsRef.current, decorations);
    // Cursors and name tags float above the text (content widgets) and glide as they move.
    cursorLayerRef.current?.update(
      here.filter((m) => m.cursor).map((m) => ({ userId: m.user_id, name: m.display_name, line: m.cursor!.line, column: m.cursor!.column })),
    );
  }, [teammates, activeRelativePath, modelVersion, collabStatus?.live]);

  // An agent's live edit, shown as on the website's demo: its pointer (in its owner's colour,
  // named) walks through the changed places top to bottom, and at each the new text appears
  // progressively with the pointer riding the reveal point; the changed lines light up and fade.
  // The edit is already applied (saves and shared editing never wait): text not yet revealed is
  // only drawn transparent. Any other change to the file finishes the reveal at once. The
  // timeline starts when the edit arrived, so re-renders continue it instead of replaying it.
  // Only an attributed change (see agentEditAuthor). How it plays depends on the editor
  // animation mode (editor/editorAnimation.ts): Full as described; Lite reveals whole lines in
  // blocks with a short fade, the pointer hops with a short transform, a solid tint steps out,
  // at a few updates a second; Off shows the final state with a still pointer.
  const followingAgent = useFollowStore((s) => s.followingAgent);
  const watchingLocal = useFollowStore((s) => s.watchingLocal);
  const authorKey = agentAuthor ? `${agentAuthor.agentId}\n${agentAuthor.tag}\n${agentAuthor.phrase}` : null;
  const revealRef = useRef<{ id: number; model: monaco.editor.ITextModel; anchors: monaco.editor.IEditorDecorationsCollection; settled: boolean } | null>(null);
  // The moment an agent edit is recorded for the file shown (right after its text entered the
  // buffer), its text is hidden until the playback below paints: otherwise the whole change could
  // show for a frame and then be "typed" again.
  useEffect(
    () =>
      useAgentEdits.subscribe((state, prev) => {
        const editor = editorRef.current;
        const hide = pendingHideRef.current;
        const path = useEditorStore.getState().activeRelativePath;
        if (!editor || !hide || !path || animationModeRef.current === "off") return;
        const key = normalizePath(path);
        const mark = state.byPath[key];
        const model = editor.getModel();
        if (!mark || mark === prev.byPath[key] || !model || revealRef.current?.id === mark.id) return;
        // Only on that file's own text (while a tab loads, the editor may still show another).
        if (normalizePath(model.uri.path.replace(/^\//, "")) !== key) return;
        hide.set(
          mark.ranges
            .filter((r) => r.endLineNumber > r.startLineNumber || r.endColumn > r.startColumn)
            .map((r) => ({
              range: model.validateRange(new monaco.Range(r.startLineNumber, r.startColumn, r.endLineNumber, r.endColumn)),
              options: { inlineClassName: "agent-reveal-hidden", stickiness: 1 },
            })),
        );
      }),
    [],
  );
  useEffect(() => {
    const editor = editorRef.current;
    const model = editor?.getModel();
    const layer = agentCursorLayerRef.current;
    const visible = agentDecorationsRef.current;
    pendingHideRef.current?.clear();
    if (!editor || !model || !visible) return undefined;
    if (!agentEdit || !agentAuthor) {
      visible.clear();
      layer?.update([]);
      revealRef.current?.anchors.clear();
      revealRef.current = null;
      return undefined;
    }
    const mode = animationMode;
    const lite = mode === "lite";
    const reduced = mode === "off";
    layer?.setLite(lite);
    const author = agentAuthor;
    const lineCount = model.getLineCount();
    const clampLine = (line: number): number => Math.min(Math.max(1, line), lineCount);
    const hover = { value: agentEditText(author, agentEditLines) };
    const sorted = [...agentEdit.ranges].sort((x, y) => x.startLineNumber - y.startLineNumber || x.startColumn - y.startColumn);
    // Anchors track each changed region through later edits (theirs or anyone's).
    let state = revealRef.current;
    if (!state || state.id !== agentEdit.id || state.model !== model) {
      state?.anchors.clear();
      const anchors = editor.createDecorationsCollection(
        sorted.map((r) => ({
          range: model.validateRange(new monaco.Range(r.startLineNumber, r.startColumn, r.endLineNumber, r.endColumn)),
          options: { stickiness: monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges },
        })),
      );
      state = { id: agentEdit.id, model, anchors, settled: false };
      revealRef.current = state;
    }
    const reveal = state;
    const ranges = (): (monaco.Range | null)[] => sorted.map((_, i) => reveal.anchors.getRange(i));
    const initial = ranges();
    const lengths = initial.map((r) => (r ? model.getOffsetAt(r.getEndPosition()) - model.getOffsetAt(r.getStartPosition()) : 0));
    const stops = agentCursorStops(sorted, lineCount);
    const plan = agentRevealPlan(
      stops,
      sorted.map((r) => clampLine(r.startLineNumber)),
      lengths,
    );
    const followState = useFollowStore.getState();
    const following = followState.followingAgent === author.agentId || followState.watchingLocal === author.agentId;
    const hueOf = agentEdit.userId;
    const origin = playOrigin(agentEdit.id, agentEdit.at);
    const end = plan.total + AGENT_GLOW_FADE_MS;
    let revealedRegion = -1;
    // Full, following: while the view scrolls to the next place, the pointer stays with the text
    // it is on and glides once the scroll is over (moving it during the scroll would jump).
    let holdUntil = 0;

    // Where a region's reveal has got to: text after `hiddenFrom` is not shown yet, the pointer is
    // at `at`. Large changes reveal line by line, small ones character by character; Lite always
    // reveals whole lines, a block at a time.
    const progress = (range: monaco.Range, f: number, i: number, t: number): { hiddenFrom: monaco.Position | null; at: monaco.Position } => {
      const startPos = range.getStartPosition();
      const endPos = range.getEndPosition();
      if (f >= 1 || range.isEmpty()) return { hiddenFrom: null, at: endPos };
      const span = range.endLineNumber - range.startLineNumber + 1;
      const byLines = (shown: number): { hiddenFrom: monaco.Position | null; at: monaco.Position } => {
        if (shown <= 0) return { hiddenFrom: startPos, at: startPos };
        if (shown >= span) return { hiddenFrom: null, at: endPos };
        const lastShown = range.startLineNumber + shown - 1;
        return { hiddenFrom: new monaco.Position(lastShown + 1, 1), at: new monaco.Position(lastShown, model.getLineMaxColumn(lastShown)) };
      };
      if (lite) {
        const slot = plan.windows[i];
        return byLines(liteShownLines(span, slot ? slot.end - slot.start : 0, f, slot ? t >= slot.start : true));
      }
      if (span > AGENT_REVEAL_BLOCK_LINES) return byLines(Math.ceil(f * span));
      const from = model.getOffsetAt(startPos);
      const to = model.getOffsetAt(endPos);
      const pos = model.getPositionAt(from + Math.round(f * (to - from)));
      return { hiddenFrom: pos, at: pos };
    };
    // Keep the pointer (and its name) inside the visible width: a long line's end may be far right.
    const visibleColumn = (pos: monaco.Position): number => {
      const charWidth = editor.getOption(monaco.editor.EditorOption.fontInfo).typicalHalfwidthCharacterWidth || 8;
      const layout = editor.getLayoutInfo();
      const first = Math.floor(editor.getScrollLeft() / charWidth) + 1;
      const room = Math.max(1, Math.floor((layout.contentWidth - 200) / charWidth));
      return Math.max(1, Math.min(pos.column, first + room));
    };
    const inView = (line: number): boolean => editor.getVisibleRanges().some((r) => line >= r.startLineNumber && line <= r.endLineNumber);
    const followScroll = lite || reduced ? monaco.editor.ScrollType.Immediate : monaco.editor.ScrollType.Smooth;

    // Lite and Off hand decorations to the editor only when they change.
    let painted = "";
    const paint = (): boolean => {
      const elapsed = Date.now() - origin;
      const t = reveal.settled || reduced ? Math.max(elapsed, plan.total) : elapsed;
      const current = ranges();
      const decorations: monaco.editor.IModelDeltaDecoration[] = [];
      const points: monaco.Position[] = [];
      current.forEach((range, i) => {
        if (!range) {
          points.push(new monaco.Position(1, 1));
          return;
        }
        const f = revealFraction(plan, i, t);
        const { hiddenFrom, at } = progress(range, f, i, t);
        points.push(at);
        const endPos = range.getEndPosition();
        if (hiddenFrom && hiddenFrom.isBefore(endPos)) {
          decorations.push({ range: monaco.Range.fromPositions(hiddenFrom, endPos), options: { inlineClassName: "agent-reveal-hidden", stickiness: 1 } });
        }
        const slot = plan.windows[i];
        if (!slot || t < slot.start) return;
        const shownEnd = hiddenFrom && hiddenFrom.isBefore(endPos) ? hiddenFrom : endPos;
        if (!range.getStartPosition().equals(shownEnd)) {
          decorations.push({
            range: monaco.Range.fromPositions(range.getStartPosition(), shownEnd),
            // Lite: each block fades in (its lines are rendered anew; earlier blocks keep theirs).
            options: lite && t < plan.total ? { className: "agent-edit-range", inlineClassName: "agent-reveal-in", stickiness: 1 } : { className: "agent-edit-range", stickiness: 1 },
          });
        }
        // Lines reached so far (an insertion ending at a line start does not light the next line).
        const lastLine = shownEnd.column === 1 && shownEnd.lineNumber > range.startLineNumber ? shownEnd.lineNumber - 1 : shownEnd.lineNumber;
        const glow = reduced ? (elapsed < end ? 1 : 0) : regionGlow(plan, i, t);
        const level = Math.min(5, Math.ceil(glow * 5));
        decorations.push({
          range: new monaco.Range(range.startLineNumber, 1, Math.max(range.startLineNumber, lastLine), 1),
          options:
            level > 0
              ? {
                  isWholeLine: true,
                  className: `agent-edit-line agent-glow-${level}${lite ? " is-lite" : ""}`,
                  linesDecorationsClassName: `agent-edit-gutter agent-glow-${level}`,
                  hoverMessage: hover,
                  stickiness: 1,
                }
              : { isWholeLine: true, linesDecorationsClassName: "agent-edit-gutter is-rest", hoverMessage: hover, stickiness: 1 },
        });
      });
      const signature =
        lite || reduced
          ? decorations
              .map((d) => `${d.range.startLineNumber}:${d.range.startColumn}-${d.range.endLineNumber}:${d.range.endColumn}:${d.options.className ?? ""}:${d.options.inlineClassName ?? ""}:${d.options.linesDecorationsClassName ?? ""}`)
              .join("|")
          : null;
      if (signature === null || signature !== painted) {
        visible.set(decorations);
        painted = signature ?? "";
      }
      const target = pointerTarget(plan, t);
      const range = target ? current[target.region] : null;
      if (target && range) {
        const pos = target.at === "start" ? range.getStartPosition() : points[target.region]!;
        // Following this agent: keep its pointer in view as it moves from place to place (and
        // along a long block). Full scrolls smoothly first, then glides the pointer there; Lite
        // scrolls at once.
        const below = following && !inView(pos.lineNumber);
        if (following && (target.region !== revealedRegion || below)) {
          revealedRegion = target.region;
          // (Also scrolls sideways to a change past the right edge.)
          editor.revealPositionInCenterIfOutsideViewport(pos, followScroll);
          if (below && followScroll === monaco.editor.ScrollType.Smooth) holdUntil = Date.now() + 140;
        }
        const holding = holdUntil > 0 && (Date.now() < holdUntil || layer?.scrolling === true);
        if (!holding) {
          holdUntil = 0;
          layer?.update([{ userId: author.agentId, name: author.tag, line: pos.lineNumber, column: visibleColumn(pos), hueOf, kind: "agent" }]);
        }
      }
      return elapsed < end;
    };

    const timers: number[] = [];
    let frame: number | undefined;
    const tick = (): void => {
      frame = paint() ? window.setTimeout(tick, reduced ? Math.max(16, end - (Date.now() - origin)) : lite ? LITE_TICK_MS : 33) : undefined;
    };
    tick();
    // Auto mode: the session's first Full playback measures frame times (a slow machine then
    // gets Lite). Only while the playback is moving.
    const stopSampling = mode === "full" && Date.now() - origin < plan.total ? sampleFirstPlaybackFrames() : null;
    if (stopSampling) timers.push(window.setTimeout(stopSampling, Math.max(0, origin + plan.total - Date.now())));
    // Anyone else changing the file ends the reveal: everything is shown as it is.
    const contentSub = model.onDidChangeContent(() => {
      if (reveal.settled) return;
      reveal.settled = true;
      window.clearTimeout(frame);
      tick();
    });
    const id = agentEdit.id;
    const path = agentEdit.path;
    const remaining = Math.max(0, origin + AGENT_EDIT_VISIBLE_MS - Date.now());
    timers.push(window.setTimeout(() => useAgentEdits.getState().clear(path, id), remaining));
    return () => {
      contentSub.dispose();
      window.clearTimeout(frame);
      timers.forEach((t) => window.clearTimeout(t));
      stopSampling?.();
    };
    // `agentAuthor` is read through `authorKey`: presence updates re-create it many times a second.
    // `loadState`: a file opened for the edit gets its playback in the commit that attaches its
    // model, so its whole text never shows first.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentEdit, authorKey, agentEditLines, modelVersion, animationMode, activeTab?.loadState]);

  // A teammate's changes that just arrived, in a tab with no unsaved edits: the tab shows the
  // new text (editorStore) and the changed lines light up and fade like an agent's live edit
  // (the website's chapter 04). Only a reload that goes with an arrival from a teammate glows.
  // Lite: a solid tint stepping out. Off: lit, without the fade, for the same time.
  const reloadMark = useExternalReloads((state) => (activeShared ? state.byPath[activeShared] : undefined));
  const arrival = useTeamSignals((state) => (activeShared ? state.arrivals[activeShared] : undefined));
  useEffect(() => {
    const model = editorRef.current?.getModel();
    const lit = arrivalDecorationsRef.current;
    if (!model || !lit) return undefined;
    lit.clear();
    if (!reloadMark || !arrival || reloadMark.lines.length === 0 || Math.abs(reloadMark.at - arrival.at) > ARRIVAL_PAIR_MS) return undefined;
    const origin = Math.max(reloadMark.at, arrival.at);
    const reduced = animationMode === "off";
    const lite = animationMode === "lite";
    const lineCount = model.getLineCount();
    const lines = reloadMark.lines.filter((l) => l.start <= lineCount);
    let timer: number | undefined;
    let painted = 0;
    const paint = (): boolean => {
      const elapsed = Date.now() - origin;
      if (elapsed >= AGENT_GLOW_FADE_MS) {
        lit.clear();
        return false;
      }
      const level = reduced ? 5 : Math.max(1, Math.ceil((1 - elapsed / AGENT_GLOW_FADE_MS) * 5));
      if (level === painted) return true;
      painted = level;
      lit.set(
        lines.map((l) => ({
          range: new monaco.Range(l.start, 1, Math.min(Math.max(l.start, l.end), lineCount), 1),
          options: { isWholeLine: true, className: `agent-edit-line agent-glow-${level}${lite ? " is-lite" : ""}`, linesDecorationsClassName: `agent-edit-gutter agent-glow-${level}` },
        })),
      );
      return true;
    };
    const tick = (): void => {
      if (paint()) timer = window.setTimeout(tick, reduced ? Math.max(16, AGENT_GLOW_FADE_MS - (Date.now() - origin)) : lite ? 2 * LITE_TICK_MS : 100);
    };
    tick();
    return () => {
      window.clearTimeout(timer);
      lit.clear();
    };
  }, [reloadMark, arrival, modelVersion, animationMode]);

  // Follow a teammate's agent: open the file it is on (presence, else its claim) and, above,
  // keep its pointer in view. Stops when the agent is gone from the team registry.
  const teamModel = useTeamModel();
  const followedAgent = followingAgent ? (teamStatus?.agents.find((a) => a.agent_id === followingAgent) ?? null) : null;
  const followedAgentPath = followingAgent && teamModel ? agentFollowPath(teamModel.marks, followingAgent) : null;
  const followedAgentLabel = useRef<string>("");
  if (followedAgent) followedAgentLabel.current = `${followedAgent.name} · ${followedAgent.owner.display_name || "a teammate"}`;
  useEffect(() => {
    if (!followingAgent || !teamStatus) return;
    if (!followedAgent) {
      useFollowStore.getState().stop();
      toast.info(`${followedAgentLabel.current || "The agent"} is no longer on the team, so you stopped following`);
      return;
    }
    const active = activeRelativePath ? activeRelativePath.split(String.fromCharCode(92)).join("/") : null;
    if (followedAgentPath && followedAgentPath !== active) void useEditorStore.getState().openFile(followedAgentPath, { source: "follow" });
  }, [followingAgent, followedAgent, followedAgentPath, activeRelativePath, teamStatus]);

  // Watch one of this device's own agents: each file it writes opens and its pointer walks
  // through the change (editor/localAgentEdits.ts). Stops if its session is closed.
  const watchedName = useAgentStore((s) => (watchingLocal ? (s.agents.find((a) => a.agentId === watchingLocal)?.name ?? null) : null));
  const watchedFile = useAgentStore((s) => (watchingLocal ? (s.selectedAgentId === watchingLocal ? s.activeFilePath : s.views[watchingLocal]?.activeFilePath) ?? null : null));
  useEffect(() => {
    if (watchingLocal && watchedName === null) useFollowStore.getState().stop();
  }, [watchingLocal, watchedName]);

  // Follow a teammate: open their file and keep their cursor in view, smoothly.
  const following = useFollowStore((s) => s.following);
  const stopFollowing = useFollowStore((s) => s.stop);
  // Smooth scrolling (Full, while watching or following someone): a far move scrolls the view
  // smoothly before the pointer glides there, instead of the text jumping.
  useEffect(() => {
    editorRef.current?.updateOptions({ smoothScrolling: animationMode === "full" && Boolean(following || followingAgent || watchingLocal) });
  }, [animationMode, following, followingAgent, watchingLocal]);
  const followed = following ? teammates.find((m) => m.user_id === following) : undefined;
  const followedName = useRef<string>("");
  if (followed) followedName.current = followed.display_name;
  useEffect(() => {
    if (!following) return;
    const step = followStep(followed, activeRelativePath ?? null);
    if (step.kind === "left") {
      stopFollowing();
      toast.info(`${followedName.current || "Your teammate"} left, so you stopped following`);
    } else if (step.kind === "open") {
      void useEditorStore.getState().openFile(step.path, { source: "follow" });
    } else if (step.kind === "reveal") {
      editorRef.current?.revealPositionInCenterIfOutsideViewport({ lineNumber: step.line, column: step.column }, monaco.editor.ScrollType.Smooth);
    }
  }, [following, followed?.active_file, followed?.cursor?.line, followed?.cursor?.column, activeRelativePath, modelVersion]); // eslint-disable-line react-hooks/exhaustive-deps
  // Taking the wheel (a click or a key in the editor, or Esc anywhere) stops following.
  useEffect(() => {
    const editor = editorRef.current;
    if (!editor || (!following && !followingAgent && !watchingLocal)) return undefined;
    const subs = [editor.onMouseDown(() => stopFollowing()), editor.onKeyDown(() => stopFollowing())];
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") stopFollowing();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      subs.forEach((s) => s.dispose());
      window.removeEventListener("keydown", onKey);
    };
  }, [following, followingAgent, watchingLocal, stopFollowing]);

  // Conflicts kept aside for this file: rose lines and an inline card under them (chapter 05).
  const conflictZones = useConflictZones(editorRef, activeRelativePath ? activeRelativePath.split(String.fromCharCode(92)).join("/") : null, modelVersion);

  // Following someone shows as a chip at the end of the breadcrumb row, in their colour.
  const followTarget = watchingLocal && watchedName
    ? { hue: teammateHue(me ?? watchingLocal), verb: "Watching", who: watchedName, file: watchedFile, attrs: { "data-watching": watchingLocal } }
    : followedAgent
      ? { hue: teammateHue(followedAgent.owner.user_id), verb: "Following", who: followedAgentLabel.current, file: followedAgentPath, attrs: { "data-agent": followedAgent.agent_id } }
      : followed
        ? { hue: teammateHue(followed.user_id), verb: "Following", who: followed.display_name, file: followed.active_file ?? null, attrs: {} }
        : null;
  const followChip = followTarget ? (
    <span className={cn("follow-chip", `remote-hue-${followTarget.hue}`)} role="status" data-testid="follow-banner" {...followTarget.attrs}>
      <Crosshair className="follow-chip-icon" aria-hidden="true" />
      <span className="follow-chip-text">
        {followTarget.verb} {followTarget.who}
        {/* Their file, when it is not the one open here (the breadcrumbs show that one). */}
        {followTarget.file && followTarget.file !== activeRelativePath?.split(String.fromCharCode(92)).join("/") ? (
          <span className="follow-chip-file"> · {followTarget.file.split("/").pop()}</span>
        ) : null}
      </span>
      <button type="button" className="follow-chip-stop" onClick={stopFollowing} data-testid="follow-stop" aria-label={`Stop ${followTarget.verb.toLowerCase()} (Esc)`} title="Stop (Esc)">
        Esc
      </button>
    </span>
  ) : null;

  // Not following anyone and an agent is at work: the website's quiet hint "● An agent is
  // editing orders.ts · Follow" at the end of the breadcrumb row. Another file an agent is
  // writing comes first (as on the website); else a teammate's agent on the open file (claimed,
  // or on it now). Who it is and its task are in the tooltip and the Follow button's name.
  const recentEdits = useAgentEdits((state) => state.byPath);
  const editingHintTarget = useMemo(() => {
    if (followTarget) return null;
    const active = activeRelativePath ? activeRelativePath.split(String.fromCharCode(92)).join("/") : null;
    const markOf = (path: string, agentId: string) => teamModel?.marks.get(path)?.find((m) => m.agentId === agentId) ?? null;
    const describe = (path: string, agentId: string, phrase: string): string => {
      const mark = markOf(path, agentId);
      if (path === active && mark) return describeMark(mark);
      const task = mark?.taskTitle ? ` · ${mark.taskTitle}` : "";
      return `${phrase} is editing ${path.split("/").pop()}${task}`;
    };
    const recent = Object.values(recentEdits).filter((e) => e.path !== active).sort((x, y) => y.at - x.at);
    // A recent live edit: one of this device's agents, or a teammate's agent the registry vouches for.
    for (const e of recent) {
      if (e.local) {
        const phrase = agentPhrase(e.local.name, "", true);
        return { path: e.path, agentId: e.agentId, local: true, phrase, description: describe(e.path, e.agentId, phrase) };
      }
      const a = teamStatus?.agents.find((x) => x.agent_id === e.agentId && x.owner.user_id === e.userId);
      if (a) {
        const phrase = agentPhrase(a.name, a.owner.display_name ?? "", me !== null && a.owner.user_id === me);
        return { path: e.path, agentId: e.agentId, local: false, phrase, description: describe(e.path, e.agentId, phrase) };
      }
    }
    // Or where presence says a teammate's agent is working now.
    for (const [path, marks] of teamModel?.marks ?? []) {
      const m = path !== active ? marks.find((x) => x.editing && !x.isMine) : undefined;
      if (m) {
        const phrase = agentPhrase(m.agentName, m.ownerName, m.isMine);
        return { path, agentId: m.agentId, local: false, phrase, description: describe(path, m.agentId, phrase) };
      }
    }
    // Or a teammate's agent on the file open here.
    const here = teamModel ? othersMarkOn(teamModel.marks, active) : null;
    if (here && active) {
      const phrase = agentPhrase(here.agentName, here.ownerName, here.isMine);
      return { path: active, agentId: here.agentId, local: false, phrase, description: describeMark(here) };
    }
    return null;
  }, [followTarget, activeRelativePath, recentEdits, teamModel, teamStatus, me]);
  const editingHint = editingHintTarget ? (
    <Tooltip content={<span className="block max-w-[320px] break-words">{editingHintTarget.description}</span>} side="bottom" align="end">
      <span className="agent-editing-hint" data-testid="editor-agent-hint" data-agent={editingHintTarget.agentId} role="status">
        <span className="agent-editing-hint-dot" aria-hidden="true" />
        <span>An agent is editing {editingHintTarget.path.split("/").pop()}</span>
        <span aria-hidden="true">·</span>
        <button
          type="button"
          className="agent-editing-hint-follow"
          aria-label={`Follow ${editingHintTarget.phrase}`}
          onClick={() =>
            editingHintTarget.local ? useFollowStore.getState().toggleWatchLocal(editingHintTarget.agentId) : useFollowStore.getState().followAgent(editingHintTarget.agentId)
          }
        >
          Follow
        </button>
      </span>
    </Tooltip>
  ) : null;

  return (
    <div
      data-editor-animation={animationMode}
      className={cn(
        "editor-pane relative",
        followed && `is-following remote-hue-${teammateHue(followed.user_id)}`,
        followedAgent && `is-following remote-hue-${teammateHue(followedAgent.owner.user_id)}`,
        watchingLocal && watchedName && `is-following remote-hue-${teammateHue(me ?? watchingLocal)}`,
      )}
    >
      {activeRelativePath || followChip || editingHint ? (
        <div className="editor-breadcrumbs" data-testid="editor-breadcrumbs">
          {activeRelativePath ? (
            <ol className="editor-breadcrumbs-path" aria-label="File path" title={activeRelativePath.split(String.fromCharCode(92)).join("/")}>
              {activeRelativePath
                .split(/[\\/]/)
                .filter(Boolean)
                .map((segment, i, all) => (
                  <React.Fragment key={`${i}-${segment}`}>
                    {i > 0 ? (
                      <li className="editor-breadcrumbs-sep" aria-hidden="true">
                        ›
                      </li>
                    ) : null}
                    <li aria-current={i === all.length - 1 ? "location" : undefined}>{segment}</li>
                  </React.Fragment>
                ))}
            </ol>
          ) : (
            <span className="flex-1" />
          )}
          {followChip ?? editingHint}
        </div>
      ) : null}
      {agentEdit && agentAuthor ? (
        <span className="sr-only" role="status" data-testid="editor-agent-edit" data-agent={agentAuthor.agentId}>
          {agentEditText(agentAuthor, agentEditLines)}
        </span>
      ) : null}
      {/* Shared-editing state ("Live · shared") is shown in the status bar, like VS Code Live Share. */}
      {activeTab?.loadState === "loading" && <p role="status">Loading file…</p>}
      {activeTab?.loadState === "error" && (
        <p role="alert" className="error">
          {activeTab.errorMessage}
        </p>
      )}
      {/* Always visible, even with no active tab (renders an empty editor) —
          Monaco measures its container at creation time, and starting it
          inside a display:none element can leave the internal view stuck
          at a zero-size layout even after the element becomes visible
          later. Toggling visibility here re-triggers that same bug. */}
      <div ref={containerRef} className="monaco-container" />
      {conflictZones}
    </div>
  );
}
