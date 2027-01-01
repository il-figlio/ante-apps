import { act, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { closeHost, openHost, resetHostLeasesForTests } from "@/features/connection/hostWrites";
import { useProjectChanges } from "@/features/connection/useProjectChanges";
import { useProjectGit } from "@/features/connection/useProjectGit";
import { useProjectWorktrees } from "@/features/connection/useProjectWorktrees";
import { useSessionPages } from "@/features/sessions/useSessionPages";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// Synthetic desktops, projects and answers only.
const A = "a".repeat(64);
const B = "b".repeat(64);

const mocks = vi.hoisted(() => ({
  desktop: "",
  /** The methods the host lists; undefined is a host that lists none, as Ante Desktop does. */
  methods: undefined as string[] | undefined,
  asked: [] as string[],
  /** Answers by `${desktop} ${method} ${projectId}`; anything else never answers. */
  answers: new Map<string, unknown>(),
  /** Answers held back until a test settles them, by the same key. */
  pending: new Map<string, { promise: Promise<unknown>; resolve: (value: unknown) => void }>(),
}));
vi.mock("react-native", () => ({ AppState: { currentState: "active" } }));
vi.mock("@/features/connection/ConnectionProvider", () => {
  const command = (method: string, params: { projectId: string }) => {
    mocks.asked.push(method);
    const key = `${mocks.desktop} ${method} ${params.projectId}`;
    const answer = mocks.answers.get(key);
    if (answer !== undefined) return Promise.resolve(answer);
    return mocks.pending.get(key)?.promise ?? new Promise(() => {});
  };
  return {
    useConnection: () => ({
      command, pairing: { desktop: { fingerprint: mocks.desktop } }, catalog: { supportedMethods: mocks.methods },
    }),
  };
});
vi.mock("@/features/workspace/WorkspaceProvider", () => {
  const listSessions = (projectId: string, _query: string, offset: number) => {
    const key = `${mocks.desktop} sessions@${offset} ${projectId}`;
    const answer = mocks.answers.get(key);
    if (answer !== undefined) return Promise.resolve(answer);
    return mocks.pending.get(key)?.promise ?? new Promise(() => {});
  };
  const durable = () => Promise.reject(new Error("not in these tests"));
  return { useWorkspace: () => ({ listSessions, durable }) };
});

type Seen = { branch?: string; worktrees: string[]; loaded: boolean };
let root: ReturnType<typeof createRoot>;
let seen: Seen[] = [];
function Probe({ projectId }: { projectId: string }) {
  const changes = useProjectChanges(projectId, true);
  const worktrees = useProjectWorktrees(projectId);
  const shown = {
    branch: changes.result?.branch,
    worktrees: worktrees.worktrees.map((w) => w.path),
    loaded: worktrees.loaded,
  };
  // What each committed render showed; a render React throws away to reset state never reaches the screen.
  useLayoutEffect(() => {
    seen.push(shown);
  });
  return null;
}
const render = (projectId: string) => act(async () => root.render(<Probe projectId={projectId} />));
const last = () => seen[seen.length - 1];

function answer(desktop: string, projectId: string, branch: string) {
  mocks.answers.set(`${desktop} project.changes ${projectId}`, { branch, files: [] });
  mocks.answers.set(`${desktop} project.worktrees ${projectId}`, {
    worktrees: [{ path: `/wt/${branch}` }],
  });
}

beforeEach(() => {
  resetHostLeasesForTests();
  mocks.answers.clear();
  mocks.pending.clear();
  seen = [];
  root = createRoot(document.createElement("div"));
});
afterEach(() => {
  act(() => root.unmount());
});

it("never shows another desktop's reads for the same project id", async () => {
  mocks.desktop = A;
  answer(A, "p-same", "a-main");
  await render("p-same");
  expect(last()).toEqual({ branch: "a-main", worktrees: ["/wt/a-main"], loaded: true });
  act(() => root.unmount());

  // Desktop B, whose project sits at the same path, hasn't answered yet.
  mocks.desktop = B;
  seen = [];
  root = createRoot(document.createElement("div"));
  await render("p-same");
  expect(seen.every((s) => s.branch === undefined && !s.loaded)).toBe(true);
});

it("drops the last project's reads when switched to another in place", async () => {
  mocks.desktop = A;
  answer(A, "p-one", "one");
  await render("p-one");
  expect(last()).toEqual({ branch: "one", worktrees: ["/wt/one"], loaded: true });

  // p-two hasn't answered: nothing of p-one's may show meanwhile.
  seen = [];
  await render("p-two");
  expect(seen.every((s) => s.branch === undefined && s.worktrees.length === 0 && !s.loaded)).toBe(true);
});

it("forgets a desktop's reads when it is closed", async () => {
  mocks.desktop = A;
  answer(A, "p-closed", "kept");
  await render("p-closed");
  act(() => root.unmount());
  await closeHost(A);

  mocks.answers.clear();
  seen = [];
  root = createRoot(document.createElement("div"));
  await render("p-closed");
  expect(seen.every((s) => s.branch === undefined && !s.loaded)).toBe(true);
});

/** Holds back `${desktop} ${method} ${projectId}`'s answer; settle it with the returned function. */
function hold(key: string) {
  let resolve!: (value: unknown) => void;
  const promise = new Promise<unknown>((done) => (resolve = done));
  mocks.pending.set(key, { promise, resolve });
  return (value: unknown) => act(async () => resolve(value));
}

/** What one hook shows for a project: something once it has a read to show, else nothing. */
const hooks = {
  changes: (projectId: string) => useProjectChanges(projectId, true).result?.branch,
  git: (projectId: string) => useProjectGit(projectId, true).status?.branch,
  worktrees: (projectId: string) => {
    const { worktrees, loaded } = useProjectWorktrees(projectId);
    return loaded ? worktrees.map((w) => w.path).join(",") : undefined;
  },
};
const reads = {
  changes: ["project.changes", { branch: "forgotten", files: [] }],
  git: ["project.git", { branch: "forgotten" }],
  worktrees: ["project.worktrees", { worktrees: [{ path: "/wt/forgotten" }] }],
} as const;

let shown: unknown[] = [];
function One({ hook, projectId }: { hook: keyof typeof hooks; projectId: string }) {
  const value = hooks[hook](projectId);
  useLayoutEffect(() => {
    shown.push(value);
  });
  return null;
}

describe.each(["changes", "git", "worktrees"] as const)(
  "a %s read the desktop's close overtook",
  (hook) => {
    const [method, value] = reads[hook];
    it.each([
      ["still mounted", false],
      ["unmounted", true],
    ])("isn't kept once it lands (%s)", async (_, unmount) => {
      mocks.desktop = A;
      const settle = hold(`${A} ${method} p-late-${hook}`);
      await act(async () => root.render(<One hook={hook} projectId={`p-late-${hook}`} />));
      if (unmount) act(() => root.unmount());
      // Forget (or Disconnect) runs while the read is out, then the read lands.
      await act(() => closeHost(A));
      await settle(value);
      if (!unmount) act(() => root.unmount());

      // Paired with the same desktop again: nothing of the old read until a fresh one answers.
      openHost(A);
      mocks.pending.clear();
      shown = [];
      root = createRoot(document.createElement("div"));
      await act(async () => root.render(<One hook={hook} projectId={`p-late-${hook}`} />));
      expect(shown.length).toBeGreaterThan(0);
      expect(shown.every((s) => s === undefined)).toBe(true);
    });
  },
);

function Sessions({ projectId, onPages }: { projectId: string; onPages?: (pages: ReturnType<typeof useSessionPages>) => void }) {
  const pages = useSessionPages(projectId, "", true);
  onPages?.(pages);
  useLayoutEffect(() => {
    shown.push(pages?.sessions.map((s) => s.id));
  });
  return null;
}
const session = (id: string) => ({ id, title: id, model: "m", branch: "b" });

/** Remounts the session list after the desktop is paired again; it must show nothing until a fresh read. */
async function expectNoSessionsAfterRepair(projectId: string) {
  act(() => root.unmount());
  openHost(A);
  mocks.pending.clear();
  mocks.answers.clear();
  shown = [];
  root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Sessions projectId={projectId} />));
  expect(shown.length).toBeGreaterThan(0);
  expect(shown.every((s) => s === undefined)).toBe(true);
}

it("doesn't keep a session page whose first read the desktop's close overtook", async () => {
  mocks.desktop = A;
  const settle = hold(`${A} sessions@0 p-late-sessions`);
  await act(async () => root.render(<Sessions projectId="p-late-sessions" />));
  await act(() => new Promise((done) => setTimeout(done, 0))); // the first page is asked for after a tick
  await act(() => closeHost(A));
  await settle({ sessions: [session("s-forgotten")], hasMore: false });
  await expectNoSessionsAfterRepair("p-late-sessions");
});

it("doesn't keep a further session page whose read the desktop's close overtook", async () => {
  mocks.desktop = A;
  mocks.answers.set(`${A} sessions@0 p-late-more`, { sessions: [session("s-1")], hasMore: true });
  const settle = hold(`${A} sessions@1 p-late-more`);
  let pages: ReturnType<typeof useSessionPages> = null;
  await act(async () => root.render(<Sessions projectId="p-late-more" onPages={(p) => (pages = p)} />));
  await act(() => new Promise((done) => setTimeout(done, 0)));
  expect(pages!.sessions.map((s) => s.id)).toEqual(["s-1"]);
  act(() => pages!.loadMore());
  await act(() => closeHost(A));
  await settle({ sessions: [session("s-2")], hasMore: false });
  await expectNoSessionsAfterRepair("p-late-more");
});

it("never asks a host for changes or Git status it says it does not serve", async () => {
  const asked: { changes: string | null; git: string | null }[] = [];
  function Both() {
    const changes = useProjectChanges("p", true);
    const git = useProjectGit("p", true);
    useLayoutEffect(() => void asked.push({ changes: changes.error, git: git.error }));
    return null;
  }
  mocks.desktop = A;
  mocks.asked = [];
  mocks.methods = ["workspace.list"];
  const container = document.createElement("div");
  const own = createRoot(container);
  try {
    await act(async () => own.render(<Both />));
    expect(mocks.asked).toEqual([]);
    expect(asked.at(-1)).toEqual({
      changes: "This host doesn’t show changes.",
      git: "This host doesn’t offer Git actions.",
    });
    mocks.methods = undefined;
    await act(async () => own.render(<Both key="again" />));
    expect(mocks.asked).toEqual(["project.changes", "project.git"]);
  } finally {
    act(() => own.unmount());
    mocks.methods = undefined;
  }
});
