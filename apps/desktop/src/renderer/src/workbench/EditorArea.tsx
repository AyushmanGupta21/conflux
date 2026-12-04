import * as React from "react";
import { lazy, Suspense, useEffect, useRef } from "react";
import { Search, Command, Bot, Terminal } from "lucide-react";
import { Kbd } from "../components/ui/kbd";
import { Skeleton } from "../components/ui/skeleton";
import { Mark } from "../components/brand/Logo";
import { useEditorStore } from "../editor/editorStore";
import { useUnsavedPathsReporter } from "../editor/unsavedPaths";
import { useTeamToastFeed } from "../team/teamToasts";
import { ChangesDialogHost } from "../team/changesDialogHost";
import { useAutoReceiveWatcher } from "../team/autoReceive";
import { useProjectFilesFeed } from "../team/projectFilesFeed";
import { useWorkbenchStore } from "./workbenchStore";
import { SessionsHome } from "../sessions/SessionsHome";
import { AgentsMap } from "../agentsMap/AgentsMap";
import { PeoplePage } from "../people/PeoplePage";
import { ErrorBoundary } from "../components/ErrorBoundary";

const EditorContainer = lazy(() => import("../editor/EditorContainer").then((m) => ({ default: m.EditorContainer })));

/**
 * Editor group. Monaco is code-split; while no tab is open a quiet hint surface
 * with the most useful shortcuts is shown over the (always mounted) container so
 * persisted tabs can still be restored. The Sessions home and the agents map are shown over
 * the same container, so opening or leaving them never remounts the editors.
 */
export function EditorArea({ workspaceId }: { workspaceId: string }): JSX.Element {
  const tabCount = useEditorStore((s) => s.tabs.length);
  const hydrated = useEditorStore((s) => s.hydrated && s.workspaceId === workspaceId);
  const sessionsOpen = useWorkbenchStore((s) => s.sessionsOpen);
  const agentsMapOpen = useWorkbenchStore((s) => s.agentsMapOpen);
  const peopleOpen = useWorkbenchStore((s) => s.peopleOpen);
  // Teammates' changes are never written under a tab with unsaved edits (the core is told which),
  // and this device's agent events feed the team toasts.
  useUnsavedPathsReporter();
  useTeamToastFeed();
  // Teammates' finished changes: ask once per project, then receive automatically or offer Apply.
  useAutoReceiveWatcher();
  // Teammates' shared project files: progress, and a toast when one shares or updates theirs.
  useProjectFilesFeed();

  // Bind the editor store to this workspace now, not when the code-split editor chunk
  // finishes loading: files opened from the explorer in the meantime must not be dropped.
  useEffect(() => {
    void useEditorStore.getState().hydrate(workspaceId);
  }, [workspaceId]);

  // The Sessions home opens with a folder only when no file tab was restored (once per folder),
  // and not over the People page (it may be the page the folder was opened from).
  const autoOpenedFor = useRef<string | null>(null);
  useEffect(() => {
    if (!hydrated || autoOpenedFor.current === workspaceId) return;
    autoOpenedFor.current = workspaceId;
    if (useEditorStore.getState().tabs.length === 0 && !useWorkbenchStore.getState().agentsMapOpen && !useWorkbenchStore.getState().peopleOpen) useWorkbenchStore.getState().setSessionsOpen(true);
  }, [hydrated, workspaceId]);

  // Opening or switching to a file (explorer, quick open, search, follow) shows the editors again.
  useEffect(
    () =>
      useEditorStore.subscribe((state, prev) => {
        if (!state.hydrated || state.workspaceId !== prev.workspaceId) return;
        if (state.recentFiles !== prev.recentFiles || (state.activeRelativePath !== prev.activeRelativePath && state.activeRelativePath !== null)) {
          useWorkbenchStore.getState().setSessionsOpen(false);
          useWorkbenchStore.getState().setAgentsMapOpen(false);
          useWorkbenchStore.getState().setPeopleOpen(false);
        }
      }),
    [],
  );

  return (
    <div className="relative h-full min-h-0 bg-surface-editor" data-editor-column>
      {/* Its own stacking context, so Monaco's layers never show through the Sessions home. */}
      <div className="isolate h-full min-h-0">
        <Suspense
          fallback={
            <div className="flex h-full flex-col gap-2 p-3" role="status" aria-label="Loading editor">
              <Skeleton className="h-7 w-48" />
              <Skeleton className="h-3 w-2/3" />
              <Skeleton className="h-3 w-1/2" />
              <Skeleton className="h-3 w-3/5" />
            </div>
          }
        >
          <EditorContainer key={workspaceId} workspaceId={workspaceId} />
        </Suspense>
      </div>
      {/* "Compare" from the editor's conflict cards and the team toasts. */}
      <ChangesDialogHost />

      {sessionsOpen ? (
        <ErrorBoundary region="Sessions">
          <SessionsHome workspaceId={workspaceId} />
        </ErrorBoundary>
      ) : null}

      {agentsMapOpen ? (
        <ErrorBoundary region="Agents map">
          <AgentsMap workspaceId={workspaceId} />
        </ErrorBoundary>
      ) : null}

      {peopleOpen ? (
        <ErrorBoundary region="People">
          <PeoplePage />
        </ErrorBoundary>
      ) : null}

      {tabCount === 0 && !sessionsOpen && !agentsMapOpen && !peopleOpen ? (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center" data-testid="editor-empty-hints">
          <div className="flex flex-col items-center gap-5 animate-fade-in">
            <Mark size={64} strokeWidth={1.6} className="opacity-50" />
            <dl className="grid grid-cols-[auto_auto] items-center gap-x-6 gap-y-2 text-sm text-fg-subtle">
              <dt className="flex items-center gap-2">
                <Search className="size-3.5" aria-hidden="true" /> Go to file
              </dt>
              <dd className="justify-self-end">
                <Kbd>Ctrl+P</Kbd>
              </dd>
              <dt className="flex items-center gap-2">
                <Command className="size-3.5" aria-hidden="true" /> Command palette
              </dt>
              <dd className="justify-self-end">
                <Kbd>Ctrl+Shift+P</Kbd>
              </dd>
              <dt className="flex items-center gap-2">
                <Bot className="size-3.5" aria-hidden="true" /> Agent panel
              </dt>
              <dd className="justify-self-end">
                <Kbd>Ctrl+Shift+B</Kbd>
              </dd>
              <dt className="flex items-center gap-2">
                <Terminal className="size-3.5" aria-hidden="true" /> Terminal
              </dt>
              <dd className="justify-self-end">
                <Kbd>Ctrl+`</Kbd>
              </dd>
            </dl>
          </div>
        </div>
      ) : null}
    </div>
  );
}
