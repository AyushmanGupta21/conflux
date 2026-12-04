/**
 * Getting started checklist (design plan phase F). Pure: every step is derived from the app's
 * real state (account, folder and link, model keys, run history, project members); nothing is
 * ticked by hand. The component maps each step's action to the place that completes it.
 */

export type StepId = "sign-in" | "folder" | "model" | "session" | "invite";

/** Where a step's button takes the person. */
export type StepActionKind = "sign-in" | "open-folder" | "link-folder" | "model-key" | "new-session" | "people";

export type StepStatus = "done" | "todo" | "checking";

export interface ChecklistStep {
  id: StepId;
  title: string;
  status: StepStatus;
  /** What is true now, or what to do and why. */
  detail: string;
  action: { kind: StepActionKind; label: string } | null;
  /** The action cannot be taken yet: why (shown next to the disabled button). */
  disabledReason: string | null;
}

export interface Checklist {
  steps: ChecklistStep[];
  done: number;
  total: number;
  complete: boolean;
}

export interface ChecklistInput {
  /** `null` = not known yet. */
  auth: "signed_out" | "signing_in" | "signed_in" | "expired" | "error" | null;
  userName: string | null;
  /** Name of the folder open in this window. */
  folderName: string | null;
  /** The shared project this folder is linked to. */
  linkedProject: { name: string } | null;
  /** The shared project list is still loading (the link is not known yet). */
  projectsLoading: boolean;
  model: {
    /** Settings not read yet. */
    loading: boolean;
    error: string | null;
    /** Display names of providers whose key is stored (or found in the environment). */
    keyProviders: string[];
    /** The selected provider needs no key (a local model). */
    localModel: boolean;
  };
  sessions: {
    /** This folder's agents are still loading. */
    loading: boolean;
    /** Runs started in this folder (history), or one on now. */
    runs: number;
  };
  invite: {
    /** Members of the linked project, or `null` while unknown. */
    members: number | null;
    loading: boolean;
  };
}

function step(id: StepId, title: string, status: StepStatus, detail: string, action: ChecklistStep["action"] = null, disabledReason: string | null = null): ChecklistStep {
  return { id, title, status, detail, action, disabledReason };
}

export function buildChecklist(input: ChecklistInput): Checklist {
  const signedIn = input.auth === "signed_in";
  const steps: ChecklistStep[] = [];

  // 1. Sign in.
  if (input.auth === null) steps.push(step("sign-in", "Sign in", "checking", "Checking your account…"));
  else if (signedIn) steps.push(step("sign-in", "Sign in", "done", input.userName ? `Signed in as ${input.userName}.` : "Signed in."));
  else if (input.auth === "signing_in")
    steps.push(step("sign-in", "Sign in", "todo", "Finish signing in in your browser.", { kind: "sign-in", label: "Sign in" }, "Sign-in is in progress"));
  else
    steps.push(
      step(
        "sign-in",
        "Sign in",
        "todo",
        input.auth === "expired" ? "Your session expired. Sign in again to see your team." : "Sign in to share work with your team. Local folders keep working without an account.",
        { kind: "sign-in", label: input.auth === "expired" ? "Sign in again" : "Sign in" },
      ),
    );

  // 2. Open a folder and link it to a shared project.
  const folderTitle = "Open and link a folder";
  if (!input.folderName) {
    steps.push(step("folder", folderTitle, "todo", "Open the folder you work on, then link it to a shared project so teammates see it.", { kind: "open-folder", label: "Open folder" }));
  } else if (input.linkedProject) {
    steps.push(step("folder", folderTitle, "done", `${input.folderName} is linked to ${input.linkedProject.name}.`));
  } else if (signedIn && input.projectsLoading) {
    steps.push(step("folder", folderTitle, "checking", `Checking whether ${input.folderName} is linked…`));
  } else {
    steps.push(
      step(
        "folder",
        folderTitle,
        "todo",
        `${input.folderName} is open but not linked to a shared project yet.`,
        { kind: "link-folder", label: "Link folder" },
        signedIn ? null : "Sign in first",
      ),
    );
  }

  // 3. A model key (or a local model, which needs none).
  const modelTitle = "Add a model key";
  if (input.model.keyProviders.length > 0) {
    steps.push(step("model", modelTitle, "done", `Key added for ${input.model.keyProviders.join(", ")}.`));
  } else if (input.model.localModel) {
    steps.push(step("model", modelTitle, "done", "Using a local model: no key needed."));
  } else if (input.model.loading) {
    steps.push(step("model", modelTitle, "checking", "Checking your model settings…"));
  } else if (input.model.error) {
    steps.push(step("model", modelTitle, "todo", `Model settings could not be read: ${input.model.error}`, { kind: "model-key", label: "Open model settings" }));
  } else {
    steps.push(step("model", modelTitle, "todo", "Agents need a model. Add an API key for a model provider; it stays in this device's secret store.", { kind: "model-key", label: "Add a key" }));
  }

  // 4. Start an agent session (a run in this folder).
  const sessionTitle = "Start an agent session";
  if (!input.folderName) {
    steps.push(step("session", sessionTitle, "todo", "Give an agent a task in your folder and watch it work.", { kind: "new-session", label: "New session" }, "Open a folder first"));
  } else if (input.sessions.runs > 0) {
    steps.push(step("session", sessionTitle, "done", `${input.sessions.runs} agent ${input.sessions.runs === 1 ? "run" : "runs"} in ${input.folderName} so far.`));
  } else if (input.sessions.loading) {
    steps.push(step("session", sessionTitle, "checking", "Checking your sessions…"));
  } else {
    steps.push(step("session", sessionTitle, "todo", `Give an agent a task in ${input.folderName} and watch it work.`, { kind: "new-session", label: "New session" }));
  }

  // 5. Invite a teammate (someone else is a member of the linked project).
  const inviteTitle = "Invite a teammate";
  if (input.invite.members !== null && input.invite.members >= 2 && input.linkedProject) {
    const others = input.invite.members - 1;
    steps.push(step("invite", inviteTitle, "done", `${others} ${others === 1 ? "teammate" : "teammates"} in ${input.linkedProject.name}.`));
  } else if (!input.linkedProject) {
    steps.push(step("invite", inviteTitle, "todo", "Invite a teammate to your shared project so you can work on it together (they join when they accept).", { kind: "people", label: "Invite" }, "Link a folder first"));
  } else if (input.invite.members === null && input.invite.loading) {
    steps.push(step("invite", inviteTitle, "checking", "Checking who is in the project…"));
  } else {
    steps.push(step("invite", inviteTitle, "todo", `You are the only member of ${input.linkedProject.name} so far.`, { kind: "people", label: "Invite" }));
  }

  const done = steps.filter((s) => s.status === "done").length;
  return { steps, done, total: steps.length, complete: done === steps.length };
}
