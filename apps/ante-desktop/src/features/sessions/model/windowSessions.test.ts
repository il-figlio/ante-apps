import { beforeEach, expect, it, vi } from "vitest";

const { invoke, emit } = vi.hoisted(() => ({ invoke: vi.fn(), emit: vi.fn(async () => undefined) }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/api/event", () => ({ emit }));

import { ANTE_REPORT_EVENT, forwardAnteReport, loadUnlessElsewhere } from "./windowSessions";
import type { QueuedMessage } from "./session";

const message: QueuedMessage = { id: "ante-completion-1", text: "done", attachments: [], origin: "phone" };

beforeEach(() => {
  invoke.mockReset();
  emit.mockClear();
});

it("hands a report to the window that has the Ante's chat, with its origin", async () => {
  invoke.mockResolvedValue(true);
  await forwardAnteReport("ante-1", message);
  expect(invoke).toHaveBeenCalledWith("workspace_session_elsewhere", { sessionId: "ante-1" });
  expect(emit).toHaveBeenCalledWith(ANTE_REPORT_EVENT, { anteId: "ante-1", message });
});

it("sends nothing when no other window has it", async () => {
  invoke.mockResolvedValue(false);
  await forwardAnteReport("ante-1", message);
  expect(emit).not.toHaveBeenCalled();
});

it("keeps no early copy of a chat another window has, before or after reading it", async () => {
  const load = vi.fn(async () => "copy");
  invoke.mockResolvedValue(true);
  expect(await loadUnlessElsewhere("s1", load)).toBeNull();
  expect(load).not.toHaveBeenCalled();
  invoke.mockReset().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  expect(await loadUnlessElsewhere("s1", load)).toBeNull();
  invoke.mockReset().mockResolvedValue(false);
  expect(await loadUnlessElsewhere("s1", load)).toBe("copy");
});
