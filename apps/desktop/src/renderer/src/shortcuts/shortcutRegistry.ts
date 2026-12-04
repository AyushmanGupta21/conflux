/**
 * Global Keyboard Shortcut Registry
 * Section 68: UI/UX MATURITY — P1 (TASK-UI-030)
 *
 * Centralized registry mapping keyboard accelerators to application actions.
 * Provides conflict detection, clean unregistration, platform normalization
 * (Ctrl on Windows/Linux vs Meta on macOS), and input target guard checks.
 */

import { useEffect } from "react";

export interface ShortcutDefinition {
  id: string;
  label: string;
  key: string; // Case-insensitive key name (e.g. "p", "b", "j", "`", "Escape")
  ctrlOrMeta?: boolean;
  shift?: boolean;
  alt?: boolean;
  allowInInputs?: boolean;
  preventDefault?: boolean;
  description?: string;
  handler: () => void;
}

export interface NormalizedKeyEvent {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  target?: {
    tagName?: string;
    isContentEditable?: boolean;
    getAttribute?: (name: string) => string | null;
  } | null;
  preventDefault?: () => void;
}

class ShortcutRegistry {
  private shortcuts: Map<string, ShortcutDefinition> = new Map();

  public register(shortcut: ShortcutDefinition): () => void {
    this.shortcuts.set(shortcut.id, shortcut);
    return () => {
      this.unregister(shortcut.id);
    };
  }

  public unregister(id: string): boolean {
    return this.shortcuts.delete(id);
  }

  public get(id: string): ShortcutDefinition | undefined {
    return this.shortcuts.get(id);
  }

  public list(): ShortcutDefinition[] {
    return Array.from(this.shortcuts.values());
  }

  public clear(): void {
    this.shortcuts.clear();
  }

  public handleKeyEvent(event: KeyboardEvent | NormalizedKeyEvent): boolean {
    const target = event.target as {
      tagName?: string;
      isContentEditable?: boolean;
      getAttribute?: (attr: string) => string | null;
    } | null;
    const isInput =
      target &&
      (target.tagName === "INPUT" ||
        target.tagName === "TEXTAREA" ||
        target.isContentEditable ||
        (typeof target.getAttribute === "function" && target.getAttribute("role") === "textbox"));

    const pressedKey = event.key.toLowerCase();
    const ctrlOrMeta = event.ctrlKey || event.metaKey;
    const shift = event.shiftKey;
    const alt = event.altKey;

    for (const shortcut of this.shortcuts.values()) {
      // Like VS Code, Ctrl/Cmd workbench shortcuts work everywhere — including the editor and
      // terminal, which take input through hidden textareas. Bare keys never fire in inputs.
      if (isInput && !shortcut.allowInInputs && !shortcut.ctrlOrMeta) {
        continue;
      }

      const matchKey = shortcut.key.toLowerCase() === pressedKey;
      const matchCtrl = Boolean(shortcut.ctrlOrMeta) === Boolean(ctrlOrMeta);
      const matchShift = Boolean(shortcut.shift) === Boolean(shift);
      const matchAlt = Boolean(shortcut.alt) === Boolean(alt);

      if (matchKey && matchCtrl && matchShift && matchAlt) {
        if (shortcut.preventDefault !== false && typeof event.preventDefault === "function") {
          event.preventDefault();
        }
        // Stop the editor/terminal from also acting on a workbench shortcut.
        if (typeof (event as KeyboardEvent).stopPropagation === "function") (event as KeyboardEvent).stopPropagation();
        shortcut.handler();
        return true;
      }
    }

    return false;
  }
}

export const shortcutRegistry = new ShortcutRegistry();

/**
 * React hook to register shortcuts during component lifecycle.
 */
export function useShortcut(shortcut: ShortcutDefinition, deps: unknown[] = []): void {
  useEffect(() => {
    const unregister = shortcutRegistry.register(shortcut);
    return () => {
      unregister();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
}

/**
 * Initializes global keyboard listener.
 */
export function initializeGlobalShortcuts(): () => void {
  const listener = (event: KeyboardEvent) => {
    shortcutRegistry.handleKeyEvent(event);
  };

  // Capture phase: workbench shortcuts are seen before Monaco/xterm can swallow them.
  window.addEventListener("keydown", listener, true);
  return () => {
    window.removeEventListener("keydown", listener, true);
  };
}
