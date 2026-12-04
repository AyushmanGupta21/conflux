import { useEffect, useState } from "react";
import { Toaster as SonnerToaster, toast } from "sonner";
import { CircleCheck, Info, AlertTriangle, XCircle, Loader2 } from "lucide-react";

/**
 * Sonner toaster (TASK-RENDER-007). Toasts carry transient success/info/warning/failure
 * feedback (docs/ui-ux.md §39) — they never replace critical inline states.
 */
const GAP = 12;
const DEFAULT_OFFSET = { right: 16, bottom: 34 };

/**
 * Toasts sit at the bottom right of the editor column (as on the website), clear of the agent
 * panel's composer; without an editor column (welcome page) at the window's bottom right.
 */
function useEditorColumnOffset(): { right: number; bottom: number } {
  const [offset, setOffset] = useState(DEFAULT_OFFSET);
  useEffect(() => {
    let observed: Element | null = null;
    const measure = (): void => {
      const column = document.querySelector("[data-editor-column]");
      if (!column) {
        setOffset((o) => (o.right === DEFAULT_OFFSET.right && o.bottom === DEFAULT_OFFSET.bottom ? o : DEFAULT_OFFSET));
        return;
      }
      if (column !== observed) {
        if (observed) resize.unobserve(observed);
        resize.observe(column);
        observed = column;
      }
      const rect = column.getBoundingClientRect();
      const next = { right: Math.max(GAP, Math.round(window.innerWidth - rect.right + GAP)), bottom: Math.max(GAP, Math.round(window.innerHeight - rect.bottom + GAP)) };
      setOffset((o) => (o.right === next.right && o.bottom === next.bottom ? o : next));
    };
    const resize = new ResizeObserver(measure);
    // The column comes and goes with the workspace: re-measure when the layout changes.
    const mutations = new MutationObserver(measure);
    mutations.observe(document.body, { childList: true, subtree: true });
    window.addEventListener("resize", measure);
    measure();
    return () => {
      resize.disconnect();
      mutations.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, []);
  return offset;
}

export function Toaster(): JSX.Element {
  const offset = useEditorColumnOffset();
  return (
    <SonnerToaster
      position="bottom-right"
      offset={offset}
      gap={8}
      visibleToasts={4}
      closeButton
      duration={4500}
      expand={false}
      className="pointer-events-auto"
      toastOptions={{
        unstyled: true,
        // The website's ToastCard: a raised card, a tinted square with the coloured icon, a title
        // and a muted description.
        classNames: {
          // Sonner slides and fades it in; reduced motion fades only (styles.css).
          toast: "group toast-card flex w-[310px] items-start gap-2.5 rounded-xl border p-3 pr-8 text-fg",
          title: "text-[12.5px] font-semibold leading-snug text-fg-strong",
          description: "mt-0.5 text-[11.5px] leading-snug text-fg-muted",
          content: "min-w-0 flex-1",
          actionButton: "ml-auto h-6 shrink-0 self-center rounded-md bg-primary px-2 text-[11px] font-medium text-primary-fg",
          cancelButton: "ml-2 h-6 shrink-0 self-center rounded-md border border-border px-2 text-[11px] text-fg",
          closeButton:
            "absolute right-1.5 top-1.5 flex size-5 items-center justify-center rounded-md border-0 bg-transparent text-fg-subtle hover:bg-surface-hover hover:text-fg [&_svg]:size-3",
          icon: "toast-card-icon",
          success: "[--toast-tone:#49b37c]",
          error: "[--toast-tone:#e06c75]",
          warning: "[--toast-tone:#e8a33d]",
          info: "[--toast-tone:#4aa8e8]",
          loading: "[--toast-tone:#b180d7]",
        },
      }}
      icons={{
        success: <CircleCheck />,
        info: <Info />,
        warning: <AlertTriangle />,
        error: <XCircle />,
        loading: <Loader2 className="animate-spin-slow" />,
      }}
    />
  );
}

export { toast };
