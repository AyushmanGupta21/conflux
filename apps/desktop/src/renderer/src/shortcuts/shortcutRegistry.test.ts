import { beforeEach, describe, expect, it, vi } from "vitest";
import { shortcutRegistry, type NormalizedKeyEvent } from "./shortcutRegistry";

describe("TASK-UI-030: shortcutRegistry", () => {
  beforeEach(() => {
    shortcutRegistry.clear();
  });

  it("registers and dispatches a standard shortcut (Ctrl+P)", () => {
    const handler = vi.fn();
    const preventDefault = vi.fn();

    const unregister = shortcutRegistry.register({
      id: "quick-open",
      label: "Quick Open",
      key: "p",
      ctrlOrMeta: true,
      handler,
    });

    expect(shortcutRegistry.list().length).toBe(1);

    const event: NormalizedKeyEvent = {
      key: "p",
      ctrlKey: true,
      preventDefault,
    };
    const handled = shortcutRegistry.handleKeyEvent(event);

    expect(handled).toBe(true);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(preventDefault).toHaveBeenCalledTimes(1);

    unregister();
    expect(shortcutRegistry.list().length).toBe(0);
  });

  it("distinguishes modifiers (Ctrl+Shift+P vs Ctrl+P)", () => {
    const handlerNormal = vi.fn();
    const handlerShift = vi.fn();

    shortcutRegistry.register({
      id: "quick-open-files",
      label: "Files",
      key: "p",
      ctrlOrMeta: true,
      handler: handlerNormal,
    });

    shortcutRegistry.register({
      id: "command-palette",
      label: "Command Palette",
      key: "p",
      ctrlOrMeta: true,
      shift: true,
      handler: handlerShift,
    });

    const shiftEvent: NormalizedKeyEvent = {
      key: "p",
      ctrlKey: true,
      shiftKey: true,
    };
    shortcutRegistry.handleKeyEvent(shiftEvent);

    expect(handlerShift).toHaveBeenCalledTimes(1);
    expect(handlerNormal).not.toHaveBeenCalled();
  });

  it("fires Ctrl/Cmd workbench shortcuts inside inputs (like VS Code) but never bare keys", () => {
    const ctrlHandler = vi.fn();
    const bareHandler = vi.fn();
    const escapeHandler = vi.fn();

    shortcutRegistry.register({ id: "toggle-panel", label: "Toggle Panel", key: "b", ctrlOrMeta: true, handler: ctrlHandler });
    shortcutRegistry.register({ id: "bare", label: "Bare key", key: "x", handler: bareHandler });
    shortcutRegistry.register({ id: "escape-modal", label: "Escape", key: "Escape", allowInInputs: true, handler: escapeHandler });

    // Monaco and xterm take input through hidden textareas.
    const inputTarget = { tagName: "TEXTAREA", isContentEditable: false };

    expect(shortcutRegistry.handleKeyEvent({ key: "b", ctrlKey: true, target: inputTarget })).toBe(true);
    expect(ctrlHandler).toHaveBeenCalledTimes(1);

    expect(shortcutRegistry.handleKeyEvent({ key: "x", target: inputTarget })).toBe(false);
    expect(bareHandler).not.toHaveBeenCalled();

    expect(shortcutRegistry.handleKeyEvent({ key: "Escape", target: inputTarget })).toBe(true);
    expect(escapeHandler).toHaveBeenCalledTimes(1);
});
});
