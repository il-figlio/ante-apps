import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { closeHost, openHost, savedBeforeClose } from "@/features/connection/hostWrites";
import { draftKey, dropDraftsForTests, sendsAsBefore, settleKept, useDraft, type Draft, type DraftStore } from "@/features/sessions/drafts";

const HOST = "desktop";
const mocks = vi.hoisted(() => ({
  pairing: { desktop: { fingerprint: "desktop" } },
  values: new Map<string, string>(),
  failsRead: false,
  failsWrite: false,
  alert: vi.fn(),
  app: new Set<(state: string) => void>(),
}));
vi.mock("react-native", () => ({
  Alert: { alert: mocks.alert },
  AppState: { addEventListener: (_: string, listener: (state: string) => void) => {
    mocks.app.add(listener);
    return { remove: () => mocks.app.delete(listener) };
  } },
}));
vi.mock("expo-sqlite/kv-store", () => ({ default: {
  getItemSync: (key: string) => {
    if (mocks.failsRead) throw new Error("database is locked");
    return mocks.values.get(key) ?? null;
  },
  setItemSync: (key: string, value: string) => {
    if (mocks.failsWrite) throw new Error("disk is full");
    mocks.values.set(key, value);
  },
  removeItemSync: (key: string) => void mocks.values.delete(key),
} }));
vi.mock("@/features/connection/ConnectionProvider", () => ({ useConnection: () => ({ pairing: mocks.pairing }) }));

const KEY = draftKey(HOST, "chat");
let root: ReturnType<typeof createRoot>;
let draft: Draft;
let store: DraftStore;
function Screen() {
  [draft, store] = useDraft("chat");
  return null;
}
const show = () => {
  root = createRoot(document.createElement("div"));
  act(() => root.render(<Screen />));
};
const type = (text: string) => act(() => store.update(() => ({ text })));
const wait = (ms: number) => act(() => void vi.advanceTimersByTime(ms));
const background = () => act(() => mocks.app.forEach((listener) => listener("background")));
/** What a new start of the app finds. */
const relaunch = () => {
  act(() => root.unmount());
  dropDraftsForTests();
  show();
};
const card = (id: string) => ({ text: "Ship it", files: 0, id, outcome: "unconfirmed" });

beforeEach(() => {
  vi.useFakeTimers();
  mocks.values.clear();
  mocks.failsRead = mocks.failsWrite = false;
  mocks.alert.mockClear();
  openHost(HOST);
});
afterEach(() => {
  act(() => root.unmount());
  dropDraftsForTests();
  void closeHost(HOST);
  vi.useRealTimers();
});

// Final review 13, F3.
it("saves a draft in the background after a save failed, without another key pressed", () => {
  show();
  mocks.failsWrite = true;
  type("Do not lose this");
  wait(400);
  expect(mocks.values.size).toBe(0);
  mocks.failsWrite = false;
  background();
  relaunch();
  expect(draft.text).toBe("Do not lose this");
  expect(mocks.alert).not.toHaveBeenCalled();
});

it("tries a failed save again by itself, and says so once when it goes on failing", () => {
  show();
  mocks.failsWrite = true;
  type("Keep me");
  wait(20_000);
  expect(mocks.alert).toHaveBeenCalledTimes(1);
  expect(mocks.alert.mock.calls[0][0]).toBe("Draft not saved");
  mocks.failsWrite = false;
  wait(3_000);
  expect(JSON.parse(mocks.values.get(KEY)!).text).toBe("Keep me");
  // Nothing is left to do.
  const set = vi.spyOn(mocks.values, "set");
  wait(20_000);
  background();
  expect(set).not.toHaveBeenCalled();
});

// Final review 20, F6.
it("saves what was just typed before a disconnect, and says when it can't", async () => {
  show();
  type("Just typed");
  mocks.failsWrite = true;
  expect(savedBeforeClose(HOST)).toBe(false);
  expect(savedBeforeClose("other")).toBe(true);
  mocks.failsWrite = false;
  expect(savedBeforeClose(HOST)).toBe(true);
  await closeHost(HOST);
  openHost(HOST);
  relaunch();
  expect(draft.text).toBe("Just typed");
});

// Final review 13, F2.
it("never writes over a draft it could not read: both stay, apart", () => {
  mocks.values.set(KEY, JSON.stringify({ text: "Earlier", quote: "Said before", files: 1, kept: [card("c1")] }));
  mocks.failsRead = true;
  show();
  type("Newer");
  wait(400);
  background();
  expect(JSON.parse(mocks.values.get(KEY)!).text).toBe("Earlier");
  mocks.failsRead = false;
  wait(3_000);
  for (let run = 0; run < 2; run++) {
    expect(draft.text).toBe("Newer");
    expect(draft.kept.map(({ text, quote, id, outcome, fileCount }) => ({ text, quote, id, outcome, fileCount }))).toEqual([
      { text: "Ship it", quote: null, id: "c1", outcome: "unconfirmed", fileCount: 0 },
      { text: "Earlier", quote: "Said before", id: null, outcome: "notSent", fileCount: 1 },
    ]);
    relaunch();
  }
});

it("shows a draft it could read only later in the field when nothing was written meanwhile", () => {
  mocks.values.set(KEY, JSON.stringify({ text: "Earlier", quote: "Said before", kept: [card("c1")] }));
  mocks.failsRead = true;
  show();
  expect(draft.text).toBe("");
  mocks.failsRead = false;
  wait(3_000);
  expect(draft).toMatchObject({ text: "Earlier", quote: "Said before", kept: [{ id: "c1" }] });
});

it("takes away a message that arrived while the draft could not be read", () => {
  mocks.values.set(KEY, JSON.stringify({ text: "", kept: [card("c1"), card("c2")] }));
  mocks.failsRead = true;
  show();
  act(() => settleKept(HOST, "chat", "c1", "arrived"));
  mocks.failsRead = false;
  wait(3_000);
  expect(draft.kept.map((message) => message.id)).toEqual(["c2"]);
  relaunch();
  expect(draft.kept.map((message) => message.id)).toEqual(["c2"]);
});

// Final review 14, F5.
it.each(['{"text":"Half a reco', "7", "[1]"])("keeps a damaged record on a card of its own: %s", (raw) => {
  mocks.values.set(KEY, raw);
  show();
  type("Newer");
  wait(400);
  relaunch();
  expect(draft.text).toBe("Newer");
  expect(draft.kept).toMatchObject([{ text: raw, id: null, damaged: true }]);
  expect(sendsAsBefore(draft.kept[0])).toBe(false);
});

// Final review 15, F9.
it.each([
  { text: "Earlier", sending: { text: 7, id: "c9" } },
  { text: "Earlier", kept: [card("c1"), { text: ["Lost"] }] },
  { text: "Earlier", kept: "Lost" },
  { text: "Earlier", quote: { said: "Lost" } },
])("keeps the whole record when one part of it can't be read: %j", (saved) => {
  mocks.values.set(KEY, JSON.stringify(saved));
  show();
  expect(draft.text).toBe("Earlier");
  type("Newer");
  wait(400);
  relaunch();
  expect(draft.kept[0]).toMatchObject({ text: JSON.stringify(saved), damaged: true });
  expect(draft.kept.slice(1).map((message) => message.id)).toEqual(Array.isArray(saved.kept) ? ["c1"] : []);
  // Once: the record that was saved since is whole.
  relaunch();
  expect(draft.kept.filter((message) => message.damaged)).toHaveLength(1);
});

it("reads and writes nothing for a desktop that was forgotten meanwhile", () => {
  mocks.values.set(KEY, JSON.stringify({ text: "Earlier" }));
  mocks.failsRead = true;
  show();
  type("Newer");
  void closeHost(HOST);
  mocks.values.clear();
  mocks.failsRead = false;
  wait(20_000);
  expect(mocks.values.size).toBe(0);
  expect(draft.text).toBe("Newer");
});
