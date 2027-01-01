import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { Alert } from "react-native";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { CommandIdentityError } from "@/features/workspace/pendingCommands";
import { SessionErrorSheet } from "@/features/sessions/SessionErrorSheet";
import { CONTINUE_FROM_SAVED_LABEL } from "@/features/sessions/sessionError";

const desktop = vi.hoisted(() => ({ sendMessage: vi.fn(), mode: "supervised" }));
vi.mock("expo-router", () => ({ router: { push: vi.fn() } }));
vi.mock("react-native", () => {
  const View = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    Alert: { alert: vi.fn() },
    ScrollView: View,
    View,
    Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
    StyleSheet: { hairlineWidth: 1 },
    useWindowDimensions: () => ({ width: 390, height: 800 }),
  };
});
vi.mock("@expo/ui", () => ({
  BottomSheet: ({ children }: { children?: ReactNode }) => <section>{children}</section>,
  RNHostView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("@/ui/Icon", () => ({ Icon: () => null }));
vi.mock("@/ui/LiquidView", () => ({
  LiquidView: ({ children, onPress, accessibilityLabel }: { children?: ReactNode; onPress?: () => void; accessibilityLabel?: string }) => (
    <button aria-label={accessibilityLabel} onClick={onPress}>{children}</button>
  ),
}));
vi.mock("@/ui/theme", () => ({
  themedStyles: () => () => new Proxy({}, { get: () => ({}) }),
  useColors: () => ({}),
  withAlpha: () => "#000",
}));
vi.mock("@/features/connection/ConnectionProvider", () => ({
  useConnection: () => ({ catalog: { compat: { features: ["continueFromSaved"] } } }),
}));
vi.mock("@/features/workspace/WorkspaceProvider", () => ({
  useWorkspace: () => ({ sendMessage: desktop.sendMessage }),
}));
vi.mock("@/features/models/sessionChoice", () => ({ useShownMode: () => desktop.mode }));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const onDismiss = vi.fn();
beforeEach(() => {
  vi.clearAllMocks();
  host = document.createElement("div");
  root = createRoot(host);
  act(() => root.render(
    <SessionErrorSheet message="Could not resume" isPresented onDismiss={onDismiss} conversationId="session" continueFromSaved />,
  ));
});
afterEach(() => act(() => root.unmount()));
const continueButton = () => host.querySelector<HTMLButtonElement>(`[aria-label="${CONTINUE_FROM_SAVED_LABEL}"]`)!;

// Finding 10: a Continue that sent nothing said nothing.
it("says why Continue sent nothing, once, and can be tried again", async () => {
  desktop.sendMessage.mockRejectedValueOnce(new CommandIdentityError(
    "The permissions change was refused, so nothing was sent. This session is busy", "changeNotMade",
  ));
  await act(async () => continueButton().click());
  expect(desktop.sendMessage).toHaveBeenCalledWith("session", "", [], { continueFromSaved: true, shownMode: "supervised" });
  expect(Alert.alert).toHaveBeenCalledTimes(1);
  expect(Alert.alert).toHaveBeenCalledWith("Couldn’t continue", "The permissions change was refused, so nothing was sent. This session is busy");
  desktop.sendMessage.mockResolvedValueOnce(undefined);
  await act(async () => continueButton().click());
  expect(desktop.sendMessage).toHaveBeenCalledTimes(2);
  expect(Alert.alert).toHaveBeenCalledTimes(1);
});

it("says a Continue whose reply was lost may have gone", async () => {
  desktop.sendMessage.mockRejectedValueOnce(new Error("timed out"));
  await act(async () => continueButton().click());
  expect(Alert.alert).toHaveBeenCalledWith("Delivery not confirmed", "Your message may have arrived. Check the conversation before sending again.");
});
