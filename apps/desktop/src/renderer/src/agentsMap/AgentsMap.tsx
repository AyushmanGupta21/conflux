import * as React from "react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Bot, CircleDot, FolderGit2, ListTodo, LogIn, Link2, Plus, Scan, X, ZoomIn, ZoomOut, type LucideIcon } from "lucide-react";
import { cn } from "../lib/cn";
import { Button } from "../components/ui/button";
import { Tooltip } from "../components/ui/tooltip";
import { Skeleton } from "../components/ui/skeleton";
import { useAgentStore } from "../agent/agentStore";
import { useAccountStore } from "../account/accountStore";
import { useWorkbenchStore } from "../workbench/workbenchStore";
import { NewSessionDialog } from "../sessions/NewSessionDialog";
import { useAgentsMap, type MapConnection } from "./useAgentsMap";
import { MAP_STATUS_LABEL, isEmptyMap, nodeDescription, sessionKey, type MapEdge, type MapNode, type MapNodeKind, type MapStatus } from "./mapModel";
import { COL_GAP, edgePath, layoutMap, neighbour, type Direction, type LayoutNode, type MapLayout, type NodeBox } from "./layout";
import { fitView, panBy, revealRect, wheelZoomFactor, zoomAt, zoomStep, type Size, type View } from "./viewport";

const STATUS_DOT: Record<MapStatus, string> = {
  running: "bg-live",
  approval: "bg-warn",
  waiting: "bg-info",
  idle: "bg-neutral",
  failed: "bg-danger",
  done: "bg-success",
  offline: "bg-fg-disabled",
};

const STATUS_TEXT: Record<MapStatus, string> = {
  running: "text-fg",
  approval: "text-warn",
  waiting: "text-fg",
  idle: "text-fg-muted",
  failed: "text-danger",
  done: "text-fg-muted",
  offline: "text-fg-subtle",
};

const KIND_ICON: Record<MapNodeKind, LucideIcon> = { project: FolderGit2, work: ListTodo, subtask: CircleDot, agent: Bot };

/** Colour changes only (no movement), and none at all for reduced motion. */
const COLOR_TRANSITION = "transition-colors duration-[var(--duration-quick)] ease-[var(--ease-standard)] motion-reduce:transition-none";

const KEY_HINT = "Drag to pan · scroll to zoom · arrows move · Enter opens · 0 fits";

/** Opens a node: a local session in the Agents panel (its conversation); shared items in the Team view. */
function openNode(node: MapNode): void {
  if (node.open.kind === "session") {
    useAgentStore.getState().selectAgent(node.open.agentId);
    useWorkbenchStore.getState().activate("agents");
    return;
  }
  useWorkbenchStore.getState().showSidebarView("team");
  const testId = node.open.testId;
  if (!testId) return;
  // Reveal it in the Team view once that has rendered (best effort: it may still be loading).
  requestAnimationFrame(() =>
    requestAnimationFrame(() => {
      document.querySelector<HTMLElement>(`[data-testid="${CSS.escape(testId)}"]`)?.scrollIntoView({ block: "nearest" });
    }),
  );
}

function domId(key: string): string {
  return `agents-map-node-${key.replace(/[^A-Za-z0-9_-]/g, "_")}`;
}

export interface AgentsMapProps {
  workspaceId: string;
}

/**
 * The agents map (design plan phase E), shown over the editor group like the Sessions home: the
 * project, its shared work, the subtasks and the agents on them, live, with the dependencies
 * between tasks. Plain DOM and SVG under one CSS transform; the layout is computed in
 * `layout.ts` and never moves a node when only its status changes.
 */
export function AgentsMap({ workspaceId }: AgentsMapProps): JSX.Element {
  const agentWorkspaceId = useAgentStore((s) => s.workspaceId);
  const { graph, loading, error, agentError, teamLoading, teamError, connection, projectName } = useAgentsMap();
  const setAgentsMapOpen = useWorkbenchStore((s) => s.setAgentsMapOpen);
  const [newOpen, setNewOpen] = useState(false);
  const [createdKey, setCreatedKey] = useState<string | null>(null);

  const isLoading = loading || agentWorkspaceId !== workspaceId;
  const canCreate = agentWorkspaceId === workspaceId && !!workspaceId;

  return (
    <section
      aria-labelledby="agents-map-title"
      data-testid="agents-map"
      className="absolute inset-0 z-[5] flex min-h-0 flex-col overflow-hidden bg-surface-editor animate-fade-in"
      onKeyDown={(e) => {
        if (e.key === "Escape" && !e.defaultPrevented && e.target instanceof HTMLElement && !e.target.closest("[role=dialog],[role=alertdialog],[role=menu],[role=listbox]")) {
          setAgentsMapOpen(false);
        }
      }}
    >
      <header className="flex shrink-0 flex-wrap items-center gap-2 px-6 pb-3 pt-5">
        <div className="mr-auto flex min-w-0 items-baseline gap-3">
          <h1 id="agents-map-title" className="shrink-0 text-[20px] font-semibold tracking-tight text-fg-strong">
            Agents map
          </h1>
          <span className="min-w-0 truncate text-[13px] text-fg-muted" title={projectName}>
            {projectName}
          </span>
          <ConnectionChip connection={connection} />
        </div>
        <Tooltip content={canCreate ? "Start a new agent session" : "Open a folder first"}>
          <span>
            <Button variant="primary" size="md" disabled={!canCreate} onClick={() => setNewOpen(true)} data-testid="agents-map-new-btn">
              <Plus aria-hidden="true" /> New session
            </Button>
          </span>
        </Tooltip>
        <Tooltip content="Close agents map" shortcut="Escape">
          <Button variant="ghost" size="icon" aria-label="Close agents map" onClick={() => setAgentsMapOpen(false)} data-testid="agents-map-close">
            <X />
          </Button>
        </Tooltip>
      </header>

      <Notices connection={connection} teamLoading={teamLoading} teamError={teamError} agentError={agentError} />

      <div className="relative min-h-0 flex-1 border-t border-border-subtle">
        {isLoading ? (
          <div className="flex h-full items-center gap-[88px] px-12" role="status" aria-label="Loading the agents map" data-testid="agents-map-loading">
            <Skeleton className="h-[84px] w-[248px] rounded-[8px]" />
            <div className="flex flex-col gap-3">
              <Skeleton className="h-[84px] w-[248px] rounded-[8px]" />
              <Skeleton className="h-[84px] w-[248px] rounded-[8px]" />
            </div>
          </div>
        ) : error ? (
          <div role="alert" className="flex max-w-md flex-col gap-3 px-6 pt-10" data-testid="agents-map-error">
            <p className="text-[14px] text-danger">The agents map could not be loaded.</p>
            <p className="text-[13px] text-fg-muted">{error}</p>
            <div>
              <Button variant="outline" onClick={() => void useAgentStore.getState().loadAgents()}>
                Try again
              </Button>
            </div>
          </div>
        ) : isEmptyMap(graph) ? (
          <div className="flex flex-col items-center gap-3 px-6 pt-16 text-center" data-testid="agents-map-empty">
            <p className="text-[15px] text-fg-strong">No agents yet</p>
            <p className="max-w-sm text-[13px] text-fg-muted">
              Start a session and it appears here, with the shared work it is on and your teammates&apos; agents beside it.
            </p>
            <Button variant="primary" disabled={!canCreate} onClick={() => setNewOpen(true)} data-testid="agents-map-empty-new">
              <Plus aria-hidden="true" /> New session
            </Button>
          </div>
        ) : (
          <MapCanvas nodes={graph.nodes} edges={graph.edges} revealRequest={createdKey} onRevealed={() => setCreatedKey(null)} />
        )}
      </div>

      <NewSessionDialog open={newOpen} onOpenChange={setNewOpen} onCreated={(agentId) => setCreatedKey(sessionKey(agentId))} />
    </section>
  );
}

function ConnectionChip({ connection }: { connection: MapConnection }): JSX.Element {
  const text: Record<MapConnection, string> = {
    signed_out: "Local only",
    not_linked: "Local only",
    live: "Live",
    connecting: "Reconnecting…",
    offline: "Offline",
  };
  const dot = connection === "live" ? "bg-success" : connection === "connecting" || connection === "offline" ? "bg-warn" : "bg-neutral";
  return (
    <span
      className="inline-flex h-5 shrink-0 items-center gap-1.5 rounded-pill border border-border px-2 text-[11px] font-medium text-fg-muted"
      data-testid="agents-map-connection"
      data-status={connection}
      role="status"
    >
      <span aria-hidden="true" className={cn("size-1.5 rounded-pill", dot, connection === "connecting" && "animate-pulse-soft")} />
      {text[connection]}
    </span>
  );
}

function Notices({ connection, teamLoading, teamError, agentError }: { connection: MapConnection; teamLoading: boolean; teamError: string | null; agentError: string | null }): JSX.Element | null {
  const lines: React.ReactNode[] = [];
  if (connection === "signed_out") {
    lines.push(
      <p key="local" className="flex items-center gap-2 text-fg-muted" data-testid="agents-map-local-only">
        Local only: sign in to see your teammates&apos; agents and shared work.
        <Button variant="link" size="xs" className="text-[12px]" onClick={() => useAccountStore.getState().setDialogOpen(true)}>
          <LogIn aria-hidden="true" /> Sign in
        </Button>
      </p>,
    );
  } else if (connection === "not_linked") {
    lines.push(
      <p key="local" className="flex items-center gap-2 text-fg-muted" data-testid="agents-map-local-only">
        Local only: this folder is not linked to a shared project.
        <Button variant="link" size="xs" className="text-[12px]" onClick={() => useWorkbenchStore.getState().showSidebarView("team")}>
          <Link2 aria-hidden="true" /> Link it in the Team view
        </Button>
      </p>,
    );
  } else if (connection === "offline" || connection === "connecting") {
    lines.push(
      <p key="offline" className="text-warn" data-testid="agents-map-offline">
        {connection === "offline" ? "Offline: showing the last known state of your team." : "Reconnecting: showing the last known state of your team."}
      </p>,
    );
  }
  if (teamLoading) lines.push(<p key="loading" className="text-fg-muted">Loading your team…</p>);
  if (teamError) lines.push(<p key="team-error" className="text-warn">Team activity could not be refreshed: {teamError}</p>);
  if (agentError) lines.push(<p key="agent-error" className="text-danger">{agentError}</p>);
  if (lines.length === 0) return null;
  return (
    <div className="flex shrink-0 flex-col gap-0.5 px-6 pb-2 text-[12px]" role="status" aria-live="polite">
      {lines}
    </div>
  );
}

// ------------------------------------------------------------------------------------ canvas

interface CanvasProps {
  nodes: MapNode[];
  edges: MapEdge[];
  /** A node to bring into view once it is on the map (a session just created). */
  revealRequest: string | null;
  onRevealed: () => void;
}

function MapCanvas({ nodes, edges, revealRequest, onRevealed }: CanvasProps): JSX.Element {
  // The layout follows the tree only: a status or text change keeps the very same positions.
  const structure = nodes.map((n) => `${n.key}<${n.parent ?? ""}:${n.kind}`).join("|");
  const tree = useRef<{ structure: string; nodes: LayoutNode[] } | null>(null);
  if (tree.current?.structure !== structure) tree.current = { structure, nodes: nodes.map((n) => ({ key: n.key, parent: n.parent, kind: n.kind })) };
  const layoutNodes = tree.current.nodes;
  const layout = useMemo(() => layoutMap(layoutNodes), [layoutNodes]);

  const viewportRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<Size>({ width: 0, height: 0 });
  const [view, setView] = useState<View>({ x: 48, y: 48, k: 1 });
  /** Smooth only for discrete moves (buttons, keys); never while dragging or wheeling. */
  const [animate, setAnimate] = useState(false);
  const [focusKey, setFocusKey] = useState<string | null>(null);
  const [panning, setPanning] = useState(false);
  const fitted = useRef(false);
  const viewRef = useRef(view);
  viewRef.current = view;
  const sizeRef = useRef(size);
  sizeRef.current = size;

  useLayoutEffect(() => {
    const el = viewportRef.current;
    if (!el) return undefined;
    const measure = (): void => setSize((prev) => (prev.width === el.clientWidth && prev.height === el.clientHeight ? prev : { width: el.clientWidth, height: el.clientHeight }));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const fit = useCallback(
    (smooth: boolean) => {
      setAnimate(smooth);
      setView(fitView({ width: layout.width + COL_GAP / 2, height: layout.height }, sizeRef.current));
    },
    [layout],
  );

  // Fit once, when the map first has a size; later updates keep the person's pan and zoom.
  useEffect(() => {
    if (fitted.current || size.width === 0 || size.height === 0 || layout.width === 0) return;
    fitted.current = true;
    fit(false);
  }, [size, layout, fit]);

  const focusNode = useCallback(
    (key: string) => {
      const el = document.getElementById(domId(key));
      if (!el) return false;
      el.focus({ preventScroll: true });
      return true;
    },
    [],
  );

  useEffect(() => {
    const box = revealRequest ? layout.boxes.get(revealRequest) : undefined;
    if (!box) return;
    setAnimate(true);
    setView((v) => revealRect(v, box, sizeRef.current));
    onRevealed();
  }, [revealRequest, layout, onRevealed]);

  // Wheel and pinch zoom at the pointer (non-passive, so the page itself never scrolls).
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return undefined;
    const onWheel = (event: WheelEvent): void => {
      event.preventDefault();
      const rect = el.getBoundingClientRect();
      const factor = wheelZoomFactor(event.deltaY, event.deltaMode, event.ctrlKey);
      setAnimate(false);
      setView((v) => zoomAt(v, v.k * factor, event.clientX - rect.left, event.clientY - rect.top));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  // Drag to pan (from the background or a card; a drag never opens the card).
  const drag = useRef<{ pointerId: number; sx: number; sy: number; view: View; moved: boolean } | null>(null);
  const suppressClick = useRef(false);
  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0 || (event.target as HTMLElement).closest("[data-map-controls]")) return;
    drag.current = { pointerId: event.pointerId, sx: event.clientX, sy: event.clientY, view: viewRef.current, moved: false };
  };
  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>): void => {
    const d = drag.current;
    if (!d || d.pointerId !== event.pointerId) return;
    const dx = event.clientX - d.sx;
    const dy = event.clientY - d.sy;
    if (!d.moved) {
      if (Math.hypot(dx, dy) < 4) return;
      d.moved = true;
      event.currentTarget.setPointerCapture(event.pointerId);
      setPanning(true);
    }
    setAnimate(false);
    setView(panBy(d.view, dx, dy));
  };
  const endDrag = (event: React.PointerEvent<HTMLDivElement>): void => {
    const d = drag.current;
    if (!d || d.pointerId !== event.pointerId) return;
    drag.current = null;
    setPanning(false);
    if (d.moved) {
      suppressClick.current = true;
      setTimeout(() => {
        suppressClick.current = false;
      }, 0);
    }
  };

  const zoomBy = (direction: 1 | -1): void => {
    setAnimate(true);
    setView((v) => zoomStep(v, direction, sizeRef.current));
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const target = event.target as HTMLElement;
    const key = target.dataset.nodeKey;
    const arrows: Record<string, Direction> = { ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right" };
    if (key && arrows[event.key]) {
      event.preventDefault();
      const next = neighbour(layout, layoutNodes, key, arrows[event.key]!);
      if (next) focusNode(next);
      return;
    }
    switch (event.key) {
      case "+":
      case "=":
        event.preventDefault();
        zoomBy(1);
        break;
      case "-":
      case "_":
        event.preventDefault();
        zoomBy(-1);
        break;
      case "0":
        event.preventDefault();
        fit(true);
        break;
      default:
        break;
    }
  };

  const onNodeFocus = (node: MapNode): void => {
    setFocusKey(node.key);
    const box = layout.boxes.get(node.key);
    if (!box) return;
    setAnimate(true);
    setView((v) => revealRect(v, box, sizeRef.current));
  };

  const onNodeClick = (node: MapNode): void => {
    if (suppressClick.current) return;
    openNode(node);
  };

  const grid = 24 * view.k;
  return (
    <div
      ref={viewportRef}
      role="group"
      aria-label="Agents map"
      aria-describedby="agents-map-hint"
      data-testid="agents-map-canvas"
      data-zoom={view.k.toFixed(2)}
      className="relative h-full touch-none select-none overflow-hidden outline-none"
      style={{
        backgroundImage: "radial-gradient(circle, var(--border-default) 1px, transparent 1.2px)",
        backgroundSize: `${grid}px ${grid}px`,
        backgroundPosition: `${view.x}px ${view.y}px`,
        cursor: panning ? "grabbing" : "grab",
      }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onKeyDown={onKeyDown}
    >
      <div
        className={cn(
          "absolute left-0 top-0 origin-top-left will-change-transform",
          animate && "transition-transform duration-[var(--duration-quick)] ease-[var(--ease-standard)] motion-reduce:transition-none",
        )}
        style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.k})`, width: layout.width, height: layout.height }}
        data-testid="agents-map-world"
      >
        <Edges edges={edges} layout={layout} focusKey={focusKey} />
        <div role="list" aria-label="Project, shared work and agents">
          {nodes.map((node) => {
            const box = layout.boxes.get(node.key);
            return box ? <MapNodeCard key={node.key} node={node} box={box} onFocus={onNodeFocus} onClick={onNodeClick} /> : null;
          })}
        </div>
      </div>

      <p id="agents-map-hint" className="meta-mono pointer-events-none absolute bottom-3 left-4 flex items-center gap-3 rounded-[6px] bg-surface-editor/80 px-2 py-1">
        <span>{KEY_HINT}</span>
        <span className="flex items-center gap-1.5" title="Dashed line: the task waits on an unfinished one">
          <svg width="22" height="6" aria-hidden="true">
            <line x1="0" y1="3" x2="22" y2="3" style={{ stroke: "var(--status-warn-fg)" }} strokeWidth="1.5" strokeDasharray="4 3" />
          </svg>
          waits on
        </span>
      </p>

      <div
        data-map-controls=""
        className="absolute bottom-3 right-4 flex items-center gap-0.5 rounded-[8px] border border-border-subtle bg-surface-raised p-1 shadow-popover"
        role="toolbar"
        aria-label="Zoom"
      >
        <Tooltip content="Zoom out" shortcut="-">
          <Button variant="ghost" size="icon-sm" aria-label="Zoom out" onClick={() => zoomBy(-1)} data-testid="agents-map-zoom-out">
            <ZoomOut />
          </Button>
        </Tooltip>
        <span className="meta-mono w-11 text-center" data-testid="agents-map-zoom-level" aria-live="polite">
          {Math.round(view.k * 100)}%
        </span>
        <Tooltip content="Zoom in" shortcut="+">
          <Button variant="ghost" size="icon-sm" aria-label="Zoom in" onClick={() => zoomBy(1)} data-testid="agents-map-zoom-in">
            <ZoomIn />
          </Button>
        </Tooltip>
        <Tooltip content="Fit to view" shortcut="0">
          <Button variant="ghost" size="icon-sm" aria-label="Fit to view" onClick={() => fit(true)} data-testid="agents-map-fit">
            <Scan />
          </Button>
        </Tooltip>
      </div>
    </div>
  );
}

function Edges({ edges, layout, focusKey }: { edges: MapEdge[]; layout: MapLayout; focusKey: string | null }): JSX.Element {
  return (
    <svg
      aria-hidden="true"
      className="pointer-events-none absolute left-0 top-0 overflow-visible"
      width={Math.max(1, layout.width + COL_GAP)}
      height={Math.max(1, layout.height)}
      data-testid="agents-map-edges"
    >
      <defs>
        <marker id="agents-map-arrow-blocked" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
          <path d="M 0 0 L 8 4 L 0 8 z" style={{ fill: "var(--status-warn-fg)" }} />
        </marker>
        <marker id="agents-map-arrow-dep" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
          <path d="M 0 0 L 8 4 L 0 8 z" style={{ fill: "var(--fg-subtle)" }} />
        </marker>
      </defs>
      {edges.map((edge) => {
        const from = layout.boxes.get(edge.from);
        const to = layout.boxes.get(edge.to);
        if (!from || !to) return null;
        const near = focusKey !== null && (edge.from === focusKey || edge.to === focusKey);
        return <EdgePath key={edge.key} edge={edge} from={from} to={to} near={near} />;
      })}
    </svg>
  );
}

function EdgePath({ edge, from, to, near }: { edge: MapEdge; from: NodeBox; to: NodeBox; near: boolean }): JSX.Element {
  const d = edgePath(from, to);
  if (edge.kind === "tree") {
    return <path d={d} fill="none" strokeWidth={1} style={{ stroke: near ? "var(--fg-subtle)" : "var(--border-strong)" }} data-edge={edge.key} data-kind="tree" />;
  }
  const blocked = edge.kind === "blocked";
  return (
    <path
      d={d}
      fill="none"
      strokeWidth={near ? 1.75 : 1.25}
      strokeDasharray={blocked ? "5 4" : undefined}
      markerEnd={`url(#${blocked ? "agents-map-arrow-blocked" : "agents-map-arrow-dep"})`}
      style={{ stroke: blocked ? "var(--status-warn-fg)" : "var(--fg-subtle)" }}
      data-edge={edge.key}
      data-kind={edge.kind}
      data-testid="agents-map-dependency"
    />
  );
}

interface NodeCardProps {
  node: MapNode;
  box: NodeBox;
  onFocus: (node: MapNode) => void;
  onClick: (node: MapNode) => void;
}

const MapNodeCard = React.memo(function MapNodeCard({ node, box, onFocus, onClick }: NodeCardProps): JSX.Element {
  const Icon = KIND_ICON[node.kind];
  const hue = node.owner?.hue ?? null;
  const descId = `${domId(node.key)}-desc`;
  return (
    <div role="listitem" className="absolute" style={{ left: box.x, top: box.y, width: box.w, height: box.h }}>
      <button
        type="button"
        id={domId(node.key)}
        data-testid="agents-map-node"
        data-node-key={node.key}
        data-kind={node.kind}
        data-status={node.status}
        data-title={node.title}
        aria-label={`Open ${node.title}`}
        aria-describedby={descId}
        onFocus={() => onFocus(node)}
        onClick={() => onClick(node)}
        className={cn(
          "group relative flex h-full w-full flex-col overflow-hidden rounded-[8px] border bg-surface-raised px-3.5 pb-2 pt-2.5 text-left outline-none",
          node.kind === "project" ? "border-border" : "border-border-subtle",
          "hover:border-border-strong focus-visible:border-border-strong focus-visible:shadow-[var(--focus-ring)]",
          COLOR_TRANSITION,
        )}
      >
        {hue !== null ? <span aria-hidden="true" className={cn("absolute inset-y-2.5 left-0 w-[2px] rounded-r-sm bg-[var(--remote-color)]", `remote-hue-${hue}`)} /> : null}
        <span className="flex w-full min-w-0 items-center gap-1.5">
          <Icon aria-hidden="true" className="size-3.5 shrink-0 text-fg-subtle" strokeWidth={1.75} />
          <span className="min-w-0 flex-1 truncate text-[13px] font-semibold leading-[18px] text-fg-strong" title={node.title}>
            {node.title}
          </span>
          {node.kind !== "project" ? (
            <span className={cn("flex shrink-0 items-center gap-1 text-[11px] font-medium", STATUS_TEXT[node.status], COLOR_TRANSITION)} data-testid="agents-map-node-status">
              <span aria-hidden="true" className={cn("size-1.5 rounded-pill", STATUS_DOT[node.status], COLOR_TRANSITION)} />
              {MAP_STATUS_LABEL[node.status]}
            </span>
          ) : null}
        </span>
        <span className="mt-1 flex w-full min-w-0 items-center gap-2 text-[12px] leading-4 text-fg-muted">
          {/* The person's colour is the bar; the text stays in the muted ink (contrast in both themes). */}
          <span className="min-w-0 truncate">{node.label}</span>
          {node.model ? (
            <span className="meta-mono ml-auto min-w-0 shrink-0 truncate" data-testid="agents-map-node-model" title={`Model: ${node.model}`}>
              {node.model}
            </span>
          ) : null}
        </span>
        <span className="meta-mono mt-1 block w-full truncate" data-testid="agents-map-node-activity" title={node.activity ?? undefined}>
          {node.activity ?? (node.kind === "agent" ? "No task yet" : "")}
        </span>
      </button>
      <span id={descId} className="sr-only-a11y">
        {nodeDescription(node)}
      </span>
    </div>
  );
});
