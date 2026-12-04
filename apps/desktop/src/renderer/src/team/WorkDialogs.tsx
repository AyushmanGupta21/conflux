import { useEffect, useState } from "react";
import { Button } from "../components/ui/button";
import { Checkbox } from "../components/ui/checkbox";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../components/ui/dialog";
import { FieldError, FieldHint, Input, Label, Textarea } from "../components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../components/ui/select";
import { toast } from "../components/ui/toaster";
import { useTeamStore } from "./teamStore";
import { agentPhrase, type TeamPersonGroup, type WorkItemRow } from "./teamModel";

/**
 * Shared work (docs/plans/multi-device-agents.md, slice 6): a person creates a work item, adds
 * subtasks that wait on each other (optionally kept for one agent), and writes to the agents on
 * it. Every write goes through the bridge to the main process and the server, which checks the
 * person's role; nothing here trusts teammate text beyond showing it.
 */
export type WorkDialogState =
  | { kind: "new" }
  | { kind: "subtask"; work: WorkItemRow }
  | { kind: "message"; work: WorkItemRow }
  | { kind: "branch"; work: WorkItemRow }
  | null;

const MAX_TITLE = 300;
const MAX_MESSAGE = 2000;

export function WorkDialogs({ state, groups, onClose }: { state: WorkDialogState; groups: TeamPersonGroup[]; onClose: () => void }): JSX.Element {
  return (
    <>
      <NewWorkDialog open={state?.kind === "new"} onClose={onClose} />
      <SubtaskDialog work={state?.kind === "subtask" ? state.work : null} groups={groups} onClose={onClose} />
      <MessageDialog work={state?.kind === "message" ? state.work : null} onClose={onClose} />
      <BranchDialog work={state?.kind === "branch" ? state.work : null} onClose={onClose} />
    </>
  );
}

function NewWorkDialog({ open, onClose }: { open: boolean; onClose: () => void }): JSX.Element {
  const createWorkItem = useTeamStore((s) => s.createWorkItem);
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (open) {
      setTitle("");
      setDescription("");
      setError(null);
    }
  }, [open]);
  const submit = async (): Promise<void> => {
    if (!title.trim()) return;
    setBusy(true);
    setError(null);
    const result = await createWorkItem(title.trim(), description.trim());
    setBusy(false);
    if (result.ok) {
      toast.success(`Created “${title.trim()}”`, { description: "Add subtasks so your team's agents can take them." });
      onClose();
    } else setError(result.error);
  };
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent size="sm" aria-describedby="team-work-desc" data-testid="team-work-dialog">
        <DialogHeader>
          <DialogTitle>New work item</DialogTitle>
          <DialogDescription id="team-work-desc">Split one piece of work into subtasks that agents on every teammate's device take in order.</DialogDescription>
        </DialogHeader>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <DialogBody className="flex flex-col gap-3">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="team-work-title">Title</Label>
              <Input id="team-work-title" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={MAX_TITLE} autoFocus data-testid="team-work-title" />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="team-work-description">Description</Label>
              <Textarea id="team-work-description" value={description} onChange={(e) => setDescription(e.target.value)} maxLength={4000} rows={3} data-testid="team-work-description" />
              <FieldHint>Agents working on its subtasks see this as context from a teammate.</FieldHint>
            </div>
            {error ? <FieldError role="alert">{error}</FieldError> : null}
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" disabled={!title.trim()} loading={busy} data-testid="team-work-create">
              Create
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function SubtaskDialog({ work, groups, onClose }: { work: WorkItemRow | null; groups: TeamPersonGroup[]; onClose: () => void }): JSX.Element {
  const addSubtasks = useTeamStore((s) => s.addSubtasks);
  const [title, setTitle] = useState("");
  const [waitsOn, setWaitsOn] = useState<string[]>([]);
  const [agent, setAgent] = useState("any");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const open = work !== null;
  useEffect(() => {
    if (open) {
      setTitle("");
      setWaitsOn([]);
      setAgent("any");
      setError(null);
    }
  }, [open, work?.taskId]);
  const candidates = (work?.subtasks ?? []).filter((s) => s.state !== "cancelled");
  const agents = groups.flatMap((g) => g.agents);
  const submit = async (): Promise<void> => {
    if (!work || !title.trim()) return;
    setBusy(true);
    setError(null);
    const result = await addSubtasks(work.taskId, [
      { title: title.trim(), ...(waitsOn.length ? { dependsOn: waitsOn } : {}), ...(agent !== "any" ? { assigneeAgentId: agent } : {}) },
    ]);
    setBusy(false);
    if (result.ok) onClose();
    else setError(result.error);
  };
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent size="sm" aria-describedby="team-subtask-desc" data-testid="team-subtask-dialog">
        <DialogHeader>
          <DialogTitle>Add subtask</DialogTitle>
          <DialogDescription id="team-subtask-desc" className="truncate">
            To “{work?.title ?? ""}”
          </DialogDescription>
        </DialogHeader>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <DialogBody className="flex flex-col gap-3">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="team-subtask-title">Title</Label>
              <Input id="team-subtask-title" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={MAX_TITLE} autoFocus data-testid="team-subtask-title" />
            </div>
            {candidates.length > 0 ? (
              <fieldset className="flex flex-col gap-1">
                <legend className="mb-1 text-[12px] text-fg-muted">Waits on</legend>
                <div className="flex max-h-40 flex-col overflow-y-auto rounded-[3px] border border-border">
                  {candidates.map((s) => {
                    const id = `team-subtask-waits-${s.taskId}`;
                    const checked = waitsOn.includes(s.taskId);
                    return (
                      <label key={s.taskId} htmlFor={id} className="flex h-[22px] cursor-default items-center gap-2 px-2 text-[13px] hover:bg-surface-hover">
                        <Checkbox
                          id={id}
                          data-testid={id}
                          checked={checked}
                          onCheckedChange={(v) => setWaitsOn((prev) => (v === true ? [...prev, s.taskId] : prev.filter((x) => x !== s.taskId)))}
                        />
                        <span className="min-w-0 flex-1 truncate text-fg">{s.title}</span>
                        <span className="shrink-0 text-[12px] text-fg-muted">{s.state === "done" ? "done" : s.state === "working" ? "in progress" : s.state}</span>
                      </label>
                    );
                  })}
                </div>
                <FieldHint>Agents start it only after these are done, and get their results.</FieldHint>
              </fieldset>
            ) : null}
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="team-subtask-agent">Taken by</Label>
              <Select value={agent} onValueChange={setAgent}>
                <SelectTrigger id="team-subtask-agent" size="sm" data-testid="team-subtask-agent">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="any">Any agent that is free</SelectItem>
                  {agents.map((a) => (
                    <SelectItem key={a.agentId} value={a.agentId} data-testid={`team-subtask-agent-${a.agentId}`}>
                      {agentPhrase(a.name, a.ownerName, a.isMine)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            {error ? <FieldError role="alert">{error}</FieldError> : null}
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" disabled={!title.trim()} loading={busy} data-testid="team-subtask-add">
              Add subtask
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function MessageDialog({ work, onClose }: { work: WorkItemRow | null; onClose: () => void }): JSX.Element {
  const sendMessage = useTeamStore((s) => s.sendMessage);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const open = work !== null;
  useEffect(() => {
    if (open) {
      setText("");
      setError(null);
    }
  }, [open, work?.taskId]);
  const submit = async (): Promise<void> => {
    if (!work || !text.trim()) return;
    setBusy(true);
    setError(null);
    const result = await sendMessage(text.trim(), { workTaskId: work.taskId });
    setBusy(false);
    if (result.ok) onClose();
    else setError(result.error);
  };
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent size="sm" aria-describedby="team-message-desc" data-testid="team-message-dialog">
        <DialogHeader>
          <DialogTitle>Message the agents</DialogTitle>
          <DialogDescription id="team-message-desc">Every agent working on “{work?.title ?? ""}” reads it at its next step, as information from a teammate. It cannot change their permissions.</DialogDescription>
        </DialogHeader>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <DialogBody className="flex flex-col gap-1.5">
            <Label htmlFor="team-message-text">Message</Label>
            <Textarea id="team-message-text" value={text} onChange={(e) => setText(e.target.value)} maxLength={MAX_MESSAGE} rows={4} autoFocus data-testid="team-message-text" />
            <FieldHint>Your team can read it too.</FieldHint>
            {error ? <FieldError role="alert">{error}</FieldError> : null}
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" disabled={!text.trim()} loading={busy} data-testid="team-message-send">
              Send
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

const SKIP_REASON: Record<string, string> = {
  unsafe_path: "unsafe path",
  sensitive: "sensitive file",
  malformed: "malformed",
  link: "link or submodule here",
  needs_confirmation: "can run code",
  git_refused: "git refused it",
};

/**
 * Phase 5: "Create branch from work item". The work item's shared changes become commits on a
 * new local branch; the checkout and the current branch are not touched and nothing is pushed.
 * Files that can run code are included only after the person ticks them in.
 */
function BranchDialog({ work, onClose }: { work: WorkItemRow | null; onClose: () => void }): JSX.Element {
  const exportWorkBranch = useTeamStore((s) => s.exportWorkBranch);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [execFiles, setExecFiles] = useState<string[]>([]);
  const [confirmExec, setConfirmExec] = useState(false);
  const open = work !== null;
  useEffect(() => {
    if (open) {
      setName("");
      setError(null);
      setExecFiles([]);
      setConfirmExec(false);
    }
  }, [open, work?.taskId]);
  const submit = async (): Promise<void> => {
    if (!work) return;
    setBusy(true);
    setError(null);
    const result = await exportWorkBranch(work.taskId, { branchName: name, confirmExecSensitive: confirmExec });
    setBusy(false);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    const d = result.data;
    if (d.needsConfirmation.length > 0) {
      setExecFiles(d.needsConfirmation);
      return;
    }
    if (!d.branch) {
      toast.info("Nothing to commit", { description: "Every shared change of this work item is already in your current branch." });
      onClose();
      return;
    }
    const notes: string[] = ["Your files and current branch were not changed. Pushing it still needs approval."];
    if (d.skipped.length > 0) notes.push(`Left out: ${d.skipped.map((x) => `${x.path} (${SKIP_REASON[x.reason] ?? x.reason})`).join(", ")}.`);
    if (d.expired.length > 0) notes.push(`${d.expired.length} older change set(s) are no longer kept and were left out.`);
    toast.success(`Created ${d.branch} with ${d.commits.length} commit${d.commits.length === 1 ? "" : "s"}`, { description: notes.join(" ") });
    onClose();
  };
  const waiting = execFiles.length > 0 && !confirmExec;
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent size="sm" aria-describedby="team-branch-desc" data-testid="team-branch-dialog">
        <DialogHeader>
          <DialogTitle>Create branch from work item</DialogTitle>
          <DialogDescription id="team-branch-desc">
            Each change your team's agents shared for “{work?.title ?? ""}” becomes a commit on a new local branch from your current commit. Your files and current branch stay as they are, and nothing is pushed.
          </DialogDescription>
        </DialogHeader>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <DialogBody className="flex flex-col gap-3">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="team-branch-name">Branch name</Label>
              <Input id="team-branch-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={200} placeholder="conflux/…" autoFocus data-testid="team-branch-name" />
              <FieldHint>Leave empty to name it after the work item.</FieldHint>
            </div>
            {execFiles.length > 0 ? (
              <div className="flex flex-col gap-1.5 rounded-md border border-warn/40 p-2" data-testid="team-branch-exec">
                <p className="text-[13px] text-fg">These files can run code when the branch is checked out or built:</p>
                <ul className="max-h-28 overflow-auto font-mono text-[12px] text-fg-muted">
                  {execFiles.map((f) => (
                    <li key={f} className="truncate">
                      {f}
                    </li>
                  ))}
                </ul>
                <div className="flex items-center gap-2">
                  <Checkbox id="team-branch-confirm" data-testid="team-branch-confirm" checked={confirmExec} onCheckedChange={(v) => setConfirmExec(v === true)} />
                  <Label htmlFor="team-branch-confirm">Include these files in the branch</Label>
                </div>
              </div>
            ) : null}
            {error ? <FieldError role="alert">{error}</FieldError> : null}
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" disabled={waiting} loading={busy} data-testid="team-branch-create">
              Create branch
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
