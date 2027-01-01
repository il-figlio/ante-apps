import { beforeEach, expect, it, vi } from "vitest";
import { discardAsked, keptText } from "./discardAsked";
import type { GitChangedFile } from "../../../platform/tauri/fs";

const disk = vi.hoisted(() => new Map<string, string>());
const native = vi.hoisted(() => ({ versions: undefined as Promise<void> | undefined }));
vi.mock("../../../platform/tauri/fs", () => ({
  gitDiscardVersions: async (_cwd: string, relatives: string[]) => {
    await native.versions;
    return relatives.map((relative) =>
      relative === "nested/" ? { relative, version: null, problem: "nested/ is a folder" } : { relative, version: disk.get(relative), problem: null },
    );
  },
  gitFileDiff: async (_cwd: string, relative: string) => ({ current: disk.get(relative) }),
  gitDiscardFile: async (_cwd: string, relative: string, version: string) => {
    if (relative === "locked") throw "locked was not discarded: no permission";
    if (disk.get(relative) !== version) return `${relative} changed since you were asked`;
    disk.delete(relative);
    return null;
  },
}));
const files = (...names: string[]) => names.map((relative) => ({ relative, path: `/w/${relative}`, status: "modified" }) as GitChangedFile);

beforeEach(() => {
  native.versions = undefined;
  disk.clear();
  disk.set("a", "1").set("b", "1").set("locked", "1");
});

it("discards the versions it asked about, goes on after one that stays, and says why each stays", async () => {
  const result = await discardAsked("/w", files("nested/", "b", "locked", "a"), async () => {
    disk.set("b", "2");
    return true;
  });
  expect(result!.discarded).toEqual(["a"]);
  expect(disk.get("b")).toBe("2");
  expect(keptText(result!.kept)).toBe("nested/ is a folder\nb changed since you were asked\nlocked was not discarded: no permission");
});

it("asks only once it is known what the files hold", async () => {
  let known!: () => void;
  native.versions = new Promise((resolve) => (known = resolve));
  const ask = vi.fn(async () => false);
  const answer = discardAsked("/w", files("a"), ask);
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect(ask).not.toHaveBeenCalled();
  known();
  expect(await answer).toBeNull();
  expect(ask).toHaveBeenCalledOnce();
  expect(disk.has("a")).toBe(true);
});

it("does not ask when nothing can be discarded, or when the screen showed another text", async () => {
  const ask = vi.fn(async () => true);
  expect((await discardAsked("/w", files("nested/"), ask))!.kept).toHaveLength(1);
  expect((await discardAsked("/w", files("a"), ask, "0"))!.discarded).toEqual([]);
  expect(ask).not.toHaveBeenCalled();
  expect((await discardAsked("/w", files("a"), ask, "1"))!.discarded).toEqual(["a"]);
});

it("refuses a listed change whose answer would now delete the file", async () => {
  const ask = vi.fn(async () => true);
  disk.set("a", "untracked:1");
  const result = await discardAsked("/w", files("a"), ask);
  expect(result!.discarded).toEqual([]);
  expect(result!.kept).toHaveLength(1);
  expect(disk.has("a")).toBe(true);
  const [file] = files("a");
  expect((await discardAsked("/w", [{ ...file, status: "untracked" }], ask))!.discarded).toEqual(["a"]);
});
