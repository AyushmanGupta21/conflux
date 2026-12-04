import * as React from "react";
import { TeammatesOnFile } from "../shared/presence";
import { AgentTabMarker } from "../team/AgentFileMarks";
import { useState } from "react";
import { X, Pin, PinOff, AlertTriangle, Columns2 } from "lucide-react";
import { Button } from "../components/ui/button";
import { Tooltip } from "../components/ui/tooltip";
import { previewKindFor, usePreviewStore } from "./preview/previewStore";
import { cn } from "../lib/cn";
import { useEditorStore } from "./editorStore";
import { fileIconFor } from "../workbench/fileIcons";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "../components/ui/context-menu";

function basename(relativePath: string): string {
  const segments = relativePath.split(/[\\/]/);
  return segments[segments.length - 1] ?? relativePath;
}

/** Editor tab strip (VS Code model: icon · name · dirty dot / close, pin, drag to reorder). */
export function EditorTabs(): JSX.Element | null {
  const tabs = useEditorStore((state) => state.tabs);
  const activeRelativePath = useEditorStore((state) => state.activeRelativePath);
  const setActiveTab = useEditorStore((state) => state.setActiveTab);
  const closeTab = useEditorStore((state) => state.closeTab);
  const togglePinned = useEditorStore((state) => state.togglePinned);
  const reorderTabs = useEditorStore((state) => state.reorderTabs);
  const [draggedIndex, setDraggedIndex] = useState<number | null>(null);
  const previewPath = usePreviewStore((state) => state.path);
  const toggleForActive = usePreviewStore((state) => state.toggleForActive);
  const canPreview = previewKindFor(activeRelativePath) !== null;
  const previewShowing = previewPath !== null && previewPath === activeRelativePath;

  if (tabs.length === 0) return null;

  const closeOthers = (keep: string): void => {
    for (const tab of tabs) if (tab.relativePath !== keep && !tab.pinned) closeTab(tab.relativePath);
  };
  const closeAll = (): void => {
    for (const tab of tabs) if (!tab.pinned) closeTab(tab.relativePath);
  };

  return (
    <div className="flex h-[var(--shell-tab-height)] shrink-0 items-stretch bg-surface-base">
      <div className="editor-tabs flex h-full min-w-0 flex-1 items-stretch overflow-x-auto border-b border-border-subtle bg-surface-base" role="tablist" aria-label="Open editors">
        {tabs.map((tab, index) => {
          const isActive = tab.relativePath === activeRelativePath;
          const name = basename(tab.relativePath);
          const spec = fileIconFor(name);
          const Icon = spec.icon;
          return (
            <ContextMenu key={tab.relativePath}>
              <ContextMenuTrigger asChild>
                <div
                  role="tab"
                  aria-selected={isActive}
                  tabIndex={0}
                  data-testid={`editor-tab-${name}`}
                  className={cn(
                    "editor-tab group relative flex h-full min-w-0 max-w-[220px] shrink-0 cursor-pointer select-none items-center gap-1.5 border-r border-border-subtle pl-2.5 pr-1.5 text-[13px] outline-none",
                    isActive
                      ? "editor-tab-active -mb-px bg-surface-editor text-fg-strong before:absolute before:inset-x-0 before:top-0 before:h-px before:bg-primary"
                      : "bg-surface-base text-fg-muted hover:text-fg",
                    "focus-visible:shadow-[inset_var(--focus-ring)]",
                    draggedIndex === index && "opacity-50",
                  )}
                  draggable
                  onDragStart={() => setDraggedIndex(index)}
                  onDragOver={(event) => event.preventDefault()}
                  onDrop={() => {
                    if (draggedIndex !== null && draggedIndex !== index) reorderTabs(draggedIndex, index);
                    setDraggedIndex(null);
                  }}
                  onDragEnd={() => setDraggedIndex(null)}
                  onClick={() => setActiveTab(tab.relativePath)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") setActiveTab(tab.relativePath);
                    if (e.key === "Delete" || (e.key === "w" && (e.ctrlKey || e.metaKey))) closeTab(tab.relativePath);
                  }}
                  onAuxClick={(e) => {
                    if (e.button === 1) closeTab(tab.relativePath);
                  }}
                  title={tab.relativePath}
                >
                  <Icon className={cn("size-3.5 shrink-0", spec.className)} aria-hidden="true" />
                  <span className={cn("editor-tab-label truncate", tab.pinned && "italic")}>{name}</span>
                  <TeammatesOnFile relativePath={tab.relativePath.replace(/\\/g, "/")} />
                  <AgentTabMarker relativePath={tab.relativePath.replace(/\\/g, "/")} active={isActive} />
                  {tab.hasExternalConflict ? (
                    <AlertTriangle className="editor-tab-conflict size-3.5 shrink-0 text-warn" aria-label="Changed on disk" />
                  ) : null}
                  {tab.pinned ? (
                    <button
                      type="button"
                      className="editor-tab-pin flex size-4 shrink-0 items-center justify-center rounded-sm text-fg-subtle hover:bg-surface-active hover:text-fg"
                      onClick={(event) => {
                        event.stopPropagation();
                        togglePinned(tab.relativePath);
                      }}
                      aria-label="Unpin tab"
                    >
                      <Pin className="size-3" aria-hidden="true" />
                    </button>
                  ) : null}
                  <span className="relative flex size-4 shrink-0 items-center justify-center">
                    {tab.isDirty ? (
                      <span className="editor-tab-dirty size-2 rounded-pill bg-fg-muted group-hover:hidden" aria-label="Unsaved changes" />
                    ) : null}
                    <button
                      type="button"
                      className={cn(
                        "editor-tab-close absolute inset-0 flex items-center justify-center rounded-sm text-fg-subtle transition-ui hover:bg-surface-active hover:text-fg focus-visible:opacity-100",
                        tab.isDirty ? "opacity-0 group-hover:opacity-100" : isActive ? "opacity-70" : "opacity-0 group-hover:opacity-100",
                      )}
                      onClick={(event) => {
                        event.stopPropagation();
                        closeTab(tab.relativePath);
                      }}
                      aria-label={`Close ${name}`}
                    >
                      <X className="size-3" aria-hidden="true" />
                    </button>
                  </span>
                </div>
              </ContextMenuTrigger>
              <ContextMenuContent>
                <ContextMenuItem shortcut="Ctrl+W" onSelect={() => closeTab(tab.relativePath)}>
                  Close
                </ContextMenuItem>
                <ContextMenuItem onSelect={() => closeOthers(tab.relativePath)}>Close Others</ContextMenuItem>
                <ContextMenuItem onSelect={closeAll}>Close All</ContextMenuItem>
                <ContextMenuSeparator />
                <ContextMenuItem onSelect={() => togglePinned(tab.relativePath)}>
                  {tab.pinned ? (
                    <>
                      <PinOff /> Unpin
                    </>
                  ) : (
                    <>
                      <Pin /> Pin
                    </>
                  )}
                </ContextMenuItem>
                <ContextMenuSeparator />
                <ContextMenuItem onSelect={() => void navigator.clipboard.writeText(tab.relativePath)}>Copy Relative Path</ContextMenuItem>
              </ContextMenuContent>
            </ContextMenu>
          );
        })}
      </div>
      {canPreview ? (
        // Editor title actions (VS Code: right of the tab strip).
        <div className="flex shrink-0 items-center border-b border-border-subtle px-1.5">
          <Tooltip content={previewShowing ? "Close preview" : "Open preview to the side"} shortcut={previewShowing ? undefined : "Ctrl+K V"}>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={previewShowing ? "Close preview" : "Open preview to the side"}
              aria-pressed={previewShowing}
              className={cn(previewShowing && "bg-surface-active text-fg")}
              onClick={() => toggleForActive()}
              data-testid="editor-open-preview"
            >
              <Columns2 />
            </Button>
          </Tooltip>
        </div>
      ) : null}
    </div>
  );
}
