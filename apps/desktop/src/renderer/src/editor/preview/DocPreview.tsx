import * as React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Eye, Info, X } from "lucide-react";
import { monaco } from "../monacoSetup";
import { getLoadedModel } from "../monacoModels";
import { useEditorStore } from "../editorStore";
import { useCollabStatus } from "../collabStatus";
import { normalizePath } from "../sharedBuffers";
import { TeammatesOnFile } from "../../shared/presence";
import { Button } from "../../components/ui/button";
import { Tooltip } from "../../components/ui/tooltip";
import { EmptyState } from "../../components/ui/empty-state";
import { SkeletonLines } from "../../components/ui/skeleton";
import { ErrorBoundary } from "../../components/ErrorBoundary";
import { toast } from "../../components/ui/toaster";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogTitle,
} from "../../components/ui/alert-dialog";
import { parseMarkdown, type HrefKind } from "./markdown";
import { MarkdownView } from "./MarkdownView";
import { lastEditorScroll, onEditorScroll, previewKindFor, usePreviewStore } from "./previewStore";

/** Debounce for live updates: fast enough to feel live, slow enough not to re-render per key. */
export const PREVIEW_DEBOUNCE_MS = 120;
/** Beyond this the preview shows the first part only. */
export const PREVIEW_MAX_CHARS = 1_000_000;
const HEADING_ID_PREFIX = "preview-";

function basename(relativePath: string): string {
  return relativePath.split(/[\\/]/).pop() ?? relativePath;
}

/**
 * The live text of an open file: the Monaco model when the editor has one (so local typing,
 * teammates' Yjs edits and agents' live edits all show), else the tab's loaded content.
 */
function useLiveText(relativePath: string): { text: string | null; loadState: "loading" | "ready" | "error" | "closed"; error?: string | undefined } {
  const tab = useEditorStore((s) => s.tabs.find((t) => t.relativePath === relativePath));
  const [modelText, setModelText] = useState<string | null>(null);
  const [modelTick, setModelTick] = useState(0);

  // A model created after the preview opened (tab still loading, or reopened).
  useEffect(() => {
    const sub = monaco.editor.onDidCreateModel(() => setModelTick((t) => t + 1));
    return () => sub.dispose();
  }, []);

  useEffect(() => {
    const model = getLoadedModel(relativePath);
    if (!model) {
      setModelText(null);
      return undefined;
    }
    setModelText(model.getValue());
    let timer: ReturnType<typeof setTimeout> | undefined;
    const change = model.onDidChangeContent(() => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => setModelText(model.getValue()), PREVIEW_DEBOUNCE_MS);
    });
    const dispose = model.onWillDispose(() => setModelTick((t) => t + 1));
    return () => {
      if (timer) clearTimeout(timer);
      change.dispose();
      dispose.dispose();
    };
  }, [relativePath, modelTick, tab?.loadState]);

  if (!tab) return { text: null, loadState: "closed" };
  if (tab.loadState !== "ready") return { text: null, loadState: tab.loadState, error: tab.errorMessage };
  return { text: modelText ?? tab.content, loadState: "ready" };
}

/** Editor → preview scroll sync: align the block for the editor's top line with the top. */
function syncScroll(container: HTMLElement, topLine: number): void {
  if (topLine <= 1.01) {
    container.scrollTop = 0;
    return;
  }
  const nodes = container.querySelectorAll<HTMLElement>("[data-line]");
  if (nodes.length === 0) return;
  let before: HTMLElement | null = null;
  let beforeLine = 0;
  let after: HTMLElement | null = null;
  let afterLine = 0;
  for (const node of nodes) {
    const line = Number(node.dataset.line);
    if (line <= topLine) {
      before = node;
      beforeLine = line;
    } else {
      after = node;
      afterLine = line;
      break;
    }
  }
  const base = container.getBoundingClientRect().top - container.scrollTop;
  const topOf = (el: HTMLElement): number => el.getBoundingClientRect().top - base;
  if (!before) {
    container.scrollTop = 0;
    return;
  }
  let target = topOf(before);
  if (after && afterLine > beforeLine) {
    const fraction = Math.min(1, (topLine - beforeLine) / (afterLine - beforeLine));
    target += (topOf(after) - target) * fraction;
  }
  container.scrollTop = Math.max(0, target - 12);
}

export function DocPreview({ relativePath }: { relativePath: string }): JSX.Element {
  const kind = previewKindFor(relativePath) ?? "markdown";
  const name = basename(relativePath);
  const close = usePreviewStore((s) => s.close);
  const live = useCollabStatus((s) => s.byPath[normalizePath(relativePath)]?.live ?? false);
  const { text, loadState, error } = useLiveText(relativePath);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [externalUrl, setExternalUrl] = useState<string | null>(null);

  const truncated = text !== null && text.length > PREVIEW_MAX_CHARS;
  const source = useMemo(() => {
    if (text === null || !truncated) return text;
    const cut = text.lastIndexOf("\n", PREVIEW_MAX_CHARS);
    return text.slice(0, cut > 0 ? cut : PREVIEW_MAX_CHARS);
  }, [text, truncated]);

  // Follow the editor's scroll position for this file.
  useEffect(() => {
    if (kind !== "markdown") return undefined;
    const apply = (path: string, topLine: number): void => {
      if (path === relativePath && scrollRef.current) syncScroll(scrollRef.current, topLine);
    };
    return onEditorScroll(apply);
  }, [relativePath, kind]);
  // …and start where the editor already is.
  const hasContent = source !== null && source.trim() !== "";
  useEffect(() => {
    if (!hasContent || kind !== "markdown") return;
    const top = lastEditorScroll(relativePath);
    if (top !== undefined && scrollRef.current) syncScroll(scrollRef.current, top);
  }, [relativePath, hasContent, kind]);

  const onLink = useCallback(
    (target: HrefKind) => {
      switch (target.kind) {
        case "anchor": {
          const el = scrollRef.current?.querySelector(`[id="${CSS.escape(HEADING_ID_PREFIX + target.id)}"]`);
          el?.scrollIntoView({ block: "start" });
          return;
        }
        case "external":
          setExternalUrl(target.url);
          return;
        case "workspace": {
          const store = useEditorStore.getState();
          const existing = store.tabs.find((t) => normalizePath(t.relativePath) === target.path);
          if (existing) store.setActiveTab(existing.relativePath);
          else void store.openFile(target.path);
          return;
        }
        case "blocked":
          toast.warning("This link is not opened", { description: target.reason });
      }
    },
    [],
  );

  const isMail = externalUrl?.startsWith("mailto:") ?? false;

  return (
    <section className="doc-preview flex h-full min-h-0 flex-col bg-surface-editor" aria-label={`Preview of ${name}`} data-testid="doc-preview" data-path={relativePath}>
      <header className="flex h-[var(--shell-tab-height)] shrink-0 items-center gap-2 border-b border-border-subtle bg-surface-base pl-3 pr-1.5 text-[13px] text-fg">
        <Eye className="size-3.5 shrink-0 text-fg-muted" aria-hidden="true" />
        <span className="min-w-0 truncate" title={relativePath}>
          Preview {name}
        </span>
        {live ? (
          <span className="flex shrink-0 items-center gap-1 text-2xs text-live" data-testid="doc-preview-live">
            <span className="size-1.5 rounded-pill bg-live" aria-hidden="true" />
            Live
          </span>
        ) : null}
        <TeammatesOnFile relativePath={normalizePath(relativePath)} />
        <span className="flex-1" />
        <Tooltip content="Close preview">
          <Button variant="ghost" size="icon-sm" aria-label="Close preview" onClick={close} data-testid="doc-preview-close">
            <X />
          </Button>
        </Tooltip>
      </header>

      {kind === "html" ? (
        <div className="flex shrink-0 items-center gap-1.5 border-b border-border-subtle bg-surface-base px-3 py-1 text-2xs text-fg-subtle" data-testid="doc-preview-sandbox-note">
          <Info className="size-3 shrink-0" aria-hidden="true" />
          Scripts are not run in this preview.
        </div>
      ) : null}
      {truncated ? (
        <div role="status" className="flex shrink-0 items-center gap-1.5 border-b border-warn/40 bg-warn-bg px-3 py-1 text-2xs text-fg" data-testid="doc-preview-truncated">
          <Info className="size-3 shrink-0 text-warn" aria-hidden="true" />
          This file is larger than 1 MB, so only the first part is shown.
        </div>
      ) : null}

      <div ref={scrollRef} className="min-h-0 flex-1 overflow-auto" data-testid="doc-preview-scroll">
        {loadState === "loading" ? (
          <div className="p-5" role="status" aria-label="Loading preview">
            <SkeletonLines lines={5} />
          </div>
        ) : loadState === "error" ? (
          <EmptyState tone="danger" title={`Could not load ${name}.`} description={error ?? "The file could not be read."} />
        ) : loadState === "closed" ? (
          <EmptyState title="The file is no longer open." action={<Button onClick={close}>Close preview</Button>} />
        ) : !hasContent ? (
          <EmptyState title="Nothing to preview yet." description={`Start typing in ${name}; the preview updates as you type.`} data-testid="doc-preview-empty" />
        ) : (
          <ErrorBoundary region="Preview" resetKey={source}>
            {kind === "markdown" ? <MarkdownBody source={source!} documentPath={normalizePath(relativePath)} onLink={onLink} /> : <HtmlBody source={source!} name={name} />}
          </ErrorBoundary>
        )}
      </div>

      <AlertDialog open={externalUrl !== null} onOpenChange={(open) => !open && setExternalUrl(null)}>
        <AlertDialogContent data-testid="doc-preview-open-link">
          <AlertDialogTitle>{isMail ? "Copy this email address?" : "Open this link in your browser?"}</AlertDialogTitle>
          <AlertDialogDescription>
            The link comes from {name}. {isMail ? "Email links are not opened from the preview." : "Make sure you trust where it goes."}
          </AlertDialogDescription>
          <code className="block max-h-24 overflow-auto break-all rounded-sm bg-surface-sunken px-2 py-1 text-xs text-fg">{externalUrl}</code>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (!externalUrl) return;
                if (isMail) {
                  void navigator.clipboard.writeText(decodeURIComponent(externalUrl.slice("mailto:".length).split("?")[0] ?? ""));
                  toast.success("Email address copied");
                } else {
                  // The window's new-window handler hands http(s) URLs to the system browser.
                  window.open(externalUrl, "_blank", "noopener,noreferrer");
                }
              }}
            >
              {isMail ? "Copy address" : "Open link"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}

function MarkdownBody({ source, documentPath, onLink }: { source: string; documentPath: string; onLink: (target: HrefKind) => void }): JSX.Element {
  const blocks = useMemo(() => parseMarkdown(source, { idPrefix: HEADING_ID_PREFIX }), [source]);
  return (
    <article className="md-preview" data-testid="markdown-preview">
      <MarkdownView blocks={blocks} documentPath={documentPath} onLink={onLink} />
    </article>
  );
}

/**
 * HTML and SVG: a static view in a fully sandboxed frame (no scripts, no same-origin, no
 * forms, no popups). The frame inherits the window's CSP, so remote images and frames stay
 * blocked as well.
 */
function HtmlBody({ source, name }: { source: string; name: string }): JSX.Element {
  return <iframe className="block h-full w-full border-0 bg-white" sandbox="" srcDoc={source} title={`Preview of ${name}`} data-testid="html-preview" referrerPolicy="no-referrer" />;
}
