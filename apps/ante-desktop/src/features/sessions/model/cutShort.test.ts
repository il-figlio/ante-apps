import { expect, it } from "vitest";
import { applyHarnessEvent } from "../../../integrations/harness/core/apply";
import { cutTurnShort, resumesTurn } from "./cutShort";
import { canAutoContinue, CONTINUE_PROMPT, INTERRUPT_MESSAGE, markTurnInterrupted } from "./inFlight";
import { interruptedRetryPrompt } from "./interruptedRetry";
import { newSession, type Block, type Session } from "./session";

const user = (id: string, text = id): Block => ({ id, role: "user", text, startedAt: 1 });
const reply = (id: string): Block => ({ id, role: "assistant", text: id });
const chat = (blocks: Block[], more: Partial<Session> = {}): Session => ({
  ...newSession("claude", "/w"),
  blocks,
  queueStatus: "paused",
  queuedMessages: [{ id: "q", text: "next", attachments: [] }],
  ...more,
});
const failed = (session: Session) => applyHarnessEvent(session, { type: "session.error", message: "gone" });
const died = (session: Session) => applyHarnessEvent(session, { type: "turn.interrupted", message: "died", reconnected: true });

it.each([["failed", failed], ["died", died], ["quit", markTurnInterrupted]] as const)("a turn the agent had taken is to be continued: %s", (_how, end) => {
  expect(resumesTurn(end(chat([user("a")], { busy: true, turnReady: true })))).toBe(true);
  expect(resumesTurn(end(chat([user("a"), reply("b")], { busy: true })))).toBe(true);
  // Never taken: the project was gone, or the agent did not start.
  expect(resumesTurn(end(chat([user("a")], { busy: true })))).toBe(false);
});

it("an error in a chat that is not working does not reopen the turn before", () => {
  expect(resumesTurn(failed(chat([user("a"), reply("b")])))).toBe(false);
  expect(resumesTurn(failed(chat([])))).toBe(false);
});

it("a usage limit cuts the turn short", () => {
  expect(resumesTurn(applyHarnessEvent(chat([user("a"), reply("b")], { busy: true }), { type: "usage.limited" }))).toBe(true);
});

it("the pause reason, the limit or the note about a quit alone say nothing: an older chat sends what is seen waiting", () => {
  const old = chat([user("a"), reply("b"), { id: "i", role: "system", text: "Turn interrupted when Ante Desktop quit." }], { queuePauseReason: "interrupted", usageLimit: {} });
  expect(resumesTurn(old)).toBe(false);
});

it("only the last turn counts, and a Continue that was not taken leaves it open", () => {
  const cut = cutTurnShort(chat([user("a"), reply("b")]));
  const then = (...blocks: Block[]) => ({ ...cut, blocks: [...cut.blocks, ...blocks] });
  expect(resumesTurn(cut)).toBe(true);
  expect(resumesTurn(then({ ...user("d"), draft: true }))).toBe(true);
  expect(resumesTurn(then(user("c"), reply("d")))).toBe(false);
  const own: Block = { ...user("c", CONTINUE_PROMPT), continues: true };
  expect(resumesTurn(then(own))).toBe(true);
  // The same words, typed by the person, are a message of their own.
  expect(resumesTurn(then(user("c", CONTINUE_PROMPT)))).toBe(false);
  expect(resumesTurn(then(own, reply("d")))).toBe(false);
});

it("stopping something else than a turn, such as /compact, leaves the finished turn as it is", () => {
  const done = chat([{ ...user("a"), durationMs: 5 }, reply("b")], { busy: true, turnReady: true });
  for (const end of [cutTurnShort, failed, died, markTurnInterrupted]) expect(resumesTurn(end(done))).toBe(false);
  // Nor does the quit say that it was interrupted, which would make it go on by itself.
  expect(markTurnInterrupted(done).blocks.some((block) => block.notice === "interrupt")).toBe(false);
  expect(markTurnInterrupted({ ...done, blocks: [user("a"), reply("b")] }).blocks.at(-1)?.notice).toBe("interrupt");
});

it("goes on by itself only with a turn the agent had taken; another is offered with Retry", () => {
  const quit = (blocks: Block[], more: Partial<Session> = {}) =>
    markTurnInterrupted(chat(blocks, { busy: true, providerSessionId: "p", queuedMessages: undefined, queueStatus: undefined, ...more }));
  const before = [{ ...user("a"), durationMs: 5 }, reply("b")];
  for (const taken of [quit([...before, user("c")], { turnReady: true }), quit([...before, user("c"), reply("d")])]) {
    expect(canAutoContinue(taken)).toBe(true);
    expect(interruptedRetryPrompt(taken)).toBeUndefined();
  }
  const never = quit([...before, user("c", "the new request")]);
  expect(canAutoContinue(never)).toBe(false);
  expect(interruptedRetryPrompt(never)?.text).toBe("the new request");
  // Restored it is marked again, which changes nothing.
  expect(markTurnInterrupted(never).blocks).toEqual(never.blocks);
  // A Continue the agent did not take: what it was for is still open, so another one may follow.
  const own: Block = { ...user("c", CONTINUE_PROMPT), continues: true };
  expect(canAutoContinue(quit([{ ...user("a"), durationMs: 5, cutShort: true }, reply("b"), own]))).toBe(true);
  // Stopped by an older version, which did not note it: an answer shows that the agent had it.
  const note: Block = { id: "i", role: "system", text: INTERRUPT_MESSAGE, notice: "interrupt" };
  expect(canAutoContinue({ ...chat([{ ...user("a"), durationMs: 5 }, reply("b"), note]), providerSessionId: "p", queuedMessages: undefined })).toBe(true);
  expect(canAutoContinue({ ...chat([{ ...user("a"), durationMs: 5 }, note]), providerSessionId: "p", queuedMessages: undefined })).toBe(false);
});
