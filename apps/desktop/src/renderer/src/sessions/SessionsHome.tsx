import * as React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowDownUp, Check, ChevronDown, FileText, ListFilter, MoreHorizontal, Pencil, Plus, Search, SquareArrowOutUpRight, X, XCircle } from "lucide-react";
import { cn } from "../lib/cn";
import { Button } from "../components/ui/button";
import { Input, Label } from "../components/ui/input";
import { Tooltip } from "../components/ui/tooltip";
import { Skeleton } from "../components/ui/skeleton";
import { PersonAvatar } from "../components/ui/avatar";
import { StatusChip, type ChipTone } from "../components/ui/status-chip";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../components/ui/dropdown-menu";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "../components/ui/dialog";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogTitle,
} from "../components/ui/alert-dialog";
import { toast } from "../components/ui/toaster";
import { useAgentStore } from "../agent/agentStore";
import { useWorkbenchStore } from "../workbench/workbenchStore";
import { NewSessionDialog } from "./NewSessionDialog";
import { useSessionCards } from "./useSessionCards";
import {
  FILTER_LABEL,
  SESSION_STATUS_LABEL,
  SORT_LABEL,
  filesSummary,
  selectCards,
  type CardPerson,
  type SessionCard,
  type SessionFilter,
  type SessionSort,
  type SessionStatus,
} from "./sessionsModel";

const STATUS_TONE: Record<SessionStatus, ChipTone> = {
  approval: "waiting",
  working: "working",
  waiting: "waiting",
  failed: "failed",
  idle: "idle",
  offline: "offline",
};

/** Colour changes only (no movement), and none at all for reduced motion. */
const COLOR_TRANSITION = "transition-colors duration-[var(--duration-quick)] ease-[var(--ease-standard)] motion-reduce:transition-none";

/** Fixed card height: live status, task and file changes never move the grid. */
const CARD_HEIGHT = "h-[156px]";

/** Opens a card: your session in the Agents panel; a teammate's agent or shared work in the Team view. */
function openCard(card: SessionCard): void {
  const agentId = card.kind === "session" ? card.id : card.localAgentId;
  if (agentId) {
    useAgentStore.getState().selectAgent(agentId);
    useWorkbenchStore.getState().activate("agents");
    return;
  }
  useWorkbenchStore.getState().showSidebarView("team");
  const testId = card.kind === "work" ? `team-work-${card.id}` : `team-agent-${card.id}`;
  // Reveal it in the Team view once that has rendered (best effort: it may still be loading).
  requestAnimationFrame(() =>
    requestAnimationFrame(() => {
      const el = document.querySelector<HTMLElement>(`[data-testid="${CSS.escape(testId)}"]`);
      el?.scrollIntoView({ block: "nearest" });
    }),
  );
}

function CardAvatar({ person, className }: { person: CardPerson; className?: string }): JSX.Element {
  return (
    <span title={person.name} className={cn("flex [--avatar-ring-bg:var(--surface-raised)]", className)}>
      <PersonAvatar name={person.name} hue={person.hue} size={22} ring />
      <span className="sr-only-a11y">{person.name}</span>
    </span>
  );
}

export function StatusPill({ status }: { status: SessionStatus }): JSX.Element {
  return <StatusChip tone={STATUS_TONE[status]} label={SESSION_STATUS_LABEL[status]} data-testid="sessions-card-status" data-status={status} />;
}

interface CardProps {
  card: SessionCard;
  focusable: boolean;
  onFocusCard: () => void;
  onRename: (card: SessionCard) => void;
  onClose: (card: SessionCard) => void;
}

const SessionCardView = React.memo(function SessionCardView({ card, focusable, onFocusCard, onRename, onClose }: CardProps): JSX.Element {
  const [menuOpen, setMenuOpen] = useState(false);
  const files = filesSummary(card.files);
  const owner = card.people[0];
  const kindLabel = card.kind === "work" ? "Shared work" : card.kind === "teammate" ? (card.mine ? "Your agent" : `${owner?.name ?? "A teammate"}'s agent`) : "Session";
  const openLabel = `Open ${card.title}`;
  return (
    <div
      role="listitem"
      data-testid="sessions-card"
      data-card-key={card.key}
      data-kind={card.kind}
      data-title={card.title}
      data-status={card.status}
      className={cn(
        "group relative flex min-w-0 flex-col overflow-hidden rounded-[8px] border border-border-subtle bg-surface-raised px-4 pb-3 pt-3.5",
        "hover:border-border focus-within:border-border-strong",
        CARD_HEIGHT,
        COLOR_TRANSITION,
      )}
    >
      {owner?.hue !== null && owner?.hue !== undefined ? (
        <span aria-hidden="true" className={cn("absolute inset-y-3 left-0 w-[2px] rounded-r-sm bg-[var(--remote-color)]", `remote-hue-${owner.hue}`)} />
      ) : null}
      {/* The whole card opens it; the menu sits above this button. */}
      <button
        type="button"
        aria-label={openLabel}
        aria-describedby={`${cssId(card.key)}-desc`}
        tabIndex={focusable ? 0 : -1}
        data-testid="sessions-card-open"
        data-card-open={card.key}
        onFocus={onFocusCard}
        onClick={() => openCard(card)}
        className="absolute inset-0 rounded-[8px] outline-none focus-visible:shadow-[var(--focus-ring)]"
      />
      <div className="pointer-events-none relative flex min-w-0 items-start gap-2">
        <div className="min-w-0 flex-1">
          <p className="truncate text-[14px] font-semibold leading-tight text-fg-strong" title={card.title}>
            {card.title}
          </p>
          <p className="mt-1 truncate text-[12px] text-fg-muted" data-testid="sessions-card-task" title={card.subtitle ?? undefined}>
            {card.subtitle ?? (card.kind === "session" ? "No task yet" : "Not on a task")}
          </p>
        </div>
        {card.kind === "session" ? (
          <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon-sm"
                tabIndex={focusable ? 0 : -1}
                aria-label={`Session actions for ${card.title}`}
                data-testid="sessions-card-menu"
                className={cn(
                  "pointer-events-auto -mr-1 -mt-0.5 opacity-60 group-hover:opacity-100 focus-visible:opacity-100 focus-visible:shadow-[var(--focus-ring)] data-[state=open]:opacity-100",
                )}
              >
                <MoreHorizontal />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-44">
              <DropdownMenuItem onSelect={() => openCard(card)}>
                <SquareArrowOutUpRight /> Open
              </DropdownMenuItem>
              {/* Dialogs open on the next frame: one opened while the menu is still closing loses
                  focus to the menu's trigger (as in ModelPicker). */}
              <DropdownMenuItem onSelect={() => requestAnimationFrame(() => onRename(card))}>
                <Pencil /> Rename
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => requestAnimationFrame(() => onClose(card))} className="text-danger">
                <XCircle /> Close session
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
      </div>

      <div className="pointer-events-none relative mt-3 flex min-w-0 items-center gap-2">
        <StatusPill status={card.status} />
        {card.model ? (
          <span className="min-w-0 truncate font-mono text-[11px] text-fg-subtle" data-testid="sessions-card-model" title={`Model: ${card.model}`}>
            {card.model}
          </span>
        ) : null}
        {card.progress && card.progress.total > 0 ? (
          <span className="ml-auto flex shrink-0 items-center gap-1.5" aria-hidden="true">
            <span className="h-1 w-16 overflow-hidden rounded-pill bg-surface-active">
              <span
                className="block h-full rounded-pill bg-success transition-[width] duration-[var(--duration-standard)] motion-reduce:transition-none"
                style={{ width: `${Math.round((card.progress.done / card.progress.total) * 100)}%` }}
              />
            </span>
          </span>
        ) : null}
      </div>

      <p className="pointer-events-none relative mt-2 flex min-w-0 items-center gap-1.5 text-[12px] text-fg-subtle" data-testid="sessions-card-files">
        {files ? (
          <>
            <FileText className="size-3.5 shrink-0" aria-hidden="true" />
            <span className="truncate" title={card.files.join("\n")}>
              <span className="font-mono text-[11px] tabular-nums">{card.files.length}</span> {card.files.length === 1 ? "file" : "files"} · {files}
            </span>
          </>
        ) : (
          <span className="truncate">{card.kind === "work" ? kindLabel : "No files touched"}</span>
        )}
      </p>

      <div className="pointer-events-none relative mt-auto flex min-w-0 items-center gap-2">
        <span className="flex items-center -space-x-1.5">
          {card.people.slice(0, 4).map((p, i) => (
            <CardAvatar key={p.id ?? `you-${i}`} person={p} />
          ))}
          {card.people.length > 4 ? <span className="pl-2.5 text-[11px] text-fg-subtle">+{card.people.length - 4}</span> : null}
        </span>
        <span id={`${cssId(card.key)}-desc`} className="ml-auto min-w-0 truncate text-[11px] text-fg-subtle">
          {[kindLabel, card.device, SESSION_STATUS_LABEL[card.status], card.subtitle].filter(Boolean).join(" · ")}
        </span>
      </div>
    </div>
  );
});

function cssId(key: string): string {
  return `sessions-card-${key.replace(/[^A-Za-z0-9_-]/g, "_")}`;
}

function SkeletonCard(): JSX.Element {
  return (
    <div className={cn("flex flex-col rounded-[8px] border border-border-subtle bg-surface-raised px-4 pb-3 pt-3.5", CARD_HEIGHT)} aria-hidden="true">
      <Skeleton className="h-4 w-2/3" />
      <Skeleton className="mt-2 h-3 w-1/2" />
      <Skeleton className="mt-4 h-5 w-20 rounded-pill" />
      <Skeleton className="mt-auto size-[22px] rounded-pill" />
    </div>
  );
}

/** Columns the grid lays out right now (for Up/Down). */
function gridColumns(el: HTMLElement | null): number {
  if (!el) return 1;
  const template = getComputedStyle(el).gridTemplateColumns;
  return Math.max(1, template.split(" ").filter(Boolean).length);
}

export interface SessionsHomeProps {
  workspaceId: string;
}

/**
 * The Sessions home (design plan phase B), shown over the editor group: every agent session on
 * this device and, in a linked shared project, every teammate agent and shared work item still
 * open, as calm cards that update live. The editors stay mounted underneath.
 */
export function SessionsHome({ workspaceId }: SessionsHomeProps): JSX.Element {
  const agentWorkspaceId = useAgentStore((s) => s.workspaceId);
  const { cards, loading, error, agentError, teamLoading, teamError } = useSessionCards();
  const setSessionsOpen = useWorkbenchStore((s) => s.setSessionsOpen);
  const [filter, setFilter] = useState<SessionFilter>("all");
  const [sort, setSort] = useState<SessionSort>("activity");
  const [search, setSearch] = useState("");
  const [newOpen, setNewOpen] = useState(false);
  const [renaming, setRenaming] = useState<SessionCard | null>(null);
  const [closing, setClosing] = useState<SessionCard | null>(null);
  const [focusKey, setFocusKey] = useState<string | null>(null);
  const gridRef = useRef<HTMLDivElement>(null);

  const shown = useMemo(() => selectCards(cards, { filter, sort, search }), [cards, filter, sort, search]);
  const isLoading = loading || agentWorkspaceId !== workspaceId;
  const canCreate = agentWorkspaceId === workspaceId && !!workspaceId;
  const focusIndex = Math.max(0, shown.findIndex((c) => c.key === focusKey));

  const onRename = useCallback((card: SessionCard) => setRenaming(card), []);
  const onClose = useCallback((card: SessionCard) => setClosing(card), []);

  const onGridKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (shown.length === 0 || (event.target as HTMLElement).dataset.cardOpen === undefined) return;
    const cols = gridColumns(gridRef.current);
    let next = focusIndex;
    switch (event.key) {
      case "ArrowRight":
        next = focusIndex + 1;
        break;
      case "ArrowLeft":
        next = focusIndex - 1;
        break;
      case "ArrowDown":
        next = focusIndex + cols;
        break;
      case "ArrowUp":
        next = focusIndex - cols;
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = shown.length - 1;
        break;
      case "F2": {
        const card = shown[focusIndex];
        if (card?.kind === "session") {
          event.preventDefault();
          setRenaming(card);
        }
        return;
      }
      default:
        return;
    }
    event.preventDefault();
    next = Math.max(0, Math.min(shown.length - 1, next));
    const card = shown[next]!;
    setFocusKey(card.key);
    gridRef.current?.querySelector<HTMLElement>(`[data-card-open="${CSS.escape(card.key)}"]`)?.focus();
  };

  return (
    <section
      aria-labelledby="sessions-home-title"
      data-testid="sessions-home"
      className="@container absolute inset-0 z-[5] flex min-h-0 flex-col overflow-hidden bg-surface-editor animate-fade-in"
      onKeyDown={(e) => {
        if (e.key === "Escape" && !e.defaultPrevented && e.target instanceof HTMLElement && !e.target.closest("[role=dialog],[role=alertdialog],[role=menu],[role=listbox]")) {
          if (e.target instanceof HTMLInputElement && e.target.value) return;
          setSessionsOpen(false);
        }
      }}
    >
      {/* The title and Close keep one row; the controls wrap between them, never under Close. */}
      <header className="flex shrink-0 items-start gap-2 px-6 pb-3 pt-5 @3xl:px-8">
        <h1 id="sessions-home-title" className="shrink-0 py-1 text-[20px] font-semibold tracking-tight text-fg-strong">
          Sessions
        </h1>
        <div className="flex min-w-0 flex-1 flex-wrap items-center justify-end gap-2">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" size="md" data-testid="sessions-filter" aria-label={`Show: ${FILTER_LABEL[filter]}`}>
                <ListFilter aria-hidden="true" /> <span className="hidden @xl:inline">{FILTER_LABEL[filter]}</span> <ChevronDown aria-hidden="true" className="opacity-70" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-40">
              <DropdownMenuRadioGroup value={filter} onValueChange={(v) => setFilter(v as SessionFilter)} aria-label="Show">
                {(Object.keys(FILTER_LABEL) as SessionFilter[]).map((f) => (
                  <DropdownMenuRadioItem key={f} value={f}>
                    {FILTER_LABEL[f]}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" size="md" data-testid="sessions-sort" aria-label={`Sort by: ${SORT_LABEL[sort]}`}>
                <ArrowDownUp aria-hidden="true" /> <span className="hidden @xl:inline">{SORT_LABEL[sort]}</span> <ChevronDown aria-hidden="true" className="opacity-70" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-44">
              <DropdownMenuRadioGroup value={sort} onValueChange={(v) => setSort(v as SessionSort)} aria-label="Sort by">
                {(Object.keys(SORT_LABEL) as SessionSort[]).map((s) => (
                  <DropdownMenuRadioItem key={s} value={s}>
                    {SORT_LABEL[s]}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
          <div className="w-40 @xl:w-48 @3xl:w-60">
            <Input
              type="search"
              size="md"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape" && search) {
                  e.preventDefault();
                  setSearch("");
                }
              }}
              placeholder="Search sessions"
              aria-label="Search sessions"
              data-testid="sessions-search"
              leading={<Search aria-hidden="true" />}
            />
          </div>
          <Tooltip content={canCreate ? "Start a new agent session" : "Open a folder first"}>
            <span>
              <Button variant="primary" size="md" disabled={!canCreate} onClick={() => setNewOpen(true)} data-testid="sessions-new-btn">
                <Plus aria-hidden="true" /> New session
              </Button>
            </span>
          </Tooltip>
        </div>
        <Tooltip content="Close sessions" shortcut="Escape">
          <Button variant="ghost" size="icon" aria-label="Close sessions" onClick={() => setSessionsOpen(false)} data-testid="sessions-close">
            <X />
          </Button>
        </Tooltip>
      </header>

      {agentError || teamError ? (
        <div className="mx-6 mb-2 flex flex-col gap-0.5 text-[12px] @3xl:mx-8" role="status">
          {agentError ? <p className="text-danger">{agentError}</p> : null}
          {teamError ? <p className="text-warn">Team activity could not be refreshed: {teamError}</p> : null}
        </div>
      ) : null}

      <div className="min-h-0 flex-1 overflow-y-auto px-6 pb-8 @3xl:px-8">
        {isLoading ? (
          <div className="grid grid-cols-1 gap-3 @xl:grid-cols-2 @4xl:grid-cols-3" role="status" aria-label="Loading sessions" data-testid="sessions-loading">
            <SkeletonCard />
            <SkeletonCard />
            <SkeletonCard />
          </div>
        ) : error ? (
          <div role="alert" className="flex max-w-md flex-col gap-3 pt-10" data-testid="sessions-error">
            <p className="text-[14px] text-danger">Agent sessions could not be loaded.</p>
            <p className="text-[13px] text-fg-muted">{error}</p>
            <div>
              <Button variant="outline" onClick={() => void useAgentStore.getState().loadAgents()}>
                Try again
              </Button>
            </div>
          </div>
        ) : cards.length === 0 ? (
          <div className="flex flex-col items-center gap-3 pt-16 text-center" data-testid="sessions-empty">
            <p className="text-[15px] text-fg-strong">No agent sessions yet</p>
            <p className="max-w-sm text-[13px] text-fg-muted">A session is an agent working on this folder with you. Give it a task and watch it here.</p>
            <Button variant="primary" disabled={!canCreate} onClick={() => setNewOpen(true)}>
              <Plus aria-hidden="true" /> New session
            </Button>
          </div>
        ) : shown.length === 0 ? (
          <div className="flex flex-col items-center gap-3 pt-16 text-center" data-testid="sessions-no-match">
            <p className="text-[14px] text-fg">No sessions match{search.trim() ? ` “${search.trim()}”` : ""}.</p>
            <Button
              variant="outline"
              onClick={() => {
                setSearch("");
                setFilter("all");
              }}
            >
              <Check aria-hidden="true" /> Show all sessions
            </Button>
          </div>
        ) : (
          <div
            ref={gridRef}
            role="list"
            aria-label="Sessions"
            data-testid="sessions-grid"
            onKeyDown={onGridKeyDown}
            className="grid grid-cols-1 gap-3 @xl:grid-cols-2 @4xl:grid-cols-3"
          >
            {shown.map((card, index) => (
              <SessionCardView
                key={card.key}
                card={card}
                focusable={index === focusIndex}
                onFocusCard={() => setFocusKey(card.key)}
                onRename={onRename}
                onClose={onClose}
              />
            ))}
            {teamLoading ? <SkeletonCard /> : null}
          </div>
        )}
      </div>

      <NewSessionDialog open={newOpen} onOpenChange={setNewOpen} onCreated={(agentId) => setFocusKey(`session:${agentId}`)} />
      <RenameDialog card={renaming} onDone={() => setRenaming(null)} />
      <CloseDialog card={closing} onDone={() => setClosing(null)} />
    </section>
  );
}

function RenameDialog({ card, onDone }: { card: SessionCard | null; onDone: () => void }): JSX.Element {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (card) {
      setName(card.title);
      setError(null);
    }
  }, [card]);
  const trimmed = name.trim();
  const save = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    if (!card || busy) return;
    if (!trimmed || trimmed === card.title) {
      onDone();
      return;
    }
    setBusy(true);
    const result = await useAgentStore.getState().renameSession(card.id, trimmed);
    setBusy(false);
    if (result.ok) onDone();
    else setError(result.error);
  };
  return (
    <Dialog open={card !== null} onOpenChange={(open) => (!open && !busy ? onDone() : undefined)}>
      <DialogContent size="sm" data-testid="sessions-rename-dialog" aria-describedby={undefined}>
        <form onSubmit={(e) => void save(e)}>
          <DialogHeader>
            <DialogTitle>Rename session</DialogTitle>
          </DialogHeader>
          <DialogBody className="flex flex-col gap-1.5">
            <Label htmlFor="sessions-rename-input">New name</Label>
            <Input
              id="sessions-rename-input"
              data-testid="sessions-rename-input"
              value={name}
              maxLength={80}
              invalid={!!error}
              disabled={busy}
              onChange={(e) => setName(e.target.value)}
              autoFocus
              onFocus={(e) => e.currentTarget.select()}
            />
            {error ? <p className="text-[12px] text-danger" role="alert">{error}</p> : null}
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={onDone}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={busy} disabled={busy || !trimmed} data-testid="sessions-rename-save">
              Rename
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function CloseDialog({ card, onDone }: { card: SessionCard | null; onDone: () => void }): JSX.Element {
  const [busy, setBusy] = useState(false);
  const confirm = async (event: Event | React.MouseEvent): Promise<void> => {
    event.preventDefault();
    if (!card || busy) return;
    setBusy(true);
    const result = await useAgentStore.getState().closeSession(card.id);
    setBusy(false);
    if (!result.ok) toast.error("The session could not be closed", { description: result.error });
    onDone();
  };
  // The core refuses to close a session on a run (stop it first).
  const working = card ? card.status === "working" || card.status === "approval" || card.status === "waiting" : false;
  return (
    <AlertDialog open={card !== null} onOpenChange={(open) => (!open && !busy ? onDone() : undefined)}>
      <AlertDialogContent data-testid="sessions-close-dialog">
        <AlertDialogTitle>Close “{card?.title}”?</AlertDialogTitle>
        <AlertDialogDescription>
          {working
            ? "It is on a task right now. Stop its run in the Agents panel first, then close it."
            : "Its history stays in this project. Closing your last session starts a fresh one."}
        </AlertDialogDescription>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
          <AlertDialogAction destructive disabled={busy || working} onClick={(e) => void confirm(e)} data-testid="sessions-close-confirm">
            Close session
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
