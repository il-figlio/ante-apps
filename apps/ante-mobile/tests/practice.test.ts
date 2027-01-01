import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  changeSet, diffRows, initialPractice, order, practiceProject, sessions, status, type FileChange,
} from "@/features/practice/practice";
import { reproduce, trials } from "@/features/practice/reproduce";

// The mobile scenario order differs from the recorded test run. Pair each
// scenario with the assertion covering that behavior in the corresponding file.
const cases = [
  { id: "retry", module: "comments", ticket: "#418", line: 22, checks: [2, 1, 3], failed: 2, added: 28, removed: 1 },
  { id: "views", module: "views", ticket: "#427", line: 18, checks: [2, 4, 0], failed: 4, added: 48, removed: 5 },
  { id: "search", module: "search", ticket: "PR #431", line: 14, checks: [2, 3, 4], failed: 4, added: 53, removed: 0 },
] as const;

function source(side: "before" | "after", module: string) {
  return readFileSync(`src/features/practice/relay/${side}/${module}.js`, "utf8").split("\n");
}

// Walk the displayed rows, including gaps between hunks. The local patched
// module must be exactly reproducible from the original and the screen's diff.
function patchedSource(file: FileChange, original: string[]) {
  const result: string[] = [];
  let cursor = 0;
  for (const row of diffRows(file)) {
    if (row.kind === "header") {
      const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(row.line);
      expect(header).not.toBeNull();
      const start = Number(header![1]) - 1;
      expect(start).toBeGreaterThanOrEqual(cursor);
      result.push(...original.slice(cursor, start));
      cursor = start;
      expect(result.length).toBe(Number(header![2]) - 1);
      expect(row.number).toBe("");
      continue;
    }
    expect(row.number).toBe(String((row.kind === "del" ? cursor : result.length) + 1));
    const text = row.line.slice(1);
    if (row.kind !== "add") expect(text).toBe(original[cursor++]);
    if (row.kind !== "del") result.push(text);
  }
  return result.concat(original.slice(cursor));
}

describe("Relay sessions", () => {
  it("starts with two investigations and a completed patch, without sharing state across visits", () => {
    expect(practiceProject).toBe("Relay");
    expect(order).toEqual(["retry", "views", "search"]);
    expect(Object.keys(sessions)).toEqual(order);
    const state = initialPractice();
    expect(order.map(id => status(id, state[id].patched))).toEqual([
      "Needs you", "Ready for review", "Changes requested",
    ]);
    expect(status("views", false)).toBe("Plan ready");
    for (const id of order) {
      expect(state[id]).toEqual({ patched: id === "views", input: "", scenario: 0, run: null });
      expect(state[id]).not.toBe(initialPractice()[id]);
      expect(status(id, true)).toBe("Ready for review");
    }
    state.retry.input = "only this visit";
    state.retry.patched = true;
    expect(state.search.input).toBe("");
    expect(initialPractice().retry).toEqual({ patched: false, input: "", scenario: 0, run: null });
  });

  for (const { id, module, ticket, line, checks, failed, added, removed } of cases) {
    it(`${ticket} links the finding and failing tests to the correct two files`, () => {
      const before = changeSet(id, false);
      const after = changeSet(id, true);
      const path = `src/${module}.js`;
      const test = `test/${module}.test.js`;
      expect(sessions[id].ticket).toBe(ticket);
      expect(sessions[id].location).toBe(`${path}:${line}`);
      expect(before.files.map(file => file.path)).toEqual([test]);
      expect(after.files.map(file => file.path)).toEqual([path, test]);
      expect(before.files[0]).toEqual(after.files[1]);
      expect(before.check).toBe(`node --test --test-reporter=tap ${test}`);
      expect(after.check).toBe(before.check);
      expect(before.failed).toBe(failed);
      expect(before.passed).toBe(2);
      expect(after.failed).toBe(0);
      expect(after.passed).toBe(2 + failed);
      expect(after.tests).toEqual(before.tests.map(item => ({ title: item.title, ok: true })));
      const addedTests = before.files[0].lines.flatMap(text => {
        const name = /^\+test\('([^']+)'/.exec(text);
        return name ? [name[1]] : [];
      });
      expect(addedTests).toEqual(before.tests.filter(test => !test.ok).map(test => test.title));
      expect(before.removed).toBe(0);
      expect(before.added).toBe(before.files[0].added);
      expect({ added: after.added, removed: after.removed }).toEqual({ added, removed });
      for (const file of after.files) {
        const rows = diffRows(file);
        expect(rows.filter(row => row.kind === "add")).toHaveLength(file.added);
        expect(rows.filter(row => row.kind === "del")).toHaveLength(file.removed);
      }
    });

    it(`${ticket} shows exactly the patch executed by Try it, including line numbers`, () => {
      const [file] = changeSet(id, true).files;
      const original = source("before", module);
      expect(patchedSource(file, original)).toEqual(source("after", module));
      const beforeLines = file.lines.filter(row => /^[ -]/.test(row)).map(row => row.slice(1));
      expect(beforeLines).toContain(original[line - 1]);
    });

    it(`${ticket} agrees with the recorded outcome for every local scenario before and after the patch`, async () => {
      expect(trials[id].scenarios).toHaveLength(checks.length);
      for (const patched of [false, true]) {
        const recorded = changeSet(id, patched);
        for (const [index, check] of checks.entries()) {
          const result = await reproduce(id, patched, index, trials[id].sample);
          expect(result.ok, trials[id].scenarios[index]).toBe(recorded.tests[check].ok);
        }
      }
    });
  }
});
