import * as React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowRightLeft,
  Hand,
  Loader2,
  PanelRightOpen,
  Bot,
  ChevronRight,
  CircleDot,
  Clock,
  Copy,
  Download,
  FileDiff,
  FoldVertical,
  GitBranchPlus,
  GitCompare,
  FolderKanban,
  History,
  Link2,
  CircleCheck,
  ListPlus,
  ListTodo,
  ListTree,
  LogIn,
  MessageSquarePlus,
  MessageSquareText,
  MessagesSquare,
  Plus,
  RefreshCw,
} from "lucide-react";
import type { CloudProjectSummary } from "@conflux/ipc";
import { cn } from "../lib/cn";
import { Button } from "../components/ui/button";
import { EmptyState } from "../components/ui/empty-state";
import { SkeletonRows } from "../components/ui/skeleton";
import { PanelHeader } from "../components/ui/resizable";
import { Tooltip } from "../components/ui/tooltip";
import { HumanAvatar } from "../components/ui/avatar";
import { teammateHue } from "../shared/teammateColor";
import { StatusChip, type ChipTone } from "../components/ui/status-chip";
import { toast } from "../components/ui/toaster";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from "../components/ui/dropdown-menu";
import { useAgentStore } from "../agent/agentStore";
import { useAccountStore } from "../account/accountStore";
import { catchUpNow, missedChangesets, useCatchUp } from "./catchUp";
import { useSharedStore } from "../shared/sharedStore";
import { useLinkedProjectId } from "../shared/presence";
import { useWorkspaceStore } from "../workbench/workspaceStore";
import { useWorkbenchStore } from "../workbench/workbenchStore";
import { useEditorStore } from "../editor/editorStore";
import { fileIconFor } from "../workbench/fileIcons";
import { useTeamStore } from "./teamStore";
import { useTeamModel } from "./useTeam";
import {
  AGENT_STATE_LABEL,
  agentPhrase,
  basename,
  dirname,
  groupSummary,
  type AgentState,
  type BlockedTaskRow,
  type HandoffRow,
  type ReadyTaskRow,
  type TeamAgentRow,
  type TeamPersonGroup,
  type TeamViewModel,
  type WorkItemRow,
  type SubtaskChangeset,
  type WorkMessageRow,
  type WorkSubtaskRow,
} from "./teamModel";
import { WorkDialogs, type WorkDialogState } from "./WorkDialogs";
import { ChangesDialog, type ChangesDialogTarget } from "./ChangesDialog";
import { ProjectFilesSection } from "./ProjectFilesSection";


/** A teammate agent's state as a status chip tone (as on the website's Team panel). */
const TEAM_CHIP_TONE: Record<AgentState, ChipTone> = { working: "working", waiting: "waiting", blocked: "waiting", idle: "idle", offline: "offline" };
const ROW = "h-[22px]";
const INDENT = 12;

/**
 * Team view (docs/plans/multi-device-agents.md, slice 3): every agent of the linked shared
 * project, on every teammate's device, grouped by person, with the task, the file it is on,
 * its claims and its last progress note; then handoffs, blocked and ready work.
 *
 * Built like a VS Code tree: 22px rows, twisties, the description in the muted foreground,
 * one tab stop with arrow-key navigation (WAI-ARIA tree). Every teammate string is rendered
 * as React text, never as markup.
 */
export function TeamView(): JSX.Element {
  const auth = useAccountStore((s) => s.state);
  const signedIn = auth?.status === "signed_in";
  const linked = useLinkedProjectId();
  const projects = useSharedStore((s) => s.projects);
  const project = projects.find((p) => p.project_id === linked) ?? null;
  const status = useTeamStore((s) => s.status);
  const loading = useTeamStore((s) => s.loading);
  const refreshing = useTeamStore((s) => s.refreshing);
  const error = useTeamStore((s) => s.error);
  const refresh = useTeamStore((s) => s.refresh);
  const model = useTeamModel();
  const [collapseAllTick, setCollapseAllTick] = useState(0);
  const [dialog, setDialog] = useState<WorkDialogState>(null);
  const [changes, setChanges] = useState<ChangesDialogTarget | null>(null);
  const meId = auth?.user?.id ?? null;
  const missedCount = useMemo(() => missedChangesets(status, meId).length, [status, meId]);
  const catchingUp = useCatchUp((s) => s.applying);

  const header = (
    <PanelHeader
      title="Team"
      actions={
        signedIn && linked ? (
          <>
            <Tooltip
              content={
                catchingUp
                  ? "Catching up…"
                  : missedCount > 0
                    ? `Catch up: apply ${missedCount} teammate change${missedCount === 1 ? "" : "s"} this checkout has not applied, oldest first`
                    : "Nothing to catch up on: every teammate change is applied here"
              }
            >
              {/* A span keeps the tooltip reachable while the button is disabled. */}
              <span className="inline-flex" tabIndex={missedCount === 0 && !catchingUp ? 0 : -1}>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={missedCount > 0 ? `Catch up on ${missedCount} teammate change${missedCount === 1 ? "" : "s"}` : "Catch up (nothing missed)"}
                  data-testid="team-catchup-btn"
                  aria-busy={catchingUp || undefined}
                  onClick={() => catchUpNow()}
                  disabled={catchingUp || missedCount === 0}
                >
                  {catchingUp ? <Loader2 className="animate-spin-slow" aria-hidden="true" /> : <History aria-hidden="true" />}
                </Button>
              </span>
            </Tooltip>
            <Tooltip content="New work item">
              <Button variant="ghost" size="icon-sm" aria-label="New work item" data-testid="team-new-work-btn" onClick={() => setDialog({ kind: "new" })} disabled={!status}>
                <ListPlus />
              </Button>
            </Tooltip>
            <Tooltip content="Refresh">
              <Button variant="ghost" size="icon-sm" aria-label="Refresh team" data-testid="team-refresh-btn" onClick={() => void refresh()} disabled={refreshing}>
                <RefreshCw className={cn(refreshing && "animate-spin-slow")} />
              </Button>
            </Tooltip>
            <Tooltip content="Collapse all">
              <Button variant="ghost" size="icon-sm" aria-label="Collapse all" onClick={() => setCollapseAllTick((n) => n + 1)}>
                <FoldVertical />
              </Button>
            </Tooltip>
          </>
        ) : null
      }
    />
  );

  let body: React.ReactNode;
  if (!signedIn) {
    body = <SignedOut expired={auth?.status === "expired"} />;
  } else if (!linked) {
    body = <NotLinked />;
  } else if (!status && (loading || refreshing)) {
    body = (
      <div data-testid="team-loading" role="status" aria-label="Loading team">
        <SkeletonRows rows={6} />
      </div>
    );
  } else if (!status || !model) {
    body = (
      <EmptyState
        tone="danger"
        compact
        data-testid="team-error"
        title="Could not load the team."
        description={error ?? "The CONFLUX server did not answer."}
        action={
          <Button size="sm" onClick={() => void refresh()} data-testid="team-retry-btn">
            Retry
          </Button>
        }
      />
    );
  } else {
    body = (
      <>
        <ConnectionLine projectName={project?.name ?? "Shared project"} error={error} onRetry={() => void refresh()} />
        <ProjectFilesSection />
        <div className="min-h-0 flex-1 overflow-auto">
          {model.agentCount === 0 && model.work.length === 0 ? <NoAgents /> : null}
          <TeamTree model={model} collapseAllTick={collapseAllTick} onDialog={setDialog} onChanges={setChanges} />
        </div>
        <WorkDialogs state={dialog} groups={model.groups} onClose={() => setDialog(null)} />
        <ChangesDialog target={changes} onClose={() => setChanges(null)} />
      </>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="team-view">
      {header}
      {body}
    </div>
  );
}

// ---------------------------------------------------------------------------------- states

/** `testIdPrefix` keeps test ids unique when the Team panel shows the same state next to this view. */
export function SignedOut({ expired, testIdPrefix = "team" }: { expired: boolean; testIdPrefix?: string }): JSX.Element {
  return (
    <EmptyState
      data-testid={`${testIdPrefix}-signed-out`}
      title={expired ? "Your session expired." : "Sign in to see your team."}
      description="The Team view shows every agent working in this project, on every teammate's device, and the files they are on."
      action={
        <Button size="sm" variant="primary" onClick={() => useAccountStore.getState().setDialogOpen(true)} data-testid={`${testIdPrefix}-signin-btn`}>
          <LogIn /> Sign in
        </Button>
      }
    />
  );
}

export function NotLinked({ testIdPrefix = "team" }: { testIdPrefix?: string } = {}): JSX.Element {
  const workspace = useWorkspaceStore((s) => s.workspace);
  const projects = useSharedStore((s) => s.projects);
  const loading = useSharedStore((s) => s.loading);
  const linkWorkspace = useSharedStore((s) => s.linkWorkspace);
  const loadProjects = useSharedStore((s) => s.loadProjects);
  const showSidebarView = useWorkbenchStore((s) => s.showSidebarView);
  const [busy, setBusy] = useState<string | null>(null);

  // A teammate may have added you to a project since the list was loaded (at sign-in); nothing
  // pushes that to a non-member, so ask the server again whenever this state is shown, as
  // Shared Projects does. Seen in the live two-person test: Bob, added after signing in, was
  // offered "Create a shared project" instead of Alice's.
  useEffect(() => {
    void loadProjects(true);
  }, [loadProjects]);

  const link = async (p: CloudProjectSummary): Promise<void> => {
    if (!workspace) return;
    setBusy(p.project_id);
    try {
      await linkWorkspace(p.project_id, workspace.workspaceId);
    } finally {
      setBusy(null);
    }
  };

  const candidates = projects.filter((p) => p.status !== "archived").sort((x, y) => x.name.localeCompare(y.name));
  // The project open in Shared Projects (e.g. the one just created) is the likely choice.
  const selectedId = useSharedStore((s) => s.selectedProjectId);
  const suggested = candidates.find((p) => p.project_id === selectedId) ?? (candidates.length === 1 ? candidates[0]! : null);

  return (
    <EmptyState
      data-testid={`${testIdPrefix}-not-linked`}
      title="This folder is not linked to a shared project."
      description={
        candidates.length > 0
          ? `Link ${workspace ? `“${workspace.workspaceName}”` : "it"} to a shared project to see your team's agents and the files they are working on.`
          : "Create a shared project for this folder to see your team's agents and the files they are working on."
      }
      action={
        loading && projects.length === 0 ? (
          <SkeletonRows rows={2} />
        ) : (
          <>
            {suggested ? (
              <Button
                size="sm"
                variant="primary"
                disabled={busy !== null}
                loading={busy === suggested.project_id}
                onClick={() => void link(suggested)}
                data-testid={`${testIdPrefix}-link-suggested`}
                className="min-w-0"
              >
                <Link2 /> <span className="truncate">Link to {suggested.name}</span>
              </Button>
            ) : null}
            {candidates.length > (suggested ? 1 : 0) ? (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button size="sm" variant="secondary" disabled={busy !== null} data-testid={`${testIdPrefix}-link-menu`}>
                    <Link2 /> {suggested ? "Link to another project…" : "Link to a shared project…"}
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="max-h-[320px] min-w-[220px] overflow-auto">
                  {candidates.map((p) => (
                    <DropdownMenuItem key={p.project_id} onSelect={() => void link(p)} data-testid={`${testIdPrefix}-link-${p.project_id}`}>
                      <FolderKanban /> <span className="truncate">{p.name}</span>
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            ) : null}
            {candidates.length === 0 ? (
              <Button
                size="sm"
                variant="primary"
                onClick={() => {
                  showSidebarView("shared");
                  useSharedStore.getState().setCreateDialogOpen(true, { linkFolder: true });
                }}
                data-testid={`${testIdPrefix}-create-project`}
              >
                <Plus /> New shared project
              </Button>
            ) : null}
            <Button size="sm" variant="ghost" onClick={() => showSidebarView("shared")} data-testid={`${testIdPrefix}-open-shared`}>
              <FolderKanban /> Open Shared Projects
            </Button>
          </>
        )
      }
    />
  );
}

function NoAgents(): JSX.Element {
  const activate = useWorkbenchStore((s) => s.activate);
  return (
    <EmptyState
      compact
      data-testid="team-empty"
      title="No agents are working in this project yet."
      description="Agents you and your teammates start in this project show up here, with the file each one is on."
      action={
        <Button size="sm" variant="primary" onClick={() => activate("agents")}>
          <Bot /> Start an agent
        </Button>
      }
    />
  );
}

/** Project name and connection state, like the folder row at the top of the Explorer. */
function ConnectionLine({ projectName, error, onRetry }: { projectName: string; error: string | null; onRetry: () => void }): JSX.Element {
  const realtime = useSharedStore((s) => s.realtimeStatus);
  const offline = useAccountStore((s) => s.state?.offline ?? false);
  const state = offline ? "offline" : realtime === "live" ? "live" : realtime === "connecting" ? "connecting" : "offline";
  const text = state === "live" ? "Live" : state === "connecting" ? "Reconnecting…" : "Offline, showing the last known state";
  return (
    <div className="shrink-0">
      <div className={cn(ROW, "flex items-center gap-1.5 px-3 text-[13px]")} data-testid="team-connection" data-status={state} role="status" aria-live="polite">
        <span className="truncate text-fg" title={projectName}>
          {projectName}
        </span>
        <span className={cn("ml-auto flex shrink-0 items-center gap-1.5 truncate text-[12px]", state === "live" ? "text-fg-muted" : "text-warn")}>
          <span aria-hidden="true" className={cn("size-1.5 rounded-pill", state === "live" ? "bg-success" : "bg-warn", state === "connecting" && "animate-pulse-soft")} />
          {text}
        </span>
      </div>
      {error ? (
        <div className="flex items-center gap-2 px-3 pb-1 text-[12px] text-warn" role="alert" data-testid="team-stale-error">
          <span className="min-w-0 flex-1 truncate" title={error}>
            Could not refresh: {error}
          </span>
          <Button variant="link" size="xs" onClick={onRetry} className="text-[12px]">
            Retry
          </Button>
        </div>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------------- tree

type FlatRow =
  | { kind: "group"; id: string; level: 1; group: TeamPersonGroup; expanded: boolean }
  | { kind: "agent"; id: string; level: 2; agent: TeamAgentRow; expanded: boolean; expandable: boolean }
  | { kind: "file"; id: string; level: 3; agent: TeamAgentRow; path: string; note: string; current: boolean }
  | { kind: "task"; id: string; level: 3; agent: TeamAgentRow; title: string }
  | { kind: "note"; id: string; level: 3; agentId: string; note: string; testId: string }
  | { kind: "section"; id: string; level: 1; title: string; count: number; expanded: boolean; testId: string }
  | { kind: "work"; id: string; level: 2; work: WorkItemRow; expanded: boolean; expandable: boolean }
  | { kind: "subtask"; id: string; level: 3; work: WorkItemRow; subtask: WorkSubtaskRow }
  | { kind: "changes"; id: string; level: 4; subtask: WorkSubtaskRow; changeset: SubtaskChangeset }
  | { kind: "workEmpty"; id: string; level: 3; work: WorkItemRow }
  | { kind: "thread"; id: string; level: 3; work: WorkItemRow; expanded: boolean; expandable: boolean }
  | { kind: "message"; id: string; level: 4; message: WorkMessageRow }
  | { kind: "handoff"; id: string; level: 2; handoff: HandoffRow; expanded: boolean; expandable: boolean }
  | { kind: "from"; id: string; level: 3; handoff: HandoffRow }
  | { kind: "blocked"; id: string; level: 2; blocked: BlockedTaskRow }
  | { kind: "ready"; id: string; level: 2; ready: ReadyTaskRow };

const isActive = (a: TeamAgentRow): boolean => a.state === "working" || a.state === "waiting" || a.state === "blocked";

function flatten(model: TeamViewModel, expandedOverride: Record<string, boolean>): FlatRow[] {
  const rows: FlatRow[] = [];
  const open = (id: string, byDefault: boolean): boolean => expandedOverride[id] ?? byDefault;

  for (const group of model.groups) {
    const gid = `group:${group.userId}`;
    const gOpen = open(gid, true);
    rows.push({ kind: "group", id: gid, level: 1, group, expanded: gOpen });
    if (!gOpen) continue;
    for (const agent of group.agents) {
      const aid = `agent:${agent.agentId}`;
      const files = new Set(agent.claimedFiles);
      if (agent.currentFile) files.add(agent.currentFile);
      const expandable = !!agent.taskTitle || files.size > 0 || !!agent.progressNote;
      const aOpen = expandable && open(aid, isActive(agent));
      rows.push({ kind: "agent", id: aid, level: 2, agent, expanded: aOpen, expandable });
      if (!aOpen) continue;
      if (agent.taskTitle) rows.push({ kind: "task", id: `${aid}:task`, level: 3, agent, title: agent.taskTitle });
      if (agent.currentFile) {
        const tool = agent.currentTool ? agent.currentTool : "on it now";
        rows.push({
          kind: "file",
          id: `${aid}:file:${agent.currentFile}`,
          level: 3,
          agent,
          path: agent.currentFile,
          note: agent.claimedFiles.includes(agent.currentFile) ? `${tool} · claimed` : tool,
          current: true,
        });
      }
      for (const path of agent.claimedFiles) {
        if (path === agent.currentFile) continue;
        rows.push({ kind: "file", id: `${aid}:claim:${path}`, level: 3, agent, path, note: "claimed", current: false });
      }
      if (agent.progressNote) rows.push({ kind: "note", id: `${aid}:note`, level: 3, agentId: agent.agentId, note: agent.progressNote, testId: `team-agent-note-${agent.agentId}` });
    }
  }

  const section = (key: string, title: string, count: number, testId: string, push: () => void): void => {
    if (count === 0) return;
    const id = `section:${key}`;
    const sOpen = open(id, true);
    rows.push({ kind: "section", id, level: 1, title, count, expanded: sOpen, testId });
    if (sOpen) push();
  };
  section("work", "Work", model.work.length, "team-section-work", () => {
    for (const w of model.work) {
      const wid = `work:${w.taskId}`;
      const finished = w.total > 0 && w.done === w.total;
      const wOpen = open(wid, !finished);
      rows.push({ kind: "work", id: wid, level: 2, work: w, expanded: wOpen, expandable: true });
      if (!wOpen) continue;
      if (w.subtasks.length === 0) rows.push({ kind: "workEmpty", id: `${wid}:empty`, level: 3, work: w });
      for (const st of w.subtasks) {
        rows.push({ kind: "subtask", id: `${wid}:task:${st.taskId}`, level: 3, work: w, subtask: st });
        // Slice 7: the code its run shared, and how it stands on this device.
        if (st.changeset) rows.push({ kind: "changes", id: `${wid}:task:${st.taskId}:changes`, level: 4, subtask: st, changeset: st.changeset });
      }
      if (w.messages.length > 0) {
        const tid = `${wid}:thread`;
        const tOpen = open(tid, true);
        rows.push({ kind: "thread", id: tid, level: 3, work: w, expanded: tOpen, expandable: true });
        if (tOpen) for (const m of w.messages) rows.push({ kind: "message", id: `${tid}:${m.messageId}`, level: 4, message: m });
      }
    }
  });
  section("handoffs", "Handoffs", model.handoffs.length, "team-section-handoffs", () => {
    for (const h of model.handoffs) {
      const hid = `handoff:${h.runId}`;
      const hOpen = open(hid, true);
      rows.push({ kind: "handoff", id: hid, level: 2, handoff: h, expanded: hOpen, expandable: true });
      if (!hOpen) continue;
      rows.push({ kind: "from", id: `${hid}:from`, level: 3, handoff: h });
      if (h.note) rows.push({ kind: "note", id: `${hid}:note`, level: 3, agentId: "", note: h.note, testId: `team-handoff-note-${h.runId}` });
    }
  });
  section("blocked", "Blocked", model.blocked.length, "team-section-blocked", () => {
    for (const b of model.blocked) rows.push({ kind: "blocked", id: `blocked:${b.taskId}`, level: 2, blocked: b });
  });
  section("ready", "Ready", model.ready.length, "team-section-ready", () => {
    for (const r of model.ready) rows.push({ kind: "ready", id: `ready:${r.taskId}`, level: 2, ready: r });
  });
  return rows;
}

function parentIndex(rows: FlatRow[], index: number): number {
  const level = rows[index]?.level ?? 1;
  for (let i = index - 1; i >= 0; i--) if (rows[i]!.level < level) return i;
  return -1;
}

const domId = (id: string): string => `team-row-${id.replace(/[^A-Za-z0-9_-]/g, "_")}`;

/** A row whose shared task one of your agents can pick up. */
const pickUpTarget = (row: FlatRow | undefined): { taskId: string; title: string } | null => {
  if (row?.kind === "handoff") return { taskId: row.handoff.taskId, title: row.handoff.taskTitle };
  if (row?.kind === "ready") return { taskId: row.ready.taskId, title: row.ready.title };
  // A subtask nobody is on, not waiting, and not kept for another person's agent.
  if (row?.kind === "subtask" && row.subtask.state === "ready" && (!row.subtask.reservedFor || row.subtask.reservedFor.isMine)) {
    return { taskId: row.subtask.taskId, title: row.subtask.title };
  }
  return null;
};

/** Opens your agent's run in the Agents panel (its live run, or its latest run's detail). */
export function openAgentRun(localAgentId: string): void {
  useAgentStore.getState().selectAgent(localAgentId);
  useWorkbenchStore.getState().activate("agents");
  // Selecting the agent shows its own live run, if it has one on this device.
  const store = useAgentStore.getState();
  if (store.activeRun?.agentId === localAgentId) return;
  const latest = store.history.find((r) => r.agentId === localAgentId);
  if (latest) void store.loadRunDetail(latest.runId);
}

function TeamTree({
  model,
  collapseAllTick,
  onDialog,
  onChanges,
}: {
  model: TeamViewModel;
  collapseAllTick: number;
  onDialog: (state: WorkDialogState) => void;
  onChanges: (target: ChangesDialogTarget) => void;
}): JSX.Element {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [focused, setFocused] = useState(0);
  /** The row whose "Pick up" menu is open. */
  const [menuFor, setMenuFor] = useState<string | null>(null);
  /** The task a pick-up is starting on. */
  const [pickingUp, setPickingUp] = useState<string | null>(null);
  const treeRef = useRef<HTMLDivElement>(null);
  const openFile = useEditorStore((s) => s.openFile);
  const rows = useMemo(() => flatten(model, expanded), [model, expanded]);

  const [applying, setApplying] = useState<string | null>(null);

  /** "Apply to my checkout" from the row: conflicts and files that can run code open the changes. */
  const applyHere = async (row: Extract<FlatRow, { kind: "changes" }>): Promise<void> => {
    setApplying(row.changeset.changesetId);
    const result = await useTeamStore.getState().applyChanges(row.changeset.changesetId, false);
    setApplying(null);
    if (!result.ok) {
      toast.error("Could not apply the changes", { description: result.error });
      return;
    }
    const files = result.data.files;
    const written = files.filter((f) => f.outcome === "applied" || f.outcome === "merged").length;
    const conflicts = files.filter((f) => f.outcome === "conflict").length;
    if (conflicts > 0 || result.data.needsConfirmation.length > 0) {
      toast.warning(conflicts > 0 ? `${conflicts} conflict${conflicts === 1 ? "" : "s"}: your version was kept` : "Some files can run code and need your review", {
        description: written > 0 ? `${written} file${written === 1 ? "" : "s"} applied.` : undefined,
      });
      onChanges({ changeset: row.changeset, title: row.subtask.title, compare: conflicts > 0 });
    } else {
      toast.success(written > 0 ? `Applied ${written} file${written === 1 ? "" : "s"} to your checkout` : "Your checkout already has these changes");
    }
  };

  const pickUp = async (agentId: string, target: { taskId: string; title: string }): Promise<void> => {
    const agent = useAgentStore.getState().agents.find((a) => a.agentId === agentId);
    setMenuFor(null);
    setPickingUp(target.taskId);
    try {
      const result = await useAgentStore.getState().pickUpSharedTask(agentId, target.taskId, target.title);
      if (result.ok) {
        toast.success(`${agent?.name ?? "Your agent"} picked up “${target.title}”`);
        useWorkbenchStore.getState().activate("agents");
        void useTeamStore.getState().refresh();
      } else {
        toast.error(`Could not pick up “${target.title}”`, { description: result.error });
      }
    } finally {
      setPickingUp(null);
    }
  };

  useEffect(() => {
    if (collapseAllTick === 0) return;
    const next: Record<string, boolean> = {};
    for (const g of model.groups) {
      next[`group:${g.userId}`] = false;
    }
    for (const key of ["work", "handoffs", "blocked", "ready"]) next[`section:${key}`] = false;
    setExpanded(next);
    setFocused(0);
  }, [collapseAllTick]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (focused > rows.length - 1) setFocused(Math.max(0, rows.length - 1));
  }, [rows.length, focused]);

  const toggle = useCallback((row: FlatRow, value?: boolean) => {
    if (!("expanded" in row)) return;
    setExpanded((prev) => ({ ...prev, [row.id]: value ?? !row.expanded }));
  }, []);

  const activate = (row: FlatRow): void => {
    if (row.kind === "file") {
      void openFile(row.path);
      return;
    }
    if (row.kind === "changes") {
      onChanges({ changeset: row.changeset, title: row.subtask.title, compare: row.changeset.state === "conflict" });
      return;
    }
    if ((row.kind === "agent" || row.kind === "handoff" || row.kind === "work" || row.kind === "thread") && !row.expandable) return;
    toggle(row);
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (rows.length === 0) return;
    const row = rows[focused];
    const move = (to: number): void => {
      const clamped = Math.max(0, Math.min(rows.length - 1, to));
      setFocused(clamped);
      document.getElementById(domId(rows[clamped]!.id))?.scrollIntoView({ block: "nearest" });
    };
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        move(focused + 1);
        break;
      case "ArrowUp":
        event.preventDefault();
        move(focused - 1);
        break;
      case "Home":
        event.preventDefault();
        move(0);
        break;
      case "End":
        event.preventDefault();
        move(rows.length - 1);
        break;
      case "ArrowRight":
        event.preventDefault();
        if (row && "expanded" in row && (row.kind === "group" || row.kind === "section" || row.expandable)) {
          if (!row.expanded) toggle(row, true);
          else move(focused + 1);
        }
        break;
      case "ArrowLeft": {
        event.preventDefault();
        if (!row) break;
        if ("expanded" in row && row.expanded) toggle(row, false);
        else {
          const parent = parentIndex(rows, focused);
          if (parent >= 0) move(parent);
        }
        break;
      }
      case "Enter":
      case " ":
        event.preventDefault();
        // A ready task has nothing to expand: Enter offers to pick it up.
        if (row?.kind === "ready" && pickingUp === null) setMenuFor(row.id);
        else if (row) activate(row);
        break;
      case "ContextMenu":
      case "F10":
        // The row's actions from the keyboard (Shift+F10 / Menu key, as in VS Code).
        if (event.key === "F10" && !event.shiftKey) break;
        event.preventDefault();
        if (row?.kind === "work") onDialog({ kind: "subtask", work: row.work });
        else if (pickUpTarget(row) && pickingUp === null) setMenuFor(row!.id);
        else if (row?.kind === "agent" && row.agent.localAgentId) openAgentRun(row.agent.localAgentId);
        break;
      default:
        break;
    }
  };

  if (rows.length === 0) return <></>;
  const active = rows[Math.min(focused, rows.length - 1)];

  return (
    <div
      ref={treeRef}
      role="tree"
      aria-label="Team agents and tasks"
      tabIndex={0}
      aria-activedescendant={active ? domId(active.id) : undefined}
      onKeyDown={onKeyDown}
      className="group/tree pb-2 outline-none"
      data-testid="team-tree"
    >
      {rows.map((row, index) => {
        const target = pickUpTarget(row);
        return (
          <TreeRow
            key={row.id}
            row={row}
            focused={index === focused}
            onClick={() => {
              setFocused(index);
              activate(row);
            }}
            action={
              target ? (
                <PickUpMenu
                  target={target}
                  testId={`team-pickup-${row.kind === "handoff" ? row.handoff.runId : target.taskId}`}
                  open={menuFor === row.id}
                  busy={pickingUp === target.taskId}
                  disabled={pickingUp !== null}
                  rowFocused={index === focused}
                  onOpenChange={(open) => {
                    setMenuFor(open ? row.id : null);
                    if (open) setFocused(index);
                  }}
                  onPick={(agentId) => void pickUp(agentId, target)}
                  onClosed={() => treeRef.current?.focus()}
                />
              ) : row.kind === "changes" ? (
                <>
                  {row.changeset.state === "conflict" ? (
                    <RowButton
                      label="Compare"
                      testId={`team-changes-compare-${row.changeset.changesetId}`}
                      rowFocused={index === focused}
                      onClick={() => onChanges({ changeset: row.changeset, title: row.subtask.title, compare: true })}
                    >
                      <GitCompare className="size-3.5" aria-hidden="true" />
                    </RowButton>
                  ) : null}
                  <RowButton
                    label="View changes"
                    testId={`team-changes-view-${row.changeset.changesetId}`}
                    rowFocused={index === focused}
                    onClick={() => onChanges({ changeset: row.changeset, title: row.subtask.title })}
                  >
                    <FileDiff className="size-3.5" aria-hidden="true" />
                  </RowButton>
                  {row.changeset.canApply ? (
                    <RowButton label="Apply to my checkout" testId={`team-changes-apply-${row.changeset.changesetId}`} rowFocused={index === focused} onClick={() => void applyHere(row)}>
                      {applying === row.changeset.changesetId ? <Loader2 className="size-3.5 animate-spin-slow" aria-hidden="true" /> : <Download className="size-3.5" aria-hidden="true" />}
                    </RowButton>
                  ) : null}
                </>
              ) : row.kind === "work" ? (
                <>
                  <RowButton label="Add subtask" testId={`team-add-subtask-${row.work.taskId}`} rowFocused={index === focused} onClick={() => onDialog({ kind: "subtask", work: row.work })}>
                    <Plus className="size-3.5" aria-hidden="true" />
                  </RowButton>
                  <RowButton label="Message the agents" testId={`team-message-work-${row.work.taskId}`} rowFocused={index === focused} onClick={() => onDialog({ kind: "message", work: row.work })}>
                    <MessageSquarePlus className="size-3.5" aria-hidden="true" />
                  </RowButton>
                  {row.work.subtasks.some((st) => st.changeset !== null) ? (
                    <RowButton label="Create branch from work item" testId={`team-branch-work-${row.work.taskId}`} rowFocused={index === focused} onClick={() => onDialog({ kind: "branch", work: row.work })}>
                      <GitBranchPlus className="size-3.5" aria-hidden="true" />
                    </RowButton>
                  ) : null}
                </>
              ) : row.kind === "agent" && row.agent.localAgentId ? (
                <RowButton
                  label="Open run"
                  testId={`team-open-run-${row.agent.agentId}`}
                  rowFocused={index === focused}
                  onClick={() => openAgentRun(row.agent.localAgentId!)}
                >
                  <PanelRightOpen className="size-3.5" aria-hidden="true" />
                </RowButton>
              ) : null
            }
          />
        );
      })}
    </div>
  );
}

/** An inline row action (VS Code style): an icon button shown on hover or when the row has focus. */
const ROW_ACTION =
  "flex h-5 shrink-0 items-center justify-center gap-1 rounded-[3px] px-1 text-[12px] text-fg-muted hover:bg-surface-active hover:text-fg focus-visible:opacity-100 focus-visible:outline-none focus-visible:shadow-[var(--focus-ring)] disabled:pointer-events-none disabled:opacity-50";

function RowButton({
  label,
  testId,
  rowFocused,
  onClick,
  children,
}: {
  label: string;
  testId: string;
  rowFocused: boolean;
  onClick: () => void;
  children: React.ReactNode;
}): JSX.Element {
  return (
    <Tooltip content={label}>
      <button
        type="button"
        tabIndex={-1}
        aria-label={label}
        data-testid={testId}
        className={cn(ROW_ACTION, "w-5 px-0", rowFocused ? "opacity-100" : "opacity-0 group-hover/row:opacity-100")}
        onClick={(event) => {
          event.stopPropagation();
          onClick();
        }}
      >
        {children}
      </button>
    </Tooltip>
  );
}

/**
 * "Pick up" on a handoff or ready task: choose one of your agents on this device, which then
 * starts a run bound to that shared task (the previous agent's note reaches it as untrusted
 * context). Busy agents are listed but cannot be chosen.
 */
export function PickUpMenu({
  target,
  testId,
  open,
  busy,
  disabled,
  rowFocused,
  onOpenChange,
  onPick,
  onClosed,
}: {
  target: { taskId: string; title: string };
  testId: string;
  open: boolean;
  busy: boolean;
  disabled: boolean;
  rowFocused: boolean;
  onOpenChange: (open: boolean) => void;
  onPick: (agentId: string) => void;
  onClosed: () => void;
}): JSX.Element {
  const agents = useAgentStore((s) => s.agents);
  const workspaceId = useAgentStore((s) => s.workspaceId);
  return (
    <DropdownMenu open={open} onOpenChange={onOpenChange}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          tabIndex={-1}
          aria-label={`Pick up “${target.title}”`}
          data-testid={testId}
          disabled={disabled}
          className={cn(ROW_ACTION, busy || open || rowFocused ? "opacity-100" : "opacity-0 group-hover/row:opacity-100")}
          onClick={(event) => event.stopPropagation()}
        >
          {busy ? <Loader2 className="size-3.5 animate-spin-slow" aria-hidden="true" /> : <Hand className="size-3.5" aria-hidden="true" />}
          <span>{busy ? "Starting…" : "Pick up"}</span>
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        className="min-w-[220px]"
        data-testid={`${testId}-menu`}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          onClosed();
        }}
      >
        <DropdownMenuLabel>Pick up with</DropdownMenuLabel>
        {!workspaceId || agents.length === 0 ? (
          <DropdownMenuItem disabled>{workspaceId ? "Loading your agents…" : "Open the project folder to use your agents"}</DropdownMenuItem>
        ) : (
          agents.map((agent) => {
            const busyAgent = agent.status === "working" || agent.status === "waiting_approval" || agent.status === "paused";
            return (
              <DropdownMenuItem
                key={agent.agentId}
                disabled={busyAgent}
                shortcut={busyAgent ? "busy" : agent.role}
                onSelect={() => onPick(agent.agentId)}
                data-testid={`team-pickup-agent-${agent.agentId}`}
              >
                <span className="truncate">{agent.name}</span>
              </DropdownMenuItem>
            );
          })
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function SubtaskIcon({ state }: { state: WorkSubtaskRow["state"] }): JSX.Element {
  switch (state) {
    case "done":
      return <CircleCheck className="size-4 shrink-0 text-success" aria-hidden="true" />;
    case "working":
      return <Bot className="size-4 shrink-0 text-agent" aria-hidden="true" strokeWidth={1.75} />;
    case "waiting":
      return <Clock className="size-4 shrink-0 text-warn" aria-hidden="true" />;
    default:
      return <CircleDot className="size-4 shrink-0 text-fg-subtle" aria-hidden="true" />;
  }
}

function Twisty({ open, hidden }: { open: boolean; hidden?: boolean }): JSX.Element {
  return (
    <span className="flex size-4 shrink-0 items-center justify-center text-fg-muted" aria-hidden="true">
      {hidden ? null : <ChevronRight className={cn("size-3.5 transition-transform duration-[var(--duration-micro)]", open && "rotate-90")} />}
    </span>
  );
}

function TreeRow({ row, focused, onClick, action }: { row: FlatRow; focused: boolean; onClick: () => void; action?: React.ReactNode }): JSX.Element {
  const base = cn(
    ROW,
    "group/row flex w-full min-w-0 cursor-default select-none items-center gap-1.5 pr-2 text-[13px] hover:bg-surface-hover",
    focused && "group-focus-within/tree:bg-surface-selected group-focus-within/tree:shadow-[inset_0_0_0_1px_var(--border-focus)]",
  );
  const pad = { paddingLeft: 4 + (row.level - 1) * INDENT };
  const common = {
    id: domId(row.id),
    role: "treeitem" as const,
    "aria-level": row.level,
    "aria-selected": focused,
    onClick,
    style: pad,
  };

  switch (row.kind) {
    case "group": {
      const g = row.group;
      return (
        <div {...common} aria-expanded={row.expanded} className={cn(base, "font-semibold")} data-testid={`team-group-${g.userId}`} data-me={g.isMe ? "true" : "false"}>
          <Twisty open={row.expanded} />
          <HumanAvatar name={g.name} size="xs" hue={teammateHue(g.userId)} />
          <span className="truncate text-fg">{g.name}</span>
          {g.isMe ? <span className="shrink-0 font-normal text-fg-muted">(you)</span> : null}
          <span className="ml-auto shrink-0 truncate pl-2 text-[12px] font-normal text-fg-muted">{groupSummary(g)}</span>
        </div>
      );
    }
    case "agent": {
      const a = row.agent;
      const label = `${agentPhrase(a.name, a.ownerName, a.isMine)}, ${AGENT_STATE_LABEL[a.state]}${a.taskTitle ? `, ${a.taskTitle}` : ""}${a.currentFile ? `, on ${a.currentFile}` : ""}`;
      return (
        <div
          {...common}
          aria-expanded={row.expandable ? row.expanded : undefined}
          aria-label={label}
          className={base}
          data-testid={`team-agent-${a.agentId}`}
          data-state={a.state}
        >
          <Twisty open={row.expanded} hidden={!row.expandable} />
          <span className="relative flex size-4 shrink-0 items-center justify-center" aria-hidden="true">
            <Bot className={cn("size-4", a.state === "offline" ? "text-fg-subtle" : "text-agent")} strokeWidth={1.75} />
            {a.state === "working" ? <span className="absolute -bottom-px -right-px size-1.5 rounded-pill bg-agent animate-pulse-soft" /> : null}
          </span>
          <span className={cn("min-w-0 truncate", a.state === "offline" ? "text-fg-muted" : "text-fg")}>{a.name}</span>
          <span className="min-w-0 flex-1 truncate text-[12px] text-fg-muted">{[a.currentFile ? basename(a.currentFile) : null, a.thisDevice ? "this device" : null].filter(Boolean).join(" · ")}</span>
          <StatusChip tone={TEAM_CHIP_TONE[a.state]} label={AGENT_STATE_LABEL[a.state]} data-testid={`team-agent-state-${a.agentId}`} />
          {action}
        </div>
      );
    }
    case "task":
      return (
        <div {...common} className={base} data-testid={`team-agent-task-${row.agent.agentId}`} title={row.title}>
          <span className="size-4 shrink-0" aria-hidden="true" />
          <ListTodo className="size-4 shrink-0 text-fg-subtle" aria-hidden="true" />
          <span className="truncate text-fg">{row.title}</span>
        </div>
      );
    case "file": {
      const spec = fileIconFor(basename(row.path));
      const Icon = spec.icon;
      const dir = dirname(row.path);
      return (
        <div
          {...common}
          className={base}
          title={`${row.path} · ${row.note}`}
          data-testid={row.current ? `team-agent-file-${row.agent.agentId}` : `team-agent-claim-${row.agent.agentId}`}
          data-path={row.path}
        >
          <span className="size-4 shrink-0" aria-hidden="true" />
          <Icon className={cn("size-4 shrink-0", spec.className)} aria-hidden="true" strokeWidth={1.75} />
          <span className="min-w-0 truncate text-fg">{basename(row.path)}</span>
          {dir ? <span className="min-w-0 flex-1 truncate text-[12px] text-fg-muted">{dir}</span> : null}
          <span className="ml-auto shrink-0 pl-2 text-[12px] text-fg-muted">{row.note}</span>
        </div>
      );
    }
    case "note":
      return (
        <div {...common} className={base} data-testid={row.testId} title={row.note}>
          <span className="size-4 shrink-0" aria-hidden="true" />
          <MessageSquareText className="size-4 shrink-0 text-fg-subtle" aria-hidden="true" />
          <span className="truncate text-fg-muted">{row.note.split("\n").find((l) => l.trim()) ?? row.note}</span>
        </div>
      );
    case "section":
      return (
        <div {...common} aria-expanded={row.expanded} className={cn(base, "font-semibold")} data-testid={row.testId}>
          <Twisty open={row.expanded} />
          <span className="truncate text-fg">{row.title}</span>
          <span className="ml-auto min-w-[18px] shrink-0 rounded-full bg-[var(--badge-bg)] px-1.5 text-center text-[11px] font-normal leading-[18px] text-[var(--badge-fg)] tabular-nums">
            {row.count}
          </span>
        </div>
      );
    case "work": {
      const w = row.work;
      const finished = w.total > 0 && w.done === w.total;
      return (
        <div
          {...common}
          aria-expanded={row.expanded}
          aria-label={`Work item ${w.title}, ${w.progressText}`}
          className={base}
          data-testid={`team-work-${w.taskId}`}
          data-progress={w.progressText}
          title={`${w.title} · ${w.progressText}`}
        >
          <Twisty open={row.expanded} />
          <ListTree className="size-4 shrink-0 text-fg-subtle" aria-hidden="true" />
          <span className="min-w-0 truncate text-fg">{w.title}</span>
          <span className={cn("min-w-0 flex-1 truncate text-[12px]", finished ? "text-success" : "text-fg-muted")} data-testid={`team-work-progress-${w.taskId}`}>
            {w.progressText}
          </span>
          {action}
        </div>
      );
    }
    case "workEmpty":
      return (
        <div {...common} className={base} data-testid={`team-work-empty-${row.work.taskId}`}>
          <span className="size-4 shrink-0" aria-hidden="true" />
          <span className="truncate text-fg-muted">No subtasks yet. Add one so agents can take it.</span>
        </div>
      );
    case "subtask": {
      const st = row.subtask;
      return (
        <div
          {...common}
          aria-label={`${st.title}, ${st.description}`}
          className={base}
          data-testid={`team-subtask-${st.taskId}`}
          data-state={st.state}
          title={`${st.title} · ${st.description}`}
        >
          <span className="size-4 shrink-0" aria-hidden="true" />
          <SubtaskIcon state={st.state} />
          <span className={cn("min-w-0 truncate", st.state === "done" || st.state === "cancelled" ? "text-fg-muted" : "text-fg")}>{st.title}</span>
          <span className="min-w-0 flex-1 truncate text-[12px] text-fg-muted">{st.description}</span>
          {action}
        </div>
      );
    }
    case "changes": {
      const c = row.changeset;
      const warn = c.state === "conflict" || c.state === "incomplete";
      return (
        <div
          {...common}
          aria-label={`Changes by ${c.by}: ${c.text}`}
          className={base}
          data-testid={`team-changes-${row.subtask.taskId}`}
          data-state={c.state}
          title={`${c.by} · ${c.text}${c.kind === "partial" ? " · work in progress they handed off" : ""}`}
        >
          <span className="size-4 shrink-0" aria-hidden="true" />
          <FileDiff className={cn("size-4 shrink-0", warn ? "text-warn" : c.state === "applied" || c.state === "merged" ? "text-success" : "text-fg-subtle")} aria-hidden="true" />
          <span className="shrink-0 text-fg">{c.kind === "partial" ? "Changes so far" : "Changes"}</span>
          <span className={cn("min-w-0 flex-1 truncate text-[12px]", warn ? "text-warn" : "text-fg-muted")} data-testid={`team-changes-text-${row.subtask.taskId}`}>
            {c.text}
          </span>
          {action}
        </div>
      );
    }
    case "thread": {
      const n = row.work.messages.length;
      return (
        <div {...common} aria-expanded={row.expanded} className={base} data-testid={`team-work-messages-${row.work.taskId}`}>
          <Twisty open={row.expanded} />
          <MessagesSquare className="size-4 shrink-0 text-fg-subtle" aria-hidden="true" />
          <span className="truncate text-fg">Messages</span>
          <span className="min-w-0 flex-1 truncate text-[12px] text-fg-muted">{n === 1 ? "1 message" : `${n} messages`}</span>
        </div>
      );
    }
    case "message": {
      const m = row.message;
      const firstLine = m.text.split("\n").find((l) => l.trim()) ?? m.text;
      return (
        <div
          {...common}
          aria-label={`${m.from} to ${m.to}: ${m.text}`}
          className={base}
          data-testid={`team-message-${m.messageId}`}
          title={`${m.from} → ${m.to}: ${m.text}`}
        >
          <span className="size-4 shrink-0" aria-hidden="true" />
          {m.fromAgent ? (
            <Bot className="size-4 shrink-0 text-agent" aria-hidden="true" strokeWidth={1.75} />
          ) : (
            <MessageSquareText className="size-4 shrink-0 text-fg-subtle" aria-hidden="true" />
          )}
          <span className="max-w-[45%] shrink-0 truncate text-fg">
            {m.from} → {m.to}
          </span>
          <span className="min-w-0 flex-1 truncate text-[12px] text-fg-muted">{firstLine}</span>
        </div>
      );
    }
    case "handoff": {
      const h = row.handoff;
      return (
        <div
          {...common}
          aria-expanded={row.expandable ? row.expanded : undefined}
          aria-label={`${h.text}, ready for pickup${h.note ? `. Note: ${h.note}` : ""}`}
          className={base}
          data-testid={`team-handoff-${h.runId}`}
          title={`${h.text} · ready for pickup`}
        >
          <Twisty open={row.expanded} hidden={!row.expandable} />
          <ArrowRightLeft className="size-4 shrink-0 text-fg-subtle" aria-hidden="true" />
          <span className="min-w-0 truncate text-fg">{h.taskTitle}</span>
          <span className="min-w-0 flex-1 truncate text-[12px] text-fg-muted">ready for pickup</span>
          {h.note ? (
            <Tooltip content="Copy note">
              <button
                type="button"
                tabIndex={-1}
                aria-label="Copy handoff note"
                className="ml-auto flex size-5 shrink-0 items-center justify-center rounded-[3px] text-fg-muted opacity-0 hover:bg-surface-active hover:text-fg group-hover/row:opacity-100"
                onClick={(event) => {
                  event.stopPropagation();
                  void navigator.clipboard.writeText(h.note ?? "").then(
                    () => toast.success("Note copied"),
                    () => toast.error("Could not copy the note"),
                  );
                }}
              >
                <Copy className="size-3.5" aria-hidden="true" />
              </button>
            </Tooltip>
          ) : null}
          {action}
        </div>
      );
    }
    case "from":
      return (
        <div {...common} className={base} data-testid={`team-handoff-from-${row.handoff.runId}`} title={row.handoff.byText}>
          <span className="size-4 shrink-0" aria-hidden="true" />
          <Bot className="size-4 shrink-0 text-agent" aria-hidden="true" strokeWidth={1.75} />
          <span className="min-w-0 truncate text-fg-muted">{row.handoff.byText}</span>
        </div>
      );
    case "blocked":
      return (
        <div {...common} className={base} data-testid={`team-blocked-${row.blocked.taskId}`} title={`${row.blocked.title} · ${row.blocked.text}`}>
          <span className="size-4 shrink-0" aria-hidden="true" />
          <Clock className="size-4 shrink-0 text-warn" aria-hidden="true" />
          <span className="min-w-0 truncate text-fg">{row.blocked.title}</span>
          <span className="min-w-0 flex-1 truncate text-[12px] text-fg-muted">{row.blocked.text}</span>
        </div>
      );
    case "ready":
      return (
        <div {...common} className={base} data-testid={`team-ready-${row.ready.taskId}`} title={row.ready.title}>
          <span className="size-4 shrink-0" aria-hidden="true" />
          <CircleDot className="size-4 shrink-0 text-fg-subtle" aria-hidden="true" />
          <span className="min-w-0 truncate text-fg">{row.ready.title}</span>
          <span className="ml-auto shrink-0 pl-2 text-[12px] text-fg-muted">{row.ready.priority}</span>
          {action}
        </div>
      );
  }
}
