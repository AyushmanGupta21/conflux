import * as React from "react";
import { useEffect, useState } from "react";
import { FolderOpen, GitBranch, Terminal, Keyboard, Bot } from "lucide-react";
import { useWorkspaceStore, type WorkspaceSummary } from "./workspaceStore";
import { useCloneDialogStore } from "../git/cloneDialogStore";
import { Wordmark } from "../components/brand/Logo";

/**
 * Welcome page, laid out like VS Code's: a quiet title, a "Start" list of text actions,
 * "Recent" folders, and a short "Help" column. No hero, no gradients, no marketing copy.
 */
export function WelcomeView({ onOpenCommandPalette, onOpenShortcuts }: { onOpenCommandPalette: () => void; onOpenShortcuts?: () => void }): JSX.Element {
  const openFolder = useWorkspaceStore((s) => s.openFolder);
  const [recent, setRecent] = useState<WorkspaceSummary[] | null>(null);

  useEffect(() => {
    let cancelled = false;
    void window.conflux.workspace.listRecent({ maxResults: 8 }).then((res) => {
      if (!cancelled) setRecent(res.ok ? res.data.recentWorkspaces : []);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <div className="flex h-full min-h-0 flex-1 overflow-auto bg-surface-editor" data-testid="welcome-view">
      <div className="mx-auto grid w-full max-w-[1000px] content-start grid-cols-1 gap-x-16 gap-y-10 px-12 pt-[12vh] pb-12 md:grid-cols-2">
        <header className="md:col-span-2">
          <h1 className="m-0">
            <Wordmark size={30} className="gap-3.5" textClassName="text-[22px] tracking-[0.32em]" />
          </h1>
          <p className="mt-3 text-[17px] font-normal tracking-[-0.01em] text-fg-muted">Build together — people and agents, one project</p>
        </header>

        <div className="flex flex-col gap-8">
          <WelcomeSection title="Start">
            <WelcomeAction icon={<FolderOpen />} testId="welcome-open-folder-btn" onClick={() => void openFolder()}>
              Open Folder…
            </WelcomeAction>
            <WelcomeAction icon={<GitBranch />} testId="welcome-clone-repo-btn" onClick={() => useCloneDialogStore.getState().setOpen(true)}>
              Clone Git Repository…
            </WelcomeAction>
            <WelcomeAction icon={<Terminal />} onClick={onOpenCommandPalette}>
              Show All Commands
            </WelcomeAction>
          </WelcomeSection>

          <WelcomeSection title="Recent">
            {recent === null ? (
              <p className="text-[13px] text-fg-subtle">Loading…</p>
            ) : recent.length === 0 ? (
              <p className="text-[13px] text-fg-muted">
                You have no recent folders,{" "}
                <button type="button" className="text-fg-link hover:underline" onClick={() => void openFolder()}>
                  open a folder
                </button>{" "}
                to start.
              </p>
            ) : (
              <ul className="flex flex-col" data-testid="welcome-recent-list">
                {recent.map((ws) => (
                  <li key={ws.workspaceId} className="flex min-w-0 items-baseline gap-3 py-[3px] text-[13px]">
                    <button
                      type="button"
                      onClick={() => void openFolder(ws.localPath)}
                      className="shrink-0 text-fg-link outline-none hover:underline focus-visible:underline"
                      title={ws.localPath}
                    >
                      {ws.workspaceName}
                    </button>
                    <span className="truncate text-fg-subtle">{ws.localPath}</span>
                  </li>
                ))}
              </ul>
            )}
          </WelcomeSection>
        </div>

        <div className="flex flex-col gap-8">
          <WelcomeSection title="Work with agents">
            <p className="max-w-[46ch] text-[13px] leading-relaxed text-fg-muted">
              Open the Agents view to give an agent a task. Everyone on the project sees what each agent is working on,
              which files it holds and how far along it is.
            </p>
            <WelcomeAction icon={<Bot />} onClick={onOpenCommandPalette}>
              Configure a Model…
            </WelcomeAction>
          </WelcomeSection>
          <WelcomeSection title="Help">
            <WelcomeAction icon={<Keyboard />} onClick={() => (onOpenShortcuts ? onOpenShortcuts() : onOpenCommandPalette())}>
              Keyboard Shortcuts
            </WelcomeAction>
          </WelcomeSection>
        </div>
      </div>
    </div>
  );
}

function WelcomeSection({ title, children }: { title: string; children: React.ReactNode }): JSX.Element {
  return (
    <section className="flex flex-col gap-2">
      <h2 className="text-[13px] font-normal text-fg-strong">{title}</h2>
      <div className="flex flex-col gap-0.5">{children}</div>
    </section>
  );
}

function WelcomeAction({
  icon,
  children,
  onClick,
  testId,
}: {
  icon: React.ReactElement;
  children: React.ReactNode;
  onClick: () => void;
  testId?: string;
}): JSX.Element {
  return (
    <button
      type="button"
      data-testid={testId}
      onClick={onClick}
      className="flex w-fit items-center gap-2 py-[3px] text-[13px] text-fg-link outline-none hover:underline focus-visible:underline [&>svg]:size-4 [&>svg]:shrink-0"
    >
      {icon}
      {children}
    </button>
  );
}
