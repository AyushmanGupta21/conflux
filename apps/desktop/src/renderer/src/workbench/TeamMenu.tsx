import * as React from "react";
import { Bot, Crosshair, FolderKanban, ListPlus, ListTodo, UsersRound, Workflow } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "../components/ui/dropdown-menu";
import { PersonAvatar } from "../components/ui/avatar";
import { useAccountStore } from "../account/accountStore";
import { useFollowStore } from "../shared/followStore";
import { useLinkedProjectId, useTeammates } from "../shared/presence";
import { teammateHue, teammateJoinRank } from "../shared/teammateColor";
import { usePlanStore } from "../team/planStore";
import { useWorkbenchStore } from "./workbenchStore";

/**
 * The title bar's Team menu (the website's "File Edit View Team"): the plan and the team, a new
 * work item, the people, and following a teammate who is here. Every item is an existing
 * action; nothing here talks to the server by itself.
 */
export function TeamMenu({ triggerClassName }: { triggerClassName: string }): JSX.Element {
  const signedIn = useAccountStore((s) => s.state?.status === "signed_in");
  const linked = useLinkedProjectId();
  const teammates = useTeammates(linked);
  const following = useFollowStore((s) => s.following);
  const followingAgent = useFollowStore((s) => s.followingAgent);
  const toggle = useFollowStore((s) => s.toggle);
  const stop = useFollowStore((s) => s.stop);
  const setAuxView = useWorkbenchStore((s) => s.setAuxView);
  const activate = useWorkbenchStore((s) => s.activate);
  const showSidebarView = useWorkbenchStore((s) => s.showSidebarView);
  const team = signedIn && linked !== null;
  const ordered = [...teammates].sort((a, b) => teammateJoinRank(a.user_id) - teammateJoinRank(b.user_id));

  return (
    <DropdownMenu>
      <DropdownMenuTrigger className={triggerClassName} data-testid="titlebar-team-menu">
        Team
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-[240px]">
        <DropdownMenuItem onSelect={() => setAuxView("team")} data-testid="team-menu-plan">
          <ListTodo /> Plan and Team
        </DropdownMenuItem>
        <DropdownMenuItem
          disabled={!team}
          onSelect={() => {
            setAuxView("team");
            usePlanStore.getState().requestNewWork(true);
          }}
          data-testid="team-menu-new-work"
        >
          <ListPlus /> New Work Item…
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => activate("agents")}>
          <Bot /> Agents
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuSub>
          <DropdownMenuSubTrigger disabled={ordered.length === 0} data-testid="team-menu-follow">
            <Crosshair /> Follow
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="min-w-[200px]">
            {ordered.map((m) => (
              <DropdownMenuCheckboxItem key={m.user_id} checked={following === m.user_id} onCheckedChange={() => toggle(m.user_id)}>
                <PersonAvatar name={m.display_name} hue={teammateHue(m.user_id)} size={16} />
                <span className="truncate">{m.display_name}</span>
              </DropdownMenuCheckboxItem>
            ))}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuItem disabled={!following && !followingAgent} onSelect={() => stop()}>
          Stop Following
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => activate("people")}>
          <UsersRound /> People
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => showSidebarView("team")}>
          <Workflow /> All Agents and Tasks
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => showSidebarView("shared")}>
          <FolderKanban /> Shared Projects
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
