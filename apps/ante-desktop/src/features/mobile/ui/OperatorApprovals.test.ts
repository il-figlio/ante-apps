// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { OPEN_SESSION_LINK_EVENT } from "../../preview/model/openLink";
import type { Approval } from "../model/operatorLink";
import { OperatorApprovals } from "./OperatorApprovals";

const link = vi.hoisted(() => ({ pending: [] as unknown[], resolve: vi.fn(async () => undefined) }));
vi.mock("../model/operatorLink", () => ({
  listApprovals: async (status: string) => (status === "pending" ? link.pending : []),
  onApprovalsChanged: () => () => undefined,
  resolveApproval: link.resolve,
  confirmApprovalRun: vi.fn(),
}));

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubEnv("VITE_PHONE_PAIRING", "1");
  link.resolve.mockClear();
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const approval = (extra: Partial<Approval>): Approval => ({
  id: "a1",
  action: "session.toolApproval",
  summary: "Write: main.ts",
  anteId: "s-1",
  origin: "phone",
  requestedAt: 1,
  status: "pending",
  phoneMayDecide: false,
  workflow: "tool",
  binding: { sessionId: "s-1" } as Approval["binding"],
  content: { rows: [{ label: "content", text: "start" }], reviewOnDesktop: true },
  ...extra,
});
const show = async (item: Approval) => {
  link.pending = [item];
  await act(async () => root.render(createElement(OperatorApprovals)));
  return [...container.querySelectorAll("button")];
};

it.each([
  ["cut short", {}],
  ["not stated", { content: undefined }],
])("does not approve a tool request that is %s, but opens its conversation", async (_name, extra) => {
  const buttons = await show(approval(extra));
  expect(buttons.map((b) => b.textContent)).toEqual(["Open conversation", "Deny"]);
  const opened = vi.fn();
  const listen = (event: Event) => opened((event as CustomEvent).detail);
  window.addEventListener(OPEN_SESSION_LINK_EVENT, listen);
  await act(async () => buttons[0].click());
  window.removeEventListener(OPEN_SESSION_LINK_EVENT, listen);
  expect(opened).toHaveBeenCalledWith("s-1");
  expect(link.resolve).not.toHaveBeenCalled();
});

it("approves a request it shows whole, and an app action that asks again before running", async () => {
  for (const item of [
    approval({ content: { rows: [{ label: "command", text: "npm test" }] } }),
    approval({ action: "sessions.start", workflow: undefined, binding: undefined }),
  ]) {
    const buttons = await show(item);
    expect(buttons[0].textContent).toBe("Approve");
    await act(async () => buttons[0].click());
    expect(link.resolve).toHaveBeenLastCalledWith("a1", "approve", "desktop");
    await act(async () => root.render(null));
  }
});
