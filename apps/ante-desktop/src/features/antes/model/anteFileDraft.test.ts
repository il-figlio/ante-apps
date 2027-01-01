import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { flushPendingSaves } from "../../../shared/lib/pendingSaves";

const saveAnteFile = vi.hoisted(() => vi.fn());
vi.mock("./anteFiles", async (real) => ({ ...(await real<object>()), saveAnteFile }));
const { AnteFileConflict } = await import("./anteFiles");
const { anteFileDraft, openAnteFile, saveAnteFileDraft, showAnteFile, takeTheirs, writeAnteFileDraft } = await import("./anteFileDraft");

/** The file as Rust keeps it: a save names the version it is over. */
let disk = { text: "A", version: 1 };
let gate: Promise<void> | undefined;
let fails: string | undefined;
let ante = 0;
let close = () => {};
const id = () => `ante-${ante}`;
const write = (text: string) => writeAnteFileDraft(id(), "soul", text);
const save = (options: Parameters<typeof saveAnteFileDraft>[2] = {}) => saveAnteFileDraft(id(), "soul", options);
const draft = () => anteFileDraft(id(), "soul")!;
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  ante++;
  disk = { text: "A", version: 1 };
  gate = fails = undefined;
  saveAnteFile.mockReset().mockImplementation(async (_id: string, _file: string, text: string, expected?: string) => {
    await gate;
    if (fails) throw new Error(fails);
    if (expected !== undefined && expected !== String(disk.version)) throw new AnteFileConflict();
    disk = { text, version: disk.version + 1 };
    return String(disk.version);
  });
  showAnteFile(id(), "soul", "A", "1");
  close = openAnteFile(id(), "soul");
});
afterEach(async () => {
  gate = fails = undefined;
  if (anteFileDraft(id(), "soul")) takeTheirs(id(), "soul", disk.text, String(disk.version));
  close();
  await tick();
});

it("text put back during a slow save is saved after it", async () => {
  let go!: () => void;
  gate = new Promise((resolve) => (go = resolve));
  write("B");
  const saving = save();
  write("A");
  void save();
  go();
  await saving;
  expect(disk.text).toBe("A");
  expect(draft()).toMatchObject({ text: "A", conflict: false });
});

it("two saves in a row are no conflict with each other", async () => {
  write("B");
  void save();
  write("C");
  await save();
  expect(disk.text).toBe("C");
  expect(draft().conflict).toBe(false);
});

it("a page that closes with the cursor in the field saves, and forgets the draft", async () => {
  write("B");
  close();
  await tick();
  expect(disk.text).toBe("B");
  expect(anteFileDraft(id(), "soul")).toBeUndefined();
});

it("text whose save failed or met a newer version is there when the page opens again", async () => {
  fails = "disk full";
  write("mine");
  close();
  await tick();
  expect(draft()).toMatchObject({ text: "mine", error: "disk full" });
  fails = undefined;
  disk = { text: "theirs", version: 9 };
  close = openAnteFile(id(), "soul");
  showAnteFile(id(), "soul", "theirs", "9");
  await save();
  expect(draft()).toMatchObject({ text: "mine", conflict: true });
  expect(disk.text).toBe("theirs");
  await save({ shown: "9", overwrite: true });
  expect(disk.text).toBe("mine");
  // The page still shows the old version until it is read again: that is no newer one.
  showAnteFile(id(), "soul", "theirs", "9");
  expect(draft()).toMatchObject({ text: "mine", conflict: false });
});

it("Keep mine goes over the version on the page, not over one that came after it", async () => {
  write("mine");
  disk = { text: "theirs", version: 2 };
  await save();
  showAnteFile(id(), "soul", "theirs", "2");
  disk = { text: "theirs, later", version: 3 };
  await save({ shown: "2", overwrite: true });
  expect(disk.text).toBe("theirs, later");
  expect(draft()).toMatchObject({ text: "mine", conflict: true });
  await save({ shown: "3", overwrite: true });
  expect(disk.text).toBe("mine");
  expect(draft().conflict).toBe(false);
});

it("a newer version replaces a text without changes only", () => {
  showAnteFile(id(), "soul", "theirs", "2");
  expect(draft().text).toBe("theirs");
  write("mine");
  showAnteFile(id(), "soul", "later", "3");
  expect(draft().text).toBe("mine");
});

it("quitting saves it, and is told when that does not work", async () => {
  write("B");
  await flushPendingSaves();
  expect(disk.text).toBe("B");
  fails = "disk full";
  write("C");
  await expect(flushPendingSaves()).rejects.toThrow("disk full");
});
