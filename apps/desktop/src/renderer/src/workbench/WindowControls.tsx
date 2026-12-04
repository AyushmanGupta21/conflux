import * as React from "react";
import { cn } from "../lib/cn";

/**
 * Windows-style caption buttons for the frameless window (VS Code layout: 46px wide,
 * full title-bar height, red hover on close). The window API is loaded lazily so the
 * renderer still runs in a plain browser (component tests, Storybook-style previews).
 */
type AppWindow = {
  minimize(): Promise<void>;
  toggleMaximize(): Promise<void>;
  close(): Promise<void>;
  isMaximized(): Promise<boolean>;
  onResized(cb: () => void): Promise<() => void>;
};

async function currentWindow(): Promise<AppWindow | null> {
  if (!("__TAURI_INTERNALS__" in window)) return null;
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  return getCurrentWindow();
}

export function WindowControls(): JSX.Element | null {
  const [win, setWin] = React.useState<AppWindow | null>(null);
  const [maximized, setMaximized] = React.useState(false);

  React.useEffect(() => {
    let unlisten: (() => void) | undefined;
    let alive = true;
    void currentWindow().then(async (w) => {
      if (!alive || !w) return;
      setWin(w);
      setMaximized(await w.isMaximized());
      unlisten = await w.onResized(() => void w.isMaximized().then(setMaximized));
    });
    return () => {
      alive = false;
      unlisten?.();
    };
  }, []);

  if (!win) return null;

  const base =
    "flex h-full w-[46px] items-center justify-center text-fg-muted outline-none transition-colors duration-100 hover:bg-surface-hover hover:text-fg focus-visible:bg-surface-hover";

  return (
    <div className="flex h-full items-stretch" data-testid="window-controls">
      <button type="button" aria-label="Minimize" className={base} onClick={() => void win.minimize()}>
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
          <path d="M0 5h10" stroke="currentColor" strokeWidth="1" />
        </svg>
      </button>
      <button type="button" aria-label={maximized ? "Restore" : "Maximize"} className={base} onClick={() => void win.toggleMaximize()}>
        {maximized ? (
          <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1">
            <path d="M2.5 2.5V.5h7v7h-2" />
            <rect x=".5" y="2.5" width="7" height="7" />
          </svg>
        ) : (
          <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1">
            <rect x=".5" y=".5" width="9" height="9" />
          </svg>
        )}
      </button>
      <button
        type="button"
        aria-label="Close"
        className={cn(base, "hover:bg-[#e81123] hover:text-white focus-visible:bg-[#e81123] focus-visible:text-white")}
        onClick={() => void win.close()}
      >
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
          <path d="M.5.5l9 9M9.5.5l-9 9" stroke="currentColor" strokeWidth="1" />
        </svg>
      </button>
    </div>
  );
}
