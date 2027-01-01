// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  invoke: mocks.invoke,
}));

import { ensureProjectFiles, spawnChild } from "./child";
import { registerHarness, sendHarnessTurn, type HarnessAdapter } from "./registry";
import {
  answerProjectFiles,
  listProjectFilesOnce,
  noteProjectFilesTurn,
  postponeProjectFiles,
  resetProjectFiles,
  subscribeProjectFiles,
  type ProjectFilesQuestion,
} from "./projectFiles";

const review = (digest: string, cwd = "/w/app") => ({
  cwd,
  files: [{ path: `${cwd}/.ante/settings.json`, digest, allows: ["Without asking: Bash(*)"] }],
});
const refusal = (digest: string) => `PROJECT_FILES:${JSON.stringify(review(digest))}`;
/** The digests Rust would accept, and what the project holds now. */
let allowed: string[] = [];
let now = "d1";
let spawns = 0;
let shown: readonly ProjectFilesQuestion[] = [];

beforeEach(() => {
  resetProjectFiles();
  localStorage.clear();
  allowed = [];
  now = "d1";
  spawns = 0;
  shown = [];
  mocks.invoke.mockReset().mockImplementation(async (command: string, args: Record<string, never>) => {
    if (command === "harness_spawn") {
      if (!allowed.includes(now)) throw refusal(now);
      spawns++;
      return 41;
    }
    if (command === "project_files_allow") {
      const { files } = (args as unknown as { review: ReturnType<typeof review> }).review;
      if (files[0].digest !== now) throw "These files changed while you were reading.";
      allowed.push(now);
    }
    if (command === "project_files_pending")
      return (args as unknown as { cwds: string[] }).cwds.map((cwd) => review(now, cwd));
  });
});
afterEach(resetProjectFiles);

const start = () => spawnChild("s1", "/bin/ante", ["serve"], "/w/app", undefined, undefined);
const watch = () => subscribeProjectFiles((questions) => (shown = questions));

it("asks once, and starts only after Allow", async () => {
  watch();
  noteProjectFilesTurn("s1", true);
  const started = start();
  await vi.waitFor(() => expect(shown).toHaveLength(1));
  expect(shown[0].later).toBe(false);
  expect(spawns).toBe(0);
  await answerProjectFiles(shown[0].id, true);
  await started;
  expect(spawns).toBe(1);
  await start();
  expect(shown).toHaveLength(0);
});

it("does not start after Don't allow, and asks again the next time", async () => {
  watch();
  noteProjectFilesTurn("s1", true);
  const started = start();
  await vi.waitFor(() => expect(shown).toHaveLength(1));
  await answerProjectFiles(shown[0].id, false);
  await expect(started).rejects.toThrow("did not start, because you did not allow the agent settings in “app”");
  expect(spawns).toBe(0);
  const again = start();
  again.catch(() => undefined);
  await vi.waitFor(() => expect(shown).toHaveLength(1));
});

it("asks again when the files changed while they were read", async () => {
  watch();
  noteProjectFilesTurn("s1", true);
  const started = start();
  await vi.waitFor(() => expect(shown).toHaveLength(1));
  now = "d2";
  await answerProjectFiles(shown[0].id, true);
  await vi.waitFor(() => expect(shown[0]?.review.files[0].digest).toBe("d2"));
  expect(spawns).toBe(0);
  await answerProjectFiles(shown[0].id, true);
  await started;
  expect(allowed).toEqual(["d2"]);
});

it("refuses at once with nobody present, and leaves the question on screen", async () => {
  watch();
  noteProjectFilesTurn("s1", false);
  await expect(start()).rejects.toThrow("nobody has allowed them yet");
  expect(shown).toHaveLength(1);
  expect(shown[0].later).toBe(true);
  await answerProjectFiles(shown[0].id, true);
  await start();
  expect(spawns).toBe(1);
});

it("a start outside a turn neither asks nor runs", async () => {
  watch();
  await expect(start()).rejects.toThrow("Send a message there to decide");
  expect(shown).toHaveLength(0);
});

it("does not start when no window can ask", async () => {
  noteProjectFilesTurn("s1", true);
  await expect(start()).rejects.toThrow("could not ask");
  expect(spawns).toBe(0);
});

it("another refusal is passed on as it is", async () => {
  mocks.invoke.mockRejectedValue("Working directory does not exist: /w/app");
  noteProjectFilesTurn("s1", true);
  await expect(start()).rejects.toBe("Working directory does not exist: /w/app");
});

it("lists each project once, and again only when its files change", async () => {
  watch();
  await listProjectFilesOnce(["/w/a", "/w/b", "/w/a", "~"]);
  expect(shown.map((q) => q.review.cwd)).toEqual(["/w/a", "/w/b"]);
  postponeProjectFiles();
  expect(shown).toHaveLength(0);
  await listProjectFilesOnce(["/w/a", "/w/b"]);
  expect(shown).toHaveLength(0);
  now = "d2";
  await listProjectFilesOnce(["/w/a"]);
  expect(shown).toHaveLength(1);
});

it("putting the list off does not answer for an agent that waits", async () => {
  watch();
  noteProjectFilesTurn("s1", true);
  const started = start();
  started.catch(() => undefined);
  await listProjectFilesOnce(["/w/z"]);
  await vi.waitFor(() => expect(shown).toHaveLength(2));
  expect(shown[0].later).toBe(false);
  postponeProjectFiles();
  expect(shown.map((q) => q.review.cwd)).toEqual(["/w/app"]);
});

it("an agent that is only given a folder asks about it in the same way", async () => {
  watch();
  noteProjectFilesTurn("s1", true);
  let allowed = false;
  mocks.invoke.mockImplementation(async (command: string, args: Record<string, unknown>) => {
    if (command === "project_files_allow") allowed = true;
    if (command === "project_files_check") {
      expect(args).toEqual({ provider: "opencode", cwd: "/w/app" });
      if (!allowed) throw refusal("d1");
    }
  });
  const ready = ensureProjectFiles("s1", "opencode", "/w/app");
  await vi.waitFor(() => expect(shown).toHaveLength(1));
  await answerProjectFiles(shown[0].id, true);
  await ready;
  allowed = false;
  const refused = expect(ensureProjectFiles("s1", "opencode", "/w/app")).rejects.toThrow("did not start");
  await vi.waitFor(() => expect(shown).toHaveLength(1));
  await answerProjectFiles(shown[0].id, false);
  await refused;
});

it("asks before a message to an agent that goes on running, and sends nothing after a No", async () => {
  vi.stubGlobal("isTauri", true);
  watch();
  const sent: string[] = [];
  registerHarness({
    id: "codex",
    live: true,
    sendTurn: async (input: { text: string }) => void sent.push(input.text),
    stopSession: async () => {},
  } as unknown as HarnessAdapter);
  const base = mocks.invoke.getMockImplementation()!;
  mocks.invoke.mockImplementation(async (command: string, args: Record<string, never>) => {
    if (command === "project_files_check" && !allowed.includes(now)) throw refusal(now);
    return base(command, args);
  });
  const send = (text: string, extra = {}) =>
    sendHarnessTurn({ harness: "codex", sessionId: "live", cwd: "/w/app", model: "m", text, onEvent: () => {}, ...extra } as Parameters<typeof sendHarnessTurn>[0]);
  allowed = ["d1"];
  await send("one");
  // The settings changed while the agent waits for its next message.
  now = "d2";
  const refused = expect(send("two")).rejects.toThrow("did not allow");
  await vi.waitFor(() => expect(shown).toHaveLength(1));
  await answerProjectFiles(shown[0].id, false);
  await refused;
  const third = send("three");
  await vi.waitFor(() => expect(shown).toHaveLength(1));
  await answerProjectFiles(shown[0].id, true);
  await third;
  expect(sent).toEqual(["one", "three"]);
  // Nobody is there: it stops, and the question waits.
  now = "d3";
  await expect(send("four", { unattended: true })).rejects.toThrow("nobody has allowed");
  expect(shown[0].later).toBe(true);
  expect(sent).toEqual(["one", "three"]);
  vi.unstubAllGlobals();
});
