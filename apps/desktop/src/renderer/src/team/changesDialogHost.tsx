import * as React from "react";
import { create } from "zustand";
import { ChangesDialog, type ChangesDialogTarget } from "./ChangesDialog";

/**
 * One Changes dialog for the editor's conflict cards and the team toasts ("Compare"), so they
 * can open it without owning one. The Team panels keep their own.
 */
interface HostState {
  target: ChangesDialogTarget | null;
  open: (target: ChangesDialogTarget) => void;
  close: () => void;
}

export const useChangesDialogHost = create<HostState>((set) => ({
  target: null,
  open: (target) => set({ target }),
  close: () => set({ target: null }),
}));

export function ChangesDialogHost(): JSX.Element {
  const target = useChangesDialogHost((s) => s.target);
  const close = useChangesDialogHost((s) => s.close);
  return <ChangesDialog target={target} onClose={close} />;
}
