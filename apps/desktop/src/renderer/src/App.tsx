import { useEffect, useState } from "react";
import { Workbench } from "./workbench/Workbench";
import { ErrorBoundary } from "./components/ErrorBoundary";

type BootState = { status: "booting" } | { status: "ready" } | { status: "error"; message: string };

/**
 * Root: verifies the preload bridge once, then renders the workbench.
 * A bridge failure is a hard error (the renderer has no other path to the OS).
 */
export function App(): JSX.Element {
  const [boot, setBoot] = useState<BootState>({ status: "booting" });

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const version = await window.conflux.app.getVersion();
        if (!version.ok) throw new Error(version.error.message);
        const ping = await window.conflux.app.ping({ message: "hello from renderer" });
        if (!ping.ok) throw new Error(ping.error.message);
        if (!cancelled) setBoot({ status: "ready" });
      } catch (error) {
        if (!cancelled) setBoot({ status: "error", message: error instanceof Error ? error.message : String(error) });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  if (boot.status === "error") {
    return (
      <div role="alert" className="flex h-screen w-screen flex-col items-center justify-center gap-2 bg-surface-base p-8 text-center">
        <p className="text-label text-danger">Desktop shell unreachable</p>
        <p className="max-w-[48ch] text-sm text-fg-muted">
          The renderer could not reach the main process over IPC. Restart CONFLUX; if this persists, export a support
          bundle from a working session.
        </p>
        <code className="rounded-sm bg-surface-sunken px-2 py-1 text-xs text-danger">{boot.message}</code>
      </div>
    );
  }

  return (
    <ErrorBoundary region="Workbench" fullscreen>
      <Workbench />
    </ErrorBoundary>
  );
}
