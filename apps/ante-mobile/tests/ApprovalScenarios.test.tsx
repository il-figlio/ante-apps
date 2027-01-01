import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// The real connection, operator link and approvals screen together, over a synthetic host, in the orders
// the review of 485 describes. The poll loops are run by hand, so each test decides what answers first.
const A = "a".repeat(64);
const mocks = vi.hoisted(() => ({
  kv: new Map<string, string>(),
  request: vi.fn(),
  authenticate: vi.fn(),
  alert: vi.fn(),
  polls: [] as (() => Promise<void>)[],
}));
vi.mock("@/features/sessions/attachmentCopies", () => ({ clearAttachmentCopies: () => {} }));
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
vi.mock("expo-constants", () => ({ default: { deviceName: "Synthetic iPhone", expoConfig: {} } }));
vi.mock("expo-secure-store", () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: "synthetic",
  getItemAsync: async () => JSON.stringify({ certificate: "synthetic", privateKey: "synthetic" }),
  setItemAsync: async () => {},
  deleteItemAsync: async () => {},
}));
vi.mock("expo-sqlite/kv-store", () => ({
  default: {
    getItem: async (name: string) => mocks.kv.get(name) ?? null,
    setItem: async (name: string, value: string) => void mocks.kv.set(name, value),
    removeItem: async (name: string) => void mocks.kv.delete(name),
    getAllKeys: async () => [...mocks.kv.keys()],
  },
}));
vi.mock("@/features/connection/nativeLink", () => ({
  nativeCall: vi.fn(),
  parseInvitation: vi.fn(),
  request: mocks.request,
  transcriptSnapshots: { open: async () => {}, erase: async () => ({ erased: true, legacyKept: 0 }) },
}));
vi.mock("@/features/background/files", () => ({ backgroundFiles: {} }));
vi.mock("@/features/connection/refreshLoop", () => ({
  startRefreshLoop: (poll: () => Promise<void>) => (mocks.polls.push(poll), () => {}),
}));
vi.mock("@/features/notifications/localNotifications", () => ({}));
vi.mock("@/features/settings/notifications", () => ({ useNotificationPreferences: () => ({ enabled: () => false }) }));
vi.mock("@/features/settings/appLock", () => ({ authenticateStrict: mocks.authenticate }));
vi.mock("@/features/settings/SettingsUI", () => ({ SettingsPage: ({ children }: { children?: ReactNode }) => <div>{children}</div> }));
vi.mock("@/ui/Icon", () => ({ Icon: () => null }));
vi.mock("@/ui/theme", () => ({ radii: {}, themedStyles: () => () => ({}), useColors: () => ({}) }));

import { consentRecord } from "@/features/connection/aiConsent";
import { ConnectionProvider, useConnection } from "@/features/connection/ConnectionProvider";
import { OperatorProvider } from "@/features/operator/OperatorProvider";
import { ApprovalsScreen } from "@/features/operator/OperatorScreens";

const catalog = (features: string[]) => ({
  projects: [], antes: [], sessions: [],
  capabilities: ["operatorApprovals", "toolApprovals"], compat: { protocol: 1, features },
});
const CURRENT = catalog(["toolApprovals", "fullToolRequest"]);
const OLD = catalog(["toolApprovals"]);
const item = {
  id: "a", action: "session.toolApproval", workflow: "tool", summary: "Bash", origin: "phone", requestedAt: 1, status: "pending",
  phoneMayDecide: true, content: { rows: [{ label: "command", text: "npm test" }] }, binding: { digest: "d".repeat(64) },
};

let root: Root;
let container: HTMLDivElement;
let connection: ReturnType<typeof useConnection>;
/** How the host answers workspace.list now. */
let list: () => Promise<object>;
function Probe() {
  connection = useConnection();
  return null;
}
const button = (label: string) => container.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`);
const decisions = () => mocks.request.mock.calls.filter(([, method]) => method === "approvals.decide").map(([, , params]) => params.decision);
const refresh = () => act(async () => connection.refresh());

/** Opens the app on a pairing whose saved catalog reports `fullToolRequest`, and loads the approvals only. */
async function open() {
  await act(async () => {
    root.render(<ConnectionProvider><Probe /><OperatorProvider><ApprovalsScreen /></OperatorProvider></ConnectionProvider>);
  });
  await act(async () => {});
  await act(async () => void (await Promise.all(mocks.polls.filter((poll) => poll !== connection.refresh).map((poll) => poll()))));
  expect(container.textContent).toContain("npm test");
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mocks.polls.length = 0;
  mocks.alert.mockReset();
  mocks.authenticate.mockReset().mockResolvedValue("passed");
  mocks.kv.clear();
  mocks.kv.set("ante.mobile.pairing", JSON.stringify({ name: "Synthetic Mac", fingerprint: A, deviceId: "dev-a", addresses: [] }));
  mocks.kv.set(`ante.mobile.${A}.aiConsent`, consentRecord("dev-a", true));
  mocks.kv.set(`ante.mobile.${A}.catalog`, JSON.stringify(CURRENT));
  list = async () => CURRENT;
  mocks.request.mockReset().mockImplementation(async (_pairing: object, method: string) =>
    method === "workspace.list" ? list() : method === "approvals.list" ? { items: [item] } : { ok: true });
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("approvals.list answering before workspace.list offers no Approve on the saved report", async () => {
  let answer!: (value: object) => void;
  list = () => new Promise((resolve) => (answer = resolve));
  await open();
  let polled!: Promise<void>;
  await act(async () => void (polled = connection.refresh()));
  expect(button("Deny")).not.toBeNull();
  expect(button("Approve")).toBeNull();
  await act(async () => (answer(OLD), polled));
  expect(button("Approve")).toBeNull();
  expect(container.textContent).toContain("Update Ante Desktop to approve here");
});

it("a failed refresh keeps the old catalog but not its word for approving", async () => {
  await open();
  await refresh();
  expect(button("Approve")).not.toBeNull();
  list = async () => Promise.reject(new Error("synthetic: offline"));
  await refresh();
  expect(connection.connected).toBe(false);
  expect(connection.catalog.compat?.features).toContain("fullToolRequest");
  expect(button("Approve")).toBeNull();
  await act(async () => button("Deny")!.click());
  expect(decisions()).toEqual(["deny"]);
});

it.each([
  ["the poll sees it", true],
  ["nothing has polled since", false],
])("a host downgraded during Face ID gets no approval (%s)", async (_what, polled) => {
  await open();
  await refresh();
  let pass!: (value: string) => void;
  mocks.authenticate.mockReturnValue(new Promise((resolve) => (pass = resolve)));
  await act(async () => button("Approve")!.click());
  list = async () => OLD;
  if (polled) await refresh();
  await act(async () => pass("passed"));
  expect(decisions()).toEqual([]);
  expect(mocks.alert).toHaveBeenCalledWith("Not approved", expect.stringContaining("Update it"));
});

it("a current host that has reported on this connection is approved", async () => {
  await open();
  await refresh();
  await act(async () => button("Approve")!.click());
  expect(decisions()).toEqual(["approve"]);
});

it("a phone that only wrote a follow-up is told whose request it is", async () => {
  const answer = mocks.request.getMockImplementation()!;
  mocks.request.mockImplementation(async (pairing: object, method: string) => {
    if (method === "approvals.decide") throw new Error("This approval belongs to another device");
    return answer(pairing, method);
  });
  await open();
  await refresh();
  await act(async () => button("Approve")!.click());
  expect(mocks.alert).toHaveBeenCalledWith("Could not decide", expect.stringContaining("the one that started this work"));
});

it("without an agreement to share with AI providers, Approve stops before Face ID and Deny still works", async () => {
  mocks.kv.set(`ante.mobile.${A}.aiConsent`, consentRecord("dev-a", false));
  await open();
  await refresh();
  await act(async () => button("Approve")!.click());
  expect(mocks.authenticate).not.toHaveBeenCalled();
  expect(mocks.alert).toHaveBeenCalledWith("Not approved", expect.stringContaining("AI data sharing"), expect.anything());
  await act(async () => button("Deny")!.click());
  expect(decisions()).toEqual(["deny"]);
});
