import * as React from "react";
import { useEffect, useState } from "react";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";

/** The longest label (the core and the server refuse longer ones, never cut them). */
export const DEVICE_LABEL_MAX = 32;

/**
 * What the core will store for a typed label: control and invisible formatting characters
 * removed, trimmed. Mirrors the core's check so the person sees problems before saving; the core
 * and the server check again.
 */
export function deviceLabelProblem(raw: string): string | null {
  // eslint-disable-next-line no-control-regex
  const cleaned = raw.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, "").trim();
  if ([...cleaned].length > DEVICE_LABEL_MAX) return `At most ${DEVICE_LABEL_MAX} characters.`;
  return null;
}

/**
 * Account settings: this person's own label for this device (G2), opt-in and off by default.
 * Members of the shared projects you open see it next to your name ("Desktop · Bengaluru").
 * Never filled in automatically: no hostname, address or location.
 */
export function DeviceLabelSetting(): JSX.Element {
  const [saved, setSaved] = useState<string | null>(null);
  const [value, setValue] = useState("");
  const [state, setState] = useState<"loading" | "ready" | "saving" | "error">("loading");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    void window.conflux.account.getDeviceLabel().then((r) => {
      if (!live) return;
      if (r.ok) {
        setSaved(r.data.label);
        setValue(r.data.label ?? "");
        setState("ready");
      } else {
        setError(r.error.message);
        setState("error");
      }
    });
    return () => {
      live = false;
    };
  }, []);

  const problem = deviceLabelProblem(value);
  const dirty = value.trim() !== (saved ?? "");

  const save = async (label: string | null): Promise<void> => {
    setState("saving");
    setError(null);
    setNotice(null);
    const r = await window.conflux.account.setDeviceLabel({ label });
    if (r.ok) {
      setSaved(r.data.label);
      setValue(r.data.label ?? "");
      setNotice(r.data.label ? "Saved. Teammates see it next to your name." : "Removed. Teammates no longer see a label.");
      setState("ready");
    } else {
      setError(r.error.message);
      setState("ready");
    }
  };

  return (
    <section className="flex flex-col gap-1.5" aria-labelledby="account-device-label-label" data-testid="account-device-label">
      <label id="account-device-label-label" htmlFor="account-device-label-input" className="text-heading">
        Label for this device <span className="font-normal text-fg-subtle">(optional)</span>
      </label>
      <span className="text-xs text-fg-subtle" id="account-device-label-help">
        Shown to members of the shared projects you open, like “Desktop · Bengaluru”. Off unless you type one; nothing is filled in for you.
      </span>
      <form
        className="flex items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (!problem && dirty) void save(value.trim() ? value : null);
        }}
      >
        <Input
          id="account-device-label-input"
          value={value}
          onChange={(e) => {
            setValue(e.target.value);
            setNotice(null);
          }}
          placeholder="Desktop · Bengaluru"
          disabled={state === "loading" || state === "saving"}
          aria-invalid={problem ? true : undefined}
          aria-describedby="account-device-label-help account-device-label-status"
          data-testid="account-device-label-input"
          className="h-8 flex-1"
          autoComplete="off"
          spellCheck={false}
        />
        <Button type="submit" size="sm" disabled={!!problem || !dirty || state !== "ready"} data-testid="account-device-label-save">
          {state === "saving" ? "Saving…" : "Save"}
        </Button>
        {saved ? (
          <Button type="button" size="sm" variant="ghost" disabled={state !== "ready"} onClick={() => void save(null)} data-testid="account-device-label-remove">
            Remove
          </Button>
        ) : null}
      </form>
      <span id="account-device-label-status" className="min-h-4 text-xs" aria-live="polite">
        {state === "loading" ? (
          <span className="text-fg-subtle">Loading…</span>
        ) : problem ? (
          <span className="text-danger" role="alert" data-testid="account-device-label-error">
            {problem}
          </span>
        ) : error ? (
          <span className="text-danger" role="alert" data-testid="account-device-label-error">
            {error}
          </span>
        ) : notice ? (
          <span className="text-success">{notice}</span>
        ) : (
          <span className="text-fg-subtle">{[...value.trim()].length}/{DEVICE_LABEL_MAX}</span>
        )}
      </span>
    </section>
  );
}
