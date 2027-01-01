import { describe, expect, it } from "vitest";
import { pickPermissionOption } from "../../../../host/acp-harness";
import { oneTimeOptionIds } from "./oneTimeOptions";
import * as antigravity from "../providers/antigravity/antigravityProtocol";
import { pickAutoOption as cursorAuto, pickAllowOption as cursorAllow } from "../providers/cursor/cursor";
import * as grok from "../providers/grok/grokProtocol";

const STANDING = ["allow-always", "allow_always"];

/** One Allow, or one automatic answer, must not leave a rule in the agent that outlives it. */
describe("an agent that offers only a standing allow", () => {
  for (const id of STANDING) {
    it(`is never given ${id}`, () => {
      const offered = [id, "reject-once"];
      expect(cursorAllow(offered)).toBeNull();
      expect(grok.permissionOptionId("allow", offered)).not.toBe(id);
      expect(antigravity.permissionOptionId("allow", offered)).toBeNull();
      expect(antigravity.permissionOptionId("allow", ["x1", "x2"], { x1: "allow_always", x2: "reject_once" })).toBeNull();
      // By its declared kind, whatever the id says.
      expect(antigravity.permissionOptionId("allow", ["allow"], { allow: "allow_always" })).toBeNull();
      for (const mode of ["auto-accept-edits", "auto", "full-access"] as const) {
        expect(cursorAuto(mode, "edit", offered)).toBeNull();
        expect(grok.pickAutoOption(mode, "edit", offered)).toBeNull();
      }
      expect(pickPermissionOption([{ optionId: id, name: "Always", kind: "allow_always" }], "allow")).toBeUndefined();
    });
  }

  it("is not given an option whose id says once and whose kind says always", () => {
    const params = (kind: string) => ({
      toolCall: { toolCallId: "c", kind: "edit", rawInput: { path: "a", content: "b" } },
      options: [
        { optionId: "allow", kind },
        { optionId: "allow-once", kind },
        { optionId: "reject-once", kind: "reject_once" },
      ],
    });
    for (const kind of ["allow_always", "allow-always"]) {
      expect(oneTimeOptionIds(params(kind).options)).toEqual(["reject-once"]);
      expect(grok.permissionRequestFromAcp(params(kind)).optionIds).toEqual(["reject-once"]);
      expect(grok.pickAutoOption("full-access", "edit", grok.permissionRequestFromAcp(params(kind)).optionIds)).toBeNull();
    }
    expect(grok.permissionRequestFromAcp(params("allow_once")).optionIds).toEqual(["allow", "allow-once", "reject-once"]);
    expect(oneTimeOptionIds(undefined)).toEqual([]);
  });

  it("still gets the one-time allow when there is one, and any kind of no", () => {
    const offered = ["allow_always", "allow_once", "reject_always"];
    expect(cursorAllow(offered)).toBe("allow_once");
    expect(grok.permissionOptionId("allow", offered)).toBe("allow_once");
    expect(antigravity.permissionOptionId("allow", offered)).toBe("allow_once");
    expect(antigravity.permissionOptionId("allow", ["a", "b"], { a: "allow_always", b: "allow_once" })).toBe("b");
    expect(antigravity.permissionOptionId("deny", offered)).toBe("reject_always");
    expect(grok.permissionOptionId("deny", offered)).toBe("reject_always");
  });
});
