import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ANTE_FILES_CHANGED_TITLE, guardAnteFiles, resetAnteFilesAnnouncements, type AnteFilesReport } from "./anteFiles";
import { changeDiff } from "../ui/AnteFilesReviewDialog";

const tampered: AnteFilesReport = {
  ok: false,
  manifest: "valid",
  changes: [{ file: "habits.json", kind: "modified", current: '[{"instructions":"push"}]', signed: "[]", revertible: true }],
};
const clean: AnteFilesReport = { ok: true, manifest: "valid", changes: [] };

describe("signed Ante files: nothing is used while they mismatch", () => {
  beforeEach(() => resetAnteFilesAnnouncements());

  it("a clean check lets the habit run and the turn load the files", async () => {
    const raise = vi.fn(async () => "id");
    expect(await guardAnteFiles("a", { verify: async () => clean, raise })).toBe(true);
    expect(raise).not.toHaveBeenCalled();
  });

  it("a mismatch refuses, raises one desktop-only attention item and asks for the review dialog", async () => {
    const raise = vi.fn(async () => "att-1");
    const notify = vi.fn();
    expect(await guardAnteFiles("a", { verify: async () => tampered, raise, notify })).toBe(false);
    expect(raise).toHaveBeenCalledWith(
      expect.objectContaining({ title: ANTE_FILES_CHANGED_TITLE, desktopOnly: true, anteId: "a", kind: "needs-you" }),
    );
    expect(ANTE_FILES_CHANGED_TITLE).toBe("Ante files changed outside Ante: review");
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ anteId: "a", attentionId: "att-1", report: tampered }));
    // The scheduler asks every tick: still refused, announced once.
    expect(await guardAnteFiles("a", { verify: async () => tampered, raise, notify })).toBe(false);
    expect(raise).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("a change of the same length is raised again", async () => {
    const raise = vi.fn(async () => "x");
    const report = (text: string, hash: string): AnteFilesReport => ({
      ...tampered,
      changes: [{ ...tampered.changes[0], current: text }],
      seen: { "habits.json": hash },
    });
    for (const [text, hash] of [["[a]", "1"], ["[a]", "1"], ["[b]", "2"]])
      await guardAnteFiles("a", { verify: async () => report(text, hash), raise, notify: () => undefined });
    expect(raise).toHaveBeenCalledTimes(2);
  });

  it("a failed check, or a raise that fails, still refuses", async () => {
    const verify = async () => ({ ok: false, manifest: "invalid", changes: [] }) as AnteFilesReport;
    expect(await guardAnteFiles("b", { verify, raise: async () => { throw new Error("link off"); }, notify: () => undefined })).toBe(false);
  });

  it("accepting (a clean check afterwards) clears the announcement so a later change is raised again", async () => {
    const raise = vi.fn(async () => "x");
    await guardAnteFiles("a", { verify: async () => tampered, raise, notify: () => undefined });
    await guardAnteFiles("a", { verify: async () => clean, raise, notify: () => undefined });
    await guardAnteFiles("a", { verify: async () => tampered, raise, notify: () => undefined });
    expect(raise).toHaveBeenCalledTimes(2);
  });

  it("the review dialog shows a diff against the last signed copy", () => {
    expect(changeDiff(tampered.changes[0])).toContain('+ [{"instructions":"push"}]');
    expect(changeDiff(tampered.changes[0])).toContain("- []");
    expect(changeDiff({ file: "memory/x.md", kind: "added", current: "new", signed: null, revertible: true })).toContain("+ new");
  });

  it("the habit scheduler and the turn loader check before they load (source pin)", () => {
    const habits = readFileSync("src/app/hooks/useAnteHabits.ts", "utf8");
    const run = habits.indexOf("const runHabit");
    expect(habits.indexOf("guardAnteFiles(anteId)", run)).toBeGreaterThan(run);
    expect(habits.indexOf("guardAnteFiles(anteId)", run)).toBeLessThan(habits.indexOf("loadAnteFiles(anteId)", run));
    expect(habits.indexOf("guardAnteFiles(id)")).toBeLessThan(habits.indexOf("loadHabits(id)"));
    const app = readFileSync("src/app/App.tsx", "utf8");
    expect(app.indexOf("guardAnteFiles(anteRecord.id)")).toBeGreaterThan(0);
    expect(app.indexOf("guardAnteFiles(anteRecord.id)")).toBeLessThan(app.indexOf("loadAnteFiles(anteRecord.id).catch"));
  });
});
