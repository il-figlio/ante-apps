// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CheckpointStatus } from "../model/checkpoint";
import {
  SessionReview,
  useSessionChangeTotals,
  type SessionChangeTotals,
} from "./SessionReview";
import { notifyGitChanged } from "../../../platform/tauri/fs";

const probes = vi.hoisted(() => ({
  status: vi.fn(),
  keep: vi.fn(),
  undo: vi.fn(),
}));
vi.mock("../model/checkpoint", () => ({
  sessionCheckpointStatus: probes.status,
  keepSessionChanges: probes.keep,
  undoSessionChanges: probes.undo,
  subscribeReviewChanged: (listener: (id: string) => void) => {
    const handle = (event: Event) =>
      listener((event as CustomEvent<string>).detail);
    window.addEventListener("test-review-changed", handle);
    return () => window.removeEventListener("test-review-changed", handle);
  },
}));
vi.mock("../../../platform/tauri/fs", () => ({
  basename: (path: string) => path.split("/").at(-1),
  subscribeGitChanged: (listener: () => void) => {
    window.addEventListener("test-git-changed", listener);
    return () => window.removeEventListener("test-git-changed", listener);
  },
  notifyGitChanged: () => window.dispatchEvent(new Event("test-git-changed")),
}));
vi.mock("../../files/model/fileWatch", () => ({
  invalidateWatchedFiles: vi.fn(),
}));
vi.mock("../../files/model/fileIndex", () => ({
  invalidateProjectFiles: vi.fn(),
}));
vi.mock("../../files/ui/FileTypeIcon", () => ({ FileTypeIcon: () => null }));

let container: HTMLDivElement;
let root: Root;
let testId = 0;
const sessionKey = (id = "s") => `${testId}:${id}`;
beforeEach(() => {
  testId++;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  probes.status.mockReset();
  probes.keep.mockReset();
  probes.undo.mockReset();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const status = (relative: string, undoable = true): CheckpointStatus => ({
  files: [
    {
      path: `/repo/${relative}`,
      relative,
      status: "modified",
      additions: 3,
      deletions: 1,
      exact: true,
      undoable,
    },
  ],
});

async function render(
  sessionId = "s",
  busy = false,
  editedPaths?: string[],
  enabled = true,
  cwd = "/repo",
) {
  await act(async () => {
    root.render(
      createElement(SessionReview, {
        sessionId: sessionKey(sessionId),
        cwd,
        busy,
        editedPaths,
        enabled,
        onOpenDiff: vi.fn(),
      }),
    );
  });
}

it("keeps exact recorded counts visible when shared work makes Undo unavailable", async () => {
  probes.status.mockResolvedValue(status("shared.ts", false));
  await render();
  expect(container.textContent).toContain("shared.ts");
  expect(container.textContent).toContain("+3");
  expect(container.textContent).toContain("-1");
  expect(container.textContent).not.toContain("Mixed changes");
  const undo = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === "Undo",
  )!;
  expect(undo.disabled).toBe(true);
  expect(
    [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Review",
    )!.disabled,
  ).toBe(false);
});

it("shows recording failures instead of implying there were no changes", async () => {
  probes.status.mockRejectedValue(
    new Error("Final checkpoint could not be captured"),
  );
  await render();
  expect(container.textContent).toContain("Couldn’t record changes");
  expect(container.textContent).toContain(
    "Final checkpoint could not be captured",
  );
  expect(container.querySelector("[data-session-review]")).toBeNull();
});

it("ignores a late load from a different session", async () => {
  let complete!: (status: CheckpointStatus) => void;
  probes.status.mockReturnValueOnce(
    new Promise<CheckpointStatus>((resolve) => {
      complete = resolve;
    }),
  );
  await render("old");
  probes.status.mockResolvedValue(status("current.ts"));
  await render("current");
  await act(async () => complete(status("old.ts")));
  expect(container.textContent).toContain("current.ts");
  expect(container.textContent).not.toContain("old.ts");
});

it("clears the previous session's files while the next session is loading", async () => {
  probes.status.mockResolvedValueOnce(status("old.ts"));
  await render("old");
  expect(container.textContent).toContain("old.ts");
  probes.status.mockReturnValue(new Promise(() => {}));
  await render("current");
  expect(container.textContent).toBe("");
});

it("hides the previous result during a live turn and clears it after a no-op turn", async () => {
  probes.status.mockResolvedValue(status("old.ts"));
  await render();
  await render("s", true);
  expect(container.textContent).toBe("");
  probes.status.mockResolvedValue({ files: [] });
  await render();
  expect(container.textContent).toBe("");
});

it("removes the card when a Git refresh reports that its files were committed", async () => {
  vi.useFakeTimers();
  probes.status.mockResolvedValue(status("committed.ts"));
  await render();
  expect(container.querySelector("[data-session-review]")).not.toBeNull();

  probes.status.mockResolvedValue({ files: [] });
  await act(async () => {
    notifyGitChanged();
    vi.advanceTimersByTime(200);
  });
  expect(probes.status).toHaveBeenCalledTimes(2);
  expect(container.querySelector("[data-session-review]")).toBeNull();
});

it("reloads with persisted edit evidence when the transcript becomes available", async () => {
  probes.status.mockResolvedValueOnce({ files: [] });
  await render();
  probes.status.mockResolvedValue(status("README.md", false));
  await render("s", false, ["README.md"]);
  expect(probes.status).toHaveBeenLastCalledWith(sessionKey(), "/repo", [
    "README.md",
  ]);
  expect(container.textContent).toContain("README.md");
  await render("s", false, ["README.md"]);
  expect(probes.status).toHaveBeenCalledTimes(2);
});

it("reuses the changes when switching away, returning, and refocusing the app", async () => {
  vi.useFakeTimers();
  probes.status.mockResolvedValue(status("cached.ts"));
  await render();
  await render("s", false, undefined, false);
  await render();
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
    document.dispatchEvent(new Event("visibilitychange"));
    vi.advanceTimersByTime(200);
  });
  expect(container.textContent).toContain("cached.ts");
  expect(probes.status).toHaveBeenCalledTimes(1);
});

it("reuses the changes after closing and reopening a session", async () => {
  probes.status.mockResolvedValue(status("reopened.ts"));
  await render();
  act(() => root.unmount());
  root = createRoot(container);
  await render();
  expect(container.textContent).toContain("reopened.ts");
  expect(probes.status).toHaveBeenCalledTimes(1);
});

it("caches an empty result and keeps separate results for different workspaces", async () => {
  probes.status.mockResolvedValueOnce({ files: [] });
  await render();
  probes.status.mockResolvedValue(status("elsewhere.ts"));
  await render("s", false, undefined, true, "/other");
  expect(container.textContent).toContain("elsewhere.ts");
  await render();
  expect(container.textContent).toBe("");
  expect(probes.status).toHaveBeenCalledTimes(2);
});

it("shares a pending request when a session closes and reopens before it finishes", async () => {
  let complete!: (status: CheckpointStatus) => void;
  probes.status.mockReturnValue(
    new Promise<CheckpointStatus>((resolve) => {
      complete = resolve;
    }),
  );
  await render();
  act(() => root.unmount());
  root = createRoot(container);
  await render();
  await act(async () => complete(status("pending.ts")));
  expect(container.textContent).toContain("pending.ts");
  expect(probes.status).toHaveBeenCalledTimes(1);
});

it("remembers Git changes while the session is closed and refreshes only when reopened", async () => {
  vi.useFakeTimers();
  probes.status.mockResolvedValue(status("committed.ts"));
  await render();
  act(() => root.unmount());
  probes.status.mockResolvedValue({ files: [] });
  await act(async () => {
    notifyGitChanged();
    vi.advanceTimersByTime(200);
  });
  expect(probes.status).toHaveBeenCalledTimes(1);
  root = createRoot(container);
  await render();
  expect(probes.status).toHaveBeenCalledTimes(2);
  expect(container.querySelector("[data-session-review]")).toBeNull();
});

it("ignores another thread's updates and defers a hidden live turn's refresh until it settles", async () => {
  vi.useFakeTimers();
  probes.status.mockResolvedValue(status("before.ts"));
  await render();
  await render("s", false, undefined, false);
  await act(async () => {
    window.dispatchEvent(
      new CustomEvent("test-review-changed", { detail: sessionKey("other") }),
    );
    vi.advanceTimersByTime(200);
  });
  await render();
  expect(probes.status).toHaveBeenCalledTimes(1);

  await render("s", true, undefined, false);
  probes.status.mockResolvedValue(status("continued.ts"));
  await act(async () => {
    window.dispatchEvent(
      new CustomEvent("test-review-changed", { detail: sessionKey() }),
    );
    notifyGitChanged();
    vi.advanceTimersByTime(200);
  });
  expect(probes.status).toHaveBeenCalledTimes(1);
  await render();
  expect(container.textContent).toContain("continued.ts");
  expect(probes.status).toHaveBeenCalledTimes(2);
});

it("does not let an older request restore committed files in the cache", async () => {
  vi.useFakeTimers();
  let complete!: (status: CheckpointStatus) => void;
  probes.status.mockReturnValueOnce(
    new Promise<CheckpointStatus>((resolve) => {
      complete = resolve;
    }),
  );
  await render();
  probes.status.mockResolvedValue({ files: [] });
  await act(async () => {
    notifyGitChanged();
    vi.advanceTimersByTime(200);
  });
  await act(async () => complete(status("committed.ts")));
  act(() => root.unmount());
  root = createRoot(container);
  await render();
  expect(container.textContent).toBe("");
  expect(probes.status).toHaveBeenCalledTimes(2);
});

it("updates the cache directly after Keep and reuses the cleared result on reopening", async () => {
  vi.useFakeTimers();
  probes.status.mockResolvedValue(status("kept.ts"));
  probes.keep.mockResolvedValue({ files: [] });
  await render();
  const keep = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === "Keep",
  )!;
  await act(async () => keep.click());
  await act(async () => vi.advanceTimersByTime(200));
  act(() => root.unmount());
  root = createRoot(container);
  await render();
  expect(container.textContent).toBe("");
  expect(probes.status).toHaveBeenCalledTimes(1);
});

it("keeps the card visible during a refresh and shares its cache with the change totals", async () => {
  vi.useFakeTimers();
  probes.status.mockResolvedValue(status("before.ts"));
  await render();
  let complete!: (status: CheckpointStatus) => void;
  probes.status.mockReturnValue(
    new Promise<CheckpointStatus>((resolve) => {
      complete = resolve;
    }),
  );
  await act(async () => {
    window.dispatchEvent(
      new CustomEvent("test-review-changed", { detail: sessionKey() }),
    );
    vi.advanceTimersByTime(200);
  });
  expect(container.textContent).toContain("before.ts");
  await act(async () => complete(status("after.ts")));
  act(() => root.unmount());
  root = createRoot(container);
  let totals: SessionChangeTotals | null = null;
  function Totals() {
    totals = useSessionChangeTotals(sessionKey(), "/repo");
    return null;
  }
  await act(async () => root.render(createElement(Totals)));
  expect(totals).toEqual({ files: 1, additions: 3, deletions: 1 });
  expect(probes.status).toHaveBeenCalledTimes(2);
});

it("keeps the settled change totals while a turn runs", async () => {
  probes.status.mockResolvedValue(status("before.ts"));
  let totals: SessionChangeTotals | null = null;
  function Totals({ busy }: { busy: boolean }) {
    totals = useSessionChangeTotals(sessionKey(), "/repo", { busy });
    return null;
  }
  await act(async () => root.render(createElement(Totals, { busy: false })));
  expect(totals).toEqual({ files: 1, additions: 3, deletions: 1 });
  await act(async () => root.render(createElement(Totals, { busy: true })));
  expect(totals).toEqual({ files: 1, additions: 3, deletions: 1 });
  probes.status.mockResolvedValue({ files: [] });
  await act(async () => root.render(createElement(Totals, { busy: false })));
  expect(totals).toBeNull();
});

it("undoes a turn only after a question that names every file and marks what no agent edit covers", async () => {
  const [file] = status("agent.ts").files;
  probes.status.mockResolvedValue({
    files: [{ ...file, recorded: true }, { ...file, relative: "mine.ts", path: "/repo/mine.ts", recorded: false }],
  });
  probes.undo.mockResolvedValue({ files: [] });
  await render();
  const press = async (label: string | RegExp) => {
    const button = [...document.body.querySelectorAll("button")].reverse().find((one) =>
      typeof label === "string" ? one.textContent === label : label.test(one.textContent ?? ""),
    )!;
    await act(async () => button.click());
  };
  const question = () => document.body.querySelector('[role="dialog"]');
  await press("Undo");
  expect(probes.undo).not.toHaveBeenCalled();
  const lines = [...question()!.querySelectorAll("li")].map((line) => line.textContent!.trim());
  expect(lines).toEqual(["agent.ts", "mine.ts · maybe yours"]);
  await press("Cancel");
  expect(question()).toBeNull();
  expect(probes.undo).not.toHaveBeenCalled();
  await press("Undo");
  await press(/^Undo 2 files/);
  expect(probes.undo).toHaveBeenCalledOnce();
});

it("says why Undo is not offered for a file that may be older, and what a refused undo did", async () => {
  const [file] = status("a.ts").files;
  probes.status.mockResolvedValue({ files: [file, { ...file, relative: ".env", undoable: false, why: "it may have been there before." }] });
  await render("older");
  const undo = () => [...container.querySelectorAll("button")].find((button) => button.textContent === "Undo")!;
  // The rest can be undone, and the question names what stays.
  expect(container.textContent).toContain("Undo leaves .env: it may have been there before.");
  await act(async () => undo().click());
  expect(document.body.querySelector("[data-undo-leaves]")!.textContent).toBe("This file stays as it is:.env: it may have been there before.");
  expect(document.body.textContent).toContain("Undo 1 file");
  await act(async () => [...document.body.querySelectorAll("button")].find((button) => button.textContent === "Cancel")!.click());

  probes.status.mockResolvedValue({ files: [{ ...file, relative: ".env", undoable: false, why: "it may have been there before." }] });
  await render("only older");
  expect(undo().disabled).toBe(true);
  expect(container.textContent).toContain("Undo is not offered because of .env: it may have been there before.");

  probes.status.mockResolvedValue({ files: [file] });
  probes.undo.mockRejectedValue("Not undone: a.ts (it changed meanwhile). Undone: b.ts.");
  await render("refused");
  await act(async () => undo().click());
  const confirm = [...document.body.querySelectorAll("button")].find((button) => /^Undo 1 file/.test(button.textContent ?? ""))!;
  await act(async () => confirm.click());
  expect(container.querySelector('[role="alert"]')?.textContent).toBe("Not undone: a.ts (it changed meanwhile). Undone: b.ts.");
});

it("says which files Undo moved to the Trash, also when the card has no file left", async () => {
  const [file] = status("a.ipynb").files;
  probes.status.mockResolvedValue({ files: [file] });
  probes.undo.mockImplementation(async () => {
    probes.status.mockResolvedValue({ files: [] });
    return { files: [], trashed: ["a.ipynb"] };
  });
  await render("trash");
  const press = async (label: RegExp) =>
    act(async () => [...document.body.querySelectorAll("button")].find((button) => label.test(button.textContent ?? ""))!.click());
  await press(/^Undo$/);
  await press(/^Undo 1 file/);
  expect(container.querySelector('[role="status"]')?.textContent).toContain("a.ipynb is in the Trash.");
  await render("another session");
  expect(container.textContent).not.toContain("Trash");
});
