import { useEffect } from "react";
import type { IpcEventPayload } from "@conflux/ipc";
import { toast } from "../components/ui/toaster";
import { useAccountStore } from "../account/accountStore";
import { useLinkedProjectId } from "../shared/presence";
import { useWorkbenchStore } from "../workbench/workbenchStore";
import { useProjectFiles } from "./projectFilesStore";
import { authorName, importResultText, publishedToastText } from "./projectFilesModel";
import { showTeamToast } from "./teamToasts";

/**
 * Project files from a teammate, app-wide: keeps the store on the linked project, feeds it the
 * progress events, and when a teammate shares (or updates) their files says so once:
 * "Bob updated the project files." with Sync / Get files and View.
 */
export function useProjectFilesFeed(): void {
  const linked = useLinkedProjectId();
  const signedIn = useAccountStore((s) => s.state?.status === "signed_in");
  useEffect(() => {
    useProjectFiles.getState().setProject(signedIn ? linked : null);
  }, [linked, signedIn]);
  useEffect(() => {
    const offProgress = window.conflux.events.onSnapshotProgress((p) => useProjectFiles.getState().onProgress(p));
    const offTeam = window.conflux.events.onTeamChanged((payload) => {
      void handleSnapshotsPublished(payload).catch(() => undefined);
    });
    // An agent on this device copied a teammate's project files: the section shows it.
    const offAgent = window.conflux.events.onAgentEvent((payload) => {
      if (importedByAgent(payload.data)) void useProjectFiles.getState().load();
    });
    return () => {
      offProgress();
      offTeam();
      offAgent();
    };
  }, []);
}

/** The `team.changes` note an agent's `sync_project_from_teammate` ends with. */
export function importedByAgent(data: { type: string; changesetId?: string | null; direction?: string; message?: string }): boolean {
  return data.type === "team.changes" && data.direction === "received" && !!data.changesetId?.startsWith("snp_") && !!data.message?.startsWith("Copied ");
}

/** A teammate's `snapshot.published` reached this window: refresh, then one toast per snapshot. */
export async function handleSnapshotsPublished(payload: Pick<IpcEventPayload<"team:changed">, "projectId" | "snapshots">): Promise<void> {
  const store = useProjectFiles.getState();
  if (!payload.snapshots?.length || payload.projectId !== store.projectId) return;
  const me = useAccountStore.getState().state?.user?.id ?? null;
  const theirs = payload.snapshots.filter((s) => s.authorUserId !== me);
  const before = store.listing;
  await store.load();
  const listing = useProjectFiles.getState().listing;
  for (const s of theirs) {
    const row = listing?.teammates.find((t) => t.snapshotId === s.snapshotId);
    if (!row) continue;
    const name = authorName(row);
    const firstTime = !before?.teammates.some((t) => t.author.userId === s.authorUserId);
    showTeamToast({
      key: `snapshot:${s.snapshotId}`,
      tone: "info",
      title: publishedToastText(name, firstTime),
      body: `${row.fileCount} file${row.fileCount === 1 ? "" : "s"}. Copy them into this folder exactly, without overwriting your work.`,
      actions: [
        { label: row.synced ? "Sync" : "Get files", onClick: () => void getFiles(row.snapshotId, name), testId: "project-files-toast-sync" },
        { label: "View", onClick: () => useWorkbenchStore.getState().showSidebarView("team"), testId: "project-files-toast-view" },
      ],
    });
  }
}

/** "Get files" / "Sync": copies a teammate's files here and says what happened. */
export async function getFiles(snapshotId: string, name: string, confirmExecSensitive = false): Promise<void> {
  const result = await useProjectFiles.getState().importFrom(snapshotId, confirmExecSensitive);
  if (!result.ok) {
    toast.error(`Could not get ${name}'s project files`, { description: result.error });
    return;
  }
  const text = importResultText(result.data.summary, name);
  const attention = text.tone === "warn";
  (attention ? toast.warning : toast.success)(text.title, {
    ...(text.body ? { description: text.body } : {}),
    ...(attention ? { action: { label: "Review", onClick: () => useProjectFiles.getState().openDialog(snapshotId) } } : {}),
  });
  if (attention) useProjectFiles.getState().openDialog(snapshotId);
}
