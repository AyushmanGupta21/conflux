import { create } from "zustand";

interface CloneDialogState {
  open: boolean;
  setOpen: (open: boolean) => void;
}

/** Visibility of the "Clone Git Repository" dialog (Welcome screen + command palette). */
export const useCloneDialogStore = create<CloneDialogState>((set) => ({
  open: false,
  setOpen: (open) => set({ open }),
}));
