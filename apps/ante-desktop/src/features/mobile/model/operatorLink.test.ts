import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
const listeners = new Map<string, (event: { payload: unknown }) => void>();
const unlisten = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...args: unknown[]) => invoke(...args) }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, handler: (event: { payload: unknown }) => void) => {
    listeners.set(name, handler);
    return unlisten;
  }),
}));

import {
  APPROVAL_DECIDED_EVENT,
  appendAudit,
  listApprovals,
  onApprovalDecided,
  raiseAttention,
  requestApproval,
  resolveApproval,
} from "./operatorLink";

const approval = {
  id: "a1", action: "sessions.send", summary: "s", anteId: "chief", origin: "phone",
  requestedAt: 1, status: "approved", phoneMayDecide: true, decidedAt: 2, decidedBy: "desktop",
};

describe("operatorLink", () => {
  beforeEach(() => {
    invoke.mockReset();
    listeners.clear();
    unlisten.mockReset();
    vi.stubEnv("VITE_PHONE_PAIRING", "1");
  });
  afterEach(() => vi.unstubAllEnvs());

  it("raises attention and returns the id", async () => {
    invoke.mockResolvedValue({ id: "x" });
    const item = { kind: "finished" as const, title: "Done", anteId: "chief" };
    expect(await raiseAttention(item)).toBe("x");
    expect(invoke).toHaveBeenCalledWith("operator_raise_attention", { item });
  });
  it("requests an approval and returns only its id", async () => {
    invoke.mockResolvedValue({ id: "a1" });
    const request = { action: "git.push", summary: "Push", anteId: "chief", origin: "phone" as const, phoneMayDecide: false };
    expect(await requestApproval(request)).toEqual({ id: "a1" });
    expect(invoke).toHaveBeenCalledWith("operator_request_approval", { request });
  });
  it("resolves, appends audit and lists", async () => {
    invoke.mockResolvedValueOnce(approval);
    expect(await resolveApproval("a1", "approve", "desktop")).toEqual(approval);
    expect(invoke).toHaveBeenLastCalledWith("operator_resolve_approval", { id: "a1", decision: "approve", by: "desktop" });
    invoke.mockResolvedValueOnce({ id: "e" });
    const entry = { origin: "habit" as const, action: "x", outcome: "ok" as const };
    await appendAudit(entry);
    expect(invoke).toHaveBeenLastCalledWith("operator_append_audit", { entry });
    invoke.mockResolvedValueOnce({ items: [approval] });
    expect(await listApprovals()).toEqual([approval]);
    expect(invoke).toHaveBeenLastCalledWith("operator_list_approvals", { status: "pending" });
    invoke.mockResolvedValueOnce({ items: [] });
    await listApprovals("all");
    expect(invoke).toHaveBeenLastCalledWith("operator_list_approvals", { status: "all" });
  });
  it("passes a refusal from Rust through", async () => {
    invoke.mockRejectedValue("This approval is no longer pending");
    await expect(resolveApproval("a1", "deny", "phone")).rejects.toBe("This approval is no longer pending");
  });
  it("calls back for decided approvals until unsubscribed", async () => {
    const callback = vi.fn();
    const off = onApprovalDecided(callback);
    await Promise.resolve();
    listeners.get(APPROVAL_DECIDED_EVENT)!({ payload: approval });
    expect(callback).toHaveBeenCalledWith(approval);
    off();
    listeners.get(APPROVAL_DECIDED_EVENT)!({ payload: approval });
    expect(callback).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    await Promise.resolve();
    expect(unlisten).toHaveBeenCalled();
  });
  it("does nothing, or refuses, without the phone-pairing flag", async () => {
    vi.stubEnv("VITE_PHONE_PAIRING", "");
    expect(await raiseAttention({ kind: "info", title: "t" })).toBe("");
    await appendAudit({ origin: "desktop", action: "x", outcome: "ok" });
    expect(await listApprovals()).toEqual([]);
    onApprovalDecided(() => {})();
    await expect(requestApproval({ action: "a", summary: "s", anteId: "c", origin: "phone", phoneMayDecide: true })).rejects.toThrow();
    await expect(resolveApproval("a", "approve", "desktop")).rejects.toThrow();
    expect(invoke).not.toHaveBeenCalled();
    expect(listeners.size).toBe(0);
  });
});
