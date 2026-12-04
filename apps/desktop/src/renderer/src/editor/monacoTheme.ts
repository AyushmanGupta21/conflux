import { monaco } from "./monacoSetup";

/**
 * CONFLUX Monaco themes. Dark: the website's code palette (soft blue keywords, green strings,
 * amber numbers, teal types, muted punctuation and italic comments) on the near-black editor;
 * tokens it does not name keep Monaco's Dark+ colours (the `vs-dark` base). Light: VS Code
 * "Light Modern" on the `vs` base.
 */
let defined = false;

export function ensureMonacoThemes(): void {
  if (defined) return;
  defined = true;

  monaco.editor.defineTheme("conflux-dark", {
    base: "vs-dark",
    inherit: true,
    rules: [
      { token: "keyword", foreground: "8fb0f9" },
      { token: "string", foreground: "a9d18e" },
      { token: "string.escape", foreground: "efb15d" },
      { token: "number", foreground: "efb15d" },
      { token: "comment", foreground: "8a8782", fontStyle: "italic" },
      { token: "type", foreground: "6fd0cf" },
      { token: "type.identifier", foreground: "6fd0cf" },
      { token: "identifier", foreground: "e6e4e0" },
      { token: "delimiter", foreground: "9c9993" },
      { token: "regexp", foreground: "e9cf8b" },
    ],
    colors: {
      "editor.background": "#111111",
      // Nested brackets stay distinguishable but quiet, close to the website's muted punctuation.
      "editorBracketHighlight.foreground1": "#b9b5ae",
      "editorBracketHighlight.foreground2": "#b4a2cc",
      "editorBracketHighlight.foreground3": "#9fb3db",
      "editor.foreground": "#e6e4e0",
      "editorLineNumber.foreground": "#5e5c59",
      "editorLineNumber.activeForeground": "#e6e4e0",
      "editorCursor.foreground": "#aeafad",
      "editor.selectionBackground": "#3a3f4b",
      "editor.inactiveSelectionBackground": "#3a3d41",
      "editor.lineHighlightBackground": "#00000000",
      "editor.lineHighlightBorder": "#1c1c1c",
      "editorIndentGuide.background1": "#262626",
      "editorIndentGuide.activeBackground1": "#707070",
      "editorGutter.background": "#111111",
      "editorWidget.background": "#171717",
      "editorWidget.border": "#2a2a2a",
      "editorSuggestWidget.background": "#171717",
      "editorSuggestWidget.border": "#2a2a2a",
      "editorSuggestWidget.selectedBackground": "#262626",
      "editorHoverWidget.background": "#171717",
      "editorHoverWidget.border": "#2a2a2a",
      "input.background": "#161616",
      "input.border": "#2a2a2a",
      "focusBorder": "#d9d6d0",
      "scrollbarSlider.background": "#79797966",
      "scrollbarSlider.hoverBackground": "#646464b3",
      "scrollbarSlider.activeBackground": "#bfbfbf66",
      "minimap.background": "#111111",
      "editorOverviewRuler.border": "#010409",
      "diffEditor.insertedTextBackground": "#9ccc2c33",
      "diffEditor.removedTextBackground": "#ff000033",
    },
  });

  monaco.editor.defineTheme("conflux-light", {
    base: "vs",
    inherit: true,
    rules: [],
    colors: {
      "editor.background": "#ffffff",
      "editor.foreground": "#3b3b3b",
      "editorLineNumber.foreground": "#6e7681",
      "editorLineNumber.activeForeground": "#171184",
      "editor.selectionBackground": "#add6ff",
      "editor.inactiveSelectionBackground": "#e5ebf1",
      "editor.lineHighlightBackground": "#00000000",
      "editor.lineHighlightBorder": "#eeeeee",
      "editorGutter.background": "#ffffff",
      "editorWidget.background": "#f8f8f8",
      "editorWidget.border": "#e5e5e5",
      "editorSuggestWidget.background": "#f8f8f8",
      "editorSuggestWidget.border": "#e5e5e5",
      "editorSuggestWidget.selectedBackground": "#e8e8e8",
      "input.background": "#ffffff",
      "input.border": "#cecece",
      "focusBorder": "#005fb8",
      "minimap.background": "#ffffff",
    },
  });
}

export function monacoThemeFor(resolved: "dark" | "light"): string {
  return resolved === "light" ? "conflux-light" : "conflux-dark";
}
