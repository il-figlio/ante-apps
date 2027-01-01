// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { cleanDictation, dictationInsertion, formatElapsed, insertDictation } from "./insert";

describe("cleanDictation", () => {
  it("drops control characters and newlines", () => {
    expect(cleanDictation("\r\nReview\tthis\u001b[31m\u0000\u2028now")).toBe("Review this [31m now");
    expect(cleanDictation("  \n ")).toBe("");
  });
});

describe("dictationInsertion", () => {
  it("spaces words from their neighbours", () => {
    expect(dictationInsertion("", 0, 0, "hello")).toBe("hello");
    expect(dictationInsertion("fix", 3, 3, "the bug")).toBe(" the bug");
    expect(dictationInsertion("fix ", 4, 4, "the bug")).toBe("the bug");
    expect(dictationInsertion("fix the", 3, 3, "a")).toBe(" a");
    expect(dictationInsertion("fixthe", 3, 3, "a")).toBe(" a ");
    expect(dictationInsertion("a\nb", 2, 2, "x")).toBe("x ");
    expect(dictationInsertion("a\n b", 2, 2, "x")).toBe("x");
  });
  it("does not space before punctuation", () => {
    expect(dictationInsertion("done", 4, 4, ".")).toBe(".");
    expect(dictationInsertion("run (", 5, 5, "tests")).toBe("tests");
  });
  it("is empty when nothing was heard", () => {
    expect(dictationInsertion("abc", 1, 1, " \n ")).toBe("");
  });
  it("never introduces a newline", () => {
    expect(dictationInsertion("a", 1, 1, "x\ny\r\nz")).not.toMatch(/[\r\n]/);
  });
});

describe("insertDictation", () => {
  const field = (value: string, start: number, end: number) => {
    const el = document.createElement("textarea");
    document.body.append(el);
    el.value = value;
    el.setSelectionRange(start, end);
    return el;
  };
  it("inserts at the caret and fires an input event, without sending anything", () => {
    const el = field("fix bug", 3, 3);
    let inputs = 0;
    let keys = 0;
    el.addEventListener("input", () => inputs++);
    el.addEventListener("keydown", () => keys++);
    expect(insertDictation(el, "the")).toBe(" the");
    expect(el.value).toBe("fix the bug");
    expect(inputs).toBeGreaterThan(0);
    expect(keys).toBe(0);
  });
  it("replaces a selection and fills an empty field", () => {
    const el = field("one two three", 4, 7);
    insertDictation(el, "2");
    expect(el.value).toBe("one 2 three");
    const empty = field("", 0, 0);
    insertDictation(empty, "hello world");
    expect(empty.value).toBe("hello world");
  });
  it("leaves the field alone for an empty result", () => {
    const el = field("keep", 4, 4);
    expect(insertDictation(el, "   ")).toBe("");
    expect(el.value).toBe("keep");
  });
});

describe("formatElapsed", () => {
  it("shows minutes and seconds", () => {
    expect([0, 7_400, 65_000, 120_000].map(formatElapsed)).toEqual(["0:00", "0:07", "1:05", "2:00"]);
  });
});
