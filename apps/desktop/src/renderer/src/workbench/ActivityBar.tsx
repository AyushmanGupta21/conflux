import * as React from "react";
import {
  Files,
  Search,
  GitBranch,
  Bot,
  Network,
  CircleAlert,
  Brain,
  History,
  Plug,
  ScrollText,
  Settings,
  SunMoon,
  Rows3,
  Sparkles,
  ShieldCheck,
  Wrench,
  Gauge,
  Cpu,
  ArrowDownToLine,
  FolderKanban,
  ListOrdered,
  LifeBuoy,
  Ellipsis,
  Workflow,
  MonitorPlay,
  LayoutGrid,
  Waypoints,
  UsersRound,
  Clapperboard,
  MessagesSquare,
  type LucideIcon,
} from "lucide-react";
import { cn } from "../lib/cn";
import { Tooltip } from "../components/ui/tooltip";
import { CountBadge } from "../components/ui/badge";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "../components/ui/dropdown-menu";
import { useWorkbenchStore, type ActivityItem } from "./workbenchStore";
import { useMotionStore } from "../motion/useMotionStore";
import { useEditorAnimationStore, type EditorAnimationSetting } from "../editor/editorAnimation";
import { useGitStore } from "../git/gitStore";
import { useVerificationStore } from "../verification/verificationStore";
import { useBrainStore } from "../brain/brainStore";
import { useAgentStore } from "../agent/agentStore";
import { useCoordinationBadges } from "./useCoordinationBadges";
import { useModelStore } from "../agent/modelStore";
import { useUpdateStore } from "../update/updateStore";
import { AccountMenu } from "../account/AccountMenu";
import { useResourceStore } from "../resource/resourceStore";
import { useRecoveryStore } from "../agent/recoveryStore";
import { GettingStartedRailButton } from "../onboarding/GettingStartedDialog";
import { useTotalUnread } from "../chat/chatStore";
import { useInvitationsStore } from "../shared/invitationsStore";

interface ActivityEntry {
  id: ActivityItem;
  label: string;
  shortcut?: string;
  icon: LucideIcon;
  testId: string;
  /** Lives in the "More views" menu; its icon shows in the bar only while it is open (VS Code overflow). */
  overflow?: boolean;
}

const PRIMARY: ActivityEntry[] = [
  { id: "sessions", label: "Sessions", icon: LayoutGrid, testId: "sidebar-tab-sessions" },
  { id: "agentsMap", label: "Agents Map", icon: Waypoints, testId: "sidebar-tab-agents-map" },
  { id: "people", label: "People", icon: UsersRound, testId: "sidebar-tab-people" },
  { id: "files", label: "Explorer", shortcut: "Ctrl+Shift+E", icon: Files, testId: "sidebar-tab-files" },
  { id: "search", label: "Search", shortcut: "Ctrl+Shift+F", icon: Search, testId: "sidebar-tab-search" },
  { id: "git", label: "Source Control", shortcut: "Ctrl+Shift+G", icon: GitBranch, testId: "sidebar-tab-git" },
  { id: "agents", label: "Agents", shortcut: "Ctrl+Shift+B", icon: Bot, testId: "sidebar-tab-agents" },
  { id: "team", label: "Team", icon: Workflow, testId: "sidebar-tab-team" },
  { id: "shared", label: "Shared Projects", icon: FolderKanban, testId: "sidebar-tab-shared" },
  { id: "chat", label: "Team Chat", icon: MessagesSquare, testId: "sidebar-tab-chat" },
  { id: "coordination", label: "Coordination", icon: Network, testId: "sidebar-tab-coordination" },
  { id: "brain", label: "Project Brain", icon: Brain, testId: "sidebar-tab-brain" },
  { id: "problems", label: "Problems", icon: CircleAlert, testId: "sidebar-tab-problems", overflow: true },
  { id: "provenance", label: "Provenance", icon: History, testId: "sidebar-tab-provenance", overflow: true },
  { id: "integrations", label: "Integrations", icon: Plug, testId: "sidebar-tab-integrations", overflow: true },
  { id: "audit", label: "Audit Log", icon: ScrollText, testId: "sidebar-tab-audit", overflow: true },
  { id: "preview", label: "Live Preview", icon: MonitorPlay, testId: "sidebar-tab-preview", overflow: true },
];

export interface ActivityBarProps {
  onOpenPermissions: () => void;
  onOpenToolchain: () => void;
  onOpenLimits: () => void;
  onOpenSecurity: () => void;
}

/**
 * Activity bar (docs/ui-ux.md §11-§13): icon rail with tooltips, attention
 * indicators and a settings menu. Items are `role="tab"` inside a
 * `role="tablist"` so assistive tech reads it as the primary navigation.
 */
export function ActivityBar({ onOpenPermissions, onOpenToolchain, onOpenLimits, onOpenSecurity }: ActivityBarProps): JSX.Element {
  const sidebarView = useWorkbenchStore((s) => s.sidebarView);
  const sidebarOpen = useWorkbenchStore((s) => s.sidebarOpen);
  const auxBarOpen = useWorkbenchStore((s) => s.auxBarOpen);
  const previewOpen = useWorkbenchStore((s) => s.previewOpen);
  const sessionsOpen = useWorkbenchStore((s) => s.sessionsOpen);
  const agentsMapOpen = useWorkbenchStore((s) => s.agentsMapOpen);
  const peopleOpen = useWorkbenchStore((s) => s.peopleOpen);
  const activate = useWorkbenchStore((s) => s.activate);
  const theme = useWorkbenchStore((s) => s.theme);
  const setTheme = useWorkbenchStore((s) => s.setTheme);
  const density = useWorkbenchStore((s) => s.density);
  const setDensity = useWorkbenchStore((s) => s.setDensity);
  const motionPreference = useMotionStore((s) => s.preference);
  const setMotionPreference = useMotionStore((s) => s.setPreference);
  const editorAnimation = useEditorAnimationStore((s) => s.setting);
  const setEditorAnimation = useEditorAnimationStore((s) => s.setSetting);

  const gitChangeCount = useGitStore((s) => s.files.length);
  const problemCount = useVerificationStore((s) => s.latestJob?.diagnostics.length ?? 0);
  const brainContradictions = useBrainStore((s) => s.contradictions.length);
  // Any of this device's agents, not only the one selected in the Agents panel.
  const agentRunning = useAgentStore((s) => [s, ...Object.values(s.views)].some((v) => v.activeRun?.status === "running" || v.activeRun?.status === "waiting_approval"));
  const agentNeedsApproval = useAgentStore((s) => [s, ...Object.values(s.views)].some((v) => v.pendingApproval !== null));
  const { openConflicts, teammateAgentsActive } = useCoordinationBadges();
  const chatUnread = useTotalUnread();
  const invitationCount = useInvitationsStore((s) => s.invitations.length);

  const badgeFor = (id: ActivityItem): React.ReactNode => {
    switch (id) {
      case "git":
        return <CountBadge count={gitChangeCount} tone="info" />;
      case "problems":
        return <CountBadge count={problemCount} tone={problemCount > 0 ? "danger" : "neutral"} />;
      case "shared":
        return <CountBadge count={invitationCount} tone="info" />;
      case "chat":
        return <CountBadge count={chatUnread} tone="info" />;
      case "coordination":
        return <CountBadge count={openConflicts} tone="danger" />;
      case "brain":
        return <CountBadge count={brainContradictions} tone="warn" />;
      case "agents":
        return agentNeedsApproval ? (
          <span className="absolute right-2 top-1.5 size-2 rounded-pill bg-warn animate-pulse-soft" role="img" aria-label="Agent needs approval" />
        ) : agentRunning ? (
          <span className="absolute right-2 top-1.5 size-2 rounded-pill bg-live animate-pulse-soft" role="img" aria-label="Agent working" />
        ) : null;
      default:
        return null;
    }
  };

  return (
    <nav
      aria-label="Primary"
      className="sidebar-tabs flex h-full w-[var(--shell-activitybar-width)] shrink-0 flex-col items-center border-r border-border-subtle bg-surface-raised py-1"
      role="tablist"
      aria-orientation="vertical"
    >
      <GettingStartedRailButton />
      {PRIMARY.filter((entry) => !entry.overflow || (entry.id === "preview" ? previewOpen : sidebarOpen && sidebarView === entry.id)).map((entry) => {
        const Icon = entry.icon;
        const isActive =
          entry.id === "agents"
            ? auxBarOpen
            : entry.id === "preview"
              ? previewOpen
              : entry.id === "sessions"
                ? sessionsOpen
                : entry.id === "agentsMap"
                  ? agentsMapOpen
                  : entry.id === "people"
                    ? peopleOpen
                  : sidebarOpen && sidebarView === entry.id;
        const badge = badgeFor(entry.id);
        return (
          <Tooltip key={entry.id} content={entry.label} shortcut={entry.shortcut} side="right">
            <button
              type="button"
              role="tab"
              aria-selected={isActive}
              aria-label={entry.label}
              data-testid={entry.testId}
              data-view={entry.id}
              onClick={() => activate(entry.id)}
              className={cn(
                "group relative flex h-11 w-full items-center justify-center transition-ui outline-none",
                "text-fg-subtle hover:text-fg",
                isActive && "text-fg",
                "focus-visible:shadow-[var(--focus-ring)] focus-visible:rounded-sm",
              )}
            >
              <span
                aria-hidden="true"
                className={cn(
                  "absolute left-0 top-1/2 h-5 w-0.5 -translate-y-1/2 rounded-r-sm bg-primary transition-ui",
                  isActive ? "opacity-100" : "opacity-0",
                )}
              />
              <Icon className="size-[22px]" strokeWidth={1.6} />
              {entry.id === "team" && teammateAgentsActive > 0 ? (
                // As on the website: a small agent-purple dot while teammates' agents are working.
                <span
                  className="pointer-events-none absolute right-3 top-2.5 size-1.5 rounded-pill bg-agent shadow-[0_0_0_2px_var(--surface-raised)]"
                  role="img"
                  aria-label={`${teammateAgentsActive} teammate agent${teammateAgentsActive === 1 ? "" : "s"} working`}
                  data-testid="activity-team-dot"
                />
              ) : null}
              {badge ? (
                <span className="pointer-events-none absolute bottom-1.5 right-1.5 [&>span]:shadow-[0_0_0_2px_var(--surface-raised)]">
                  {badge}
                </span>
              ) : null}
            </button>
          </Tooltip>
        );
      })}

      <DropdownMenu>
        <Tooltip content="More views" side="right">
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label="More views"
              data-testid="activity-more-btn"
              className="relative flex h-11 w-full items-center justify-center text-fg-subtle transition-ui hover:text-fg data-[state=open]:text-fg outline-none focus-visible:shadow-[var(--focus-ring)] focus-visible:rounded-sm"
            >
              <Ellipsis className="size-[22px]" strokeWidth={1.6} />
              {problemCount > 0 ? (
                <span
                  className="pointer-events-none absolute right-2.5 top-2.5 size-2 rounded-pill bg-danger shadow-[0_0_0_2px_var(--surface-raised)]"
                  role="img"
                  aria-label={`${problemCount} problems`}
                />
              ) : null}
            </button>
          </DropdownMenuTrigger>
        </Tooltip>
        <DropdownMenuContent side="right" align="start" className="min-w-[200px]">
          {PRIMARY.filter((entry) => entry.overflow).map((entry) => {
            const Icon = entry.icon;
            return (
              <DropdownMenuItem key={entry.id} onSelect={() => activate(entry.id)} data-testid={`activity-more-${entry.id}`}>
                <Icon /> <span className="flex-1">{entry.label}</span>
                {badgeFor(entry.id)}
              </DropdownMenuItem>
            );
          })}
        </DropdownMenuContent>
      </DropdownMenu>

      <div className="mt-auto flex w-full flex-col items-center">
        <AccountMenu />
        <DropdownMenu>
          <Tooltip content="Settings" side="right">
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                aria-label="Settings"
                data-testid="activity-settings-btn"
                className="flex h-11 w-full items-center justify-center text-fg-subtle transition-ui hover:text-fg data-[state=open]:text-fg outline-none focus-visible:shadow-[var(--focus-ring)] focus-visible:rounded-sm"
              >
                <Settings className="size-[22px]" strokeWidth={1.6} />
              </button>
            </DropdownMenuTrigger>
          </Tooltip>
          <DropdownMenuContent side="right" align="end" className="min-w-[220px]">
            <DropdownMenuLabel>Appearance</DropdownMenuLabel>
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>
                <SunMoon /> Theme
                <span className="ml-auto pl-4 text-xs capitalize text-fg-subtle">{theme}</span>
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent>
                <DropdownMenuRadioGroup value={theme} onValueChange={(v) => setTheme(v as typeof theme)}>
                  <DropdownMenuRadioItem value="dark">Dark (Deep Ink)</DropdownMenuRadioItem>
                  <DropdownMenuRadioItem value="light">Light (Warm Ivory)</DropdownMenuRadioItem>
                  <DropdownMenuRadioItem value="system">Follow system</DropdownMenuRadioItem>
                </DropdownMenuRadioGroup>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>
                <Rows3 /> Density
                <span className="ml-auto pl-4 text-xs capitalize text-fg-subtle">{density}</span>
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent>
                <DropdownMenuRadioGroup value={density} onValueChange={(v) => setDensity(v as typeof density)}>
                  <DropdownMenuRadioItem value="compact">Compact</DropdownMenuRadioItem>
                  <DropdownMenuRadioItem value="standard">Standard</DropdownMenuRadioItem>
                  <DropdownMenuRadioItem value="comfortable">Comfortable</DropdownMenuRadioItem>
                </DropdownMenuRadioGroup>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>
                <Sparkles /> Motion
                <span className="ml-auto pl-4 text-xs capitalize text-fg-subtle">{motionPreference}</span>
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent>
                <DropdownMenuRadioGroup
                  value={motionPreference}
                  onValueChange={(v) => setMotionPreference(v as typeof motionPreference)}
                >
                  <DropdownMenuRadioItem value="full">Full</DropdownMenuRadioItem>
                  <DropdownMenuRadioItem value="reduced">Reduced</DropdownMenuRadioItem>
                  <DropdownMenuRadioItem value="system">Follow system</DropdownMenuRadioItem>
                </DropdownMenuRadioGroup>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
            {/* How an agent's live edit plays in the editor (editor/editorAnimation.ts). */}
            <DropdownMenuSub>
              <DropdownMenuSubTrigger data-testid="settings-editor-animation">
                <Clapperboard /> Editor animation
                <span className="ml-auto pl-4 text-xs capitalize text-fg-subtle">{editorAnimation}</span>
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent>
                <DropdownMenuRadioGroup value={editorAnimation} onValueChange={(v) => setEditorAnimation(v as EditorAnimationSetting)}>
                  <DropdownMenuRadioItem value="auto">Auto</DropdownMenuRadioItem>
                  <DropdownMenuRadioItem value="full">Full</DropdownMenuRadioItem>
                  <DropdownMenuRadioItem value="lite">Lite</DropdownMenuRadioItem>
                  <DropdownMenuRadioItem value="off">Off</DropdownMenuRadioItem>
                </DropdownMenuRadioGroup>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
            <DropdownMenuSeparator />
            <DropdownMenuLabel>Agents</DropdownMenuLabel>
            <DropdownMenuItem onSelect={() => useModelStore.getState().setDialogOpen(true)} data-testid="settings-model-item">
              <Cpu /> Model &amp; API key
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={onOpenPermissions}>
              <ShieldCheck /> Agent permissions
            </DropdownMenuItem>
            <DropdownMenuItem
              id="resource-governance-btn"
              data-testid="resource-governance-btn"
              onSelect={() => useResourceStore.getState().setModalOpen(true)}
            >
              <ListOrdered /> Resource queue &amp; budgets
            </DropdownMenuItem>
            <DropdownMenuItem
              id="agent-recovery-btn"
              data-testid="agent-recovery-btn"
              onSelect={() => useRecoveryStore.getState().setModalOpen(true)}
            >
              <LifeBuoy /> Recovery &amp; checkpoints
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => useUpdateStore.getState().setDialogOpen(true)} data-testid="settings-update-item">
              <ArrowDownToLine /> Check for updates…
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuLabel>Workspace</DropdownMenuLabel>
            <DropdownMenuItem id="security-governance-btn" data-testid="security-governance-btn" onSelect={onOpenSecurity}>
              <ShieldCheck /> Security &amp; privacy
            </DropdownMenuItem>
            <DropdownMenuItem id="audit-trail-btn" data-testid="audit-trail-btn" onSelect={() => activate("audit")}>
              <ScrollText /> Audit log
            </DropdownMenuItem>
            <DropdownMenuItem id="toolchain-btn" data-testid="toolchain-btn" onSelect={onOpenToolchain}>
              <Wrench /> Toolchain
            </DropdownMenuItem>
            <DropdownMenuItem id="memory-limits-btn" data-testid="memory-limits-btn" onSelect={onOpenLimits}>
              <Gauge /> Memory limits &amp; indexing
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </nav>
  );
}
