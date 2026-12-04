import { useEffect, useRef, useState } from "react";
import { useEditorStore } from "./editorStore";
import { EditorTabs } from "./EditorTabs";
import { EditorPane } from "./EditorPane";
import { AlertTriangle, RefreshCw } from "lucide-react";
import { Button } from "../components/ui/button";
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
import { useCollabStatus } from "./collabStatus";
import { normalizePath, sharedBuffers } from "./sharedBuffers";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "../components/ui/resizable";
import { DocPreview } from "./preview/DocPreview";
import { previewKindFor, usePreviewStore } from "./preview/previewStore";

interface Props {
  workspaceId: string;
}

export function EditorContainer({ workspaceId }: Props): JSX.Element {
  const hydrated = useEditorStore((state) => state.hydrated);
  const activeRelativePath = useEditorStore((state) => state.activeRelativePath);
  const activeCursor = useEditorStore((state) => state.activeCursor);
  const activeSelection = useEditorStore((state) => state.activeSelection);
  const tabs = useEditorStore((state) => state.tabs);
  const recentFiles = useEditorStore((state) => state.recentFiles);
  const save = useEditorStore((state) => state.save);
  const reloadFromDisk = useEditorStore((state) => state.reloadFromDisk);
  const dismissExternalConflict = useEditorStore((state) => state.dismissExternalConflict);
  const replaceSharedWithDisk = useEditorStore((state) => state.replaceSharedWithDisk);
  const activeTab = tabs.find((tab) => tab.relativePath === activeRelativePath);
  const activeShared = useCollabStatus((s) => (activeRelativePath ? s.byPath[normalizePath(activeRelativePath)] : undefined));
  const previewPath = usePreviewStore((state) => state.path);
  const [confirmDisk, setConfirmDisk] = useState(false);
  const [usingDisk, setUsingDisk] = useState(false);

  const replaceWithDisk = async (relativePath: string): Promise<void> => {
    setUsingDisk(true);
    try {
      const result = await replaceSharedWithDisk(relativePath);
      if (result.ok) toast.success(result.message);
      else toast.error(result.message);
    } finally {
      setUsingDisk(false);
    }
  };

  // The store is bound to the workspace (and its tabs restored) by EditorArea, which is not
  // code-split, so a file opened before this Monaco chunk loads is never dropped.
  useEffect(() => {
    void useEditorStore.getState().hydrate(workspaceId);
  }, [workspaceId]);

  // Live filesystem updates — reload clean tabs silently, flag dirty ones as conflicted.
  useEffect(() => {
    return window.conflux.events.onWorkspaceFileChanged((event) => {
      useEditorStore.getState().handleExternalFileEvent(event.relativePath.replace(/\\/g, "/"), event.kind);
    });
  }, []);

  // Persist open tabs / active file / cursor. Structural changes (tabs opened, closed,
  // reordered, pinned, or the active tab switched) save immediately so quitting right
  // after opening a file never loses it; cursor/selection moves are debounced.
  const tabsSignature = tabs.map((tab) => `${tab.relativePath}:${tab.pinned ? 1 : 0}`).join("|");
  const lastSavedStructure = useRef<string | null>(null);
  useEffect(() => {
    if (!hydrated) return;
    const structure = `${tabsSignature}#${activeRelativePath ?? ""}#${recentFiles.join("|")}`;
    const save = (): void => {
      lastSavedStructure.current = structure;
      void window.conflux.editor.saveState({
        workspaceId,
        state: {
          openTabs: tabs.map((tab) => ({ relativePath: tab.relativePath, pinned: tab.pinned })),
          activeRelativePath,
          activeCursor,
          activeSelection,
          recentRelativePaths: recentFiles,
        },
      });
    };
    if (structure !== lastSavedStructure.current) {
      save();
      return undefined;
    }
    const timer = setTimeout(save, 500);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceId, hydrated, tabsSignature, activeRelativePath, activeCursor, activeSelection, recentFiles]);

  // The preview follows the active file while it is a previewable one (VS Code's side
  // preview); it closes with its file's tab.
  useEffect(() => {
    const current = usePreviewStore.getState().path;
    if (current && activeRelativePath && activeRelativePath !== current && previewKindFor(activeRelativePath)) {
      usePreviewStore.getState().open(activeRelativePath);
    }
  }, [activeRelativePath]);
  useEffect(() => {
    if (previewPath && hydrated && !tabs.some((tab) => tab.relativePath === previewPath)) usePreviewStore.getState().close();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabsSignature, previewPath, hydrated]);

  return (
    <div className="editor-container">
      <ResizablePanelGroup orientation="horizontal" id="editor-preview-split">
        <ResizablePanel id="editor-main" minSize={240}>
          <div className="flex h-full min-h-0 min-w-0 flex-col">
            <EditorTabs />

            {activeTab?.hasExternalConflict &&
              (sharedBuffers.has(normalizePath(activeTab.relativePath)) && activeTab.isDirty ? (
                // A shared buffer: its unsaved text is the shared document (often teammates' live
                // edits). Reloading would replace it for everyone, so it is not offered here.
                <div
                  className="editor-conflict-banner flex items-center gap-2 border-b border-warn/40 bg-warn-bg px-3 py-1.5 text-xs text-fg animate-slide-down"
                  role="alert"
                  data-testid="editor-shared-disk-differs"
                >
                  <AlertTriangle className="size-3.5 shrink-0 text-warn" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate">The file on disk differs from the shared version, which has your team's live edits.</span>
                  <Button variant="secondary" size="xs" onClick={() => dismissExternalConflict(activeTab.relativePath)}>
                    Keep shared version
                  </Button>
                  <Button variant="secondary" size="xs" onClick={() => void save(activeTab.relativePath)}>
                    Save shared version to disk
                  </Button>
                  <Button
                    variant="secondary"
                    size="xs"
                    disabled={usingDisk || !activeShared?.canEdit}
                    title={activeShared?.canEdit ? undefined : "You can only view this shared file."}
                    onClick={() => setConfirmDisk(true)}
                    data-testid="editor-shared-use-disk"
                  >
                    {usingDisk ? "Updating…" : "Use the file on disk for everyone"}
                  </Button>
                  <AlertDialog open={confirmDisk} onOpenChange={setConfirmDisk}>
                    <AlertDialogContent data-testid="editor-shared-use-disk-confirm">
                      <AlertDialogTitle>Use the file on disk for everyone?</AlertDialogTitle>
                      <AlertDialogDescription>
                        The shared version of {activeTab.relativePath} is replaced with the file as it is on your disk, for everyone editing it. Live
                        edits in the shared version that are not on your disk are lost.
                      </AlertDialogDescription>
                      <AlertDialogFooter>
                        <AlertDialogCancel>Cancel</AlertDialogCancel>
                        <AlertDialogAction destructive onClick={() => void replaceWithDisk(activeTab.relativePath)}>
                          Use the file on disk
                        </AlertDialogAction>
                      </AlertDialogFooter>
                    </AlertDialogContent>
                  </AlertDialog>
                </div>
              ) : (
                <div className="editor-conflict-banner flex items-center gap-2 border-b border-warn/40 bg-warn-bg px-3 py-1.5 text-xs text-fg animate-slide-down" role="alert">
                  <AlertTriangle className="size-3.5 shrink-0 text-warn" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate">This file changed on disk{activeTab.isDirty ? " and you have unsaved edits" : ""}.</span>
                  <Button variant="secondary" size="xs" onClick={() => void reloadFromDisk(activeTab.relativePath)}>
                    <RefreshCw /> Reload from disk
                  </Button>
                  {activeTab.isDirty && (
                    <Button variant="danger" size="xs" onClick={() => void save(activeTab.relativePath)}>
                      Overwrite with my changes
                    </Button>
                  )}
                </div>
              ))}

            <EditorPane />
          </div>
        </ResizablePanel>
        {previewPath ? <ResizableHandle id="sash-editor-preview" /> : null}
        {previewPath ? (
          <ResizablePanel id="editor-preview" defaultSize="50%" minSize={200}>
            <DocPreview relativePath={previewPath} />
          </ResizablePanel>
        ) : null}
      </ResizablePanelGroup>
    </div>
  );
}
