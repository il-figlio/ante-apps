import { expect, it, vi } from "vitest";
import { newFileTab } from "../../workspace/model/layout";
import { closingConfirmed } from "./closingFiles";
import { noteEdit } from "./editorDrafts";
import { trackFileWork } from "./fileWrites";

const file = (id: string, terminal = false) => ({ ...newFileTab(`/w/${id}`, "/w"), id, terminal });

it("asks about an edit made while the terminals are looked at, and closes nothing that was refused", async () => {
  const dirty = new Set<string>();
  const discard = vi.fn(async () => false);
  const closeTerminals = vi.fn(async () => {
    dirty.add("a");
    noteEdit();
    return true;
  });
  const files = () => [file("a"), file("t", true)];
  expect(await closingConfirmed({ files, dirty: (id) => dirty.has(id), discard, closeTerminals })).toBe(false);
  expect(discard).toHaveBeenCalledTimes(1);
  // Agreed to: neither question is repeated.
  discard.mockResolvedValue(true);
  expect(await closingConfirmed({ files, dirty: (id) => dirty.has(id), discard, closeTerminals: async () => true })).toBe(true);
  expect(discard).toHaveBeenCalledTimes(2);
});

it("asks again about a file that is edited during the question, and about a terminal opened meanwhile", async () => {
  const open = [file("a")];
  const discard = vi.fn(async () => {
    if (discard.mock.calls.length === 1) {
      noteEdit();
      open.push(file("t", true));
    }
    return true;
  });
  const closeTerminals = vi.fn(async () => true);
  expect(await closingConfirmed({ files: () => open, dirty: (id) => id === "a", discard, closeTerminals })).toBe(true);
  expect(discard).toHaveBeenCalledTimes(2);
  expect(closeTerminals).toHaveBeenCalledTimes(1);
});

it("waits for a save that is under way before it asks", async () => {
  let dirty = true;
  let written!: () => void;
  void trackFileWork(new Promise<void>((resolve) => (written = resolve)));
  const discard = vi.fn(async () => false);
  const closing = closingConfirmed({ files: () => [file("a")], dirty: () => dirty, discard, closeTerminals: async () => true });
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect(discard).not.toHaveBeenCalled();
  dirty = false;
  written();
  expect(await closing).toBe(true);
  expect(discard).not.toHaveBeenCalled();
});
