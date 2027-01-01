import { describe, expect, it } from "vitest";
import {
  describeRule,
  emptyDraft,
  fundingAprPct,
  ruleFromDraft,
  ruleState,
  type AlertRule,
} from "./marketsAlerts";

const ADDRESS = `0x${"ab".repeat(20)}`;

describe("markets alerts model", () => {
  it("builds valid rules from drafts and rejects bad input", () => {
    const ok = ruleFromDraft({ ...emptyDraft("BTC"), threshold: "97000" }, "a1");
    expect("rule" in ok && ok.rule).toMatchObject({
      id: "a1",
      kind: "priceAbove",
      coin: "BTC",
      threshold: 97000,
      armed: true,
    });
    expect(ruleFromDraft({ ...emptyDraft("BTC"), threshold: "0" }, "a1")).toHaveProperty("error");
    expect(ruleFromDraft({ ...emptyDraft("BTC/USD"), threshold: "1" }, "a1")).toHaveProperty("error");
    expect(ruleFromDraft({ ...emptyDraft(""), threshold: "1" }, "a1")).toHaveProperty("error");
    const liq = ruleFromDraft(
      { ...emptyDraft(""), kind: "liqDistance", address: ADDRESS, threshold: "5" },
      "a2",
    );
    expect("rule" in liq && liq.rule.address).toBe(ADDRESS);
    expect("rule" in liq && "coin" in liq.rule).toBe(false);
    expect(
      ruleFromDraft({ ...emptyDraft(""), kind: "liqDistance", address: "0x12", threshold: "5" }, "a2"),
    ).toHaveProperty("error");
    expect(
      ruleFromDraft({ ...emptyDraft(""), kind: "liqDistance", address: ADDRESS, threshold: "150" }, "a2"),
    ).toHaveProperty("error");
  });

  it("uses the same funding APR conversion as the engine and server", () => {
    // Calm baseline 0.00125 %/h ≈ 10.95 % APR.
    expect(fundingAprPct(0.0000125)).toBeCloseTo(10.95, 9);
  });

  it("describes rules and their state without market numbers", () => {
    const rule: AlertRule = {
      id: "a1",
      kind: "funding",
      coin: "ETH",
      threshold: 50,
      enabled: true,
      armed: true,
      lastFiredAt: null,
      lastCheckedAt: null,
      lastError: null,
    };
    expect(describeRule(rule)).toBe("ETH funding beyond ±50 % APR");
    expect(ruleState(rule)).toBe("Not checked yet");
    expect(ruleState({ ...rule, lastCheckedAt: 1, armed: false })).toMatch(/^Fired/);
    expect(ruleState({ ...rule, lastCheckedAt: 1, lastError: "down" })).toBe("Unavailable");
    expect(ruleState({ ...rule, enabled: false })).toBe("Off");
    expect(
      describeRule({ ...rule, kind: "liqDistance", coin: undefined, address: ADDRESS, threshold: 5 }),
    ).toBe("0xabab…abab within 5 % of liquidation");
  });
});
