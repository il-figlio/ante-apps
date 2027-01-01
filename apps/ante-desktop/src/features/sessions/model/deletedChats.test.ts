import { afterEach, expect, it } from "vitest";
import { alsoGone } from "./deletedChats";
import { setComposerDraft } from "./draftCache";

const chat = (title: string, busy = false) => ({ id: `gone-${title}`, title, busy });
afterEach(() => ["A", "B", "C"].forEach((title) => setComposerDraft(`gone-${title}`, "")));

it("says nothing when nothing else goes", () => {
  expect(alsoGone([chat("A")])).toBe("");
  expect(alsoGone([chat("A"), chat("B")])).toBe("");
});

it("names the chats that stop and those with text that was not sent", () => {
  setComposerDraft("gone-A", "a long plan");
  setComposerDraft("gone-C", "   ");
  expect(alsoGone([chat("A", true)])).toBe("Its reply is still running and stops. What you typed or attached there was never sent and is lost.");
  expect(alsoGone([chat("A"), chat("B", true), chat("C", true)])).toBe("“B” and “C” are still running and stop. What you typed or attached in “A” was never sent and is lost.");
  expect(alsoGone([chat("A"), chat("B", true)])).toContain("“B” is still running and stops.");
});

it("names three of many", () => {
  expect(alsoGone(["1", "2", "3", "4"].map((title) => chat(title, true)))).toBe("“1”, “2”, “3” and “4” are still running and stop.");
  expect(alsoGone(["1", "2", "3", "4", "5"].map((title) => chat(title, true)))).toBe("“1”, “2”, “3” and 2 more are still running and stop.");
});
