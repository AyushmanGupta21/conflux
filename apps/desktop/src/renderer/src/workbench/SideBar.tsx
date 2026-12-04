import * as React from "react";
import { FolderOpen } from "lucide-react";
import { Button } from "../components/ui/button";
import { EmptyState } from "../components/ui/empty-state";
import { PanelHeader } from "../components/ui/resizable";
import { useWorkbenchStore } from "./workbenchStore";
import { useWorkspaceStore } from "./workspaceStore";
import { ExplorerView } from "./ExplorerView";
import { SearchView } from "./SearchView";
import { IntegrationsView } from "./IntegrationsView";
import { GitPanel } from "../git/GitPanel";
import { ProblemsPanel } from "../verification/ProblemsPanel";
import { CoordinationPanel } from "../coordination/CoordinationPanel";
import { ProjectBrainPanel } from "../brain/ProjectBrainPanel";
import { ProvenanceInspector } from "../provenance/ProvenanceInspector";
import { AuditView } from "../audit/AuditView";
import { SharedProjectsView } from "../shared/SharedProjectsView";
import { TeamView } from "../team/TeamView";
import { ChatView } from "../chat/ChatView";

const TITLES: Record<string, string> = {
  git: "Source Control",
  problems: "Problems",
  coordination: "Coordination",
  team: "Team",
  brain: "Project Brain",
  provenance: "Provenance",
  audit: "Audit Log",
};

/** Primary side bar: hosts exactly one view container at a time. */
export function SideBar(): JSX.Element {
  const view = useWorkbenchStore((s) => s.sidebarView);
  const workspace = useWorkspaceStore((s) => s.workspace);
  const openFolder = useWorkspaceStore((s) => s.openFolder);

  if (view === "files") return <ExplorerView />;
  if (view === "search") return <SearchView />;
  // Shared projects live on the server and do not need a local folder.
  if (view === "shared") return <SharedProjectsView />;
  if (view === "chat") return <ChatView />;

  if (!workspace) {
    return (
      <div className="flex h-full flex-col">
        <PanelHeader title={TITLES[view] ?? "Integrations"} />
        <EmptyState
          icon={<FolderOpen />}
          title="Open a folder to use this view."
          action={
            <Button size="sm" variant="primary" onClick={() => void openFolder()}>
              <FolderOpen /> Open Folder
            </Button>
          }
        />
      </div>
    );
  }

  const workspaceId = workspace.workspaceId;

  switch (view) {
    case "team":
      // The team belongs to the shared project linked to this folder.
      return <TeamView />;
    case "git":
      return (
        <div className="flex h-full min-h-0 flex-col">
          <PanelHeader title="Source Control" />
          <div className="min-h-0 flex-1 overflow-auto">
            <GitPanel />
          </div>
        </div>
      );
    case "problems":
      return (
        <div className="flex h-full min-h-0 flex-col">
          <PanelHeader title="Problems" />
          <div className="min-h-0 flex-1 overflow-auto">
            <ProblemsPanel />
          </div>
        </div>
      );
    case "coordination":
      return (
        <div className="flex h-full min-h-0 flex-col">
          <PanelHeader title="Coordination" />
          <div className="min-h-0 flex-1 overflow-auto">
            <CoordinationPanel workspaceId={workspaceId} />
          </div>
        </div>
      );
    case "brain":
      return (
        <div className="flex h-full min-h-0 flex-col">
          <PanelHeader title="Project Brain" />
          <div className="min-h-0 flex-1 overflow-auto">
            <ProjectBrainPanel />
          </div>
        </div>
      );
    case "provenance":
      return (
        <div className="flex h-full min-h-0 flex-col">
          <PanelHeader title="Provenance" />
          <div className="min-h-0 flex-1 overflow-auto">
            <ProvenanceInspector workspaceId={workspaceId} />
          </div>
        </div>
      );
    case "audit":
      return (
        <div className="flex h-full min-h-0 flex-col">
          <PanelHeader title="Audit Log" />
          <div className="min-h-0 flex-1 overflow-auto">
            <AuditView workspaceId={workspaceId} />
          </div>
        </div>
      );
    default:
      return <IntegrationsView workspaceId={workspaceId} />;
  }
}
