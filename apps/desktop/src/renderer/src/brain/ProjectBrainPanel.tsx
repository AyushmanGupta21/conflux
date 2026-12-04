import React, { useState } from "react";
import {
  Brain,
  Plus,
  Search,
  Gavel,
  Lock,
  BookOpen,
  TriangleAlert,
  Layers,
  Link2,
  History,
  FileCode2,
  CornerDownRight,
  User,
  Bot,
  ShieldCheck,
  Loader2,
  type LucideIcon,
} from "lucide-react";
import type { BrainMemory, KnowledgeType, MemoryStatus } from "@conflux/ipc";
import { useBrainStore } from "./brainStore";
import { useEditorStore } from "../editor/editorStore";
import { cn } from "../lib/cn";
import { Button } from "../components/ui/button";
import { Badge } from "../components/ui/badge";
import { Input, Textarea, Label, FieldError } from "../components/ui/input";
import { EmptyState } from "../components/ui/empty-state";
import { SkeletonRows } from "../components/ui/skeleton";
import { toast } from "../components/ui/toaster";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../components/ui/dialog";
import { sentenceCase } from "../lib/format";

type Tone = "agent" | "warn" | "info" | "danger" | "live" | "success" | "neutral";

const KNOWLEDGE_TYPES: { id: KnowledgeType; label: string; tone: Tone; icon: LucideIcon }[] = [
  { id: "decision", label: "Decisions", tone: "agent", icon: Gavel },
  { id: "constraint", label: "Constraints", tone: "warn", icon: Lock },
  { id: "convention", label: "Conventions", tone: "info", icon: BookOpen },
  { id: "risk", label: "Risks", tone: "danger", icon: TriangleAlert },
  { id: "architecture", label: "Architecture", tone: "live", icon: Layers },
  { id: "dependency", label: "Dependencies", tone: "warn", icon: Link2 },
  { id: "recent_change", label: "Recent Changes", tone: "success", icon: History },
];

function getTypeSpec(type: KnowledgeType): { tone: Tone; icon: LucideIcon } {
  const match = KNOWLEDGE_TYPES.find((k) => k.id === type);
  return match ? { tone: match.tone, icon: match.icon } : { tone: "neutral", icon: Brain };
}

function getSourceBadge(source: string): { label: string; tone: Tone; icon: LucideIcon | null } {
  switch (source) {
    case "human":
      return { label: "Human", tone: "info", icon: User };
    case "verified":
      return { label: "Verified", tone: "success", icon: ShieldCheck };
    case "agent":
      return { label: "Agent", tone: "agent", icon: Bot };
    default:
      return { label: source, tone: "neutral", icon: null };
  }
}

const SELECT_CLASS =
  "h-8 w-full min-w-0 rounded-md border border-border bg-surface-sunken px-2 text-md text-fg transition-ui hover:border-border-strong focus:border-border-focus disabled:cursor-not-allowed disabled:opacity-50";

/**
 * Project Brain (Section 46, TASK-BRAIN-001..008): cross-session persistent
 * architectural memory, decisions, and constraints. The side bar renders the
 * "Project Brain" PanelHeader above this component.
 */
export function ProjectBrainPanel(): JSX.Element {
  const memories = useBrainStore((state) => state.memories);
  const contradictions = useBrainStore((state) => state.contradictions);
  const activeFilter = useBrainStore((state) => state.activeFilter);
  const statusFilter = useBrainStore((state) => state.statusFilter);
  const searchQuery = useBrainStore((state) => state.searchQuery);
  const isLoading = useBrainStore((state) => state.isLoading);
  const error = useBrainStore((state) => state.error);
  const isAddModalOpen = useBrainStore((state) => state.isAddModalOpen);
  const isSupersedeModalOpen = useBrainStore((state) => state.isSupersedeModalOpen);
  const targetForSupersede = useBrainStore((state) => state.targetForSupersede);

  const setActiveFilter = useBrainStore((state) => state.setActiveFilter);
  const setStatusFilter = useBrainStore((state) => state.setStatusFilter);
  const setSearchQuery = useBrainStore((state) => state.setSearchQuery);
  const openAddModal = useBrainStore((state) => state.openAddModal);
  const closeAddModal = useBrainStore((state) => state.closeAddModal);
  const openSupersedeModal = useBrainStore((state) => state.openSupersedeModal);
  const closeSupersedeModal = useBrainStore((state) => state.closeSupersedeModal);
  const createMemory = useBrainStore((state) => state.createMemory);
  const supersedeMemory = useBrainStore((state) => state.supersedeMemory);
  const deprecateMemory = useBrainStore((state) => state.deprecateMemory);

  const openFile = useEditorStore((state) => state.openFile);

  // Form states
  const [formType, setFormType] = useState<KnowledgeType>("decision");
  const [formTitle, setFormTitle] = useState("");
  const [formContent, setFormContent] = useState("");
  const [formReason, setFormReason] = useState("");
  const [formFiles, setFormFiles] = useState("");
  const [formTags, setFormTags] = useState("");

  // Supersede form states
  const [supersedeTitle, setSupersedeTitle] = useState("");
  const [supersedeContent, setSupersedeContent] = useState("");
  const [supersedeReason, setSupersedeReason] = useState("");

  const handleCreateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!formTitle.trim() || !formContent.trim()) return;

    await createMemory({
      knowledgeType: formType,
      title: formTitle.trim(),
      content: formContent.trim(),
      ...(formReason.trim() ? { reason: formReason.trim() } : {}),
      relatedFiles: formFiles ? formFiles.split(",").map((s) => s.trim()).filter(Boolean) : [],
      tags: formTags ? formTags.split(",").map((s) => s.trim()).filter(Boolean) : [],
    });

    if (!useBrainStore.getState().error) toast.success("Memory saved to Project Brain");

    setFormTitle("");
    setFormContent("");
    setFormReason("");
    setFormFiles("");
    setFormTags("");
  };

  const handleStartSupersede = (memory: BrainMemory) => {
    setSupersedeTitle(`Revised: ${memory.title}`);
    setSupersedeContent(memory.content);
    setSupersedeReason("");
    openSupersedeModal(memory);
  };

  const handleSupersedeSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!targetForSupersede || !supersedeTitle.trim() || !supersedeContent.trim()) return;

    await supersedeMemory(targetForSupersede.memoryId, {
      title: supersedeTitle.trim(),
      content: supersedeContent.trim(),
      ...(supersedeReason.trim() ? { reason: supersedeReason.trim() } : {}),
    });

    if (!useBrainStore.getState().error) toast.success("Memory superseded");
  };

  const isFiltered = searchQuery.trim().length > 0 || activeFilter !== "all" || statusFilter !== "active";

  return (
    <div className="brain-panel flex h-full min-h-0 flex-col overflow-hidden bg-surface-raised text-fg">
      {/* Search + author */}
      <div className="flex items-center gap-1.5 border-b border-border-subtle px-3 py-2">
        <Input
          type="text"
          size="sm"
          leading={<Search />}
          placeholder="Search decisions, constraints, architecture, conventions..."
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          data-testid="brain-search-input"
          aria-label="Search project memories"
        />
        <Button variant="primary" size="sm" className="shrink-0" onClick={openAddModal} data-testid="brain-add-memory-button">
          <Plus /> Add Memory
        </Button>
      </div>

      {/* Facets */}
      <div className="flex flex-col gap-1 border-b border-border-subtle px-2 py-1.5">
        <div className="flex flex-wrap items-center gap-0.5" role="group" aria-label="Filter by knowledge type">
          <FilterPill active={activeFilter === "all"} onClick={() => setActiveFilter("all")}>
            All Types
          </FilterPill>
          {KNOWLEDGE_TYPES.map((type) => {
            const Icon = type.icon;
            return (
              <FilterPill key={type.id} active={activeFilter === type.id} onClick={() => setActiveFilter(type.id)}>
                <Icon className={cn("mr-1 size-3", TONE_TEXT[type.tone])} aria-hidden="true" />
                {type.label}
              </FilterPill>
            );
          })}
        </div>
        <div className="flex flex-wrap items-center gap-0.5 px-1 text-xs" role="group" aria-label="Filter by status">
          <span className="mr-1 text-fg-subtle">Status:</span>
          {(["active", "all", "superseded", "deprecated"] as (MemoryStatus | "all")[]).map((st) => (
            <button
              key={st}
              type="button"
              aria-pressed={statusFilter === st}
              onClick={() => setStatusFilter(st)}
              className={cn(
                "h-5 rounded-sm px-1.5 capitalize transition-ui outline-none focus-visible:shadow-[var(--focus-ring)]",
                statusFilter === st ? "bg-surface-selected text-fg" : "text-fg-muted hover:bg-surface-hover hover:text-fg",
              )}
            >
              {st}
            </button>
          ))}
        </div>
      </div>

      {/* Contradiction Warning Banner (TASK-BRAIN-006) — calm amber, never a wall of red */}
      {contradictions.length > 0 && (
        <div
          data-testid="brain-contradiction-banner"
          role="alert"
          className="mx-2 mt-2 animate-fade-in rounded-md border border-warn/40 bg-warn-bg px-2.5 py-2 text-xs"
        >
          <div className="flex items-center gap-1.5 font-semibold text-warn">
            <TriangleAlert className="size-3.5 shrink-0" aria-hidden="true" />
            Active Contradictions Detected ({contradictions.length})
          </div>
          <ul className="mt-1.5 flex flex-col gap-1">
            {contradictions.map((contra) => (
              <li key={contra.contradictionId} className="rounded-sm border border-border-subtle bg-surface-sunken px-2 py-1 text-fg-muted">
                <strong className="font-medium text-fg">"{contra.titleA}"</strong> conflicts with{" "}
                <strong className="font-medium text-fg">"{contra.titleB}"</strong>: {contra.conflictReason}
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Error Message (shown outside the dialogs; dialogs repeat it inline) */}
      {error && !isAddModalOpen && !isSupersedeModalOpen && (
        <p role="alert" className="mx-2 mt-2 flex items-start gap-1.5 rounded-md border border-danger/40 bg-danger-bg px-2 py-1.5 text-xs text-danger">
          <TriangleAlert className="mt-px size-3 shrink-0" aria-hidden="true" />
          <span>{error}</span>
        </p>
      )}

      {/* Memory List */}
      <div className="min-h-0 flex-1 overflow-auto py-1">
        {isLoading && memories.length === 0 && (
          <div className="px-1">
            <SkeletonRows rows={5} />
            <p className="sr-only-a11y">Loading Project Brain memories...</p>
          </div>
        )}
        {isLoading && memories.length > 0 && (
          <p className="flex items-center gap-1.5 px-3 py-1 text-2xs text-fg-subtle" role="status">
            <Loader2 className="size-3 animate-spin-slow" aria-hidden="true" /> Refreshing…
          </p>
        )}

        {!isLoading && memories.length === 0 && (
          <EmptyState
            compact
            icon={<Brain />}
            title="No project memories found"
            description={
              isFiltered
                ? "No memories match the current search or filters."
                : "Record your architecture decisions, rules, and constraints to prevent rediscovering knowledge."
            }
            action={
              <Button variant="secondary" size="sm" onClick={openAddModal}>
                <Plus /> Author first memory
              </Button>
            }
          />
        )}

        {memories.length > 0 && (
          <ul className="flex flex-col gap-1.5 px-2" aria-label="Project memories">
            {memories.map((mem) => {
              const typeSpec = getTypeSpec(mem.knowledgeType);
              const TypeIcon = typeSpec.icon;
              const sourceBadge = getSourceBadge(mem.sourceType);
              const SourceIcon = sourceBadge.icon;
              const isSuperseded = mem.status === "superseded";
              const isActive = mem.status === "active";

              return (
                <li
                  key={mem.memoryId}
                  data-testid={`brain-card-${mem.memoryId}`}
                  className={cn(
                    "flex flex-col gap-1.5 rounded-md border border-border-subtle bg-surface-base/40 px-2.5 py-2 text-sm transition-ui hover:border-border",
                    (isSuperseded || !isActive) && "opacity-70",
                  )}
                >
                  {/* Card Header */}
                  <div className="flex items-center gap-1">
                    <Badge tone={typeSpec.tone}>
                      <TypeIcon aria-hidden="true" />
                      {sentenceCase(mem.knowledgeType)}
                    </Badge>
                    <Badge tone={sourceBadge.tone} className="normal-case tracking-normal">
                      {SourceIcon ? <SourceIcon aria-hidden="true" /> : null}
                      {sourceBadge.label}
                    </Badge>
                    {mem.status !== "active" && (
                      <Badge tone="outline" className="capitalize tracking-normal">
                        {mem.status}
                      </Badge>
                    )}
                    {isActive && (
                      <div className="ml-auto flex shrink-0 items-center gap-0.5">
                        <Button variant="ghost" size="xs" onClick={() => handleStartSupersede(mem)} data-testid={`brain-supersede-btn-${mem.memoryId}`}>
                          Supersede
                        </Button>
                        <Button
                          variant="ghost"
                          size="xs"
                          className="text-danger hover:text-danger"
                          onClick={() => void deprecateMemory(mem.memoryId, "Deprecated via Project Brain UI")}
                          data-testid={`brain-deprecate-btn-${mem.memoryId}`}
                        >
                          Deprecate
                        </Button>
                      </div>
                    )}
                  </div>

                  {/* Title & Content */}
                  <div className="text-sm font-semibold text-fg">{mem.title}</div>
                  <div className="whitespace-pre-wrap text-sm leading-relaxed text-fg-muted">{mem.content}</div>

                  {/* Reason */}
                  {mem.reason && (
                    <div className="rounded-sm border border-border-subtle bg-surface-sunken px-2 py-1 text-xs text-fg-muted">
                      <strong className="font-medium text-fg">Reason:</strong> {mem.reason}
                    </div>
                  )}

                  {/* Related Files */}
                  {mem.relatedFiles.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1 text-2xs">
                      <span className="text-fg-subtle">Files:</span>
                      {mem.relatedFiles.map((f) => (
                        <button
                          key={f}
                          type="button"
                          onClick={() => void openFile(f)}
                          title="Click to open in editor"
                          className="inline-flex h-5 max-w-full items-center gap-1 rounded-sm bg-surface-sunken px-1.5 font-mono text-fg-link transition-ui hover:bg-surface-hover hover:underline outline-none focus-visible:shadow-[var(--focus-ring)]"
                        >
                          <FileCode2 className="size-3 shrink-0" aria-hidden="true" />
                          <span className="truncate">{f}</span>
                        </button>
                      ))}
                    </div>
                  )}

                  {/* Superseded lineage */}
                  {mem.supersededBy && (
                    <div className="flex items-center gap-1 text-2xs text-warn">
                      <CornerDownRight className="size-3 shrink-0" aria-hidden="true" />
                      Superseded by: <code className="font-mono text-fg-muted">{mem.supersededBy}</code>
                    </div>
                  )}
                  {Boolean(mem.metadata["supersedes"]) && (
                    <div className="flex items-center gap-1 text-2xs text-success">
                      <CornerDownRight className="size-3 shrink-0" aria-hidden="true" />
                      Successor of: <code className="font-mono text-fg-muted">{String(mem.metadata["supersedes"])}</code>
                    </div>
                  )}

                  {/* Tags & Date */}
                  <div className="flex items-center justify-between gap-2 text-2xs text-fg-subtle">
                    <div className="flex flex-wrap gap-1">
                      {mem.tags.map((t) => (
                        <Badge key={t} tone="outline" size="sm" className="normal-case tracking-normal">
                          #{t}
                        </Badge>
                      ))}
                    </div>
                    <span className="shrink-0 font-mono tabular-nums">{new Date(mem.createdAt).toLocaleDateString()}</span>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {/* Add Memory Modal Dialog */}
      <Dialog
        open={isAddModalOpen}
        onOpenChange={(open) => {
          if (!open) closeAddModal();
        }}
      >
        <DialogContent size="md" data-testid="brain-add-modal" aria-describedby="brain-add-desc">
          <form onSubmit={handleCreateSubmit} className="flex min-h-0 flex-1 flex-col">
            <DialogHeader>
              <DialogTitle>Author Project Memory</DialogTitle>
              <DialogDescription id="brain-add-desc">
                Capture a decision, constraint, or convention so humans and agents stop rediscovering it.
              </DialogDescription>
            </DialogHeader>
            <DialogBody className="flex flex-col gap-3">
              <div className="flex flex-col gap-1">
                <Label htmlFor="brain-form-type">Knowledge Type</Label>
                <select
                  id="brain-form-type"
                  value={formType}
                  onChange={(e) => setFormType(e.target.value as KnowledgeType)}
                  data-testid="brain-form-type"
                  disabled={isLoading}
                  className={SELECT_CLASS}
                >
                  {KNOWLEDGE_TYPES.map((k) => (
                    <option key={k.id} value={k.id}>
                      {k.label}
                    </option>
                  ))}
                </select>
              </div>

              <div className="flex flex-col gap-1">
                <Label htmlFor="brain-form-title">Title</Label>
                <Input
                  id="brain-form-title"
                  type="text"
                  placeholder="e.g. Orders API Status Enum"
                  value={formTitle}
                  onChange={(e) => setFormTitle(e.target.value)}
                  data-testid="brain-form-title"
                  required
                  disabled={isLoading}
                />
              </div>

              <div className="flex flex-col gap-1">
                <Label htmlFor="brain-form-content">Content / Rule / Decision</Label>
                <Textarea
                  id="brain-form-content"
                  placeholder="Describe the decision or constraint clearly..."
                  value={formContent}
                  onChange={(e) => setFormContent(e.target.value)}
                  data-testid="brain-form-content"
                  required
                  rows={4}
                  disabled={isLoading}
                />
              </div>

              <div className="flex flex-col gap-1">
                <Label htmlFor="brain-form-reason">Reason / Rationale (Optional)</Label>
                <Input
                  id="brain-form-reason"
                  type="text"
                  placeholder="Why was this decided?"
                  value={formReason}
                  onChange={(e) => setFormReason(e.target.value)}
                  disabled={isLoading}
                />
              </div>

              <div className="flex flex-col gap-1">
                <Label htmlFor="brain-form-files">Related Files (Comma-separated)</Label>
                <Input
                  id="brain-form-files"
                  type="text"
                  placeholder="e.g. src/orders/orders.ts, src/checkout/Checkout.tsx"
                  value={formFiles}
                  onChange={(e) => setFormFiles(e.target.value)}
                  disabled={isLoading}
                  className="font-mono text-sm"
                />
              </div>

              <div className="flex flex-col gap-1">
                <Label htmlFor="brain-form-tags">Tags (Comma-separated)</Label>
                <Input
                  id="brain-form-tags"
                  type="text"
                  placeholder="e.g. api, billing, architecture"
                  value={formTags}
                  onChange={(e) => setFormTags(e.target.value)}
                  disabled={isLoading}
                />
              </div>

              {error ? <FieldError>{error}</FieldError> : null}
            </DialogBody>
            <DialogFooter>
              <Button variant="ghost" type="button" onClick={closeAddModal} disabled={isLoading}>
                Cancel
              </Button>
              <Button
                variant="primary"
                type="submit"
                data-testid="brain-form-submit"
                disabled={!formTitle.trim() || !formContent.trim() || isLoading}
                loading={isLoading}
              >
                Save to Project Brain
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Supersede Modal Dialog */}
      <Dialog
        open={isSupersedeModalOpen && !!targetForSupersede}
        onOpenChange={(open) => {
          if (!open) closeSupersedeModal();
        }}
      >
        <DialogContent size="md" data-testid="brain-supersede-modal" aria-describedby="brain-supersede-desc">
          <form onSubmit={handleSupersedeSubmit} className="flex min-h-0 flex-1 flex-col">
            <DialogHeader>
              <DialogTitle>Supersede Memory</DialogTitle>
              <DialogDescription id="brain-supersede-desc">
                The existing memory <strong className="font-medium text-fg">"{targetForSupersede?.title}"</strong> will be marked as
                superseded and linked to this revised memory.
              </DialogDescription>
            </DialogHeader>
            <DialogBody className="flex flex-col gap-3">
              <div className="flex flex-col gap-1">
                <Label htmlFor="brain-supersede-title">New Title</Label>
                <Input
                  id="brain-supersede-title"
                  type="text"
                  value={supersedeTitle}
                  onChange={(e) => setSupersedeTitle(e.target.value)}
                  data-testid="brain-supersede-title"
                  required
                  disabled={isLoading}
                />
              </div>

              <div className="flex flex-col gap-1">
                <Label htmlFor="brain-supersede-content">New Content / Decision</Label>
                <Textarea
                  id="brain-supersede-content"
                  value={supersedeContent}
                  onChange={(e) => setSupersedeContent(e.target.value)}
                  data-testid="brain-supersede-content"
                  required
                  rows={4}
                  disabled={isLoading}
                />
              </div>

              <div className="flex flex-col gap-1">
                <Label htmlFor="brain-supersede-reason">Reason for Superseding</Label>
                <Input
                  id="brain-supersede-reason"
                  type="text"
                  placeholder="Why is this replacing the previous decision?"
                  value={supersedeReason}
                  onChange={(e) => setSupersedeReason(e.target.value)}
                  disabled={isLoading}
                />
              </div>

              {error ? <FieldError>{error}</FieldError> : null}
            </DialogBody>
            <DialogFooter>
              <Button variant="ghost" type="button" onClick={closeSupersedeModal} disabled={isLoading}>
                Cancel
              </Button>
              <Button
                variant="primary"
                type="submit"
                data-testid="brain-supersede-submit"
                disabled={!supersedeTitle.trim() || !supersedeContent.trim() || isLoading}
                loading={isLoading}
              >
                Confirm Supersession
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}

const TONE_TEXT: Record<Tone, string> = {
  agent: "text-agent",
  warn: "text-warn",
  info: "text-info",
  danger: "text-danger",
  live: "text-live",
  success: "text-success",
  neutral: "text-neutral",
};

/** Pill-style filter toggle for the knowledge-type facet. */
function FilterPill({
  active,
  onClick,
  children,
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { active: boolean }): JSX.Element {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        "inline-flex h-6 shrink-0 items-center rounded-pill border px-2 text-xs transition-ui outline-none focus-visible:shadow-[var(--focus-ring)]",
        active ? "border-border-strong bg-surface-selected text-fg" : "border-transparent text-fg-muted hover:bg-surface-hover hover:text-fg",
      )}
      {...props}
    >
      {children}
    </button>
  );
}
