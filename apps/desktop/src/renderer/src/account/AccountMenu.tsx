import * as React from "react";
import { CircleUserRound, LogIn, LogOut, MonitorSmartphone } from "lucide-react";
import { Tooltip } from "../components/ui/tooltip";
import { HumanAvatar } from "../components/ui/avatar";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../components/ui/dropdown-menu";
import { useAccountStore } from "./accountStore";

/** Activity-bar account entry (like VS Code's Accounts): who you are, devices, sign in/out. */
export function AccountMenu(): JSX.Element {
  const state = useAccountStore((s) => s.state);
  const open = (): void => useAccountStore.getState().setDialogOpen(true);
  const signedIn = state?.status === "signed_in" && state.user;
  const label = signedIn ? `Account: ${state.user!.display_name}` : state?.status === "expired" ? "Account: session expired" : "Account: signed out";

  return (
    <DropdownMenu>
      <Tooltip content={label} side="right">
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label={label}
            data-testid="activity-account-btn"
            className="relative flex h-11 w-full items-center justify-center text-fg-subtle transition-ui hover:text-fg data-[state=open]:text-fg outline-none focus-visible:shadow-[var(--focus-ring)] focus-visible:rounded-sm"
          >
            {signedIn ? (
              <HumanAvatar name={state.user!.display_name} src={state.user!.avatar_url ?? undefined} size="xs" />
            ) : (
              <CircleUserRound className="size-[22px]" strokeWidth={1.6} />
            )}
            {state?.status === "expired" ? (
              <span className="absolute right-3 top-2.5 size-2 rounded-pill bg-warn shadow-[0_0_0_2px_var(--surface-raised)]" aria-hidden="true" />
            ) : null}
          </button>
        </DropdownMenuTrigger>
      </Tooltip>
      <DropdownMenuContent side="right" align="end" className="min-w-[240px]">
        {signedIn ? (
          <>
            <DropdownMenuLabel className="flex flex-col gap-0.5 normal-case">
              <span className="text-sm font-medium text-fg">{state.user!.display_name}</span>
              <span className="text-xs font-normal text-fg-muted">{state.user!.email}</span>
            </DropdownMenuLabel>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={open} data-testid="account-manage-item">
              <MonitorSmartphone /> Devices &amp; sessions…
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => void useAccountStore.getState().signOut()} data-testid="account-signout-item">
              <LogOut /> Sign out
            </DropdownMenuItem>
          </>
        ) : (
          <DropdownMenuItem onSelect={open} data-testid="account-signin-item">
            <LogIn /> {state?.status === "expired" ? "Sign in again…" : "Sign in to CONFLUX…"}
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
