import { expect, it, vi } from "vitest";

const send = vi.hoisted(() => vi.fn(async (_input: Record<string, unknown>) => undefined));
vi.mock("../../../integrations/harness/core/registry", () => ({
  sendHarnessTurn: send,
  cancelHarnessTurn: vi.fn(),
  respondHarnessApproval: vi.fn(),
  respondHarnessQuestion: vi.fn(),
}));
import { requestOutgoingHandoff } from "./handoffTurn";

it.each([true, false])("the summary before a switch runs in the phone's sandbox when its turn does: %s", async (sandbox) => {
  await requestOutgoingHandoff({ harness: "claude", sessionId: "s", cwd: "/w", model: "m", userRequest: "Go on", sandbox });
  expect(send.mock.lastCall![0]).toMatchObject({ sandbox, runtimeMode: "supervised" });
});
