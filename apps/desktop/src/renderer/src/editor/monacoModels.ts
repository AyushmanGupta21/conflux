import { monaco } from "./monacoSetup";
import { normalizePath, sharedBuffers } from "./sharedBuffers";

import { languageForPath } from "./languages";

export { languageForPath };

const models = new Map<string, monaco.editor.ITextModel>();
const viewStates = new Map<string, monaco.editor.ICodeEditorViewState | null>();

/** A virtual URI scheme — Monaco needs a unique URI per model, but these never touch the real filesystem. */
function uriForPath(relativePath: string): monaco.Uri {
  return monaco.Uri.from({ scheme: "conflux-open-file", path: `/${relativePath.replace(/\\/g, "/")}` });
}

export function getOrCreateModel(relativePath: string, content: string): monaco.editor.ITextModel {
  const existing = models.get(relativePath);
  if (existing) return existing;

  const model = monaco.editor.createModel(content, languageForPath(relativePath), uriForPath(relativePath));
  models.set(relativePath, model);
  return model;
}

/** The live model for an open file, if the editor has created one (the preview reads it). */
export function getLoadedModel(relativePath: string): monaco.editor.ITextModel | null {
  const model = models.get(relativePath);
  return model && !model.isDisposed() ? model : null;
}

/** Applies externally-reloaded (or freshly-typed, harmlessly-idempotent) content to a model, if one exists. */
export function syncModelContentIfLoaded(relativePath: string, content: string): void {
  const model = models.get(relativePath);
  if (!model || model.getValue() === content) return;
  if (sharedBuffers.has(normalizePath(relativePath))) {
    // A shared buffer: replace only what differs, so the shared document gets a small change
    // and teammates' cursors and edits elsewhere in the file survive.
    const old = model.getValue();
    let pre = 0;
    while (pre < old.length && pre < content.length && old[pre] === content[pre]) pre += 1;
    if (pre > 0 && isHighSurrogate(old.charCodeAt(pre - 1))) pre -= 1;
    let suf = 0;
    while (suf < old.length - pre && suf < content.length - pre && old[old.length - 1 - suf] === content[content.length - 1 - suf]) suf += 1;
    if (suf > 0 && isLowSurrogate(old.charCodeAt(old.length - suf))) suf -= 1;
    const from = model.getPositionAt(pre);
    const to = model.getPositionAt(old.length - suf);
    model.applyEdits([
      { range: { startLineNumber: from.lineNumber, startColumn: from.column, endLineNumber: to.lineNumber, endColumn: to.column }, text: content.slice(pre, content.length - suf) },
    ]);
    return;
  }
  model.setValue(content);
}

const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;

export function disposeModel(relativePath: string): void {
  models.get(relativePath)?.dispose();
  models.delete(relativePath);
  viewStates.delete(relativePath);
}

/** Called on workspace switch — the cache is keyed by relative path alone, so a stale model from a previous workspace could otherwise be reused for an unrelated file that happens to share a path. */
export function disposeAllModels(): void {
  for (const model of models.values()) model.dispose();
  models.clear();
  viewStates.clear();
}

export function saveViewState(relativePath: string, state: monaco.editor.ICodeEditorViewState | null): void {
  viewStates.set(relativePath, state);
}

export function getViewState(relativePath: string): monaco.editor.ICodeEditorViewState | null | undefined {
  return viewStates.get(relativePath);
}
