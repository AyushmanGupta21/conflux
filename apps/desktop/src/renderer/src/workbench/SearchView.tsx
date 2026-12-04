import * as React from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Search, Loader2, ChevronDown } from "lucide-react";
import type { SearchMatch } from "@conflux/ipc";
import { cn } from "../lib/cn";
import { Input } from "../components/ui/input";
import { PanelHeader } from "../components/ui/resizable";
import { EmptyState } from "../components/ui/empty-state";
import { useWorkspaceStore } from "./workspaceStore";
import { useEditorStore } from "../editor/editorStore";
import { fileIconFor } from "./fileIcons";

type SearchKind = "all" | "content" | "path" | "symbol";

/**
 * Search side-bar view (docs/ui-ux.md §18-§19): files, content and symbols
 * grouped by file, each result opening its file.
 */
export function SearchView(): JSX.Element {
  const workspaceId = useWorkspaceStore((s) => s.workspace?.workspaceId ?? null);
  const openFile = useEditorStore((s) => s.openFile);
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState<SearchKind>("content");
  const [matches, setMatches] = useState<SearchMatch[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    const trimmed = query.trim();
    if (!workspaceId || !trimmed) {
      setMatches([]);
      setIsLoading(false);
      setError(null);
      return;
    }
    let cancelled = false;
    setIsLoading(true);
    const timer = setTimeout(async () => {
      const result = await window.conflux.search.query({ workspaceId, query: trimmed, type: kind, maxResults: 500 });
      if (cancelled) return;
      setIsLoading(false);
      if (!result.ok) {
        setError(result.error.message);
        setMatches([]);
        return;
      }
      setError(null);
      setMatches(result.data.matches);
    }, 120);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [query, kind, workspaceId]);

  const grouped = useMemo(() => {
    const map = new Map<string, SearchMatch[]>();
    for (const m of matches) {
      const list = map.get(m.relativePath) ?? [];
      list.push(m);
      map.set(m.relativePath, list);
    }
    return Array.from(map.entries());
  }, [matches]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PanelHeader title="Search" />
      <div className="flex flex-col gap-1.5 px-3 pb-2">
        <Input
          ref={inputRef}
          size="sm"
          placeholder="Search"
          value={query}
          disabled={!workspaceId}
          onChange={(e) => setQuery(e.target.value)}
          trailing={<Loader2 className={cn("animate-spin-slow", !isLoading && "invisible")} />}
          aria-label="Search workspace"
          data-testid="search-view-input"
        />
        <div className="flex items-center gap-0.5 text-[12px]" role="radiogroup" aria-label="Search scope">
          {(
            [
              ["content", "Text"],
              ["path", "Files"],
              ["symbol", "Symbols"],
              ["all", "All"],
            ] as const
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              role="radio"
              aria-checked={kind === value}
              onClick={() => setKind(value)}
              className={cn(
                "h-[20px] rounded-[3px] px-1.5 outline-none focus-visible:shadow-[var(--focus-ring)]",
                kind === value ? "bg-surface-active text-fg-strong" : "text-fg-muted hover:bg-surface-hover hover:text-fg",
              )}
            >
              {label}
            </button>
          ))}
        </div>
        {query.trim() && !isLoading && matches.length > 0 ? (
          <p className="text-[12px] text-fg-muted" data-testid="search-summary">
            {matches.length >= 500 ? "500+" : matches.length} {matches.length === 1 ? "result" : "results"} in {grouped.length}{" "}
            {grouped.length === 1 ? "file" : "files"}
          </p>
        ) : null}
      </div>

      <div className="min-h-0 flex-1 overflow-auto">
        {error ? (
          <EmptyState tone="danger" compact title="Search failed" description={error} />
        ) : !query.trim() ? (
          null
        ) : !isLoading && matches.length === 0 ? (
          <p className="px-3 text-[13px] text-fg-muted">No results found.</p>
        ) : (
          <ul aria-label="Search results">
            {grouped.map(([path, items]) => {
              const spec = fileIconFor(path.split("/").pop() ?? path);
              const Icon = spec.icon;
              return (
                <li key={path}>
                  <button
                    type="button"
                    onClick={() => void openFile(path)}
                    className="flex h-[22px] w-full items-center gap-1.5 pl-2 pr-3 text-left text-[13px] text-fg hover:bg-surface-hover"
                    title={path}
                  >
                    <ChevronDown className="size-4 shrink-0 text-fg-muted" aria-hidden="true" />
                    <Icon className={cn("size-4 shrink-0", spec.className)} aria-hidden="true" />
                    <span className="shrink-0 truncate">{path.split("/").pop()}</span>
                    <span className="min-w-0 truncate text-[12px] text-fg-muted">{path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : ""}</span>
                    <span className="ml-auto min-w-[18px] shrink-0 rounded-full bg-[var(--badge-bg)] px-1.5 text-center text-[11px] leading-[18px] text-[var(--badge-fg)] tabular-nums">
                      {items.filter((m) => m.matchType !== "path").length || items.length}
                    </span>
                  </button>
                  {items
                    .filter((m) => m.matchType !== "path")
                    .slice(0, 50)
                    .map((m, i) => (
                      <button
                        key={`${m.lineNumber ?? 0}-${i}`}
                        type="button"
                        onClick={() => void openFile(m.relativePath)}
                        className="flex h-[22px] w-full items-center gap-2 pl-[52px] pr-3 text-left text-[13px] text-fg hover:bg-surface-hover"
                        title={m.lineNumber !== undefined ? `Line ${m.lineNumber}` : undefined}
                      >
                        {m.matchType === "symbol" ? <span className="shrink-0 text-[12px] text-fg-muted">{m.symbolKind ?? "symbol"}</span> : null}
                        <span className="truncate">
                          <Highlight text={m.symbolName ?? m.preview ?? ""} query={query.trim()} />
                        </span>
                      </button>
                    ))}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}

/** Highlights the matched text like VS Code's search results. */
function Highlight({ text, query }: { text: string; query: string }): JSX.Element {
  if (!query) return <>{text}</>;
  const lower = text.toLowerCase();
  const needle = query.toLowerCase();
  const parts: React.ReactNode[] = [];
  let from = 0;
  for (let at = lower.indexOf(needle); at !== -1 && parts.length < 20; at = lower.indexOf(needle, from)) {
    if (at > from) parts.push(text.slice(from, at));
    parts.push(
      <mark key={at} className="rounded-[2px] bg-[rgba(234,92,0,0.33)] text-inherit">
        {text.slice(at, at + needle.length)}
      </mark>,
    );
    from = at + needle.length;
  }
  parts.push(text.slice(from));
  return <>{parts}</>;
}
