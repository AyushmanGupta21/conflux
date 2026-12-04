import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { useWorkbenchStore } from "./workbenchStore";
import { AGENT_ARROW_PATH, AgentArrow } from "../components/ui/agent-arrow";

describe("aux bar tabs", () => {
  it("starts automatic, remembers a chosen tab and opens the bar for it", () => {
    const s = useWorkbenchStore.getState();
    expect(s.auxView).toBeNull();
    s.setAuxBarOpen(false);
    s.setAuxView("team");
    expect(useWorkbenchStore.getState()).toMatchObject({ auxView: "team", auxBarOpen: true });
  });

  it("shows the Agent tab whenever something asks for the agents", () => {
    useWorkbenchStore.getState().setAuxView("team");
    useWorkbenchStore.getState().activate("agents");
    expect(useWorkbenchStore.getState()).toMatchObject({ auxView: "agent", auxBarOpen: true });
  });
});

describe("AgentArrow", () => {
  it("draws the pointer's arrow in the owner's colour, decorative", () => {
    const html = renderToStaticMarkup(createElement(AgentArrow, { hue: 3, size: 12 }));
    expect(html).toContain(`d="${AGENT_ARROW_PATH}"`);
    expect(html).toContain("remote-hue-3");
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain('width="12"');
    expect(renderToStaticMarkup(createElement(AgentArrow, { hue: null }))).toContain("is-agent");
  });
});
