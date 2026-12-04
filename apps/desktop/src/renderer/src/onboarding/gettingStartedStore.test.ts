import { afterEach, describe, expect, it, vi } from "vitest";

function fakeStorage(initial: Record<string, string> = {}): Storage {
  const data = new Map(Object.entries(initial));
  return {
    get length() {
      return data.size;
    },
    clear: () => data.clear(),
    getItem: (k: string) => data.get(k) ?? null,
    key: (i: number) => [...data.keys()][i] ?? null,
    removeItem: (k: string) => void data.delete(k),
    setItem: (k: string, v: string) => void data.set(k, v),
  };
}

async function freshStore(storage: Storage) {
  vi.resetModules();
  vi.stubGlobal("window", { localStorage: storage });
  return import("./gettingStartedStore");
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("getting started store", () => {
  it("remembers the dismissal on this device, and brings the entry back on request", async () => {
    const storage = fakeStorage();
    const first = await freshStore(storage);
    expect(first.useGettingStartedStore.getState().dismissed).toBe(false);
    first.useGettingStartedStore.getState().setOpen(true);
    first.useGettingStartedStore.getState().dismiss();
    expect(first.useGettingStartedStore.getState()).toMatchObject({ dismissed: true, open: false });
    expect(JSON.parse(storage.getItem(first.GETTING_STARTED_STORAGE_KEY)!)).toEqual({ dismissed: true });

    // A restart reads it back.
    const second = await freshStore(storage);
    expect(second.useGettingStartedStore.getState().dismissed).toBe(true);
    second.useGettingStartedStore.getState().restore();
    expect(second.useGettingStartedStore.getState().dismissed).toBe(false);
    expect(JSON.parse(storage.getItem(second.GETTING_STARTED_STORAGE_KEY)!)).toEqual({ dismissed: false });
  });

  it("ignores a damaged or foreign stored value", async () => {
    const broken = await freshStore(fakeStorage({ "conflux.gettingStarted.v1": "{not json" }));
    expect(broken.useGettingStartedStore.getState().dismissed).toBe(false);
    const odd = await freshStore(fakeStorage({ "conflux.gettingStarted.v1": JSON.stringify({ dismissed: "yes" }) }));
    expect(odd.useGettingStartedStore.getState().dismissed).toBe(false);
  });
});
