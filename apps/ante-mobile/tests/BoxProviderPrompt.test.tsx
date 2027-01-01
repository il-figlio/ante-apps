import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { WorkspaceGate } from "@/features/workspace/WorkspaceGate";
import { MODAL_SETTLE_MS } from "@/features/connection/modalSettle";

const app = vi.hoisted(() => ({
  request: vi.fn(),
  push: vi.fn(),
  blocked: false,
  connection: {
    pairing: { desktop: { name: "Studio Box", fingerprint: "studio" } },
    catalog: { capabilities: ["boxAuth"] },
    connected: true,
    working: false,
    boxCheck: null as { phrase: string } | null,
    selection: {} as object | null,
    aiConsent: "agreed" as string | null,
  },
}));
vi.mock("@/features/connection/ConnectionProvider", () => ({ useConnection: () => app.connection }));
vi.mock("@/features/connection/nativeLink", () => ({ request: app.request }));
vi.mock("@/features/connection/AppLock", () => ({ useAppBlocked: () => app.blocked }));
vi.mock("@/features/connection/pairingRequest", () => ({ usePairingRequest: () => null }));
vi.mock("@/features/connection/ConnectScreen", () => ({ ConnectScreen: () => null }));
vi.mock("@/features/connection/AiSharing", () => ({ AiSharingScreen: () => <div>AI question</div> }));
vi.mock("@/features/connection/WorkspacePicker", () => ({ WorkspacePicker: () => <div>Pick workspace</div> }));
vi.mock("@/features/settings/SettingsUI", () => ({ SettingsRow: () => null }));
vi.mock("@/ui/theme", () => ({ themedStyles: () => () => ({}), useColors: () => ({}) }));
vi.mock("expo-router", () => ({ router: { push: app.push } }));
vi.mock("expo-linking", () => ({}));
vi.mock("react-native", () => ({
  Modal: ({ children }: { children: ReactNode }) => <div role="dialog">{children}</div>,
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Text: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  Pressable: ({ onPress, children }: { onPress: () => void; children: ReactNode }) => (
    <button onClick={onPress}>{children}</button>
  ),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReturnType<typeof createRoot>;
let container: HTMLDivElement;
const empty = { accounts: [], selected: null };
const initial = { ...app.connection };
beforeEach(() => {
  vi.useFakeTimers();
  app.connection = { ...initial };
  app.blocked = false;
  app.request.mockReset().mockResolvedValue(empty);
  app.push.mockClear();
  container = document.createElement("div");
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
});
async function render() {
  await act(async () => root.render(<WorkspaceGate><input defaultValue="draft" /></WorkspaceGate>));
  act(() => vi.advanceTimersByTime(MODAL_SETTLE_MS));
}
const prompt = () => container.querySelector('[role="dialog"]');
function press(label: string) {
  const button = [...container.querySelectorAll("button")].find((b) => b.textContent === label)!;
  act(() => button.click());
}

it("checks only a connected capable Box after verification and opens Providers on request", async () => {
  app.connection.connected = false;
  await render();
  app.connection.connected = true;
  app.connection.catalog = { capabilities: [] };
  await render();
  app.connection.catalog = initial.catalog;
  app.connection.working = true;
  await render();
  app.connection.working = false;
  app.connection.boxCheck = { phrase: "one two three four" };
  await render();
  expect(app.request).not.toHaveBeenCalled();
  app.connection.boxCheck = null;
  app.connection.selection = null;
  await render();
  expect(app.request).toHaveBeenCalledWith(app.connection.pairing, "boxAuth.list");
  expect(container.textContent).toBe("Pick workspace");
  app.connection.selection = {};
  app.connection.aiConsent = null;
  await render();
  expect(container.textContent).toBe("AI question");
  app.connection.aiConsent = "declined";
  app.blocked = true;
  await render();
  expect(prompt()).toBeNull();
  app.blocked = false;
  await render();
  expect(app.request).toHaveBeenCalledTimes(1);
  expect(prompt()?.textContent).toContain("Studio Box");
  expect(app.push).not.toHaveBeenCalled();
  press("Connect provider");
  expect(app.push).toHaveBeenCalledWith("/settings/providers", { withAnchor: true });
  expect(prompt()).toBeNull();
});

it("Later preserves the workspace and stays dismissed on reconnect", async () => {
  await render();
  const draft = container.querySelector("input");
  press("Later");
  app.connection.connected = false;
  await render();
  app.connection.connected = true;
  await render();
  expect(prompt()).toBeNull();
  expect(container.querySelector("input")).toBe(draft);
  expect(app.request).toHaveBeenCalledTimes(1);
  expect(app.push).not.toHaveBeenCalled();
});

it.each([
  { accounts: ["secret:openai/work"], selected: null },
  { accounts: ["anthropic"], selected: "anthropic" },
  { accounts: null, selected: null },
])("does not prompt on a configured or malformed list: %o", async (reply) => {
  app.request.mockResolvedValue(reply);
  await render();
  expect(app.request).toHaveBeenCalledOnce();
  expect(prompt()).toBeNull();
});

it("ignores a late empty reply from a replaced Box and a failed list on the new one", async () => {
  let resolve!: (value: unknown) => void;
  app.request.mockReturnValueOnce(new Promise((done) => { resolve = done; }))
    .mockRejectedValueOnce(new Error("offline"));
  await render();
  app.connection.pairing = { desktop: { name: "Other Box", fingerprint: "other" } };
  await render();
  await act(async () => resolve(empty));
  expect(app.request).toHaveBeenCalledTimes(2);
  expect(prompt()).toBeNull();
});
