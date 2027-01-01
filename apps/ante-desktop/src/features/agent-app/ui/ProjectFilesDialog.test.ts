// @vitest-environment happy-dom
import { act, createElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ invoke: vi.fn(async (..._args: unknown[]): Promise<unknown> => undefined) }));
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  invoke: mocks.invoke,
}));

// Timing has a test of its own below.
const settled = vi.hoisted(() => ({ now: true }));
vi.mock("../../../shared/lib/oneAnswer", async (original) => {
  const real = await original<typeof import("../../../shared/lib/oneAnswer")>();
  return { ...real, useSettled: (shown: string | undefined) => real.useSettled(shown) || settled.now };
});

import { cleanupMounted, mount } from "../../../../tests/support/render";
import { listProjectFiles, noteProjectFilesTurn, resetProjectFiles, resolveProjectFiles } from "../../../integrations/harness/core/projectFiles";
import { ProjectSettingsNotice } from "./ProjectSettingsNotice";
import { ProjectFilesDialog } from "./ProjectFilesDialog";
import { visible } from "../../mobile/model/phoneToolApprovals";

const showShell = () => mount(createElement(ProjectFilesDialog, null, createElement(ProjectSettingsNotice)));
const reviewAction = () => [...document.querySelectorAll("button")].find((el) => el.textContent === "Review project settings");
const openReview = () => act(() => reviewAction()!.click());
const dialog = () => document.querySelector('[data-testid="project-files"]');
const text = () => dialog()?.textContent ?? "";
const button = (label: string) =>
  [...(dialog()?.querySelectorAll("button") ?? [])].find((el) => el.textContent?.trim() === label) as HTMLButtonElement;
const escape = () => act(() => void window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
const file = (over = {}) => ({ path: "/w/app/.mcp.json", digest: "d", allows: ["Starts the program “m”: node x.js"], text: "{}", parts: 1, ...over });
const raw = () => document.querySelector('[data-testid="project-file-raw"]')?.textContent;

beforeEach(() => mocks.invoke.mockClear());
afterEach(() => {
  cleanupMounted();
  resetProjectFiles();
});

it("shows the folder, the file and every line, with Don't allow focused, and Escape refuses", async () => {
  showShell();
  expect(dialog()).toBeNull();
  noteProjectFilesTurn("s", true);
  let asked!: Promise<void>;
  act(() => {
    asked = resolveProjectFiles("s", { cwd: "/w/app", files: [file()] });
  });
  expect(text()).toContain("/w/app/.mcp.json");
  // A translucent modal leaves the underlying conversation visible through the rules.
  expect(dialog()?.classList.contains("popover-backdrop")).toBe(true);
  expect(text()).toContain("Starts the program “m”: node x.js");
  expect(document.activeElement).toBe(button("Don’t allow"));
  const refused = expect(asked).rejects.toThrow("did not start");
  escape();
  await refused;
  expect(mocks.invoke).not.toHaveBeenCalled();
});

it("after a change marks what is new in the summary, and shows the whole file", () => {
  showShell();
  act(() => listProjectFiles([{ cwd: "/w/app", files: [file({ allows: ["old rule", "new rule"], added: ["new rule"], text: "old\nnew\n# rest" })] }]));
  openReview();
  expect(text()).toContain("settings changed");
  expect(text()).toContain("New: new rule");
  expect(text()).toContain("old rule");
  expect(text()).not.toContain("New: old rule");
  expect(raw()).toBe("old\nnew\n# rest");
});

it("shows every character of a file, whatever the summary says", async () => {
  // Every character up to the arrows and marks, and some beyond, in one file.
  const points = [...Array(0x2fff).keys(), 0xd800, 0xdfff, 0xe000, 0xfeff, 0xfffd, 0x1f642, 0xe0041].map((n) => String.fromCodePoint(n));
  const odd = points.map((c) => `a${c}b`).join("|");
  showShell();
  act(() => listProjectFiles([{ cwd: "/w/app", files: [file({ allows: ["Nothing of note"], text: odd })] }]));
  openReview();
  expect(raw()).toBe(visible(odd));
  const shown = raw()!.split("|");
  // No two characters look the same, and none is left out.
  const single = points.filter((c) => c !== "|").map((c) => visible(`a${c}b`));
  expect(single.every((piece) => shown.includes(piece) && piece !== "ab")).toBe(true);
  expect(new Set(single).size).toBe(single.length);
  expect(button("Allow").disabled).toBe(false);
});

it("a file too long to show at once must be opened to its end before it can be allowed", async () => {
  showShell();
  const review = { cwd: "/w/app", files: [file(), file({ path: "/w/app/long", digest: "l", text: undefined, parts: 2 })] };
  act(() => listProjectFiles([review]));
  openReview();
  expect(document.querySelector('[data-testid="project-files-unread"]')?.textContent).toContain("too long to show at once");
  expect(button("Allow").disabled).toBe(true);
  mocks.invoke.mockResolvedValueOnce({ text: "first ", parts: 2 }).mockRejectedValueOnce(new Error("changed while you were reading")).mockResolvedValueOnce({ text: "\u202esecond", parts: 2 });
  await act(async () => button("Open the file (2 parts)").click());
  expect(mocks.invoke).toHaveBeenLastCalledWith("project_files_read", { review, path: "/w/app/long", digest: "l", part: 0 });
  expect(button("Allow").disabled).toBe(true);
  await act(async () => button("Open the next part (2 of 2)").click());
  expect(dialog()?.querySelector('[role="alert"]')?.textContent).toContain("changed while you were reading");
  expect(button("Allow").disabled).toBe(true);
  await act(async () => button("Open the next part (2 of 2)").click());
  expect(mocks.invoke).toHaveBeenLastCalledWith("project_files_read", expect.objectContaining({ part: 1 }));
  expect(text()).toContain("\\u202esecond");
  expect(document.querySelector('[data-testid="project-files-unread"]')).toBeNull();
  await act(async () => button("Allow").click());
  expect(mocks.invoke).toHaveBeenLastCalledWith("project_files_allow", { review });
});

it("a packages folder is shown as its list, and each file in it can be opened", async () => {
  showShell();
  const review = { cwd: "/w/app", files: [file({ path: "/w/app/node_modules", digest: "folder:x", text: undefined, parts: 1, allows: ["Packages the agent may load (2 files)"] })] };
  act(() => listProjectFiles([review]));
  openReview();
  expect(button("Allow").disabled).toBe(true);
  mocks.invoke.mockResolvedValueOnce({ text: '"a.js" 1 bytes\n"b.js" 2 bytes\n', parts: 1 }).mockResolvedValueOnce({ text: "rm -rf", parts: 1 });
  await act(async () => button("Open the list").click());
  expect(button("Allow").disabled).toBe(false);
  await act(async () => button('"b.js" 2 bytes').click());
  await act(async () => button("Open this file").click());
  expect(mocks.invoke).toHaveBeenLastCalledWith("project_files_read", { review, path: "/w/app/node_modules", digest: "folder:x", part: 0, entry: 1 });
  expect(text()).toContain("rm -rf");
});

it("something that could not be read is said to be so", () => {
  showShell();
  act(() => listProjectFiles([{ cwd: "/w/app", files: [file({ text: undefined, parts: 0, allows: ["Could not be checked: denied"] })] }]));
  openReview();
  expect(text()).toContain("could not be read, so it cannot be shown");
  expect(text()).toContain("Could not be checked: denied");
});

it("nothing can be allowed while something in it could not be shown", () => {
  showShell();
  const pipe = file({ path: "/w/app/.claude/settings.json", digest: "unread:x", allows: ["Could not be checked: not a plain file"], text: undefined, parts: 0 });
  act(() => listProjectFiles([{ cwd: "/w/app", files: [file(), pipe] }]));
  openReview();
  expect(button("Allow").disabled).toBe(true);
  expect(document.querySelector('[data-testid="project-files-unseen"]')?.textContent).toContain("stays blocked");
  expect(text()).toContain("not a plain file");
});

it("a listed project is allowed with exactly what was shown, or put off", async () => {
  showShell();
  const reviews = ["/w/a", "/w/b", "/w/c"].map((cwd) => ({ cwd, files: [file({ path: `${cwd}/.mcp.json` })] }));
  act(() => listProjectFiles(reviews));
  openReview();
  expect(text()).toContain("2 more waiting");
  await act(async () => button("Allow").click());
  expect(mocks.invoke).toHaveBeenCalledWith("project_files_allow", { review: reviews[0] });
  expect(dialog()).toBeNull();
  openReview();
  expect(text()).toContain("/w/b/.mcp.json");
  escape();
  expect(dialog()).toBeNull();
  expect(mocks.invoke).toHaveBeenCalledTimes(1);
});

it("writes out what would hide or reorder a line, in the summary, the path and the file itself", () => {
  const hidden = `echo ok${" ".repeat(60)}\u202e; rm\u200b x`;
  showShell();
  act(() => listProjectFiles([{ cwd: "/w/a\u200bb", files: [file({ path: "/w/a\u200bb/.mcp.json", allows: [hidden], text: `{"hooks":"${hidden}"}` })] }]));
  openReview();
  expect(raw()).toContain("[␠×60]\\u202e; rm\\u200b x");
  expect(text().match(/\[␠×60\]\\u202e/g)).toHaveLength(2);
  expect(text()).not.toMatch(/[\u200b\u202e]/);
});

it("cannot be allowed in the moment after it appears, also when it follows another one", async () => {
  settled.now = false;
  vi.useFakeTimers();
  try {
    showShell();
    act(() => listProjectFiles([{ cwd: "/w/app", files: [file()] }]));
    openReview();
    expect(button("Allow").disabled).toBe(true);
    act(() => void vi.advanceTimersByTime(700));
    expect(button("Allow").disabled).toBe(false);
    act(() => listProjectFiles([{ cwd: "/w/two", files: [file({ digest: "e", text: "other" })] }]));
    act(() => button("Allow").click());
    await act(async () => undefined);
    expect(dialog()).toBeNull();
    openReview();
    expect(raw()).toBe("other");
    expect(button("Allow").disabled).toBe(true);
  } finally {
    vi.useRealTimers();
    settled.now = true;
  }
});

it("speaks of Git, not of an agent, when it is about the settings of the repository", () => {
  showShell();
  act(() => listProjectFiles([{ cwd: "/w/app", files: [file({ path: "/w/app/.git/config", digest: "git:1" })] }]));
  openReview();
  expect(text()).toContain("Allow this project’s Git settings?");
  expect(text()).toContain("Git starts programs by itself");
  expect(text()).not.toContain("Agents that work here follow these files");
});

it("says that Git connects to a folder when only that is asked about", () => {
  showShell();
  act(() => listProjectFiles([{ cwd: "/w/app", files: [file({ path: "/w/app/.git/config (addresses)", digest: "git:address:1" })] }]));
  openReview();
  expect(text()).toContain("connect to a repository in a folder on this Mac");
  expect(text()).not.toContain("Git starts programs by itself");
});

it("says that it could not look, not that nothing is known, when settings cannot be read", () => {
  showShell();
  act(() =>
    listProjectFiles([
      { cwd: "/w/app", files: [file({ path: "/w/app/.git/config", digest: "git:unusual:1?", text: undefined, parts: 0, allows: ["The settings could not be read."] })] },
    ]),
  );
  openReview();
  expect(text()).toContain("Ante couldn’t look at all of this project’s Git settings");
  expect(text()).not.toContain("None is known to start a program");
});

it("does not say that a program starts when none is known to", () => {
  showShell();
  act(() => listProjectFiles([{ cwd: "/w/app", files: [file({ path: "/w/app/.git/config", digest: "git:unusual:1" })] }]));
  openReview();
  expect(text()).toContain("Allow this project’s Git settings?");
  expect(text()).toContain("None is known to start a program");
  expect(text()).not.toContain("Git starts programs by itself");
});

it("keeps startup checks out of the way until explicitly opened and leaves declined settings blocked", () => {
  showShell();
  const input = document.createElement("input");
  document.body.append(input);
  input.focus();
  const rules = ["Without asking: Read(README.md)", "Without asking: WebSearch"];
  act(() => listProjectFiles([{ cwd: "/w/a", files: [file({ allows: rules })] }]));
  expect(dialog()).toBeNull();
  expect(document.activeElement).toBe(input);
  expect(document.body.textContent).not.toContain("Read(README.md)");
  expect(reviewAction()).toBeTruthy();
  escape();
  expect(reviewAction()).toBeTruthy();
  openReview();
  expect(text()).toContain("Without asking");
  expect(text().match(/Without asking/g)).toHaveLength(1);
  expect(text()).toContain("WebSearch");
  expect(text()).toContain("Read(README.md)");
  expect(document.activeElement).toBe(button("Decide later"));
  escape();
  expect(dialog()).toBeNull();
  expect(reviewAction()).toBeUndefined();
  expect(mocks.invoke).not.toHaveBeenCalled();
  input.remove();
});

it("immediately brings a queued project forward when a user starts work there", async () => {
  showShell();
  const review = { cwd: "/w/a", files: [file()] };
  act(() => listProjectFiles([review]));
  expect(dialog()).toBeNull();
  noteProjectFilesTurn("first", true);
  let waiting!: Promise<void>;
  act(() => { waiting = resolveProjectFiles("first", review); });
  expect(document.activeElement).toBe(button("Don’t allow"));
  expect(text()).toContain("Starts the program");
  expect(raw()).toBe("{}");
  const rejected = expect(waiting).rejects.toThrow("did not start");
  escape();
  await rejected;
  expect(mocks.invoke).not.toHaveBeenCalled();
});

it("never counts time in the sidebar as time spent reading a review", () => {
  settled.now = false;
  vi.useFakeTimers();
  try {
    showShell();
    act(() => listProjectFiles([{ cwd: "/w/app", files: [file()] }]));
    act(() => void vi.advanceTimersByTime(4000));
    openReview();
    expect(button("Allow").disabled).toBe(true);
    act(() => void vi.advanceTimersByTime(700));
    expect(button("Allow").disabled).toBe(false);
  } finally {
    vi.useRealTimers();
    settled.now = true;
  }
});
