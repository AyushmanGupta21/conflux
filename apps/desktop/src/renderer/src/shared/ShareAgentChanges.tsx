import { useEffect, useState } from "react";
import { GitCompareArrows, Loader2 } from "lucide-react";
import { Switch } from "../components/ui/switch";
import { toast } from "../components/ui/toaster";

type Sharing = { shareAgentChanges: boolean | null; canChange: boolean };

/**
 * "Share agents' changes between devices" (slice 7): owners and admins turn it on or off for the
 * whole project; everyone else sees whether it is on. Read live from the server.
 */
export function ShareAgentChanges({ projectId }: { projectId: string }): JSX.Element | null {
  const [sharing, setSharing] = useState<Sharing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setSharing(null);
    setError(null);
    void window.conflux.cloud.getSharing({ projectId }).then((r) => {
      if (cancelled) return;
      if (r.ok) setSharing(r.data.sharing);
      else setError(r.error.message);
    });
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  const change = async (enabled: boolean): Promise<void> => {
    setSaving(true);
    const r = await window.conflux.cloud.setSharing({ projectId, enabled });
    setSaving(false);
    if (!r.ok) {
      toast.error("Could not change the setting", { description: r.error.message });
      return;
    }
    setSharing(r.data.sharing);
    toast.success(enabled ? "Agents' changes now reach every device" : "Agents' changes now stay on their own device");
  };

  // An older server without the setting: nothing to show.
  if (sharing && sharing.shareAgentChanges === null) return null;
  const on = sharing?.shareAgentChanges === true;
  return (
    <div className="mx-1.5 mb-2 flex items-center gap-2 text-xs text-fg-subtle" data-testid="shared-agent-changes">
      <GitCompareArrows className="size-3.5 shrink-0" aria-hidden="true" />
      <label htmlFor={`share-agent-changes-${projectId}`} className="min-w-0 flex-1 truncate">
        Share agents' changes between devices
        {error ? <span className="text-danger"> · {error}</span> : null}
        {sharing && !sharing.canChange ? <span> · only owners and admins can change this</span> : null}
      </label>
      {!sharing && !error ? <Loader2 className="size-3.5 animate-spin text-fg-muted motion-reduce:animate-none" aria-label="Loading" /> : null}
      <Switch
        id={`share-agent-changes-${projectId}`}
        checked={on}
        disabled={!sharing || !sharing.canChange || saving}
        onCheckedChange={(v) => void change(v)}
        data-testid="shared-agent-changes-switch"
      />
    </div>
  );
}
