import { expect, it, vi } from "vitest";
import { createPhoneCommandHandler, type PhoneCommandDeps } from "./phoneCommandHandler";
import { newSession } from "../../features/sessions/model/session";
import { mobileUsageLimit } from "../../features/sessions/model/usageLimit";

function fixture(cwd: string, automatic = false) {
  const session = { ...newSession("codex", cwd), usageLimit: automatic ? { resetsAt: Date.now() + 60000 } : {} };
  const actions = { resume: vi.fn(async () => true), automatic: vi.fn() };
  const rename = vi.fn();
  const handle = createPhoneCommandHandler(() => ({
    sessionsRef: { current: [session] }, ensureOpenSessionRef: { current: async () => session },
    mobileUsageActions: { current: actions }, mobileUsagePending: { current: new Set() },
    renameSession: rename,
  } as unknown as PhoneCommandDeps));
  return { session, handle, actions, rename };
}

it.each([true, false])("forwards only the router's command ID for recovery (automatic=%s)", async automatic => {
  const { session, handle, actions } = fixture("/fixture", automatic);
  const id = "11111111-1111-4111-8111-111111111111:continue";
  await handle(automatic ? "session.resumeUsageAtReset" : "session.resumeUsage", {
    conversationId: session.id, token: mobileUsageLimit(session)!.token, enabled: true, commandId: "ignored",
  }, id);
  if (automatic) expect(actions.automatic).toHaveBeenCalledWith(session.id, true, true, id);
  else expect(actions.resume).toHaveBeenCalledWith(session.id, true, id);
});

it("refuses remote rename before calling the desktop store", async () => {
  const { session, handle, rename } = fixture("remote://host/project");
  await expect(handle("session.rename", { conversationId: session.id, title: "Title" }, "id")).rejects.toThrow(/renamed/);
  expect(rename).not.toHaveBeenCalled();
});
