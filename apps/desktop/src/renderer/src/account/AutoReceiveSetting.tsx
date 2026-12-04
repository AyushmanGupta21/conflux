import * as React from "react";
import { useState } from "react";
import { Switch } from "../components/ui/switch";
import { useAutoReceive } from "../team/autoReceive";

/**
 * Account settings: automatic receive for the shared project linked to this folder (G4). The
 * person's answer to the one-time question, changeable here at any time.
 */
export function AutoReceiveSetting(): JSX.Element | null {
  const projectId = useAutoReceive((s) => s.projectId);
  const mode = useAutoReceive((s) => s.mode);
  const loadError = useAutoReceive((s) => s.error);
  const setMode = useAutoReceive((s) => s.setMode);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!projectId) return null;
  const on = mode === "on";
  const toggle = async (next: boolean): Promise<void> => {
    setBusy(true);
    setError(null);
    const r = await setMode(next ? "on" : "off");
    setBusy(false);
    if (!r.ok) setError(r.error);
  };
  return (
    <section className="flex flex-col gap-1.5" aria-labelledby="account-auto-receive-label" data-testid="account-auto-receive">
      <div className="flex items-center gap-3">
        <div className="flex min-w-0 flex-col">
          <span id="account-auto-receive-label" className="text-heading">
            Receive teammates&apos; finished changes automatically
          </span>
          <span className="text-xs text-fg-subtle">
            For the shared project linked to this folder. Merged three ways; conflicts are kept aside and files that can run code always wait for you.
            {mode === "ask" ? " Not decided yet: you will be asked when changes first arrive." : ""}
          </span>
        </div>
        <Switch
          className="ml-auto"
          checked={on}
          disabled={busy || mode === null}
          onCheckedChange={(v) => void toggle(v)}
          aria-labelledby="account-auto-receive-label"
          data-testid="account-auto-receive-switch"
        />
      </div>
      {mode === null && !loadError ? <span className="text-xs text-fg-subtle" role="status">Loading…</span> : null}
      {error || loadError ? (
        <span className="text-xs text-danger" role="alert">
          {error ?? loadError}
        </span>
      ) : null}
    </section>
  );
}
