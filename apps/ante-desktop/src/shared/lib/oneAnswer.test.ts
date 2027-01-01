import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { ANSWER_GAP_MS, isOwnAnswer, isOwnDenial, resetAnswers } from "./oneAnswer";

beforeEach(resetAnswers);

it("the second click of a double click is no answer, wherever it lands", () => {
  const clock = vi.spyOn(performance, "now").mockReturnValue(1_000);
  try {
    expect(isOwnAnswer({ detail: 1 })).toBe(true);
    clock.mockReturnValue(1_000 + ANSWER_GAP_MS - 1);
    expect(isOwnAnswer({ detail: 1 })).toBe(false);
    clock.mockReturnValue(1_000 + ANSWER_GAP_MS);
    expect(isOwnAnswer({ detail: 1 })).toBe(true);
    // A slow double click, as the Mac may be set to.
    clock.mockReturnValue(9_000);
    expect(isOwnAnswer({ detail: 2 })).toBe(false);
    // From the keyboard.
    expect(isOwnAnswer({ detail: 0 })).toBe(true);
  } finally {
    clock.mockRestore();
  }
});

it("every list of requests, where the next one may move under the pointer, asks this", () => {
  for (const [file, buttons] of [
    ["features/sessions/ui/ApprovalToasts.tsx", 2],
    ["features/sessions/ui/DelegatedApprovals.tsx", 2],
    ["features/sessions/ui/AgentTranscript.tsx", 2],
    ["features/parallel/ui/ParallelSidebarGroups.tsx", 2],
    ["features/mobile/ui/OperatorApprovals.tsx", 3],
    ["features/connections/ui/RemoteBrowserPanel.tsx", 2],
    ["features/sessions/ui/QuestionForm.tsx", 1],
  ] as const)
    expect(readFileSync(join(process.cwd(), "src", file), "utf8").match(/isOwn(?:Answer|Denial)\(event\)/g), file).toHaveLength(buttons);
});

const at = (clientX: number, clientY: number) => ({ detail: 1, clientX, clientY });

it("a denial is taken at once, only not from the second click of a double click", () => {
  expect(isOwnAnswer(at(5, 5))).toBe(true);
  expect(isOwnDenial(at(5, 5))).toBe(true);
  expect(isOwnDenial({ detail: 2 })).toBe(false);
  // And the click after it does not allow the next request.
  expect(isOwnAnswer(at(5, 5))).toBe(false);
});

it("another request that is shown as well is answered at once, also from the keyboard", () => {
  expect(isOwnAnswer(at(5, 5))).toBe(true);
  // The hand moves a little in a double click.
  expect(isOwnAnswer(at(9, 3))).toBe(false);
  expect(isOwnAnswer(at(5, 90))).toBe(true);
  expect(isOwnAnswer(at(300, 90))).toBe(true);
  const [one, other] = [{}, {}];
  expect(isOwnAnswer({ detail: 0, currentTarget: one })).toBe(true);
  // The key is still held down, and the button is the next request's by now.
  expect(isOwnAnswer({ detail: 0, currentTarget: one })).toBe(false);
  expect(isOwnAnswer({ detail: 0, currentTarget: other })).toBe(true);
});
