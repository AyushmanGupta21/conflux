import { describe, expect, it } from "vitest";
import { buildChecklist, type ChecklistInput, type ChecklistStep, type StepId } from "./gettingStartedModel";

/** A fresh install: signed out, no folder, no key, nothing run. */
const FRESH: ChecklistInput = {
  auth: "signed_out",
  userName: null,
  folderName: null,
  linkedProject: null,
  projectsLoading: false,
  model: { loading: false, error: null, keyProviders: [], localModel: false },
  sessions: { loading: false, runs: 0 },
  invite: { members: null, loading: false },
};

/** Everything done. */
const DONE: ChecklistInput = {
  auth: "signed_in",
  userName: "Ada",
  folderName: "shop",
  linkedProject: { name: "Shop" },
  projectsLoading: false,
  model: { loading: false, error: null, keyProviders: ["Groq"], localModel: false },
  sessions: { loading: false, runs: 3 },
  invite: { members: 2, loading: false },
};

function stepOf(input: ChecklistInput, id: StepId): ChecklistStep {
  return buildChecklist(input).steps.find((s) => s.id === id)!;
}

describe("buildChecklist", () => {
  it("five steps in order; a fresh install has none done", () => {
    const list = buildChecklist(FRESH);
    expect(list.steps.map((s) => s.id)).toEqual(["sign-in", "folder", "model", "session", "invite"]);
    expect(list).toMatchObject({ done: 0, total: 5, complete: false });
    expect(list.steps.every((s) => s.status === "todo")).toBe(true);
  });

  it("everything done: complete, no actions left", () => {
    const list = buildChecklist(DONE);
    expect(list).toMatchObject({ done: 5, total: 5, complete: true });
    expect(list.steps.map((s) => s.detail)).toEqual([
      "Signed in as Ada.",
      "shop is linked to Shop.",
      "Key added for Groq.",
      "3 agent runs in shop so far.",
      "1 teammate in Shop.",
    ]);
  });

  it("progress counts only steps whose state is really done", () => {
    expect(buildChecklist({ ...FRESH, auth: "signed_in", folderName: "shop" }).done).toBe(1);
    expect(buildChecklist({ ...DONE, invite: { members: 1, loading: false } }).done).toBe(4);
  });

  it("sign in: checking until the account is known; expired and in-progress sign-ins", () => {
    expect(stepOf({ ...FRESH, auth: null }, "sign-in")).toMatchObject({ status: "checking", action: null });
    expect(stepOf(FRESH, "sign-in")).toMatchObject({ status: "todo", action: { kind: "sign-in", label: "Sign in" }, disabledReason: null });
    expect(stepOf({ ...FRESH, auth: "expired" }, "sign-in")).toMatchObject({ action: { label: "Sign in again" } });
    expect(stepOf({ ...FRESH, auth: "signing_in" }, "sign-in")).toMatchObject({ status: "todo", disabledReason: "Sign-in is in progress" });
  });

  it("folder: open one, then link it (needs sign-in), done only once linked", () => {
    expect(stepOf(FRESH, "folder")).toMatchObject({ status: "todo", action: { kind: "open-folder" }, disabledReason: null });
    expect(stepOf({ ...FRESH, folderName: "shop" }, "folder")).toMatchObject({
      status: "todo",
      detail: "shop is open but not linked to a shared project yet.",
      action: { kind: "link-folder" },
      disabledReason: "Sign in first",
    });
    expect(stepOf({ ...FRESH, auth: "signed_in", folderName: "shop" }, "folder")).toMatchObject({ status: "todo", disabledReason: null });
    expect(stepOf({ ...FRESH, auth: "signed_in", folderName: "shop", projectsLoading: true }, "folder").status).toBe("checking");
    expect(stepOf({ ...DONE }, "folder").status).toBe("done");
  });

  it("model: a stored key or a local model completes it; loading and errors do not", () => {
    expect(stepOf({ ...FRESH, model: { ...FRESH.model, loading: true } }, "model").status).toBe("checking");
    expect(stepOf({ ...FRESH, model: { ...FRESH.model, error: "denied" } }, "model")).toMatchObject({ status: "todo", action: { kind: "model-key", label: "Open model settings" } });
    expect(stepOf(FRESH, "model")).toMatchObject({ status: "todo", action: { kind: "model-key", label: "Add a key" } });
    expect(stepOf({ ...FRESH, model: { ...FRESH.model, localModel: true } }, "model")).toMatchObject({ status: "done", detail: "Using a local model: no key needed." });
    expect(stepOf({ ...FRESH, model: { ...FRESH.model, keyProviders: ["Groq", "NVIDIA"] } }, "model").detail).toBe("Key added for Groq, NVIDIA.");
  });

  it("session: needs a folder; done once a run started there", () => {
    expect(stepOf(FRESH, "session")).toMatchObject({ status: "todo", action: { kind: "new-session" }, disabledReason: "Open a folder first" });
    expect(stepOf({ ...FRESH, folderName: "shop", sessions: { loading: true, runs: 0 } }, "session").status).toBe("checking");
    expect(stepOf({ ...FRESH, folderName: "shop" }, "session")).toMatchObject({ status: "todo", disabledReason: null });
    expect(stepOf({ ...FRESH, folderName: "shop", sessions: { loading: false, runs: 1 } }, "session")).toMatchObject({ status: "done", detail: "1 agent run in shop so far." });
  });

  it("invite: needs a linked project; done once someone else is a member", () => {
    expect(stepOf(FRESH, "invite")).toMatchObject({ status: "todo", action: { kind: "people" }, disabledReason: "Link a folder first" });
    expect(stepOf({ ...DONE, invite: { members: null, loading: true } }, "invite").status).toBe("checking");
    expect(stepOf({ ...DONE, invite: { members: 1, loading: false } }, "invite")).toMatchObject({
      status: "todo",
      detail: "You are the only member of Shop so far.",
      disabledReason: null,
    });
    expect(stepOf({ ...DONE, invite: { members: 4, loading: false } }, "invite").detail).toBe("3 teammates in Shop.");
    // Members of a project this folder is no longer linked to do not count.
    expect(stepOf({ ...DONE, linkedProject: null, invite: { members: 4, loading: false } }, "invite").status).toBe("todo");
  });
});
