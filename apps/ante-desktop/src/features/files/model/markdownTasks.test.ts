import { describe, expect, it } from "vitest";
import {
  countTasks,
  taskLineIndexes,
  taskLineText,
  toggleTaskInMarkdown,
} from "./markdownTasks";

describe("task checkbox line mapping", () => {
  const doc = [
    "# Plan",
    "- [ ] one",
    "- [x] two",
    "  - [ ] nested",
    "1. [X] ordered",
    "> - [ ] quoted",
    "- plain item",
    "- [ ]no space after bracket",
  ].join("\n");

  it("maps the Nth checkbox to its source line", () => {
    expect(taskLineIndexes(doc)).toEqual([1, 2, 3, 4, 5]);
  });

  it("ignores checkbox-looking lines inside fenced code", () => {
    const text =
      "- [ ] a\n```md\n- [ ] not a task\n```\n~~~\n- [x] nor this\n~~~\n- [ ] b";
    expect(taskLineIndexes(text)).toEqual([0, 7]);
  });

  it("toggles only the targeted item, both directions", () => {
    expect(toggleTaskInMarkdown(doc, 0)).toBe(
      doc.replace("- [ ] one", "- [x] one"),
    );
    expect(toggleTaskInMarkdown(doc, 1)).toBe(
      doc.replace("- [x] two", "- [ ] two"),
    );
    expect(toggleTaskInMarkdown(doc, 3)).toBe(
      doc.replace("[X] ordered", "[ ] ordered"),
    );
    expect(toggleTaskInMarkdown(doc, 5)).toBeNull();
  });

  it("counts tasks in the body, not the frontmatter", () => {
    const text = "---\nchecklist:\n  - [ ] fake\n---\n- [ ] real\n- [x] done";
    expect(countTasks(text)).toBe(2);
    const toggled = toggleTaskInMarkdown(text, 0);
    expect(toggled).toBe(
      "---\nchecklist:\n  - [ ] fake\n---\n- [x] real\n- [x] done",
    );
  });

  it("keeps CRLF line endings and BOM frontmatter intact", () => {
    const text = "﻿---\r\ntitle: t\r\n---\r\n- [ ] a\r\n- [ ] b\r\n";
    expect(toggleTaskInMarkdown(text, 1)).toBe(
      "﻿---\r\ntitle: t\r\n---\r\n- [ ] a\r\n- [x] b\r\n",
    );
  });
});

describe("task detection in nested and indented code", () => {
  it("ignores fences inside list items and blockquotes", () => {
    const text = [
      "- [ ] a",
      "  ```md",
      "  - [ ] fake",
      "  ```",
      "> ```",
      "> - [ ] fake quoted",
      "> ```",
      "- [ ] b",
    ].join("\n");
    expect(taskLineIndexes(text)).toEqual([0, 7]);
  });

  it("ignores indented code blocks but not nested lists", () => {
    const text = [
      "- [ ] a",
      "    - [ ] nested deep",
      "",
      "para",
      "",
      "    - [ ] code fake",
      "    - [x] code fake 2",
      "",
      "- [ ] b",
    ].join("\n");
    expect(taskLineIndexes(text)).toEqual([0, 1, 8]);
  });

  it("requires a matching, long-enough closing fence", () => {
    const text = "````\n```\n- [ ] fake\n````\n- [ ] real";
    expect(taskLineIndexes(text)).toEqual([4]);
  });
});

describe("taskLineText", () => {
  it("returns the source line of a task", () => {
    expect(taskLineText("x\n- [ ] a\n- [x] b", 1)).toBe("- [x] b");
    expect(taskLineText("- [ ] a", 3)).toBeNull();
  });
});
