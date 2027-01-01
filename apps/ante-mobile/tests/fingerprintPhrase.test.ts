import { describe, expect, it } from "vitest";
import { fingerprintPhrase } from "@/features/connection/fingerprintPhrase";
import { PHRASE_WORDS } from "@/features/connection/phraseWords";

const pad = (hex: string) => hex.padEnd(64, "0");

describe("fingerprint phrase", () => {
  it("has 256 distinct, sorted words", () => {
    expect(PHRASE_WORDS).toHaveLength(256);
    expect(new Set(PHRASE_WORDS).size).toBe(256);
    expect([...PHRASE_WORDS].sort()).toEqual([...PHRASE_WORDS]);
  });
  it("matches the fixed vectors (the desktop must agree)", () => {
    expect(fingerprintPhrase(pad("00010203"))).toBe(
      [0, 1, 2, 3].map((i) => PHRASE_WORDS[i]).join(" "),
    );
    expect(fingerprintPhrase(pad("fffefdfc"))).toBe(
      [255, 254, 253, 252].map((i) => PHRASE_WORDS[i]).join(" "),
    );
    // Pinned literals: a change to the list or the algorithm fails here.
    expect(fingerprintPhrase(pad("00000000"))).toBe("acorn acorn acorn acorn");
    expect(fingerprintPhrase(pad("ffffffff"))).toBe("zinc zinc zinc zinc");
  });
  it("uses only the first four bytes, ignoring case", () => {
    const a = fingerprintPhrase("0a1b2c3d" + "11".repeat(28));
    expect(fingerprintPhrase("0A1B2C3D" + "ee".repeat(28))).toBe(a);
    expect(a.split(" ")).toHaveLength(4);
  });
  it("rejects anything but 64 hex characters", () => {
    expect(() => fingerprintPhrase("abcd")).toThrow();
    expect(() => fingerprintPhrase("g".repeat(64))).toThrow();
  });
});
