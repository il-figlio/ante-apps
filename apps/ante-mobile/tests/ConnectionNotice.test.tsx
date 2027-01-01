import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// A synthetic connection only.
const mocks = vi.hoisted(() => ({
  connection: {} as Record<string, unknown>,
  operator: { availability: { approvals: true }, tailscale: false },
  duo: { expanded: false, openInspector: vi.fn() },
  push: vi.fn(),
}));
vi.mock("expo-router", () => ({ router: { push: mocks.push } }));
vi.mock("@/features/operator/OperatorProvider", () => ({ useOperator: () => mocks.operator }));
vi.mock("@/features/workspace/DuoWorkspaceContext", () => ({ useDuoWorkspace: () => mocks.duo }));
vi.mock("react-native", () => ({
  StyleSheet: { hairlineWidth: 1 },
  Pressable: ({ children, accessibilityLabel, onPress }: { children?: ReactNode; accessibilityLabel?: string; onPress?: () => void }) =>
    <button aria-label={accessibilityLabel} onClick={onPress}>{children}</button>,
  Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("react-native-reanimated", () => ({
  default: { View: () => null },
  Easing: { out: () => () => 0, cubic: () => 0 },
  useAnimatedStyle: () => ({}),
  useReducedMotion: () => true,
  useSharedValue: () => ({ get: () => 0, set: () => {} }),
  withRepeat: () => 0,
  withTiming: () => 0,
}));
vi.mock("@/features/sessions/SessionScreen", () => ({
  NOTICE_GAP: 8,
  useNoticeSlot: () => () => {},
  useSessionLayout: () => ({ frame: 0 }),
}));
vi.mock("@/features/connection/ConnectionProvider", () => ({ useConnection: () => mocks.connection }));
vi.mock("@/features/connection/compat", () => ({ compatNotice: () => null, desktopApprovalNote: () => null }));
vi.mock("@/ui/Icon", () => ({ Icon: () => null }));
vi.mock("@/ui/LiquidView", () => ({ LiquidView: () => null }));
vi.mock("@/ui/theme", () => ({
  useColors: () => ({}),
  withAlpha: () => "",
  themedStyles: () => () => new Proxy({}, { get: () => ({}) }),
}));

import { ConnectionNotice } from "@/features/connection/ConnectionNotice";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NOT_SAVED = "Ante couldn’t save the workspace on this phone. It will try again.";
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  mocks.push.mockClear();
  mocks.operator = { availability: { approvals: true }, tailscale: false };
  mocks.duo = { expanded: false, openInspector: vi.fn() };
  host = document.createElement("div");
  root = createRoot(host);
  mocks.connection = {
    pairing: { desktop: { fingerprint: "a".repeat(64) } },
    connected: true,
    error: NOT_SAVED,
    catalog: { projects: [], antes: [], sessions: [] },
    hostEvent: null,
    dismissHostEvent: vi.fn(),
  };
});
afterEach(() => act(() => root.unmount()));

it("a chat says when the phone couldn't save the workspace while the desktop is connected", () => {
  act(() => root.render(<ConnectionNotice>chat</ConnectionNotice>));
  expect(host.textContent).toContain(NOT_SAVED);
  // It goes once a poll saves, not with a tap that changes nothing.
  expect(host.querySelector('[aria-label="Dismiss"]')).toBeNull();
  mocks.connection = { ...mocks.connection, error: null };
  act(() => root.render(<ConnectionNotice>chat</ConnectionNotice>));
  expect(host.textContent).toBe("chat");
});

it("a chat's own error still comes first", () => {
  act(() => root.render(<ConnectionNotice error="The conversation couldn’t load.">chat</ConnectionNotice>));
  expect(host.textContent).toContain("The conversation couldn’t load.");
  expect(host.textContent).not.toContain(NOT_SAVED);
});

const REVIEW = '[aria-label="Needs your approval. Review"]';
const waiting = { id: "s1", waiting: "approval", stage: { name: "waiting_approval", approval: { route: "phone" } } };
function show(session: object, more: object = {}) {
  mocks.connection = { ...mocks.connection, error: null, catalog: { projects: [], antes: [], sessions: [session] }, ...more };
  act(() => root.render(<ConnectionNotice sessionId="s1">chat</ConnectionNotice>));
  return host.querySelector<HTMLButtonElement>(REVIEW);
}

it("a chat whose request waits for this phone opens the approvals", () => {
  const card = show(waiting);
  act(() => card!.click());
  expect(mocks.push).toHaveBeenCalledExactlyOnceWith("/approvals");
  // Decided: the card goes.
  expect(show({ id: "s1" })).toBeNull();
});

it("on a wide screen it opens the list beside the chat", () => {
  mocks.duo.expanded = true;
  const card = show(waiting);
  act(() => card!.click());
  expect(mocks.duo.openInspector).toHaveBeenCalledExactlyOnceWith("approvals");
  expect(mocks.push).not.toHaveBeenCalled();
});

it("offers no review for what this phone can't decide or reach", () => {
  expect(show({ ...waiting, approvals: { route: "desktop" } })).toBeNull();
  expect(show({ ...waiting, waiting: "question" })).toBeNull();
  expect(show({ ...waiting, id: "other" })).toBeNull();
  expect(show(waiting, { connected: false, error: "lost" })).toBeNull();
  mocks.connection = { ...mocks.connection, connected: true };
  mocks.operator = { availability: { approvals: true }, tailscale: true };
  expect(show(waiting)).toBeNull();
  mocks.operator = { availability: { approvals: false }, tailscale: false };
  expect(show(waiting)).toBeNull();
});
