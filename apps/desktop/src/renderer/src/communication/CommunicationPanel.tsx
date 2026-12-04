/**
 * Communication & Webhooks Panel (Section 54, TASK-COMMS-001..005).
 * Enables Slack, Microsoft Teams, and Webhook notification management.
 */

import React, { useEffect, useState } from "react";
import {
  Bomb,
  Check,
  CircleCheck,
  CircleX,
  FlaskConical,
  Globe,
  MessageSquare,
  PartyPopper,
  Plus,
  Radio,
  RefreshCw,
  Send,
  ShieldAlert,
  Trash2,
  TriangleAlert,
  Users,
  X,
  type LucideIcon,
} from "lucide-react";
import type {
  CommunicationChannelStatus,
  CommunicationEventType,
  CommunicationProviderType,
} from "@conflux/ipc";
import { cn } from "../lib/cn";
import { Button } from "../components/ui/button";
import { Badge, type BadgeProps } from "../components/ui/badge";
import { Input, Label } from "../components/ui/input";
import { EmptyState } from "../components/ui/empty-state";
import { SkeletonRows } from "../components/ui/skeleton";
import { PanelHeader } from "../components/ui/resizable";
import { Tabs, TabsList, TabsTrigger } from "../components/ui/tabs";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../components/ui/dialog";
import { useCommunicationStore } from "./communicationStore";

interface CommunicationPanelProps {
  workspaceId: string;
}

type Tone = NonNullable<BadgeProps["tone"]>;

const PROVIDER_THEMES: Record<CommunicationProviderType, { name: string; tone: Tone; icon: LucideIcon }> = {
  slack: { name: "Slack", tone: "agent", icon: MessageSquare },
  teams: { name: "Microsoft Teams", tone: "info", icon: Users },
  webhook: { name: "Generic Webhook", tone: "live", icon: Globe },
};

const CHANNEL_STATUS_TONE: Record<CommunicationChannelStatus, Tone> = {
  active: "success",
  failing: "danger",
  disabled: "neutral",
};

/** Explicit class map (Tailwind scans source for complete class names). */
const TONE_TEXT_CLASS: Record<Tone, string> = {
  neutral: "text-neutral",
  live: "text-live",
  info: "text-info",
  agent: "text-agent",
  warn: "text-warn",
  danger: "text-danger",
  success: "text-success",
  outline: "text-fg-muted",
};

const ALL_EVENTS: Array<{ id: CommunicationEventType; label: string; desc: string; icon: LucideIcon; tone: string }> = [
  {
    id: "approval_required",
    label: "Approval Required",
    desc: "Agent needs human sign-off on high-risk tool execution",
    icon: ShieldAlert,
    tone: "text-warn",
  },
  {
    id: "verification_failed",
    label: "Verification Failed",
    desc: "Test break, build error, lint failure, or regression",
    icon: CircleX,
    tone: "text-danger",
  },
  {
    id: "verification_passed",
    label: "Verification Passed",
    desc: "All verification checks completed successfully",
    icon: CircleCheck,
    tone: "text-success",
  },
  {
    id: "agent_completed",
    label: "Agent Completed",
    desc: "Agent task run succeeded and verified",
    icon: PartyPopper,
    tone: "text-success",
  },
  {
    id: "agent_failed",
    label: "Agent Failed",
    desc: "Agent encountered a runtime error or stopped",
    icon: Bomb,
    tone: "text-danger",
  },
];

/** Native select styled like git/GitPanel.tsx branch select (kept native for E2E selectOption). */
const NATIVE_SELECT_CLASS =
  "h-8 w-full min-w-0 rounded-md border border-border bg-surface-sunken px-2 text-md text-fg transition-ui hover:border-border-strong focus:border-border-focus outline-none disabled:cursor-not-allowed disabled:opacity-50";

export const CommunicationPanel: React.FC<CommunicationPanelProps> = ({ workspaceId }) => {
  const {
    channels,
    dispatches,
    activeTab,
    isLoading,
    isAddModalOpen,
    error,
    successMessage,
    testResults,
    loadChannels,
    loadDispatches,
    createChannel,
    deleteChannel,
    testChannel,
    dispatchTestNotification,
    setActiveTab,
    setAddModalOpen,
    clearMessages,
  } = useCommunicationStore();

  // Add Channel Form State
  const [newProvider, setNewProvider] = useState<CommunicationProviderType>("slack");
  const [newName, setNewName] = useState("Slack #dev-alerts");
  const [newUrl, setNewUrl] = useState("");
  const [selectedEvents, setSelectedEvents] = useState<CommunicationEventType[]>([
    "approval_required",
    "verification_failed",
    "agent_completed",
  ]);

  useEffect(() => {
    if (workspaceId) {
      void loadChannels(workspaceId);
      void loadDispatches(workspaceId);
    }
  }, [workspaceId, loadChannels, loadDispatches]);

  const handleCreateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim() || !newUrl.trim() || selectedEvents.length === 0) return;

    await createChannel(workspaceId, {
      provider: newProvider,
      name: newName.trim(),
      destinationUrl: newUrl.trim(),
      enabledEvents: selectedEvents,
    });
  };

  const toggleEvent = (event: CommunicationEventType) => {
    setSelectedEvents((prev) =>
      prev.includes(event) ? prev.filter((e) => e !== event) : [...prev, event],
    );
  };

  return (
    <div data-testid="communication-panel" className="flex h-full min-h-0 flex-col overflow-hidden bg-surface-raised text-fg">
      {/* Top Header */}
      <PanelHeader
        title="Communications & Webhooks"
        actions={
          <>
            <Button
              variant="ghost"
              size="sm"
              data-testid="btn-refresh-comms"
              disabled={isLoading}
              loading={isLoading}
              onClick={() => {
                void loadChannels(workspaceId);
                void loadDispatches(workspaceId);
              }}
            >
              {isLoading ? null : <RefreshCw />} Refresh
            </Button>

            <Button
              variant="primary"
              size="sm"
              data-testid="btn-open-add-channel"
              onClick={() => {
                clearMessages();
                setAddModalOpen(true);
              }}
            >
              <Plus /> Add Channel
            </Button>
          </>
        }
      />
      <p className="shrink-0 border-b border-border-subtle px-3 py-1.5 text-xs text-fg-subtle">
        Real-time outbound notifications to Slack, Microsoft Teams, and Webhooks.
      </p>

      {/* Alerts / Banners */}
      {error && (
        <div
          data-testid="comms-error-banner"
          role="alert"
          className="flex items-center gap-2 border-b border-danger/30 bg-danger-bg px-3 py-1.5 text-xs text-danger animate-slide-down"
        >
          <TriangleAlert className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">{error}</span>
          <Button variant="ghost" size="icon-sm" className="text-danger hover:text-danger" onClick={clearMessages} aria-label="Dismiss error">
            <X />
          </Button>
        </div>
      )}

      {successMessage && (
        <div
          data-testid="comms-success-banner"
          role="status"
          className="flex items-center gap-2 border-b border-success/30 bg-success-bg px-3 py-1.5 text-xs text-success animate-slide-down"
        >
          <Check className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">{successMessage}</span>
          <Button variant="ghost" size="icon-sm" className="text-success hover:text-success" onClick={clearMessages} aria-label="Dismiss message">
            <X />
          </Button>
        </div>
      )}

      {/* Subtabs Bar */}
      <Tabs value={activeTab} onValueChange={(v) => setActiveTab(v as "channels" | "dispatches")} className="shrink-0">
        <TabsList appearance="line" className="w-full border-b border-border-subtle px-1" aria-label="Communication sections">
          <TabsTrigger value="channels" data-testid="comms-tab-channels">
            <Radio aria-hidden="true" className="size-3.5" />
            <span>Webhooks & Channels</span>
            <span className="rounded-pill bg-surface-sunken px-1.5 text-2xs tabular-nums text-fg-subtle group-data-[state=active]/tab:bg-surface-selected">
              {channels.length}
            </span>
          </TabsTrigger>

          <TabsTrigger value="dispatches" data-testid="comms-tab-dispatches">
            <Send aria-hidden="true" className="size-3.5" />
            <span>Dispatch History</span>
            <span className="rounded-pill bg-surface-sunken px-1.5 text-2xs tabular-nums text-fg-subtle group-data-[state=active]/tab:bg-surface-selected">
              {dispatches.length}
            </span>
          </TabsTrigger>
        </TabsList>
      </Tabs>

      {/* Main Content Area */}
      <div className="min-h-0 flex-1 overflow-auto">
        {activeTab === "channels" && (
          <div className="flex flex-col">
            {/* Quick Dispatch Simulation Row */}
            <section className="flex flex-col gap-1.5 border-b border-border-subtle px-3 py-2" aria-label="Quick event simulation">
              <div className="flex items-center gap-1.5">
                <FlaskConical className="size-3.5 text-agent" aria-hidden="true" />
                <span className="text-label">Quick Event Simulation</span>
              </div>
              <p className="text-xs text-fg-subtle">Trigger a live webhook notification to test your configured channels</p>
              <div className="flex flex-wrap gap-1.5">
                <Button
                  variant="outline"
                  size="xs"
                  className="text-warn hover:text-warn"
                  data-testid="btn-manual-test-approval"
                  disabled={isLoading}
                  onClick={() => void dispatchTestNotification(workspaceId, "approval_required")}
                >
                  <ShieldAlert /> Test Approval
                </Button>
                <Button
                  variant="outline"
                  size="xs"
                  className="text-danger hover:text-danger"
                  data-testid="btn-manual-test-verification"
                  disabled={isLoading}
                  onClick={() => void dispatchTestNotification(workspaceId, "verification_failed")}
                >
                  <CircleX /> Test Fail
                </Button>
                <Button
                  variant="outline"
                  size="xs"
                  className="text-success hover:text-success"
                  data-testid="btn-manual-test-agent"
                  disabled={isLoading}
                  onClick={() => void dispatchTestNotification(workspaceId, "agent_completed")}
                >
                  <PartyPopper /> Test Complete
                </Button>
              </div>
            </section>

            {/* Channels List */}
            {isLoading && channels.length === 0 && <SkeletonRows rows={4} />}

            {!isLoading && channels.length === 0 && (
              <EmptyState
                compact
                icon={<MessageSquare />}
                title="No communication channels configured"
                description="Connect a Slack or Microsoft Teams incoming webhook to receive real-time notifications."
                action={
                  <Button variant="primary" size="sm" onClick={() => setAddModalOpen(true)}>
                    <Plus /> Add First Channel
                  </Button>
                }
              />
            )}

            {channels.length > 0 && (
              <ul aria-label="Communication channels" aria-busy={isLoading || undefined}>
                {channels.map((ch) => {
                  const theme = PROVIDER_THEMES[ch.provider] || PROVIDER_THEMES.webhook;
                  const ProviderIcon = theme.icon;
                  const testResult = testResults[ch.channelId];
                  const isFailing = ch.status === "failing";

                  return (
                    <li
                      key={ch.channelId}
                      data-testid={`comm-channel-${ch.channelId}`}
                      className={cn(
                        "flex flex-col gap-2 border-b border-border-subtle px-3 py-2 transition-ui hover:bg-surface-hover",
                        isFailing && "border-l-2 border-l-danger",
                      )}
                    >
                      <div className="flex items-start gap-2">
                        <span
                          className={cn(
                            "mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-md border border-border bg-surface-sunken [&_svg]:size-3.5",
                            TONE_TEXT_CLASS[theme.tone],
                          )}
                          aria-hidden="true"
                        >
                          <ProviderIcon />
                        </span>
                        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="truncate text-md font-medium text-fg">{ch.name}</span>
                            <Badge tone={theme.tone}>{ch.provider}</Badge>
                            <Badge tone={CHANNEL_STATUS_TONE[ch.status] ?? "neutral"}>{ch.status}</Badge>
                          </div>
                          <p className="truncate font-mono text-2xs text-fg-subtle">
                            URL: <code className="text-fg-muted">{ch.destinationUrl}</code>
                          </p>
                        </div>

                        <div className="flex shrink-0 items-center gap-1.5">
                          <Button
                            variant="secondary"
                            size="xs"
                            data-testid={`btn-test-channel-${ch.channelId}`}
                            disabled={isLoading}
                            onClick={() => void testChannel(workspaceId, ch.channelId)}
                          >
                            <Send /> Ping Test
                          </Button>
                          <Button
                            variant="danger"
                            size="xs"
                            className="ml-auto"
                            data-testid={`btn-delete-channel-${ch.channelId}`}
                            disabled={isLoading}
                            onClick={() => void deleteChannel(workspaceId, ch.channelId)}
                          >
                            <Trash2 /> Delete
                          </Button>
                        </div>
                      </div>

                      {/* Test result display */}
                      {testResult && (
                        <div
                          role="status"
                          className={cn(
                            "flex items-center gap-1.5 rounded-sm border px-2 py-1 text-xs animate-fade-in",
                            testResult.ok ? "border-success/30 bg-success-bg text-success" : "border-danger/30 bg-danger-bg text-danger",
                          )}
                        >
                          {testResult.ok ? <Check className="size-3.5 shrink-0" aria-hidden="true" /> : <X className="size-3.5 shrink-0" aria-hidden="true" />}
                          <span className="min-w-0 truncate">{testResult.message || (testResult.ok ? "Test succeeded" : "Test failed")}</span>
                        </div>
                      )}

                      {/* Enabled Events */}
                      <div className="flex flex-wrap items-center gap-1">
                        <span className="text-2xs text-fg-subtle">Events:</span>
                        {ch.enabledEvents.map((ev) => {
                          const eventDef = ALL_EVENTS.find((e) => e.id === ev);
                          const EventIcon = eventDef?.icon;
                          return (
                            <Badge key={ev} tone="outline" className="normal-case tracking-normal font-medium">
                              {EventIcon ? <EventIcon className={eventDef?.tone} aria-hidden="true" /> : null}
                              {eventDef?.label || ev}
                            </Badge>
                          );
                        })}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}

        {/* Subtab 2: Dispatches */}
        {activeTab === "dispatches" && (
          <div className="flex flex-col">
            {isLoading && dispatches.length === 0 && <SkeletonRows rows={4} />}

            {!isLoading && dispatches.length === 0 && (
              <EmptyState
                compact
                icon={<Send />}
                title="No dispatches"
                description="No notifications have been dispatched yet."
              />
            )}

            {dispatches.length > 0 && (
              <ul aria-label="Dispatch history">
                {dispatches.map((disp) => {
                  const isDelivered = disp.status === "delivered";
                  return (
                    <li
                      key={disp.dispatchId}
                      data-testid={`comm-dispatch-${disp.dispatchId}`}
                      className={cn(
                        "flex flex-col gap-1 border-b border-border-subtle px-3 py-1.5 transition-ui hover:bg-surface-hover",
                        !isDelivered && "border-l-2 border-l-danger",
                      )}
                    >
                      <div className="flex items-center gap-2">
                        <Badge tone={isDelivered ? "success" : "danger"}>
                          {isDelivered ? <Check aria-hidden="true" /> : <CircleX aria-hidden="true" />}
                          {disp.status}
                        </Badge>
                        <code className="rounded-sm bg-surface-sunken px-1 font-mono text-2xs text-fg-muted">{disp.eventType}</code>
                        <span className="min-w-0 flex-1 truncate text-sm font-medium text-fg">{disp.title}</span>
                        <span className="shrink-0 font-mono text-2xs tabular-nums text-fg-subtle">
                          {new Date(disp.dispatchedAt).toLocaleTimeString()}
                        </span>
                      </div>

                      {disp.error && (
                        <div className="flex items-start gap-1.5 rounded-sm border border-danger/30 bg-danger-bg px-2 py-1 text-xs text-danger">
                          <TriangleAlert className="mt-px size-3 shrink-0" aria-hidden="true" />
                          <span className="min-w-0 break-words">Error: {disp.error}</span>
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}
      </div>

      {/* Add Channel Modal */}
      <Dialog open={isAddModalOpen} onOpenChange={setAddModalOpen}>
        <DialogContent size="md" hideClose data-testid="add-channel-modal" aria-describedby="add-channel-desc">
          <form onSubmit={handleCreateSubmit} className="flex min-h-0 flex-1 flex-col">
            <DialogHeader>
              <DialogTitle>Connect Webhook Channel</DialogTitle>
              <DialogDescription id="add-channel-desc">
                The webhook URL is stored securely in the OS keychain and never written to logs.
              </DialogDescription>
            </DialogHeader>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="absolute right-2 top-2"
              data-testid="btn-cancel-add-channel"
              aria-label="Close dialog"
              onClick={() => setAddModalOpen(false)}
            >
              <X />
            </Button>

            <DialogBody className="flex flex-col gap-3">
              {/* Provider */}
              <div className="flex flex-col gap-1">
                <Label htmlFor="input-channel-provider">Provider</Label>
                <select
                  id="input-channel-provider"
                  data-testid="input-channel-provider"
                  value={newProvider}
                  disabled={isLoading}
                  onChange={(e) => {
                    const p = e.target.value as CommunicationProviderType;
                    setNewProvider(p);
                    if (p === "slack") setNewName("Slack #dev-alerts");
                    if (p === "teams") setNewName("Teams Dev Channel");
                    if (p === "webhook") setNewName("Internal Webhook Endpoint");
                  }}
                  className={NATIVE_SELECT_CLASS}
                >
                  <option value="slack">Slack (Incoming Webhook / Block Kit)</option>
                  <option value="teams">Microsoft Teams (Adaptive Cards)</option>
                  <option value="webhook">Generic Webhook (Custom JSON)</option>
                </select>
              </div>

              {/* Name */}
              <div className="flex flex-col gap-1">
                <Label htmlFor="input-channel-name">Channel Name</Label>
                <Input
                  id="input-channel-name"
                  type="text"
                  data-testid="input-channel-name"
                  value={newName}
                  disabled={isLoading}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder="e.g. #engineering-alerts"
                  required
                />
              </div>

              {/* Webhook URL */}
              <div className="flex flex-col gap-1">
                <Label htmlFor="input-channel-url">Webhook URL (stored securely)</Label>
                <Input
                  id="input-channel-url"
                  type="url"
                  data-testid="input-channel-url"
                  value={newUrl}
                  disabled={isLoading}
                  autoComplete="off"
                  onChange={(e) => setNewUrl(e.target.value)}
                  placeholder="https://hooks.slack.com/services/..."
                  required
                />
              </div>

              {/* Event Subscriptions */}
              <fieldset className="flex flex-col gap-1.5">
                <legend className="mb-1 text-xs font-medium text-fg-muted">Subscribe to Events</legend>
                <div className="flex flex-col overflow-hidden rounded-md border border-border-subtle">
                  {ALL_EVENTS.map((ev) => {
                    const isChecked = selectedEvents.includes(ev.id);
                    const EventIcon = ev.icon;
                    return (
                      <label
                        key={ev.id}
                        className={cn(
                          "flex cursor-pointer items-start gap-2 border-b border-border-subtle px-2 py-1.5 text-xs transition-ui last:border-b-0 hover:bg-surface-hover",
                          isChecked ? "text-fg" : "text-fg-muted",
                          isLoading && "cursor-not-allowed opacity-50",
                        )}
                      >
                        <input
                          type="checkbox"
                          data-testid={`checkbox-event-${ev.id}`}
                          checked={isChecked}
                          disabled={isLoading}
                          onChange={() => toggleEvent(ev.id)}
                          className="mt-0.5 size-3.5 shrink-0 cursor-pointer accent-primary outline-none focus-visible:shadow-[var(--focus-ring)] disabled:cursor-not-allowed"
                        />
                        <EventIcon className={cn("mt-0.5 size-3.5 shrink-0", ev.tone)} aria-hidden="true" />
                        <span className="min-w-0">
                          <strong className="font-medium">{ev.label}</strong>
                          <span className="text-fg-subtle"> — {ev.desc}</span>
                        </span>
                      </label>
                    );
                  })}
                </div>
                {selectedEvents.length === 0 ? (
                  <p role="alert" className="text-xs text-danger">
                    Select at least one event to subscribe to.
                  </p>
                ) : null}
              </fieldset>
            </DialogBody>

            <DialogFooter>
              <Button type="button" variant="ghost" disabled={isLoading} onClick={() => setAddModalOpen(false)}>
                Cancel
              </Button>
              <Button
                type="submit"
                variant="primary"
                data-testid="btn-submit-add-channel"
                disabled={isLoading || selectedEvents.length === 0}
                loading={isLoading}
              >
                <Plus /> Connect Channel
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
};
