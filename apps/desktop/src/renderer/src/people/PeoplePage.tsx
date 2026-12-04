import * as React from "react";
import { useEffect, useMemo, useState } from "react";
import { CloudOff, FolderOpen, Link2, LogIn, Plus, RefreshCw, UserPlus, X } from "lucide-react";
import type { CloudPresenceMember } from "@conflux/ipc";
import { cn } from "../lib/cn";
import { Button } from "../components/ui/button";
import { Tooltip } from "../components/ui/tooltip";
import { Skeleton } from "../components/ui/skeleton";
import { initialsOf } from "../components/ui/avatar";
import { useAccountStore } from "../account/accountStore";
import { useSharedStore } from "../shared/sharedStore";
import { useLinkedProjectId } from "../shared/presence";
import { useFollowStore } from "../shared/followStore";
import { MembersDialog } from "../shared/MembersDialog";
import { useTeamModel } from "../team/useTeam";
import { useTeamStore } from "../team/teamStore";
import { useWorkbenchStore } from "../workbench/workbenchStore";
import { useWorkspaceStore } from "../workbench/workspaceStore";
import { EMPTY_MEMBERS, useMembersStore } from "./membersStore";
import {
  INVITE_MIN_ROLE,
  PRESENCE_LABEL,
  buildPeopleRows,
  canManageMembers,
  peoplePageState,
  roleLabel,
  type PeoplePageState,
  type PersonAgent,
  type PersonRow,
  type PresenceState,
} from "./peopleModel";

const NO_PRESENCE: CloudPresenceMember[] = [];

/** Colour changes only (no movement), and none at all for reduced motion. */
const COLOR_TRANSITION = "transition-colors duration-[var(--duration-quick)] ease-[var(--ease-standard)] motion-reduce:transition-none";

const PRESENCE_DOT: Record<PresenceState, string> = { online: "bg-success", away: "bg-warn", offline: "bg-fg-disabled" };

const AGENT_DOT: Record<PersonAgent["state"], string> = {
  working: "bg-live",
  waiting: "bg-info",
  blocked: "bg-warn",
  idle: "bg-neutral",
  offline: "bg-fg-disabled",
};

/** Fixed row height: presence and agent changes never move the list. */
const ROW_HEIGHT = "min-h-[76px]";

function PersonAvatar({ row }: { row: PersonRow }): JSX.Element {
  return (
    <span className={cn("relative inline-flex shrink-0", `remote-hue-${row.hue}`)}>
      <span
        aria-hidden="true"
        className="inline-flex size-9 items-center justify-center rounded-pill border border-[var(--remote-color)] text-[12px] font-semibold leading-none text-fg"
        style={{ backgroundColor: "color-mix(in srgb, var(--remote-color) 22%, var(--surface-raised))" }}
      >
        {initialsOf(row.name)}
      </span>
      <span
        aria-hidden="true"
        className={cn("absolute -bottom-px -right-px size-2.5 rounded-pill ring-2 ring-[var(--surface-raised)]", PRESENCE_DOT[row.presence], COLOR_TRANSITION)}
      />
    </span>
  );
}

function PersonRowView({ row, canFollow }: { row: PersonRow; canFollow: boolean }): JSX.Element {
  const following = useFollowStore((s) => s.following === row.userId);
  const toggleFollow = useFollowStore((s) => s.toggle);
  const working = row.agents.filter((a) => a.state !== "idle");
  return (
    <li
      data-testid="people-row"
      data-user-id={row.userId}
      data-presence={row.presence}
      data-me={row.isMe ? "true" : undefined}
      aria-label={`${row.name}${row.isMe ? " (you)" : ""}, ${roleLabel(row.role)}, ${PRESENCE_LABEL[row.presence]}. ${row.summary}`}
      className={cn("relative flex items-start gap-3 overflow-hidden rounded-[8px] border border-border-subtle bg-surface-raised px-4 py-3", ROW_HEIGHT, COLOR_TRANSITION, "hover:border-border")}
    >
      <span aria-hidden="true" className={cn("absolute inset-y-3 left-0 w-[2px] rounded-r-sm bg-[var(--remote-color)]", `remote-hue-${row.hue}`)} />
      <PersonAvatar row={row} />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          <p className="truncate text-[14px] font-semibold leading-tight text-fg-strong" title={row.name}>
            {row.name}
            {row.isMe ? <span className="ml-1.5 text-[12px] font-normal text-fg-muted">(you)</span> : null}
          </p>
          <span className="inline-flex h-5 shrink-0 items-center rounded-pill border border-border px-2 text-[11px] font-medium text-fg-muted" data-testid="people-row-role">
            {roleLabel(row.role)}
          </span>
          <span className="inline-flex shrink-0 items-center gap-1.5 text-[12px] text-fg-muted" data-testid="people-row-presence">
            <span aria-hidden="true" className={cn("size-1.5 rounded-pill", PRESENCE_DOT[row.presence], COLOR_TRANSITION)} />
            {PRESENCE_LABEL[row.presence]}
          </span>
        </div>
        <p className="mt-0.5 truncate text-[12px] text-fg-muted" title={row.email}>
          {row.email}
        </p>
        <p className="mt-1.5 truncate text-[12px] text-fg" data-testid="people-row-summary" title={row.summary}>
          {row.summary}
        </p>
        {working.length > 0 ? (
          <ul className="mt-1.5 flex min-w-0 flex-wrap gap-1.5" aria-label={`${row.name}'s agents`}>
            {working.slice(0, 3).map((a) => (
              <li
                key={a.agentId}
                className="inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-pill border border-border-subtle px-2 py-0.5 text-[11px] text-fg-muted"
                data-testid="people-row-agent"
                title={[a.name, a.stateLabel, a.task, a.file].filter(Boolean).join(" · ")}
              >
                <span aria-hidden="true" className={cn("size-1.5 shrink-0 rounded-pill", AGENT_DOT[a.state], COLOR_TRANSITION)} />
                <span className="shrink-0 text-fg">{a.name}</span>
                <span className="min-w-0 truncate">{a.task ? `· ${a.task}` : `· ${a.stateLabel}`}</span>
              </li>
            ))}
            {working.length > 3 ? <li className="text-[11px] text-fg-muted">+{working.length - 3} more</li> : null}
          </ul>
        ) : null}
      </div>
      {canFollow && !row.isMe && row.presence !== "offline" ? (
        <Button
          variant="ghost"
          size="xs"
          aria-pressed={following}
          aria-label={following ? `Stop following ${row.name}` : `Follow ${row.name}`}
          onClick={() => toggleFollow(row.userId)}
          data-testid="people-row-follow"
          className="shrink-0 focus-visible:shadow-[var(--focus-ring)]"
        >
          {following ? "Following" : "Follow"}
        </Button>
      ) : null}
    </li>
  );
}

function SkeletonRow(): JSX.Element {
  return (
    <li className={cn("flex items-start gap-3 rounded-[8px] border border-border-subtle bg-surface-raised px-4 py-3", ROW_HEIGHT)} aria-hidden="true">
      <Skeleton className="size-9 rounded-pill" />
      <div className="flex flex-1 flex-col gap-2">
        <Skeleton className="h-4 w-1/3" />
        <Skeleton className="h-3 w-1/2" />
      </div>
    </li>
  );
}

/** A centred explanation with the one action that moves the person on. */
function StateMessage({
  state,
  title,
  children,
  action,
  tone = "neutral",
}: {
  state: PeoplePageState;
  title: string;
  children?: React.ReactNode;
  action?: React.ReactNode;
  tone?: "neutral" | "danger" | "warn";
}): JSX.Element {
  return (
    <div
      role={tone === "danger" ? "alert" : "status"}
      data-testid="people-state"
      data-state={state}
      className="mx-auto flex max-w-md flex-col items-center gap-3 pt-16 text-center"
    >
      <p className={cn("text-[15px] text-fg-strong", tone === "danger" && "text-danger", tone === "warn" && "text-warn")}>{title}</p>
      {children ? <div className="text-[13px] text-fg-muted">{children}</div> : null}
      {action ? <div className="flex flex-wrap items-center justify-center gap-2">{action}</div> : null}
    </div>
  );
}

function NotLinked({ workspaceId, workspaceName }: { workspaceId: string; workspaceName: string }): JSX.Element {
  const projects = useSharedStore((s) => s.projects);
  const linkWorkspace = useSharedStore((s) => s.linkWorkspace);
  const [linking, setLinking] = useState<string | null>(null);
  const openCreate = (): void => {
    void useSharedStore.getState().select(null);
    useWorkbenchStore.getState().showSidebarView("shared");
    useSharedStore.getState().setCreateDialogOpen(true, { linkFolder: true });
  };
  return (
    <StateMessage
      state="not-linked"
      title={`${workspaceName} is not linked to a shared project`}
      action={
        projects.length === 0 ? (
          <Button variant="primary" onClick={openCreate} data-testid="people-create-project">
            <Plus aria-hidden="true" /> New shared project
          </Button>
        ) : null
      }
    >
      <p>Link it to a shared project to see who works on it, what their agents are doing, and to invite people.</p>
      {projects.length > 0 ? (
        <ul className="mt-4 flex flex-col gap-1.5 text-left" aria-label="Your shared projects" data-testid="people-link-list">
          {projects.map((p) => (
            <li key={p.project_id} className="flex items-center gap-3 rounded-[8px] border border-border-subtle bg-surface-raised px-3 py-2">
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[13px] text-fg">{p.name}</span>
                <span className="block truncate text-[12px] text-fg-muted">
                  {roleLabel(p.your_role)}
                  {p.linkedWorkspaceId && p.linkedWorkspaceId !== workspaceId ? " · linked to another folder" : ""}
                </span>
              </span>
              <Button
                variant="outline"
                size="sm"
                loading={linking === p.project_id}
                disabled={linking !== null}
                onClick={() => {
                  setLinking(p.project_id);
                  void linkWorkspace(p.project_id, workspaceId).finally(() => setLinking(null));
                }}
                data-testid={`people-link-${p.project_id}`}
                aria-label={`Link ${workspaceName} to ${p.name}`}
              >
                <Link2 aria-hidden="true" /> Link
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
    </StateMessage>
  );
}

/**
 * The People page (design plan phase F), shown over the editor group like the Sessions home:
 * members of the linked shared project, in their colour, with their role, whether they are
 * here, and what they and their agents are working on now. Invite uses the members dialog;
 * the server decides who may add people, the page only mirrors it.
 */
export function PeoplePage(): JSX.Element {
  const workspace = useWorkspaceStore((s) => s.workspace);
  const authState = useAccountStore((s) => s.state);
  const auth = authState?.status ?? null;
  const me = authState?.user?.id ?? null;
  const linkedProjectId = useLinkedProjectId();
  const project = useSharedStore((s) => (linkedProjectId ? (s.projects.find((p) => p.project_id === linkedProjectId) ?? null) : null));
  const projectsLoading = useSharedStore((s) => s.loading && s.projects.length === 0);
  const realtime = useSharedStore((s) => s.realtimeStatus);
  const presence = useSharedStore((s) => (linkedProjectId ? s.presence[linkedProjectId] : undefined)) ?? NO_PRESENCE;
  const entry = useMembersStore((s) => (linkedProjectId ? s.byProject[linkedProjectId] : undefined)) ?? EMPTY_MEMBERS;
  const teamModel = useTeamModel();
  const teamError = useTeamStore((s) => s.error);
  const setPeopleOpen = useWorkbenchStore((s) => s.setPeopleOpen);
  const [membersOpen, setMembersOpen] = useState(false);

  const signedIn = auth === "signed_in";
  const offline = !!authState?.offline || project?.syncState === "offline" || (signedIn && !!linkedProjectId && realtime === "disconnected" && !!entry.error);

  // Read the members whenever the page opens on a project, and again once the live channel is back.
  useEffect(() => {
    if (signedIn && linkedProjectId) void useMembersStore.getState().load(linkedProjectId);
  }, [signedIn, linkedProjectId]);
  useEffect(() => {
    if (signedIn && linkedProjectId && realtime === "live") void useMembersStore.getState().load(linkedProjectId);
  }, [signedIn, linkedProjectId, realtime]);

  const state = peoplePageState({
    hasFolder: !!workspace,
    auth,
    projectsLoading,
    linkedProjectId,
    members: entry.members,
    membersError: entry.error,
    offline,
  });

  const rows = useMemo(
    () =>
      entry.members
        ? buildPeopleRows({ members: entry.members, presence, groups: teamModel?.groups ?? [], me, meOnline: realtime === "live" })
        : [],
    [entry.members, presence, teamModel, me, realtime],
  );

  const yourRole = project?.your_role ?? null;
  const canInvite = canManageMembers(yourRole);
  const inviteReason = canInvite ? null : `Only ${INVITE_MIN_ROLE}s and owners can invite people. Your role is ${roleLabel(yourRole).toLowerCase()}: ask one of them.`;
  const showInvite = state === "ready" || state === "empty";
  const here = rows.filter((r) => !r.isMe && r.presence !== "offline").length;

  const retry = (): void => {
    if (linkedProjectId) void useMembersStore.getState().load(linkedProjectId);
  };

  let body: React.ReactNode;
  switch (state) {
    case "no-folder":
      body = (
        <StateMessage
          state={state}
          title="Open a folder to see its people"
          action={
            <Button variant="primary" onClick={() => void useWorkspaceStore.getState().openFolder()} data-testid="people-open-folder">
              <FolderOpen aria-hidden="true" /> Open folder
            </Button>
          }
        >
          People belong to a shared project. Open the folder you work on, then link it to your team's project.
        </StateMessage>
      );
      break;
    case "checking":
    case "loading":
      body = (
        <ul className="flex flex-col gap-2" role="status" aria-label="Loading people" data-testid="people-state" data-state={state}>
          <SkeletonRow />
          <SkeletonRow />
          <SkeletonRow />
        </ul>
      );
      break;
    case "signed-out":
    case "expired":
      body = (
        <StateMessage
          state={state}
          title={state === "expired" ? "Your session expired" : `${workspace?.workspaceName ?? "This folder"} is not shared with a team yet`}
          action={
            <Button
              variant="primary"
              disabled={auth === "signing_in"}
              onClick={() => useAccountStore.getState().setDialogOpen(true)}
              data-testid="people-sign-in"
            >
              <LogIn aria-hidden="true" /> {state === "expired" ? "Sign in again" : "Sign in"}
            </Button>
          }
        >
          {state === "expired"
            ? "Sign in again to see who is in this project and what they are working on."
            : "Sign in, then link this folder to a shared project to see who works on it and invite people. Local work keeps going without an account."}
        </StateMessage>
      );
      break;
    case "not-linked":
      body = <NotLinked workspaceId={workspace!.workspaceId} workspaceName={workspace!.workspaceName} />;
      break;
    case "error":
      body = (
        <StateMessage
          state={state}
          tone="danger"
          title="People could not be loaded"
          action={
            <Button variant="outline" onClick={retry} data-testid="people-retry">
              <RefreshCw aria-hidden="true" /> Try again
            </Button>
          }
        >
          {entry.error}
        </StateMessage>
      );
      break;
    case "offline":
      body = (
        <StateMessage
          state={state}
          tone="warn"
          title="You are offline"
          action={
            <Button variant="outline" onClick={retry} data-testid="people-retry">
              <RefreshCw aria-hidden="true" /> Try again
            </Button>
          }
        >
          The CONFLUX server cannot be reached, so the project's members are not known yet. Your local work is not affected.
        </StateMessage>
      );
      break;
    case "empty":
    case "ready":
      body = (
        <>
          <ul className="flex flex-col gap-2" aria-label={`Members of ${project?.name ?? "the project"}`} data-testid="people-list">
            {rows.map((row) => (
              <PersonRowView key={row.userId} row={row} canFollow={realtime === "live"} />
            ))}
          </ul>
          {state === "empty" ? (
            <div role="status" data-testid="people-state" data-state={state} className="mt-6 flex flex-col items-start gap-2 text-[13px]">
              <p className="text-fg-strong">No teammates yet</p>
              <p className="text-fg-muted">
                {canInvite ? "Invite someone to work on this project with you and your agents." : inviteReason}
              </p>
            </div>
          ) : (
            <span hidden data-testid="people-state" data-state={state} />
          )}
        </>
      );
      break;
  }

  return (
    <section
      aria-labelledby="people-page-title"
      data-testid="people-page"
      className="@container absolute inset-0 z-[5] flex min-h-0 flex-col overflow-hidden bg-surface-editor animate-fade-in"
      onKeyDown={(e) => {
        if (e.key === "Escape" && !e.defaultPrevented && e.target instanceof HTMLElement && !e.target.closest("[role=dialog],[role=alertdialog],[role=menu],[role=listbox]")) {
          setPeopleOpen(false);
        }
      }}
    >
      <header className="flex shrink-0 flex-wrap items-center gap-2 px-6 pb-3 pt-5 @3xl:px-8">
        <div className="mr-auto min-w-0">
          <h1 id="people-page-title" className="text-[20px] font-semibold tracking-tight text-fg-strong">
            People
          </h1>
          {project ? (
            <p className="truncate text-[12px] text-fg-muted" data-testid="people-project">
              {project.name}
              {showInvite ? ` · ${rows.length} ${rows.length === 1 ? "member" : "members"} · ${here} here now` : ""}
            </p>
          ) : null}
        </div>
        {showInvite && linkedProjectId ? (
          <>
            <Tooltip content="Refresh">
              <Button variant="ghost" size="icon" aria-label="Refresh people" onClick={retry} disabled={entry.loading} data-testid="people-refresh">
                <RefreshCw className={cn(entry.loading && "animate-spin-slow")} />
              </Button>
            </Tooltip>
            <Button
              variant="primary"
              size="md"
              disabled={!canInvite}
              aria-describedby={canInvite ? undefined : "people-invite-reason"}
              onClick={() => setMembersOpen(true)}
              data-testid="people-invite-btn"
            >
              <UserPlus aria-hidden="true" /> Invite
            </Button>
          </>
        ) : null}
        <Tooltip content="Close people" shortcut="Escape">
          <Button variant="ghost" size="icon" aria-label="Close people" onClick={() => setPeopleOpen(false)} data-testid="people-close">
            <X />
          </Button>
        </Tooltip>
      </header>

      {showInvite && !canInvite ? (
        <p id="people-invite-reason" className="mx-6 mb-2 text-[12px] text-fg-muted @3xl:mx-8" data-testid="people-invite-reason">
          {inviteReason}
        </p>
      ) : null}
      {showInvite && entry.invited.length > 0 ? (
        <p className="mx-6 mb-2 text-[12px] text-fg-muted @3xl:mx-8" data-testid="people-invited">
          Invited, waiting for them to accept: {entry.invited.map((m) => m.display_name).join(", ")}
          {canInvite ? (
            <>
              {" · "}
              <button type="button" className="underline-offset-2 hover:underline focus-visible:underline outline-none" onClick={() => setMembersOpen(true)}>
                Manage
              </button>
            </>
          ) : null}
        </p>
      ) : null}
      {showInvite && (offline || entry.error || teamError) ? (
        <div className="mx-6 mb-2 flex flex-col gap-0.5 text-[12px] @3xl:mx-8" role="status" data-testid="people-stale">
          {offline ? (
            <p className="flex items-center gap-1.5 text-warn">
              <CloudOff className="size-3.5" aria-hidden="true" /> Offline: showing the people known when you were last connected.
            </p>
          ) : entry.error ? (
            <p className="text-warn">People could not be refreshed: {entry.error}</p>
          ) : null}
          {teamError ? <p className="text-warn">Team activity could not be refreshed: {teamError}</p> : null}
        </div>
      ) : null}

      <div className="min-h-0 flex-1 overflow-y-auto px-6 pb-8 @3xl:px-8">
        <div className="mx-auto max-w-3xl">{body}</div>
      </div>

      {project && linkedProjectId ? (
        <MembersDialog
          projectId={linkedProjectId}
          projectName={project.name}
          yourRole={yourRole}
          open={membersOpen}
          onOpenChange={(open) => {
            setMembersOpen(open);
            // The dialog changed the list on the server: read it back for the page and the checklist.
            if (!open) void useMembersStore.getState().load(linkedProjectId);
          }}
        />
      ) : null}
    </section>
  );
}
