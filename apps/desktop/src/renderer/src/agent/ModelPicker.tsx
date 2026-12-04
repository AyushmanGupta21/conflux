import { useEffect, useId, useState } from "react";
import { AlertTriangle, ChevronDown, Cpu, Loader2, Sparkles } from "lucide-react";
import { cn } from "../lib/cn";
import { Button } from "../components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../components/ui/dropdown-menu";
import { Tooltip } from "../components/ui/tooltip";
import { toast } from "../components/ui/toaster";
import { useModelStore } from "./modelStore";
import { AUTO_CHOICE, AUTO_DESCRIPTION, AUTO_LABEL, DEFAULT_CHOICE, choiceGroups, decodeChoice, describeChoice, encodeChoice, pickerView } from "./agentModelChoice";

export interface ModelPickerProps {
  /** The agent whose model this picker shows and sets (`model:setAgentModel`). */
  agentId: string;
  /** For example while the agent runs: the choice applies to its next run. */
  disabled?: boolean;
  className?: string;
}

const TWO_LINE_ITEM = "h-auto min-h-6 py-1";

/**
 * The agent panel composer's model picker (like VS Code's chat model picker): a compact button
 * with the agent's model, and a menu with Auto first ("Picks a model for each task"), the
 * global default, then every model grouped by provider, with a "needs a key" hint on providers
 * without one, and "Manage models…" (the Model dialog). The choice is saved for the agent and
 * used by its next run; keys never pass through here.
 */
export function ModelPicker({ agentId, disabled = false, className }: ModelPickerProps): JSX.Element {
  const settings = useModelStore((s) => s.settings);
  const catalog = useModelStore((s) => s.catalog);
  const providers = useModelStore((s) => s.providers);
  const choice = useModelStore((s) => s.agentModels[agentId] ?? null);
  const saving = useModelStore((s) => s.savingAgent === agentId);
  const isLoading = useModelStore((s) => s.isLoading);
  const error = useModelStore((s) => s.error);
  const load = useModelStore((s) => s.load);
  const setAgentModel = useModelStore((s) => s.setAgentModel);
  const setDialogOpen = useModelStore((s) => s.setDialogOpen);
  const hintId = useId();

  // Self-contained: load the settings when nothing else has yet.
  useEffect(() => {
    const s = useModelStore.getState();
    if (!s.settings && !s.isLoading) void load();
  }, [load]);

  const view = pickerView(choice, settings, catalog, providers, { isLoading, error });
  const value = encodeChoice(choice);
  const groups = settings ? choiceGroups(catalog, providers, choice) : [];
  const defaultLabel = describeChoice(null, settings, catalog, providers);
  const busy = saving || view.kind === "loading";
  const [menuOpen, setMenuOpen] = useState(false);

  const select = (next: string): void => {
    if (next === value) return;
    void setAgentModel(agentId, decodeChoice(next)).then((ok) => {
      if (!ok) toast.error("The model could not be changed", { description: useModelStore.getState().error ?? "Try again, or pick another model." });
    });
  };

  const Icon = busy ? Loader2 : view.kind === "auto" ? Sparkles : view.kind === "needs-key" || view.kind === "error" ? AlertTriangle : Cpu;

  return (
    <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
      <Tooltip content={view.hint} suppressed={menuOpen}>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="xs"
            disabled={disabled || busy}
            aria-label={`Model for this agent: ${view.label}`}
            aria-describedby={hintId}
            data-testid="model-picker"
            data-kind={view.kind}
            className={cn(
              "min-w-0 max-w-56 outline-none focus-visible:shadow-[var(--focus-ring)]",
              view.kind === "needs-key" && "text-warn",
              view.kind === "error" && "text-danger",
              className,
            )}
          >
            <Icon aria-hidden="true" className={cn(busy && "animate-spin motion-reduce:animate-none")} />
            <span className="truncate">{view.label}</span>
            <ChevronDown aria-hidden="true" className="opacity-70" />
          </Button>
        </DropdownMenuTrigger>
      </Tooltip>
      <span id={hintId} className="sr-only">
        {view.hint}
      </span>
      <DropdownMenuContent
        align="start"
        className="max-h-[min(28rem,var(--radix-dropdown-menu-content-available-height))] w-72 overflow-y-auto"
        data-testid="model-picker-menu"
      >
        {!settings ? (
          <>
            <p role="alert" className="px-2.5 py-1.5 text-xs text-danger">
              {view.hint}
            </p>
            <DropdownMenuItem onSelect={() => void load()} data-testid="model-picker-retry">
              Try again
            </DropdownMenuItem>
          </>
        ) : (
          <DropdownMenuRadioGroup value={value} onValueChange={select} aria-label="Model for this agent">
            <DropdownMenuRadioItem value={encodeChoice(AUTO_CHOICE)} className={TWO_LINE_ITEM} data-testid="model-picker-auto">
              <span className="flex min-w-0 flex-col">
                <span>{AUTO_LABEL}</span>
                <span className="text-[11px] opacity-75">{AUTO_DESCRIPTION}</span>
              </span>
            </DropdownMenuRadioItem>
            <DropdownMenuRadioItem value={DEFAULT_CHOICE} className={TWO_LINE_ITEM} data-testid="model-picker-default">
              <span className="flex min-w-0 flex-col">
                <span>Use the default</span>
                <span className="truncate text-[11px] opacity-75">{defaultLabel}</span>
              </span>
            </DropdownMenuRadioItem>
            {groups.map((g) => (
              <DropdownMenuGroup key={g.provider} aria-label={g.needsKey ? `${g.label}, needs a key` : g.label}>
                <DropdownMenuSeparator />
                <div aria-hidden="true" className="flex items-baseline gap-2 px-2.5 pb-0.5 pt-1 text-[11px] text-fg-subtle">
                  <span className="truncate">{g.label}</span>
                </div>
                {g.options.map((o) => {
                  const picked = decodeChoice(o.value);
                  return (
                    <DropdownMenuRadioItem
                      key={o.value}
                      value={o.value}
                      title={o.description || undefined}
                      data-testid={`model-picker-option-${picked ? `${picked.provider}/${picked.model}` : o.value}`}
                    >
                      <span className="min-w-0 truncate">{o.label}</span>
                      {g.needsKey ? <span className="ml-auto shrink-0 pl-3 text-[11px] opacity-75">needs a key</span> : null}
                    </DropdownMenuRadioItem>
                  );
                })}
              </DropdownMenuGroup>
            ))}
          </DropdownMenuRadioGroup>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem
          onSelect={() => {
            // Close the menu first and open the dialog on the next frame: a dialog opened while
            // the menu is still closing loses focus to the menu's trigger and ignores Escape.
            setMenuOpen(false);
            requestAnimationFrame(() => setDialogOpen(true));
          }}
          data-testid="model-picker-manage"
        >
          Manage models…
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
