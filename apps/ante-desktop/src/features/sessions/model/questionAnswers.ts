import { keepDraft, keptDraft } from "../../../shared/lib/keptDraft";
import type { Session } from "./session";
import type { UserQuestionPrompt } from "./userQuestion";

/**
 * Where the answers to a question are kept until they are sent. An agent that starts again counts its requests from 1
 * again, and may call its questions the same, so the whole question is in it.
 */
export const answersKey = (owner: string, { requestId, questions }: UserQuestionPrompt) =>
  `question:${owner}:${requestId}:${JSON.stringify(questions)}`;

/** Answers go with their question, however it ended: answered here or on the phone, cancelled, or another one instead. */
export function forgetEndedQuestions(before: ReadonlyMap<string, Session>, now: ReadonlyMap<string, Session>): void {
  for (const [id, { pendingQuestion }] of before) {
    const next = now.get(id)?.pendingQuestion;
    if (!pendingQuestion || next === pendingQuestion) continue;
    const key = answersKey(id, pendingQuestion);
    if (keptDraft(key) !== undefined && !(next && answersKey(id, next) === key)) keepDraft(key, undefined);
  }
}
