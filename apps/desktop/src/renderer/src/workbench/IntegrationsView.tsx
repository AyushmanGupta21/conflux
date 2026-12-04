import * as React from "react";
import { Bug, Workflow, Activity, MessageSquare, Rocket, Plug, Server } from "lucide-react";
import { cn } from "../lib/cn";
import { PanelHeader } from "../components/ui/resizable";
import { Tooltip } from "../components/ui/tooltip";
import { useWorkbenchStore, type SideBarView } from "./workbenchStore";
import { IssuesPanel } from "../issues/IssuesPanel";
import { CiPanel } from "../ci/CiPanel";
import { ObservabilityPanel } from "../observability/ObservabilityPanel";
import { CommunicationPanel } from "../communication/CommunicationPanel";
import { DeploymentPanel } from "../deployment/DeploymentPanel";
import { McpPanel } from "../mcp/McpPanel";
import { RemoteAgentsPanel } from "../remote/RemoteAgentsPanel";

type IntegrationTab = Extract<SideBarView, "issues" | "ci" | "observability" | "communication" | "deployment" | "mcp" | "remoteAgents">;

const TABS: Array<{ id: IntegrationTab; label: string; icon: React.ElementType; testId: string }> = [
  { id: "issues", label: "Issues", icon: Bug, testId: "sidebar-tab-issues" },
  { id: "ci", label: "CI", icon: Workflow, testId: "sidebar-tab-ci" },
  { id: "observability", label: "Observability", icon: Activity, testId: "sidebar-tab-observability" },
  { id: "communication", label: "Communication", icon: MessageSquare, testId: "sidebar-tab-communication" },
  { id: "deployment", label: "Deployment", icon: Rocket, testId: "sidebar-tab-deployment" },
  { id: "mcp", label: "MCP", icon: Plug, testId: "sidebar-tab-mcp" },
  { id: "remoteAgents", label: "Runners", icon: Server, testId: "sidebar-tab-remote-agents" },
];

/**
 * Screen 17 — Integrations (docs/ui-ux.md §145): one view hosting every external
 * system (issues, CI, observability, communication, deployment, MCP, remote runners).
 */
export function IntegrationsView({ workspaceId }: { workspaceId: string }): JSX.Element {
  const sidebarView = useWorkbenchStore((s) => s.sidebarView);
  const showSidebarView = useWorkbenchStore((s) => s.showSidebarView);
  const active: IntegrationTab = TABS.some((t) => t.id === sidebarView) ? (sidebarView as IntegrationTab) : "issues";

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PanelHeader title="Integrations" />
      <div className="flex shrink-0 items-center gap-0.5 overflow-x-auto border-b border-border-subtle px-1 py-1" role="tablist" aria-label="Integrations">
        {TABS.map((tab) => {
          const Icon = tab.icon;
          const isActive = tab.id === active;
          return (
            <Tooltip key={tab.id} content={tab.label}>
              <button
                type="button"
                role="tab"
                aria-selected={isActive}
                aria-label={tab.label}
                data-testid={tab.testId}
                onClick={() => showSidebarView(tab.id)}
                className={cn(
                  "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-sm px-2 text-xs transition-ui outline-none focus-visible:shadow-[var(--focus-ring)]",
                  isActive ? "bg-surface-selected text-fg" : "text-fg-muted hover:bg-surface-hover hover:text-fg",
                )}
              >
                <Icon className="size-3.5" aria-hidden="true" />
                {/* The side bar is narrow at every window size: label the active tab only (one row). */}
                <span className={cn(!isActive && "sr-only-a11y")}>{tab.label}</span>
              </button>
            </Tooltip>
          );
        })}
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        {active === "issues" ? (
          <IssuesPanel workspaceId={workspaceId} />
        ) : active === "ci" ? (
          <CiPanel workspaceId={workspaceId} />
        ) : active === "observability" ? (
          <ObservabilityPanel workspaceId={workspaceId} />
        ) : active === "communication" ? (
          <CommunicationPanel workspaceId={workspaceId} />
        ) : active === "deployment" ? (
          <DeploymentPanel workspaceId={workspaceId} />
        ) : active === "mcp" ? (
          <McpPanel workspaceId={workspaceId} />
        ) : (
          <RemoteAgentsPanel />
        )}
      </div>
    </div>
  );
}
