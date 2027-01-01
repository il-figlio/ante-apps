// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  newSession,
  type AnteSpawnedSession,
  type Session,
} from "../../sessions/model/session";
import type { LaunchedSessionView } from "../model/anteSpawnedSessions";
import { useLaunchedSessionViews } from "./useLaunchedSessionViews";

let container: HTMLDivElement;
let root: Root;
let views: ReadonlyMap<string, LaunchedSessionView>;

const launch: AnteSpawnedSession = {
  sessionId: "app-chat-r1",
  cwd: "/elsewhere",
  title: "Prompt",
  harness: "codex",
  model: "codex:test",
};

function saved(text: string, title: string): Session {
  return {
    ...newSession("codex", "/elsewhere", "codex:test"),
    id: launch.sessionId,
    title,
    blocks: [{ id: "a", role: "assistant", text }],
  };
}

function Harness(props: {
  sessions: Session[];
  load: (id: string) => Promise<Session | null>;
}) {
  // No history entry: the session is outside the sidebar's project.
  views = useLaunchedSessionViews([launch], props.sessions, {
    history: [],
    load: props.load,
  });
  return null;
}

async function render(sessions: Session[], load: (id: string) => Promise<Session | null>) {
  await act(async () => {
    root.render(createElement(Harness, { sessions, load }));
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

it("re-reads a launched session outside the sidebar's project after it was open", async () => {
  let disk = saved("Wrote [a](a.png).", "First");
  const load = vi.fn(async () => disk);
  await render([], load);
  expect(load).toHaveBeenCalledTimes(1);
  expect(views.get(launch.sessionId)?.title).toBe("First");
  expect(views.get(launch.sessionId)?.outputs?.files.map((f) => f.path)).toEqual([
    "/elsewhere/a.png",
  ]);
  // Opened and run again: it is live, then leaves memory with new outputs.
  const live = { ...saved("Wrote [b](b.png).", "Second"), busy: false };
  await render([live], load);
  disk = saved("Wrote [b](b.png).", "Second");
  await render([], load);
  expect(load).toHaveBeenCalledTimes(2);
  expect(views.get(launch.sessionId)?.title).toBe("Second");
  expect(views.get(launch.sessionId)?.outputs?.files.map((f) => f.path)).toEqual([
    "/elsewhere/b.png",
  ]);
  // Not re-read on every render while nothing changed.
  await render([], load);
  expect(load).toHaveBeenCalledTimes(2);
});
