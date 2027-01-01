import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { OperatorProvider, useOperator, type OperatorState } from "@/features/operator/OperatorProvider";

// The real provider over a synthetic connection whose attention lists answer when the test says.
type Reply = (value: object) => void;
const mocks = vi.hoisted(() => ({
  lists: [] as ((value: object) => void)[],
  command: vi.fn(),
  poll: (async () => {}) as () => Promise<void>,
  appState: [] as ((state: string) => void)[],
}));
vi.mock("react-native", () => ({
  AppState: {
    currentState: "active",
    addEventListener: (_event: string, listener: (state: string) => void) => {
      mocks.appState.push(listener);
      return { remove: () => {} };
    },
  },
  Platform: { OS: "ios" },
}));
vi.mock("expo-constants", () => ({ default: { expoConfig: {} } }));
vi.mock("@/features/notifications/localNotifications", () => ({}));
vi.mock("expo-sqlite/kv-store", () => ({ default: {} }));
vi.mock("@/features/connection/ConnectionProvider", () => ({
  useConnection: () => ({
    catalog: { capabilities: ["attention"] },
    reported: true,
    connected: true,
    pairing: { desktop: { deviceId: "p" } },
    command: mocks.command,
  }),
}));
vi.mock("@/features/connection/refreshLoop", () => ({
  startRefreshLoop: (poll: () => Promise<void>) => ((mocks.poll = poll), void poll(), () => {}),
}));
vi.mock("@/features/settings/notifications", () => ({ useNotificationPreferences: () => ({ enabled: () => false }) }));

const a = { id: "a", kind: "needs-you", title: "A", createdAt: 1 };
const b = { id: "b", kind: "finished", title: "B", createdAt: 2 };

let root: Root;
let operator: OperatorState;
function Probe() {
  operator = useOperator();
  return null;
}
const answer = (value: object) => act(async () => mocks.lists.shift()!(value));
/** Returning to the app asks for the full list on the next poll. */
const returnToApp = () => act(() => mocks.appState.forEach((listener) => listener("active")));
const acked = (id: string) => operator.items.find((item) => item.id === id)?.ackedAt !== undefined;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mocks.lists.length = 0;
  mocks.appState.length = 0;
  mocks.command.mockReset().mockImplementation((method: string) =>
    method === "attention.list"
      ? new Promise<object>((resolve: Reply) => mocks.lists.push(resolve))
      : Promise.resolve({ ok: true }));
  root = createRoot(document.createElement("div"));
  act(() => root.render(<OperatorProvider><Probe /></OperatorProvider>));
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

it.each([
  ["full", true],
  ["since", false],
])("a %s list asked for before an acknowledgement does not undo it; a later one applies", async (_kind, full) => {
  await answer({ items: [a], now: 10 });
  expect(operator.unacked).toBe(1);

  if (full) returnToApp();
  act(() => void mocks.poll());
  await act(() => operator.ack("a"));
  expect(mocks.command).toHaveBeenCalledWith("attention.ack", { id: "a" });
  expect(operator.unacked).toBe(0);
  // The older list still says unacknowledged.
  await answer({ items: [a], now: 20 });
  expect(acked("a")).toBe(true);
  expect(operator.unacked).toBe(0);

  // A list asked for after the acknowledgement is the desktop's word, as usual.
  returnToApp();
  act(() => void mocks.poll());
  await answer({ items: [b, a], now: 30 });
  expect(acked("a")).toBe(false);
  expect(acked("b")).toBe(false);
  expect(operator.unacked).toBe(2);
});

it("an acknowledgement the desktop refused is not kept over its list", async () => {
  await answer({ items: [a], now: 10 });
  act(() => void mocks.poll());
  mocks.command.mockImplementationOnce(() => Promise.reject(new Error("Unknown item")));
  await act(() => operator.ack("a").catch(() => {}));
  await answer({ items: [a], now: 20 });
  expect(acked("a")).toBe(false);
  expect(operator.unacked).toBe(1);
});

// Finding 14: an older incremental list that finished after a refused acknowledgement cancelled the full one it asked for.
it("a refused acknowledgement shows unread again, and the next list is a full one", async () => {
  await answer({ items: [a], now: 10 });
  act(() => void mocks.poll());
  mocks.command.mockImplementationOnce(() => Promise.reject(new Error("Not reachable")));
  await act(() => operator.ack("a").catch(() => {}));
  expect(acked("a")).toBe(false);
  // The list asked for before the refusal has nothing new.
  await answer({ items: [], now: 20 });
  act(() => void mocks.poll());
  expect(mocks.command).toHaveBeenLastCalledWith("attention.list", {});
});
