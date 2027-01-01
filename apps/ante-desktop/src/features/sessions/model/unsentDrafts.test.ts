import { expect, it } from "vitest";
import { keepDraft } from "../../../shared/lib/keptDraft";
import { offerAttachments, setComposerDraft, setComposerMode } from "./draftCache";
import type { Attachment } from "./session";
import { chatIsGone, unsentDrafts } from "./unsentDrafts";

const none = new Set<string>();
const kept = () => false;
const ids = (open: ReadonlySet<string> = none, deleted: (id: string) => boolean = kept) =>
  [...unsentDrafts(open, deleted)].map((key) => key.split(" ")[0]).sort();
const file = (id: string) => ({ id, name: id, mimeType: "text/plain", kind: "file", size: 1 }) as Attachment;

it("finds what was typed or attached in any chat, and nothing in spaces", () => {
  setComposerDraft("typed", "half a thought");
  setComposerDraft("spaces", "  \n ");
  const leave = offerAttachments("files", () => [file("a")]);
  setComposerMode("items", { plan: false, operator: false, delegate: false, workers: 1, fleet: { kind: "swarm", items: "one" } as never });
  keepDraft("btw-texts:side", { tab: "a question beside it", other: " " });
  keepDraft("btw-texts:side-empty", { tab: " " });
  expect(ids()).toEqual(["files", "items", "side", "typed"]);
  // Its pane is closed now.
  leave();
  expect(ids()).toContain("files");
});

it("keeps its key while nothing changes, and takes another one when something does", () => {
  setComposerDraft("same", "one");
  const key = () => [...unsentDrafts(none, kept)].find((entry) => entry.startsWith("same "));
  const before = key();
  setComposerDraft("same", "one ");
  expect(key()).toBe(before);
  setComposerDraft("same", "two");
  expect(key()).not.toBe(before);
});

it("leaves out a chat that nobody can open any more", () => {
  setComposerDraft("deleted", "text");
  setComposerDraft("closed", "text");
  chatIsGone("closed");
  expect(ids(none, (id) => id === "deleted")).not.toEqual(expect.arrayContaining(["deleted"]));
  expect(ids()).not.toContain("closed");
  expect(ids(new Set(["closed"]))).toContain("closed");
});

it("counts an edit of a waiting message with its chat", () => {
  keepDraft("queue-edit:remote:box:busy:m1", "half of the new text");
  keepDraft("queue-edit:idle:m2", "  ");
  expect(ids()).toContain("remote:box:busy");
  expect(ids()).not.toContain("idle");
  expect(ids(none, (id) => id === "remote:box:busy")).not.toContain("remote:box:busy");
  keepDraft("queue-edit:remote:box:busy:m1", undefined);
  keepDraft("queue-edit:idle:m2", undefined);
});

it("does not count a form whose text was taken out again", () => {
  const forms = () => ids().filter((id) => id.startsWith("form:"));
  const schedule = { scheduleKind: "daily", time: "09:00" };
  const cases: [string, unknown, unknown][] = [
    ["debt-resolution:/w/app", { D1: "", D2: " " }, { D1: "", D2: "done in the parser" }],
    ["debt:/w/app", { title: "", detail: "", area: "" }, { title: "", detail: "slow", area: "" }],
    ["habit:a", { name: " ", instructions: "", schedule }, { name: "Tidy", instructions: "", schedule }],
    ["question:s:1:[]", { step: 1, answers: { q: [] }, custom: { q: "" } }, { step: 0, answers: { q: ["yes"] }, custom: {} }],
  ];
  for (const [key, empty, written] of cases) {
    keepDraft(key, empty);
    expect(forms(), key).toEqual([]);
    keepDraft(key, written);
    expect(forms(), key).toEqual([`form:${key}`]);
    keepDraft(key, undefined);
  }
});

it("counts a form with text in it once, and forgets it when it is saved", () => {
  const forms = () => ids().filter((id) => id.startsWith("form:"));
  keepDraft("inbox-comment:acme/shop#1", "  ");
  keepDraft("market-alert-id", "a1");
  keepDraft("new-branch:/w/app", "topic");
  keepDraft("automation:new", null);
  expect(forms()).toEqual([]);
  keepDraft("inbox-comment:acme/shop#1", "half a comment");
  keepDraft("automation:a1", { name: "Nightly" });
  keepDraft("market-alert", { price: "10" });
  expect(forms()).toEqual(["form:automation:a1", "form:inbox-comment:acme/shop#1", "form:market-alert"]);
  for (const key of ["inbox-comment:acme/shop#1", "automation:a1", "market-alert"]) keepDraft(key, undefined);
  expect(forms()).toEqual([]);
});
