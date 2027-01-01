import { createHash, timingSafeEqual } from "node:crypto";
import { boxCommandId, BoxRefusal } from "./box-turn";
import type { HostEngine } from "./engine";
import type { HostSession } from "../src/features/connections/model/protocol";
import { toolRequest } from "../src/features/mobile/model/phoneToolApprovals";
import type { Block } from "../src/features/sessions/model/session";
import {
  buildQuestionReply,
  CUSTOM_OPTION_ID,
} from "../src/features/sessions/model/userQuestion";

// A Box has no Desktop, so the phone that started a turn decides what the
// turn may do. This follows the tool-approval rules of
// docs/ante/OPERATOR_LINK_CONTRACT.md: a decision names the exact request by
// its digest, only the device whose command started the turn may make it, and
// a request the phone cannot be shown whole is never approved there.

/** Mobile shows at most 2500 characters of a row; anything longer is clipped. */
const ROW_MAX = 2400;
/** Mobile keeps only this many rows. */
const ROWS_MAX = 8;
const AUDIT_MAX = 200;
/** How long a request may wait (docs/ante/OPERATOR_LINK_CONTRACT.md). */
export const APPROVAL_MS = 10 * 60_000;
const EXPIRED = "denied: nobody answered in 10 minutes";
const TOO_LONG = "denied: too long to review on a phone";
/** For example a number past 2^53, which JavaScript rounds: the agent would run another one. */
const UNSTATED = "denied: it could not be shown exactly";

export type BoxApproval = {
  id: string;
  action: "session.toolApproval";
  workflow: "tool";
  summary: string;
  anteId: "";
  origin: "phone";
  requestedAt: number;
  expiresAt: number;
  status: "pending";
  phoneMayDecide: boolean;
  content: { rows: { label: string; text: string }[] };
  binding: { digest: string; sessionId: string; requestRef: string };
};
type Pending = BoxApproval & { requestId: number; stated: boolean };
type Audit = {
  id: string;
  at: number;
  origin: "phone";
  action: string;
  outcome: "ok" | "refused";
  note: string;
};

/** The user block of the running turn, when this phone's command started it. */
function ownTurn(record: HostSession, peer: string): Block | undefined {
  if (record.status !== "running" || !record.runId) return;
  const user = record.session.blocks.findLast(
    (b) => b.role === "user" && !b.draft && !b.internal,
  );
  const id = user?.appRequestId;
  return id &&
    ["session.start", "conversation.send"].some(
      (method) => boxCommandId(peer, id, method) === user.id,
    )
    ? user
    : undefined;
}

/**
 * The question a session waits on, as the phone sees it. Ante numbers its
 * requests from 1 in every turn, and the phone keeps a card hidden while the
 * number it last answered is reported, so the phone's number includes the turn.
 */
export function phoneQuestion(record: HostSession) {
  const prompt = record.session.pendingQuestion;
  if (!prompt) return null;
  const turn = record.session.blocks.filter(
    (b) => b.role === "user" && !b.draft && !b.internal,
  ).length;
  return { ...prompt, requestId: turn * 1_000_000 + prompt.requestId };
}

/** Whether the turn running in this session was started by this phone. */
export const ownsTurn = (record: HostSession, peer: string) =>
  !!ownTurn(record, peer);

/**
 * Text as the owner reads it, with nothing in it hidden.
 * Characters that would hide or reorder it are written out as \u27e8U+200B\u27e9, and so are the
 * brackets themselves. White space the eye would miss is counted in the same brackets: tabs,
 * spaces that end a line, long runs, and blank lines that push what follows out of sight.
 */
const written = (c: string) =>
  `\u27e8U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}\u27e9`;
const count = (n: number, one: string) => `\u27e8${n} ${one}${n === 1 ? "" : "s"}\u27e9`;
/**
 * One look, one spelling: an accent that could have been part of its letter and is not, or a
 * letter with a second code, names another file but looks the same. Text in the usual form, which
 * includes scripts that need separate marks, stays as it is.
 */
const spelled = (text: string) =>
  text.normalize("NFC") === text
    ? text
    : text.replace(/[\p{M}\u1100-\u11ff]|\P{ASCII}/gu, (c) =>
        /[\p{M}\u1100-\u11ff]/u.test(c) || c.normalize("NFC") !== c ? written(c) : c,
      );
/** Letters written from right to left: they turn the order of the words around them. */
const RIGHT_TO_LEFT = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufeff\u{10800}-\u{10fff}\u{1e800}-\u{1efff}]/gu;
/** Scripts with letters that look like those of another. */
const ALIKE = [/\p{Script=Latin}/u, /\p{Script=Cyrillic}/u, /\p{Script=Greek}/u, /\p{Script=Armenian}/u, /\p{Script=Cherokee}/u, /\p{Script=Coptic}/u, /\p{Script=Lisu}/u];
/** In a word of two such scripts, every letter that is not Latin is written out. */
const unmixed = (text: string) =>
  text.replace(/[\p{L}\p{M}\p{N}]+/gu, (word) =>
    ALIKE.filter((script) => script.test(word)).length < 2
      ? word
      : word.replace(/\p{L}/gu, (c) => (ALIKE.slice(1).some((script) => script.test(c)) ? written(c) : c)),
  );
/** Latin letters that ordinary words use and that have no plain letter under an accent. */
const ORDINARY = /[ßẞæÆœŒøØđĐłŁþÞðÐŋŊħĦ]/;
/** They look like - / \\ : | ! ~ * < > ' , _ ^ and are not. */
const MARKS = /[\u02d7\u058a\u2010-\u2013\u2043\u2212\u2796\u2044\u2215\u2571\u27cb\u29f8\u2216\u29f5\u29f9\u2572\u2236\ua789\u02d0\u2223\u01c0\u2758\u01c3\u223c\u02dc\u2217\u204e\u2039\u203a\u02c2\u02c3\u02b9\u02bb-\u02bd\u02c8\u02ca\u02cb\u2032\u2035\u201a\u02cd\u02c4\u02c6]/;
/** Wide punctuation and single Korean letters: ordinary in their own scripts, and wide to see. */
const WIDE = /[\uff01-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65\u3130-\u318f]/;
/** Whether one character stands for another, or is drawn like one. */
const imitates = (c: string) =>
  MARKS.test(c) ||
  (c.normalize("NFKC") !== c && !WIDE.test(c)) ||
  (/\p{Script=Latin}/u.test(c) && !ORDINARY.test(c) && !/^[A-Za-z]/.test(c.normalize("NFD")));
const plainly = (text: string) => text.replace(/\P{ASCII}/gu, (c) => (imitates(c) ? written(c) : c));
const visible = (text: string) =>
  // The brackets of the text itself first, or it could imitate a character written out here.
  spelled(plainly(unmixed(text.replace(/[\u27e8\u27e9]/g, written).replace(RIGHT_TO_LEFT, written))))
    .replace(
      /(?![\n\t ])[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]/gu,
      written,
    )
    .replace(/\t+/g, (run) => count(run.length, "tab"))
    .replace(/^\n+|\n+$/g, (run) => count(run.length, "line break"))
    .replace(/ +(?=\n|\u27e8\d+ line break|$)/g, (run) => count(run.length, "space"))
    .replace(/ {41,}/g, (run) => count(run.length, "space"))
    .replace(/\n{4,}/g, (run) => `\n${count(run.length - 1, "blank line")}\n`);
/** `text` in rows, never splitting a surrogate pair: the listener refuses half of one. */
function split(text: string, max = ROW_MAX): string[] {
  const parts: string[] = [];
  for (let rest = text; rest; rest = rest.slice(parts.at(-1)!.length)) {
    const part = rest.slice(0, max);
    parts.push(
      rest.length > max && /[\uD800-\uDBFF]$/.test(part) ? part.slice(0, -1) : part,
    );
  }
  return parts;
}
/** An argument's name comes from the agent too: it may not pose as another row. */
const plain = (name: string) =>
  /^[A-Za-z_][\w.-]{0,21}$/.test(name) && !/^(tool|project|arguments)$/i.test(name);

/** The text an edit writes or replaces. It comes after the arguments that say where. */
const FILE_TEXT = new Set(["content", "old_string", "new_string", "new_source"]);

/**
 * What the owner reads before deciding, and whether that is all of the call.
 * It comes from the call's own arguments: the transcript's title and preview are
 * shortened (a script reads as its first line), so they never stand for it.
 */
function content(block: Block, cwd: string) {
  const request = block.approval?.request;
  const project = {
    label: "Project",
    text: cwd.replace(/\/+$/, "").split("/").pop() ?? "",
  };
  if (!request) return { rows: [project], whole: false };
  const edit = block.tool?.kind === "edit";
  // Text is shown as it is. Anything else is JSON and its label says so: "false"
  // and false would read the same. A blank text is quoted, or it would look missing.
  const field = (name: string, value: unknown) => {
    const words = typeof value === "string" && value.trim() !== "";
    return {
      label: words ? name : `${name} (${typeof value === "string" ? "quoted" : "JSON"})`,
      text: visible(words ? (value as string) : JSON.stringify(value, null, 2)),
    };
  };
  const given = Object.entries(request.args).filter(
    ([, value]) => value !== undefined,
  );
  let fields = given
    .filter(([name]) => !(edit && FILE_TEXT.has(name)))
    .map(([name, value]) => field(name, value));
  const files = given
    .filter(([name]) => edit && FILE_TEXT.has(name))
    .map(([name, value]) => field(name, value));
  if (fields.length > 4 || given.some(([name]) => !plain(name)))
    fields = [
      field("Arguments", Object.fromEntries(
        given.filter(([name]) => !(edit && FILE_TEXT.has(name))),
      )),
    ];
  const tool = visible(request.tool);
  const rows = [{ label: "Tool", text: tool.slice(0, 200) }];
  // The phone shows ROWS_MAX rows; the project's name is the last of them.
  let room = ROWS_MAX - 2;
  let whole = tool.length > 0 && tool.length <= 200;
  for (const { label, text } of [...fields, ...files]) {
    const parts = split(text);
    if (parts.length > room) {
      whole = false;
      break;
    }
    parts.forEach((part, i) =>
      rows.push({
        label: parts.length > 1 ? `${label} (${i + 1} of ${parts.length})` : label,
        text: part,
      }),
    );
    room -= parts.length;
  }
  // A call without arguments is its tool's name alone, which says it all.
  return { rows: [...rows, project], whole };
}

/** One line naming the call, marked when it is not all of it. */
function summary(block: Block): string {
  const request = block.approval?.request;
  if (!request) return "a tool call";
  const { args } = request;
  const main = ["command", "file_path", "path", "url", "pattern", "query"]
    .map((name) => args[name])
    .find((value) => typeof value === "string" && value.trim());
  const line = visible(
    (main ? `${request.tool}: ${String(main)}` : request.tool).replace(/\n/g, " \u23ce "),
  );
  return line.length > 400 ? `${split(line, 399)[0]}\u2026` : line;
}

/** What this phone may decide in the running turn; without a phone, all that waits. */
function pending(
  record: HostSession,
  peer: string | null,
  since: (digest: string) => number,
): Pending[] {
  if (peer === null ? record.status !== "running" || !record.runId : !ownTurn(record, peer))
    return [];
  const { session } = record;
  const cwd = session.cwd ?? "";
  return session.blocks.flatMap((block): Pending[] => {
    if (!block.approval || block.approval.decided) return [];
    const requestId = block.approval.requestId;
    const { rows, whole } = content(block, cwd);
    // The turn is part of the digest: a later turn may reuse a request number.
    const digest = createHash("sha256")
      .update(
        JSON.stringify([
          2,
          session.id,
          record.runId,
          requestId,
          cwd,
          // Everything that would run, not the shortened text the transcript keeps.
          block.approval.request ?? toolRequest(block),
        ]),
      )
      .digest("hex");
    const requestedAt = since(digest);
    return [
      {
        id: `${session.id}:${requestId}`,
        requestId,
        action: "session.toolApproval",
        workflow: "tool",
        summary: summary(block),
        anteId: "",
        origin: "phone",
        requestedAt,
        expiresAt: requestedAt + APPROVAL_MS,
        status: "pending",
        phoneMayDecide: whole,
        stated: !!block.approval.request,
        content: { rows },
        binding: { digest, sessionId: session.id, requestRef: `${requestId}` },
      },
    ];
  });
}

export class BoxApprovals {
  private readonly audit: (Audit & { peer: string })[] = [];
  private entries = 0;
  /** Decisions already carried out, so a repeat after a lost reply succeeds. */
  private readonly decided = new Map<string, string>();

  /** When each waiting request was first seen: the start of its ten minutes. */
  private readonly seen = new Map<string, number>();
  /** The phone whose message started each turn, by the turn's command ID. */
  private readonly starters = new Map<string, string>();

  constructor(
    private readonly engine: HostEngine,
    /** The Box sessions a phone may reach. */
    private readonly sessions: () => HostSession[],
    private readonly now: () => number = Date.now,
  ) {}

  private readonly since = (digest: string) => {
    const at = this.seen.get(digest) ?? this.now();
    this.seen.set(digest, at);
    return at;
  };

  /** Remembers which phone sent a message, so that its Activity can show a denial. */
  started(peer: string, id: string, method: string) {
    this.starters.set(boxCommandId(peer, id, method), peer);
    if (this.starters.size > 1000)
      this.starters.delete(this.starters.keys().next().value!);
  }

  /**
   * Denies what nobody can or did answer: a request too long to show whole, and one that
   * waited its ten minutes. Run on a timer, so a turn never waits for a phone to return.
   */
  sweep() {
    const waiting = new Set<string>();
    for (const record of this.sessions())
      for (const item of pending(record, null, this.since)) {
        waiting.add(item.binding.digest);
        const note = !item.phoneMayDecide
          ? item.stated
            ? TOO_LONG
            : UNSTATED
          : this.now() >= item.expiresAt
            ? EXPIRED
            : null;
        if (!note) continue;
        const user = record.session.blocks.findLast(
          (b) => b.role === "user" && !b.draft && !b.internal,
        );
        const peer = this.starters.get(user?.id ?? "") ?? "";
        this.send(peer, record, item, "deny");
        this.record(peer, "refused", note);
      }
    for (const digest of this.seen.keys())
      if (!waiting.has(digest)) this.seen.delete(digest);
  }

  private record(peer: string, outcome: Audit["outcome"], note: string) {
    this.audit.push({
      peer,
      id: `${Date.now()}-${this.entries++}`,
      at: Date.now(),
      origin: "phone",
      action: "session.toolApproval",
      outcome,
      note,
    });
    if (this.audit.length > AUDIT_MAX) this.audit.shift();
  }

  private send(
    peer: string,
    record: HostSession,
    item: Pending,
    decision: "allow" | "deny",
  ) {
    this.engine.command({
      type: "approve",
      commandId: boxCommandId(
        peer,
        `${item.binding.digest}:${decision}`,
        "approvals.decide",
      ),
      sessionId: record.session.id,
      runId: record.runId,
      requestId: item.requestId,
      decision,
    });
  }

  /** This phone's pending approvals, after the ones nobody can answer are settled. */
  list(peer: string): BoxApproval[] {
    this.sweep();
    return this.sessions().flatMap((record) =>
      pending(record, peer, this.since)
        .filter((item) => item.phoneMayDecide && this.now() < item.expiresAt)
        .map(({ requestId: _, stated: __, ...item }) => item),
    );
  }

  decide(peer: string, p: Record<string, unknown>) {
    const decision =
      p.decision === "approve"
        ? "allow"
        : p.decision === "deny"
          ? "deny"
          : null;
    if (typeof p.id !== "string" || !decision)
      throw new Error("Invalid approval decision");
    const key = JSON.stringify([peer, p.id, p.digest]);
    for (const record of this.sessions()) {
      const item = pending(record, peer, this.since).find((a) => a.id === p.id);
      if (!item) continue;
      const shown = Buffer.from(String(p.digest ?? ""));
      const digest = Buffer.from(item.binding.digest);
      if (shown.length !== digest.length || !timingSafeEqual(shown, digest))
        throw new Error("This request changed. Review it again.");
      if (this.now() >= item.expiresAt) {
        this.sweep();
        throw new Error("This request expired after 10 minutes and was denied. Nothing ran.");
      }
      if (!item.phoneMayDecide && decision === "allow")
        throw new Error(
          item.stated
            ? "This request is too long to approve on a phone"
            : "This request cannot be shown exactly, so it cannot be approved on a phone",
        );
      this.send(peer, record, item, decision);
      this.record(peer, "ok", decision === "allow" ? "approved" : "denied");
      this.decided.set(key, decision);
      if (this.decided.size > AUDIT_MAX)
        this.decided.delete(this.decided.keys().next().value!);
      return { ok: true };
    }
    if (this.decided.get(key) === decision) return { ok: true };
    // Also another phone's approval: say nothing about whether it exists.
    throw new Error("This approval is no longer waiting");
  }

  activity(peer: string) {
    return {
      items: this.audit
        .filter((entry) => entry.peer === peer)
        .map(({ peer: _, ...entry }) => entry),
    };
  }

  /** Answers the question the running turn asked this phone. */
  answer(
    peer: string,
    id: string,
    record: HostSession,
    p: Record<string, unknown>,
  ) {
    const commandId = boxCommandId(peer, id, "session.answerQuestion");
    // A repeat after a lost reply carries the same request ID: it was taken.
    const taken = this.engine.store.db
      .prepare("SELECT receipt FROM receipts WHERE id=?")
      .get(commandId);
    if (
      taken &&
      JSON.parse(String(taken.receipt)).sessionId === record.session.id
    )
      return { sessionId: record.session.id };
    const prompt = record.session.pendingQuestion;
    if (
      !ownsTurn(record, peer) ||
      !prompt ||
      phoneQuestion(record)!.requestId !== p.requestId
    )
      throw new BoxRefusal("This question is no longer waiting");
    const raw = (p.reply ?? {}) as Record<string, unknown>;
    const field = (value: unknown) =>
      value && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : {};
    let reply: ReturnType<typeof buildQuestionReply> = { kind: "skipped" };
    if (raw.kind === "answered") {
      // Keep only the questions and options that were asked.
      const answers: Record<string, string[]> = {};
      const custom: Record<string, string> = {};
      for (const question of prompt.questions) {
        const selected = field(raw.answers)[question.id];
        if (Array.isArray(selected))
          answers[question.id] = selected.filter(
            (option): option is string =>
              (option === CUSTOM_OPTION_ID && question.allowCustom) ||
              question.options.some((o) => o.id === option),
          );
        const text = field(raw.custom)[question.id];
        if (typeof text === "string" && text.length <= 10_000)
          custom[question.id] = text;
      }
      reply = buildQuestionReply(prompt.questions, answers, custom);
      // Only an explicit skip skips.
      if (reply.kind !== "answered") throw new Error("Invalid question answer");
    } else if (raw.kind !== "skipped")
      throw new Error("Invalid question answer");
    this.engine.command({
      type: "answer",
      commandId,
      sessionId: record.session.id,
      runId: record.runId,
      requestId: prompt.requestId,
      reply,
    });
    return { sessionId: record.session.id };
  }
}
