import { useEffect, useId, useState } from "react";
import { ChevronDown, Cpu, Plus, Sparkles } from "lucide-react";
import { Button } from "../components/ui/button";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../components/ui/dropdown-menu";
import { FieldError, Label, Textarea } from "../components/ui/input";
import { useAgentStore } from "../agent/agentStore";
import { useModelStore } from "../agent/modelStore";
import { AUTO_CHOICE, AUTO_LABEL, DEFAULT_CHOICE, choiceGroups, decodeChoice, describeChoice, encodeChoice, isAuto } from "../agent/agentModelChoice";

export interface NewSessionDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Called with the new session's agent id once it exists (and its task, if any, started). */
  onCreated?: (agentId: string) => void;
}

/**
 * "+ New session": what it should work on (optional) and its model. Start creates a session
 * (`newSession`), saves its model choice (`setAgentModel`) and, with a task, starts it through
 * the same `startRun` path as the Agents panel composer.
 */
export function NewSessionDialog({ open, onOpenChange, onCreated }: NewSessionDialogProps): JSX.Element {
  const workspaceId = useAgentStore((s) => s.workspaceId);
  const settings = useModelStore((s) => s.settings);
  const catalog = useModelStore((s) => s.catalog);
  const providers = useModelStore((s) => s.providers);
  const [task, setTask] = useState("");
  const [choice, setChoice] = useState(DEFAULT_CHOICE);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const taskId = useId();
  const modelId = useId();

  useEffect(() => {
    if (!open) return;
    setTask("");
    setChoice(DEFAULT_CHOICE);
    setError(null);
    const s = useModelStore.getState();
    if (!s.settings && !s.isLoading) void s.load();
  }, [open]);

  const picked = decodeChoice(choice);
  const label = picked ? (isAuto(picked) ? AUTO_LABEL : describeChoice(picked, settings, catalog, providers)) : `Default · ${describeChoice(null, settings, catalog, providers) || "loading…"}`;
  const groups = settings ? choiceGroups(catalog, providers, null) : [];

  const start = async (event: { preventDefault: () => void }): Promise<void> => {
    event.preventDefault();
    if (busy || !workspaceId) return;
    setBusy(true);
    setError(null);
    try {
      const store = useAgentStore.getState();
      if (!(await store.newSession())) {
        setError(useAgentStore.getState().error ?? "The session could not be created.");
        return;
      }
      const agentId = useAgentStore.getState().selectedAgentId;
      if (!agentId) return;
      if (picked && !(await useModelStore.getState().setAgentModel(agentId, picked))) {
        setError(`The session was created, but its model could not be set: ${useModelStore.getState().error ?? "try again in the Agents panel"}.`);
        onCreated?.(agentId);
        return;
      }
      const title = task.trim();
      if (title && !(await useAgentStore.getState().startRun(title))) {
        setError(`The session was created, but its task did not start: ${useAgentStore.getState().error ?? "try again in the Agents panel"}.`);
        onCreated?.(agentId);
        return;
      }
      onCreated?.(agentId);
      onOpenChange(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => (!busy ? onOpenChange(next) : undefined)}>
      <DialogContent size="md" data-testid="sessions-new-dialog" aria-describedby={`${taskId}-desc`}>
        <form onSubmit={(e) => void start(e)} className="flex min-h-0 flex-col">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Plus className="size-4 text-fg-muted" aria-hidden="true" /> New session
            </DialogTitle>
            <DialogDescription id={`${taskId}-desc`}>A new agent session on this device. You own it; give it a task now or later.</DialogDescription>
          </DialogHeader>
          <DialogBody className="flex flex-col gap-3">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={taskId}>What should it work on?</Label>
              <Textarea
                id={taskId}
                data-testid="sessions-new-task"
                rows={3}
                maxLength={500}
                placeholder="Optional, for example: Add input validation to the signup form"
                value={task}
                disabled={busy}
                onChange={(e) => setTask(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) void start(e);
                }}
                autoFocus
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label id={modelId}>Model</Label>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    type="button"
                    variant="outline"
                    size="md"
                    disabled={busy}
                    aria-labelledby={modelId}
                    aria-describedby={`${modelId}-value`}
                    data-testid="sessions-new-model"
                    className="w-full justify-start"
                  >
                    {picked && isAuto(picked) ? <Sparkles aria-hidden="true" /> : <Cpu aria-hidden="true" />}
                    <span id={`${modelId}-value`} className="min-w-0 flex-1 truncate text-left">
                      {label}
                    </span>
                    <ChevronDown aria-hidden="true" className="opacity-70" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="max-h-[min(24rem,var(--radix-dropdown-menu-content-available-height))] w-[var(--radix-dropdown-menu-trigger-width)] overflow-y-auto">
                  <DropdownMenuRadioGroup value={choice} onValueChange={setChoice} aria-label="Model">
                    <DropdownMenuRadioItem value={encodeChoice(AUTO_CHOICE)} data-testid="sessions-new-model-auto">
                      {AUTO_LABEL}
                    </DropdownMenuRadioItem>
                    <DropdownMenuRadioItem value={DEFAULT_CHOICE} data-testid="sessions-new-model-default">
                      Use the default
                    </DropdownMenuRadioItem>
                    {groups.map((g) => (
                      <DropdownMenuGroup key={g.provider} aria-label={g.needsKey ? `${g.label}, needs a key` : g.label}>
                        <DropdownMenuSeparator />
                        <div aria-hidden="true" className="px-2.5 pb-0.5 pt-1 text-[11px] text-fg-subtle">
                          {g.label}
                        </div>
                        {g.options.map((o) => (
                          <DropdownMenuRadioItem key={o.value} value={o.value}>
                            <span className="min-w-0 truncate">{o.label}</span>
                            {g.needsKey ? <span className="ml-auto shrink-0 pl-3 text-[11px] opacity-75">needs a key</span> : null}
                          </DropdownMenuRadioItem>
                        ))}
                      </DropdownMenuGroup>
                    ))}
                  </DropdownMenuRadioGroup>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
            {error ? <FieldError>{error}</FieldError> : null}
          </DialogBody>
          <DialogFooter className="border-t border-border-subtle pt-3">
            <span className="mr-auto text-[12px] text-fg-subtle">{workspaceId ? "You become its owner" : "Open a folder first"}</span>
            <Button type="button" variant="outline" disabled={busy} onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={busy} disabled={busy || !workspaceId} data-testid="sessions-new-start">
              Start
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
