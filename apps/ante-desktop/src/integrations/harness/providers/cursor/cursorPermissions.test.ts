import { describe, expect, it, vi } from "vitest";

vi.mock("../../core/child", () => ({
  resolveCursorBinary: async () => ({ path: "/fake/cursor-agent" }),
  spawnChild: async () => undefined,
  killChild: async () => undefined,
  unwatchChild: () => undefined,
  watchChild: () => undefined,
  writeChild: async () => undefined,
}));
vi.mock("./cursorStore", () => ({
  readStoredCursorToolCalls: vi.fn(),
  readStoredCursorSubagentRuns: vi.fn(),
}));

import { pickAutoOption } from "./cursor";
import { pickAutoOption as pickGrokAutoOption } from "../grok/grokProtocol";

const options = ["allow-always", "allow-once", "reject-once"];

describe.each([
  ["cursor", pickAutoOption],
  ["grok", pickGrokAutoOption],
])("%s auto permissions (N8)", (_name, pick) => {
  it("auto-accept-edits answers reads, searches, edits and thinking only", () => {
    for (const kind of ["read", "search", "edit", "think", "EDIT"])
      expect(pick("auto-accept-edits", kind, options), kind).toBe("allow-once");
  });
  it.each(["execute", "delete", "move", "fetch", "switch_mode", "other", "something-new", undefined])(
    "auto-accept-edits never auto-allows %s",
    (kind) => {
      expect(pick("auto-accept-edits", kind, options)).toBeNull();
    },
  );
  it("supervised never answers, and no option means no answer", () => {
    expect(pick("supervised", "edit", options)).toBeNull();
    expect(pick("auto", "edit", [])).toBeNull();
  });
  it("auto and full access pick a one-time allow, so no provider-side rule outlives the turn", () => {
    expect(pick("full-access", "execute", options)).toBe("allow-once");
    expect(pick("auto", "delete", options)).toBe("allow-once");
    // Only an allow-always on offer: not taken, so the owner is asked.
    expect(pick("full-access", "execute", ["allow-always", "reject-once"])).toBeNull();
  });
});
