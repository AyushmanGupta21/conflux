import * as React from "react";
import { useEffect, useState } from "react";
import { CloudOff, ExternalLink, KeyRound, Laptop, LogOut, Monitor, RefreshCw, ShieldAlert, ShieldCheck, UserRound, X } from "lucide-react";
import { Button } from "../components/ui/button";
import { Badge } from "../components/ui/badge";
import { HumanAvatar } from "../components/ui/avatar";
import { Input, Label, FieldError, FieldHint } from "../components/ui/input";
import { SkeletonLines } from "../components/ui/skeleton";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../components/ui/dialog";
import { AutoReceiveSetting } from "./AutoReceiveSetting";
import { DeviceLabelSetting } from "./DeviceLabelSetting";
import { useAccountStore } from "./accountStore";

function relative(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  if (diff < 60_000) return "just now";
  if (diff < 3_600_000) return `${Math.round(diff / 60_000)} min ago`;
  if (diff < 86_400_000) return `${Math.round(diff / 3_600_000)} h ago`;
  return new Date(iso).toLocaleDateString();
}

/**
 * Account dialog (TASK-AUTH-001/005/006/007): sign in through the system browser,
 * see who you are signed in as, manage signed-in devices, and sign out.
 */
export function AccountDialog(): JSX.Element {
  const { state, sessions, sessionsLoading, busy, error, dialogOpen, setDialogOpen, signIn, cancelSignIn, signOut, loadSessions, revokeSession } =
    useAccountStore();
  const [apiUrl, setApiUrl] = useState("");
  const [showServer, setShowServer] = useState(false);

  useEffect(() => {
    if (dialogOpen && state?.status === "signed_in") void loadSessions();
  }, [dialogOpen, state?.status, loadSessions]);

  useEffect(() => {
    if (state) setApiUrl(state.apiUrl);
  }, [state?.apiUrl]); // eslint-disable-line react-hooks/exhaustive-deps

  const signedIn = state?.status === "signed_in";

  return (
    <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
      <DialogContent size="md" data-testid="account-dialog" aria-describedby="account-dialog-desc">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <UserRound className="size-4 text-primary" aria-hidden="true" /> CONFLUX account
          </DialogTitle>
          <DialogDescription id="account-dialog-desc">
            {signedIn
              ? "Your account connects this device to shared projects, tasks and teammates."
              : "Sign in to collaborate on shared projects. Local work never requires an account."}
          </DialogDescription>
        </DialogHeader>

        <DialogBody className="flex flex-col gap-5">
          {!state ? (
            <SkeletonLines lines={3} />
          ) : signedIn && state.user ? (
            <>
              <section className="flex items-center gap-3 rounded-md border border-border-subtle bg-surface-raised p-3" data-testid="account-profile">
                <HumanAvatar name={state.user.display_name} src={state.user.avatar_url ?? undefined} size="lg" presence={state.offline ? "offline" : "online"} />
                <div className="flex min-w-0 flex-col">
                  <span className="truncate text-sm font-medium text-fg" data-testid="account-name">
                    {state.user.display_name}
                  </span>
                  <span className="truncate text-xs text-fg-muted" data-testid="account-email">
                    {state.user.email}
                  </span>
                  {state.organizations[0] ? (
                    <span className="truncate text-xs text-fg-subtle">
                      {state.organizations[0].name} · {state.organizations[0].role}
                    </span>
                  ) : null}
                </div>
                <div className="ml-auto flex flex-col items-end gap-1">
                  {state.offline ? (
                    <Badge tone="warn">
                      <CloudOff className="size-3" /> Offline
                    </Badge>
                  ) : (
                    <Badge tone="success">Connected</Badge>
                  )}
                  {state.credentialStorage === "memory" ? (
                    <Badge tone="outline" title="This system cannot encrypt credentials, so you will sign in again next launch.">
                      This session only
                    </Badge>
                  ) : null}
                </div>
              </section>

              <DeviceLabelSetting />

              <AutoReceiveSetting />

              <section className="flex flex-col gap-2" aria-labelledby="account-devices-label">
                <div className="flex items-center gap-2">
                  <span id="account-devices-label" className="text-heading">
                    Signed-in devices
                  </span>
                  <Button variant="ghost" size="xs" className="ml-auto" onClick={() => void loadSessions()} disabled={sessionsLoading} aria-label="Refresh devices">
                    <RefreshCw />
                  </Button>
                </div>
                {sessionsLoading && sessions.length === 0 ? (
                  <SkeletonLines lines={2} />
                ) : sessions.length === 0 ? (
                  <p className="text-xs text-fg-subtle">No active sessions.</p>
                ) : (
                  <ul className="flex flex-col gap-1" data-testid="account-sessions">
                    {sessions.map((s) => (
                      <li key={s.id} className="flex items-center gap-2 rounded-md border border-border-subtle px-3 py-2" data-testid={`account-session-${s.id}`}>
                        {s.current ? <Laptop className="size-4 text-primary" aria-hidden="true" /> : <Monitor className="size-4 text-fg-muted" aria-hidden="true" />}
                        <div className="flex min-w-0 flex-col">
                          <span className="truncate text-sm text-fg">
                            {s.deviceName ?? "Unknown device"}
                            {s.current ? <span className="ml-1.5 text-xs text-primary">(this device)</span> : null}
                          </span>
                          <span className="text-xs text-fg-subtle">
                            Active {relative(s.lastSeenAt)}
                            {s.clientVersion ? ` · v${s.clientVersion}` : ""}
                          </span>
                        </div>
                        {!s.current ? (
                          <Button
                            variant="ghost"
                            size="xs"
                            className="ml-auto text-danger"
                            onClick={() => void revokeSession(s.id)}
                            disabled={busy === "revoke"}
                            data-testid={`account-revoke-${s.id}`}
                          >
                            Sign out device
                          </Button>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </>
          ) : state.status === "signing_in" ? (
            <section className="flex flex-col items-center gap-3 py-4 text-center" data-testid="account-signing-in" aria-live="polite">
              <ExternalLink className="size-6 text-primary" aria-hidden="true" />
              <p className="text-sm text-fg">Continue in your browser</p>
              <p className="max-w-[44ch] text-xs text-fg-muted">
                We opened your browser to sign in. When you finish, CONFLUX picks up automatically. Your password is never entered in CONFLUX.
              </p>
              <Button variant="ghost" size="sm" onClick={() => void cancelSignIn()} data-testid="account-cancel-signin">
                <X /> Cancel
              </Button>
            </section>
          ) : (
            <section className="flex flex-col gap-3" data-testid="account-signed-out">
              {state.status === "expired" && state.user ? (
                <p className="flex items-start gap-2 rounded-md border border-warn/40 bg-warn/10 p-2 text-xs text-fg" role="status">
                  <ShieldAlert className="mt-0.5 size-3.5 shrink-0 text-warn" aria-hidden="true" />
                  Your session for {state.user.email} expired. Local files and unsynced work are kept; sign in again to reconnect.
                </p>
              ) : null}
              <div className="flex items-start gap-2 text-xs text-fg-muted">
                <ShieldCheck className="mt-0.5 size-3.5 shrink-0 text-success" aria-hidden="true" />
                You sign in with your organization's identity provider in your own browser. CONFLUX stores only a revocable session key, encrypted by
                Windows.
              </div>
              {showServer ? (
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="account-server-url">Server</Label>
                  <Input id="account-server-url" value={apiUrl} onChange={(e) => setApiUrl(e.target.value)} spellCheck={false} data-testid="account-server-url" />
                  <FieldHint>Your CONFLUX server address. Must use https (http only for a local development server).</FieldHint>
                </div>
              ) : (
                <button type="button" className="self-start text-xs text-fg-subtle underline-offset-2 hover:text-fg hover:underline" onClick={() => setShowServer(true)}>
                  Server: {state.apiUrl}
                </button>
              )}
            </section>
          )}
          {error || state?.error ? (
            <FieldError data-testid="account-error">{error ?? state?.error}</FieldError>
          ) : null}
        </DialogBody>

        <DialogFooter>
          {signedIn ? (
            <Button variant="secondary" onClick={() => void signOut()} loading={busy === "signOut"} data-testid="account-signout-btn">
              <LogOut /> Sign out
            </Button>
          ) : state?.status !== "signing_in" ? (
            <Button
              variant="primary"
              onClick={() => void signIn(showServer && apiUrl !== state?.apiUrl ? apiUrl : undefined)}
              loading={busy === "signIn"}
              data-testid="account-signin-btn"
            >
              <KeyRound /> {state?.status === "expired" ? "Sign in again" : "Sign in with browser"}
            </Button>
          ) : null}
          <Button variant="ghost" onClick={() => setDialogOpen(false)}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Session-expired banner (TASK-AUTH-006): visible, non-blocking, local work unaffected. */
export function SessionExpiredBanner(): JSX.Element | null {
  const state = useAccountStore((s) => s.state);
  const dismissed = useAccountStore((s) => s.bannerDismissed);
  if (!state || state.status !== "expired" || dismissed) return null;
  return (
    <div
      role="status"
      data-testid="session-expired-banner"
      className="flex items-center gap-2 border-b border-warn/40 bg-warn/10 px-3 py-1.5 text-xs text-fg animate-fade-in"
    >
      <ShieldAlert className="size-3.5 shrink-0 text-warn" aria-hidden="true" />
      <span className="min-w-0 truncate">
        Your CONFLUX session expired{state.user ? ` (${state.user.email})` : ""}. Local work is safe; shared updates are paused.
      </span>
      <Button size="xs" variant="primary" className="ml-auto" onClick={() => useAccountStore.getState().setDialogOpen(true)} data-testid="session-expired-signin">
        Sign in again
      </Button>
      <Button size="xs" variant="ghost" aria-label="Dismiss" onClick={() => useAccountStore.getState().dismissBanner()}>
        <X />
      </Button>
    </div>
  );
}
