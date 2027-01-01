import type { UpdateController, UpdateState } from "./updateMachine";

export type CheckDialogs = { message(text: string, title: string): Promise<unknown> };

/** What the owner hears after choosing "Check for Updates…" from the app menu. Updates themselves surface as the banner. */
export function manualCheckMessage(state: UpdateState): string | null {
  switch (state.phase) {
    case "disabled":
    case "managed":
      return state.disabledReason ?? "Updates are off in this build.";
    case "current":
      return state.lastError ?? "No newer version was offered. Updates don’t compare builds of the same version.";
    case "error":
      return `Couldn't check for updates.\n\n${state.lastError ?? ""}`.trim();
    default:
      return null; // available: the banner is the answer
  }
}

export async function runManualCheck(controller: UpdateController, dialogs: CheckDialogs): Promise<void> {
  await controller.start();
  const state = await controller.checkNow({ manual: true });
  const text = manualCheckMessage(state);
  if (text) await dialogs.message(text, "Ante Desktop");
}
