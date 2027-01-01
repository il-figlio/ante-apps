import { describe, expect, it } from "vitest";
import {
  LEAD_REPORT_BUDGET,
  REPORT_BATCH_MAX_CHARS,
  REPORT_ERROR_MAX_CHARS,
  WORKER_SILENCE_CHECK_MS,
  WORKER_SILENCE_MS,
  boundHeadTail,
  boundTail,
  boundTaskViews,
  buildLeadReport,
  checkWorkerSilence,
  deliveredByRead,
  leadReportHeader,
  noteWorkerActivity,
  reportWakesLead,
  startWorkerWatch,
  type LeadReportItem,
} from "./leadReports";
import {
  PARALLEL_IDLE_CHECK_MS,
  PARALLEL_IDLE_TIMEOUT_MS,
} from "../../parallel/model/parallelController";

const settled = (
  taskId: string,
  status: Extract<LeadReportItem, { kind: "settled" }>["status"],
  result = "",
  error?: string,
): LeadReportItem => ({
  kind: "settled",
  taskId,
  title: `Title ${taskId}`,
  status,
  result,
  ...(error !== undefined ? { error } : {}),
});

describe("bounded text", () => {
  it("keeps the tail of a result and both ends of an error", () => {
    expect(boundTail("abcdef", 10)).toEqual({ text: "abcdef", total: 6, truncated: false });
    expect(boundTail("abcdef", 3)).toEqual({ text: "def", total: 6, truncated: true });
    const error = `HEAD${"x".repeat(50_000)}TAIL`;
    const bounded = boundHeadTail(error, 500);
    expect(bounded.truncated).toBe(true);
    expect(bounded.text.length).toBeLessThanOrEqual(500);
    expect(bounded.text.startsWith("HEAD")).toBe(true);
    expect(bounded.text.endsWith("TAIL")).toBe(true);
    expect(bounded.text).toContain("characters omitted");
  });
});

describe("lead report", () => {
  it("one worker failing while others run is one report, not held for the rest", () => {
    // The caller only ever passes what has settled; nothing waits on running work.
    const report = buildLeadReport([settled("t1", "failed", "partial", "Provider crashed")]);
    expect(report.header).toBe("1 worker reported back: 1 failed.");
    expect(report.text.split("\n")[0]).toBe(report.header);
    expect(report.text).toContain("t1 — Title t1: failed\nError: Provider crashed\npartial");
    expect(report.notified).toEqual(["t1"]);
    expect(report.full).toEqual(["t1"]);
  });

  it("coalesces several settled workers under one summary line", () => {
    const report = buildLeadReport([
      settled("a", "completed", "A done"),
      settled("b", "completed", "B done"),
      settled("c", "failed", "", "boom"),
    ]);
    expect(report.header).toBe("3 workers reported back: 2 completed, 1 failed.");
    expect(report.text.match(/reported back/g)).toHaveLength(1);
    expect(report.text.match(/Worker results are ready/g)).toHaveLength(1);
    for (const id of ["a", "b", "c"]) expect(report.text).toContain(`${id} — Title ${id}`);
    expect(report.notified).toEqual(["a", "b", "c"]);
  });

  it("summarizes the overflow one line per task when the batch is over budget", () => {
    const items = Array.from({ length: 40 }, (_, index) =>
      settled(`task-${index}`, "completed", `${index}:`.padEnd(12_400, "r")),
    );
    const report = buildLeadReport(items);
    // Every item body together stays within the batch, plus fixed framing.
    expect(report.text.length).toBeLessThan(REPORT_BATCH_MAX_CHARS + 12_000);
    expect(report.overflow.length).toBeGreaterThan(0);
    expect(report.notified).toHaveLength(40);
    for (const id of report.overflow)
      expect(report.text).toContain(
        `- ${id} — Title ${id}: completed — 12,400 chars, read it with \`get ${id}\``,
      );
    expect(report.text).toContain("These did not fit in this report");
    // Each item kept the tail of its result and says how to read the rest.
    expect(report.text).toContain("Read the whole result with `get task-0`");
    expect(report.full).toEqual([]);
  });

  it("bounds a huge error even when the batch has room", () => {
    const error = `Fatal: ${"stack frame\n".repeat(20_000)}last line`;
    const report = buildLeadReport([settled("t", "failed", "", error)]);
    expect(report.text.length).toBeLessThan(REPORT_ERROR_MAX_CHARS + 1_000);
    expect(report.text).toContain("Fatal:");
    expect(report.text).toContain("last line");
    expect(report.text).toContain("Read it in full with `get t`");
    expect(report.full).toEqual([]);
  });

  it("reports cancelled, blocked, waiting and silent workers together", () => {
    const items: LeadReportItem[] = [
      settled("c", "cancelled"),
      settled("b", "blocked", "", "wrote outside its scope"),
      {
        kind: "needsInput",
        taskId: "q",
        title: "Asker",
        request: {
          kind: "approval",
          requestId: 7,
          label: "Run rm",
          detail: "d".repeat(10_000),
        },
      },
      { kind: "silent", taskId: "s", title: "Quiet", silentForMs: 6 * 60_000 },
    ];
    const report = buildLeadReport(items);
    expect(report.header).toBe(
      "4 workers reported back: 1 blocked, 1 cancelled, 1 needs input, 1 silent.",
    );
    expect(report.text).toContain("c — Title c: cancelled\n(no final message)");
    expect(report.text).toContain("q — Asker needs an approval (requestId 7): Run rm");
    expect(report.text).not.toContain("d".repeat(LEAD_REPORT_BUDGET.detail + 1));
    expect(report.text).toContain("s — Quiet: silent for 6 min, still running");
    expect(report.notified).toEqual(["c", "b"]);
  });

  it("a recovery alone does not wake the lead", () => {
    const recovered: LeadReportItem = {
      kind: "recovered",
      taskId: "s",
      title: "Quiet",
      silentForMs: 7 * 60_000,
    };
    expect(reportWakesLead([recovered])).toBe(false);
    expect(reportWakesLead([recovered, settled("a", "completed")])).toBe(true);
    expect(buildLeadReport([settled("a", "completed", "ok"), recovered]).text).toContain(
      "s — Quiet: active again after 7 min without activity",
    );
    expect(leadReportHeader([recovered])).toBe("1 worker reported back: 1 recovered.");
  });
});

describe("bounded views and delivery", () => {
  it("shows unseen results first and in full when they fit", () => {
    const tasks = [
      { id: "old", status: "completed" as const, delivered: true, result: "o".repeat(30_000) },
      { id: "new", status: "completed" as const, delivered: false, result: "fresh" },
      { id: "run", status: "running" as const, delivered: true, result: "" },
    ];
    const { fields, full } = boundTaskViews(tasks, { result: 4_000, batch: 6_000, error: 2_000 });
    expect(fields.get("new")).toEqual({ result: "fresh", resultChars: 5 });
    expect(fields.get("old")).toMatchObject({ resultChars: 30_000, resultTruncated: true });
    expect(fields.get("old")!.result.length).toBe(4_000);
    expect(full).toContain("new");
    expect(full).not.toContain("old");
    expect(deliveredByRead(tasks, full)).toEqual(["new"]);
  });

  it("a result read in full via wait is not owed again; a trimmed one still is", () => {
    const tasks = [
      { id: "short", status: "failed" as const, delivered: false, result: "", error: "x" },
      { id: "long", status: "completed" as const, delivered: false, result: "l".repeat(9_000) },
    ];
    const { full } = boundTaskViews(tasks);
    expect(deliveredByRead(tasks, full)).toEqual(["short"]);
  });

  it("drops results once the view batch is spent", () => {
    const tasks = Array.from({ length: 10 }, (_, index) => ({
      id: `t${index}`,
      status: "completed" as const,
      delivered: false,
      result: "r".repeat(4_000),
    }));
    const { fields } = boundTaskViews(tasks, { result: 4_000, batch: 10_000, error: 2_000 });
    const shown = [...fields.values()].reduce((sum, field) => sum + field.result.length, 0);
    expect(shown).toBe(10_000);
    expect(fields.get("t9")).toEqual({ result: "", resultChars: 4_000, resultTruncated: true });
  });
});

describe("silence policy", () => {
  it("uses Parallel's idle window and check interval", () => {
    expect(WORKER_SILENCE_MS).toBe(PARALLEL_IDLE_TIMEOUT_MS);
    expect(WORKER_SILENCE_CHECK_MS).toBe(PARALLEL_IDLE_CHECK_MS);
  });

  it("reports a silent worker once, then a recovery", () => {
    const watch = startWorkerWatch(0);
    const early = checkWorkerSilence([{ key: "d", watch, held: false }], WORKER_SILENCE_MS - 1);
    expect(early.newlySilent).toEqual([]);
    const first = checkWorkerSilence([{ key: "d", watch, held: false }], WORKER_SILENCE_MS);
    expect(first.newlySilent).toEqual([{ key: "d", silentForMs: WORKER_SILENCE_MS }]);
    const flagged = first.watches.get("d")!;
    const again = checkWorkerSilence([{ key: "d", watch: flagged, held: false }], WORKER_SILENCE_MS * 3);
    expect(again.newlySilent).toEqual([]);
    const back = noteWorkerActivity(flagged, WORKER_SILENCE_MS * 2);
    expect(back.recoveredAfterMs).toBe(WORKER_SILENCE_MS * 2);
    expect(back.watch).toEqual({ lastActivityAt: WORKER_SILENCE_MS * 2, silent: false });
    expect(noteWorkerActivity(back.watch, WORKER_SILENCE_MS * 2 + 5).recoveredAfterMs).toBeUndefined();
  });

  it("holds the clock while a worker waits on the lead or for a slot", () => {
    const watch = startWorkerWatch(0);
    const held = checkWorkerSilence([{ key: "d", watch, held: true }], WORKER_SILENCE_MS * 4);
    expect(held.newlySilent).toEqual([]);
    expect(held.watches.get("d")!.lastActivityAt).toBe(WORKER_SILENCE_MS * 4);
  });
});

describe("silent label", () => {
  it("names a live running worker that went silent", async () => {
    const { orchestrationTaskLabel } = await import("./orchestrationSummary");
    const task = {
      sessionId: "w",
      title: "Worker",
      harness: "codex" as const,
      model: "m",
      status: "running" as const,
      silent: true,
    };
    expect(orchestrationTaskLabel(task, { status: "active", live: true, tasks: [task] })).toBe("Silent");
    expect(orchestrationTaskLabel({ ...task, needsInput: true }, { status: "active", live: true, tasks: [task] })).toBe("Needs input");
    expect(orchestrationTaskLabel(task, { status: "active", tasks: [task] })).toBe("Saved");
  });
});
