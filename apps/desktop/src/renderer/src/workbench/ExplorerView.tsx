import * as React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  ChevronRight,
  FolderOpen,
  RefreshCw,
  FoldVertical,
  ExternalLink,
  Copy,
  Loader2,
  AlertTriangle,
  FilePlus,
  FolderPlus,
} from "lucide-react";
import { cn } from "../lib/cn";
import { Button } from "../components/ui/button";
import { Tooltip } from "../components/ui/tooltip";
import { EmptyState } from "../components/ui/empty-state";
import { SkeletonRows } from "../components/ui/skeleton";
import { PanelHeader } from "../components/ui/resizable";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "../components/ui/context-menu";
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
import { useWorkspaceStore, selectTreeRows, parentOf, type TreeRow } from "./workspaceStore";
import { dirtyTabsUnder, expectLocalFileChange, useEditorStore } from "../editor/editorStore";
import { useGitStore } from "../git/gitStore";
import { fileIconFor, folderIconFor } from "./fileIcons";
import { useAgentFileBadges } from "./useCoordinationBadges";
import { AgentFileBadge, ArrivedChip } from "../team/AgentFileMarks";
import { useTeamSignals } from "../team/teamSignals";
import { describeMark } from "../team/teamModel";
import {
  absolutePath,
  basename,
  checkDraftName,
  foldersOnTheWay,
  isDraftRow,
  renameSelection,
  rowsWithDraft,
  targetFolder,
  teammateMarkUnder,
  type DraftKind,
  type DraftRow,
  type ExplorerDraft,
} from "./explorerOps";

const ROW_HEIGHT = 22;
const INDENT = 8;

interface DeleteTarget {
  path: string;
  name: string;
  isDirectory: boolean;
}

/**
 * Explorer (docs/ui-ux.md §98 "file tree"): lazy tree over `workspace:listDirectoryLazy`,
 * virtualised with TanStack Virtual (TASK-RENDER-008), WCAG tree keyboard model
 * (TASK-A11Y-005), git-status decoration, and VS Code's file actions: New File / New Folder
 * (header, context menu, empty folder), inline rename (F2) and delete with a confirmation (Del),
 * over the `workspace:createFile | createDirectory | renamePath | deletePath` channels.
 */
export function ExplorerView(): JSX.Element {
  const workspace = useWorkspaceStore((s) => s.workspace);
  const nodes = useWorkspaceStore((s) => s.nodes);
  const expanded = useWorkspaceStore((s) => s.expanded);
  const selectedPath = useWorkspaceStore((s) => s.selectedPath);
  const select = useWorkspaceStore((s) => s.select);
  const toggleDirectory = useWorkspaceStore((s) => s.toggleDirectory);
  const expandDirectory = useWorkspaceStore((s) => s.expandDirectory);
  const collapseDirectory = useWorkspaceStore((s) => s.collapseDirectory);
  const collapseAll = useWorkspaceStore((s) => s.collapseAll);
  const refresh = useWorkspaceStore((s) => s.refresh);
  const openFolder = useWorkspaceStore((s) => s.openFolder);
  const openFile = useEditorStore((s) => s.openFile);
  const activeRelativePath = useEditorStore((s) => s.activeRelativePath);
  const editorTabs = useEditorStore((s) => s.tabs);
  const gitFiles = useGitStore((s) => s.files);
  const { marks: agentMarks, folders: agentFolders } = useAgentFileBadges();
  const arrivedPaths = useTeamSignals((s) => s.arrivals);

  const rows = useMemo(() => selectTreeRows({ nodes, expanded }), [nodes, expanded]);
  const root = nodes[""];

  const [draft, setDraft] = useState<ExplorerDraft | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null);
  const displayRows = useMemo(() => rowsWithDraft(rows, draft), [rows, draft]);
  /** A menu action that moves focus elsewhere (the inline input, the dialog): the menu must not take it back. */
  const keepFocusAfterMenu = useRef(false);

  const gitStatusByPath = useMemo(() => {
    const map = new Map<string, string>();
    for (const f of gitFiles) map.set(f.path.replace(/\\/g, "/"), f.status);
    return map;
  }, [gitFiles]);

  const scrollRef = useRef<HTMLDivElement>(null);
  const [focusedIndex, setFocusedIndex] = useState(0);
  const [isRefreshing, setIsRefreshing] = useState(false);

  const virtualizer = useVirtualizer({
    count: displayRows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 12,
  });

  /** Scrolls a tree row (by path) into view; indices differ from `rows` while the input shows. */
  const scrollToPath = useCallback(
    (path: string) => {
      const index = displayRows.findIndex((r) => r.path === path);
      if (index >= 0) virtualizer.scrollToIndex(index, { align: "auto" });
    },
    [displayRows, virtualizer],
  );

  // Keep the focused row in view and clamp it when rows change.
  useEffect(() => {
    if (rows.length === 0) return;
    if (focusedIndex > rows.length - 1) setFocusedIndex(rows.length - 1);
  }, [rows.length, focusedIndex]);

  // Reveal the active editor file in the tree.
  useEffect(() => {
    if (!activeRelativePath) return;
    const segments = activeRelativePath.split("/");
    let acc = "";
    for (let i = 0; i < segments.length - 1; i++) {
      acc = acc ? `${acc}/${segments[i]}` : segments[i]!;
      if (!useWorkspaceStore.getState().expanded[acc]) expandDirectory(acc);
    }
    select(activeRelativePath);
  }, [activeRelativePath, expandDirectory, select]);

  useEffect(() => {
    if (!selectedPath) return;
    const index = rows.findIndex((r) => r.path === selectedPath);
    if (index >= 0) {
      setFocusedIndex(index);
      scrollToPath(selectedPath);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedPath, rows.length]);

  // The inline input is always in view.
  useEffect(() => {
    if (!draft) return;
    const index = displayRows.findIndex(isDraftRow);
    if (index >= 0) virtualizer.scrollToIndex(index, { align: "auto" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft]);

  const focusTree = (): void => {
    requestAnimationFrame(() => scrollRef.current?.focus({ preventScroll: true }));
  };

  const activateRow = useCallback(
    (row: TreeRow) => {
      select(row.path);
      if (row.isDirectory) toggleDirectory(row.path);
      else void openFile(row.path);
    },
    [select, toggleDirectory, openFile],
  );

  // ------------------------------------------------------------------ file actions

  const startCreate = (kind: DraftKind, parent?: string): void => {
    const folder = parent ?? targetFolder(selectedPath, nodes);
    if (folder) {
      // The folder and the folders above it open, so the input shows among its children.
      let acc = "";
      for (const segment of folder.split("/")) {
        acc = acc ? `${acc}/${segment}` : segment;
        if (!useWorkspaceStore.getState().expanded[acc]) expandDirectory(acc);
      }
    }
    setDraft({ mode: "create", kind, parent: folder });
  };

  const startRename = (row: { path: string; isDirectory: boolean }): void => {
    select(row.path);
    setDraft({ mode: "rename", path: row.path, isDirectory: row.isDirectory });
  };

  const requestDelete = (row: { path: string; name: string; isDirectory: boolean }): void => {
    select(row.path);
    // After the menu has closed (a dialog opened while a menu closes can lose its focus trap).
    setTimeout(() => setDeleteTarget({ path: row.path, name: row.name, isDirectory: row.isDirectory }), 0);
  };

  const cancelDraft = (): void => {
    setDraft(null);
    focusTree();
  };

  /** Runs the inline input's action. Returns an error message to show inline, or null when done. */
  const commitDraft = async (value: string): Promise<string | null> => {
    if (!workspace || !draft) return null;
    const check = checkDraftName(value, draft, nodes);
    if (!check.ok) return check.message;
    const target = check.relativePath;
    const store = useWorkspaceStore.getState();
    const workspaceId = workspace.workspaceId;

    if (draft.mode === "rename") {
      if (target === draft.path) {
        cancelDraft();
        return null;
      }
      expectLocalFileChange([draft.path, target]);
      const result = await window.conflux.workspace.renamePath({ workspaceId, relativePath: draft.path, newRelativePath: target });
      if (!result.ok) return result.error.message;
      const { relativePath: from, newRelativePath: to } = result.data;
      setDraft(null);
      useEditorStore.getState().renameOpenPaths(from, to);
      for (const folder of foldersOnTheWay(to, "")) if (!useWorkspaceStore.getState().expanded[folder]) expandDirectory(folder);
      await store.applyRename(from, to);
      select(to);
      focusTree();
      return null;
    }

    expectLocalFileChange([target]);
    const result =
      draft.kind === "file"
        ? await window.conflux.workspace.createFile({ workspaceId, relativePath: target })
        : await window.conflux.workspace.createDirectory({ workspaceId, relativePath: target });
    if (!result.ok) return result.error.message;
    const created = result.data.relativePath;
    setDraft(null);
    // Folders made on the way open, so the new entry is visible (VS Code does the same).
    const onTheWay = foldersOnTheWay(created, draft.parent);
    for (const folder of onTheWay) if (!useWorkspaceStore.getState().expanded[folder]) expandDirectory(folder);
    await store.reloadFolders([draft.parent, ...onTheWay]);
    select(created);
    if (draft.kind === "file") {
      void openFile(created);
    } else {
      focusTree();
    }
    return null;
  };

  const confirmDelete = async (target: DeleteTarget): Promise<void> => {
    if (!workspace) return;
    expectLocalFileChange([target.path]);
    const result = await window.conflux.workspace.deletePath({ workspaceId: workspace.workspaceId, relativePath: target.path });
    if (!result.ok) {
      toast.error(`Could not delete ${target.name}`, { description: result.error.message });
      return;
    }
    useEditorStore.getState().closeDeletedPaths(target.path);
    await useWorkspaceStore.getState().applyDelete(target.path);
  };

  // ------------------------------------------------------------------ keyboard

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (rows.length === 0 || draft) return;
    const row = rows[focusedIndex];
    const move = (next: number): void => {
      const clamped = Math.max(0, Math.min(rows.length - 1, next));
      setFocusedIndex(clamped);
      const target = rows[clamped];
      if (target) {
        select(target.path);
        scrollToPath(target.path);
      }
    };
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        move(focusedIndex + 1);
        break;
      case "ArrowUp":
        event.preventDefault();
        move(focusedIndex - 1);
        break;
      case "Home":
        event.preventDefault();
        move(0);
        break;
      case "End":
        event.preventDefault();
        move(rows.length - 1);
        break;
      case "PageDown":
        event.preventDefault();
        move(focusedIndex + 10);
        break;
      case "PageUp":
        event.preventDefault();
        move(focusedIndex - 10);
        break;
      case "ArrowRight":
        event.preventDefault();
        if (row?.isDirectory) {
          if (!row.expanded) expandDirectory(row.path);
          else move(focusedIndex + 1);
        }
        break;
      case "ArrowLeft": {
        event.preventDefault();
        if (!row) break;
        if (row.isDirectory && row.expanded) {
          collapseDirectory(row.path);
        } else {
          const parent = parentOf(row.path);
          if (parent) {
            const parentIndex = rows.findIndex((r) => r.path === parent);
            if (parentIndex >= 0) move(parentIndex);
          }
        }
        break;
      }
      case "Enter":
      case " ":
        event.preventDefault();
        if (row) activateRow(row);
        break;
      case "F2":
        event.preventDefault();
        if (row) startRename(row);
        break;
      case "Delete":
        event.preventDefault();
        if (row) requestDelete(row);
        break;
      case "*":
        event.preventDefault();
        for (const r of rows) if (r.isDirectory && r.depth === (row?.depth ?? 0)) expandDirectory(r.path);
        break;
      default:
        break;
    }
  };

  const revealInExplorer = (relativePath: string): void => {
    if (!workspace) return;
    void window.conflux.workspace.revealInExplorer({ workspaceId: workspace.workspaceId, relativePath });
  };

  const copyText = async (text: string, what: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(`${what} copied`);
    } catch {
      toast.error(`Could not copy ${what.toLowerCase()}`);
    }
  };

  const handleRefresh = async (): Promise<void> => {
    setIsRefreshing(true);
    try {
      await refresh();
    } finally {
      setIsRefreshing(false);
    }
  };

  /** Menu actions that hand focus to the inline input or a dialog. */
  const fromMenu = (action: () => void) => () => {
    keepFocusAfterMenu.current = true;
    action();
  };
  const menuCloseAutoFocus = (event: Event): void => {
    if (keepFocusAfterMenu.current) {
      keepFocusAfterMenu.current = false;
      event.preventDefault();
    }
  };

  if (!workspace) {
    return (
      <EmptyState
        icon={<FolderOpen />}
        title="You have not yet opened a folder."
        action={
          <Button variant="primary" size="sm" onClick={() => void openFolder()}>
            <FolderOpen /> Open Folder
          </Button>
        }
      />
    );
  }

  const unsavedForDelete = deleteTarget ? dirtyTabsUnder(editorTabs, deleteTarget.path) : [];
  const teammateForDelete = deleteTarget ? teammateMarkUnder(agentMarks, deleteTarget.path) : null;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PanelHeader
        title="Explorer"
        actions={
          <>
            <Tooltip content="New File…">
              <Button variant="ghost" size="icon-sm" aria-label="New File" data-testid="explorer-new-file-btn" onClick={() => startCreate("file")}>
                <FilePlus />
              </Button>
            </Tooltip>
            <Tooltip content="New Folder…">
              <Button variant="ghost" size="icon-sm" aria-label="New Folder" data-testid="explorer-new-folder-btn" onClick={() => startCreate("folder")}>
                <FolderPlus />
              </Button>
            </Tooltip>
            <Tooltip content="Refresh">
              <Button variant="ghost" size="icon-sm" aria-label="Refresh explorer" onClick={() => void handleRefresh()} disabled={isRefreshing}>
                <RefreshCw className={cn(isRefreshing && "animate-spin-slow")} />
              </Button>
            </Tooltip>
            <Tooltip content="Collapse all">
              <Button variant="ghost" size="icon-sm" aria-label="Collapse all folders" onClick={collapseAll}>
                <FoldVertical />
              </Button>
            </Tooltip>
            <Tooltip content="Reveal in File Explorer">
              <Button
                variant="ghost"
                size="icon-sm"
                id="reveal-in-explorer-btn"
                data-testid="reveal-in-explorer-btn"
                aria-label="Reveal in File Explorer"
                onClick={() => revealInExplorer(selectedPath && expanded[selectedPath] !== undefined ? selectedPath : parentOf(selectedPath ?? ""))}
              >
                <ExternalLink />
              </Button>
            </Tooltip>
          </>
        }
      />

      {/* Folder section header, like VS Code's "CONFLUX" row (classes kept for tests). */}
      <div
        className="workspace-breadcrumb flex h-[22px] shrink-0 items-center gap-0.5 px-1 text-[11px] font-bold uppercase tracking-wide text-fg"
        title={workspace.localPath}
      >
        <ChevronRight className="size-4 rotate-90 text-fg-muted" aria-hidden="true" />
        <span className="truncate" data-testid="explorer-workspace-name">{workspace.workspaceName}</span>
        <span className="workspace-git sr-only">{workspace.gitRoot ? "Git repository detected" : "No Git repository"}</span>
        {root?.status === "loading" ? <Loader2 className="ml-auto size-3 animate-spin-slow text-fg-muted" aria-hidden="true" /> : null}
      </div>

      {/* Right-click on empty space: actions on the workspace folder itself. */}
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <div
            ref={scrollRef}
            role="tree"
            aria-label="Workspace files"
            aria-multiselectable="false"
            tabIndex={0}
            data-testid="virtual-list"
            className="file-list group/tree min-h-0 flex-1 overflow-auto outline-none"
            onKeyDown={onKeyDown}
          >
            {root?.status === "loading" && rows.length === 0 ? (
              <SkeletonRows rows={8} />
            ) : root?.status === "error" ? (
              <EmptyState
                tone="danger"
                compact
                icon={<AlertTriangle />}
                title="Could not read folder"
                description={root.error}
                action={
                  <Button size="sm" onClick={() => void handleRefresh()}>
                    Retry
                  </Button>
                }
              />
            ) : displayRows.length === 0 ? (
              <EmptyState
                compact
                title="This folder is empty"
                description="Files you create will show up here."
                data-testid="explorer-empty"
                action={
                  <>
                    <Button size="sm" onClick={() => startCreate("file", "")} data-testid="explorer-empty-new-file">
                      <FilePlus /> New File
                    </Button>
                    <Button size="sm" onClick={() => startCreate("folder", "")} data-testid="explorer-empty-new-folder">
                      <FolderPlus /> New Folder
                    </Button>
                  </>
                }
              />
            ) : (
              <div style={{ height: virtualizer.getTotalSize(), position: "relative", width: "100%" }}>
                {virtualizer.getVirtualItems().map((item) => {
                  const displayRow = displayRows[item.index]!;
                  const position: React.CSSProperties = {
                    position: "absolute",
                    top: 0,
                    left: 0,
                    width: "100%",
                    height: item.size,
                    transform: `translateY(${item.start}px)`,
                  };
                  if (isDraftRow(displayRow)) {
                    return (
                      <DraftRowView
                        key={`draft:${displayRow.path}`}
                        row={displayRow}
                        style={position}
                        validate={(value) => (draft ? checkDraftName(value, draft, nodes) : { ok: true, relativePath: value })}
                        onCommit={commitDraft}
                        onCancel={cancelDraft}
                        label={
                          draft?.mode === "rename"
                            ? `Rename ${displayRow.initialName}`
                            : draft?.mode === "create" && draft.kind === "folder"
                              ? "New folder name"
                              : "New file name"
                        }
                      />
                    );
                  }
                  const row = displayRow;
                  const isSelected = row.path === selectedPath;
                  // While the name input shows, it is the focus: no row outline.
                  const isFocused = !draft && row.path === rows[focusedIndex]?.path;
                  const isActiveFile = row.path === activeRelativePath;
                  const gitStatus = gitStatusByPath.get(row.path);
                  const marks = row.isDirectory ? undefined : agentMarks.get(row.path);
                  // VS Code propagates decorations to collapsed folders; an agent is somewhere inside.
                  const folderMarked = row.isDirectory && !row.expanded && agentFolders.has(row.path);
                  const spec = row.isDirectory ? folderIconFor(row.name, row.expanded) : fileIconFor(row.name);
                  const Icon = spec.icon;
                  const folderForNew = row.isDirectory ? row.path : parentOf(row.path);
                  return (
                    <ContextMenu key={row.path}>
                      <ContextMenuTrigger asChild>
                        <div
                          role="treeitem"
                          aria-level={row.depth + 1}
                          aria-selected={isSelected}
                          aria-expanded={row.isDirectory ? row.expanded : undefined}
                          data-path={row.path}
                          style={position}
                          className={cn(
                            "group/row flex items-center",
                            isSelected ? "bg-surface-selected" : "hover:bg-surface-hover",
                            isFocused && "group-focus-within/tree:shadow-[inset_0_0_0_1px_var(--border-focus)]",
                          )}
                          onContextMenu={() => select(row.path)}
                        >
                          <button
                            type="button"
                            tabIndex={-1}
                            aria-label={marks ? `${row.name}, ${marks.map(describeMark).join("; ")}` : row.name}
                            title={row.path}
                            data-agent-marked={marks ? "true" : undefined}
                            onClick={() => {
                              const index = rows.findIndex((r) => r.path === row.path);
                              if (index >= 0) setFocusedIndex(index);
                              activateRow(row);
                            }}
                            className={cn(
                              "flex h-full w-full min-w-0 items-center gap-1.5 pr-2 text-left text-[13px] outline-none",
                              isActiveFile ? "text-fg-strong" : "text-fg",
                              gitStatus === "modified" && "text-warn",
                              (gitStatus === "added" || gitStatus === "untracked") && "text-success",
                              gitStatus === "deleted" && "text-danger line-through",
                              gitStatus === "conflicted" && "text-danger",
                            )}
                            style={{ paddingLeft: 8 + row.depth * INDENT }}
                          >
                            <span className="flex size-4 shrink-0 items-center justify-center text-fg-subtle">
                              {row.isDirectory ? (
                                row.loading ? (
                                  <Loader2 className="size-3 animate-spin-slow" aria-hidden="true" />
                                ) : (
                                  <ChevronRight
                                    aria-hidden="true"
                                    className={cn("size-3.5 transition-transform duration-[var(--duration-micro)]", row.expanded && "rotate-90")}
                                  />
                                )
                              ) : null}
                            </span>
                            {/* VS Code's default icon theme shows file icons only; folders are just a chevron. */}
                            {row.isDirectory ? null : <Icon aria-hidden="true" className={cn("size-4 shrink-0", spec.className)} strokeWidth={1.75} />}
                            <span className="truncate">{row.name}</span>
                            {row.isDirectory ? null : <ArrivedChip path={row.path} className="ml-auto" />}
                            {marks ? <AgentFileBadge marks={marks} className={arrivedPaths[row.path] ? "pl-1" : "ml-auto pl-2"} /> : null}
                            {folderMarked ? (
                              <span className="ml-auto mr-1 size-1.5 shrink-0 rounded-pill bg-agent" aria-hidden="true" data-testid="explorer-agent-folder-dot" />
                            ) : null}
                            {gitStatus ? (
                              <span className={cn("font-mono text-2xs uppercase opacity-80", marks || folderMarked || arrivedPaths[row.path] ? "pl-1.5" : "ml-auto pl-2")} aria-label={`git ${gitStatus}`}>
                                {gitStatus === "modified" ? "M" : gitStatus === "added" ? "A" : gitStatus === "untracked" ? "U" : gitStatus === "deleted" ? "D" : gitStatus === "conflicted" ? "!" : ""}
                              </span>
                            ) : null}
                          </button>
                        </div>
                      </ContextMenuTrigger>
                      <ContextMenuContent onCloseAutoFocus={menuCloseAutoFocus} data-testid="explorer-row-menu">
                        <ContextMenuItem onSelect={() => activateRow(row)}>
                          {row.isDirectory ? (row.expanded ? "Collapse" : "Expand") : "Open"}
                        </ContextMenuItem>
                        <ContextMenuSeparator />
                        <ContextMenuItem onSelect={fromMenu(() => startCreate("file", folderForNew))}>
                          <FilePlus /> New File…
                        </ContextMenuItem>
                        <ContextMenuItem onSelect={fromMenu(() => startCreate("folder", folderForNew))}>
                          <FolderPlus /> New Folder…
                        </ContextMenuItem>
                        <ContextMenuSeparator />
                        <ContextMenuItem onSelect={() => revealInExplorer(row.path)}>
                          <ExternalLink /> Reveal in File Explorer
                        </ContextMenuItem>
                        <ContextMenuSeparator />
                        <ContextMenuItem onSelect={() => void copyText(absolutePath(workspace.localPath, row.path), "Path")}>
                          <Copy /> Copy Path
                        </ContextMenuItem>
                        <ContextMenuItem onSelect={() => void copyText(row.path, "Relative path")}>
                          <Copy /> Copy Relative Path
                        </ContextMenuItem>
                        <ContextMenuSeparator />
                        <ContextMenuItem shortcut="F2" onSelect={fromMenu(() => startRename(row))}>
                          Rename…
                        </ContextMenuItem>
                        <ContextMenuItem shortcut="Delete" onSelect={fromMenu(() => requestDelete(row))}>
                          Delete
                        </ContextMenuItem>
                      </ContextMenuContent>
                    </ContextMenu>
                  );
                })}
              </div>
            )}
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent onCloseAutoFocus={menuCloseAutoFocus} data-testid="explorer-folder-menu">
          <ContextMenuItem onSelect={fromMenu(() => startCreate("file", ""))}>
            <FilePlus /> New File…
          </ContextMenuItem>
          <ContextMenuItem onSelect={fromMenu(() => startCreate("folder", ""))}>
            <FolderPlus /> New Folder…
          </ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuItem onSelect={() => revealInExplorer("")}>
            <ExternalLink /> Reveal in File Explorer
          </ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuItem onSelect={() => void copyText(workspace.localPath, "Path")}>
            <Copy /> Copy Path
          </ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuItem onSelect={() => void handleRefresh()}>
            <RefreshCw /> Refresh
          </ContextMenuItem>
          <ContextMenuItem onSelect={collapseAll}>
            <FoldVertical /> Collapse All
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>

      <AlertDialog open={deleteTarget !== null} onOpenChange={(open) => (open ? null : setDeleteTarget(null))}>
        <AlertDialogContent
          data-testid="explorer-delete-confirm"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            focusTree();
          }}
        >
          {deleteTarget ? (
            <>
              <AlertDialogTitle>Delete {deleteTarget.isDirectory ? "folder" : "file"} ‘{deleteTarget.name}’?</AlertDialogTitle>
              <AlertDialogDescription>
                {deleteTarget.isDirectory
                  ? `The folder ${deleteTarget.path} is removed from disk with all of its contents.`
                  : `The file ${deleteTarget.path} is removed from disk.`}{" "}
                This cannot be undone.
              </AlertDialogDescription>
              {unsavedForDelete.length > 0 ? (
                <p className="mt-2 flex items-start gap-1.5 text-sm text-warn" data-testid="explorer-delete-unsaved">
                  <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                  <span>
                    Unsaved changes in {unsavedForDelete.map((t) => basename(t.relativePath)).join(", ")} will be lost.
                  </span>
                </p>
              ) : null}
              {teammateForDelete ? (
                <p className="mt-2 flex items-start gap-1.5 text-sm text-warn" data-testid="explorer-delete-teammate">
                  <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                  <span>
                    {describeMark(teammateForDelete.mark)}
                    {deleteTarget.isDirectory ? ` (${teammateForDelete.path})` : ""}.
                  </span>
                </p>
              ) : null}
              <AlertDialogFooter>
                <AlertDialogCancel>Cancel</AlertDialogCancel>
                <AlertDialogAction destructive data-testid="explorer-delete-confirm-btn" onClick={() => void confirmDelete(deleteTarget)}>
                  Delete
                </AlertDialogAction>
              </AlertDialogFooter>
            </>
          ) : null}
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

/**
 * The inline name input (VS Code): Enter commits, Escape cancels, leaving it commits a valid
 * name and drops anything else. The problem with the name shows right under it as you type.
 */
function DraftRowView({
  row,
  style,
  label,
  validate,
  onCommit,
  onCancel,
}: {
  row: DraftRow;
  style: React.CSSProperties;
  label: string;
  validate: (value: string) => { ok: true } | { ok: false; message: string };
  onCommit: (value: string) => Promise<string | null>;
  onCancel: () => void;
}): JSX.Element {
  const inputRef = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState(row.initialName);
  const [serverError, setServerError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** In flight or done: a blur (the input leaving the tree) must not run it twice. */
  const busyRef = useRef(false);
  const settled = useRef(false);
  const errorId = React.useId();

  /** Set once the input has had the focus: a blur before that (a closing menu) is not the person leaving it. */
  const hadFocus = useRef(false);

  // Focus once any menu that started this has let go of the focus (a menu's focus trap holds it
  // until the menu is gone), then select the name like VS Code.
  useEffect(() => {
    let frame = 0;
    let tries = 0;
    const tryFocus = (): void => {
      const input = inputRef.current;
      if (!input || !input.isConnected) return;
      input.focus({ preventScroll: true });
      if (document.activeElement !== input) {
        if (tries++ < 20) frame = requestAnimationFrame(tryFocus);
        return;
      }
      if (row.initialName) {
        const [start, end] = renameSelection(row.initialName, row.isDirectory);
        input.setSelectionRange(start, end);
      }
    };
    frame = requestAnimationFrame(tryFocus);
    return () => cancelAnimationFrame(frame);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const check = value === "" && !row.initialName ? null : validate(value);
  const message = serverError ?? (check && !check.ok ? check.message : null);

  const commit = async (): Promise<void> => {
    if (settled.current || busyRef.current) return;
    if (check && !check.ok) return;
    if (value.trim() === "") return;
    busyRef.current = true;
    setBusy(true);
    const error = await onCommit(value);
    busyRef.current = false;
    setBusy(false);
    if (error) {
      setServerError(error);
      inputRef.current?.focus();
    } else {
      settled.current = true;
    }
  };

  const cancel = (): void => {
    if (settled.current) return;
    settled.current = true;
    onCancel();
  };

  const spec = row.isDirectory ? null : fileIconFor(value || "file");
  const Icon = spec?.icon;

  return (
    <div
      role="treeitem"
      aria-level={row.depth + 1}
      aria-selected={true}
      // Above the rows that follow, so the message under the input is not covered by them.
      style={{ ...style, zIndex: 10 }}
      className="flex items-center bg-surface-selected"
      data-testid="explorer-draft-row"
    >
      <div className="flex h-full w-full min-w-0 items-center gap-1.5 pr-2" style={{ paddingLeft: 8 + row.depth * INDENT }}>
        <span className="flex size-4 shrink-0 items-center justify-center text-fg-subtle">
          {row.isDirectory ? <ChevronRight className="size-3.5" aria-hidden="true" /> : null}
        </span>
        {Icon ? <Icon aria-hidden="true" className={cn("size-4 shrink-0", spec?.className)} strokeWidth={1.75} /> : null}
        <div className="relative min-w-0 flex-1">
          <input
            ref={inputRef}
            value={value}
            readOnly={busy}
            aria-busy={busy || undefined}
            spellCheck={false}
            autoComplete="off"
            aria-label={label}
            aria-invalid={message ? true : undefined}
            aria-describedby={message ? errorId : undefined}
            data-testid="explorer-name-input"
            onChange={(e) => {
              setValue(e.target.value);
              setServerError(null);
            }}
            onKeyDown={(e) => {
              // The tree's own keys (arrows, Space, F2, Delete) must not act while typing a name.
              e.stopPropagation();
              if (e.key === "Enter") {
                e.preventDefault();
                void commit();
              } else if (e.key === "Escape") {
                e.preventDefault();
                cancel();
              }
            }}
            onFocus={() => {
              hadFocus.current = true;
            }}
            onBlur={() => {
              if (!hadFocus.current || busyRef.current || settled.current) return;
              if (value.trim() !== "" && (!check || check.ok) && !serverError) void commit();
              else cancel();
            }}
            className={cn(
              "h-[20px] w-full min-w-0 rounded-[2px] border bg-surface-input px-1 text-[13px] text-fg outline-none",
              message ? "border-danger" : "border-[var(--border-focus)]",
            )}
          />
          {message ? (
            <div
              id={errorId}
              role="alert"
              data-testid="explorer-name-error"
              className="absolute inset-x-0 top-full z-20 border border-t-0 border-danger bg-surface-floating px-1.5 py-1 text-[12px] leading-snug text-fg shadow-popover"
            >
              {message}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
