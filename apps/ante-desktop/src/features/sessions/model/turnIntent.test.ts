import { expect, it } from "vitest";
import { appendUser, applyHarnessEvent } from "../../../integrations/harness/core/apply";
import { enqueueAnteMessage } from "../../antes/model/anteMessaging";
import { resumeAnteUsageLimit } from "../../antes/model/anteUsageLimit";
import type { OrchestrationProposal } from "../../orchestration/model/orchestrationPlan";
import { sanitizeQueuedMessages, sanitizeSessionForPersist } from "../data/sessionStore";
import { continueFromSaved } from "./continueFromSaved";
import { CONTINUE_PROMPT } from "./cutShort";
import { lastTurnRecall } from "./editLastTurn";
import { canAutoContinue, markTurnInterrupted } from "./inFlight";
import { interruptedRetryPrompt } from "./interruptedRetry";
import { buildSecondOpinionRequest, SECOND_OPINION_TITLE } from "./secondOpinion";
import { newSession, type Block, type Session } from "./session";
import { continuedTask, continueIntent, lastTurnIntent, missingText, proposalResend, submissionDelegate, submissionIntent } from "./turnIntent";

const delegate = { workerBudget: 4, delegateWorker: { harness: "codex" as const, model: "codex:test", modelSettings: { effort: "high" } }, delegateRules: "Tests go to Codex." };
const chat = () => newSession("claude", "/w");
const sent = (text: string, extra: Parameters<typeof appendUser>[3], session: Session = chat()) => appendUser(session, text, [], extra);
/** As it is after the app was quit and opened again. */
const reloaded = (session: Session): Session => ({ ...session, blocks: JSON.parse(JSON.stringify(sanitizeSessionForPersist(session)!.blocks)) as Block[] });
const cut = (session: Session) => applyHarnessEvent({ ...session, busy: true }, { type: "turn.interrupted", message: "Lost", reconnected: true });
const lost = (session: Session) => applyHarnessEvent({ ...session, busy: true }, { type: "session.error", message: "gone", resumeMissing: { savedContext: true } });
/** What both ways of sending it again send. */
function again(session: Session) {
  const retry = interruptedRetryPrompt(cut(reloaded(session)))!;
  const { noticeId: _, ...resend } = retry;
  // The other way has the same rule.
  const answered = { ...session, blocks: [{ id: "u0", role: "user", text: "Before", intent: "default" }, { id: "a0", role: "assistant", text: "Yes" }, ...session.blocks] as Block[] };
  expect(continueFromSaved(lost(reloaded(answered)))?.retry).toEqual(resend);
  return resend;
}

it("a plan is sent again as a plan, and an ordinary message as one", () => {
  expect(again(sent("Look", { intent: "plan" }))).toMatchObject({ text: "Look", intent: "plan" });
  expect(again(sent("Do", { intent: "default" }))).toMatchObject({ text: "Do", intent: "default" });
});

it("a Delegate message is sent again with its workers, model and rules", () => {
  const resend = again(sent("Split it", { intent: "orchestrate", delegate }));
  expect(resend).toMatchObject({ intent: "orchestrate", ...delegate });
  expect(resend.missing).toBeUndefined();
  expect(lastTurnRecall(sent("Split it", { intent: "orchestrate", delegate }))).toMatchObject({ intent: "orchestrate", workerBudget: 4 });
});

it("a second opinion is sent again as it was asked, with the CI context once, and the chat keeps only one copy of that", () => {
  const ciContext = "CI-EVIDENCE";
  const turn: Block[] = [
    { id: "u", role: "user", text: "Fix the parser", ciContext },
    { id: "a", role: "assistant", text: "I fixed the parser." },
  ];
  const { prompt, options } = buildSecondOpinionRequest({ from: "claude", to: "codex", turn, cwd: "/w" });
  expect(prompt).toContain("I fixed the parser.");
  const session = sent(SECOND_OPINION_TITLE, { intent: "default", ...options });
  expect(JSON.stringify(reloaded(session).blocks).split(ciContext)).toHaveLength(2);
  const resend = again(session);
  expect(resend).toMatchObject({ text: prompt, secondOpinion: options.secondOpinion });
  // A CI repair of its own keeps its evidence too.
  expect(again(sent("Repair the checks", { intent: "default", ciContext }))).toMatchObject({ text: "Repair the checks", ciContext });
  expect(resend.missing).toBeUndefined();
});

it("a build goes out with its plan, a handoff with its brief and a note with its text", () => {
  const planned: Session = { ...chat(), blocks: [{ id: "p", role: "plan", text: "1. Write it", plan: { status: "building" } }] };
  expect(interruptedRetryPrompt(cut(reloaded(sent("Build approved plan", { intent: "build", planBlockId: "p" }, planned))))).toMatchObject({ intent: "build", planBlockId: "p" });
  const handoffCard = { from: "claude" as const, to: "codex" as const, brief: "What was done" };
  const handed = again(sent("Go on", { intent: "default", handoffCard, secondOpinion: { from: "claude", to: "codex", kind: "handoff" } }));
  expect(handed).toMatchObject({ text: "Go on", handoffCard });
  expect(handed.missing).toBeUndefined();
  expect(handed.secondOpinion).toBeUndefined();
  const noteCard = { id: "n", title: "Ideas", body: "The text" } as never;
  expect(again(sent("Use it", { intent: "default", noteCard })).noteCard).toMatchObject({ title: "Ideas", body: "The text" });
});

it("what a chat did not save is named, and not left out in silence", () => {
  const cases: [Parameters<typeof appendUser>[3], string][] = [
    [{ intent: "build", planBlockId: "gone" }, "the plan to build"],
    [{ intent: "orchestrate" }, "Delegate options"],
    [{ intent: "default", secondOpinion: { from: "claude", to: "codex" } }, "second opinion"],
    [{ intent: "default", secondOpinion: { from: "claude", to: "codex", kind: "handoff" } }, "handed over"],
    [{ intent: "default", noteCard: { id: "n", title: "Ideas" } as never }, "“Ideas”"],
  ];
  for (const [extra, said] of cases) {
    const { missing } = again(sent("Text", extra));
    expect(missing).toHaveLength(1);
    expect(missingText(missing!)).toContain(said);
  }
});

it("/operator is kept when the chat goes on in a new session", () => {
  expect(again(sent("Rename it", { intent: "default", operatorAccess: true })).text).toBe("/operator Rename it");
});

it("Continue goes on as what the turn before was: by hand, at the reset, and after another Continue", () => {
  const plan = sent("Look", { intent: "plan" });
  expect(submissionIntent(plan, { continues: true })).toBe("plan");
  const twice = sent(CONTINUE_PROMPT, { continues: true, intent: "plan" }, plan);
  expect(continueIntent(twice)).toBe("plan");
  // Saved by an older version, which did not say what a Continue was.
  const older = sent(CONTINUE_PROMPT, {}, plan);
  expect(continueIntent(older)).toBe("plan");
  const limited = { ...sent("Split it", { intent: "orchestrate", delegate }), busy: false, usageLimit: { resumeAtReset: true } } as Session;
  const resumed = resumeAnteUsageLimit(limited, false, undefined, true);
  const [row] = resumed.queuedMessages!;
  expect(row).toMatchObject({ continues: true, intent: "orchestrate" });
  expect(submissionDelegate(resumed, { queuedMessageId: row.id })).toEqual(delegate);
  // A build goes on, and does not start again.
  expect(continueIntent(sent("Build approved plan", { intent: "build", planBlockId: "p" }))).toBe("default");
});

it("a chat of an older version that may have been planning does not go on by itself", () => {
  const plan = sent("Look", { intent: "plan" });
  const retried = { ...sent("Look", {}, plan), providerSessionId: "p" };
  const stopped = (session: Session) => markTurnInterrupted({ ...session, busy: true, blocks: [...session.blocks, { id: "a", role: "assistant", text: "so far" }] });
  expect(lastTurnIntent(retried)).toEqual({ intent: "plan", sure: false });
  expect(canAutoContinue({ ...stopped(retried), busy: false })).toBe(false);
  expect(canAutoContinue({ ...stopped({ ...sent("Do", { intent: "default" }), providerSessionId: "p" }), busy: false })).toBe(true);
});

it("a queued message and a saved draft are sent as they were written, also after a restart", () => {
  const queued = enqueueAnteMessage(newSession("ante", "/w"), { id: "q", text: "Split it", attachments: [], intent: "orchestrate", delegate });
  const session = { ...queued, queuedMessages: sanitizeQueuedMessages(JSON.parse(JSON.stringify(queued.queuedMessages)), true) };
  expect(submissionIntent(session, { queuedMessageId: "q" })).toBe("orchestrate");
  expect(submissionDelegate(session, { queuedMessageId: "q" })).toEqual(delegate);
  const drafts = reloaded({
    ...chat(),
    blocks: [
      { id: "d", role: "user", text: "Look", draft: true, intent: "plan" },
      { id: "e", role: "user", text: "Split", draft: true, intent: "orchestrate", delegate },
    ],
  });
  expect(submissionIntent(drafts, { draftBlockId: "d" })).toBe("plan");
  expect(submissionDelegate(drafts, { draftBlockId: "d" })).toBeUndefined();
  expect(submissionIntent(drafts, { draftBlockId: "e" })).toBe("orchestrate");
  expect(submissionDelegate(drafts, { draftBlockId: "e" })).toEqual(delegate);
});

it("Retry on a Delegate card sends the message with its files, its rules, and the workers the card shows now", () => {
  const file = { id: "f", name: "a.png", mimeType: "image/png", kind: "image" as const, size: 1, path: "/w/a.png" };
  const asked = appendUser(chat(), "Split it", [file], { intent: "orchestrate", delegate });
  const proposal = { request: "Split it", settings: { choices: [], maxWorkers: 6 } } as unknown as OrchestrationProposal;
  const card = { id: "card", role: "assistant", text: "", orchestration: proposal } as Block;
  const session = { ...asked, blocks: [...asked.blocks, card, { id: "u2", role: "user", text: "Something else", intent: "default" }] } as Session;
  expect(proposalResend(session, "card", proposal)).toMatchObject({
    text: "Split it",
    attachments: [{ id: "f" }],
    intent: "orchestrate",
    ...delegate,
    workerBudget: 6,
    noteCard: undefined,
  });
  // One saved before the options were: the card has them.
  const older = { ...session, blocks: session.blocks.map((block) => ({ ...block, delegate: undefined })) };
  const known = { ...proposal, settings: { ...proposal.settings, defaultWorker: delegate.delegateWorker, routingRules: delegate.delegateRules } };
  expect(proposalResend(older, "card", known as OrchestrationProposal)).toMatchObject({ ...delegate, workerBudget: 6 });
});

it("Retry on a Delegate card says what cannot be restored, and not what the card has", () => {
  const proposal = { request: "Split it", settings: { choices: [], maxWorkers: 6 } } as unknown as OrchestrationProposal;
  const card = { id: "card", role: "assistant", text: "", orchestration: proposal } as Block;
  const asked = (extra: Partial<Block>) =>
    ({ ...chat(), blocks: [{ id: "u", role: "user", text: "Split it", intent: "orchestrate", ...extra }, card] }) as Session;
  expect(proposalResend(asked({}), "card", proposal).missing).toBeUndefined();
  expect(proposalResend(asked({ secondOpinion: { kind: "handoff" } as Block["secondOpinion"] }), "card", proposal).missing).toEqual([
    "the summary of the chat it was handed over from",
  ]);
  // The card's request has the text of the note.
  const note = { id: "n", title: "Plan" } as unknown as Block["noteCard"];
  expect(proposalResend(asked({ noteCard: note }), "card", proposal).missing).toBeUndefined();
});

it("a continued Delegate turn goes on with its own task", () => {
  const session = sent("Split the parser", { intent: "orchestrate", delegate });
  const once = { ...session, blocks: [...session.blocks, { id: "c1", role: "user", text: CONTINUE_PROMPT, continues: true, intent: "orchestrate" }] } as Session;
  const twice = { ...once, blocks: [...once.blocks, { id: "c2", role: "user", text: CONTINUE_PROMPT, continues: true, intent: "orchestrate" }] } as Session;
  expect([continuedTask(session), continuedTask(once), continuedTask(twice)]).toEqual(Array(3).fill("Split the parser"));
});
