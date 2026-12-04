import * as React from "react";
import { useEffect, useMemo, useRef } from "react";
import type { CloudPresenceMember } from "@conflux/ipc";
import { cn } from "../lib/cn";
import { PersonAvatar } from "../components/ui/avatar";
import { Tooltip } from "../components/ui/tooltip";
import { useAccountStore } from "../account/accountStore";
import { useEditorStore } from "../editor/editorStore";
import { useWorkspaceStore } from "../workbench/workspaceStore";
import { useSharedStore } from "./sharedStore";
import { useFollowStore } from "./followStore";
import { teammateHue, teammateJoinRank, useTeammateHueVersion } from "./teammateColor";

/**
 * Presence UI (TASK-PRESENCE-003/008). Presence is per connection; the UI collapses a
 * teammate's devices into one person and never shows yourself as a "teammate".
 */
export function useTeammates(projectId: string | null | undefined): CloudPresenceMember[] {
  const members = useSharedStore((s) => (projectId ? s.presence[projectId] : undefined));
  const me = useAccountStore((s) => s.state?.user?.id ?? null);
  return useMemo(() => {
    const byUser = new Map<string, CloudPresenceMember>();
    for (const m of members ?? []) {
      if (m.user_id === me) continue;
      const prev = byUser.get(m.user_id);
      // Prefer the most recently active device.
      if (!prev || m.last_seen > prev.last_seen) byUser.set(m.user_id, m);
    }
    return [...byUser.values()].sort((a, b) => a.display_name.localeCompare(b.display_name));
  }, [members, me]);
}

/** The shared project linked to the folder open in this window, if any. */
export function useLinkedProjectId(): string | null {
  const workspaceId = useWorkspaceStore((s) => s.workspace?.workspaceId ?? null);
  const projects = useSharedStore((s) => s.projects);
  if (!workspaceId) return null;
  return projects.find((p) => p.linkedWorkspaceId === workspaceId)?.project_id ?? null;
}

const STATUS_TO_PRESENCE = { active: "online", idle: "away", away: "away" } as const;

/** A teammate's avatar, in their colour: click to follow them (again to stop). */
function FollowAvatar({ member: m }: { member: CloudPresenceMember }): JSX.Element {
  const following = useFollowStore((s) => s.following === m.user_id);
  const toggle = useFollowStore((s) => s.toggle);
  const where = m.active_file ? ` · ${m.active_file}` : "";
  return (
    <Tooltip content={following ? `Following ${m.display_name}${where} · click to stop` : `Follow ${m.display_name}${where}`}>
      <button
        type="button"
        className={cn("presence-follow-btn relative flex rounded-pill", `remote-hue-${teammateHue(m.user_id)}`)}
        aria-pressed={following}
        aria-label={following ? `Stop following ${m.display_name}` : `Follow ${m.display_name}`}
        onClick={() => toggle(m.user_id)}
        data-testid={`presence-avatar-${m.user_id}`}
        data-presence={m.status}
      >
        <PersonAvatar name={m.display_name} hue={teammateHue(m.user_id)} size={20} ring />
        {/* Only a teammate who stepped away gets a dot; being here is the normal state. */}
        {STATUS_TO_PRESENCE[m.status] === "away" ? (
          <span role="img" aria-label="away" className="absolute -bottom-px -right-px size-2 rounded-pill border border-surface-base bg-warn" />
        ) : null}
      </button>
    </Tooltip>
  );
}

export function PresenceStack({ projectId, max = 4 }: { projectId: string; max?: number }): JSX.Element | null {
  const unordered = useTeammates(projectId);
  useTeammateHueVersion();
  if (unordered.length === 0) return null;
  // Join order, as their colours (G11); people the member list does not know yet go last.
  const teammates = [...unordered].sort((a, b) => teammateJoinRank(a.user_id) - teammateJoinRank(b.user_id));
  const shown = teammates.slice(0, max);
  return (
    <div className="flex items-center -space-x-1.5" data-testid="presence-stack" aria-label={`${teammates.length} teammate${teammates.length === 1 ? "" : "s"} here`}>
      {shown.map((m) => (
        <FollowAvatar key={m.user_id} member={m} />
      ))}
      {teammates.length > max ? (
        <span className="ml-2 text-xs text-fg-subtle">+{teammates.length - max}</span>
      ) : null}
    </div>
  );
}

/** "Here now" list for the project panel. */
export function HereNow({ projectId }: { projectId: string }): JSX.Element | null {
  const teammates = useTeammates(projectId);
  if (teammates.length === 0) return null;
  return (
    <section className="mx-1.5 mb-2 rounded-md border border-border-subtle bg-surface-raised/60 p-2" aria-label="Here now" data-testid="presence-here-now">
      <span className="text-label text-fg-subtle">Here now</span>
      <ul className="mt-1 flex flex-col gap-1">
        {teammates.map((m) => (
          <li key={m.user_id} className="flex items-center gap-2 text-xs" data-testid={`presence-member-${m.user_id}`}>
            <FollowAvatar member={m} />
            <span className="text-fg">{m.display_name}</span>
            <span className="min-w-0 flex-1 truncate text-fg-subtle">{m.active_file ? `in ${m.active_file}` : m.status === "active" ? "browsing" : m.status}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Small marker on an editor tab: who else has this file open (PRESENCE-003/008). */
export function TeammatesOnFile({ relativePath }: { relativePath: string }): JSX.Element | null {
  const projectId = useLinkedProjectId();
  const teammates = useTeammates(projectId);
  const here = teammates.filter((m) => m.active_file === relativePath);
  if (here.length === 0) return null;
  return (
    <Tooltip content={`${here.map((m) => m.display_name).join(", ")} ${here.length === 1 ? "is" : "are"} here`}>
      <span className="flex shrink-0 -space-x-1" data-testid="tab-presence">
        {here.slice(0, 2).map((m) => (
          <PersonAvatar key={m.user_id} name={m.display_name} hue={teammateHue(m.user_id)} size={16} ring />
        ))}
      </span>
    </Tooltip>
  );
}

/**
 * Reports this window's presence for the linked shared project: which file is active
 * (project-relative path) and whether the window is in use. Mount once.
 */
export function usePresenceReporter(): void {
  const projectId = useLinkedProjectId();
  const activeFile = useEditorStore((s) => s.activeRelativePath);
  const cursor = useEditorStore((s) => s.activeCursor);
  const signedIn = useAccountStore((s) => s.state?.status === "signed_in");
  const visible = useRef(typeof document === "undefined" ? true : document.visibilityState === "visible");
  const cursorRef = useRef<{ line: number; column: number } | null>(null);
  cursorRef.current = cursor ? { line: cursor.lineNumber, column: cursor.column } : null;

  // Cursor moves are cheap to send: the main process and server throttle to 10 Hz.
  useEffect(() => {
    if (!projectId || !signedIn || !cursorRef.current) return;
    void window.conflux.cloud.updatePresence({ projectId, status: "active", activeFile: activeFile ? activeFile.replace(/\\/g, "/") : null, cursor: cursorRef.current });
  }, [cursor?.lineNumber, cursor?.column]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (projectId && signedIn) void window.conflux.cloud.getProject({ projectId, watch: true });
  }, [projectId, signedIn]);

  useEffect(() => {
    if (!projectId || !signedIn) return;
    const send = (): void => {
      void window.conflux.cloud.updatePresence({
        projectId,
        status: visible.current ? "active" : "idle",
        activeFile: activeFile ? activeFile.replace(/\\/g, "/") : null,
        cursor: cursorRef.current,
      });
    };
    send();
    const onVisibility = (): void => {
      visible.current = document.visibilityState === "visible";
      send();
    };
    document.addEventListener("visibilitychange", onVisibility);
    // Keep last_seen fresh while idle in the same file.
    const keepAlive = window.setInterval(send, 30_000);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.clearInterval(keepAlive);
    };
  }, [projectId, activeFile, signedIn]);
}
