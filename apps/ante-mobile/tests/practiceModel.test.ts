import { describe, expect, it } from "vitest";
import { changeSet, sessions } from "@/features/practice/practice";
import { practiceFiles, practiceSummary, practiceTurns, topicFor } from "@/features/practice/practiceModel";
import { PROVIDER_SVGS } from "@/features/sessions/providerSvgs";

const examples = [
  { id: "retry", name: "comments", ago: 4, added: 28, removed: 1, failed: 2 },
  { id: "views", name: "views", ago: 51, added: 48, removed: 5, failed: 4 },
  { id: "search", name: "search", ago: 240, added: 53, removed: 0, failed: 4 },
] as const;

for (const { id, name, ago, added, removed, failed } of examples) {
  const example = sessions[id];
  describe(example.ticket, () => {
    it("describes a built-in Ante session without a third-party provider mark", () => {
      const now = 1_800_000_000_000;
      expect(practiceSummary(id, now)).toEqual({
        id, projectId: "relay", title: example.title, branch: example.branch,
        harness: "ante", model: "ante:default", modelName: "Ante default",
        updatedAt: now - ago * 60_000,
      });
      expect(PROVIDER_SVGS.ante).toContain('fill="#EA5518"');
      expect(PROVIDER_SVGS.ante).not.toBe(PROVIDER_SVGS.claude);
      expect(PROVIDER_SVGS.ante).not.toBe(PROVIDER_SVGS.codex);
    });

    for (const patched of [false, true]) {
      const revision = patched ? "patch" : "investigation";
      it("preserves both line numbers, hunk boundaries and counts for the " + revision, () => {
        const actual = practiceFiles(id, patched);
        const recorded = changeSet(id, patched);
        const test = "test/" + name + ".test.js";
        expect(actual.map(f => f.relative)).toEqual(patched ? ["src/" + name + ".js", test] : [test]);
        expect(actual.reduce((n, f) => n + f.additions, 0)).toBe(patched ? added : recorded.added);
        expect(actual.reduce((n, f) => n + f.deletions, 0)).toBe(patched ? removed : 0);
        actual.forEach((file, index) => {
          const original = recorded.files[index];
          expect(file).toMatchObject({
            status: "modified", additions: original.added, deletions: original.removed,
            staged: false, unstaged: true,
          });
          expect(file.lines).toHaveLength(original.lines.length);
          let old = 0, next = 0, endOld = 0, endNew = 0;
          file.lines.forEach((line, i) => {
            const raw = original.lines[i];
            if (line.kind === "hunk") {
              expect([old, next]).toEqual([endOld, endNew]);
              const header = /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@/.exec(raw)!;
              old = Number(header[1]);
              next = Number(header[3]);
              endOld = old + Number(header[2]);
              endNew = next + Number(header[4]);
              expect(line).toEqual({ kind: "hunk", text: raw, oldNumber: null, newNumber: null });
              return;
            }
            expect(line).toEqual({
              kind: raw.startsWith("-") ? "del" : raw.startsWith("+") ? "add" : "context",
              text: raw.slice(1),
              oldNumber: raw.startsWith("+") ? null : old++,
              newNumber: raw.startsWith("-") ? null : next++,
            });
          });
          expect([old, next]).toEqual([endOld, endNew]);
        });
      });

      it("uses only predefined prompts, replies and recorded tests for the " + revision, () => {
        const turns = practiceTurns(id, patched);
        expect(turns).toHaveLength(patched ? 2 : 1);
        expect(turns[0]).toEqual(practiceTurns(id, false)[0]);
        turns.forEach(({ id: key, items, ...extras }, i) => {
          expect(extras).toEqual({});
          const [prompt, work, answer] = items;
          expect(prompt).toEqual({ type: "user", id: key + "-prompt", text: i ? example.reply : example.request });
          expect(work).toMatchObject({
            type: "header", live: false, harness: "ante",
            label: i ? "Recorded · " + (2 + failed) + " passed" : "Recorded · 2 passed · " + failed + " failed",
          });
          expect(work).not.toHaveProperty("durationMs");
          expect(work).not.toHaveProperty("startedAt");
          if (work.type !== "header" || work.entries[0].type !== "phase") throw Error("No test fold");
          expect(work.entries[0].steps.map(step => ({ title: step.label, ok: !step.failed })))
            .toEqual(changeSet(id, i === 1).tests);
          expect(answer).toMatchObject({
            type: "text",
            text: (i ? [example.done, example.limit] : [example.finding, example.question]).join("\n\n"),
          });
        });
      });
    }

    it("recognizes its ticket and example prompt without echoing arbitrary text", () => {
      expect(topicFor(example.ticket)).toBe(id);
      expect(topicFor(example.title)).toBe(id);
      expect(topicFor(example.request)).toBe(id);
      const marker = "only in my input";
      expect(topicFor(example.ticket + " " + marker)).toBe(id);
      expect(JSON.stringify(practiceTurns(id, true))).not.toContain(marker);
    });
  });
}

describe("New session topic", () => {
  it.each([
    ["Fix duplicate comments", "retry"], ["Retry a comment", "retry"],
    ["Share the inbox filters", "views"], ["Open my saved inbox view", "views"],
    ["Review issue search", "search"], ["Out-of-order SEARCH results", "search"],
    ["Fix issue search.", "search"], ["Share my filtered inbox", "views"],
    ["Issue 418", "retry"], ["Ticket 427", "views"], ["PR 431 and #431", "search"],
  ])("matches %s", (prompt, id) => expect(topicFor(prompt)).toBe(id));

  it.each([
    "", "   ", "What's the weather?", "Run the project", "review my PR", "What's 418 plus 427?",
    "Search for my comments", "retry my upload", "#4180", "#999", "#427 and #431",
    "Fix duplicate comments in issue 999", "Ticket 427 and PR 431",
    "Share the filters and fix stale search results", "Search in the kitchen",
  ])("leaves %s unmatched", prompt => expect(topicFor(prompt)).toBeNull());
});
