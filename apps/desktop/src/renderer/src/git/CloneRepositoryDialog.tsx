import * as React from "react";
import { useEffect, useState } from "react";
import { GitBranch } from "lucide-react";
import { Button } from "../components/ui/button";
import { Input, Label, FieldError, FieldHint } from "../components/ui/input";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../components/ui/dialog";
import { useWorkspaceStore } from "../workbench/workspaceStore";
import { useCloneDialogStore } from "./cloneDialogStore";

/**
 * Clone Git Repository (VS Code's "Git: Clone"): enter a URL, pick a parent folder in the
 * native picker, and the clone opens as the workspace. URL validation and the clone itself
 * run in the main process (git:clone); this dialog only collects the URL.
 */
export function CloneRepositoryDialog(): JSX.Element {
  const open = useCloneDialogStore((s) => s.open);
  const setOpen = useCloneDialogStore((s) => s.setOpen);
  const adoptWorkspace = useWorkspaceStore((s) => s.adoptWorkspace);
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setUrl("");
      setError(null);
      setBusy(false);
    }
  }, [open]);

  const submit = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    if (!url.trim() || busy) return;
    setBusy(true);
    setError(null);
    const result = await window.conflux.git.clone({ url: url.trim() });
    setBusy(false);
    if (!result.ok) {
      setError(result.error.message);
      return;
    }
    if (!result.data.workspace) return; // folder picker cancelled — keep the dialog open
    await adoptWorkspace(result.data.workspace);
    setOpen(false);
  };

  return (
    <Dialog open={open} onOpenChange={(next) => (!busy ? setOpen(next) : undefined)}>
      <DialogContent size="sm" data-testid="clone-dialog" aria-describedby="clone-dialog-desc">
        <form onSubmit={(e) => void submit(e)}>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <GitBranch className="size-4 text-primary" aria-hidden="true" /> Clone Git Repository
            </DialogTitle>
            <DialogDescription id="clone-dialog-desc">You will choose the folder to clone into next.</DialogDescription>
          </DialogHeader>
          <DialogBody className="flex flex-col gap-1.5">
            <Label htmlFor="clone-url-input">Repository URL</Label>
            <Input
              id="clone-url-input"
              data-testid="clone-url-input"
              autoFocus
              spellCheck={false}
              autoComplete="off"
              placeholder="https://github.com/org/repo.git"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              disabled={busy}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? "clone-url-error" : "clone-url-hint"}
            />
            {error ? (
              <FieldError id="clone-url-error" role="alert" data-testid="clone-error">
                {error}
              </FieldError>
            ) : (
              <FieldHint id="clone-url-hint">HTTPS, SSH (git@host:org/repo) or file:// URLs.</FieldHint>
            )}
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => setOpen(false)} disabled={busy}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={busy} disabled={!url.trim() || busy} data-testid="clone-submit-btn">
              {busy ? "Cloning…" : "Clone"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
