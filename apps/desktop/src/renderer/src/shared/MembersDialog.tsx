import * as React from "react";
import { useEffect, useState } from "react";
import { MailX, UserMinus, UserPlus, Users } from "lucide-react";
import type { CloudMember } from "@conflux/ipc";
import { Button } from "../components/ui/button";
import { Badge } from "../components/ui/badge";
import { HumanAvatar } from "../components/ui/avatar";
import { Input, Label, FieldError, FieldHint } from "../components/ui/input";
import { SkeletonLines } from "../components/ui/skeleton";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../components/ui/select";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../components/ui/dialog";
import { toast } from "../components/ui/toaster";
import { useAccountStore } from "../account/accountStore";
import { ROLE_RANK as RANK, canManageMembers } from "../people/peopleModel";

const ROLES = ["member", "developer", "reviewer", "maintainer", "admin"] as const;

/**
 * Project membership (TASK-API-PROJECT-005 UI). The server enforces every rule (who may
 * invite, role ceilings, last owner); the dialog only mirrors them to avoid dead ends.
 */
export function MembersDialog({
  projectId,
  projectName,
  yourRole,
  open,
  onOpenChange,
}: {
  projectId: string;
  projectName: string;
  yourRole: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}): JSX.Element {
  const me = useAccountStore((s) => s.state?.user?.id ?? null);
  const [members, setMembers] = useState<CloudMember[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<string>("developer");
  const [busy, setBusy] = useState(false);
  const canManage = canManageMembers(yourRole);

  useEffect(() => {
    if (!open) return;
    setMembers(null);
    setError(null);
    void window.conflux.cloud.listMembers({ projectId }).then((r) => (r.ok ? setMembers(r.data.members) : setError(r.error.message)));
  }, [open, projectId]);

  const invite = async (): Promise<void> => {
    setBusy(true);
    setError(null); // a retry should not keep showing the previous attempt's failure
    const r = await window.conflux.cloud.addMember({ projectId, email: email.trim(), role: role as CloudMember["role"] });
    setBusy(false);
    if (!r.ok) {
      setError(r.error.message);
      return;
    }
    setMembers(r.data.members);
    const invited = email.trim();
    setEmail("");
    setError(null);
    toast.success("Invitation sent", { description: `${invited} joins when they accept it in CONFLUX. You can cancel it until then.` });
  };

  const remove = async (userId: string, pending = false): Promise<void> => {
    const r = await window.conflux.cloud.removeMember({ projectId, userId });
    if (!r.ok) {
      setError(r.error.message);
      return;
    }
    if (pending) toast.info("Invitation cancelled");
    if (userId === me) {
      onOpenChange(false);
      toast.info(`You left ${projectName}`);
      return;
    }
    setMembers(r.data.members);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="md" aria-describedby="members-desc" data-testid="shared-members-dialog">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Users className="size-4 text-primary" aria-hidden="true" /> Members of {projectName}
          </DialogTitle>
          <DialogDescription id="members-desc">Members see the project's tasks, activity and who is here. Invited people join only when they accept.</DialogDescription>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-4">
          {members === null && !error ? (
            <SkeletonLines lines={3} />
          ) : (
            <ul className="flex flex-col gap-1" data-testid="shared-members-list">
              {(members ?? []).map((m) => (
                <li
                  key={m.user_id}
                  className={`flex items-center gap-2 rounded-md border px-3 py-2 ${m.status === "invited" ? "border-dashed border-border" : "border-border-subtle"}`}
                  data-testid={`shared-member-${m.email}`}
                  data-status={m.status}
                >
                  <HumanAvatar name={m.display_name} size="sm" />
                  <div className="flex min-w-0 flex-col">
                    <span className="truncate text-sm text-fg">
                      {m.display_name}
                      {m.user_id === me ? <span className="ml-1 text-xs text-fg-subtle">(you)</span> : null}
                    </span>
                    <span className="truncate text-xs text-fg-subtle">{m.email}</span>
                  </div>
                  {m.status === "invited" ? (
                    <Badge tone="outline" className="ml-auto" data-testid="shared-member-invited">
                      Invited · waiting
                    </Badge>
                  ) : null}
                  <Badge tone="outline" className={m.status === "invited" ? "capitalize" : "ml-auto capitalize"}>
                    {m.role}
                  </Badge>
                  {m.status === "invited" ? (
                    canManage ? (
                      <Button variant="ghost" size="xs" onClick={() => void remove(m.user_id, true)} aria-label={`Cancel the invitation to ${m.display_name}`}>
                        <MailX /> Cancel
                      </Button>
                    ) : null
                  ) : (canManage && m.role !== "owner" && m.user_id !== me) || (m.user_id === me && m.role !== "owner") ? (
                    <Button variant="ghost" size="xs" onClick={() => void remove(m.user_id)} aria-label={m.user_id === me ? "Leave project" : `Remove ${m.display_name}`}>
                      <UserMinus /> {m.user_id === me ? "Leave" : "Remove"}
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
          {canManage ? (
            <form
              className="flex flex-col gap-1.5"
              onSubmit={(e) => {
                e.preventDefault();
                if (email.trim()) void invite();
              }}
            >
              <Label htmlFor="member-email">Invite a teammate</Label>
              <div className="flex items-center gap-2">
                <Input
                  id="member-email"
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="teammate@company.com"
                  data-testid="shared-member-email"
                />
                <Select value={role} onValueChange={setRole}>
                  <SelectTrigger size="sm" className="w-36" aria-label="Role" data-testid="shared-member-role">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {ROLES.filter((r) => RANK[r]! <= (RANK[yourRole ?? "member"] ?? 0)).map((r) => (
                      <SelectItem key={r} value={r} className="capitalize">
                        {r}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Button type="submit" variant="primary" size="sm" disabled={!email.trim()} loading={busy} data-testid="shared-member-add-btn">
                  <UserPlus /> Send invite
                </Button>
              </div>
              <FieldHint>They need a CONFLUX account. They get the invitation in CONFLUX and join only if they accept. Developers can create and work on tasks; members can view.</FieldHint>
            </form>
          ) : null}
          {error ? <FieldError data-testid="shared-members-error">{error}</FieldError> : null}
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
