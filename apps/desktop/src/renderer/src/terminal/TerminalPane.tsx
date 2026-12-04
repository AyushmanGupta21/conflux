import React, { useEffect, useRef, useState } from "react";
import { writeTerminalInput } from "./terminalInput";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon, type ISearchOptions } from "@xterm/addon-search";
import "@xterm/xterm/css/xterm.css";

/**
 * Output that arrives before a session's pane subscribes (a new shell prints its prompt
 * immediately) is buffered here and replayed when the pane attaches, so no terminal ever
 * starts blank.
 */
const pendingOutput = new Map<string, string[]>();
const attachedSessions = new Set<string>();
let bufferingOff: (() => void) | null = null;

export function startTerminalOutputBuffering(): void {
  if (bufferingOff) return;
  bufferingOff = window.conflux.events.onTerminalData((event) => {
    if (attachedSessions.has(event.sessionId)) return;
    const chunks = pendingOutput.get(event.sessionId) ?? [];
    chunks.push(event.data);
    if (chunks.length > 4000) chunks.shift();
    pendingOutput.set(event.sessionId, chunks);
  });
}
import { ChevronUp, ChevronDown, X, Search } from "lucide-react";
import { useWorkbenchStore } from "../workbench/workbenchStore";

/** Build an xterm theme from the active CONFLUX design tokens. */
function readTerminalTheme(): import("@xterm/xterm").ITheme {
  const css = getComputedStyle(document.documentElement);
  const v = (name: string, fallback: string): string => css.getPropertyValue(name).trim() || fallback;
  const light = document.documentElement.getAttribute("data-theme") === "light";
  return {
    background: v("--surface-terminal", "#090d14"),
    foreground: light ? "#e4e9f1" : v("--fg-default", "#e4e9f1"),
    cursor: v("--accent-teal", "#2fbfa9"),
    cursorAccent: v("--surface-terminal", "#090d14"),
    selectionBackground: "rgba(47, 191, 169, 0.28)",
    selectionInactiveBackground: "rgba(47, 191, 169, 0.16)",
    black: "#1a2230",
    red: v("--accent-coral", "#ef6f62"),
    green: v("--accent-green", "#4cc38a"),
    yellow: v("--accent-amber", "#e9a93b"),
    blue: v("--accent-blue", "#5b9cf6"),
    magenta: v("--accent-violet", "#9b8cf5"),
    cyan: v("--accent-teal", "#2fbfa9"),
    white: "#c9d2de",
    brightBlack: "#5a6678",
    brightRed: "#f58b80",
    brightGreen: "#6fd6a4",
    brightYellow: "#f2c268",
    brightBlue: "#86b6fb",
    brightMagenta: "#b6abf8",
    brightCyan: "#5ad4c3",
    brightWhite: "#f2f5f9",
  };
}

interface TerminalPaneProps {
  sessionId: string;
  isActive: boolean;
  /** Whether becoming active focuses the terminal (false: the person is moving along the tab strip with the keyboard). */
  focusOnActivate?: boolean;
}

const searchDecorations: ISearchOptions["decorations"] = {
  matchBackground: "#2a4a5a",
  activeMatchBackground: "#2fbfa9",
  matchOverviewRuler: "#2a4a5a",
  activeMatchColorOverviewRuler: "#2fbfa9",
};

export const TerminalPane: React.FC<TerminalPaneProps> = ({ sessionId, isActive, focusOnActivate = true }) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const searchAddonRef = useRef<SearchAddon | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const isSearchOpenRef = useRef(false);

  const [isSearchOpen, setIsSearchOpen] = useState(false);
  const [searchTerm, setSearchTerm] = useState("");
  const [searchResult, setSearchResult] = useState<{ index: number; count: number } | null>(null);

  useEffect(() => {
    isSearchOpenRef.current = isSearchOpen;
  }, [isSearchOpen]);

  // Re-theme live when the workbench theme changes.
  const resolvedTheme = useWorkbenchStore((s) => s.resolvedTheme);
  useEffect(() => {
    if (termRef.current) termRef.current.options.theme = readTerminalTheme();
  }, [resolvedTheme]);

  useEffect(() => {
    if (!containerRef.current) return;

    // TASK-TERM-006: Bounded scrollback (5000 lines)
    const term = new Terminal({
      scrollback: 5000,
      cursorBlink: true,
      // TASK-TERM-007: the search addon's match highlighting/count relies on
      // registerDecoration/registerMarker, both gated behind xterm's
      // "proposed API" flag — without this, findNext/findPrevious silently
      // throw instead of firing onDidChangeResults.
      allowProposedApi: true,
      // VS Code's integrated terminal defaults on Windows.
      fontSize: 14,
      lineHeight: 1,
      fontFamily: "Consolas, 'Courier New', monospace",
      theme: readTerminalTheme(),
    });

    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);

    // TASK-TERM-007: in-scrollback search
    const searchAddon = new SearchAddon();
    term.loadAddon(searchAddon);

    term.open(containerRef.current);

    termRef.current = term;
    fitAddonRef.current = fitAddon;
    searchAddonRef.current = searchAddon;

    // Ctrl/Cmd+F opens search, Escape (while search is open) closes it —
    // both need to be intercepted before xterm's own key handling.
    term.attachCustomKeyEventHandler((event) => {
      if (event.type !== "keydown") return true;
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f") {
        event.preventDefault();
        setIsSearchOpen(true);
        return false;
      }
      if (event.key === "Escape" && isSearchOpenRef.current) {
        event.preventDefault();
        setIsSearchOpen(false);
        return false;
      }
      return true;
    });

    const resultsDisposable = searchAddon.onDidChangeResults((event) => {
      setSearchResult({ index: event.resultIndex, count: event.resultCount });
    });

    // Forward user typing to main process
    const onDataDisposable = term.onData((data) => {
      writeTerminalInput(sessionId, data);
    });

    // Replay anything printed before this pane existed, then stream live output.
    attachedSessions.add(sessionId);
    for (const chunk of pendingOutput.get(sessionId) ?? []) term.write(chunk);
    pendingOutput.delete(sessionId);
    const unsubscribeData = window.conflux.events.onTerminalData((event) => {
      if (event.sessionId === sessionId) {
        term.write(event.data);
      }
    });

    const handleResize = () => {
      if (!containerRef.current || containerRef.current.clientWidth === 0) return;
      try {
        fitAddon.fit();
        if (term.cols > 0 && term.rows > 0) {
          void window.conflux.terminal.resize({
            sessionId,
            cols: term.cols,
            rows: term.rows,
          });
        }
      } catch {
        // ignore transient layout measurement error
      }
    };

    const resizeObserver = new ResizeObserver(() => {
      handleResize();
    });
    resizeObserver.observe(containerRef.current);

    const timer = setTimeout(handleResize, 50);

    return () => {
      clearTimeout(timer);
      resizeObserver.disconnect();
      onDataDisposable.dispose();
      unsubscribeData();
      attachedSessions.delete(sessionId);
      resultsDisposable.dispose();
      fitAddon.dispose();
      searchAddon.dispose();
      term.dispose();
      termRef.current = null;
      fitAddonRef.current = null;
      searchAddonRef.current = null;
    };
  }, [sessionId]);

  useEffect(() => {
    if (isActive && termRef.current && fitAddonRef.current) {
      const timer = setTimeout(() => {
        try {
          fitAddonRef.current?.fit();
          if (focusOnActivate) termRef.current?.focus();
        } catch {
          // ignore
        }
      }, 20);
      return () => clearTimeout(timer);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only a change of tab focuses
  }, [isActive]);

  useEffect(() => {
    if (isSearchOpen) {
      searchInputRef.current?.focus();
    } else {
      searchAddonRef.current?.clearDecorations();
      setSearchResult(null);
    }
  }, [isSearchOpen]);

  const runSearch = (term: string, direction: "next" | "previous", incremental: boolean) => {
    const addon = searchAddonRef.current;
    if (!addon) return;
    if (!term) {
      addon.clearDecorations();
      setSearchResult(null);
      return;
    }
    const options: ISearchOptions = { incremental, decorations: searchDecorations };
    if (direction === "next") addon.findNext(term, options);
    else addon.findPrevious(term, options);
  };

  const handleSearchChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const value = e.target.value;
    setSearchTerm(value);
    runSearch(value, "next", true);
  };

  const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      runSearch(searchTerm, e.shiftKey ? "previous" : "next", false);
    } else if (e.key === "Escape") {
      e.preventDefault();
      setIsSearchOpen(false);
      termRef.current?.focus();
    }
  };

  return (
    <div
      data-testid={`terminal-pane-wrapper-${sessionId}`}
      style={{
        position: "relative",
        display: isActive ? "block" : "none",
        width: "100%",
        height: "100%",
      }}
    >
      <div
        ref={containerRef}
        className="terminal-pane"
        data-session-id={sessionId}
        style={{
          width: "100%",
          height: "100%",
          minHeight: "120px",
          overflow: "hidden",
          backgroundColor: "var(--surface-terminal)",
        }}
      />

      {isSearchOpen && (
        <div
          className="terminal-search-bar absolute right-3 top-2 z-10 flex items-center gap-1 rounded-md border border-border bg-surface-overlay p-1 shadow-popover animate-slide-down"
          data-testid="terminal-search-bar"
          role="search"
        >
          <Search className="ml-1 size-3.5 text-fg-subtle" aria-hidden="true" />
          <input
            ref={searchInputRef}
            type="text"
            value={searchTerm}
            onChange={handleSearchChange}
            onKeyDown={handleSearchKeyDown}
            placeholder="Find in terminal"
            aria-label="Find in terminal"
            className="h-6 w-44 rounded-sm border border-border bg-surface-sunken px-2 text-xs text-fg outline-none placeholder:text-fg-subtle focus:border-border-focus focus-visible:shadow-none"
          />
          <span className="min-w-12 text-center font-mono text-2xs text-fg-subtle tabular-nums">
            {searchResult ? (searchResult.count > 0 ? `${searchResult.index + 1}/${searchResult.count}` : "0/0") : ""}
          </span>
          <button type="button" onClick={() => runSearch(searchTerm, "previous", false)} aria-label="Previous match" title="Previous match (Shift+Enter)" className={searchButtonClass}>
            <ChevronUp className="size-3.5" aria-hidden="true" />
          </button>
          <button type="button" onClick={() => runSearch(searchTerm, "next", false)} aria-label="Next match" title="Next match (Enter)" className={searchButtonClass}>
            <ChevronDown className="size-3.5" aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={() => {
              setIsSearchOpen(false);
              termRef.current?.focus();
            }}
            aria-label="Close search"
            title="Close (Esc)"
            className={searchButtonClass}
          >
            <X className="size-3.5" aria-hidden="true" />
          </button>
        </div>
      )}
    </div>
  );
};

const searchButtonClass =
  "flex size-6 items-center justify-center rounded-sm text-fg-muted transition-ui hover:bg-surface-hover hover:text-fg outline-none focus-visible:shadow-[var(--focus-ring)]";
