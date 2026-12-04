import { create } from "zustand";
import { useEditorStore } from "../editorStore";

export type PreviewKind = "markdown" | "html";

const KIND_BY_EXTENSION: Record<string, PreviewKind> = {
  md: "markdown",
  markdown: "markdown",
  html: "html",
  htm: "html",
  svg: "html",
};

export function previewKindFor(relativePath: string | null | undefined): PreviewKind | null {
  if (!relativePath) return null;
  const name = relativePath.split(/[\\/]/).pop() ?? "";
  if (!name.includes(".")) return null;
  return KIND_BY_EXTENSION[name.split(".").pop()!.toLowerCase()] ?? null;
}

interface PreviewState {
  /** The file shown in the preview beside the editor, or null when the preview is closed. */
  path: string | null;
  open: (relativePath: string) => void;
  close: () => void;
  /** Opens the preview for the active file (Ctrl+K V); false when it cannot be previewed. */
  openForActive: () => boolean;
  /** Opens the preview for the active file, or closes it if it is already showing. */
  toggleForActive: () => boolean;
}

export const usePreviewStore = create<PreviewState>((set, get) => ({
  path: null,
  open: (relativePath) => {
    if (previewKindFor(relativePath)) set({ path: relativePath });
  },
  close: () => set({ path: null }),
  openForActive: () => {
    const active = useEditorStore.getState().activeRelativePath;
    if (!active || !previewKindFor(active)) return false;
    set({ path: active });
    return true;
  },
  toggleForActive: () => {
    const active = useEditorStore.getState().activeRelativePath;
    if (get().path !== null && (get().path === active || !previewKindFor(active))) {
      set({ path: null });
      return true;
    }
    if (!active || !previewKindFor(active)) return false;
    set({ path: active });
    return true;
  },
}));

// Editor → preview scroll sync. A plain listener set rather than store state: scrolling must
// not re-render React.
type ScrollListener = (relativePath: string, topLine: number) => void;
const scrollListeners = new Set<ScrollListener>();
const lastTopLine = new Map<string, number>();

/** `topLine` is fractional: 12.5 means half of line 12 has scrolled out of view. */
export function publishEditorScroll(relativePath: string, topLine: number): void {
  lastTopLine.set(relativePath, topLine);
  for (const listener of scrollListeners) listener(relativePath, topLine);
}

export function lastEditorScroll(relativePath: string): number | undefined {
  return lastTopLine.get(relativePath);
}

export function onEditorScroll(listener: ScrollListener): () => void {
  scrollListeners.add(listener);
  return () => scrollListeners.delete(listener);
}
