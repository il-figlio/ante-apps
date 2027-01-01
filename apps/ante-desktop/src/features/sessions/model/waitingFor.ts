import { redactSecrets } from "../../antes/model/anteMemory";
import { approvalLabel, visible } from "../../mobile/model/phoneToolApprovals";
import type { Block, Session } from "./session";
import type { UserQuestionPrompt } from "./userQuestion";

/** What a chat needs from the owner, with one short line that is safe to show anywhere. */
export type WaitingFor = {
  kind: "question" | "approval" | "input";
  text?: string;
};

const TEXT_MAX = 120;
/** A lead whose worker waits: the worker's row says for what. */
const LEAD_WAITING: WaitingFor = { kind: "input" };

// These run on every streamed update for all chats. A request never changes, so its
// line is made once, and callers get the same object back while it waits.
const questions = new WeakMap<UserQuestionPrompt, WaitingFor>();
const approvals = new WeakMap<Block, WaitingFor>();

/** What the chat itself waits for; the same chats as `sessionNeedsInput`. */
export function sessionWaitingFor(session: Session): WaitingFor | undefined {
  if (session.worktreeRemoved) return undefined;
  const question = session.pendingQuestion;
  if (question) return remembered(questions, question, questionWaiting);
  const block = session.blocks.find(
    (block) => block.approval && !block.approval.decided,
  );
  return block && remembered(approvals, block, approvalWaiting);
}

/** Every waiting chat by id. The lead of a waiting worker waits too. */
export function waitingForSessions(
  sessions: readonly Session[],
): Map<string, WaitingFor> {
  const out = new Map<string, WaitingFor>();
  for (const session of sessions) {
    const waiting = sessionWaitingFor(session);
    if (!waiting) continue;
    out.set(session.id, waiting);
    const lead = session.orchestrationLeadId;
    if (lead && !out.has(lead)) out.set(lead, LEAD_WAITING);
  }
  return out;
}

export function waitingLabel(
  waiting?: WaitingFor,
): "Question" | "Approval" | "Needs input" {
  if (waiting?.kind === "question") return "Question";
  if (waiting?.kind === "approval") return "Approval";
  return "Needs input";
}

function remembered<K extends object>(
  known: WeakMap<K, WaitingFor>,
  key: K,
  make: (key: K) => WaitingFor,
): WaitingFor {
  let waiting = known.get(key);
  if (!waiting) known.set(key, (waiting = make(key)));
  return waiting;
}

function questionWaiting(question: UserQuestionPrompt): WaitingFor {
  const text = oneLine(question.questions[0]?.prompt) || oneLine(question.title);
  return { kind: "question", ...(text ? { text } : {}) };
}

function approvalWaiting(block: Block): WaitingFor {
  return { kind: "approval", text: cut(redactSecrets(approvalLabel(block))) };
}

/** Redacted before hidden characters are written out, which would break up what a secret looks like. */
function oneLine(text = ""): string {
  // \s also matches the invisible U+FEFF, which has to be written out.
  const line = text.replace(/[^\S\ufeff]+/g, " ").trim();
  return cut(redactSecrets(visible(redactSecrets(line))));
}

function cut(text: string): string {
  if (text.length <= TEXT_MAX) return text;
  return `${text.slice(0, TEXT_MAX - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;
}
