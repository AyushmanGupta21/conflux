import * as React from "react";
import { useEffect, useMemo, useState } from "react";
import { ChevronDown, FileDiff, GitCompare, ListPlus, ListTree, MessageSquarePlus, Plus, RefreshCw, X } from "lucide-react";
import type { CloudPresenceMember } from "@conflux/ipc";
import { cn } from "../lib/cn";
import { Button } from "../components/ui/button";
import { EmptyState } from "../components/ui/empty-state";
import { SkeletonRows } from "../components/ui/skeleton";
import { PanelHeader } from "../components/ui/resizable";
import { Tooltip } from "../components/ui/tooltip";
import { PersonAvatar } from "../components/ui/avatar";
import { AgentArrow } from "../components/ui/agent-arrow";
import { StatusChip } from "../components/ui/status-chip";
import { toast } from "../components/ui/toaster";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../components/ui/dropdown-menu";
import { useAccountStore } from "../account/accountStore";
import { useAgentStore } from "../agent/agentStore";
import { useSharedStore } from "../shared/sharedStore";
import { useFollowStore } from "../shared/followStore";
import { useLinkedProjectId } from "../shared/presence";
import { useTeammateHueVersion } from "../shared/teammateColor";
import { useWorkbenchStore } from "../workbench/workbenchStore";
import { useTeamStore } from "./teamStore";
import { useTeamModel } from "./useTeam";
import { usePlanStore } from "./planStore";
import { buildPlan, buildTeamPanel, nextSignalExpiry, type PlanTaskRow, type PlanView, type TeamAgentLine, type TeamPersonRow } from "./planModel";
import { NotLinked, openAgentRun, PickUpMenu, SignedOut } from "./TeamView";
import { WorkDialogs, type WorkDialogState } from "./WorkDialogs";
import { ChangesDialog, type ChangesDialogTarget } from "./ChangesDialog";
import "./teamPanel.css";

const NO_PRESENCE: CloudPresenceMember[] = [];
const SECTION_HEAD = "flex items-center justify-between text-[10.5px] font-semibold uppercase tracking-[0.12em] text-fg-subtle";
const FOCUS = "outline-none focus-visible:shadow-[var(--focus-ring)]";

/** The current time, re-read when the next short-lived note (G10) expires. */
function useNoteClock(expiry: (now: number) => number | null): number {
  const [now, setNow] = useState(() => Date.now());
  const next = expiry(now);
  useEffect(() => {
    if (next === null) return undefined;
    const id = window.setTimeout(() => setNow(Date.now()), Math.max(50, next - Date.now() + 20));
    return () => window.clearTimeout(id);
  }, [next]);
  return now;
}

/**
 * The Team panel of the auxiliary bar, as the website's IDE demo draws it (docs/plans/
 * website-parity.md, "PLAN / TEAM panel"): the PLAN (the shared work item's tasks as numbered
 * cards with their agent and status) over the TEAM (who is here, on which machine, and what
 * each of their agents is doing). Everything comes from the linked shared project's live state;
 * teammate text is only ever rendered as text.
 */
export function TeamPanel({ tabs }: { tabs?: React.ReactNode }): JSX.Element {
  const auth = useAccountStore((s) => s.state);
  const signedIn = auth?.status === "signed_in";
  const me = useAccountStore((s) => (s.state?.status === "signed_in" ? s.state.user : null));
  const linked = useLinkedProjectId();
  const projectId = useTeamStore((s) => s.projectId);
  const status = useTeamStore((s) => s.status);
  const loading = useTeamStore((s) => s.loading);
  const refreshing = useTeamStore((s) => s.refreshing);
  const error = useTeamStore((s) => s.error);
  const refresh = useTeamStore((s) => s.refresh);
  const local = useTeamStore((s) => s.localWorkItems);
  const presence = useSharedStore((s) => (projectId ? s.presence[projectId] : undefined)) ?? NO_PRESENCE;
  const signals = usePlanStore((s) => s.signals);
  const selectedId = usePlanStore((s) => (projectId ? s.selected[projectId] : undefined)) ?? null;
  const hues = useTeammateHueVersion();
  const now = useNoteClock((t) => nextSignalExpiry(signals, t));
  const model = useTeamModel();
  const setAuxBarOpen = useWorkbenchStore((s) => s.setAuxBarOpen);
  const [dialog, setDialog] = useState<WorkDialogState>(null);
  const [changes, setChanges] = useState<ChangesDialogTarget | null>(null);
  const newWorkRequested = usePlanStore((s) => s.newWorkRequested);

  // "New work item" from the Team menu: opened here once the plan can take it.
  useEffect(() => {
    if (!newWorkRequested || !status) return;
    usePlanStore.getState().requestNewWork(false);
    setDialog({ kind: "new" });
  }, [newWorkRequested, status]);

  const meId = me?.id ?? null;
  const meName = me?.display_name ?? null;
  const plan = useMemo(
    () => (status ? buildPlan({ status, presence, me: meId, signals, selectedId, localWorkItems: local, now }) : null),
    // `hues`: colours follow the members' join order, which can change without new data here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [status, presence, meId, signals, selectedId, local, now, hues],
  );
  const team = useMemo(
    () => (status ? buildTeamPanel({ status, presence, me: meId, meName, signals, localWorkItems: local, now }) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [status, presence, meId, meName, signals, local, now, hues],
  );

  const header = (
    <PanelHeader
      title={tabs ? undefined : "Team"}
      className={tabs ? "pl-2" : undefined}
      actions={
        <>
          {signedIn && linked ? (
            <Tooltip content="Refresh">
              <Button variant="ghost" size="icon-sm" aria-label="Refresh the plan and team" data-testid="aux-team-refresh-btn" onClick={() => void refresh()} disabled={refreshing}>
                <RefreshCw className={cn(refreshing && "animate-spin-slow")} />
              </Button>
            </Tooltip>
          ) : null}
          <Tooltip content="Close panel" shortcut="Ctrl+Shift+B">
            <Button variant="ghost" size="icon-sm" aria-label="Close panel" onClick={() => setAuxBarOpen(false)}>
              <X />
            </Button>
          </Tooltip>
        </>
      }
    >
      {tabs}
    </PanelHeader>
  );

  let body: React.ReactNode;
  if (!signedIn) {
    body = <SignedOut expired={auth?.status === "expired"} testIdPrefix="aux-team" />;
  } else if (!linked) {
    body = <NotLinked testIdPrefix="aux-team" />;
  } else if (!status && (loading || refreshing)) {
    body = (
      <div data-testid="aux-team-loading" role="status" aria-label="Loading the plan and team" className="pt-2">
        <SkeletonRows rows={6} />
      </div>
    );
  } else if (!status || !plan || !team) {
    body = (
      <EmptyState
        tone="danger"
        compact
        data-testid="aux-team-error"
        title="Could not load the plan."
        description={error ?? "The CONFLUX server did not answer."}
        action={
          <Button size="sm" onClick={() => void refresh()} data-testid="aux-team-retry-btn">
            Retry
          </Button>
        }
      />
    );
  } else {
    body = (
      <>
        {error ? (
          <div className="flex shrink-0 items-center gap-2 border-b border-border-subtle px-3 py-1 text-[11.5px] text-warn" role="alert" data-testid="aux-team-stale">
            <span className="min-w-0 flex-1 truncate" title={error}>
              Could not refresh: {error}
            </span>
            <Button variant="link" size="xs" onClick={() => void refresh()} className="text-[11.5px]">
              Retry
            </Button>
          </div>
        ) : null}
        <div className="min-h-0 flex-1 overflow-y-auto">
          <PlanSection plan={plan} projectId={projectId} onDialog={setDialog} onChanges={setChanges} />
          <TeamSection team={team} />
        </div>
        <WorkDialogs state={dialog} groups={model?.groups ?? []} onClose={() => setDialog(null)} />
        <ChangesDialog target={changes} onClose={() => setChanges(null)} />
      </>
    );
  }

  return (
    <section className="aux-team flex h-full min-h-0 flex-col bg-surface-editor" data-testid="aux-team-panel" aria-label="Team">
      {header}
      {body}
    </section>
  );
}

// ------------------------------------------------------------------------------------- PLAN

function PlanSection({
  plan,
  projectId,
  onDialog,
  onChanges,
}: {
  plan: PlanView;
  projectId: string | null;
  onDialog: (state: WorkDialogState) => void;
  onChanges: (target: ChangesDialogTarget) => void;
}): JSX.Element {
  const select = usePlanStore((s) => s.select);
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [pickingUp, setPickingUp] = useState<string | null>(null);
  const selected = plan.groups.find((g) => g.id === plan.selectedId) ?? null;

  const pickUp = async (agentId: string, row: PlanTaskRow): Promise<void> => {
    const agent = useAgentStore.getState().agents.find((a) => a.agentId === agentId);
    setMenuFor(null);
    setPickingUp(row.taskId);
    try {
      const result = await useAgentStore.getState().pickUpSharedTask(agentId, row.taskId, row.title);
      if (result.ok) {
        toast.success(`${agent?.name ?? "Your agent"} picked up “${row.title}”`);
        useWorkbenchStore.getState().activate("agents");
        void useTeamStore.getState().refresh();
      } else {
        toast.error(`Could not pick up “${row.title}”`, { description: result.error });
      }
    } finally {
      setPickingUp(null);
    }
  };

  return (
    <section aria-labelledby="plan-heading" className="border-b border-border-subtle px-3 pb-2.5 pt-2.5" data-testid="plan-section">
      <div className={SECTION_HEAD}>
        <h3 id="plan-heading">Plan</h3>
        <span className="flex items-center gap-1">
          <span className="font-mono normal-case tracking-normal" data-testid="plan-progress" aria-label={`${plan.done} of ${plan.total} tasks done`}>
            {plan.done}/{plan.total} done
          </span>
          <PlanAddMenu work={plan.work} onDialog={onDialog} />
        </span>
      </div>

      {plan.groups.length > 1 && selected ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              data-testid="plan-switcher"
              aria-label={`Work item: ${selected.title}. Choose another`}
              className={cn(
                "mt-2 flex h-6 w-full min-w-0 items-center gap-1.5 rounded-md border border-border-subtle bg-surface-raised/70 px-2 text-left text-[11.5px] text-fg transition-colors hover:bg-surface-hover data-[state=open]:bg-surface-hover",
                FOCUS,
              )}
            >
              <ListTree className="size-3 shrink-0 text-fg-subtle" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate">{selected.title}</span>
              <span className="shrink-0 font-mono text-[10.5px] text-fg-subtle">{plan.groups.length} items</span>
              <ChevronDown className="size-3 shrink-0 text-fg-subtle" aria-hidden="true" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="max-h-[320px] min-w-[240px] overflow-auto" data-testid="plan-switcher-menu">
            <DropdownMenuLabel>Show the plan of</DropdownMenuLabel>
            <DropdownMenuRadioGroup value={plan.selectedId ?? ""} onValueChange={(id) => projectId && select(projectId, id)}>
              {plan.groups.map((g) => (
                <DropdownMenuRadioItem key={g.id} value={g.id} data-testid={`plan-switch-${g.id}`}>
                  <span className="min-w-0 flex-1 truncate">{g.title}</span>
                  <span className="ml-3 shrink-0 font-mono text-[11px] text-fg-subtle">
                    {g.done}/{g.total}
                  </span>
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}

      {plan.groups.length === 0 ? (
        <p className="mt-2 rounded-lg border border-dashed border-border-subtle px-2 py-2 text-[11.5px] leading-snug text-fg-muted" data-testid="plan-empty">
          No plan yet.{" "}
          <button type="button" className={cn("text-fg underline-offset-2 hover:underline", FOCUS)} onClick={() => onDialog({ kind: "new" })} data-testid="plan-empty-new">
            Create a work item
          </button>{" "}
          and split it into tasks your team&apos;s agents can take.
        </p>
      ) : plan.rows.length === 0 ? (
        <p className="mt-2 rounded-lg border border-dashed border-border-subtle px-2 py-2 text-[11.5px] leading-snug text-fg-muted" data-testid="plan-no-tasks">
          No tasks yet.{" "}
          {plan.work ? (
            <button type="button" className={cn("text-fg underline-offset-2 hover:underline", FOCUS)} onClick={() => onDialog({ kind: "subtask", work: plan.work! })} data-testid="plan-no-tasks-add">
              Add one
            </button>
          ) : (
            "Add one"
          )}{" "}
          so an agent can take it.
        </p>
      ) : (
        <ul className="mt-2 space-y-1" aria-label={selected ? `Tasks of ${selected.title}` : "Tasks"} data-testid="plan-list">
          {plan.rows.map((row) => (
            <PlanCard
              key={row.taskId}
              row={row}
              menuOpen={menuFor === row.taskId}
              busy={pickingUp === row.taskId}
              pickDisabled={pickingUp !== null}
              onMenu={(open) => setMenuFor(open ? row.taskId : null)}
              onPick={(agentId) => void pickUp(agentId, row)}
              onChanges={onChanges}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

function PlanAddMenu({ work, onDialog }: { work: PlanView["work"]; onDialog: (state: WorkDialogState) => void }): JSX.Element {
  const button = (
    <button
      type="button"
      aria-label={work ? "Add to the plan" : "New work item"}
      data-testid="plan-add-btn"
      className={cn("flex size-5 items-center justify-center rounded-[4px] text-fg-subtle transition-colors hover:bg-surface-hover hover:text-fg data-[state=open]:bg-surface-hover", FOCUS)}
      onClick={work ? undefined : () => onDialog({ kind: "new" })}
    >
      <Plus className="size-3.5" aria-hidden="true" />
    </button>
  );
  if (!work) return <Tooltip content="New work item">{button}</Tooltip>;
  return (
    <DropdownMenu>
      <Tooltip content="Add to the plan">
        <DropdownMenuTrigger asChild>{button}</DropdownMenuTrigger>
      </Tooltip>
      <DropdownMenuContent align="end" className="min-w-[220px]" data-testid="plan-add-menu">
        <DropdownMenuItem onSelect={() => onDialog({ kind: "subtask", work })} data-testid="plan-add-task">
          <Plus /> <span className="truncate">Add a task to “{work.title}”…</span>
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => onDialog({ kind: "message", work })} data-testid="plan-add-message">
          <MessageSquarePlus /> Message the agents…
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => onDialog({ kind: "new" })} data-testid="plan-add-work">
          <ListPlus /> New work item…
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** A small icon action on a card (shown on hover or keyboard focus). */
function CardAction({ label, testId, onClick, children }: { label: string; testId: string; onClick: () => void; children: React.ReactNode }): JSX.Element {
  return (
    <Tooltip content={label}>
      <button
        type="button"
        aria-label={label}
        data-testid={testId}
        className="flex size-5 shrink-0 items-center justify-center rounded-[3px] text-fg-muted outline-none hover:bg-surface-active hover:text-fg focus-visible:shadow-[inset_0_0_0_1px_var(--border-focus)]"
        onClick={onClick}
      >
        {children}
      </button>
    </Tooltip>
  );
}

function PlanCard({
  row,
  menuOpen,
  busy,
  pickDisabled,
  onMenu,
  onPick,
  onChanges,
}: {
  row: PlanTaskRow;
  menuOpen: boolean;
  busy: boolean;
  pickDisabled: boolean;
  onMenu: (open: boolean) => void;
  onPick: (agentId: string) => void;
  onChanges: (target: ChangesDialogTarget) => void;
}): JSX.Element {
  const c = row.changeset;
  const hasActions = row.canPickUp || c !== null;
  const actionsShown = menuOpen || busy;
  return (
    <li
      className="group/row rounded-lg border border-border-subtle bg-surface-raised/70 px-2 py-1.5"
      data-testid={`plan-task-${row.taskId}`}
      data-n={row.n}
      data-tone={row.tone}
    >
      <div className="flex items-center gap-2">
        <span className="shrink-0 font-mono text-[10.5px] text-fg-subtle" data-testid="plan-task-n">
          #{row.n}
        </span>
        <span className={cn("plan-card-title min-w-0 flex-1 truncate text-[11.5px]", row.done ? "is-done text-fg-muted" : "text-fg")} title={row.title} data-testid="plan-task-title">
          {row.title}
        </span>
        {hasActions ? (
          <span
            className={cn(
              "flex shrink-0 items-center gap-0.5 overflow-hidden transition-[max-width,opacity] duration-150",
              actionsShown ? "max-w-[160px] opacity-100" : "max-w-0 opacity-0 group-hover/row:max-w-[160px] group-hover/row:opacity-100 focus-within:max-w-[160px] focus-within:opacity-100",
            )}
          >
            {row.canPickUp ? (
              <PickUpMenu
                target={{ taskId: row.taskId, title: row.title }}
                testId={`plan-pickup-${row.taskId}`}
                open={menuOpen}
                busy={busy}
                disabled={pickDisabled}
                rowFocused
                onOpenChange={onMenu}
                onPick={onPick}
                onClosed={() => undefined}
              />
            ) : null}
            {c && c.state === "conflict" ? (
              <CardAction label="Compare" testId={`plan-changes-compare-${c.changesetId}`} onClick={() => onChanges({ changeset: c, title: row.title, compare: true })}>
                <GitCompare className="size-3.5" aria-hidden="true" />
              </CardAction>
            ) : null}
            {c ? (
              <CardAction label="View changes" testId={`plan-changes-view-${c.changesetId}`} onClick={() => onChanges({ changeset: c, title: row.title })}>
                <FileDiff className="size-3.5" aria-hidden="true" />
              </CardAction>
            ) : null}
          </span>
        ) : null}
        <StatusChip tone={row.tone} label={row.label} data-testid="plan-task-status" />
      </div>
      {row.agent || row.note ? (
        <div className="mt-1 flex min-w-0 items-center gap-1.5 pl-[22px] text-[10.5px] text-fg-muted">
          {row.agent ? (
            <span className="inline-flex min-w-0 items-center gap-1" data-testid="plan-task-agent">
              <AgentArrow hue={row.agent.hue} size={12} />
              <span className="truncate">
                {row.agent.tag}
                {row.agent.isMine ? " (you)" : ""}
              </span>
            </span>
          ) : null}
          {row.note ? (
            <span key={row.note.text} className="plan-note is-fresh shrink-0" data-testid="plan-task-note">
              {/* The separator only shows after an agent tag (a lone note starts the line). */}
              <span aria-hidden="true" className={row.agent ? undefined : "hidden"}>
                ·{" "}
              </span>
              {row.note.text}
            </span>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

// ------------------------------------------------------------------------------------- TEAM

function TeamSection({ team }: { team: ReturnType<typeof buildTeamPanel> }): JSX.Element {
  return (
    <section aria-labelledby="crew-heading" className="px-3 pt-2.5" data-testid="crew-section">
      <div className={SECTION_HEAD}>
        <h3 id="crew-heading">Team</h3>
        <span className="inline-flex items-center gap-1 font-mono normal-case tracking-normal" data-testid="crew-online">
          <span className="team-online-dot size-1.5 rounded-full" aria-hidden="true" /> {team.onlineCount} online
        </span>
      </div>
      <ul className="mt-2 space-y-2 pb-3" aria-label="People and their agents">
        {team.people.map((p) => (
          <PersonRow key={p.userId} person={p} />
        ))}
      </ul>
    </section>
  );
}

function PersonRow({ person: p }: { person: TeamPersonRow }): JSX.Element {
  return (
    <li data-testid={`crew-person-${p.userId}`} data-me={p.isMe ? "true" : "false"} data-online={p.online ? "true" : "false"}>
      <div className="flex min-w-0 items-center gap-2">
        <PersonAvatar name={p.name} hue={p.hue} size={18} />
        <span className="min-w-0 max-w-[62%] shrink-0 truncate text-[11.5px] font-medium text-fg" title={p.name}>
          {p.name}
          {p.isMe ? <span className="text-fg-subtle"> (you)</span> : null}
        </span>
        <span className="ml-auto min-w-0 truncate pl-1 text-[10px] text-fg-subtle" data-testid="crew-meta" title={p.meta}>
          {p.meta}
        </span>
      </div>
      {p.agents.map((a) => (
        <AgentLine key={a.agentId} agent={a} hue={p.hue} />
      ))}
    </li>
  );
}

function AgentLine({ agent: a, hue }: { agent: TeamAgentLine; hue: number }): JSX.Element {
  const following = useFollowStore((s) => s.followingAgent === a.agentId);
  const toggleAgent = useFollowStore((s) => s.toggleAgent);
  const content = (
    <>
      <AgentArrow hue={hue} size={12} />
      <span className="min-w-0 flex-1 truncate text-[10.5px] text-fg-muted">
        <span className="text-fg">{a.name}</span> · {a.doing}
      </span>
      <StatusChip tone={a.tone} label={a.label} data-testid="crew-agent-status" />
    </>
  );
  const line = "ml-[9px] mt-1 flex w-[calc(100%-9px)] min-w-0 items-center gap-2 border-l border-border pl-[15px] text-left";
  const testAttrs = { "data-testid": `crew-agent-${a.agentId}`, "data-tone": a.tone };

  // Your agent on this device opens its run; anyone else's (or yours elsewhere) is followed.
  if (a.localAgentId) {
    const localId = a.localAgentId;
    return (
      <Tooltip content="Open its run" side="left">
        <button type="button" className={cn(line, "rounded-r-sm hover:bg-surface-hover/60", FOCUS)} onClick={() => openAgentRun(localId)} aria-label={`${a.name}, ${a.label}: ${a.doing}. Open its run`} {...testAttrs}>
          {content}
        </button>
      </Tooltip>
    );
  }
  return (
    <Tooltip content={following ? "Stop following" : `Follow ${a.name}`} side="left">
      <button
        type="button"
        className={cn(line, "rounded-r-sm hover:bg-surface-hover/60", following && "bg-surface-hover/60", FOCUS)}
        aria-pressed={following}
        aria-label={`${a.name}, ${a.label}: ${a.doing}. ${following ? "Stop following" : "Follow"}`}
        onClick={() => toggleAgent(a.agentId)}
        {...testAttrs}
      >
        {content}
      </button>
    </Tooltip>
  );
}
