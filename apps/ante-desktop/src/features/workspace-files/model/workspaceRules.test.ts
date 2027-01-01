import { beforeEach, describe, expect, it } from "vitest";
import { planWorkspaceRules, rulesNeedHanding } from "./workspaceRules";

const rules = { text: "<workspace_rules>x</workspace_rules>", hash: "h1" };

describe("workspace rules handing", () => {
  beforeEach(() => localStorage.clear());

  it("hands nothing when there are no rules", () => {
    expect(planWorkspaceRules("s", undefined, { text: "", hash: "" })).toBeUndefined();
  });

  it("hands a new native session the rules, then not again, then again on edit", () => {
    const first = planWorkspaceRules("s", undefined, rules);
    expect(first?.text).toBe(rules.text);
    first?.record("p1");
    expect(planWorkspaceRules("s", "p1", rules)).toBeUndefined();
    const edited = { ...rules, hash: "h2" };
    const again = planWorkspaceRules("s", "p1", edited);
    expect(again).toBeDefined();
    again?.record("p1");
    expect(planWorkspaceRules("s", "p1", edited)).toBeUndefined();
  });

  it("hands them to a rotated native session", () => {
    planWorkspaceRules("s", undefined, rules)?.record("p1");
    expect(planWorkspaceRules("s", "p2", rules)).toBeDefined();
  });

  it("treats a record made before the provider id arrived as that session's", () => {
    expect(rulesNeedHanding({ hash: "h1" }, "p1", rules)).toBe(false);
  });
});
