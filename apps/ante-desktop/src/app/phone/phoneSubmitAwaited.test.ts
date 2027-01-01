import { expect, it, vi } from "vitest";
import { newSession, type Session } from "../../features/sessions/model/session";
import { mobileProjectId } from "../../features/mobile/model/mobileWorkspace";
import { submitAfterProjectSync } from "../model/submissionAcceptance";

vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  invoke: vi.fn(async () => null),
}));
vi.mock("../../features/projects/model/recents", async (original) => ({
  ...(await original<object>()),
  loadRecents: () => [{ path: "/w/app" }],
}));
import { createPhoneCommandHandler, type PhoneCommandDeps } from "./phoneCommandHandler";

function desktop(submit: (...args: unknown[]) => Promise<boolean>, sessions: Session[] = []) {
  const sessionsRef = { current: sessions };
  const deps = {
    ensureOpenSessionRef: { current: async (id: string) => sessionsRef.current.find((s) => s.id === id) ?? null },
    mobileUsageActions: { current: null },
    mobileUsagePending: { current: new Set() },
    sessionsRef,
    setSessions: (next: Session[] | ((now: Session[]) => Session[])) => {
      sessionsRef.current = typeof next === "function" ? next(sessionsRef.current) : next;
    },
    submitSessionRef: { current: vi.fn(submit) },
    turnGrants: { current: {} },
  } as unknown as PhoneCommandDeps;
  return { run: createPhoneCommandHandler(() => deps), sessionsRef };
}

// The project's folder is looked for first, so the answer comes later.
const later = (answer: () => boolean) => () => new Promise<boolean>((done, fail) =>
  setTimeout(() => {
    try {
      done(answer());
    } catch (error) {
      fail(error);
    }
  }, 5));
const refusals: [string, () => Promise<boolean>][] = [
  ["is refused", later(() => false)],
  ["finds the project gone", later(() => { throw new Error("Project not found"); })],
];

it.each(refusals)("a message that %s later is not reported as sent", async (_what, submit) => {
  const session = { ...newSession("claude", "/w/app"), id: "s-1" };
  const { run } = desktop(submit, [session]);
  await expect(run("conversation.send", { conversationId: "s-1", text: "hi" }, "c-1")).rejects.toThrow("could not accept the message");
});

it.each(refusals)("a new session whose first message %s later leaves nothing behind", async (_what, submit) => {
  const { run, sessionsRef } = desktop(submit);
  await expect(
    run("session.start", { projectId: mobileProjectId("/w/app"), sessionId: "new-1", text: "hi" }, "c-2"),
  ).rejects.toThrow("could not start this session");
  expect(sessionsRef.current).toEqual([]);
});

it("one that is accepted later is", async () => {
  const session = { ...newSession("claude", "/w/app"), id: "s-1" };
  const { run } = desktop(later(() => true), [session]);
  await expect(run("conversation.send", { conversationId: "s-1", text: "hi" }, "c-3")).resolves.toEqual({ sessionId: "s-1" });
});

it.each(["session.start", "conversation.send"])(
  "%s explains a disconnected project without exposing its path or inventing a busy turn",
  async (method) => {
    const submit = vi.fn(() => true);
    const original = { ...newSession("ante", "/w/app"), id: "original" };
    const { run, sessionsRef } = desktop(() => submitAfterProjectSync({
      cwd: "/w/app",
      sync: Promise.resolve(null),
      applyLocationChange: vi.fn(),
      submit,
      onError: vi.fn(),
    }), [original]);
    const target = method === "session.start"
      ? { projectId: mobileProjectId("/w/app"), sessionId: "new-1" }
      : { conversationId: original.id };
    await expect(run(method, { ...target, text: "Check the tests" }, "phone:1"))
      .rejects.toMatchObject({ message: "Project folder not found. Reopen it in Ante Desktop, then try again." });
    expect(submit).not.toHaveBeenCalled();
    expect(sessionsRef.current).toEqual([original]);
  },
);

it("does not diagnose a busy turn or forward raw details for an unknown refusal", async () => {
  const session = { ...newSession("ante", "/w/app"), id: "s-1" };
  const { run } = desktop(async () => { throw new Error("Could not open /other/folder"); }, [session]);
  await expect(run("conversation.send", { conversationId: session.id, text: "hi" }, "phone:2"))
    .rejects.toMatchObject({ message: "Desktop could not accept the message. Check this chat in Ante Desktop." });
});

it("a new session starts in the mode that the phone was shown", async () => {
  const submit = vi.fn(async (..._args: unknown[]) => true);
  const { run, sessionsRef } = desktop(submit);
  await run("session.start", { projectId: mobileProjectId("/w/app"), sessionId: "new-2", text: "hi", runtimeMode: "auto-accept-edits" }, "c-4");
  const mode = sessionsRef.current[0].runtimeMode;
  expect(mode).toBe("auto-accept-edits");
  expect(submit.mock.calls[0]).toContainEqual(expect.objectContaining({ shownMode: mode }));
});
