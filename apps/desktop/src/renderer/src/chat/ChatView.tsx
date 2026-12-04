import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, LogIn, Plus, RefreshCw, RotateCcw, SendHorizontal, Trash2 } from "lucide-react";
import { cn } from "../lib/cn";
import { Button } from "../components/ui/button";
import { EmptyState } from "../components/ui/empty-state";
import { PanelHeader } from "../components/ui/resizable";
import { SkeletonLines } from "../components/ui/skeleton";
import { Tooltip } from "../components/ui/tooltip";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../components/ui/select";
import { useAccountStore } from "../account/accountStore";
import { useSharedStore } from "../shared/sharedStore";
import { teammateHue, useTeammateHueVersion } from "../shared/teammateColor";
import { useWorkspaceStore } from "../workbench/workspaceStore";
import { MAX_CHAT_MESSAGE, dayLabel, groupMessages, timeLabel, unreadCount, type ChatGroup } from "./chatModel";
import { resolveChatProject, useChatStore, type PendingChat, type ProjectChat } from "./chatStore";

/** Within this distance of the bottom, new messages scroll into view; further up, a pill offers to. */
const STICK_PX = 80;

/**
 * Team chat (side bar): the people of a shared project talk to each other. One conversation
 * per project; messages are plain text (never markup) and never reach an agent.
 */
export function ChatView(): JSX.Element {
  const signedIn = useSharedStore((s) => s.signedIn);
  const projects = useSharedStore((s) => s.projects);
  const loadingProjects = useSharedStore((s) => s.loading);
  const authStatus = useAccountStore((s) => s.state?.status);
  const workspaceId = useWorkspaceStore((s) => s.workspace?.workspaceId ?? null);
  const selected = useChatStore((s) => s.selectedProjectId);
  const select = useChatStore((s) => s.select);
  const setViewing = useChatStore((s) => s.setViewing);
  const projectId = useMemo(() => resolveChatProject(selected, workspaceId), [selected, workspaceId, projects]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    setViewing(true);
    return () => setViewing(false);
  }, [setViewing]);

  // Pin the shown project (watch it for live events, load it once).
  useEffect(() => {
    if (projectId && projectId !== selected) select(projectId);
  }, [projectId, selected, select]);

  if (!signedIn) {
    return (
      <div className="flex h-full flex-col" data-testid="chat-view">
        <PanelHeader title="Team Chat" />
        <EmptyState
          title={authStatus === "expired" ? "Session expired" : "Talk with your team"}
          description="Sign in to chat with the people in your shared projects."
          action={
            <Button size="sm" variant="primary" onClick={() => useAccountStore.getState().setDialogOpen(true)}>
              <LogIn /> Sign in
            </Button>
          }
        />
      </div>
    );
  }

  if (!projectId) {
    return (
      <div className="flex h-full flex-col" data-testid="chat-view">
        <PanelHeader title="Team Chat" />
        {loadingProjects ? (
          <div className="px-4 py-3">
            <SkeletonLines lines={3} />
          </div>
        ) : (
          <EmptyState
            title="No shared project yet"
            description="Each shared project has a chat for its members. Create a project, or ask a teammate to invite you to theirs."
            action={
              <Button size="sm" variant="primary" onClick={() => useSharedStore.getState().setCreateDialogOpen(true)}>
                <Plus /> New shared project
              </Button>
            }
          />
        )}
      </div>
    );
  }

  return <Conversation projectId={projectId} />;
}

function Conversation({ projectId }: { projectId: string }): JSX.Element {
  const projects = useSharedStore((s) => s.projects);
  const select = useChatStore((s) => s.select);
  const chat = useChatStore((s) => s.chats[projectId]);
  const load = useChatStore((s) => s.load);
  const project = projects.find((p) => p.project_id === projectId);

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="chat-view">
      <PanelHeader
        title="Team Chat"
        actions={
          <Tooltip content="Refresh">
            <Button variant="ghost" size="icon-sm" aria-label="Refresh the chat" onClick={() => void load(projectId)} disabled={chat?.loading}>
              <RefreshCw className={cn(chat?.loading && "animate-spin-slow")} />
            </Button>
          </Tooltip>
        }
      />
      {projects.length > 1 ? (
        <div className="border-b border-border-subtle px-3 py-2">
          <Select value={projectId} onValueChange={(id) => select(id)}>
            <SelectTrigger size="sm" aria-label="Project" data-testid="chat-project-select">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {projects.map((p) => (
                <SelectItem key={p.project_id} value={p.project_id}>
                  <ProjectOption projectId={p.project_id} name={p.name} />
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      ) : (
        <div className="border-b border-border-subtle px-3 py-1.5 text-[12px] text-fg-muted">{project?.name ?? "Shared project"} · everyone in the project</div>
      )}
      <Messages projectId={projectId} chat={chat} />
      <Composer projectId={projectId} />
    </div>
  );
}

function ProjectOption({ projectId, name }: { projectId: string; name: string }): JSX.Element {
  const unread = useChatStore((s) => {
    const me = useAccountStore.getState().state?.user?.id ?? null;
    const c = s.chats[projectId];
    return c ? unreadCount(c.messages, s.lastRead[projectId] ?? null, me) : 0;
  });
  return (
    <span className="flex items-center gap-2">
      <span className="truncate">{name}</span>
      {unread > 0 ? <span className="rounded-pill bg-info/20 px-1.5 text-[11px] text-info">{unread}</span> : null}
    </span>
  );
}

function Messages({ projectId, chat }: { projectId: string; chat: ProjectChat | undefined }): JSX.Element {
  const me = useAccountStore((s) => s.state?.user?.id ?? null);
  const load = useChatStore((s) => s.load);
  const loadOlder = useChatStore((s) => s.loadOlder);
  const markRead = useChatStore((s) => s.markRead);
  const retry = useChatStore((s) => s.retry);
  const discard = useChatStore((s) => s.discard);
  useTeammateHueVersion();

  const scroller = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const [showJump, setShowJump] = useState(false);
  const groups = useMemo(() => groupMessages(chat?.messages ?? [], me), [chat?.messages, me]);
  const count = (chat?.messages.length ?? 0) + (chat?.pending.length ?? 0);
  const firstId = chat?.messages[0]?.messageId;
  const heightBeforeOlder = useRef<number | null>(null);

  // New messages: stay at the bottom when already there; otherwise offer to jump.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    if (heightBeforeOlder.current !== null) {
      // Older messages were added above: keep what the person was reading in place.
      el.scrollTop += el.scrollHeight - heightBeforeOlder.current;
      heightBeforeOlder.current = null;
      return;
    }
    if (atBottom.current) {
      el.scrollTop = el.scrollHeight;
      markRead(projectId);
    } else if (count > 0) {
      setShowJump(true);
    }
  }, [count, firstId, projectId, markRead]);

  // Switching projects starts at the newest message.
  useLayoutEffect(() => {
    atBottom.current = true;
    setShowJump(false);
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [projectId]);

  const onScroll = (): void => {
    const el = scroller.current;
    if (!el) return;
    atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < STICK_PX;
    if (atBottom.current) {
      setShowJump(false);
      markRead(projectId);
    }
  };

  const jump = (): void => {
    const el = scroller.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  };

  const older = (): void => {
    heightBeforeOlder.current = scroller.current?.scrollHeight ?? null;
    void loadOlder(projectId);
  };

  if (!chat || (!chat.loaded && chat.loading) || (!chat.loaded && !chat.error)) {
    return (
      <div className="min-h-0 flex-1 px-4 py-3" aria-busy="true">
        <SkeletonLines lines={5} />
      </div>
    );
  }

  if (!chat.loaded && chat.error) {
    return (
      <div className="min-h-0 flex-1">
        <EmptyState
          tone="danger"
          title="Could not load the chat"
          description={chat.error}
          action={
            <Button size="sm" onClick={() => void load(projectId)}>
              <RotateCcw /> Try again
            </Button>
          }
        />
      </div>
    );
  }

  return (
    <div className="relative min-h-0 flex-1">
      <div
        ref={scroller}
        onScroll={onScroll}
        className="h-full overflow-y-auto px-3 py-2"
        role="log"
        aria-live="polite"
        aria-label="Team chat messages"
        data-testid="chat-messages"
        tabIndex={0}
      >
        {chat.hasMore ? (
          <div className="flex justify-center pb-2">
            <Button size="xs" variant="ghost" onClick={older} loading={chat.loadingOlder}>
              Load earlier messages
            </Button>
          </div>
        ) : null}
        {groups.length === 0 && chat.pending.length === 0 ? (
          <div className="px-1 py-6 text-[13px] text-fg-muted" data-testid="chat-empty">
            No messages yet. Say hi to your team: everyone in this project sees what you write here.
          </div>
        ) : null}
        {groups.map((g) => (
          <Group key={g.key} group={g} />
        ))}
        {chat.pending.map((p) => (
          <Pending key={p.localId} item={p} onRetry={() => void retry(projectId, p.localId)} onDiscard={() => discard(projectId, p.localId)} />
        ))}
        {chat.error && chat.loaded ? (
          <p className="py-1 text-[12px] text-danger" role="alert">
            {chat.error}
          </p>
        ) : null}
      </div>
      {showJump ? (
        <button
          type="button"
          onClick={jump}
          className="absolute bottom-2 left-1/2 flex -translate-x-1/2 items-center gap-1 rounded-pill border border-border bg-surface-raised px-3 py-1 text-[12px] text-fg shadow-md outline-none transition-ui hover:bg-surface-hover focus-visible:shadow-[var(--focus-ring)]"
          data-testid="chat-jump"
        >
          <ArrowDown className="size-3.5" /> New messages
        </button>
      ) : null}
    </div>
  );
}

function Group({ group: g }: { group: ChatGroup }): JSX.Element {
  const hue = teammateHue(g.authorId);
  return (
    <>
      {g.startsDay ? (
        <div className="my-2 flex items-center gap-2 text-[11px] text-fg-subtle" role="separator">
          <span className="h-px flex-1 bg-border-subtle" />
          {dayLabel(g.day)}
          <span className="h-px flex-1 bg-border-subtle" />
        </div>
      ) : null}
      <div className={cn("mt-2 flex gap-2", `remote-hue-${hue}`)} data-testid="chat-group">
        <span
          aria-hidden
          className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full text-[10px] font-semibold text-black"
          style={{ background: "var(--remote-color)" }}
        >
          {initials(g.authorName)}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline gap-2">
            <span className="truncate text-[13px] font-medium" style={{ color: "var(--remote-color)" }}>
              {g.authorName}
              {g.mine ? <span className="ml-1 font-normal text-fg-subtle">(you)</span> : null}
            </span>
            <time className="shrink-0 text-[11px] text-fg-subtle" dateTime={g.messages[0]!.createdAt}>
              {timeLabel(g.messages[0]!.createdAt)}
            </time>
          </div>
          {g.messages.map((m) => (
            <p key={m.messageId} className="whitespace-pre-wrap break-words text-[13px] leading-[1.45] text-fg" data-testid="chat-message">
              {m.body}
            </p>
          ))}
        </div>
      </div>
    </>
  );
}

function Pending({ item, onRetry, onDiscard }: { item: PendingChat; onRetry: () => void; onDiscard: () => void }): JSX.Element {
  return (
    <div className="ml-8 mt-1" data-testid="chat-pending">
      <p className={cn("whitespace-pre-wrap break-words text-[13px] leading-[1.45]", item.state === "sending" ? "text-fg-muted" : "text-fg")}>{item.text}</p>
      {item.state === "sending" ? (
        <p className="text-[11px] text-fg-subtle">Sending…</p>
      ) : (
        <div className="flex flex-wrap items-center gap-2 text-[11px] text-danger" role="alert">
          <span>Not sent{item.error ? `: ${item.error}` : ""}</span>
          <Button size="xs" variant="ghost" onClick={onRetry}>
            <RotateCcw /> Retry
          </Button>
          <Button size="xs" variant="ghost" onClick={onDiscard} aria-label="Discard this message">
            <Trash2 />
          </Button>
        </div>
      )}
    </div>
  );
}

function Composer({ projectId }: { projectId: string }): JSX.Element {
  const send = useChatStore((s) => s.send);
  const [text, setText] = useState("");
  const area = useRef<HTMLTextAreaElement>(null);
  const length = [...text].length;
  const tooLong = length > MAX_CHAT_MESSAGE;
  const empty = text.trim().length === 0;

  // Grow with the text, up to a few lines.
  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 140)}px`;
  }, [text]);

  const submit = (): void => {
    if (empty || tooLong) return;
    const body = text;
    setText("");
    void send(projectId, body);
    area.current?.focus();
  };

  return (
    <form
      className="border-t border-border-subtle p-2"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <div className="flex items-end gap-1.5 rounded-md border border-border bg-surface-sunken px-2 py-1.5 focus-within:border-border-focus">
        <textarea
          ref={area}
          value={text}
          rows={1}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              submit();
            }
          }}
          placeholder="Message your team"
          aria-label="Message your team"
          aria-describedby="chat-composer-hint"
          className="max-h-[140px] min-h-[20px] flex-1 resize-none bg-transparent text-[13px] leading-[1.45] text-fg outline-none placeholder:text-fg-subtle"
          data-testid="chat-input"
        />
        <Tooltip content="Send (Enter)">
          <Button type="submit" variant="primary" size="icon-sm" aria-label="Send" disabled={empty || tooLong} data-testid="chat-send">
            <SendHorizontal />
          </Button>
        </Tooltip>
      </div>
      <p id="chat-composer-hint" className={cn("mt-1 px-0.5 text-[11px]", tooLong ? "text-danger" : "text-fg-subtle")}>
        {tooLong ? `${length - MAX_CHAT_MESSAGE} characters over the limit.` : "Enter to send · Shift+Enter for a new line"}
      </p>
    </form>
  );
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  const letters = (parts[0]?.[0] ?? "?") + (parts.length > 1 ? (parts[parts.length - 1]![0] ?? "") : "");
  return letters.toUpperCase();
}

