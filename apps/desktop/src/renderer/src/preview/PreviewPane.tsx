import * as React from "react";
import { useEffect, useRef, useState } from "react";
import { ExternalLink, Monitor, Play, RotateCw, Smartphone, Square, Tablet, X } from "lucide-react";
import { cn } from "../lib/cn";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Switch } from "../components/ui/switch";
import { Tooltip } from "../components/ui/tooltip";
import { EmptyState } from "../components/ui/empty-state";
import { Skeleton } from "../components/ui/skeleton";
import { useWorkbenchStore } from "../workbench/workbenchStore";
import { usePreviewStore } from "./previewStore";
import { DEVICE_WIDTHS, createDebouncer, isOpenableExternally, shouldReloadOnChange, type DeviceWidth } from "./previewLogic";

/** How long the frame may take to load before we say nothing is answering. */
const LOAD_TIMEOUT_MS = 15_000;
const RELOAD_DEBOUNCE_MS = 300;
const UPDATED_DOT_MS = 2_000;

/**
 * Sandbox for the framed app. The page is served from a loopback origin that is never the
 * renderer's own origin (checked in `checkPreviewUrl`), so `allow-same-origin` only lets the
 * app keep its own storage/cookies; it cannot reach the renderer or Tauri IPC (the IPC bridge
 * and invoke key are injected into the main frame only, and the capability is local-only).
 */
const FRAME_SANDBOX = "allow-scripts allow-forms allow-same-origin allow-popups allow-modals";

const DEVICES: Array<{ id: DeviceWidth; label: string; icon: React.ElementType }> = [
  { id: "desktop", label: "Desktop", icon: Monitor },
  { id: "tablet", label: "Tablet (768 px)", icon: Tablet },
  { id: "mobile", label: "Mobile (390 px)", icon: Smartphone },
];

/** Opens an http(s) URL in the system browser via the window's new-window handler. */
export function openInBrowser(url: string): void {
  if (!isOpenableExternally(url)) return;
  window.open(url, "_blank", "noopener,noreferrer");
}

/**
 * Live preview (beside the editor group): frames the project's local dev server and reloads it
 * when files change. States: detecting (loading), no dev server (empty), starting, framed,
 * slow/unreachable (error), refused non-loopback URL, server stopped.
 */
export function PreviewPane({ workspaceId }: { workspaceId: string }): JSX.Element {
  const setPreviewOpen = useWorkbenchStore((s) => s.setPreviewOpen);
  const state = usePreviewStore();
  const { url, device, reloadOnSave, detection, detecting, detectError, server, startError, refusal, reloadNonce, changeReloadAt } = state;

  const [address, setAddress] = useState(url ?? "");
  const [frameStatus, setFrameStatus] = useState<"loading" | "loaded" | "unreachable">("loading");
  const [showUpdated, setShowUpdated] = useState(false);
  const addressRef = useRef<HTMLInputElement>(null);

  // Bind to the workspace and look for a dev script.
  useEffect(() => {
    usePreviewStore.getState().setWorkspace(workspaceId);
    void usePreviewStore.getState().detect();
  }, [workspaceId]);

  // Keep the address bar in sync with navigations (manual or detected).
  useEffect(() => {
    if (url) setAddress(url);
  }, [url]);

  // Each (re)load gets a fresh loading state and a timeout.
  useEffect(() => {
    if (!url || refusal) return;
    setFrameStatus("loading");
    const timer = window.setTimeout(() => setFrameStatus((s) => (s === "loading" ? "unreachable" : s)), LOAD_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [url, reloadNonce, refusal]);

  // "Updated" dot after a reload caused by a file change.
  useEffect(() => {
    if (!changeReloadAt) return;
    setShowUpdated(true);
    const timer = window.setTimeout(() => setShowUpdated(false), UPDATED_DOT_MS);
    return () => window.clearTimeout(timer);
  }, [changeReloadAt]);

  // Reload on save: debounce bursts of workspace file events.
  useEffect(() => {
    const debouncer = createDebouncer(() => usePreviewStore.getState().reload("change"), RELOAD_DEBOUNCE_MS);
    const off = window.conflux.events.onWorkspaceFileChanged((event) => {
      const s = usePreviewStore.getState();
      const hotReload = s.server?.hotReload ?? (s.detection?.kind === "script" ? s.detection.dev.hotReload : false);
      const reload = shouldReloadOnChange({
        reloadOnSave: s.reloadOnSave,
        hotReload,
        hasPage: !!s.url && !s.refusal,
        relativePath: event.relativePath,
        isDirectory: event.isDirectory,
      });
      if (reload) debouncer.trigger();
    });
    return () => {
      off();
      debouncer.cancel();
    };
  }, []);

  const serverActive = server !== null && server.status !== "exited";
  const hotReload = server?.hotReload ?? (detection?.kind === "script" ? detection.dev.hotReload : false);
  const canStart = detection?.kind === "script" && !serverActive;
  const width = DEVICE_WIDTHS[device];

  const submitAddress = (event: React.FormEvent): void => {
    event.preventDefault();
    usePreviewStore.getState().navigate(address);
  };

  let body: React.ReactNode;
  if (refusal) {
    const openable = refusal.url && isOpenableExternally(refusal.url) ? refusal.url : null;
    body = (
      <EmptyState
        tone="warn"
        data-testid="preview-refused"
        title={refusal.reason === "invalid" ? "That is not a valid address." : "This address can't be shown inside CONFLUX."}
        description={
          refusal.reason === "app-origin"
            ? "That is CONFLUX's own address. Enter your project's dev server URL."
            : "Only local dev servers (localhost, 127.0.0.1 or [::1] over http) open in the preview."
        }
        action={
          openable ? (
            <Button variant="secondary" size="sm" onClick={() => openInBrowser(openable)} data-testid="preview-refused-open-browser">
              <ExternalLink /> Open in browser
            </Button>
          ) : undefined
        }
      />
    );
  } else if (url) {
    body = (
      <div className="relative flex h-full min-h-0 justify-center overflow-auto bg-surface-sunken" data-testid="preview-stage">
        <div
          className={cn(
            "relative h-full max-w-full shrink-0 bg-white transition-[width] duration-300 ease-out motion-reduce:transition-none",
            width !== null && "border-x border-border-subtle",
          )}
          style={{ width: width === null ? "100%" : `${width}px` }}
          data-testid="preview-device"
          data-device={device}
        >
          <iframe
            key={`${url}#${reloadNonce}`}
            src={url}
            title="Live preview"
            sandbox={FRAME_SANDBOX}
            referrerPolicy="no-referrer"
            className="block h-full w-full border-0"
            data-testid="preview-frame"
            data-reload={reloadNonce}
            onLoad={() => setFrameStatus("loaded")}
          />
          {frameStatus === "loading" ? (
            <div className="pointer-events-none absolute inset-x-0 top-0 h-0.5 overflow-hidden" role="progressbar" aria-label="Loading preview" data-testid="preview-loading">
              <div className="h-full w-1/3 bg-primary animate-[cx-progress-indeterminate_1.2s_ease-in-out_infinite] motion-reduce:animate-none" />
            </div>
          ) : null}
          {frameStatus === "unreachable" ? (
            <div className="absolute inset-0 bg-surface-base/95">
              <EmptyState
                tone="danger"
                data-testid="preview-unreachable"
                title={`Nothing is answering at ${url}`}
                description={serverActive ? "The dev server may still be starting, or it is listening somewhere else." : "Start the dev server, or check the address."}
                action={
                  <>
                    <Button variant="secondary" size="sm" onClick={() => usePreviewStore.getState().reload()}>
                      <RotateCw /> Retry
                    </Button>
                    <Button variant="ghost" size="sm" onClick={() => openInBrowser(url)}>
                      <ExternalLink /> Open in browser
                    </Button>
                  </>
                }
              />
            </div>
          ) : null}
        </div>
      </div>
    );
  } else if (server && server.status === "starting") {
    body = (
      <div className="flex flex-col gap-3 px-5 py-4 text-[13px]" role="status" data-testid="preview-starting">
        <div className="h-0.5 w-full overflow-hidden rounded-pill bg-surface-hover">
          <div className="h-full w-1/3 bg-primary animate-[cx-progress-indeterminate_1.2s_ease-in-out_infinite] motion-reduce:animate-none" />
        </div>
        <p className="text-fg">Starting dev server…</p>
        <p className="text-fg-muted">
          Running <code className="font-mono text-fg">{server.command}</code> in the terminal. The preview opens when it prints a local URL.
        </p>
      </div>
    );
  } else if (detecting && !detection) {
    body = (
      <div className="flex flex-col gap-2 px-5 py-4" role="status" aria-label="Looking for a dev server" data-testid="preview-detecting">
        <Skeleton className="h-3 w-40" />
        <Skeleton className="h-3 w-56" />
        <Skeleton className="h-7 w-full" />
      </div>
    );
  } else if (detectError) {
    body = (
      <EmptyState
        tone="danger"
        title="Could not look for a dev server."
        description={detectError}
        action={
          <Button variant="secondary" size="sm" onClick={() => void usePreviewStore.getState().detect()}>
            <RotateCw /> Try again
          </Button>
        }
      />
    );
  } else if (detection?.kind === "script") {
    body = (
      <EmptyState
        data-testid="preview-empty"
        title="No preview running."
        description={
          <>
            Start <code className="font-mono text-fg">{detection.dev.command}</code> in a terminal and the preview opens on its local URL. You can also type a
            local address above.
          </>
        }
        action={
          <Button variant="primary" size="sm" onClick={() => void usePreviewStore.getState().startServer()} data-testid="preview-start-cta">
            <Play /> Start dev server
          </Button>
        }
      />
    );
  } else {
    body = (
      <EmptyState
        data-testid="preview-no-dev-server"
        title="No dev server found."
        description={
          detection?.kind === "static"
            ? "This looks like a static site. Serve it from the terminal (for example npx serve) and type its local address above."
            : "Add a dev, start or serve script to package.json, or type the local address of a running server above."
        }
        action={
          <Button variant="secondary" size="sm" onClick={() => void usePreviewStore.getState().detect()} disabled={detecting}>
            <RotateCw /> Check again
          </Button>
        }
      />
    );
  }

  return (
    <section className="flex h-full min-h-0 flex-col border-l border-border-subtle bg-surface-base" aria-label="Live preview" data-testid="preview-pane">
      {/* View title */}
      <div className="flex h-[var(--shell-panel-header-height)] shrink-0 items-center gap-1 px-2">
        <h2 className="px-1 text-[11px] uppercase text-fg-strong">Preview</h2>
        {showUpdated ? (
          <span className="ml-1 inline-flex items-center gap-1 text-[11px] text-fg-muted animate-fade-in" role="status" data-testid="preview-updated">
            <span className="size-1.5 rounded-pill bg-live animate-pulse-soft motion-reduce:animate-none" aria-hidden="true" />
            Updated
          </span>
        ) : null}
        <div className="ml-auto flex items-center gap-0.5">
          {serverActive ? (
            <Tooltip content={`Stop ${server.command}`}>
              <Button variant="ghost" size="icon-sm" aria-label="Stop dev server" onClick={() => void usePreviewStore.getState().stopServer()} data-testid="preview-stop">
                <Square />
              </Button>
            </Tooltip>
          ) : (
            <Tooltip content={canStart && detection?.kind === "script" ? `Start ${detection.dev.command}` : "No dev script found"}>
              <span>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Start dev server"
                  disabled={!canStart}
                  onClick={() => void usePreviewStore.getState().startServer()}
                  data-testid="preview-start"
                >
                  <Play />
                </Button>
              </span>
            </Tooltip>
          )}
          <span className="mx-1 h-4 w-px bg-border-subtle" aria-hidden="true" />
          <div className="flex items-center" role="group" aria-label="Device width">
            {DEVICES.map(({ id, label, icon: Icon }) => (
              <Tooltip key={id} content={label}>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={label}
                  aria-pressed={device === id}
                  className={cn(device === id && "bg-surface-active text-fg")}
                  onClick={() => usePreviewStore.getState().setDevice(id)}
                  data-testid={`preview-device-${id}`}
                >
                  <Icon />
                </Button>
              </Tooltip>
            ))}
          </div>
          <span className="mx-1 h-4 w-px bg-border-subtle" aria-hidden="true" />
          <Tooltip content={hotReload ? "Your dev server reloads the page itself" : "Reload the preview when files change"}>
            <label className="flex items-center gap-1.5 px-1 text-[12px] text-fg-muted">
              <Switch
                checked={reloadOnSave}
                onCheckedChange={(on) => usePreviewStore.getState().setReloadOnSave(on)}
                aria-label="Reload on save"
                data-testid="preview-reload-on-save"
              />
              Reload on save
            </label>
          </Tooltip>
          <Tooltip content="Close preview">
            <Button variant="ghost" size="icon-sm" aria-label="Close preview" onClick={() => setPreviewOpen(false)} data-testid="preview-close">
              <X />
            </Button>
          </Tooltip>
        </div>
      </div>

      {/* Address bar */}
      <form className="flex shrink-0 items-center gap-1 border-b border-border-subtle px-2 pb-1.5" onSubmit={submitAddress} role="search" aria-label="Preview address">
        <Tooltip content="Reload">
          <Button type="button" variant="ghost" size="icon-sm" aria-label="Reload preview" disabled={!url || !!refusal} onClick={() => usePreviewStore.getState().reload()} data-testid="preview-reload">
            <RotateCw />
          </Button>
        </Tooltip>
        <Input
          ref={addressRef}
          size="sm"
          value={address}
          onChange={(e) => setAddress(e.target.value)}
          placeholder="http://localhost:3000"
          aria-label="Preview URL"
          spellCheck={false}
          autoComplete="off"
          invalid={!!refusal}
          className="font-mono text-[12px]"
          data-testid="preview-url"
        />
        <Tooltip content="Open in browser">
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="Open in browser"
            disabled={!(refusal?.url ?? url)}
            onClick={() => {
              const target = refusal?.url ?? url;
              if (target) openInBrowser(target);
            }}
            data-testid="preview-open-browser"
          >
            <ExternalLink />
          </Button>
        </Tooltip>
      </form>

      {startError ? (
        <p className="shrink-0 border-b border-border-subtle px-3 py-1.5 text-[12px] text-danger" role="alert">
          {startError}
        </p>
      ) : null}
      {server && server.status === "exited" ? (
        <div className="flex shrink-0 items-center gap-2 border-b border-border-subtle px-3 py-1.5 text-[12px] text-fg-muted" role="status" data-testid="preview-server-exited">
          <span className="flex-1">Dev server stopped{server.exitCode !== undefined ? ` (exit code ${server.exitCode})` : ""}.</span>
          <Button variant="ghost" size="xs" onClick={() => void usePreviewStore.getState().startServer()}>
            <Play /> Restart
          </Button>
        </div>
      ) : null}

      <div className="min-h-0 flex-1">{body}</div>
    </section>
  );
}
