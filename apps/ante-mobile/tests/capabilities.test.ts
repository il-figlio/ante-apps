import { describe, expect, it } from "vitest";

import { hasCapability, parseCapabilities } from "@/features/workspace/capabilities";

describe("capabilities from workspace.list", () => {
  it("is empty without the field, as today's desktop sends", () => {
    expect(parseCapabilities({ projects: [], antes: [], sessions: [] })).toEqual([]);
    expect(parseCapabilities(null)).toEqual([]);
    expect(parseCapabilities(undefined)).toEqual([]);
  });

  it("is empty for a malformed field", () => {
    expect(parseCapabilities({ capabilities: "push" })).toEqual([]);
    expect(parseCapabilities({ capabilities: { push: true } })).toEqual([]);
    expect(parseCapabilities({ capabilities: [1, null] })).toEqual([]);
  });

  it("keeps known names and drops the rest", () => {
    expect(parseCapabilities({ capabilities: ["push", "retired-tools", "approvals"] })).toEqual(["approvals", "push"]);
    // The operator link's own name does not collide with M-3's `approvals`.
    expect(parseCapabilities({ capabilities: ["operatorApprovals"] })).toEqual(["operatorApprovals"]);
    expect(hasCapability({ capabilities: ["operatorApprovals"] }, "approvals")).toBe(false);
  });

  it("is not switched on by the old boolean flags", () => {
    expect(hasCapability({ push: true, retiredTools: true, anteFiles: true }, "push")).toBe(false);
  });

  it("answers per capability", () => {
    const catalog = { capabilities: ["push"] };
    expect(hasCapability(catalog, "push")).toBe(true);
    expect(hasCapability(catalog, "approvals")).toBe(false);
  });
});
