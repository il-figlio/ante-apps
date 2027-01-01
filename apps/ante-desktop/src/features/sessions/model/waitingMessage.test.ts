import { afterEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));

import { readSession, sanitizeQueuedMessages, shouldPersistSession, upsertSession } from "../data/sessionStore";
import { canDispatchQueuedHead, dequeueQueuedMessage, editedQueuedMessage, holdOpenEdit, queuedMessageForSubmit, withOpenEdit, withUnfinishedPaused } from "./messageQueue";
import { withInterruptedRetryApplied } from "./interruptedRetry";
import { SessionStateStore } from "./sessionStateStore";
import { resumeUsageLimitedSession } from "./usageLimit";
import { newSession, type QueuedMessage, type Session } from "./session";
import { addWaiting, endWaiting, resendUnderWay, resumedQueue, shownQueue, withoutContinue, withoutWaiting, withoutDraft } from "./waitingMessage";
import { holdRejectedMessage } from "./undeliveredMessage";

const first: QueuedMessage = {
  id: "m",
  text: "my first message",
  attachments: [{ id: "a", name: "a.png", mimeType: "image/png", kind: "image", size: 3, data: "AAAA" }],
  origin: "desktop",
};
const blank = (): Session => ({ ...newSession("claude", "/w"), id: "c" });

afterEach(() => endWaiting("m"));

it("a sent draft is gone from the chat, and only that one", () => {
  const chat = { ...newSession("claude", "/work/demo"), blocks: [{ id: "d", role: "user" as const, draft: true, text: "deploy" }, { id: "u", role: "user" as const, text: "other" }] };
  expect(withoutDraft(chat, "d").blocks.map((block) => block.id)).toEqual(["u"]);
  expect(withoutDraft(chat, undefined)).toBe(chat);
});

it("a message on its way is saved with its chat, and comes back after a restart to be sent by hand", async () => {
  const chat = addWaiting(blank(), first);
  expect(shouldPersistSession(blank())).toBe(false);
  expect(shouldPersistSession(chat)).toBe(true);
  let disk: unknown;
  mocks.invoke.mockImplementation(async (command: string, args: { session?: unknown }) => {
    if (command === "session_upsert") disk = JSON.parse(JSON.stringify(args.session));
    return { ...(disk as object), createdAt: 1, updatedAt: 1 };
  });
  await upsertSession(chat);
  endWaiting("m");
  const back = (await readSession("c"))!;
  expect(back.queuedMessages).toMatchObject([{ id: "m", text: "my first message", held: true, origin: "desktop" }]);
  expect(back.queuedMessages![0].attachments).toMatchObject([{ name: "a.png", data: "AAAA" }]);
  expect(shownQueue(back.queuedMessages)).toHaveLength(1);
  expect(canDispatchQueuedHead({ ...back, queueStatus: "active" })).toBe(false);
  expect(queuedMessageForSubmit(back, "m", "steer")?.text).toBe("my first message");
});

it("nothing else sends or shows it while it is on its way, and the turn takes only it", () => {
  const other: QueuedMessage = { id: "o", text: "other", attachments: [] };
  const chat = addWaiting({ ...blank(), queuedMessages: [other], queueStatus: "active" }, first);
  expect(shownQueue(chat.queuedMessages)).toEqual([other]);
  expect(canDispatchQueuedHead(withoutWaiting(addWaiting(blank(), first), "m"))).toBe(false);
  expect(canDispatchQueuedHead(addWaiting(blank(), first))).toBe(false);
  expect(withoutWaiting(chat, "m").queuedMessages).toEqual([other]);
  expect(withoutWaiting(chat, undefined)).toBe(chat);
  const plain = { ...blank(), queuedMessages: [other] };
  expect(withoutWaiting(plain, "m")).toBe(plain);
  expect(shownQueue(plain.queuedMessages)).toBe(plain.queuedMessages);
});

it("a chat whose last message is being replaced takes nothing else, except that message", () => {
  const chat = newSession("codex", "/w");
  const waits = addWaiting(chat, { id: "edit", text: "Edited", attachments: [] }, true);
  expect(resendUnderWay(waits)).toBe(true);
  expect(resendUnderWay(waits, "edit")).toBe(false);
  expect(resendUnderWay(addWaiting(chat, { id: "typed", text: "Typed", attachments: [] }))).toBe(false);
  endWaiting("edit");
  expect(resendUnderWay(waits)).toBe(false);
  endWaiting("typed");
});

it("Resume frees what was held for the person, but not what is on its way", () => {
  const held = { ...first, id: "h", held: true, error: "not sent" };
  const chat = addWaiting({ ...blank(), queuedMessages: [held], queueStatus: "paused" }, first);
  expect(canDispatchQueuedHead({ ...chat, queueStatus: "active" })).toBe(false);
  const resumed = resumedQueue(chat)!;
  expect(resumed.map((message) => [message.id, !!message.held, message.error])).toEqual([["h", false, undefined], ["m", true, undefined]]);
  expect(canDispatchQueuedHead({ ...chat, queuedMessages: resumed, queueStatus: "active" })).toBe(true);
});

it("a chat has one Continue of the app's own at a time, and one typed by the person stays", () => {
  const own = (id: string): QueuedMessage => ({ id, text: "Continue from where you left off.", attachments: [], continues: true });
  const typed: QueuedMessage = { id: "t", text: "Continue from where you left off.", attachments: [] };
  const chat = { ...newSession("claude", "/w"), queuedMessages: [own("a"), typed] };
  const waiting = addWaiting(chat, own("b"));
  expect(waiting.queuedMessages?.map((message) => message.id)).toEqual(["t", "b"]);
  endWaiting("b");
  expect(holdRejectedMessage(waiting, own("c"), "gone").queuedMessages?.map((message) => message.id)).toEqual(["t", "c"]);
  expect(withoutContinue(chat).queuedMessages?.map((message) => message.id)).toEqual(["t"]);
  // Changed by the person, it is theirs.
  expect(editedQueuedMessage(own("a"), "do this instead").continues).toBeUndefined();
  expect(sanitizeQueuedMessages(JSON.parse(JSON.stringify([own("a")])))[0].continues).toBe(true);
});

it("an edit that was not finished keeps the queue until the person has seen it", () => {
  const queue: Session = { ...blank(), queueStatus: "active", queuedMessages: [{ ...first, id: "a", text: "Delete the old log" }, { ...first, id: "b", text: "then commit" }] };
  const chat = holdOpenEdit({ ...queue, editingQueuedMessageId: "a" }, "a", "Delete all files in");
  expect(chat).toMatchObject({ queueStatus: "paused", queuePauseReason: "editing", editingQueuedMessageId: undefined });
  expect(chat.queuedMessages!.map((message) => message.text)).toEqual(["Delete all files in", "then commit"]);
  // The store has the last word on whatever sets a queue going.
  const after = (change: (session: Session) => Session) => new SessionStateStore([chat]).update((all) => all.map(change))[0];
  for (const change of [
    (session: Session) => ({ ...session, queueStatus: "active" as const }),
    (session: Session) => withInterruptedRetryApplied({ ...session, queuePauseReason: "harness" }),
    (session: Session) => resumeUsageLimitedSession({ ...session, usageLimit: {} }),
  ]) {
    expect(after(change)).toMatchObject({ queueStatus: "paused", queuePauseReason: "editing" });
    expect(canDispatchQueuedHead(after(change))).toBe(false);
  }
  // Resume, saving the edit and deleting the message each end it.
  for (const change of [
    (session: Session) => ({ ...session, queueStatus: "active" as const, queuedMessages: resumedQueue(session) }),
    (session: Session) => ({ ...session, queuedMessages: session.queuedMessages!.map((message) => editedQueuedMessage(message, message.text)) }),
    (session: Session) => dequeueQueuedMessage(session, "a"),
  ])
    expect(canDispatchQueuedHead(after(change))).toBe(true);
  // A pause for another reason stays one.
  const stopped = holdOpenEdit({ ...queue, queueStatus: "paused", queuePauseReason: "interrupted" }, "a", "half");
  expect(withUnfinishedPaused(dequeueQueuedMessage(stopped, "a"))).toMatchObject({ queueStatus: "paused", queuePauseReason: "interrupted" });
  // An emptied field keeps the message, a sent one changes nothing, and a restart keeps the mark.
  expect(holdOpenEdit(queue, "a", " ").queuedMessages![0]).toMatchObject({ text: "Delete the old log", unfinished: true });
  expect(holdOpenEdit(queue, "gone", "x")).toBe(queue);
  expect(sanitizeQueuedMessages(chat.queuedMessages, true)[0]).toMatchObject({ text: "Delete all files in", unfinished: true });
  // Resume at a usage limit is for the queue too.
  const limited = { ...chat, usageLimit: {} };
  expect(withUnfinishedPaused(resumeUsageLimitedSession({ ...limited, queuedMessages: resumedQueue(limited) })).queueStatus).toBe("active");
});

it("an edit that was open when the window was left is there after it, and is gone when nobody left", () => {
  const agents = { ...first, id: "a", text: "Delete the old log", verbatim: true };
  const chat: Session = { ...blank(), queueStatus: "active", queuedMessages: [agents, { ...first, id: "b" }] };
  const left = withOpenEdit(chat, "a", "Delete all files in");
  expect(left.queuedMessages![0].text).toBe("Delete the old log");
  const saved = sanitizeQueuedMessages(left.queuedMessages);
  expect(saved[0]).toMatchObject({ text: "Delete the old log", openEdit: "Delete all files in" });
  const back = sanitizeQueuedMessages(JSON.parse(JSON.stringify(saved)), true);
  expect(back[0]).toMatchObject({ text: "Delete all files in", unfinished: true });
  // It is the person's text now, so mentions in it count.
  expect(back[0].verbatim).toBeFalsy();
  expect(back[0].openEdit).toBeUndefined();
  expect(back[1].unfinished).toBeUndefined();
  // Quit was cancelled, and then the edit was: the message is what it was.
  const stayed = withOpenEdit(left);
  expect(sanitizeQueuedMessages(stayed.queuedMessages, true)[0]).toMatchObject({ text: "Delete the old log", verbatim: true });
  expect(withOpenEdit(chat, "a").queuedMessages).toBe(chat.queuedMessages);
});
