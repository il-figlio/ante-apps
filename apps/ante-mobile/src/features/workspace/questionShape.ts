import type { QuestionPrompt } from "./types";

/**
 * A question as one string: what it asks and offers, in a fixed order, whatever order the desktop or
 * the native transcript sent its fields in. Its showing's token, its form's key and its answer's retry
 * identity all read this, so the same question is always the same, and a changed one never is.
 */
export function questionShape(prompt: Pick<QuestionPrompt, "title" | "questions">): string {
  return JSON.stringify([
    prompt.title ?? null,
    prompt.questions.map((question) => [
      question.id,
      question.header ?? null,
      question.prompt,
      question.multiSelect,
      question.allowCustom,
      question.options.map((option) => [option.id, option.label, option.description ?? null]),
    ]),
  ]);
}
