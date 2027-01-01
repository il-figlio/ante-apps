// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LaunchedSessionCard } from "./LaunchedSessionCard";
import type { LaunchedSessionView } from "../model/anteSpawnedSessions";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const launch = {
  sessionId: "app-chat-deck",
  cwd: "/repo/deck",
  title: "Build the deck",
  harness: "codex" as const,
  model: "codex:test",
};

function render(props: Record<string, unknown>) {
  act(() => root.render(createElement(LaunchedSessionCard, { launch, ...props })));
}

it("renders the plain card without outputs", () => {
  const onOpen = vi.fn();
  render({ view: { state: "done", title: "Deck" }, onOpen });
  const card = container.querySelector<HTMLButtonElement>(
    '[data-launched-session="app-chat-deck"]',
  )!;
  expect(card.dataset.state).toBe("done");
  expect(container.querySelector("[data-launched-outputs]")).toBeNull();
  expect(container.querySelector("[data-launched-session-card]")).toBeNull();
  act(() => card.click());
  expect(onOpen).toHaveBeenCalledOnce();
});

it("shows artifacts, preview, three files then +N and Open session, none nested", () => {
  const view: LaunchedSessionView = {
    state: "done",
    title: "Deck",
    outputs: {
      artifacts: [{ id: "artifact-1", kind: "document", title: "Speaker notes" }],
      files: ["a.tsx", "b.png", "c.html", "d.md", "e.md"].map((name) => ({
        path: `/repo/deck/${name}`,
        kind: "other" as const,
      })),
      workCwd: "/repo/deck",
      preview: { url: "http://127.0.0.1:5183/", at: 1 },
    },
  };
  const onOpen = vi.fn();
  const onOpenArtifact = vi.fn();
  const onOpenFile = vi.fn();
  const onOpenPreview = vi.fn();
  const onOpenInWorkspace = vi.fn();
  render({
    view,
    onOpen,
    onOpenArtifact,
    onOpenFile,
    onOpenPreview,
    onOpenInWorkspace,
  });
  expect(container.querySelectorAll("button button")).toHaveLength(0);
  const row = container.querySelector("[data-launched-outputs]")!;
  expect(row.querySelectorAll("[data-output-file]")).toHaveLength(3);
  expect(row.querySelector("[data-output-more]")?.textContent).toBe("+2");
  act(() =>
    row.querySelector<HTMLButtonElement>('[data-output-artifact="artifact-1"]')!.click(),
  );
  expect(onOpenArtifact).toHaveBeenCalledWith("artifact-1");
  act(() => row.querySelector<HTMLButtonElement>("[data-output-preview]")!.click());
  expect(onOpenPreview).toHaveBeenCalledWith("http://127.0.0.1:5183/");
  act(() => row.querySelector<HTMLButtonElement>("[data-output-file]")!.click());
  expect(onOpenFile).toHaveBeenCalledWith("/repo/deck/a.tsx");
  act(() =>
    row.querySelector<HTMLButtonElement>("[data-output-open-session]")!.click(),
  );
  expect(onOpenInWorkspace).toHaveBeenCalledOnce();
  // None of the chips opened the card itself.
  expect(onOpen).not.toHaveBeenCalled();
});
