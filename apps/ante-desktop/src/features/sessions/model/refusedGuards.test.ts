import { afterEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));

import { upsertSession } from "../data/sessionStore";
import { setRefused } from "./refusedChats";
import { changedChatQuestion, discardRecord, mayReadAhead, refusedReason } from "./refusedGuards";
import { newSession, type Session } from "./session";

afterEach(() => {
  for (const id of ["c", "d"]) setRefused(id, undefined);
  mocks.invoke.mockReset();
});

it("nothing is started, changed or stopped in a chat that another window has, but a turn that runs here is", () => {
  expect(refusedReason("c")).toBeNull();
  setRefused("c", { copyId: "copy" });
  expect(refusedReason("c")).toMatch(/another window\. Reload this window/);
  expect(refusedReason("c", true)).toBeNull();
  setRefused("c", { copyId: "copy", copyTitle: "Plans (copy)" });
  expect(refusedReason("c")).toContain("Go on in “Plans (copy)”");
});

it("a chat is read ahead only when it is not here, not going, and not a copy still written to", () => {
  const none = { removing: new Set<string>(), open: [], read: new Set<string>(), reading: new Set<string>() };
  expect(mayReadAhead("c", none)).toBe(true);
  const c = new Set(["c"]);
  for (const now of [{ removing: c }, { open: [{ id: "c" }] }, { read: c }, { reading: c }])
    expect(mayReadAhead("c", { ...none, ...now })).toBe(false);
  setRefused("d", { copyId: "c" });
  expect(mayReadAhead("c", none)).toBe(false);
});

it("asks by name before a changed chat goes, and does as it is told; the CLI is not asked", async () => {
  expect(changedChatQuestion("cli", "Chat", async () => true)).toEqual({});
  for (const answer of [true, false]) {
    const ask = vi.fn(async () => answer);
    const { confirmChanged } = changedChatQuestion(undefined, "Chat", ask);
    expect(await confirmChanged!("Plans")).toBe(answer);
    await confirmChanged!("");
    expect(ask.mock.calls).toEqual([[expect.stringContaining("“Plans” was changed")], [expect.stringContaining("“Chat” was changed")]]);
  }
});

it("takes from the lists only the record that is gone: the chat's, its copy's, or none", async () => {
  const chat = (id: string): Session => ({ ...newSession("claude", "/w"), id, blocks: [{ id: "u", role: "user", text: "x" }] });
  const unlisted = async (id: string) => {
    const gone: string[] = [];
    await discardRecord(id, (one) => gone.push(one));
    return gone;
  };
  mocks.invoke.mockImplementation(async (_: string, args: { session?: Session }) => ({ ...args.session, writes: 1 }));
  expect(await unlisted("c")).toEqual(["c"]);
  // The original's owner says no.
  mocks.invoke.mockRejectedValue(new Error("this chat is open in another window"));
  expect(await unlisted("c")).toEqual([]);
  setRefused("d", { copyId: "app-d-copy-1" });
  expect(await unlisted("d")).toEqual([]);
  mocks.invoke.mockImplementation(async (command: string, args: { session?: Session }) => (command === "session_get" ? null : { ...args.session, writes: 1 }));
  await upsertSession(chat("d"));
  expect(await unlisted("d")).toEqual(["app-d-copy-1"]);
});
