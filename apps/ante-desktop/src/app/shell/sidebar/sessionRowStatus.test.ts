import { expect, it } from "vitest";
import { everyChatWorking, waitingRow } from "./sessionRowStatus";

it("names what a chat waits for, with its line when there is one", () => {
  expect(waitingRow({ kind: "question", text: "Which port?" })).toEqual({
    label: "Question",
    text: "Which port?",
    spoken: "Question: Which port?",
  });
  expect(waitingRow({ kind: "approval", text: "Run git" }).spoken).toBe(
    "Approval: Run git",
  );
});

it("says that input is needed when the reason is not known", () => {
  const unknown = {
    label: "Needs input",
    text: undefined,
    spoken: "Needs input",
  };
  expect(waitingRow(undefined)).toEqual(unknown);
  expect(waitingRow({ kind: "input" })).toEqual(unknown);
});

it("counts chats as working only when all are and none waits", () => {
  const busy = new Set(["a", "b"]);
  const none = new Set<string>();
  expect(everyChatWorking(["a", "b"], busy, none)).toBe(true);
  expect(everyChatWorking(["a", "c"], busy, none)).toBe(false);
  expect(everyChatWorking(["a", "b"], busy, new Set(["b"]))).toBe(false);
  expect(everyChatWorking([], busy, none)).toBe(false);
});
