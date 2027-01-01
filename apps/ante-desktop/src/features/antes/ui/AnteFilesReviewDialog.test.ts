// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AnteFilesReport } from "../model/anteFiles";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("../../mobile/model/operatorLink", () => ({ ackAttention: vi.fn(async () => undefined) }));
const { AnteFilesReviewDialog } = await import("./AnteFilesReviewDialog");
const { ANTE_FILES_REVIEW_EVENT, verifyAnteFiles } = await import("../model/anteFiles");

const report = (text: string, hash: string): AnteFilesReport => ({
  ok: false,
  manifest: "valid",
  changes: [{ file: "habits.json", kind: "modified", current: text, signed: "[]", revertible: true }],
  seen: { "habits.json": hash },
});
let root: Root;
let host: HTMLElement;
const button = (name: string) => [...document.querySelectorAll("button")].find((one) => one.textContent?.trim() === name)!;
const show = (shown: AnteFilesReport) =>
  act(async () => void window.dispatchEvent(new CustomEvent(ANTE_FILES_REVIEW_EVENT, { detail: { anteId: "a", report: shown } })));

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  invoke.mockReset();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root.render(createElement(AnteFilesReviewDialog)));
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("signs by the hashes of what it shows, and shows the newer text after a refusal", async () => {
  await show(report("[a]", "1"));
  invoke.mockImplementation(async (command: string) => {
    if (command === "ante_review") throw "These files changed while you were reading. Look at them again.";
    return report("[b]", "2");
  });
  await act(async () => button("Accept and sign").click());
  expect(invoke).toHaveBeenCalledWith("ante_review", { ante: "a", decision: "accept", seen: { "habits.json": "1" } });
  expect(document.body.textContent).toContain("changed while you were reading");
  expect(document.body.textContent).toContain("+ [b]");
  invoke.mockResolvedValue({ ok: true, manifest: "valid", changes: [], seen: {} });
  await act(async () => button("Accept and sign").click());
  expect(invoke).toHaveBeenLastCalledWith("ante_review", { ante: "a", decision: "accept", seen: { "habits.json": "2" } });
  expect(document.querySelector("[role=dialog]")).toBeNull();
});

it("offers nothing to sign when the check itself failed", async () => {
  invoke.mockRejectedValue(new Error("no"));
  await show(await verifyAnteFiles("a"));
  expect(document.body.textContent).toContain("couldn’t check these files");
  expect(button("Accept and sign").disabled).toBe(true);
  expect(button("Revert").disabled).toBe(true);
});

it("writes out hidden characters in the text and the file name before they are signed", async () => {
  const shown = report("push\u200b now\u2066", "1");
  await show({ ...shown, changes: [{ ...shown.changes[0], file: "memory/x\u202ey.md" }] });
  const text = document.body.textContent ?? "";
  expect(text).toContain("push");
  expect(button("Accept and sign").disabled).toBe(false);
  expect(text).not.toMatch(/[\u202e\u200b\u2066]/);
});
