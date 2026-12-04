import { createContext, useContext } from "react";

/**
 * DOM node in the bottom panel's tab bar where the active panel view may render
 * its own actions (VS Code places terminal "+ / launch profile" there). Null when
 * the active tab offers no slot; views then render their actions inline.
 */
export const PanelActionsSlotContext = createContext<HTMLElement | null>(null);

export function usePanelActionsSlot(): HTMLElement | null {
  return useContext(PanelActionsSlotContext);
}
