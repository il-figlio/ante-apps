import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { ApprovalRow } from "@/features/operator/OperatorScreens";
import { parseApproval } from "@/features/operator/operatorClient";

vi.mock("react-native", () => ({
  Alert: { alert: vi.fn() },
  AppState: {},
  Platform: { OS: "ios" },
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  // A clamped Text would hide part of a command, so the clamp is kept visible to the test.
  Text: ({ children, numberOfLines }: { children?: ReactNode; numberOfLines?: number }) => (
    <span data-lines={numberOfLines}>{children}</span>
  ),
  Pressable: ({ children, onPress, accessibilityLabel }: { children?: ReactNode; onPress?: () => void; accessibilityLabel?: string }) => (
    <button aria-label={accessibilityLabel} onClick={onPress}>{children}</button>
  ),
}));
vi.mock("expo-router", () => ({ router: {} }));
vi.mock("@/features/connection/ConnectionProvider", () => ({ useConnection: () => ({}) }));
vi.mock("@/features/connection/refreshLoop", () => ({ startRefreshLoop: vi.fn() }));
vi.mock("@/features/settings/appLock", () => ({ authenticateStrict: vi.fn() }));
vi.mock("@/features/settings/SettingsUI", () => ({ SettingsPage: () => null }));
vi.mock("@/features/operator/OperatorProvider", () => ({ useOperator: () => ({}) }));
vi.mock("@/ui/Icon", () => ({ Icon: () => null }));
vi.mock("@/ui/theme", () => ({ radii: {}, themedStyles: () => () => ({}), useColors: () => ({}) }));

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

/** What Desktop sends for a Bash call (its phoneToolApprovals.request.test.ts pins these rows). Synthetic data only. */
function show(command: string, reviewOnDesktop = false, host = { box: false, needsUpdate: false }) {
  const approval = parseApproval({
    id: "a",
    action: "session.toolApproval",
    summary: "Read a.txt",
    origin: "phone",
    requestedAt: 1,
    status: "pending",
    workflow: "tool",
    phoneMayDecide: true,
    content: {
      rows: [{ label: "Tool", text: "Bash" }, { label: "command", text: command }, { label: "Project", text: "project" }],
      reviewOnDesktop,
    },
    binding: { digest: "d".repeat(64) },
  })!;
  const decide = vi.fn();
  act(() => root.render(<ApprovalRow approval={approval} host={host} onDecide={decide} />));
  const texts = [...container.querySelectorAll("span")];
  return { approval, decide, texts, approve: container.querySelector<HTMLButtonElement>('[aria-label="Approve"]') };
}

it("shows every line of a command whose title names only the first", () => {
  const command = "sed -n '1,5p' a.txt\nrm -rf src";
  const { approval, decide, texts, approve } = show(command);
  const row = texts.find((text) => text.textContent === command);
  expect(row).toBeDefined();
  expect(row!.dataset.lines).toBeUndefined();
  act(() => approve!.click());
  expect(decide).toHaveBeenCalledWith(approval, "approve");
});

it("offers no Approve when Desktop says the request is not whole", () => {
  const { texts, approve } = show("echo ok", true);
  expect(texts.some((text) => text.textContent === "echo ok")).toBe(true);
  expect(approve).toBeNull();
});

it("on an older Box, says it needs an update and offers only Deny", () => {
  const { approval, decide, approve } = show("npm test", false, { box: true, needsUpdate: true });
  expect(approve).toBeNull();
  expect(container.textContent).toContain("Update this Box to approve here");
  expect(container.textContent).not.toContain("Mac");
  act(() => container.querySelector<HTMLButtonElement>('[aria-label="Deny"]')!.click());
  expect(decide).toHaveBeenCalledWith(approval, "deny");
});

it("on an updated Box, offers both and no notice", () => {
  expect(show("npm test", false, { box: true, needsUpdate: false }).approve).not.toBeNull();
  expect(container.textContent).not.toContain("Update this Box");
});

it("on an older Desktop, points to the Mac and offers only Deny", () => {
  const { approve } = show("npm test", false, { box: false, needsUpdate: true });
  expect(approve).toBeNull();
  expect(container.querySelector('[aria-label="Deny"]')).not.toBeNull();
  expect(container.textContent).toContain("Update Ante Desktop to approve here");
});

it("says when the phone had to leave part of a request out, and offers only Deny", () => {
  const { approve } = show("x".repeat(3000));
  expect(approve).toBeNull();
  expect(container.querySelector('[aria-label="Deny"]')).not.toBeNull();
  expect(container.textContent).toContain("can’t show the whole request");
});
