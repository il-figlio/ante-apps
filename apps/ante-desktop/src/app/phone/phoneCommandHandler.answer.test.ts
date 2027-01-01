import { expect, it, vi } from "vitest";
import { TurnGrants } from "../../features/antes/model/turnOrigin";
import { questionShape } from "../../features/mobile/model/mobileWorkspace";
import { newSession, type Session } from "../../features/sessions/model/session";
import { createPhoneCommandHandler, type PhoneCommandDeps } from "./phoneCommandHandler";

const asking = (prompt: string) => ({
  requestId: 1,
  questions: [{ id: "q", prompt, multiSelect: false, allowCustom: true, options: [{ id: "a", label: "A" }] }],
});

function fixture() {
  const session: Session = { ...newSession("claude", "/fixture"), runtimeMode: "supervised", busy: true, pendingQuestion: asking("Delete the old one?") };
  const onQuestionReply = vi.fn();
  const onQuestionInteraction = vi.fn();
  const handle = createPhoneCommandHandler(() => ({
    sessionsRef: { current: [session] },
    ensureOpenSessionRef: { current: async () => session },
    turnGrants: { current: new TurnGrants() },
    onQuestionReply,
    onQuestionInteraction,
  } as unknown as PhoneCommandDeps));
  const send = (method: string, more: object) =>
    handle(method, { conversationId: session.id, requestId: 1, reply: { kind: "answered", answers: { q: ["a"] } }, ...more }, "id");
  return { send, onQuestionReply, onQuestionInteraction };
}

it("takes an answer only for the question the phone showed, and leaves any other open", async () => {
  const { send, onQuestionReply, onQuestionInteraction } = fixture();
  // The agent was started again, so its request IDs begin at 1 again.
  const before = questionShape(asking("Keep the old one?"));
  for (const method of ["session.answerQuestion", "session.keepQuestionOpen"])
    for (const asked of [before, null, 5, {}])
      await expect(send(method, { asked })).rejects.toThrow(/question changed/);
  expect(onQuestionReply).not.toHaveBeenCalled();
  expect(onQuestionInteraction).not.toHaveBeenCalled();
  await send("session.keepQuestionOpen", { asked: questionShape(asking("Delete the old one?")) });
  expect(onQuestionInteraction).toHaveBeenCalledTimes(1);
  await send("session.answerQuestion", { asked: questionShape(asking("Delete the old one?")) });
  // An older phone does not say.
  await send("session.answerQuestion", {});
  expect(onQuestionReply).toHaveBeenCalledTimes(2);
});

it("tells the phone why an answer was refused, and answers nothing", async () => {
  const { send, onQuestionReply } = fixture();
  const reply = { kind: "answered", answers: { q: ["__custom__"] }, custom: { q: "x".repeat(10_001) } };
  await expect(send("session.answerQuestion", { reply })).rejects.toThrow("10,000 characters");
  expect(onQuestionReply).not.toHaveBeenCalled();
});
