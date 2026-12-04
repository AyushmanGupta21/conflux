import * as React from "react";
import { Check, Circle, ListChecks, Loader2 } from "lucide-react";
import { cn } from "../lib/cn";
import { Button } from "../components/ui/button";
import { Progress } from "../components/ui/progress";
import { Tooltip } from "../components/ui/tooltip";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../components/ui/dialog";
import { useAccountStore } from "../account/accountStore";
import { useModelStore } from "../agent/modelStore";
import { useWorkbenchStore } from "../workbench/workbenchStore";
import { useWorkspaceStore } from "../workbench/workspaceStore";
import { useGettingStartedStore } from "./gettingStartedStore";
import { useGettingStarted } from "./useGettingStarted";
import type { ChecklistStep, StepActionKind } from "./gettingStartedModel";

/** Takes the person to the place that completes a step (the dialog closes first). */
function runAction(kind: StepActionKind): void {
  useGettingStartedStore.getState().setOpen(false);
  // Open the next dialog on the next frame: one opened while this one is still closing loses
  // focus to the element this one returns it to.
  requestAnimationFrame(() => {
    switch (kind) {
      case "sign-in":
        useAccountStore.getState().setDialogOpen(true);
        break;
      case "open-folder":
        void useWorkspaceStore.getState().openFolder();
        break;
      case "model-key":
        useModelStore.getState().setDialogOpen(true);
        break;
      case "new-session":
        useWorkbenchStore.getState().activate("sessions");
        break;
      case "link-folder":
      case "people":
        useWorkbenchStore.getState().activate("people");
        break;
    }
  });
}

function StepIcon({ status }: { status: ChecklistStep["status"] }): JSX.Element {
  if (status === "done") {
    return (
      <span className="mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-pill bg-success text-fg-inverse" aria-hidden="true">
        <Check className="size-3.5" strokeWidth={2.5} />
      </span>
    );
  }
  if (status === "checking") return <Loader2 className="mt-0.5 size-5 shrink-0 animate-spin-slow text-fg-muted motion-reduce:animate-none" aria-hidden="true" />;
  return <Circle className="mt-0.5 size-5 shrink-0 text-fg-muted" strokeWidth={1.6} aria-hidden="true" />;
}

const STATUS_TEXT: Record<ChecklistStep["status"], string> = { done: "Done", todo: "To do", checking: "Checking" };

function StepRow({ step, index, primary }: { step: ChecklistStep; index: number; primary: boolean }): JSX.Element {
  const reasonId = `getting-started-${step.id}-reason`;
  return (
    <li
      data-testid={`getting-started-step-${step.id}`}
      data-status={step.status}
      className={cn(
        "flex min-h-[64px] items-start gap-3 rounded-[8px] border border-border-subtle px-3 py-2.5",
        "transition-colors duration-[var(--duration-quick)] motion-reduce:transition-none",
        step.status === "done" ? "bg-transparent" : "bg-surface-raised",
      )}
    >
      <StepIcon status={step.status} />
      <div className="min-w-0 flex-1">
        <p className={cn("text-[13px] font-medium", step.status === "done" ? "text-fg-muted" : "text-fg-strong")}>
          <span className="sr-only-a11y">
            Step {index + 1}, {STATUS_TEXT[step.status]}:{" "}
          </span>
          {step.title}
        </p>
        <p className="mt-0.5 text-[12px] text-fg-muted" data-testid="getting-started-step-detail">
          {step.detail}
        </p>
        {step.status !== "done" && step.action && step.disabledReason ? (
          <p id={reasonId} className="mt-1 text-[12px] text-fg-muted" data-testid="getting-started-step-reason">
            {step.disabledReason}.
          </p>
        ) : null}
      </div>
      {step.status !== "done" && step.action ? (
        <Button
          variant={primary ? "primary" : "outline"}
          size="sm"
          className="shrink-0"
          disabled={!!step.disabledReason || step.status === "checking"}
          aria-describedby={step.disabledReason ? reasonId : undefined}
          onClick={() => runAction(step.action!.kind)}
          data-testid={`getting-started-action-${step.id}`}
        >
          {step.action.label}
        </Button>
      ) : null}
    </li>
  );
}

/** The Getting started checklist (design plan phase F): every tick comes from the app's state. */
export function GettingStartedDialog(): JSX.Element {
  const open = useGettingStartedStore((s) => s.open);
  const setOpen = useGettingStartedStore((s) => s.setOpen);
  const dismissed = useGettingStartedStore((s) => s.dismissed);
  const { steps, done, total, complete } = useGettingStarted();
  // The first step that can be acted on gets the primary button.
  const next = steps.find((s) => s.status === "todo" && s.action && !s.disabledReason)?.id ?? null;

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent size="md" aria-describedby="getting-started-desc" data-testid="getting-started-dialog">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <ListChecks className="size-4 text-fg-muted" aria-hidden="true" /> Getting started
          </DialogTitle>
          <DialogDescription id="getting-started-desc">
            {complete ? "You are set up: your team, your folder and your agents are connected." : "Five steps to working on one project with your team and agents. Each one ticks itself when it is done."}
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-3">
          <div className="flex items-center gap-3">
            <Progress value={(done / total) * 100} tone="success" aria-label={`${done} of ${total} steps done`} className="flex-1" />
            <span className="shrink-0 font-mono text-[12px] tabular-nums text-fg-muted" data-testid="getting-started-progress">
              {done}/{total}
            </span>
          </div>
          <ol className="flex flex-col gap-2" aria-label="Setup steps">
            {steps.map((step, i) => (
              <StepRow key={step.id} step={step} index={i} primary={step.id === next} />
            ))}
          </ol>
        </DialogBody>
        <DialogFooter>
          {dismissed ? (
            <Button variant="outline" onClick={() => useGettingStartedStore.getState().restore()} data-testid="getting-started-restore">
              Show in the activity bar
            </Button>
          ) : complete ? (
            <Button variant="outline" onClick={() => useGettingStartedStore.getState().dismiss()} data-testid="getting-started-dismiss">
              Hide from the activity bar
            </Button>
          ) : null}
          <Button variant={complete ? "primary" : "ghost"} onClick={() => setOpen(false)} data-testid="getting-started-close">
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Activity-bar entry with the checklist's progress ("2/5"). Hidden once the person dismissed the
 * finished checklist; the palette command still opens it.
 */
export function GettingStartedRailButton(): JSX.Element | null {
  const dismissed = useGettingStartedStore((s) => s.dismissed);
  const open = useGettingStartedStore((s) => s.open);
  const { done, total, complete } = useGettingStarted();
  if (dismissed) return null;
  const label = complete ? "Getting started: all steps done" : `Getting started: ${done} of ${total} steps done`;
  return (
    <Tooltip content={label} side="right">
      <button
        type="button"
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        data-testid="activity-getting-started"
        data-done={done}
        data-total={total}
        onClick={() => useGettingStartedStore.getState().setOpen(true)}
        className={cn(
          "relative flex h-11 w-full flex-col items-center justify-center gap-0.5 outline-none transition-ui",
          "text-fg-subtle hover:text-fg focus-visible:rounded-sm focus-visible:shadow-[var(--focus-ring)]",
          open && "text-fg",
        )}
      >
        {complete ? <Check className="size-[18px]" strokeWidth={1.8} aria-hidden="true" /> : <ListChecks className="size-[18px]" strokeWidth={1.6} aria-hidden="true" />}
        <span className="font-mono text-[10px] leading-none tabular-nums text-fg-muted" aria-hidden="true" data-testid="activity-getting-started-progress">
          {done}/{total}
        </span>
      </button>
    </Tooltip>
  );
}
