import versionOne from "../compatibility/protocol-v1.json";
import { describe, expect, it } from "vitest";

import { boxAddress, checkBoxCode, boxExchangeProblem, boxLink, boxPairingError, boxSheetLink, isBoxLink, normalizeBoxCode, parseBoxLink } from "@/features/connection/boxPairing";
import { isPairingUrl, planPairing } from "@/features/connection/pairingRequest";

describe("Box codes", () => {
  it("normalizes case, spaces, hyphens and a leading zero as the Box does", () => {
    expect(normalizeBoxCode(" 07 Cobalt fjord-EMBER  delta ")).toBe("7-cobalt-fjord-ember-delta");
    expect(normalizeBoxCode("42 acorn amber zinc")).toBe("42-acorn-amber-zinc");
  });
  it.each([
    "",
    "cobalt-fjord-ember-delta",
    "0-cobalt-fjord-ember",
    "100-cobalt-fjord-ember",
    "7-cobalt-fjord",
    "7-cobalt-fjord-ember-delta-acorn-amber-zinc",
    "7-cobalt-fjord-notaword",
  ])("rejects %j on the phone, before the code is used up", (code) => {
    expect(() => normalizeBoxCode(code)).toThrow(/code shown on your Box/);
  });
});

describe("Box pairing errors", () => {
  it("identifies a word by position without echoing the secret", () => {
    expect(checkBoxCode("7 Cobalt wrong Ember").problem).toBe("Check word 2. It isn’t in the Box word list.");
    expect(checkBoxCode("7 Cobalt fjord Ember").normalized).toBe("7-cobalt-fjord-ember");
    expect(checkBoxCode("0 Cobalt fjord Ember").problem).toContain("1 to 99");
    expect(checkBoxCode("7 Cobalt fjord").hint).toContain("3 to 6 words");
    expect(checkBoxCode("7 Cobalt fjord em-").problem).toContain("word 3");
  });
  it("does not assume that network or peer messages prove a code is reusable", () => {
    const problem = boxExchangeProblem(new Error("Cannot reach your desktop. Check that Ante Desktop is running and its remote address is reachable."));
    expect(problem).toContain("Tailscale");
    expect(boxPairingError(problem)).toContain("may have been used");
    expect(boxExchangeProblem("reuse 7-cobalt-fjord-ember")).not.toMatch(/reuse|cobalt/);
  });
  it("ends the reason as a sentence before the advice, without doubling a stop", () => {
    expect(boxPairingError(new Error("Desktop connection failed"))).toMatch(/^Desktop connection failed\. The code may have been used/);
    expect(boxPairingError(new Error("The Box sent an invalid certificate."))).toMatch(/^The Box sent an invalid certificate\. The code/);
    expect(boxPairingError("Is it on?")).toMatch(/^Is it on\? The code/);
  });
});

describe("Box addresses and links", () => {
  it("defaults to the Box port and keeps an explicit one", () => {
    expect(boxAddress(" ante-box-alpha ")).toEqual({ host: "ante-box-alpha", port: 38416 });
    expect(boxAddress("100.64.0.9:4433")).toEqual({ host: "100.64.0.9", port: 4433 });
    expect(() => boxAddress("")).toThrow();
    expect(() => boxAddress("https://evil.example/x")).toThrow();
  });
  it("round-trips the two fields through one link", () => {
    const link = boxLink("ante-box-alpha", "7 Cobalt Fjord Ember Delta");
    expect(link).toBe("ante-mobile://box?h=ante-box-alpha&c=7-cobalt-fjord-ember-delta");
    expect(parseBoxLink(link)).toEqual({
      address: { host: "ante-box-alpha", port: 38416 },
      code: "7-cobalt-fjord-ember-delta",
    });
    expect(parseBoxLink("/box?h=100.64.0.9:4433&c=7-cobalt-fjord-ember")).toMatchObject({
      address: { host: "100.64.0.9", port: 4433 },
    });
  });
  it("is a pairing URL for the system, but not the old scheme or other hosts", () => {
    expect(isBoxLink("ante-mobile://box?h=a&c=b")).toBe(true);
    expect(isPairingUrl("ante-mobile://box?h=a&c=b")).toBe(true);
    expect(isBoxLink(`${versionOne.invitationScheme}://box?h=a&c=b`)).toBe(false);
    expect(isBoxLink("ante-mobile://pair?i=x")).toBe(false);
  });
  it("lets the Box sheet take a pasted invitation whole, refuses a pasted Box link, else builds the code link", () => {
    expect(boxSheetLink(` ${versionOne.invitationScheme}://pair?i=abc `, "")).toBe(`${versionOne.invitationScheme}://pair?i=abc`);
    expect(() => boxSheetLink("ante-mobile://box?h=evil-box&c=7-cobalt-fjord-ember", "")).toThrow(/not a link/);
    expect(boxSheetLink("ante-box-alpha", "7-cobalt-fjord-ember")).toBe(
      "ante-mobile://box?h=ante-box-alpha&c=7-cobalt-fjord-ember",
    );
    expect(() => boxSheetLink("ante-box-alpha", "7-cobalt-typo-ember")).toThrow();
  });
  it("never pairs a Box code on one tap, even from the scanner, and shows no phrase before the proof", () => {
    const plan = planPairing(boxLink("ante-box-alpha", "7-cobalt-fjord-ember"), "scanner", null);
    expect(plan).toMatchObject({ kind: "box", desktopName: "ante-box-alpha", phrase: null, style: "full", autoConnect: false });
  });
  it("refuses Box links opened or pasted, where the sender chose the host, and pairs typed codes", () => {
    const link = boxLink("evil-box", "7-cobalt-fjord-ember");
    expect(() => planPairing(link, "deeplink", { name: "Ante Box" })).toThrow(/Box links can’t pair/);
    expect(() => planPairing(link, "pasted", null)).toThrow(/Box links can’t pair/);
    expect(planPairing(link, "typed", null).kind).toBe("box");
  });
});
