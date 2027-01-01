import { act } from "react";
import { createRoot } from "react-dom/client";
import { ActionSheetIOS, Alert } from "react-native";
import { beforeEach, expect, it, vi } from "vitest";

import { LinkError } from "@/features/connection/linkError";
import { useSessionActions } from "@/features/sessions/useSessionActions";
import type { SessionSummary } from "@/features/workspace/types";

const app = vi.hoisted(() => ({ methods: [] as string[], rename: vi.fn() }));
vi.mock("expo-haptics", () => ({ impactAsync: vi.fn(), ImpactFeedbackStyle: {} }));
vi.mock("react-native", () => ({
  ActionSheetIOS: { showActionSheetWithOptions: vi.fn() },
  Alert: { alert: vi.fn(), prompt: vi.fn() },
}));
vi.mock("@/ui/theme", () => ({ useScheme: () => "dark" }));
vi.mock("@/features/workspace/WorkspaceProvider", () => ({
  useWorkspace: () => ({ supports: (method: string) => app.methods.includes(method), renameSession: app.rename }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let actions: ReturnType<typeof useSessionActions>;
function Probe() {
  actions = useSessionActions(() => {});
  return null;
}
beforeEach(() => vi.clearAllMocks());

it.each([
  [["session.rename", "session.archive"], ["Rename", "Archive", "Cancel"]],
  [["session.archive"], ["Archive", "Cancel"]],
  [[], null],
])("lists what a host with %j serves", (methods, options) => {
  app.methods = methods;
  act(() => createRoot(document.createElement("div")).render(<Probe />));
  actions.showActions({ id: "s", title: "S" } as SessionSummary);
  const show = vi.mocked(ActionSheetIOS.showActionSheetWithOptions);
  if (!options) return expect(show).not.toHaveBeenCalled();
  expect(show.mock.lastCall![0]).toMatchObject({ options, cancelButtonIndex: options.length - 1 });
});

it.each([
  [new LinkError("Enter a title under 200 characters", "desktop", "invalid"),
    "Could not rename the session", "Enter a title under 200 characters"],
  [new LinkError("connection lost: timed out", "link", null),
    "Rename not confirmed", "The session may have been renamed. Check your desktop before trying again."],
])("tells a refused rename from one whose reply was lost: %s", async (failure, title, message) => {
  app.rename.mockRejectedValueOnce(failure);
  act(() => createRoot(document.createElement("div")).render(<Probe />));
  actions.rename({ id: "s", title: "S" } as SessionSummary);
  const buttons = vi.mocked(Alert.prompt).mock.lastCall![2] as { onPress?: (title?: string) => void }[];
  await act(async () => buttons[1]!.onPress!("New title"));
  expect(Alert.alert).toHaveBeenCalledWith(title, message);
});
