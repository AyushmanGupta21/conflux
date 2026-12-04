import { useMemo } from "react";
import { useTeamStore } from "./teamStore";
import { useTeamSignals } from "./teamSignals";
import { taskNumbers, verifyLabel } from "./planModel";

/**
 * The status bar's verify item for the shared plan, as on the website: "⟳ Verifying #2…" while an
 * agent of the project verifies a task (its `verifying` heartbeat, or this device's own run
 * checking right now), then "✓ #2 verified" for a few seconds (first while it shows). Null when neither applies, so
 * the checks badge (verification/VerificationBadge.tsx) shows its own state.
 */
export function useTeamVerifyLabel(): { text: string; state: "running" | "ok" } | null {
  const status = useTeamStore((s) => s.status);
  const local = useTeamStore((s) => s.localWorkItems);
  const verifying = useTeamSignals((s) => s.verifying);
  const verified = useTeamSignals((s) => s.verified);
  return useMemo(() => {
    // Just verified: the newest fact, for a few seconds. It wins over "Verifying #n…" from the
    // team's last snapshot (which can still show the agent verifying the task it finished).
    if (verified) return { text: verified.label, state: "ok" };
    const own = Object.values(verifying).find((v) => v.running && v.sharedTaskId);
    if (own && status) {
      const n = taskNumbers(status, local).get(own.sharedTaskId!);
      return { text: n !== undefined ? `Verifying #${n}…` : "Verifying…", state: "running" };
    }
    const fromTeam = status ? verifyLabel(status, local) : null;
    if (fromTeam) return { text: fromTeam, state: "running" };
    return null;
  }, [status, local, verifying, verified]);
}
