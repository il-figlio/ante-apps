import { expect, it } from "vitest";
import { createChatHolds } from "./chatHolds";
import { newSession } from "./session";
import { addWaiting, endWaiting } from "./waitingMessage";

it("only a chat that ends takes nothing new; every held one stays in memory until its hold is released", () => {
  const released: string[][] = [];
  const holds = createChatHolds((ids) => released.push([...ids]));
  const chats = ["a", "b", "c", "d"].map((id) => ({ ...newSession("claude", "/w"), id }));
  const taken = [holds.take("delete", ["a"]), holds.take("reset", ["b"]), holds.take("worktree", [])];
  taken[2].add("c");
  const move = holds.take("move", ["d"], "/tree");
  expect(["a", "b", "c", "d"].map((id) => !!holds.refusal(id))).toEqual([true, true, false, false]);
  expect(["a", "b", "c", "d"].map((id) => holds.removing.has(id))).toEqual([true, true, true, false]);
  expect(holds.moving.has("d")).toBe(true);
  expect(holds.targets()).toEqual(["/tree"]);
  expect(holds.kept(chats)).toEqual(["a", "b", "c", "d"]);
  for (const hold of [...taken, move]) hold.release();
  move.release();
  expect(released).toEqual([["a"], ["b"], ["c"], ["d"]]);
  expect(holds.kept(chats)).toEqual([]);
  expect(holds.refusal("a")).toBeNull();
});

it("two operations on one chat: the end of one does not free it from the other", () => {
  const holds = createChatHolds(() => undefined);
  const first = holds.take("worktree", ["a"]);
  const second = holds.take("delete", ["a"]);
  second.release();
  expect(holds.held.has("a")).toBe(true);
  first.release();
  expect(holds.held.has("a")).toBe(false);
});

it("a chat with a message on its way stays in memory", () => {
  const holds = createChatHolds(() => undefined);
  const chat = addWaiting({ ...newSession("claude", "/w"), id: "a" }, { id: "m", text: "hi", attachments: [] });
  expect(holds.kept([chat])).toEqual(["a"]);
  endWaiting("m");
  expect(holds.kept([chat])).toEqual([]);
});
