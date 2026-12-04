import * as React from "react";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "../components/ui/dialog";
import { Kbd } from "../components/ui/kbd";

const GROUPS: Array<{ title: string; items: Array<[string, string]> }> = [
  {
    title: "Navigate",
    items: [
      ["Quick open file", "Ctrl+P"],
      ["Command palette", "Ctrl+Shift+P"],
      ["Go to symbol", "Ctrl+T"],
      ["Explorer", "Ctrl+Shift+E"],
      ["Search", "Ctrl+Shift+F"],
      ["Source control", "Ctrl+Shift+G"],
      ["Problems", "Ctrl+Shift+M"],
    ],
  },
  {
    title: "Layout",
    items: [
      ["Toggle side bar", "Ctrl+B"],
      ["Toggle agent panel", "Ctrl+Shift+B"],
      ["Toggle bottom panel", "Ctrl+J"],
      ["Toggle terminal", "Ctrl+`"],
    ],
  },
  {
    title: "Files",
    items: [
      ["Open folder", "Ctrl+O"],
      ["Save", "Ctrl+S"],
      ["Close editor", "Ctrl+W"],
      ["Open preview to the side", "Ctrl+K V"],
      ["Reopen closed editor", "Ctrl+Shift+T"],
    ],
  },
  {
    title: "Explorer tree",
    items: [
      ["Move", "↑ / ↓"],
      ["Expand / collapse", "→ / ←"],
      ["Open", "Enter"],
      ["First / last", "Home / End"],
    ],
  },
];

export function ShortcutsDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }): JSX.Element {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="lg" aria-describedby="shortcuts-desc">
        <DialogHeader>
          <DialogTitle>Keyboard shortcuts</DialogTitle>
          <DialogDescription id="shortcuts-desc">Everything important is reachable without a mouse.</DialogDescription>
        </DialogHeader>
        <DialogBody>
          <div className="grid grid-cols-1 gap-6 sm:grid-cols-2">
            {GROUPS.map((group) => (
              <section key={group.title}>
                <h3 className="text-label mb-2">{group.title}</h3>
                <dl className="flex flex-col gap-1.5">
                  {group.items.map(([label, keys]) => (
                    <div key={label} className="flex items-center justify-between gap-4 text-sm">
                      <dt className="text-fg-muted">{label}</dt>
                      <dd>
                        <Kbd>{keys}</Kbd>
                      </dd>
                    </div>
                  ))}
                </dl>
              </section>
            ))}
          </div>
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}
