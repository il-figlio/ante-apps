// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  parallelController,
  type ParallelHost,
  type ParallelSessionInfo,
} from "../model/parallelController";
import { ParallelSidebarGroups } from "./ParallelSidebarGroups";

vi.mock("../../source-control/ui/workingTreeDiffSurface", () => ({
  WorkingTreeDiffSurface: () => null,
}));

let root: Root;
let container: HTMLDivElement;
const infos = new Map<string, ParallelSessionInfo>();
let ids = 0;
let submits = 0;
const respondApproval = vi.fn();

const host: ParallelHost = {
  createWorktree: async (_cwd, branch) => ({ path: `/wt/${branch}`, branch }),
  addSession: async () => {},
  // Members 1-2 start; the first synthesis is rejected with a reason.
  submit: () =>
    ++submits === 3
      ? { accepted: false, reason: "This chat is switching workspace." }
      : { accepted: true },
  stop: async () => {},
  archive: async () => {},
  reveal: async () => {},
  diffStats: async () => ({ files: 0, additions: 0, deletions: 0 }),
  removeCleanWorktree: async () => {},
  sessionInfo: (id) => infos.get(id),
  respondApproval,
  load: async () => null,
  save: async () => {},
  newId: () => `ui${++ids}`,
  now: () => new Date(2026, 10, 11).getTime(),
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  parallelController.bind(host);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  parallelController.bind(null);
  vi.unstubAllGlobals();
});

const button = (label: string) =>
  [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === label);

it("council card: Approve/Deny for a waiting member, reason, Retry synthesis and transcript links", async () => {
  const open = vi.fn();
  const group = await parallelController.start({
    prompt: "Pick a cache",
    projectCwd: "/ui-repo",
    harness: "claude",
    model: "opus",
    modelSettings: {},
    runtimeMode: "supervised",
    count: 2,
    kind: "council",
    council: { synthesizer: { harness: "claude", model: "opus", modelSettings: {} }, worktrees: false },
  });
  const [a, b] = group.members;
  infos.set(a.sessionId, { busy: true, hasReply: false, awaitingInput: true, pendingApproval: true });
  act(() => parallelController.observe());
  act(() =>
    root.render(createElement(ParallelSidebarGroups, { cwd: "/ui-repo", onOpenSession: open })),
  );
  expect(container.querySelector(`[data-parallel-awaiting="${a.sessionId}"]`)).not.toBeNull();
  // Nothing says what would run, so the card cannot approve it.
  expect(button("Approve")).toBeUndefined();
  const waiting = { busy: true, hasReply: false, awaitingInput: true, pendingApproval: true };
  const show = (command: string) => {
    infos.set(a.sessionId, { ...waiting, pendingRequest: { tool: "Bash", args: { command } } });
    act(() => root.render(createElement(ParallelSidebarGroups, { cwd: "/ui-repo", onOpenSession: open, key: command })));
  };
  show("npm test\n".repeat(9) + "rm -rf src");
  expect(button("Approve")).toBeUndefined();
  show("sed -n 1,5p a.txt\nrm -rf src");
  expect(container.querySelector("[data-approval-request]")!.textContent).toContain("rm -rf src");
  act(() => button("Approve")!.click());
  expect(respondApproval).toHaveBeenCalledWith(a.sessionId, "allow");
  act(() => button("Open")!.click());
  expect(open).toHaveBeenCalledWith(a.sessionId);

  for (const m of [a, b])
    infos.set(m.sessionId, { busy: false, hasReply: true, lastAssistantText: `answer ${m.n}` });
  await act(async () => {
    parallelController.observe();
    await vi.waitFor(() =>
      expect(parallelController.get(group.id)!.status).toBe("synthesized"),
    );
  });
  const card = container.querySelector(`[data-council-synthesis="${group.id}"]`)!;
  expect(card.textContent).toContain("This chat is switching workspace.");
  const transcripts = container.querySelector("[data-council-transcripts]")!;
  expect(transcripts.textContent).toContain("Member 1");
  act(() => (transcripts.querySelectorAll("button")[1] as HTMLButtonElement).click());
  expect(open).toHaveBeenCalledWith(b.sessionId);

  await act(async () => {
    button("Retry synthesis")!.click();
    await vi.waitFor(() =>
      expect(parallelController.get(group.id)!.council!.synthesis?.state).toBe("starting"),
    );
  });
  expect(button("Retry synthesis")).toBeUndefined();
});
