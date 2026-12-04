import * as React from "react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Bot,
  ShieldCheck,
  ShieldAlert,
  Play,
  Pause,
  Square,
  ArrowUp,
  ArrowDown,
  Check,
  History,
  ChevronRight,
  SlidersHorizontal,
  X,
  ListTree,
  Loader2,
  Repeat,
  Plus,
  MoreHorizontal,
  Pencil,
  Eye,
} from "lucide-react";
import { cn } from "../lib/cn";
import { Button } from "../components/ui/button";
import { Tooltip } from "../components/ui/tooltip";
import { Input, Textarea } from "../components/ui/input";
import { Checkbox } from "../components/ui/checkbox";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../components/ui/dropdown-menu";
import type { Agent } from "@conflux/ipc";
import { EmptyState } from "../components/ui/empty-state";
import { toVisualStatus } from "../components/ui/status-indicator";
import { AgentStatusChip } from "../components/ui/status-chip";
import { PanelHeader } from "../components/ui/resizable";
import { useAgentStore, type PendingApproval } from "./agentStore";
import { AgentRunDetailModal } from "./AgentRunDetailModal";
import { PermissionsManagerModal } from "../policy/PermissionsManagerModal";
import { ConversationList, type ConversationPerson } from "./Conversation";
import { commandLineOf, FOLLOW_START, followOnGrowth, followOnScroll, type FollowState } from "./conversationModel";
import { teammateHue } from "../shared/teammateColor";
import { useWorkbenchStore } from "../workbench/workbenchStore";


import { useFollowStore } from "../shared/followStore";
import { ModelPicker } from "./ModelPicker";
import { useAccountStore } from "../account/accountStore";
import { useLinkedProjectId } from "../shared/presence";

/** Default and upper bound of the keep-working chain (`KeepWorking` in the Rust runtime). */
const KEEP_WORKING_DEFAULT = 5;
const KEEP_WORKING_LIMIT = 20;

const RISK_TONE: Record<string, { text: string; label: string }> = {
  low: { text: "text-fg-muted", label: "Low risk" },
  medium: { text: "text-info", label: "Medium risk" },
  high: { text: "text-warn", label: "High risk" },
  critical: { text: "text-danger", label: "Critical risk" },
};

/** Reduced motion (the app setting, else the system's): jumps are instant, not smooth. */
function prefersReducedMotion(): boolean {
  const setting = document.documentElement.getAttribute("data-motion");
  if (setting === "reduced") return true;
  if (setting === "full") return false;
  return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
}

/** What the approval card asks, and the one line it is about (the command, the file). */
function approvalSummary(toolName: string, input: Record<string, unknown>): { question: string; subject: string } {
  if (toolName === "run_command") return { question: "Run this command?", subject: commandLineOf(input) || toolName };
  const path = typeof input["relativePath"] === "string" ? input["relativePath"] : null;
  if (toolName === "write_file" && path) return { question: "Write this file?", subject: path };
  return { question: `Use ${toolName}?`, subject: path ?? toolName };
}

/**
 * Agent surface (docs/ui-ux.md §107-§121). Lives in the right auxiliary bar.
 *
 * Top → bottom: agent presence + identity · run status · the session conversation (or empty
 * state), with the approval card inline at its end when the policy engine needs a human
 * decision · composer (assign a task, or steer / pause / stop a running one). Every element id
 * used by the E2E suite is kept.
 */
/**
 * `tabs`: the aux bar's tabs, shown in place of the "Agents" title when the panel is one tab of
 * the aux bar (workbench/AuxBar.tsx).
 */
export function AgentView({ tabs }: { tabs?: React.ReactNode } = {}): JSX.Element {
  const {
    agents,
    selectedAgentId,
    selectAgent,
    activeRun,
    activeTask,
    activeFilePath,
    timeline,
    pendingApproval,
    history,
    isLoading,
    error,
    startRun,
    stopRun,
    pauseRun,
    resumeRun,
    approveToolCall,
    redirectRun,
    loadRunDetail,
    runDetailOpen,
    workspaceId,
    chainPending,
    newSession,
    renameSession,
    closeSession,
  } = useAgentStore();
  const watchingLocal = useFollowStore((s) => s.watchingLocal);
  const setAuxBarOpen = useWorkbenchStore((s) => s.setAuxBarOpen);
  const [taskTitle, setTaskTitle] = useState("");
  const [taskDesc, setTaskDesc] = useState("");
  const [showDetails, setShowDetails] = useState(false);
  const [redirectText, setRedirectText] = useState("");
  const [rememberDecision, setRememberDecision] = useState(false);
  const [permissionsOpen, setPermissionsOpen] = useState(false);
  const [identityOpen, setIdentityOpen] = useState(false);
  const [agentSpend, setAgentSpend] = useState<{ runs: number; tokens: number; costUsd: number } | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [sessionError, setSessionError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [keepWorking, setKeepWorking] = useState(false);
  const [keepWorkingMax, setKeepWorkingMax] = useState(String(KEEP_WORKING_DEFAULT));
  const timelineRef = useRef<HTMLDivElement>(null);
  const [follow, setFollow] = useState<FollowState>(FOLLOW_START);
  const followRef = useRef(follow);
  followRef.current = follow;
  // You, as the conversation shows you: your name and colour (the same hue teammates see).
  const user = useAccountStore((s) => s.state?.user ?? null);
  const me = useMemo<ConversationPerson>(
    () => ({ name: user?.display_name.trim() || "You", hue: teammateHue(user?.id ?? "local") }),
    [user?.id, user?.display_name],
  );
  // Keep working takes tasks from the shared project this folder is linked to.
  const signedIn = useAccountStore((s) => s.state?.status === "signed_in");
  const linkedProjectId = useLinkedProjectId();
  const canKeepWorking = signedIn && !!linkedProjectId;
  const keepWorkingMaxNumber = Number.parseInt(keepWorkingMax, 10);
  const keepWorkingMaxValid = Number.isInteger(keepWorkingMaxNumber) && keepWorkingMaxNumber >= 1 && keepWorkingMaxNumber <= KEEP_WORKING_LIMIT;

  const selectedAgent = agents.find((a) => a.agentId === selectedAgentId);
  const isRunning = !!activeRun && (activeRun.status === "running" || activeRun.status === "waiting_approval");
  const isPaused = activeRun?.status === "paused";
  const runVisual = activeRun ? toVisualStatus(pendingApproval ? "waiting_approval" : activeRun.status) : null;

  // Real per-agent spend from the usage meter (TASK-COST-002); refreshed when a run ends.
  const activeRunStatus = activeRun?.status;
  useEffect(() => {
    if (!selectedAgentId) {
      setAgentSpend(null);
      return;
    }
    let cancelled = false;
    const refresh = (): void => {
      void window.conflux.cost.getUsageSummary({ agentId: selectedAgentId }).then((result) => {
        if (cancelled || !result.ok) return;
        const entry = result.data.summary.byAgent[selectedAgentId];
        setAgentSpend(entry && entry.runs > 0 ? entry : null);
      });
    };
    refresh();
    const interval = setInterval(refresh, 5_000);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [selectedAgentId, activeRunStatus]);

  // Follow the conversation while you are at its bottom; further up, new rows never move what
  // you are reading and a "Jump to latest" pill appears instead.
  const scrollToLatest = useCallback((smooth: boolean) => {
    const el = timelineRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: smooth && !prefersReducedMotion() ? "smooth" : "auto" });
  }, []);
  const lastItem = timeline[timeline.length - 1];
  const growth = `${timeline.length}:${lastItem?.id ?? ""}:${lastItem?.detail?.length ?? 0}:${lastItem?.status ?? ""}:${pendingApproval?.toolCallId ?? ""}`;
  useLayoutEffect(() => {
    const { state, scroll } = followOnGrowth(followRef.current);
    if (scroll) scrollToLatest(false);
    if (state !== followRef.current) setFollow(state);
  }, [growth, scrollToLatest]);
  // Another session's conversation starts at its latest message.
  useLayoutEffect(() => {
    setFollow(FOLLOW_START);
    scrollToLatest(false);
  }, [selectedAgentId, scrollToLatest]);
  const jumpToLatest = (): void => {
    setFollow(FOLLOW_START);
    scrollToLatest(true);
  };

  const handleStart = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    if (!taskTitle.trim() || isRunning || isLoading) return;
    const chain = keepWorking && canKeepWorking;
    if (chain && !keepWorkingMaxValid) return;
    jumpToLatest();
    const ok = await startRun(taskTitle.trim(), taskDesc.trim(), chain ? { keepWorking: true, keepWorkingMaxTasks: keepWorkingMaxNumber } : {});
    if (ok) {
      setTaskTitle("");
      setTaskDesc("");
      setShowDetails(false);
    }
  };

  const handleRedirect = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    if (!redirectText.trim()) return;
    jumpToLatest();
    const ok = await redirectRun(redirectText.trim());
    if (ok) setRedirectText("");
  };

  return (
    <aside
      id="agent-panel"
      data-testid="agent-panel"
      aria-label="Agents"
      className="animate-panel-right flex h-full min-h-0 flex-col bg-surface-raised"
    >
      <PanelHeader
        title={tabs ? undefined : "Agents"}
        className={tabs ? "pl-2" : undefined}
        actions={
          <>
            <Tooltip content="New agent session">
              <Button
                variant="ghost"
                size="icon-sm"
                id="agent-new-session-btn"
                aria-label="New agent session"
                disabled={!workspaceId || creating}
                onClick={async () => {
                  setCreating(true);
                  const ok = await newSession();
                  setCreating(false);
                  setSessionError(null);
                  if (ok) {
                    setTaskTitle("");
                    setTaskDesc("");
                    document.getElementById("agent-task-title")?.focus();
                  }
                }}
              >
                <Plus />
              </Button>
            </Tooltip>
            <Tooltip content="Agent permissions">
              <Button
                variant="ghost"
                size="icon-sm"
                id="agent-permissions-btn"
                aria-label="Agent permissions"
                onClick={() => setPermissionsOpen(true)}
              >
                <ShieldCheck />
              </Button>
            </Tooltip>
            <Tooltip content="Close agent panel" shortcut="Ctrl+Shift+B">
              <Button variant="ghost" size="icon-sm" aria-label="Close agent panel" onClick={() => setAuxBarOpen(false)}>
                <X />
              </Button>
            </Tooltip>
          </>
        }
      >
        {tabs}
        {activeRun && runVisual ? (
          // The selected session's run state, as a status chip next to the view title.
          <span
            data-testid="agent-run-status"
            data-status={runVisual}
            role="status"
            className="inline-flex min-w-0 items-center gap-1 truncate text-[12px] text-fg-muted"
          >
            <AgentStatusChip status={runVisual} />
          </span>
        ) : null}
      </PanelHeader>

      {/* Agent sessions (TASK-AGENT-020): every session is a general agent the person gives
          tasks to, like several chat sessions. Each runs on its own and they coordinate through
          claims, dependencies and the team server. Explorer-like 22px rows with live status. */}
      <div className="border-b border-border-subtle py-1">
        <div id="agent-presence-list" className="flex flex-col" role="radiogroup" aria-label="Agent sessions">
          {agents.map((agent) => (
            <SessionRow
              key={agent.agentId}
              agent={agent}
              selected={agent.agentId === selectedAgentId}
              renaming={renamingId === agent.agentId}
              onSelect={() => selectAgent(agent.agentId)}
              onStartRename={() => setRenamingId(agent.agentId)}
              onRename={async (name) => {
                setRenamingId(null);
                if (!name.trim() || name.trim() === agent.name) return;
                const result = await renameSession(agent.agentId, name);
                if (!result.ok) setSessionError(result.error);
              }}
              onCancelRename={() => setRenamingId(null)}
              watching={watchingLocal === agent.agentId}
              onToggleWatch={() => {
                const on = useFollowStore.getState().watchingLocal !== agent.agentId;
                useFollowStore.getState().toggleWatchLocal(agent.agentId);
                if (on) {
                  // The editor must be visible: close the pages that cover it.
                  const wb = useWorkbenchStore.getState();
                  wb.setSessionsOpen(false);
                  wb.setAgentsMapOpen(false);
                  wb.setPeopleOpen(false);
                }
              }}
              onClose={async () => {
                const result = await closeSession(agent.agentId);
                setSessionError(result.ok ? null : result.error);
              }}
            />
          ))}
          {agents.length === 0 ? <span className="px-3 py-0.5 text-[12px] text-fg-muted">{workspaceId ? "Loading agents…" : "Open a folder to use agents."}</span> : null}
        </div>
        {sessionError ? (
          <p role="alert" className="px-3 pt-0.5 text-[12px] text-danger">
            {sessionError}
          </p>
        ) : null}

        {/* Details (TASK-AGENT-021, docs/agent-system.md #4): one quiet disclosure line with the
            session's identity, spend and model. Native disclosure, keyboard accessible. */}
        {selectedAgent ? (
          <details
            id="agent-identity-card"
            open={identityOpen}
            onToggle={(e) => setIdentityOpen((e.currentTarget as HTMLDetailsElement).open)}
            className="group/identity text-[12px] text-fg-muted"
          >
            <summary
              className="flex h-[22px] min-w-0 cursor-pointer select-none list-none items-center gap-1 px-3 outline-none hover:text-fg focus-visible:shadow-[inset_0_0_0_1px_var(--border-focus)] [&::-webkit-details-marker]:hidden"
              title="Session details"
            >
              <ChevronRight className="size-3.5 shrink-0 transition-transform duration-[var(--duration-micro)] group-open/identity:rotate-90" aria-hidden="true" />
              <span>Session details</span>
              {agentSpend ? (
                <span
                  className="ml-auto shrink-0 pl-2 tabular-nums"
                  data-testid={`agent-cost-${selectedAgent.agentId}`}
                  title={`${agentSpend.runs} metered model turns · ${agentSpend.tokens.toLocaleString()} tokens`}
                >
                  ${agentSpend.costUsd.toFixed(3)}
                </span>
              ) : null}
            </summary>
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 pb-1.5 pl-8 pr-3 pt-0.5">
              <dt>Agent ID:</dt>
              <dd className="truncate font-mono text-[11px] text-fg">{selectedAgent.agentId}</dd>
              <dt>Project:</dt>
              <dd className="truncate font-mono text-[11px] text-fg">{selectedAgent.projectId}</dd>
              <dt>Name:</dt>
              <dd className="text-fg">{selectedAgent.name}</dd>
              <dt>Runtime:</dt>
              <dd className="text-fg">{selectedAgent.runtimeType}</dd>
              <dt>Created:</dt>
              <dd className="text-fg">{new Date(selectedAgent.createdAt).toLocaleString()}</dd>
              <dt>Can use:</dt>
              <dd className="text-fg" title="Project policy and approvals still decide each action.">
                {selectedAgent.capabilities.join(", ")}
              </dd>
            </dl>
          </details>
        ) : null}
      </div>

      {/* Active task strip */}
      {activeRun && activeTask ? (
        <div className="flex flex-col gap-0.5 border-b border-border-subtle px-3 py-1.5" data-testid="agent-active-task">
          <div className="flex items-center gap-1.5">
            <ListTree className="size-3.5 shrink-0 text-fg-muted" aria-hidden="true" />
            <span className="min-w-0 truncate text-[13px] font-medium text-fg" title={activeTask.title}>
              {activeTask.title}
            </span>
            <Button
              variant="ghost"
              size="xs"
              id="agent-view-run-detail"
              className="ml-auto shrink-0"
              onClick={() => void loadRunDetail(activeRun.runId)}
            >
              Run detail
            </Button>
          </div>
          <div className="flex min-w-0 flex-col pl-5 text-[12px] text-fg-muted">
            {activeFilePath ? (
              <div id="agent-active-file" className="flex min-w-0 items-center gap-1">
                <span className="shrink-0">Editing</span>
                <span className="truncate text-fg">{activeFilePath}</span>
              </div>
            ) : null}
            <div className="truncate" title="Model">
              {activeRun.modelProvider}/{activeRun.modelName}
            </div>
            {activeRun.keepWorking ? (
              <div className="truncate" data-testid="agent-active-keep-working">
                Keep working ·{" "}
                {activeRun.keepWorking.step === 0
                  ? `then up to ${activeRun.keepWorking.maxTasks} more ready task${activeRun.keepWorking.maxTasks === 1 ? "" : "s"}`
                  : `task ${activeRun.keepWorking.step} of up to ${activeRun.keepWorking.maxTasks} taken from the team`}
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* The session conversation; an action waiting for approval is asked inline, at its end. */}
      <div className="relative min-h-0 flex-1">
        <div
          ref={timelineRef}
          id="agent-timeline"
          data-testid="agent-timeline"
          className="h-full overflow-auto px-1 py-1.5"
          onScroll={(e) => {
            const el = e.currentTarget;
            const metrics = { scrollTop: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight };
            setFollow((s) => followOnScroll(s, metrics));
          }}
        >
          {timeline.length === 0 ? (
            <EmptyState
              compact
              icon={<Bot />}
              title={workspaceId ? "No agent activity" : "No workspace"}
              description={
                workspaceId
                  ? "Pick an agent and describe a task below. Every thought, tool call, file change and verification will appear here as it happens."
                  : "Open a folder to assign work to an agent."
              }
            />
          ) : (
            <ConversationList items={timeline} running={isRunning} me={me} agentName={selectedAgent?.name ?? "Agent"} />
          )}

          {/* Human approval card (TASK-DESIGN-004, TASK-VS-003): question · risk · subject · full input · decision */}
          {pendingApproval ? (
            <ApprovalCard
              approval={pendingApproval}
              agentName={selectedAgent?.name ?? "Agent"}
              rememberDecision={rememberDecision}
              onRememberChange={setRememberDecision}
              onDecide={(approved) => void approveToolCall(pendingApproval.toolCallId, approved, approved ? { rememberDecision } : undefined)}
            />
          ) : null}
        </div>
        {follow.unseen ? (
          <button
            type="button"
            data-testid="agent-jump-latest"
            onClick={jumpToLatest}
            className="absolute bottom-2 left-1/2 flex h-6 -translate-x-1/2 animate-fade-in items-center gap-1 rounded-pill border border-border bg-surface-floating px-2.5 text-[12px] text-fg shadow-[var(--shadow-popover)] outline-none transition-ui hover:bg-surface-hover focus-visible:shadow-[var(--focus-ring)]"
          >
            <ArrowDown className="size-3.5" aria-hidden="true" /> Jump to latest
          </button>
        ) : null}
      </div>

      {error ? (
        <p role="alert" className="mx-2 mb-2 rounded-md border border-danger/40 bg-danger-bg px-2 py-1.5 text-xs text-danger">
          {error}
        </p>
      ) : null}

      {/* Run history (TASK-AGENT-025): a collapsible section like VS Code's side bar sections. */}
      {history.length > 0 ? (
        <details id="agent-run-history" open={historyOpen} className="border-t border-border-subtle text-[13px]">
          <summary
            className="flex h-[22px] cursor-pointer select-none list-none items-center gap-1 px-1.5 text-fg-muted outline-none hover:text-fg focus-visible:shadow-[inset_0_0_0_1px_var(--border-focus)] [&::-webkit-details-marker]:hidden"
            onClick={(e) => {
              e.preventDefault();
              setHistoryOpen((v) => !v);
            }}
          >
            <ChevronRight className={cn("size-3.5 shrink-0 transition-transform duration-[var(--duration-micro)]", historyOpen && "rotate-90")} aria-hidden="true" />
            <History className="size-3.5 shrink-0" aria-hidden="true" />
            Run history
            <span className="text-[12px] text-fg-subtle tabular-nums">{history.length}</span>
          </summary>
          <ul className="max-h-40 overflow-auto pb-1">
            {history.map((run) => {
              const visual = toVisualStatus(run.status);
              return (
                <li key={run.runId}>
                  <button
                    type="button"
                    id={`agent-history-item-${run.runId}`}
                    onClick={() => void loadRunDetail(run.runId)}
                    className="flex h-[22px] w-full cursor-default items-center gap-1.5 pl-6 pr-3 text-left outline-none hover:bg-surface-hover focus-visible:shadow-[inset_0_0_0_1px_var(--border-focus)]"
                  >
                    <span className="truncate text-fg">{new Date(run.startedAt).toLocaleString()}</span>
                    <AgentStatusChip status={visual} className="ml-auto" />
                  </button>
                </li>
              );
            })}
          </ul>
        </details>
      ) : null}

      {/* Composer (docs/ui-ux.md §120, design plan phase C): framed in your colour with your
          name on the frame. Idle it starts a task; while a run works it steers that run. */}
      <div className="border-t border-border-subtle bg-surface-raised px-2 pb-2 pt-3">
        <div
          data-testid="agent-composer"
          data-mode={chainPending ? "chain" : isRunning ? "steer" : isPaused ? "paused" : "task"}
          className={cn(
            "relative rounded-md border bg-surface-sunken transition-ui",
            `remote-hue-${me.hue}`,
            "border-[color-mix(in_srgb,var(--remote-color)_55%,var(--border-default))] focus-within:border-[var(--remote-color)]",
          )}
        >
          <span
            className="pointer-events-none absolute -top-2 left-2 max-w-[60%] truncate bg-surface-raised px-1 text-[11px] font-medium leading-4 person-ink"
            data-testid="agent-composer-owner"
          >
            {me.name}
          </span>
          {chainPending ? (
            <div className="flex items-center gap-2 p-1.5" data-testid="agent-chain-pending" role="status" aria-live="polite">
              <Loader2 className="size-3.5 shrink-0 animate-spin-slow text-fg-muted" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate text-[13px] text-fg-muted">Looking for the next ready task…</span>
              <Button variant="danger" size="sm" id="agent-chain-stop-btn" onClick={() => void stopRun()}>
                <Square /> Stop
              </Button>
            </div>
          ) : !isRunning && !isPaused ? (
            <form onSubmit={handleStart} className="flex flex-col gap-1.5 p-1.5 pt-2">
              <Textarea
                id="agent-task-title"
                rows={2}
                placeholder={timeline.some((i) => i.type === "user_task") ? "Ask a follow-up or give this agent a new task…" : "Describe a task for this agent…"}
                value={taskTitle}
                disabled={isLoading || !workspaceId}
                onChange={(e) => setTaskTitle(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    void handleStart(e);
                  }
                }}
                className="resize-none border-0 bg-transparent px-1 py-0.5 text-md focus:border-0 hover:border-0"
                aria-label="Task title"
              />
              {showDetails ? (
                <Textarea
                  id="agent-task-description"
                  rows={3}
                  placeholder="Constraints, acceptance criteria, files to touch…"
                  value={taskDesc}
                  disabled={isLoading}
                  onChange={(e) => setTaskDesc(e.target.value)}
                  className="text-sm"
                  aria-label="Task description"
                />
              ) : null}
              {showDetails ? (
                <div className="flex flex-col gap-0.5 px-1 py-0.5" data-testid="agent-keep-working">
                  <div className="flex min-w-0 items-center gap-2 text-[13px]">
                    <Checkbox
                      id="agent-keep-working"
                      checked={keepWorking && canKeepWorking}
                      disabled={!canKeepWorking || isLoading}
                      onCheckedChange={(v) => setKeepWorking(v === true)}
                      aria-describedby="agent-keep-working-hint"
                    />
                    <label htmlFor="agent-keep-working" className={cn("min-w-0 truncate", canKeepWorking ? "cursor-pointer text-fg" : "cursor-not-allowed text-fg-subtle")}>
                      When done, take the next ready task
                    </label>
                    {keepWorking && canKeepWorking ? (
                      <span className="ml-auto flex shrink-0 items-center gap-1 text-[12px] text-fg-muted">
                        <label htmlFor="agent-keep-working-max">up to</label>
                        <Input
                          id="agent-keep-working-max"
                          size="sm"
                          type="number"
                          inputMode="numeric"
                          min={1}
                          max={KEEP_WORKING_LIMIT}
                          value={keepWorkingMax}
                          disabled={isLoading}
                          invalid={!keepWorkingMaxValid}
                          onChange={(e) => setKeepWorkingMax(e.target.value)}
                          className="w-12 text-right tabular-nums"
                          aria-label="Most tasks to take in a row"
                        />
                        <span>more</span>
                      </span>
                    ) : null}
                  </div>
                  {/* One short line in a narrow panel; the full explanation is on hover. */}
                  <p
                    id="agent-keep-working-hint"
                    className={cn("truncate pl-6 text-[12px]", keepWorking && canKeepWorking && !keepWorkingMaxValid ? "text-danger" : "text-fg-muted")}
                    title={
                      !canKeepWorking
                        ? "Link this folder to a shared project to let the agent take the team's next ready task."
                        : "Takes tasks whose dependencies are done. Stops on failure, when you stop it, or when nothing is ready. Approvals still apply."
                    }
                  >
                    {!canKeepWorking
                      ? "Needs a folder linked to a shared project."
                      : keepWorking && !keepWorkingMaxValid
                        ? `Choose between 1 and ${KEEP_WORKING_LIMIT} tasks.`
                        : "Stops on failure or when nothing is ready."}
                  </p>
                </div>
              ) : null}
              <div className="flex min-w-0 items-center gap-1">
                <Button
                  variant="ghost"
                  size="xs"
                  type="button"
                  id="agent-details-btn"
                  className="shrink-0"
                  onClick={() => setShowDetails((v) => !v)}
                  aria-expanded={showDetails}
                >
                  <SlidersHorizontal /> {showDetails ? "Hide details" : "Details"}
                </Button>
                {keepWorking && canKeepWorking && !showDetails ? (
                  <Tooltip content={`When done, takes the next ready task (up to ${keepWorkingMaxValid ? keepWorkingMaxNumber : "?"} more)`}>
                    <span className="flex shrink-0 items-center gap-1 px-1 text-[12px] text-fg-muted" data-testid="agent-keep-working-on">
                      <Repeat className="size-3.5" aria-hidden="true" /> Keep working
                    </span>
                  </Tooltip>
                ) : null}
                {/* Auto (default) or a model chosen for this session, like VS Code's chat model picker. */}
                {selectedAgent ? <ModelPicker agentId={selectedAgent.agentId} disabled={isLoading || !workspaceId} className="min-w-0" /> : null}
                <Tooltip content="Start run" shortcut="Enter">
                  <Button
                    variant="primary"
                    size="icon"
                    type="submit"
                    id="agent-start-btn"
                    data-testid="agent-start-btn"
                    aria-label="Start run"
                    className="ml-auto shrink-0 rounded-md"
                    disabled={!taskTitle.trim() || isLoading || !workspaceId || (keepWorking && canKeepWorking && !keepWorkingMaxValid)}
                    loading={isLoading}
                  >
                    <ArrowUp />
                  </Button>
                </Tooltip>
              </div>
            </form>
          ) : isRunning ? (
            // Steering: what you type reaches the running agent as a redirect, without stopping it.
            <form onSubmit={handleRedirect} className="flex flex-col gap-1.5 p-1.5 pt-2">
              <Textarea
                id="agent-redirect-input"
                rows={2}
                placeholder={`Steer ${selectedAgent?.name ?? "the agent"}…`}
                value={redirectText}
                onChange={(e) => setRedirectText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    void handleRedirect(e);
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    void stopRun();
                  }
                }}
                className="resize-none border-0 bg-transparent px-1 py-0.5 text-md focus:border-0 hover:border-0"
                aria-label="Redirect instruction"
                aria-describedby="agent-steer-hint"
              />
              <div className="flex min-w-0 items-center gap-1">
                <Loader2 className="size-3.5 shrink-0 animate-spin-slow text-fg-muted" aria-hidden="true" />
                <span id="agent-steer-hint" className="meta-mono min-w-0 truncate" title={activeRun ? `${activeRun.modelProvider}/${activeRun.modelName}` : undefined}>
                  {activeRun?.modelName ? `${activeRun.modelName} · ` : ""}Enter steers · Esc stops
                </span>
                <Tooltip content="Pause">
                  <Button variant="ghost" size="icon" type="button" id="agent-pause-btn" aria-label="Pause" className="ml-auto shrink-0" onClick={() => void pauseRun()}>
                    <Pause />
                  </Button>
                </Tooltip>
                <Tooltip content="Stop" shortcut="Esc">
                  <Button variant="outline" size="icon" type="button" id="agent-stop-btn" aria-label="Stop" className="shrink-0 rounded-md" onClick={() => void stopRun()}>
                    <Square className="fill-current" />
                  </Button>
                </Tooltip>
                <Tooltip content="Send to the agent" shortcut="Enter">
                  <Button variant="primary" size="icon" type="submit" id="agent-redirect-btn" aria-label="Redirect" className="shrink-0 rounded-md" disabled={!redirectText.trim()}>
                    <ArrowUp />
                  </Button>
                </Tooltip>
              </div>
            </form>
          ) : (
            // Paused: resume it or stop it.
            <div className="flex items-center gap-1.5 p-1.5 pt-2" role="status">
              <Pause className="size-3.5 shrink-0 text-fg-muted" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate text-[13px] text-fg-muted">Paused</span>
              <Button variant="primary" size="sm" id="agent-resume-btn" className="rounded-md" onClick={() => void resumeRun()}>
                <Play /> Resume
              </Button>
              <Button variant="outline" size="sm" id="agent-stop-btn" className="rounded-md" onClick={() => void stopRun()}>
                <Square className="fill-current" /> Stop
              </Button>
            </div>
          )}
        </div>
      </div>

      {runDetailOpen ? <AgentRunDetailModal /> : null}
      <PermissionsManagerModal isOpen={permissionsOpen} onClose={() => setPermissionsOpen(false)} workspaceId={workspaceId} />
    </aside>
  );
}

/**
 * One agent session in the list: select it (radio), rename it inline (double-click, F2 or the
 * menu), or close it (its history stays). Rename and close are refused plainly while it works.
 */
function SessionRow({
  agent,
  selected,
  renaming,
  onSelect,
  onStartRename,
  onRename,
  onCancelRename,
  watching,
  onToggleWatch,
  onClose,
}: {
  agent: Agent;
  selected: boolean;
  renaming: boolean;
  onSelect: () => void;
  onStartRename: () => void;
  onRename: (name: string) => void | Promise<void>;
  onCancelRename: () => void;
  /** Watching this agent in the editor (see editor/localAgentEdits.ts). */
  watching: boolean;
  onToggleWatch: () => void;
  onClose: () => void | Promise<void>;
}): JSX.Element {
  const visual = toVisualStatus(agent.status);
  const [draft, setDraft] = useState(agent.name);
  useEffect(() => {
    if (renaming) setDraft(agent.name);
  }, [renaming, agent.name]);
  const busy = agent.status !== "idle" && agent.status !== "completed" && agent.status !== "failed" && agent.status !== "cancelled" && agent.status !== "offline";

  return (
    <div
      className={cn(
        "group/session flex h-[22px] min-w-0 shrink-0 items-center",
        selected ? "bg-surface-selected" : "hover:bg-surface-hover",
      )}
      data-testid="agent-session"
      data-agent-name={agent.name}
    >
      {renaming ? (
        <form
          className="flex min-w-0 flex-1 items-center gap-1.5 px-3"
          onSubmit={(e) => {
            e.preventDefault();
            void onRename(draft);
          }}
        >
          <Bot className="size-4 shrink-0 text-agent" strokeWidth={1.75} aria-hidden="true" />
          <Input
            size="sm"
            autoFocus
            value={draft}
            maxLength={60}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={() => void onRename(draft)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                onCancelRename();
              }
            }}
            aria-label="Session name"
            className="h-[20px] min-w-0 flex-1 px-1 text-[13px]"
          />
        </form>
      ) : (
        <button
          type="button"
          role="radio"
          aria-checked={selected}
          id={`select-agent-${agent.agentId}`}
          data-status={agent.status}
          onClick={onSelect}
          onDoubleClick={onStartRename}
          onKeyDown={(e) => {
            if (e.key === "F2") {
              e.preventDefault();
              onStartRename();
            }
          }}
          className="flex h-full min-w-0 flex-1 cursor-default items-center gap-1.5 pl-3 pr-1 text-left text-[13px] text-fg outline-none focus-visible:shadow-[inset_0_0_0_1px_var(--border-focus)]"
        >
          <Bot className="size-4 shrink-0 text-agent" strokeWidth={1.75} aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate" title={agent.name}>
            {agent.name}
          </span>
          <AgentStatusChip status={visual} data-testid={`agent-status-${agent.agentId}`} className="max-w-[45%]" />
        </button>
      )}
      {!renaming ? (
        <Tooltip content={watching ? `Stop watching ${agent.name}` : `Watch ${agent.name} in the editor`}>
          <button
            type="button"
            aria-pressed={watching}
            aria-label={watching ? `Stop watching ${agent.name}` : `Watch ${agent.name} in the editor`}
            data-testid={`agent-session-watch-${agent.agentId}`}
            onClick={onToggleWatch}
            className={cn(
              "flex size-[20px] shrink-0 items-center justify-center rounded-sm outline-none hover:bg-surface-hover focus-visible:opacity-100 focus-visible:shadow-[var(--focus-ring)]",
              watching ? "text-agent opacity-100" : cn("text-fg-muted hover:text-fg", selected ? "opacity-100" : "opacity-0 group-hover/session:opacity-100"),
            )}
          >
            <Eye className="size-3.5" aria-hidden="true" />
          </button>
        </Tooltip>
      ) : null}
      {!renaming ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label={`Actions for ${agent.name}`}
              data-testid={`agent-session-menu-${agent.agentId}`}
              className={cn(
                "mr-1 flex size-[20px] shrink-0 items-center justify-center rounded-sm text-fg-muted outline-none hover:bg-surface-hover hover:text-fg focus-visible:opacity-100 focus-visible:shadow-[var(--focus-ring)] data-[state=open]:opacity-100",
                selected ? "opacity-100" : "opacity-0 group-hover/session:opacity-100",
              )}
            >
              <MoreHorizontal className="size-3.5" aria-hidden="true" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={onStartRename}>
              <Pencil className="size-3.5" aria-hidden="true" /> Rename
            </DropdownMenuItem>
            <DropdownMenuItem disabled={busy} onSelect={() => void onClose()} data-testid={`agent-session-close-${agent.agentId}`}>
              <X className="size-3.5" aria-hidden="true" /> {busy ? "Close (stop its run first)" : "Close session"}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
    </div>
  );
}

/**
 * An action waiting for a human decision, asked inline at the end of the conversation: what
 * it does in one mono line, its risk, the full input it will run with, and the decision.
 */
function ApprovalCard({
  approval,
  agentName,
  rememberDecision,
  onRememberChange,
  onDecide,
}: {
  approval: PendingApproval;
  agentName: string;
  rememberDecision: boolean;
  onRememberChange: (value: boolean) => void;
  onDecide: (approved: boolean) => void;
}): JSX.Element {
  const { question, subject } = approvalSummary(approval.toolName, approval.input);
  const risk = RISK_TONE[approval.risk];
  return (
    <section
      id="agent-approval-card"
      aria-live="assertive"
      aria-label="Action requires approval"
      className="mx-1 mt-2 animate-slide-up rounded-md border border-border bg-surface-sunken p-2.5"
    >
      <header className="flex min-w-0 items-center gap-2">
        <ShieldAlert className="size-4 shrink-0 text-warn" aria-hidden="true" />
        <h3 className="min-w-0 truncate text-[13px] font-medium text-fg">{question}</h3>
        <span id="approval-risk-badge" className={cn("ml-auto shrink-0 text-[12px] font-medium", risk?.text ?? "text-warn")}>
          {risk?.label ?? `${approval.risk} risk`}
        </span>
      </header>
      <code className="mt-2 block overflow-x-auto whitespace-pre rounded-sm border border-border-subtle bg-surface-base px-2 py-1.5 font-mono text-[12px] text-fg" data-testid="approval-subject">
        {subject}
      </code>
      <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-[12px]">
        <dt className="text-fg-subtle">Tool</dt>
        <dd className="font-mono text-[11px] text-fg-muted">{approval.toolName}</dd>
        <dt className="text-fg-subtle">Agent</dt>
        <dd className="text-fg-muted">{agentName}</dd>
        {approval.parametersHash ? (
          <>
            <dt className="text-fg-subtle">Integrity</dt>
            <dd id="approval-param-hash" className="font-mono text-[11px] text-fg-muted">
              Fingerprint: <code>{approval.parametersHash.slice(0, 16)}…</code>
            </dd>
          </>
        ) : null}
        {approval.expiresAt ? (
          <>
            <dt className="text-fg-subtle">Expires</dt>
            <dd className="meta-mono">{new Date(approval.expiresAt).toLocaleTimeString()}</dd>
          </>
        ) : null}
      </dl>
      <pre className="mt-2 max-h-40 overflow-auto rounded-sm border border-border-subtle bg-surface-base p-2 font-mono text-2xs text-fg-muted" aria-label="Full input">
        {JSON.stringify(approval.input, null, 2)}
      </pre>
      <label className="mt-2 flex cursor-pointer items-center gap-2 text-xs text-fg-muted">
        <Checkbox id="approval-remember-checkbox" checked={rememberDecision} onCheckedChange={(v) => onRememberChange(v === true)} />
        Remember for this session (grant scoped permission)
      </label>
      <div className="mt-2.5 flex items-center gap-1.5">
        <Button variant="primary" size="sm" id="agent-approve-btn" className="rounded-md" onClick={() => onDecide(true)}>
          <Check /> Approve
        </Button>
        <Button variant="outline" size="sm" id="agent-reject-btn" className="rounded-md" onClick={() => onDecide(false)}>
          <X /> Reject
        </Button>
        <span className="meta-mono ml-auto truncate">decided on this device</span>
      </div>
    </section>
  );
}
