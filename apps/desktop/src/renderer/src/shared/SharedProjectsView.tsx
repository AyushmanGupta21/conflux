import * as React from "react";
import { useEffect, useMemo, useState } from "react";
import {
  ArrowLeft,
  Check,
  Link2,
  Link2Off,
  Radio,
  CheckCircle2,
  ChevronRight,
  Circle,
  CircleDashed,
  CircleDot,
  CloudOff,
  Eye,
  FlaskConical,
  FolderKanban,
  Hand,
  LogIn,
  MoreHorizontal,
  OctagonAlert,
  Plus,
  RefreshCw,
  Users,
  XCircle,
  type LucideIcon,
} from "lucide-react";
import type { CloudTask } from "@conflux/ipc";
import { cn } from "../lib/cn";
import { Button } from "../components/ui/button";
import { Badge } from "../components/ui/badge";
import { EmptyState } from "../components/ui/empty-state";
import { PanelHeader } from "../components/ui/resizable";
import { SkeletonLines } from "../components/ui/skeleton";
import { Tooltip } from "../components/ui/tooltip";
import { Input, Textarea, Label, FieldError } from "../components/ui/input";
import { Checkbox } from "../components/ui/checkbox";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../components/ui/dropdown-menu";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../components/ui/dialog";
import { useAccountStore } from "../account/accountStore";
import { useSharedStore } from "./sharedStore";
import { HereNow, PresenceStack } from "./presence";
import { MembersDialog } from "./MembersDialog";
import { ShareAgentChanges } from "./ShareAgentChanges";
import { useInvitationsStore } from "./invitationsStore";
import { useWorkspaceStore } from "../workbench/workspaceStore";

const STATUS: Record<string, { label: string; icon: LucideIcon; tone: string }> = {
  in_progress: { label: "In progress", icon: CircleDot, tone: "text-primary" },
  ready: { label: "Ready", icon: Circle, tone: "text-fg-muted" },
  backlog: { label: "Backlog", icon: CircleDashed, tone: "text-fg-subtle" },
  blocked: { label: "Blocked", icon: OctagonAlert, tone: "text-warn" },
  in_review: { label: "In review", icon: Eye, tone: "text-agent" },
  verifying: { label: "Verifying", icon: FlaskConical, tone: "text-agent" },
  done: { label: "Done", icon: CheckCircle2, tone: "text-success" },
  cancelled: { label: "Cancelled", icon: XCircle, tone: "text-fg-subtle" },
};
const ORDER = ["in_progress", "blocked", "in_review", "verifying", "ready", "backlog", "done", "cancelled"];

/** Mirrors the server transition table (apps/api/src/tasks/taskRoutes.ts). */
const NEXT: Record<string, string[]> = {
  backlog: ["ready", "in_progress", "blocked", "cancelled"],
  ready: ["backlog", "in_progress", "blocked", "cancelled"],
  in_progress: ["ready", "blocked", "in_review", "verifying", "done", "cancelled"],
  blocked: ["backlog", "ready", "in_progress", "cancelled"],
  in_review: ["in_progress", "verifying", "done", "blocked", "cancelled"],
  verifying: ["in_progress", "in_review", "done", "blocked"],
  done: ["in_progress"],
  cancelled: ["backlog"],
};

const PRIORITY_TONE: Record<string, string> = { urgent: "bg-danger", high: "bg-warn", medium: "bg-primary/60", low: "bg-fg-subtle/50" };

function ago(ms: number | null): string {
  if (!ms) return "never";
  const d = Date.now() - ms;
  if (d < 60_000) return "just now";
  if (d < 3_600_000) return `${Math.round(d / 60_000)} min ago`;
  return new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/** Shared projects (Phase 3): team projects and tasks, synced with the CONFLUX server. */
export function SharedProjectsView(): JSX.Element {
  const { signedIn, projects, loading, error, selectedProjectId, loadProjects, select, setCreateDialogOpen } = useSharedStore();
  const authStatus = useAccountStore((s) => s.state?.status);

  useEffect(() => {
    void loadProjects(true);
  }, [loadProjects]);

  if (!signedIn) {
    return (
      <div className="flex h-full flex-col" data-testid="shared-projects-view">
        <PanelHeader title="Shared Projects" />
        <EmptyState
          icon={<Users />}
          title={authStatus === "expired" ? "Session expired" : "Work together"}
          description="Sign in to see your team's shared projects and tasks. Local folders keep working without an account."
          action={
            <Button size="sm" variant="primary" onClick={() => useAccountStore.getState().setDialogOpen(true)} data-testid="shared-signin-btn">
              <LogIn /> Sign in
            </Button>
          }
        />
      </div>
    );
  }

  if (selectedProjectId) return <ProjectDetail />;

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="shared-projects-view">
      <PanelHeader
        title="Shared Projects"
        actions={
          <>
            <Tooltip content="Refresh">
              <Button variant="ghost" size="icon-sm" aria-label="Refresh shared projects" onClick={() => void loadProjects(true)} disabled={loading}>
                <RefreshCw className={cn(loading && "animate-spin-slow")} />
              </Button>
            </Tooltip>
            <Tooltip content="New shared project">
              <Button variant="ghost" size="icon-sm" aria-label="New shared project" onClick={() => setCreateDialogOpen(true)} data-testid="shared-new-project-btn">
                <Plus />
              </Button>
            </Tooltip>
          </>
        }
      />
      <div className="min-h-0 flex-1 overflow-auto px-2 py-1">
        <InvitationsSection />
        {loading && projects.length === 0 ? (
          <SkeletonLines lines={4} />
        ) : error && projects.length === 0 ? (
          <FieldError>{error}</FieldError>
        ) : projects.length === 0 ? (
          <EmptyState
            icon={<FolderKanban />}
            title="No shared projects yet"
            description="Create one to plan work with teammates and agents."
            action={
              <Button size="sm" variant="primary" onClick={() => setCreateDialogOpen(true)}>
                <Plus /> New project
              </Button>
            }
          />
        ) : (
          <ul className="flex flex-col gap-0.5" role="list" data-testid="shared-project-list">
            {projects.map((p) => (
              <li key={p.project_id}>
                <button
                  type="button"
                  onClick={() => void select(p.project_id)}
                  data-testid={`shared-project-${p.project_id}`}
                  className="group flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition-ui hover:bg-surface-hover outline-none focus-visible:shadow-[var(--focus-ring)]"
                >
                  <FolderKanban className="size-4 shrink-0 text-primary" aria-hidden="true" />
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate text-sm text-fg">{p.name}</span>
                    <span className="truncate text-xs text-fg-subtle">
                      {p.your_role ?? "member"}
                      {p.status === "archived" ? " · archived" : ""}
                      {p.pendingOperations > 0 ? ` · ${p.pendingOperations} pending` : ""}
                    </span>
                  </span>
                  <ChevronRight className="size-3.5 text-fg-subtle opacity-0 transition-ui group-hover:opacity-100" aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
      <CreateProjectDialog />
    </div>
  );
}

function SyncBadge(): JSX.Element | null {
  const project = useSharedStore((s) => s.detail?.project);
  if (!project) return null;
  if (project.syncState === "offline") {
    return (
      <Tooltip content={project.lastError ?? "The server is unreachable"}>
        <Badge tone="warn" data-testid="shared-sync-badge">
          <CloudOff className="size-3" /> Offline{project.pendingOperations > 0 ? ` · ${project.pendingOperations} queued` : ""}
        </Badge>
      </Tooltip>
    );
  }
  if (project.pendingOperations > 0 || project.syncState === "syncing") {
    return (
      <Badge tone="neutral" data-testid="shared-sync-badge">
        <RefreshCw className="size-3 animate-spin-slow" /> Syncing{project.pendingOperations > 0 ? ` · ${project.pendingOperations}` : ""}
      </Badge>
    );
  }
  return (
    <Tooltip content={`Last synced ${ago(project.lastSyncedAt)}`}>
      <Badge tone="success" data-testid="shared-sync-badge">
        <Check className="size-3" /> Synced
      </Badge>
    </Tooltip>
  );
}

function LiveIndicator(): JSX.Element {
  const status = useSharedStore((s) => s.realtimeStatus);
  const label = status === "live" ? "Live" : status === "connecting" ? "Reconnecting…" : "Not live: changes sync periodically";
  return (
    <Tooltip content={label}>
      <span className="flex items-center" data-testid="shared-live-indicator" data-status={status} aria-label={label}>
        <Radio className={cn("size-3.5", status === "live" ? "text-success" : status === "connecting" ? "animate-pulse-soft text-warn" : "text-fg-subtle")} />
      </span>
    </Tooltip>
  );
}

function LinkFolder({ projectId, linkedWorkspaceId }: { projectId: string; linkedWorkspaceId: string | null }): JSX.Element | null {
  const workspace = useWorkspaceStore((s) => s.workspace);
  const linkWorkspace = useSharedStore((s) => s.linkWorkspace);
  if (!workspace) return null;
  const linked = linkedWorkspaceId === workspace.workspaceId;
  return (
    <div className="mx-1.5 mb-2 flex items-center gap-2 text-xs text-fg-subtle" data-testid="shared-link-folder">
      {linked ? (
        <>
          <Link2 className="size-3.5 text-primary" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">
            Linked to <span className="text-fg">{workspace.workspaceName}</span>: teammates see which file you are in.
          </span>
          <Button variant="ghost" size="xs" onClick={() => void linkWorkspace(projectId, null)} data-testid="shared-unlink-folder-btn">
            <Link2Off /> Unlink
          </Button>
        </>
      ) : (
        <Button variant="secondary" size="xs" onClick={() => void linkWorkspace(projectId, workspace.workspaceId)} data-testid="shared-link-folder-btn">
          <Link2 /> Link to {workspace.workspaceName}
        </Button>
      )}
    </div>
  );
}

function ProjectDetail(): JSX.Element {
  const { detail, detailLoading, select, createTask, reloadDetail } = useSharedStore();
  const [title, setTitle] = useState("");
  const [showDone, setShowDone] = useState(false);
  const [blocking, setBlocking] = useState<CloudTask | null>(null);
  const [membersOpen, setMembersOpen] = useState(false);

  const groups = useMemo(() => {
    const by = new Map<string, CloudTask[]>();
    for (const t of detail?.tasks ?? []) by.set(t.status, [...(by.get(t.status) ?? []), t]);
    return ORDER.filter((s) => by.has(s)).map((s) => ({ status: s, tasks: by.get(s)! }));
  }, [detail?.tasks]);

  const submit = (): void => {
    const value = title.trim();
    if (!value) return;
    setTitle("");
    void createTask(value);
  };

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="shared-project-detail">
      <div className="flex h-[var(--panel-header-height,2.25rem)] shrink-0 items-center gap-1 border-b border-border-subtle px-1.5">
        <Button variant="ghost" size="icon-sm" aria-label="Back to shared projects" onClick={() => void select(null)} data-testid="shared-back-btn">
          <ArrowLeft />
        </Button>
        <span className="min-w-0 flex-1 truncate text-sm font-medium text-fg" data-testid="shared-project-name">
          {detail?.project.name ?? "Loading…"}
        </span>
        {detail ? <PresenceStack projectId={detail.project.project_id} /> : null}
        <LiveIndicator />
        <SyncBadge />
        <Tooltip content="Members">
          <Button variant="ghost" size="icon-sm" aria-label="Members" onClick={() => setMembersOpen(true)} data-testid="shared-members-btn">
            <Users />
          </Button>
        </Tooltip>
        <Tooltip content="Sync now">
          <Button variant="ghost" size="icon-sm" aria-label="Sync now" onClick={() => void reloadDetail(true)}>
            <RefreshCw />
          </Button>
        </Tooltip>
      </div>

      <form
        className="flex shrink-0 items-center gap-1.5 border-b border-border-subtle p-2"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <Input
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="Add a task…"
          aria-label="New task title"
          maxLength={300}
          data-testid="shared-task-input"
          disabled={!detail || detail.project.status === "archived"}
        />
        <Button type="submit" size="sm" variant="secondary" disabled={!title.trim()} aria-label="Add task" data-testid="shared-task-add-btn">
          <Plus />
        </Button>
      </form>

      <div className="min-h-0 flex-1 overflow-auto px-1.5 py-1">
        {detail ? <HereNow projectId={detail.project.project_id} /> : null}
        {detail ? <LinkFolder projectId={detail.project.project_id} linkedWorkspaceId={detail.project.linkedWorkspaceId} /> : null}
        {detail ? <ShareAgentChanges projectId={detail.project.project_id} /> : null}
        {!detail && detailLoading ? (
          <SkeletonLines lines={5} />
        ) : !detail ? null : detail.tasks.length === 0 ? (
          <EmptyState icon={<CircleDashed />} title="No tasks yet" description="Add the first task above. Teammates see it as soon as it syncs." />
        ) : (
          groups.map(({ status, tasks }) => {
            const meta = STATUS[status] ?? STATUS["backlog"]!;
            const collapsed = (status === "done" || status === "cancelled") && !showDone;
            return (
              <section key={status} className="mb-1.5" aria-label={meta.label}>
                <button
                  type="button"
                  className="flex w-full items-center gap-1.5 px-1.5 py-1 text-label text-fg-subtle hover:text-fg"
                  onClick={() => (status === "done" || status === "cancelled") && setShowDone((v) => !v)}
                >
                  <meta.icon className={cn("size-3.5", meta.tone)} aria-hidden="true" />
                  {meta.label}
                  <span className="tabular-nums">{tasks.length}</span>
                </button>
                {collapsed ? null : (
                  <ul role="list" className="flex flex-col gap-px">
                    {tasks.map((t) => (
                      <TaskRow key={t.task_id} task={t} onBlock={() => setBlocking(t)} />
                    ))}
                  </ul>
                )}
              </section>
            );
          })
        )}
        {detail && detail.failedOperations.length > 0 ? (
          <p className="mx-1.5 mt-2 rounded-md border border-warn/40 bg-warn/10 p-2 text-xs text-fg" role="status" data-testid="shared-failed-ops">
            {detail.failedOperations.length} change{detail.failedOperations.length === 1 ? "" : "s"} could not be applied: {detail.failedOperations[0]!.lastError}
          </p>
        ) : null}
      </div>
      <BlockDialog task={blocking} onClose={() => setBlocking(null)} />
      {detail ? (
        <MembersDialog
          projectId={detail.project.project_id}
          projectName={detail.project.name}
          yourRole={detail.project.your_role}
          open={membersOpen}
          onOpenChange={setMembersOpen}
        />
      ) : null}
    </div>
  );
}

function TaskRow({ task, onBlock }: { task: CloudTask; onBlock: () => void }): JSX.Element {
  const { setStatus, taskAction } = useSharedStore();
  const me = useAccountStore((s) => s.state?.user?.id ?? null);
  const meta = STATUS[task.status] ?? STATUS["backlog"]!;
  const mine = task.assignee_type === "human" && task.assignee_id === me;
  const pending = task.origin === "local";

  return (
    <li
      className="group flex items-center gap-2 rounded-md px-2 py-1.5 transition-ui hover:bg-surface-hover"
      data-testid={`shared-task-${task.task_id}`}
      data-status={task.status}
    >
      <meta.icon className={cn("size-4 shrink-0", meta.tone)} aria-label={meta.label} />
      <span className={cn("size-1.5 shrink-0 rounded-pill", PRIORITY_TONE[task.priority] ?? "bg-fg-subtle")} aria-label={`${task.priority} priority`} />
      <span className={cn("min-w-0 flex-1 truncate text-sm", task.status === "done" || task.status === "cancelled" ? "text-fg-subtle line-through" : "text-fg")}>
        {task.title}
      </span>
      {pending ? (
        <Tooltip content="Waiting to sync">
          <RefreshCw className="size-3 shrink-0 animate-spin-slow text-fg-subtle" aria-label="Waiting to sync" data-testid="shared-task-pending" />
        </Tooltip>
      ) : null}
      {task.assignee_id ? (
        <Tooltip content={mine ? "Assigned to you" : `Assigned to ${task.assignee_type} ${task.assignee_id}`}>
          <span className={cn("shrink-0 rounded-pill px-1.5 text-[10px] font-medium", mine ? "bg-primary/15 text-primary" : "bg-surface-sunken text-fg-muted")}>
            {mine ? "You" : task.assignee_type === "agent" ? "Agent" : "Teammate"}
          </span>
        </Tooltip>
      ) : null}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon-sm" aria-label={`Actions for ${task.title}`} className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100" data-testid={`shared-task-menu-${task.task_id}`}>
            <MoreHorizontal />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-[200px]">
          {task.status !== "done" && task.status !== "cancelled" && !mine ? (
            <DropdownMenuItem onSelect={() => void taskAction(task.task_id, "claim")} data-testid="shared-task-claim">
              <Hand /> Claim and start
            </DropdownMenuItem>
          ) : null}
          {NEXT[task.status]?.includes("done") ? (
            <DropdownMenuItem onSelect={() => void taskAction(task.task_id, "complete")} data-testid="shared-task-complete">
              <CheckCircle2 /> Mark done
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuSeparator />
          <DropdownMenuLabel>Move to</DropdownMenuLabel>
          {(NEXT[task.status] ?? [])
            .filter((s) => s !== "done")
            .map((s) => {
              const m = STATUS[s]!;
              return (
                <DropdownMenuItem
                  key={s}
                  onSelect={() => (s === "blocked" ? onBlock() : void setStatus(task.task_id, s))}
                  data-testid={`shared-task-move-${s}`}
                >
                  <m.icon className={m.tone} /> {m.label}
                </DropdownMenuItem>
              );
            })}
        </DropdownMenuContent>
      </DropdownMenu>
    </li>
  );
}

function BlockDialog({ task, onClose }: { task: CloudTask | null; onClose: () => void }): JSX.Element {
  const setStatus = useSharedStore((s) => s.setStatus);
  const [reason, setReason] = useState("");
  useEffect(() => setReason(""), [task?.task_id]);
  return (
    <Dialog open={task !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent size="sm" aria-describedby="block-desc">
        <DialogHeader>
          <DialogTitle>Mark as blocked</DialogTitle>
          <DialogDescription id="block-desc">Tell your team what this task is waiting on.</DialogDescription>
        </DialogHeader>
        <DialogBody>
          <Label htmlFor="block-reason">Reason</Label>
          <Textarea id="block-reason" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={1000} rows={3} data-testid="shared-block-reason" />
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            disabled={!reason.trim()}
            onClick={() => {
              if (task) void setStatus(task.task_id, "blocked", reason.trim());
              onClose();
            }}
            data-testid="shared-block-confirm"
          >
            Mark blocked
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function CreateProjectDialog(): JSX.Element {
  const { createDialogOpen, createLinksFolder, setCreateDialogOpen, createProject, projects } = useSharedStore();
  const workspace = useWorkspaceStore((s) => s.workspace);
  // The open folder, offered for linking when no project is linked to it yet.
  const linkable = workspace && !projects.some((p) => p.linkedWorkspaceId === workspace.workspaceId) ? workspace : null;
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [linkFolder, setLinkFolder] = useState(true);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (createDialogOpen) {
      setName("");
      setDescription("");
      setLinkFolder(createLinksFolder);
    }
  }, [createDialogOpen, createLinksFolder]);
  return (
    <Dialog open={createDialogOpen} onOpenChange={setCreateDialogOpen}>
      <DialogContent size="sm" aria-describedby="new-project-desc" data-testid="shared-new-project-dialog">
        <DialogHeader>
          <DialogTitle>New shared project</DialogTitle>
          <DialogDescription id="new-project-desc">Teammates you add can see its tasks, activity and agents.</DialogDescription>
        </DialogHeader>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!name.trim()) return;
            setBusy(true);
            void createProject(name.trim(), description.trim() || undefined, linkable && linkFolder ? linkable.workspaceId : undefined).finally(() => setBusy(false));
          }}
        >
          <DialogBody className="flex flex-col gap-3">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="new-project-name">Name</Label>
              <Input id="new-project-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={120} autoFocus data-testid="shared-new-project-name" />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="new-project-description">Description</Label>
              <Textarea id="new-project-description" value={description} onChange={(e) => setDescription(e.target.value)} maxLength={2000} rows={3} />
            </div>
            {linkable ? (
              <div className="flex items-start gap-2">
                <Checkbox id="new-project-link" checked={linkFolder} onCheckedChange={(v) => setLinkFolder(v === true)} className="mt-0.5" data-testid="shared-new-project-link" />
                <Label htmlFor="new-project-link" className="text-[13px] font-normal text-fg">
                  Link the open folder, <span className="font-medium">{linkable.workspaceName}</span>, to this project
                  <span className="block text-[12px] text-fg-muted">Teammates see which file you are in, and agents share their changes.</span>
                </Label>
              </div>
            ) : null}
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => setCreateDialogOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" disabled={!name.trim()} loading={busy} data-testid="shared-new-project-create">
              Create project
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Invitations to shared projects: you join only by accepting (nobody can add you by email). */
function InvitationsSection(): JSX.Element | null {
  const invitations = useInvitationsStore((s) => s.invitations);
  const busy = useInvitationsStore((s) => s.busy);
  const respond = useInvitationsStore((s) => s.respond);
  if (invitations.length === 0) return null;
  return (
    <section aria-labelledby="shared-invitations-title" className="mb-2 flex flex-col gap-1.5 px-1 pt-1" data-testid="shared-invitations">
      <h3 id="shared-invitations-title" className="text-[12px] font-medium text-fg-muted">
        Invitations
      </h3>
      <ul className="flex flex-col gap-1.5" role="list">
        {invitations.map((inv) => (
          <li key={inv.invitationId} className="rounded-md border border-border bg-surface-raised px-3 py-2" data-testid={`shared-invitation-${inv.invitationId}`}>
            <p className="text-[13px] text-fg">
              <span className="font-medium">{inv.invitedByName}</span> invited you to <span className="font-medium">{inv.projectName}</span>
            </p>
            <p className="text-[12px] text-fg-muted">You would join as {inv.role}. Nothing changes until you accept.</p>
            <div className="mt-1.5 flex gap-1.5">
              <Button
                size="xs"
                variant="primary"
                loading={busy[inv.invitationId] === "accept"}
                disabled={!!busy[inv.invitationId]}
                onClick={() => void respond(inv.invitationId, true)}
                data-testid="shared-invitation-accept"
              >
                <Check /> Accept
              </Button>
              <Button
                size="xs"
                variant="ghost"
                loading={busy[inv.invitationId] === "decline"}
                disabled={!!busy[inv.invitationId]}
                onClick={() => void respond(inv.invitationId, false)}
                data-testid="shared-invitation-decline"
              >
                <XCircle /> Decline
              </Button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
