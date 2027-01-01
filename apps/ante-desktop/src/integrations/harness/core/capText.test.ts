import { describe, expect, it } from "vitest";
import { capMiddle, MAX_TOOL_DETAIL_CHARS } from "./capText";

const MARKER = /\n… \[([\d,]+) characters left out\] …\n/g;

/** The count the marker states, checked to be the only marker. */
function leftOut(text: string): number {
  const found = [...text.matchAll(MARKER)];
  expect(found).toHaveLength(1);
  return Number(found[0][1].replaceAll(",", ""));
}

/** Head and tail are the source's own ends, and the count is everything between. */
function expectHonest(source: string, max = MAX_TOOL_DETAIL_CHARS) {
  const capped = capMiddle(source, max);
  expect(capped.length).toBeLessThanOrEqual(max);
  const count = leftOut(capped);
  const [head, tail] = capped.split(`\n… [${count.toLocaleString("en-US")} characters left out] …\n`);
  const text = source.trim();
  expect(text.startsWith(head)).toBe(true);
  expect(text.endsWith(tail)).toBe(true);
  expect(head.length + count + tail.length).toBe(text.length);
  return { capped, head, tail, count };
}

describe("capMiddle", () => {
  it("returns short text trimmed and otherwise untouched", () => {
    expect(capMiddle("  ok\n")).toBe("ok");
    expect(capMiddle(" \n ")).toBe("");
    const full = "x".repeat(MAX_TOOL_DETAIL_CHARS);
    expect(capMiddle(full)).toBe(full);
  });

  it("keeps the start and the last line, and counts what it left out", () => {
    const { head, tail } = expectHonest(`$ npm test\n${"x".repeat(20_000)}\nerror: x\n`);
    expect(head.startsWith("$ npm test\n")).toBe(true);
    expect(tail.endsWith("\nerror: x")).toBe(true);
    expect(tail.length).toBeGreaterThan(head.length);
    expectHonest("x".repeat(MAX_TOOL_DETAIL_CHARS + 1));
  });

  it("does not change text it already capped", () => {
    for (const max of [MAX_TOOL_DETAIL_CHARS, 2_000]) {
      const once = capMiddle("line of output\n".repeat(5_000), max);
      expect(capMiddle(once, max)).toBe(once);
    }
  });

  it("cuts between lines when one ends nearby", () => {
    const line = "0123456789 a whole line of output";
    const { head, tail } = expectHonest(`${line}\n`.repeat(1_000));
    expect(head.split("\n").every((entry) => entry === line)).toBe(true);
    expect(tail.split("\n").every((entry) => entry === line)).toBe(true);
  });

  it("never splits an emoji at either cut", () => {
    for (const lead of ["", "a"]) {
      for (const trail of ["", "b"]) {
        const { capped } = expectHonest(lead + "😀".repeat(9_000) + trail);
        expect(capped).not.toMatch(/\p{Surrogate}/u);
      }
    }
  });

  it("stays capped with one true count as output streams in", () => {
    let output = "start\n";
    for (let index = 0; index < 400; index++) {
      output += `line ${index} ${"y".repeat(100)}\n`;
      const capped = capMiddle(output);
      expect(capped.startsWith("start\n")).toBe(true);
      expect(capped.endsWith("y")).toBe(true);
      expect(capped).toContain(`line ${index} `);
      if (output.trim().length > MAX_TOOL_DETAIL_CHARS) expectHonest(output);
      else expect(capped).toBe(output.trim());
    }
  });

  it("treats marker text in the output as output", () => {
    const fake = "\n… [9,999,999 characters left out] …\n";
    expect(capMiddle(`a${fake}b`)).toBe(`a${fake}b`);
    const source = `start${fake}${"z".repeat(30_000)}${fake}error: x`;
    const capped = capMiddle(source);
    expect(capped.startsWith(`start${fake}`)).toBe(true);
    expect(capped.endsWith(`${fake}error: x`)).toBe(true);
    const real = [...capped.matchAll(MARKER)].map((m) => Number(m[1].replaceAll(",", "")));
    expect(real).toHaveLength(3);
    expect(capped.length - `\n… [${real[1].toLocaleString("en-US")} characters left out] …\n`.length + real[1])
      .toBe(source.length);
  });

  it("holds to a maximum too small for the marker", () => {
    for (let max = 0; max < 80; max++) {
      const capped = capMiddle("😀".repeat(100), max);
      expect(capped.length).toBeLessThanOrEqual(max);
      expect(capped).not.toMatch(/\p{Surrogate}/u);
    }
  });
});
