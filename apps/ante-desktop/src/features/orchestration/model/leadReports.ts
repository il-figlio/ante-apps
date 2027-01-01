/**
 * What a Delegate lead is told about its workers, and when a worker counts as
 * told. Pure and IO-free: the Orchestrator owns state and side effects and
 * asks this module what to say.
 *
 * - Reports: everything that settled (or went silent, or is waiting on the
 *   lead) since the lead last looked arrives as ONE continuation turn, headed
 *   by a one-line summary ("3 workers reported back: 2 completed, 1 failed.").
 *   Each item and the whole batch are bounded; what does not fit is listed one
 *   line per task with a pointer to `get`.
 * - Views: `list` and `wait` replies are bounded too; `get` returns one task in
 *   full.
 * - Delivery: a settled task is "delivered" once the lead has been told it
 *   settled. A continuation report always delivers what it lists (in full or
 *   as an overflow line pointing at `get`). A mid-turn read delivers a task
 *   only when the reply carried its whole stored result and error; a result
 *   the reply trimmed stays undelivered, so the next report still covers it.
 * - Silence: a running worker with no harness activity for the silence window
 *   is reported once as silent (it is never stopped for it); activity clears
 *   the episode, and a silence the lead was already told about is followed by
 *   a "recovered" note in the next report.
 */
import type { TaskStatus } from "./orchestrationState";

/** Tail of one result in an automatic report (matches Ante session reports). */
export const REPORT_RESULT_MAX_CHARS = 12_000;
/** One worker error in a report or a view. */
export const REPORT_ERROR_MAX_CHARS = 2_000;
/** Every item body in one report together (matches Ante session batches). */
export const REPORT_BATCH_MAX_CHARS = 48_000;
/** A crowded report shares the batch, but never cuts an item below this. */
export const REPORT_ITEM_MIN_SHARE = 2_000;
/** An approval's detail, as before. */
export const REPORT_INPUT_DETAIL_MAX_CHARS = 2_000;
/** A question set, as JSON. */
export const REPORT_QUESTIONS_MAX_CHARS = 4_000;
/** Tail of one result in a `list` or `wait` reply. */
export const VIEW_RESULT_MAX_CHARS = 4_000;
/** Every result in one `list` or `wait` reply together. */
export const VIEW_BATCH_MAX_CHARS = 24_000;
/** A dispatch's own error in a view; its result duplicates the task's. */
export const VIEW_DISPATCH_ERROR_MAX_CHARS = 500;
/**
 * A running worker with no harness events for this long "went silent". The
 * same window as Parallel's idle watchdog (PARALLEL_IDLE_TIMEOUT_MS; a test
 * pins them together), but a Delegate worker is only reported, never stopped.
 */
export const WORKER_SILENCE_MS = 300_000;
/** How often silence is checked while a worker runs (PARALLEL_IDLE_CHECK_MS). */
export const WORKER_SILENCE_CHECK_MS = 15_000;

export type SettledStatus = Exclude<TaskStatus, "queued" | "running" | "cancelling">;

export function isSettledStatus(status: TaskStatus): status is SettledStatus {
  return status !== "queued" && status !== "running" && status !== "cancelling";
}

export type BoundedText = { text: string; total: number; truncated: boolean };

/** The last `max` characters: a worker's final answer is at the end. */
export function boundTail(value: string, max: number): BoundedText {
  const total = value.length;
  if (total <= max) return { text: value, total, truncated: false };
  return { text: max > 0 ? value.slice(-max) : "", total, truncated: true };
}

/**
 * Start and end of an error, with the middle marked as omitted: the message
 * leads and the cause (or stack) usually trails.
 */
export function boundHeadTail(value: string, max: number): BoundedText {
  const total = value.length;
  if (total <= max) return { text: value, total, truncated: false };
  const marker = (omitted: number) => `\n…[${count(omitted)} characters omitted]…\n`;
  // Sized for the longest possible count, so the result never exceeds `max`.
  const keep = Math.max(0, max - marker(total).length);
  const head = Math.ceil(keep / 2);
  const tail = keep - head;
  return {
    text: `${value.slice(0, head)}${marker(total - keep)}${tail ? value.slice(-tail) : ""}`,
    total,
    truncated: true,
  };
}

const count = (value: number) => value.toLocaleString("en-US");

function duration(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours} h ${rest} min` : `${hours} h`;
}

const firstLine = (value: string, max = 200) => {
  const line = value.trim().split(/\r?\n/, 1)[0] ?? "";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

export type LeadReportItem =
  | {
      kind: "settled";
      taskId: string;
      title: string;
      status: SettledStatus;
      result: string;
      error?: string;
    }
  | {
      kind: "needsInput";
      taskId: string;
      title: string;
      request: {
        kind: "approval" | "question";
        requestId: number;
        label: string;
        detail?: string;
        questions?: unknown;
      };
    }
  | { kind: "silent"; taskId: string; title: string; silentForMs: number }
  | { kind: "recovered"; taskId: string; title: string; silentForMs: number };

export type LeadReportBudget = {
  result: number;
  error: number;
  batch: number;
  minShare: number;
  detail: number;
  questions: number;
};

export const LEAD_REPORT_BUDGET: LeadReportBudget = {
  result: REPORT_RESULT_MAX_CHARS,
  error: REPORT_ERROR_MAX_CHARS,
  batch: REPORT_BATCH_MAX_CHARS,
  minShare: REPORT_ITEM_MIN_SHARE,
  detail: REPORT_INPUT_DETAIL_MAX_CHARS,
  questions: REPORT_QUESTIONS_MAX_CHARS,
};

const HEADER_ORDER = [
  "completed",
  "failed",
  "blocked",
  "interrupted",
  "cancelled",
  "needs input",
  "silent",
  "recovered",
] as const;

/**
 * The one summary line a report starts with, e.g. "3 workers reported back:
 * 2 completed, 1 failed." The worker count is of distinct tasks; each item
 * adds to its own kind.
 */
export function leadReportHeader(items: readonly LeadReportItem[]): string {
  const tally = new Map<string, number>();
  for (const item of items) {
    const key =
      item.kind === "settled"
        ? item.status
        : item.kind === "needsInput"
          ? "needs input"
          : item.kind;
    tally.set(key, (tally.get(key) ?? 0) + 1);
  }
  const workers = new Set(items.map((item) => item.taskId)).size;
  const parts = HEADER_ORDER.flatMap((key) =>
    tally.get(key) ? [`${tally.get(key)} ${key}`] : [],
  );
  return `${workers} worker${workers === 1 ? "" : "s"} reported back: ${parts.join(", ")}.`;
}

export type LeadReport = {
  /** The continuation turn's text. */
  text: string;
  header: string;
  /** Settled tasks this report told the lead about: mark them delivered. */
  notified: string[];
  /** Settled tasks shown with their whole stored result and error. */
  full: string[];
  /** Settled or waiting tasks that only got an overflow line. */
  overflow: string[];
};

function settledBlock(
  item: Extract<LeadReportItem, { kind: "settled" }>,
  share: number,
  budget: LeadReportBudget,
): { text: string; full: boolean } {
  const error = item.error?.trim()
    ? boundHeadTail(item.error.trim(), Math.min(budget.error, share))
    : undefined;
  const room = Math.max(0, Math.min(budget.result, share - (error?.text.length ?? 0)));
  const result = boundTail(item.result, room);
  const lines = [`${item.taskId} — ${item.title}: ${item.status}`];
  if (error) lines.push(`Error: ${error.text}`);
  if (result.text.trim()) lines.push(result.text);
  else if (!error) lines.push("(no final message)");
  if (result.truncated)
    lines.push(
      `[Showing the last ${count(result.text.length)} of ${count(result.total)} characters. Read the whole result with \`get ${item.taskId}\`.]`,
    );
  else if (error?.truncated)
    lines.push(`[The error was shortened. Read it in full with \`get ${item.taskId}\`.]`);
  return {
    text: lines.join("\n"),
    full: !result.truncated && !error?.truncated,
  };
}

function inputBlock(
  item: Extract<LeadReportItem, { kind: "needsInput" }>,
  share: number,
  budget: LeadReportBudget,
): string {
  const { request } = item;
  const detail = request.detail
    ? boundHeadTail(request.detail, Math.min(budget.detail, share))
    : undefined;
  let questions = "";
  if (request.questions !== undefined) {
    const json = JSON.stringify(request.questions) ?? "";
    const room = Math.min(budget.questions, Math.max(0, share - (detail?.text.length ?? 0)));
    questions =
      json.length <= room
        ? json
        : `${json.slice(0, room)}…[questions shortened; read needsInput with \`get ${item.taskId}\`]`;
  }
  return [
    `${item.taskId} — ${item.title} needs ${request.kind === "approval" ? "an approval" : "an answer"} (requestId ${request.requestId}): ${request.label}`,
    detail?.text ?? "",
    questions,
  ]
    .filter((line, index) => index === 0 || line)
    .join("\n");
}

function settledOverflowLine(item: Extract<LeadReportItem, { kind: "settled" }>) {
  const size = item.result.length
    ? `${count(item.result.length)} chars`
    : "no final message";
  const error = item.error?.trim() ? ` — error: ${firstLine(item.error)}` : "";
  return `- ${item.taskId} — ${item.title}: ${item.status} — ${size}${error}, read it with \`get ${item.taskId}\``;
}

function inputOverflowLine(item: Extract<LeadReportItem, { kind: "needsInput" }>) {
  return `- ${item.taskId} — ${item.title} needs ${item.request.kind === "approval" ? "an approval" : "an answer"} (requestId ${item.request.requestId}): ${firstLine(item.request.label)} — read needsInput with \`get ${item.taskId}\``;
}

/**
 * One continuation turn for everything in `items`. Waiting agents are fitted
 * first (they are stopped until the lead decides), then settled results in the
 * order given. Each takes a fair share of the batch, between `minShare` and
 * the per-item cap; an item that no longer fits gets one overflow line.
 * Silence and recovery notes are one line each and always fit.
 */
export function buildLeadReport(
  items: readonly LeadReportItem[],
  options: { pauseNote?: string; budget?: Partial<LeadReportBudget> } = {},
): LeadReport {
  const budget = { ...LEAD_REPORT_BUDGET, ...options.budget };
  const settled = items.filter(
    (item): item is Extract<LeadReportItem, { kind: "settled" }> => item.kind === "settled",
  );
  const asks = items.filter(
    (item): item is Extract<LeadReportItem, { kind: "needsInput" }> => item.kind === "needsInput",
  );
  const silent = items.filter((item) => item.kind === "silent");
  const recovered = items.filter((item) => item.kind === "recovered");
  const large = settled.length + asks.length;
  const share = large
    ? Math.max(
        budget.minShare,
        Math.min(
          Math.max(budget.result + budget.error, budget.detail + budget.questions),
          Math.floor(budget.batch / large),
        ),
      )
    : 0;
  let remaining = budget.batch;
  const overflow: string[] = [];
  const overflowLines: string[] = [];
  const askBlocks: string[] = [];
  for (const item of asks) {
    const block = inputBlock(item, share, budget);
    if (block.length <= remaining) {
      askBlocks.push(block);
      remaining -= block.length;
    } else {
      overflow.push(item.taskId);
      overflowLines.push(inputOverflowLine(item));
    }
  }
  const resultBlocks: string[] = [];
  const full: string[] = [];
  for (const item of settled) {
    const block = settledBlock(item, share, budget);
    if (block.text.length <= remaining) {
      resultBlocks.push(block.text);
      remaining -= block.text.length;
      if (block.full) full.push(item.taskId);
    } else {
      overflow.push(item.taskId);
      overflowLines.push(settledOverflowLine(item));
    }
  }
  const header = leadReportHeader(items);
  const text = [
    header,
    options.pauseNote
      ? `Previous interruption: ${options.pauseNote}\nInterrupted workers were continued from their retained checkouts. Inspect their results normally before review. Policy-blocked tasks were not restarted; correct or explicitly re-scope those tasks before retrying them. Dependent validation remains queued until its prerequisites pass review.`
      : "",
    resultBlocks.length
      ? `Worker results are ready. Review the work, request corrections through the CLI when needed, and finish the original task.\n\n${resultBlocks.join("\n\n")}`
      : "",
    askBlocks.length
      ? `These agents are blocked waiting on you. Decide each one with respond or answer; they stay stopped until you do. Judge it against the task you assigned, and ask the user in this conversation only when the call is genuinely theirs to make.\n\n${askBlocks.join("\n\n")}`
      : "",
    overflowLines.length
      ? `These did not fit in this report (${count(budget.batch)} characters). Each is listed once; read it with get before acting on it.\n${overflowLines.join("\n")}`
      : "",
    silent.length
      ? `These agents have gone silent: no activity from their harness for a while. They are still running and were not stopped. Check one with get, steer it, or cancel it if it is stuck; otherwise keep supervising.\n${silent
          .map((item) => `- ${item.taskId} — ${item.title}: silent for ${duration(item.silentForMs)}, still running`)
          .join("\n")}`
      : "",
    recovered.length
      ? `Active again after you were told they went silent:\n${recovered
          .map((item) => `- ${item.taskId} — ${item.title}: active again after ${duration(item.silentForMs)} without activity`)
          .join("\n")}`
      : "",
  ]
    .filter(Boolean)
    .join("\n\n");
  return {
    text,
    header,
    notified: settled.map((item) => item.taskId),
    full,
    overflow,
  };
}

/** Whether a set of report items is worth waking an idle lead for. */
export function reportWakesLead(items: readonly LeadReportItem[]): boolean {
  // "Recovered" is good news about work already in hand: it rides along.
  return items.some((item) => item.kind !== "recovered");
}

export type ViewTaskInput = {
  id: string;
  status: TaskStatus;
  delivered: boolean;
  result: string;
  error?: string;
};

export type BoundedTaskFields = {
  result: string;
  /** Length of the stored result; `result` may be its tail. */
  resultChars: number;
  resultTruncated?: true;
  error?: string;
  errorTruncated?: true;
};

export type ViewBudget = { result: number; batch: number; error: number };
export const LEAD_VIEW_BUDGET: ViewBudget = {
  result: VIEW_RESULT_MAX_CHARS,
  batch: VIEW_BATCH_MAX_CHARS,
  error: REPORT_ERROR_MAX_CHARS,
};

/**
 * Bound the result and error of every task in a `list`/`wait` reply. Results
 * the lead has not been told about come first; once the batch is spent, a
 * result is left out (resultTruncated, resultChars) and `get` returns it.
 * `full` names the settled tasks whose whole result and error were included.
 */
export function boundTaskViews(
  tasks: readonly ViewTaskInput[],
  budget: ViewBudget = LEAD_VIEW_BUDGET,
): { fields: Map<string, BoundedTaskFields>; full: string[] } {
  const unseen = (task: ViewTaskInput) =>
    !task.delivered && isSettledStatus(task.status);
  const order = [
    ...tasks.filter(unseen),
    ...tasks.filter((task) => !unseen(task)),
  ];
  let remaining = budget.batch;
  const fields = new Map<string, BoundedTaskFields>();
  const full: string[] = [];
  for (const task of order) {
    const error = task.error ? boundHeadTail(task.error, budget.error) : undefined;
    const result = boundTail(task.result, Math.min(budget.result, Math.max(0, remaining)));
    remaining -= result.text.length;
    fields.set(task.id, {
      result: result.text,
      resultChars: result.total,
      ...(result.truncated ? { resultTruncated: true as const } : {}),
      ...(error ? { error: error.text } : {}),
      ...(error?.truncated ? { errorTruncated: true as const } : {}),
    });
    if (isSettledStatus(task.status) && !result.truncated && !error?.truncated)
      full.push(task.id);
  }
  return { fields, full };
}

/**
 * Which settled tasks a reply has now told the lead about: those not yet
 * delivered whose reply carried the whole stored result and error.
 */
export function deliveredByRead(
  tasks: readonly Pick<ViewTaskInput, "id" | "status" | "delivered">[],
  shownInFull: Iterable<string>,
): string[] {
  const shown = new Set(shownInFull);
  return tasks
    .filter((task) => !task.delivered && isSettledStatus(task.status) && shown.has(task.id))
    .map((task) => task.id);
}

/** Per running dispatch: when its harness last showed activity. */
export type WorkerWatch = {
  lastActivityAt: number;
  /** Set once the episode was flagged; cleared by the next activity. */
  silent: boolean;
};

export function startWorkerWatch(now: number): WorkerWatch {
  return { lastActivityAt: now, silent: false };
}

/**
 * Any harness event is activity. A worker that was flagged silent recovers,
 * and how long it was quiet is returned.
 */
export function noteWorkerActivity(
  watch: WorkerWatch | undefined,
  now: number,
): { watch: WorkerWatch; recoveredAfterMs?: number } {
  if (watch?.silent)
    return {
      watch: startWorkerWatch(now),
      recoveredAfterMs: Math.max(0, now - watch.lastActivityAt),
    };
  return { watch: startWorkerWatch(now) };
}

/**
 * Which watched workers went silent at `now`. A worker that is waiting on the
 * lead (an approval or question) or for an app-wide turn slot is not stalled:
 * its clock is held (restarted at `now`). Each episode is flagged once.
 */
export function checkWorkerSilence(
  entries: readonly { key: string; watch: WorkerWatch; held: boolean }[],
  now: number,
  silenceMs: number = WORKER_SILENCE_MS,
): {
  watches: Map<string, WorkerWatch>;
  newlySilent: { key: string; silentForMs: number }[];
} {
  const watches = new Map<string, WorkerWatch>();
  const newlySilent: { key: string; silentForMs: number }[] = [];
  for (const { key, watch, held } of entries) {
    if (held && !watch.silent) {
      watches.set(key, { ...watch, lastActivityAt: now });
      continue;
    }
    const quiet = now - watch.lastActivityAt;
    if (!watch.silent && quiet >= silenceMs) {
      watches.set(key, { ...watch, silent: true });
      newlySilent.push({ key, silentForMs: quiet });
      continue;
    }
    watches.set(key, watch);
  }
  return { watches, newlySilent };
}
