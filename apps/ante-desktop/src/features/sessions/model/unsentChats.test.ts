// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { setComposerDraft } from "./draftCache";
import { newSession } from "./session";
import { closingChatsConfirmed, unsentChats, unsentQuestion } from "./unsentChats";

const chat = () => newSession("codex", "/work/demo");

it("names a chat with something typed and never sent, and no other", () => {
  const [empty, typed, sent] = [chat(), chat(), { ...chat(), blocks: [{ id: "u", role: "user" as const, text: "hello" }] }];
  setComposerDraft(typed.id, "a long plan");
  setComposerDraft(sent.id, "the next message");
  const all = [empty, typed, sent];
  expect(unsentChats(all, all.map((entry) => entry.id))).toEqual([typed]);
  expect(unsentChats(all, [empty.id])).toEqual([]);
  expect(unsentQuestion([typed])).toContain("never sent and will be lost");
  expect(unsentQuestion([typed, typed])).toContain("2 conversations");
});

it("asks once for all, closes nothing on No, and asks about text typed while another question was open", async () => {
  const [first, second] = [chat(), chat()];
  setComposerDraft(first.id, "one");
  const unsent = () => unsentChats([first, second], [first.id, second.id]);
  const rest = vi.fn(async () => true);
  expect(await closingChatsConfirmed({ unsent, ask: async () => false, rest })).toBe(false);
  expect(rest).not.toHaveBeenCalled();
  const ask = vi.fn(async (_question: string) => true);
  rest.mockImplementationOnce(async () => {
    setComposerDraft(second.id, "two");
    return true;
  });
  expect(await closingChatsConfirmed({ unsent, ask, rest })).toBe(true);
  expect(ask).toHaveBeenCalledTimes(2);
  expect(await closingChatsConfirmed({ unsent: () => [], ask, rest: async () => false })).toBe(false);
  expect(ask).toHaveBeenCalledTimes(2);
});
