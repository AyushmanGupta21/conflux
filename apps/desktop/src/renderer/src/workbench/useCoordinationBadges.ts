import { useEffect, useMemo, useState } from "react";
import { useWorkspaceStore } from "./workspaceStore";
import { useTeamModel } from "../team/useTeam";
import { markedFolders, type FileMark } from "../team/teamModel";

/**
 * Attention counts for the activity bar:
 *  - open semantic conflicts (Coordination), re-fetched on every agent event since conflicts
 *    are created during tool calls;
 *  - teammates' agents on a run right now (Team), from the live team model.
 */
export function useCoordinationBadges(): { openConflicts: number; teammateAgentsActive: number } {
  const workspaceId = useWorkspaceStore((s) => s.workspace?.workspaceId ?? null);
  const [openConflicts, setOpenConflicts] = useState(0);
  const team = useTeamModel();

  useEffect(() => {
    if (!workspaceId) {
      setOpenConflicts(0);
      return;
    }
    let cancelled = false;
    const fetchCount = (): void => {
      void window.conflux.conflict.list({ workspaceId, status: "open" }).then((r) => {
        if (!cancelled && r.ok) setOpenConflicts(r.data.conflicts.length);
      });
    };
    fetchCount();
    const unsub = window.conflux.events.onAgentEvent(() => fetchCount());
    return () => {
      cancelled = true;
      unsub();
    };
  }, [workspaceId]);

  const teammateAgentsActive = useMemo(
    () => (team ? team.groups.filter((g) => !g.isMe).reduce((n, g) => n + g.active, 0) : 0),
    [team],
  );

  return { openConflicts, teammateAgentsActive };
}

const NO_MARKS = new Map<string, FileMark[]>();
const NO_FOLDERS = new Set<string>();

/**
 * Agent file decorations for the Explorer: which files an agent has claimed or is on right
 * now (claims from the server, current file from presence), and the folders that contain them.
 */
export function useAgentFileBadges(): { marks: Map<string, FileMark[]>; folders: Set<string> } {
  const team = useTeamModel();
  return useMemo(() => {
    if (!team || team.marks.size === 0) return { marks: NO_MARKS, folders: NO_FOLDERS };
    return { marks: team.marks, folders: markedFolders(team.marks) };
  }, [team]);
}
