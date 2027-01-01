// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { newSession, type Session } from "../model/session";
import { useUnseenFinishedSessions } from "./useUnseenFinishedSessions";

const KEY = "ante-desktop.unseenFinished";

type Input = { sessions?: Session[]; busy?: string[]; active?: string };

const roots: Root[] = [];

/** One window. Busy ids keep their identity until they are given again, as in the app. */
function openWindow(input: Input = {}) {
  const root = createRoot(document.createElement("div"));
  roots.push(root);
  let seen = new Set<string>();
  let props = { sessions: input.sessions ?? [], busy: new Set(input.busy), active: input.active };
  function Probe(state: typeof props) {
    seen = useUnseenFinishedSessions(state.sessions, state.busy, state.active);
    return null;
  }
  const render = () => act(() => root.render(createElement(Probe, props)));
  render();
  return {
    ids: () => [...seen].sort(),
    set: () => seen,
    update(next: Input) {
      props = {
        sessions: next.sessions ?? props.sessions,
        busy: next.busy ? new Set(next.busy) : props.busy,
        active: "active" in next ? next.active : props.active,
      };
      render();
    },
    close: () => act(() => root.unmount()),
  };
}

const savedIds = () =>
  (JSON.parse(localStorage.getItem(KEY) ?? "[]") as { id: string }[]).map((entry) => entry.id).sort();

/** Another window's write, and the event the browser sends for it. */
function otherWindowSaves(ids: string[], tell = true) {
  localStorage.setItem(KEY, JSON.stringify(ids.map((id) => ({ id, at: Date.now() }))));
  if (tell) act(() => void window.dispatchEvent(new StorageEvent("storage", { key: KEY })));
}

/** Stored texts, with every write counted; `full` makes writes fail. */
let disk: { texts: Map<string, string>; writes: number; full: boolean };

function newDisk() {
  disk = { texts: new Map(), writes: 0, full: false };
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => disk.texts.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (disk.full) throw new Error("full");
      disk.writes += 1;
      disk.texts.set(key, value);
    },
    removeItem: (key: string) => disk.texts.delete(key),
  });
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  newDisk();
});

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  vi.unstubAllGlobals();
});

it("still knows after a restart what finished and was not looked at", () => {
  const before = openWindow({ busy: ["a", "b"], active: "b" });
  before.update({ busy: [] });
  expect(before.ids()).toEqual(["a"]);
  before.close();

  const after = openWindow({ active: "b" });
  expect(after.ids()).toEqual(["a"]);
  after.update({ active: "a" });
  expect(after.ids()).toEqual([]);
  expect(savedIds()).toEqual([]);
  after.close();
  expect(openWindow().ids()).toEqual([]);
});

it("does not count a chat that the quit interrupted", () => {
  openWindow({ busy: ["a"] }).close();
  expect(openWindow().ids()).toEqual([]);
});

it("treats the chat on screen at the start as looked at", () => {
  otherWindowSaves(["a", "b"], false);
  expect(openWindow({ active: "a" }).ids()).toEqual(["b"]);
  expect(savedIds()).toEqual(["b"]);
});

it("does not write while rendering", () => {
  otherWindowSaves(["a"], false);
  const writes = disk.writes;
  const busy = new Set<string>();
  function Probe() {
    useUnseenFinishedSessions([], busy, "a");
    return null;
  }
  // The server renderer runs no effects.
  renderToString(createElement(Probe));
  expect(disk.writes).toBe(writes);
});

it("adds to what another window saved, whether or not its event has come", () => {
  const here = openWindow({ busy: ["a"] });
  otherWindowSaves(["x"], false);
  here.update({ busy: [] });
  expect(savedIds()).toEqual(["a", "x"]);
  otherWindowSaves(["a", "x", "y"]);
  expect(here.ids()).toEqual(["a", "x", "y"]);
});

it("does not bring back a chat that another window looked at", () => {
  otherWindowSaves(["a", "b"], false);
  const here = openWindow({ busy: ["c"] });
  // The event is late: a write here must not carry the old mark along.
  otherWindowSaves(["b"], false);
  here.update({ busy: [] });
  expect(savedIds()).toEqual(["b", "c"]);
  expect(here.ids()).toEqual(["b", "c"]);
});

it("clears another window's mark for a chat that is on screen or at work here", () => {
  const here = openWindow({ active: "a", busy: ["w"] });
  otherWindowSaves(["a", "b", "w"]);
  expect(here.ids()).toEqual(["b"]);
  expect(savedIds()).toEqual(["b"]);
  // And one that is looked at here before the event arrives.
  otherWindowSaves(["b", "c"], false);
  here.update({ active: "c" });
  here.update({ active: undefined });
  expect(savedIds()).toEqual(["b"]);
});

it("never marks a worker or an inbox discussion, from here or from another window", () => {
  const sessions = [
    { ...newSession("claude", "/repo"), id: "worker", orchestrationLeadId: "lead" },
    { ...newSession("claude", "/repo"), id: "inbox", inboxAsk: true },
  ] as Session[];
  const here = openWindow({ sessions, busy: ["worker", "inbox"] });
  here.update({ busy: [] });
  otherWindowSaves(["worker", "a"]);
  expect(here.ids()).toEqual(["a"]);
});

it("keeps the same set while nothing changes", () => {
  otherWindowSaves(["a"], false);
  const here = openWindow();
  const first = here.set();
  otherWindowSaves(["a"]);
  expect(here.set()).toBe(first);
});

it("keeps a mark that could not be saved, and saves it with the next change", () => {
  const here = openWindow({ busy: ["a", "b"] });
  disk.full = true;
  here.update({ busy: ["b"] });
  expect(here.ids()).toEqual(["a"]);
  disk.full = false;
  otherWindowSaves(["x"]);
  expect(here.ids()).toEqual(["a", "x"]);
  here.update({ busy: [] });
  expect(savedIds()).toEqual(["a", "b", "x"]);
});
