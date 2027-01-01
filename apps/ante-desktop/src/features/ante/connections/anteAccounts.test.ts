import { describe, expect, it } from "vitest";
import {
  anteKeyProblem,
  ANTE_SIGN_IN_PROVIDERS,
  isSavedNotUsed,
  nextPoolReferences,
  providerRollup,
  toAnteAccounts,
  validateAccountLabel,
} from "./anteAccounts";

const anthropic = ANTE_SIGN_IN_PROVIDERS[1];
const accounts = toAnteAccounts([
  { reference: "oauth:anthropic/personal", kind: "oauth", state: "valid", usedBy: ["anthropic-subscription"] },
  { reference: "oauth:anthropic/work", kind: "oauth", state: "valid", usedBy: [] },
  { reference: "oauth:openai", kind: "oauth", state: "expired", usedBy: ["openai-subscription"] },
  { reference: "api:other", kind: "api_key", state: "valid" },
]);

describe("ante accounts", () => {
  it("normalizes oauth credentials only", () => {
    expect(accounts.map((a) => a.name)).toEqual([
      "anthropic/personal",
      "anthropic/work",
      "openai",
    ]);
  });

  it("rolls up providers", () => {
    expect(providerRollup(accounts, anthropic, true).subtitle).toBe(
      "Connected · personal · Unassigned · work",
    );
    expect(providerRollup(accounts, ANTE_SIGN_IN_PROVIDERS[0], true).status).toBe("Reconnect needed");
    expect(providerRollup(accounts, ANTE_SIGN_IN_PROVIDERS[2], true).subtitle).toBe("Not signed in");
  });

  it("keeps an assignment without models distinct from a ready account", () => {
    expect(providerRollup([accounts[0]], anthropic, false)).toEqual({
      status: "Saved", subtitle: "Assigned, no models available · personal",
    });
    expect(providerRollup([accounts[1]], anthropic, true)).toEqual({
      status: "Saved", subtitle: "Unassigned · work",
    });
    expect(providerRollup([{ ...accounts[0], usedBy: ["other"] }], anthropic, true)).toEqual({
      status: "Saved", subtitle: "Assigned to another provider · personal",
    });
  });

  it("flags saved-but-unused accounts", () => {
    expect(accounts.filter(isSavedNotUsed).map((a) => a.name)).toEqual(["anthropic/work"]);
  });

  it("validates labels", () => {
    expect(validateAccountLabel("", "anthropic", accounts)).toBeTruthy();
    expect(validateAccountLabel("-x", "anthropic", accounts)).toBeTruthy();
    expect(validateAccountLabel("work", "anthropic", accounts)).toMatch(/exists/);
    expect(validateAccountLabel("team.1", "anthropic", accounts)).toBeNull();
  });

  it("builds the pool, keeping the old account when none is explicit", () => {
    const ref = "oauth:anthropic/work";
    expect(nextPoolReferences(null, accounts, "anthropic-subscription", ref)).toEqual([
      "oauth:anthropic/personal",
      ref,
    ]);
    // The catalog's effective pool (env keys included) comes first.
    expect(
      nextPoolReferences(null, accounts, "anthropic-subscription", ref, [
        "env:ANTHROPIC_API_KEY",
        "oauth:anthropic/personal",
      ]),
    ).toEqual(["env:ANTHROPIC_API_KEY", "oauth:anthropic/personal", ref]);
    expect(nextPoolReferences(["oauth:a/x", ref], accounts, "p", ref)).toEqual(["oauth:a/x", ref]);
  });
});

describe("anteKeyProblem", () => {
  it("accepts a provider name or name/label with a one-line key", () => {
    expect(anteKeyProblem("openrouter", "  sk-or-v1-abc  ")).toBeNull();
    expect(anteKeyProblem("openrouter/work", "sk-or-v1-abc")).toBeNull();
  });

  it("rejects names the CLI would misread and keys it would cut short", () => {
    expect(anteKeyProblem("openrouter/work/x", "k")).not.toBeNull();
    expect(anteKeyProblem("-p", "k")).not.toBeNull();
    expect(anteKeyProblem("openrouter/", "k")).not.toBeNull();
    expect(anteKeyProblem("openrouter", "sk-one\nsk-two")).not.toBeNull();
    expect(anteKeyProblem("openrouter", "sk one")).not.toBeNull();
    expect(anteKeyProblem("openrouter", "   ")).not.toBeNull();
  });
});
