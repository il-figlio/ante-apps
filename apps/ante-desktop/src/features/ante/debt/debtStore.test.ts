import { beforeEach, describe, expect, it, vi } from "vitest";

const fs = vi.hoisted(() => ({
  files: new Map<string, string>(),
  readError: null as Error | null,
  writes: 0,
}));

vi.mock("../../../platform/tauri/fs", () => ({
  createPath: vi.fn(async () => undefined),
  readTextFile: vi.fn(async (path: string) => {
    if (fs.readError) throw fs.readError;
    const text = fs.files.get(path);
    if (text === undefined) throw new Error("No such file (os error 2)");
    return text;
  }),
  writeTextFile: vi.fn(async (path: string, text: string) => {
    fs.writes += 1;
    fs.files.set(path, text);
  }),
}));

import { mutateDebt } from "./debtStore";

const PATH = "/proj/.ante/debt.json";
const log = (ids: string[]) =>
  JSON.stringify({
    version: 1,
    items: ids.map((id) => ({ id, title: `t ${id}`, status: "open" })),
  });

beforeEach(() => {
  fs.files.clear();
  fs.readError = null;
  fs.writes = 0;
});

describe("mutateDebt", () => {
  it("applies the change to what is on disk now", async () => {
    fs.files.set(PATH, log(["D-001", "D-002"]));
    const next = await mutateDebt("/proj", {
      type: "add",
      input: { title: "new" },
    });
    expect(next.items.map((i) => i.id)).toEqual(["D-001", "D-002", "D-003"]);
    expect(JSON.parse(fs.files.get(PATH)!).items).toHaveLength(3);
  });

  it("writes nothing when the read fails", async () => {
    fs.files.set(PATH, "{ not json");
    await expect(
      mutateDebt("/proj", { type: "add", input: { title: "x" } }),
    ).rejects.toThrow();
    expect(fs.writes).toBe(0);
  });
});
