import * as React from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Search, Command, AtSign, Clock, FileText, Loader2, CornerDownLeft } from "lucide-react";
import type { SearchMatch } from "@conflux/ipc";
import { cn } from "../lib/cn";
import { Kbd } from "../components/ui/kbd";
import { Badge } from "../components/ui/badge";
import { COMMANDS, type CommandContext, type CommandItem } from "../palette/commandRegistry";
import { useEditorStore } from "../editor/editorStore";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { fileIconFor } from "../workbench/fileIcons";

export interface QuickOpenModalProps {
  isOpen: boolean;
  /** Null on the Welcome screen: only workspace-independent commands are offered. */
  workspaceId: string | null;
  initialMode?: "files" | "commands" | "symbols";
  onClose: () => void;
  onOpenFile: (relativePath: string) => void;
  commandContext?: CommandContext;
}

/**
 * Global command palette / quick open (docs/ui-ux.md §16-§17, TASK-RENDER-006):
 * a centered floating surface with one input, grouped results and keyboard hints.
 *   ""   → files (recent files when empty)
 *   ">"  → commands
 *   "@"  → symbols
 */
export const QuickOpenModal: React.FC<QuickOpenModalProps> = ({
  isOpen,
  workspaceId,
  initialMode = "files",
  onClose,
  onOpenFile,
  commandContext,
}) => {
  const modalRef = useRef<HTMLDivElement>(null);
  useFocusTrap(modalRef, { isActive: isOpen, onDismiss: onClose, autoFocusFirst: false });
  const [query, setQuery] = useState("");
  const [matches, setMatches] = useState<SearchMatch[]>([]);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [isLoading, setIsLoading] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const recentFiles = useEditorStore((state) => state.recentFiles);
  const isCommandMode = query.startsWith(">");
  const isSymbolMode = !isCommandMode && query.startsWith("@");
  const showRecentFiles = !isCommandMode && !isSymbolMode && !query.trim();

  const filteredCommands: CommandItem[] = useMemo(() => {
    if (!isCommandMode) return [];
    const available = workspaceId ? COMMANDS : COMMANDS.filter((cmd) => cmd.global);
    const term = query.slice(1).trim().toLowerCase();
    if (!term) return available;
    return available.filter(
      (cmd) =>
        cmd.title.toLowerCase().includes(term) ||
        cmd.category.toLowerCase().includes(term) ||
        (cmd.shortcut && cmd.shortcut.toLowerCase().includes(term)),
    );
  }, [query, isCommandMode, workspaceId]);

  useEffect(() => {
    if (!isOpen) return undefined;
    // Without a workspace there is nothing to search, so start in command mode.
    setQuery(initialMode === "commands" || !workspaceId ? ">" : initialMode === "symbols" ? "@" : "");
    setMatches([]);
    setSelectedIndex(0);
    inputRef.current?.focus();
    const timer = setTimeout(() => inputRef.current?.focus(), 50);
    const handleGlobalKeyDown = (e: KeyboardEvent): void => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", handleGlobalKeyDown);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("keydown", handleGlobalKeyDown);
    };
  }, [isOpen, initialMode, onClose, workspaceId]);

  // Search (files / content / symbols)
  useEffect(() => {
    if (!isOpen || isCommandMode) {
      if (isCommandMode) {
        setMatches([]);
        setIsLoading(false);
      }
      return;
    }
    const trimmed = isSymbolMode ? query.slice(1).trim() : query.trim();
    if (!trimmed || !workspaceId) {
      setMatches([]);
      setIsLoading(false);
      return;
    }
    let isCancelled = false;
    setIsLoading(true);
    const timer = setTimeout(async () => {
      try {
        const result = await window.conflux.search.query({
          workspaceId,
          query: trimmed,
          type: isSymbolMode ? "symbol" : "all",
          maxResults: 30,
        });
        if (!isCancelled && result.ok) {
          setMatches(result.data.matches);
          setSelectedIndex(0);
        }
      } catch {
        // keep the previous results
      } finally {
        if (!isCancelled) setIsLoading(false);
      }
    }, 80);
    return () => {
      isCancelled = true;
      clearTimeout(timer);
    };
  }, [query, isOpen, workspaceId, isCommandMode, isSymbolMode]);

  // Keep the selected row visible.
  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>('[data-selected="true"]');
    el?.scrollIntoView({ block: "nearest" });
  }, [selectedIndex]);

  const maxListCount = isCommandMode ? filteredCommands.length : showRecentFiles ? recentFiles.length : matches.length;

  const activate = (index: number): void => {
    if (isCommandMode) {
      const cmd = filteredCommands[index];
      if (cmd && commandContext) {
        void cmd.run(commandContext);
        onClose();
      }
    } else if (showRecentFiles) {
      const relativePath = recentFiles[index];
      if (relativePath) {
        onOpenFile(relativePath);
        onClose();
      }
    } else if (matches[index]) {
      onOpenFile(matches[index].relativePath);
      onClose();
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent): void => {
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      setSelectedIndex((prev) => (maxListCount > 0 ? (prev + 1) % maxListCount : 0));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setSelectedIndex((prev) => (maxListCount > 0 ? (prev - 1 + maxListCount) % maxListCount : 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      activate(selectedIndex);
    }
  };

  if (!isOpen) return null;

  const modeLabel = isCommandMode ? "Command Palette" : isSymbolMode ? "Symbol Search" : "Quick Open Files";
  const ModeIcon = isCommandMode ? Command : isSymbolMode ? AtSign : Search;

  const rowClass = (selected: boolean): string =>
    cn(
      "quick-open-item flex min-h-[22px] w-full cursor-pointer items-center gap-2 rounded-[3px] px-1.5 py-[2px] text-left text-[13px] outline-none",
      selected ? "selected bg-surface-selected text-fg-strong" : "text-fg hover:bg-surface-hover",
    );

  return (
    <div
      id="quick-open-overlay"
      onClick={onClose}
      className="fixed inset-0 z-[70] flex items-start justify-center pt-[6px]"
    >
      <div
        ref={modalRef}
        id="quick-open-modal"
        role="dialog"
        aria-modal="true"
        aria-label={modeLabel}
        onClick={(e) => e.stopPropagation()}
        className="flex w-[600px] max-w-[92vw] flex-col overflow-hidden rounded-[6px] border border-border-subtle bg-surface-floating p-1.5 text-fg shadow-popover"
      >
        {/* Input */}
        <div className="flex items-center gap-2 rounded-[3px] border border-border-focus bg-surface-input px-1.5">
          <input
            ref={inputRef}
            id="quick-open-input"
            type="text"
            spellCheck={false}
            autoComplete="off"
            placeholder={
              isCommandMode
                ? "Type a command…"
                : isSymbolMode
                  ? "Search symbols (functions, classes, types)…"
                  : "Search files by name (@ for symbols, > for commands)"
            }
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setSelectedIndex(0);
            }}
            onKeyDown={handleKeyDown}
            className="h-[24px] flex-1 bg-transparent text-[13px] text-fg outline-none placeholder:text-fg-subtle focus-visible:shadow-none focus-visible:outline-none"
          />
          {isLoading && !isCommandMode ? <Loader2 className="size-4 animate-spin-slow text-fg-subtle" aria-label="Searching" /> : null}
        </div>

        {/* Results */}
        <div id="quick-open-results" ref={listRef} className="mt-1.5 max-h-[440px] overflow-y-auto" role="listbox" aria-label={modeLabel}>
          {isCommandMode ? (
            filteredCommands.length === 0 ? (
              <p className="px-1.5 py-1 text-[13px] text-fg-muted">No matching commands</p>
            ) : (
              <div role="group" aria-label="Commands">
                  {filteredCommands.map((cmd, idx) => {
                    const isSelected = idx === selectedIndex;
                    return (
                      <div
                        key={cmd.id}
                        role="option"
                        aria-selected={isSelected}
                        data-selected={isSelected}
                        data-testid={`command-${cmd.id}`}
                        className={cn(rowClass(isSelected), "command-item")}
                        onClick={() => activate(idx)}
                        onMouseEnter={() => setSelectedIndex(idx)}
                      >
                        <span className="flex-1 truncate">
                          {cmd.category ? <span className="text-fg-muted">{cmd.category}: </span> : null}
                          {cmd.title}
                        </span>
                        {cmd.shortcut ? <Kbd>{cmd.shortcut}</Kbd> : null}
                      </div>
                    );
                  })}
              </div>
            )
          ) : !workspaceId ? (
            <p className="px-1.5 py-1 text-[13px] text-fg-muted" data-testid="quick-open-no-workspace">
              Open a folder to search its files. Type &gt; for commands.
            </p>
          ) : showRecentFiles ? (
            recentFiles.length === 0 ? (
              <p className="px-1.5 py-1 text-[13px] text-fg-muted">No recently opened files. Type to search.</p>
            ) : (
              <div role="group" aria-label="Recent files">

                {recentFiles.map((relativePath, idx) => {
                  const isSelected = idx === selectedIndex;
                  const spec = fileIconFor(relativePath.split("/").pop() ?? relativePath);
                  const Icon = spec.icon;
                  return (
                    <div
                      key={relativePath}
                      role="option"
                      aria-selected={isSelected}
                      data-selected={isSelected}
                      data-testid="recent-file-item"
                      className={cn(rowClass(isSelected), "recent-file-item")}
                      onClick={() => activate(idx)}
                      onMouseEnter={() => setSelectedIndex(idx)}
                    >
                      <Icon className={cn("size-4 shrink-0", spec.className)} aria-hidden="true" />
                      <span className="truncate">{relativePath.split("/").pop()}</span>
                      <span className="truncate text-[12px] text-fg-muted">{relativePath}</span>
                      {idx === 0 ? <span className="ml-auto shrink-0 text-[12px] text-fg-muted">recently opened</span> : null}
                    </div>
                  );
                })}
              </div>
            )
          ) : (
            <>
              {(isSymbolMode ? query.slice(1).trim() : query.trim()) && matches.length === 0 && !isLoading ? (
                <p className="px-1.5 py-1 text-[13px] text-fg-muted">{isSymbolMode ? "No matching symbols" : "No matching results"}</p>
              ) : null}
              {isSymbolMode && !query.slice(1).trim() ? (
                <p className="px-1.5 py-1 text-[13px] text-fg-muted">Type the name of a symbol to open.</p>
              ) : null}
              {matches.map((match, idx) => {
                const isSelected = idx === selectedIndex;
                const fileName = match.relativePath.split("/").pop() ?? match.relativePath;
                const spec = fileIconFor(fileName);
                const Icon = spec.icon;
                return (
                  <div
                    key={`${match.relativePath}-${match.lineNumber ?? 0}-${idx}`}
                    role="option"
                    aria-selected={isSelected}
                    data-selected={isSelected}
                    className={rowClass(isSelected)}
                    onClick={() => activate(idx)}
                    onMouseEnter={() => setSelectedIndex(idx)}
                  >
                    {match.matchType === "symbol" ? (
                      <AtSign className="size-4 shrink-0 text-agent" aria-hidden="true" />
                    ) : match.matchType === "content" ? (
                      <FileText className="size-4 shrink-0 text-fg-subtle" aria-hidden="true" />
                    ) : (
                      <Icon className={cn("size-4 shrink-0", spec.className)} aria-hidden="true" />
                    )}
                    <span className="flex min-w-0 flex-1 items-baseline gap-2">
                      {match.matchType === "symbol" ? (
                        <>
                          <span className="truncate">{match.symbolName}</span>
                          <span className="truncate text-[12px] text-fg-muted">
                            {match.symbolKind} · {match.relativePath}
                            {match.lineNumber ? `:${match.lineNumber}` : ""}
                          </span>
                        </>
                      ) : (
                        <>
                          <span className="shrink-0 truncate">
                            {fileName}
                            {match.lineNumber ? <span className="text-fg-muted">:{match.lineNumber}</span> : null}
                          </span>
                          <span className="truncate text-[12px] text-fg-muted">{match.preview ?? match.relativePath}</span>
                        </>
                      )}
                    </span>
                  </div>
                );
              })}
            </>
          )}
        </div>

      </div>
    </div>
  );
};
