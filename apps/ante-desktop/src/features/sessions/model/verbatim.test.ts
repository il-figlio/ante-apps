import { expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", async (original) => ({ ...(await original<object>()), invoke }));

import { applyHarnessEvent, appendUser } from "../../../integrations/harness/core/apply";
import { acknowledgeAnteMessage, enqueueAnteMessage } from "../../antes/model/anteMessaging";
import { submissionRequestCards } from "../../mobile/model/phoneToolApprovals";
import { getSession, sanitizeQueuedMessages, sanitizeSessionForPersist } from "../data/sessionStore";
import { continueFromSaved } from "./continueFromSaved";
import { lastTurnRecall, resendsAgentPrompt } from "./editLastTurn";
import { preparePrompt } from "./promptPreparation";
import { interruptedRetryPrompt } from "./interruptedRetry";
import { editedQueuedMessage } from "./messageQueue";
import { newSession, type Session } from "./session";

const text = "Summarize @secrets.md";
const reloaded = (session: Session): Session => ({ ...session, blocks: sanitizeSessionForPersist(session).blocks });
const interrupted = (session: Session) =>
  applyHarnessEvent({ ...session, busy: true }, { type: "turn.interrupted", message: "x", reconnected: true });

it("Retry of an agent's prompt sends it as written, also after a reload", () => {
  const cards = submissionRequestCards("desktop", { appRequestId: "r-1", verbatim: true });
  const sent = appendUser(newSession("claude", "/w"), text, [], cards);
  expect(interruptedRetryPrompt(interrupted(reloaded(sent)))).toEqual({ noticeId: expect.any(String), text, attachments: [], intent: "default", verbatim: true });
  // The person's own prompt is prepared as before.
  const own = appendUser(newSession("claude", "/w"), text, [], submissionRequestCards("desktop", {}));
  expect(interruptedRetryPrompt(interrupted(reloaded(own)))).toEqual({ noticeId: expect.any(String), text, attachments: [], intent: "default" });
});

it("so does continuing in a new session with the saved conversation", () => {
  const sent = appendUser(newSession("claude", "/w"), text, [], { verbatim: true });
  const saved = reloaded(sent);
  const failed = {
    ...saved,
    busy: false,
    blocks: [...saved.blocks, { id: "e", role: "system" as const, text: "gone", resumeMissing: { savedContext: true } }],
  } as Session;
  expect(continueFromSaved(failed)?.retry).toEqual({ text, attachments: [], intent: "default", verbatim: true });
});

it("a queued message keeps the mark through the queue, a restart and its delivery", () => {
  const queued = enqueueAnteMessage(newSession("ante", "/w"), { id: "q", text, attachments: [], verbatim: true });
  const [message] = sanitizeQueuedMessages(JSON.parse(JSON.stringify(queued.queuedMessages)));
  expect(message.verbatim).toBe(true);
  const delivered = acknowledgeAnteMessage({ ...queued, queuedMessages: [message] }, message, { mode: "new-turn" });
  expect(interruptedRetryPrompt(interrupted(delivered))?.verbatim).toBe(true);
});

it("once the person changes a queued message it is their own", () => {
  const message = { id: "q", text, attachments: [], verbatim: true, error: "x" };
  expect(editedQueuedMessage(message, "Read @a.md")).toMatchObject({ text: "Read @a.md", verbatim: undefined, error: undefined });
  expect(editedQueuedMessage(message, text)).toMatchObject({ verbatim: true, error: undefined });
});

it("what an older version saved without saying who wrote it is sent as written; the person's own is not", async () => {
  const cards = submissionRequestCards("desktop", { appRequestId: "r-1" });
  const own = sanitizeSessionForPersist(appendUser(newSession("claude", "/w"), text, [], cards)).blocks[0];
  expect(own.verbatim).toBe(false);
  const { verbatim: _, ...older } = own;
  const reopened = async (block: object) => {
    invoke.mockResolvedValueOnce({ ...newSession("claude", "/w"), blocks: [block], createdAt: 1, updatedAt: 1 });
    return (await getSession(crypto.randomUUID()))!.blocks[0].verbatim;
  };
  expect(await reopened(own)).toBeFalsy();
  expect(await reopened(older)).toBe(true);
  // Typed on a phone, whose device is in the ID: prepared as before, so its mentions still work.
  const phoneId = "0f0e0d0c-0b0a-4908-8706-050403020100:r-1";
  expect(await reopened({ ...older, appRequestId: phoneId })).toBeFalsy();
  expect(sanitizeQueuedMessages([{ id: phoneId, text, attachments: [] }], true)[0].verbatim).toBeUndefined();
  // Typed in the composer: no request, never marked.
  const typed = sanitizeSessionForPersist(appendUser(newSession("claude", "/w"), text)).blocks[0];
  expect(typed.verbatim).toBeUndefined();
  const queued = sanitizeQueuedMessages([{ id: "q", text, attachments: [] }]);
  expect(sanitizeQueuedMessages(queued, true)[0].verbatim).toBeUndefined();
  expect(sanitizeQueuedMessages([{ id: "q", text, attachments: [] }], true)[0].verbatim).toBe(true);
});

it("Edit sends an agent's prompt as written while it is unchanged, and prepares it once the person changes it", async () => {
  const note = "Summarize @secrets.md and [[Private note]]";
  const session = reloaded(appendUser(newSession("claude", "/w"), `${note}\n`, [], { verbatim: true }));
  const recalled = lastTurnRecall(session)!.text.trim();
  const context = { harness: "claude", cwd: "/w" } as const;
  invoke.mockReset().mockResolvedValue(null);
  expect(resendsAgentPrompt(session.blocks, recalled)).toBe(true);
  // A draft saved since is not the message that is edited.
  expect(resendsAgentPrompt([...session.blocks, { id: "draft", role: "user", text: "later", draft: true }], recalled)).toBe(true);
  expect(await preparePrompt(recalled, { ...context, verbatim: resendsAgentPrompt(session.blocks, recalled) })).toBe(note);
  expect(invoke).not.toHaveBeenCalled();
  expect(resendsAgentPrompt(session.blocks, `${recalled} please`)).toBe(false);
  // Only the last prompt is edited, and the person's own is never taken for an agent's.
  expect(resendsAgentPrompt(appendUser(session, "mine").blocks, recalled)).toBe(false);
  expect(resendsAgentPrompt(appendUser(newSession("claude", "/w"), note).blocks, note)).toBe(false);
});
