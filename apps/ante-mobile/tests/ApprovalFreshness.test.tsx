import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { OperatorProvider } from "@/features/operator/OperatorProvider";
import { ApprovalsScreen } from "@/features/operator/OperatorScreens";

// The real provider and screen over a synthetic connection.
const mocks = vi.hoisted(() => ({ connection: {} as Record<string, unknown>, command: vi.fn(), alert: vi.fn(), poll: (async () => {}) as () => Promise<void> }));
vi.mock("react-native", () => ({
  Alert: { alert: mocks.alert },
  AppState: { currentState: "active", addEventListener: () => ({ remove: () => {} }) },
  Platform: { OS: "ios" },
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  Pressable: ({ children, onPress, accessibilityLabel }: { children?: ReactNode; onPress?: () => void; accessibilityLabel?: string }) => (
    <button aria-label={accessibilityLabel} onClick={onPress}>{children}</button>
  ),
}));
vi.mock("expo-router", () => ({ router: {} }));
vi.mock("expo-constants", () => ({ default: { expoConfig: {} } }));
vi.mock("@/features/notifications/localNotifications", () => ({}));
vi.mock("expo-sqlite/kv-store", () => ({ default: {} }));
vi.mock("@/features/connection/ConnectionProvider", () => ({ useConnection: () => mocks.connection }));
vi.mock("@/features/connection/refreshLoop", () => ({ startRefreshLoop: (poll: () => Promise<void>) => (mocks.poll = poll, void poll(), () => {}) }));
vi.mock("@/features/settings/notifications", () => ({ useNotificationPreferences: () => ({ enabled: () => false }) }));
vi.mock("@/features/settings/appLock", () => ({ authenticateStrict: async () => "passed" }));
vi.mock("@/features/settings/SettingsUI", () => ({ SettingsPage: ({ children }: { children?: ReactNode }) => <div>{children}</div> }));
vi.mock("@/ui/Icon", () => ({ Icon: () => null }));
vi.mock("@/ui/theme", () => ({ radii: {}, themedStyles: () => () => ({}), useColors: () => ({}) }));

const catalog = (features: string[]) => ({ capabilities: ["operatorApprovals", "toolApprovals"], compat: { protocol: 1, features } });
const CURRENT = catalog(["toolApprovals", "fullToolRequest"]);
const DOWNGRADED = catalog(["toolApprovals"]);
const item = {
  id: "a", action: "session.toolApproval", workflow: "tool", summary: "Bash", origin: "phone", requestedAt: 1, status: "pending",
  phoneMayDecide: true, content: { rows: [{ label: "command", text: "npm test" }] }, binding: { digest: "d".repeat(64) },
};

let root: Root;
let container: HTMLDivElement;
/** What the host answers when it is asked now, whatever the phone has saved. */
let now: object;
const button = (label: string) => container.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`);
const press = (label: string) => act(async () => button(label)!.click());
const decisions = () => mocks.command.mock.calls.filter(([method]) => method === "approvals.decide").map(([, params]) => params.decision);
const show = (saved: object, reported: boolean) =>
  act(async () => {
    mocks.connection = { catalog: saved, reported, connected: true, aiConsent: "agreed", pairing: { desktop: { deviceId: "p" } }, command: mocks.command };
    root.render(<OperatorProvider><ApprovalsScreen /></OperatorProvider>);
  });

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mocks.alert.mockReset();
  mocks.command.mockReset().mockImplementation(async (method: string) =>
    method === "approvals.list" ? { items: [item] } : method === "workspace.list" ? now : { ok: true });
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("a downgraded Desktop's saved report offers no Approve before or after it reports; Deny works", async () => {
  now = DOWNGRADED;
  await show(CURRENT, false);
  expect(button("Approve")).toBeNull();
  expect(container.textContent).toContain("Checking Ante Desktop");
  await show(DOWNGRADED, true);
  expect(button("Approve")).toBeNull();
  expect(container.textContent).toContain("Update Ante Desktop to approve here");
  await press("Deny");
  expect(decisions()).toEqual(["deny"]);
});

it("a Desktop downgraded while the request is on screen is asked again, and gets no approval", async () => {
  now = DOWNGRADED;
  await show(CURRENT, true);
  await press("Approve");
  expect(decisions()).toEqual([]);
  expect(mocks.alert).toHaveBeenCalledWith("Not approved", expect.stringContaining("Update it"));
});

it("a current Desktop is approved once it has reported", async () => {
  now = CURRENT;
  await show(CURRENT, true);
  await press("Approve");
  expect(decisions()).toEqual(["approve"]);
  expect(mocks.alert).not.toHaveBeenCalled();
});

it("a slow list asked for before the decision does not bring the request back", async () => {
  now = CURRENT;
  let late!: (value: object) => void;
  let lists = 0;
  mocks.command.mockImplementation(async (method: string) => {
    if (method === "workspace.list") return now;
    if (method !== "approvals.list") return { ok: true };
    lists += 1;
    if (lists === 1) return { items: [item] };
    return lists === 2 ? new Promise((resolve) => (late = resolve)) : { items: [] };
  });
  await show(CURRENT, true);
  expect(button("Deny")).not.toBeNull();
  await act(async () => void mocks.poll());
  await press("Deny");
  expect(button("Deny")).toBeNull();
  await act(async () => late({ items: [item] }));
  expect(button("Deny")).toBeNull();
});

it("a newer failed list hides an older one only until the next poll", async () => {
  now = CURRENT;
  let older!: (value: object) => void;
  let lists = 0;
  mocks.command.mockImplementation(async (method: string) => {
    if (method === "workspace.list") return now;
    if (method !== "approvals.list") return { ok: true };
    lists += 1;
    if (lists === 1) return { items: [] };
    if (lists === 2) return new Promise((resolve) => (older = resolve));
    if (lists === 3) throw new Error("Desktop connection failed");
    return { items: [item] };
  });
  await show(CURRENT, true);
  expect(container.textContent).toContain("No approvals waiting");
  await act(async () => void mocks.poll());
  await act(async () => void mocks.poll());
  await act(async () => older({ items: [item] }));
  expect(button("Deny")).toBeNull();
  expect(container.textContent).toContain("Desktop connection failed");
  await act(async () => void mocks.poll());
  expect(button("Deny")).not.toBeNull();
  expect(container.textContent).not.toContain("Desktop connection failed");
});

it("an empty list says where a Desktop's other requests are decided; a Box has none elsewhere on a Mac", async () => {
  mocks.command.mockImplementation(async (method: string) => (method === "approvals.list" ? { items: [] } : now));
  now = CURRENT;
  await show(CURRENT, true);
  expect(container.textContent).toContain("work started on your Mac or another phone are decided there");
  now = { ...CURRENT, host: { name: "Ante Box" } } as typeof CURRENT;
  await show(now, true);
  expect(container.textContent).toContain("No approvals waiting.");
  expect(container.textContent).not.toContain("Mac");
});
