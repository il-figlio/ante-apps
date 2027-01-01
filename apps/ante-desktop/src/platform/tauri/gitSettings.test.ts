import { readFileSync } from "node:fs";
import { beforeEach, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
import { answerProjectFiles, resetProjectFiles, subscribeProjectFiles, type ProjectFilesQuestion } from "../../integrations/harness/core/projectFiles";
import { gitCommit, gitDiffIndex, gitStageAll, gitStageFile, gitUnstageAll, gitUnstageFile } from "./fs";
import { GIT_ACTIONS, invokeGit } from "./gitSettings";

const refusal = (digest = "git:1") =>
  `PROJECT_FILES:${JSON.stringify({ cwd: "/w/shop", files: [{ path: "/w/shop/.git/config", digest, allows: ["x"], text: "filter.x.clean = secret-tool", parts: 1 }] })}`;
let shown: readonly ProjectFilesQuestion[] = [];
let answers: boolean[] = [];
const watch = () =>
  subscribeProjectFiles((list) => {
    shown = list;
    const answer = list.length && answers.length ? answers.shift() : undefined;
    if (answer !== undefined) queueMicrotask(() => void answerProjectFiles(list[0].id, answer));
  });
/** What Rust answers to the action, in order. */
const rust = (...results: (string | null)[]) =>
  invoke.mockImplementation(async (command: string) => {
    if (command === "project_files_allow") return;
    const next = results.shift();
    if (next) throw next;
    return "done";
  });
const calls = (command: string) => invoke.mock.calls.filter(([name]) => name === command).length;

beforeEach(() => {
  resetProjectFiles();
  invoke.mockReset();
  shown = [];
  answers = [];
});

it("asks about a refused action, and does it once more after a Yes", async () => {
  rust(refusal(), null);
  watch();
  answers = [true];
  await gitCommit("/w/shop", "message");
  expect([calls("git_commit"), calls("project_files_allow")]).toEqual([2, 1]);
});

it("does nothing after a No, and says so without the settings themselves", async () => {
  rust(refusal());
  watch();
  answers = [false];
  const error = await gitCommit("/w/shop", "message").then(() => "", (cause: Error) => cause.message);
  expect(error).toMatch(/^Nothing was done, because you did not allow the Git settings in “shop”\./);
  expect(calls("git_commit")).toBe(1);
});

it("asks once more when they changed after the Yes, and then stops", async () => {
  rust(refusal("git:1"), refusal("git:2"), refusal("git:3"));
  watch();
  answers = [true, true, true];
  const error = await gitCommit("/w/shop", "message").then(() => "", (cause: Error) => cause.message);
  expect([calls("git_commit"), calls("project_files_allow")]).toEqual([3, 2]);
  expect(error).toContain("that nobody has allowed yet");
  expect(error).not.toContain("secret-tool");
});

it("stops at once when nobody is there, and leaves the question for the person", async () => {
  rust(refusal());
  watch();
  await expect(invokeGit("git_worktree_create", {}, false)).rejects.toThrow("Nothing was done. Nobody has allowed the Git settings in “shop” yet");
  expect(shown).toHaveLength(1);
  expect(shown[0].later).toBe(true);
});

it("a press on the phone does not wait for an answer on the Mac", async () => {
  watch();
  for (const press of [() => gitStageFile("/w/shop", "a", false), () => gitUnstageFile("/w/shop", "a", false), () => gitStageAll("/w/shop", false), () => gitUnstageAll("/w/shop", false), () => gitCommit("/w/shop", "m", false, undefined, undefined, false)]) {
    rust(refusal());
    await expect(press()).rejects.toThrow("after you allow them, run this again");
  }
  const phone = readFileSync("src/features/mobile/model/mobileWorkspace.ts", "utf8");
  expect(phone.match(/await (?:run|gitStageAll|gitUnstageAll|gitCommit)\(cwd[^;]*, false\);/g)).toHaveLength(5);
});

it("opens no question for what loads by itself", async () => {
  rust(refusal(), refusal());
  watch();
  await expect(gitDiffIndex("/w/shop")).rejects.toThrow("that nobody has allowed yet");
  await expect(invokeGit("cleanup_local", {})).rejects.toThrow("that nobody has allowed yet");
  expect(shown).toEqual([]);
});

it("every action named here is a command of the app", () => {
  const lib = readFileSync("src-tauri/src/lib.rs", "utf8");
  for (const command of GIT_ACTIONS) expect(lib, command).toMatch(new RegExp(`\\b${command}\\b`));
});

it("the full diff of a pull request asks where Git goes, and is loaded after a Yes", async () => {
  const { githubPrDiff } = await import("../../features/inbox/model/githubTasks");
  answers = [true];
  watch();
  rust(refusal("goes:1"), null);
  await expect(githubPrDiff("/w/shop", "acme/shop", 7, { fullContext: true })).resolves.toBe("done");
  expect(calls("git_github_pr_diff")).toBe(2);
  expect(calls("project_files_allow")).toBe(1);
});
