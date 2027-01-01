import { isHarnessAuthError, supportsHarnessLogin } from "../../../integrations/harness/core/authSupport";
import { anteForSession, anteLook } from "../../antes/model/ante";
import { anteReactionBlocks } from "../../antes/model/anteReaction";
import { artifactCards } from "../../artifacts/artifacts";
import { redactSecrets } from "../../antes/model/anteMemory";
import { approvalLabel } from "../../mobile/model/phoneToolApprovals";
import { visibleUserPrompt } from "../../orchestration/model/orchestration";
import { desktopToolCall } from "./desktopToolCall";
import { isOperatorUserTurn, operatorUserPrompt } from "./operatorCommand";
import {
  HARNESS_TITLE,
  sessionDisplayTitle,
  sessionWorkCwd,
  type AgentStep,
  type Block,
  type HarnessId,
  type Session,
  type TaskListItem,
} from "./session";
import { legacyTaskListFromText } from "./taskList";
import {
  groupTurns,
  isFailedStatus,
  isHiddenTool,
  isSubagentBlock,
  needsApproval,
  subagentName,
  toolCallLabel,
  toolCallState,
} from "./transcriptActivity";

export type ChatExportOptions = {
  /** Adds what tools printed. Off, a tool call is one line. */
  toolOutput: boolean;
  /** Output that the loaded chat left in storage: a block's at its id, a subagent step's at `stepDetailKey`. */
  details?: ReadonlyMap<string, string>;
};

const HEADER =
  "Exported from Ante Desktop. Words that look like passwords or keys are replaced with [redacted].";
const MAX_LABEL_CHARS = 300;
const MONTHS =
  "January February March April May June July August September October November December".split(" ");

/**
 * A chat as Markdown: what its transcript shows, without hidden prompts, thinking, or the
 * contents of attachments. The words are other people's and agents', so nothing in them may pass
 * for the file's own structure: who spoke, where a message ends, or what was tool output.
 */
export function chatToMarkdown(session: Session, opts: ChatExportOptions): string {
  const ante = anteForSession(session.id);
  const anteName = ante && escapeText(label(anteLook(ante).name));
  const isAnte = !!ante || !!session.anteTranscript;
  // As the transcript does: an Ante's reaction sits on the message it answers.
  const blocks = isAnte ? anteReactionBlocks(session.blocks) : session.blocks;
  const out: string[] = [
    `# ${escapeText(label(sessionDisplayTitle(session.title, session.harness))) || "Chat"}`,
    HEADER,
  ];
  if (session.anteTranscript?.before != null)
    out.push("*Earlier messages of this chat are not in this file.*");

  const context: Context = {
    cwd: sessionWorkCwd(session),
    toolOutput: opts.toolOutput,
    details: opts.details,
  };
  // Who answered before the first handoff is only known from that handoff.
  let harness: HarnessId =
    blocks.find((block) => block.handoff)?.handoff?.from ?? session.harness;
  for (const turn of groupTurns(blocks)) {
    const first = turn[0];
    if (first.role === "handoff") {
      if (first.handoff?.status === "ready") {
        harness = first.handoff.to;
        out.push(`*Continued with ${HARNESS_TITLE[harness]}*`);
      }
      continue;
    }
    const user = first.role === "user" ? first : undefined;
    const answers = user?.turnModel?.harness ?? harness;
    const speaker = anteName || HARNESS_TITLE[answers];
    if (user) out.push(...userMessage(user, speaker));
    const reply = replyParts(user ? turn.slice(1) : turn, answers, context);
    for (const card of artifactCards(turn))
      reply.push(`Artifact: ${codeSpan(label(card.title))}`);
    if (!reply.length) continue;
    const habit = first.anteHabit;
    out.push(heading(speaker, habit?.at));
    if (habit) out.push(`Habit: ${codeSpan(label(habit.name))}`);
    out.push(...reply);
  }
  return `${out.join("\n\n")}\n`;
}

type Context = {
  cwd: string;
  toolOutput: boolean;
  details?: ReadonlyMap<string, string>;
};

function heading(speaker: string, at?: number): string {
  const time = at == null ? "" : plainTime(at);
  return `## ${speaker}${time ? ` · ${time}` : ""}`;
}

/** Local time, the same in every language: 25 December 2026, 14:05. */
function plainTime(at: number): string {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return "";
  const two = (value: number) => String(value).padStart(2, "0");
  return `${date.getDate()} ${MONTHS[date.getMonth()]} ${date.getFullYear()}, ${two(date.getHours())}:${two(date.getMinutes())}`;
}

function userMessage(block: Block, agent: string): string[] {
  const out = [
    heading(
      block.draft ? "You (draft, not sent)" : "You",
      block.draft ? undefined : (block.sentAt ?? block.startedAt),
    ),
  ];
  const card = block.secondOpinion;
  if (block.attachments?.length)
    out.push(
      block.attachments
        .map((file) => `- Attachment: ${codeSpan(label(file.name))}`)
        .join("\n"),
    );
  if (block.noteCard)
    out.push(`Note: ${codeSpan(label(block.noteCard.title || "Untitled"))}`);
  if (card)
    out.push(
      `${card.kind === "handoff" ? "Handoff" : "Second opinion"}: ${HARNESS_TITLE[card.from]} to ${HARNESS_TITLE[card.to]}`,
    );
  // The bubble shows a second opinion as its card, not the prompt behind it.
  if (!card || card.kind === "handoff") {
    const text = visibleUserPrompt(
      isOperatorUserTurn(block) ? operatorUserPrompt(block) : block.text,
    );
    if (text.trim()) out.push(containMarkdown(text));
  }
  if (block.ciContext) out.push("CI context was sent with this message.");
  if (block.anteReaction)
    out.push(`${agent} reacted ${escapeText(label(block.anteReaction))}`);
  return out;
}

/** The answer in order. Tool calls that follow each other make one list, unless output stands between them. */
function replyParts(blocks: Block[], harness: HarnessId, context: Context): string[] {
  const out: string[] = [];
  let steps: string[] = [];
  let introduced = false;
  const flush = () => {
    if (!steps.length) return;
    // The line above keeps these apart from a list that the agent wrote.
    out.push(introduced ? steps.join("\n") : `Steps:\n\n${steps.join("\n")}`);
    introduced = true;
    steps = [];
  };
  const say = (...parts: string[]) => {
    flush();
    introduced = false;
    out.push(...parts);
  };
  const step = (title: string, output?: string) => {
    steps.push(`- ${title}`);
    if (!output) return;
    flush();
    out.push(fenced(output));
  };
  for (const block of blocks) {
    switch (block.role) {
      case "assistant":
        if (block.text.trim()) say(containMarkdown(block.text));
        break;
      case "tool":
      case "approval":
        if (!isHiddenTool(block)) toolSteps(block, context, step);
        break;
      case "tasks":
        if (block.taskList?.items.length) say(taskList(block.taskList.items));
        break;
      case "plan": {
        // A proposal is a card with its own controls, not something said.
        if (block.orchestration || !block.text.trim()) break;
        const tasks = legacyTaskListFromText(block.text);
        if (tasks) say(taskList(tasks));
        else say("Plan:", containMarkdown(block.text));
        break;
      }
      case "image":
        if (block.image) say(`Image: ${codeSpan(label(block.image.name))}`);
        break;
      case "system": {
        // The transcript offers to sign in instead.
        const signIn =
          block.notice === "error" &&
          supportsHarnessLogin(harness) &&
          isHarnessAuthError(block.text);
        if (signIn || (!block.text.trim() && !block.interjection)) break;
        const kind = block.interjection?.customType;
        const from =
          !kind || kind === "custom"
            ? "Notice"
            : kind === "advisor"
              ? "Advisor"
              : escapeText(label(kind));
        const severity = block.interjection?.severity;
        say(quoted(`${from}${severity ? ` (${severity})` : ""}: ${escapeText(block.text.trim())}`));
        break;
      }
    }
  }
  flush();
  return out;
}

function toolSteps(
  block: Block,
  { cwd, toolOutput, details }: Context,
  step: (title: string, output?: string) => void,
): void {
  // By name only: what it would run may hold a secret, and nobody has agreed to it.
  if (needsApproval(block)) {
    step(`Waiting for approval: ${codeSpan(label(redactSecrets(approvalLabel(block))))}`);
    return;
  }
  const state = toolCallState(block);
  const outcome =
    block.approval?.decided === "deny"
      ? " (denied)"
      : state === "rejected"
        ? " (failed)"
        : state === "pending"
          ? " (not finished)"
          : "";
  const output = (own: AgentStep | Block["tool"], key: string, title: string) => {
    if (!toolOutput || !own) return undefined;
    const text = own.detail?.trim() ? own.detail : details?.get(key);
    if (text?.trim()) return text.trim() === title ? undefined : text;
    if (own.detailOmitted) return "The output could not be read.";
    return own.preview?.output;
  };
  if (!isSubagentBlock(block)) {
    const call = desktopToolCall(block);
    const title = call ? `ante-desktop app ${call.action}` : toolCallLabel(block, cwd);
    step(`${codeSpan(label(title))}${outcome}`, output(block.tool, block.id, title));
    return;
  }
  const name = subagentName(block);
  const run = block.agentRun?.steps ?? [];
  const count = run.filter((entry) => entry.kind === "tool").length;
  const steps = count ? `, ${count} ${count === 1 ? "step" : "steps"}` : "";
  step(`Subagent: ${codeSpan(label(name))}${steps}${outcome}`);
  if (!toolOutput) return;
  for (const entry of run) {
    if (entry.kind === "reasoning" || !entry.text.trim()) continue;
    if (entry.kind === "message") {
      step("Subagent said:", entry.text);
      continue;
    }
    const title = toolCallLabel(
      { id: entry.id, role: "tool", text: entry.text, tool: { kind: entry.toolKind, preview: entry.preview } },
      cwd,
    );
    step(
      `Subagent: ${codeSpan(label(title))}${isFailedStatus(entry.status) ? " (failed)" : ""}`,
      // The same key as `stepDetailKey` in `data/chatExportApi.ts`.
      output(entry, `${block.id}\0${entry.id}`, title),
    );
  }
  const report = output(block.tool, block.id, name);
  if (report?.trim()) step("Subagent report:", report);
}

function taskList(items: readonly TaskListItem[]): string {
  const rows = items.map((item) => {
    const note =
      item.status === "in_progress" ? " (in progress)" : item.status === "cancelled" ? " (cancelled)" : "";
    return `- [${item.status === "completed" ? "x" : " "}] ${escapeText(label(item.text))}${note}`;
  });
  return `Tasks:\n\n${rows.join("\n")}`;
}

/** Characters that break a line or change the order in which it reads. */
const UNSEEN = /[\p{Cc}\p{Zl}\p{Zp}\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\ufeff]+/gu;

/** One short line. */
function label(text: string): string {
  // Far more than is kept, so a title of many megabytes costs nothing.
  const line = text.slice(0, MAX_LABEL_CHARS * 8).replace(UNSEEN, " ").replace(/\s+/g, " ").trim();
  if (line.length <= MAX_LABEL_CHARS) return line;
  return `${line.slice(0, MAX_LABEL_CHARS - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;
}

function longestRun(text: string): number {
  let longest = 0;
  for (const run of text.match(/`+/g) ?? []) longest = Math.max(longest, run.length);
  return longest;
}

/** One line shown exactly as it is. */
function codeSpan(line: string): string {
  if (!line) return "(no name)";
  const ticks = "`".repeat(longestRun(line) + 1);
  const pad = line.startsWith("`") || line.endsWith("`") ? " " : "";
  return `${ticks}${pad}${line}${pad}${ticks}`;
}

const newlines = (text: string) => text.replace(/\r\n?/g, "\n");

/** Text shown exactly as it is. Its fence is longer than any inside. */
function fenced(text: string): string {
  const body = newlines(text).replace(/^\n+|\s+$/g, "");
  const fence = "`".repeat(Math.max(3, longestRun(body) + 1));
  return `${fence}text\n${body}\n${fence}`;
}

/**
 * Plain words that Markdown leaves alone. An underscore inside a word means nothing there, and
 * stays as it is: the app looks for `sk_live_…` and the like in the finished text.
 */
function escapeText(text: string): string {
  return text.replace(/[\\`*[\]<>#~|&]|(?<![A-Za-z0-9])_|_(?![A-Za-z0-9])/g, "\\$&");
}

function quoted(text: string): string {
  return newlines(text)
    .split("\n")
    .map((line) => (line.trim() ? `> ${line}` : ">"))
    .join("\n");
}

const DATA_URL = /data:[a-z]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi;
const LIST_MARKER = /^[ \t]*(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)/;
const FENCE = /^([ \t]*(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)*)(`{3,}|~{3,})(.*)$/;

function columns(text: string): number {
  let width = 0;
  for (const char of text) width += char === "\t" ? 4 - (width % 4) : 1;
  return width;
}

const indentOf = (line: string) => columns(/^[ \t]*/.exec(line)![0]);

/**
 * A message's own Markdown, kept inside the message. Its headings go below those that name the
 * speakers, a code block it leaves open is closed, and HTML is shown rather than used.
 *
 * Whether an indented fence belongs to a list depends on what came before it. Rather than decide,
 * this writes a closing fence wherever either reading could end the block, so both agree again.
 */
function containMarkdown(text: string): string {
  const out: string[] = [];
  let fence: { mark: string; size: number; indent: number } | undefined;
  let quoteFence: string | undefined;
  let sawList = false;
  let openTick = false;
  const close = () => {
    out.push(" ".repeat(fence!.indent) + fence!.mark.repeat(fence!.size));
    fence = undefined;
  };
  const source = newlines(text)
    .replace(DATA_URL, "data-left-out")
    .replace(/^(?:[ \t]*\n)+|\s+$/g, "");
  for (const line of source.split("\n")) {
    if (fence) {
      const end = /^[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(line)?.[1];
      const indent = indentOf(line);
      if (end && end[0] === fence.mark && end.length >= fence.size && indent < fence.indent + 4) {
        close();
        continue;
      }
      if (!sawList || !line.trim() || indent >= fence.indent) {
        out.push(line);
        continue;
      }
      close();
    }
    const previous = out[out.length - 1] ?? "";
    if (!line.trim()) {
      openTick = false;
      quoteFence = undefined;
      out.push("");
      continue;
    }
    if (/^[ \t]*>/.test(line)) {
      // Whatever a quote holds ends with it, so only its code has to be told apart.
      const run = /^ {0,3}> {0,4}(`{3,}|~{3,})(.*)$/.exec(line);
      const code = quoteFence;
      let mark = false;
      if (run && code) {
        if (run[1].startsWith(code) && !run[2].trim()) quoteFence = undefined;
      } else if (run && !(run[1][0] === "`" && run[2].includes("`"))) {
        quoteFence = run[1];
        mark = true;
      }
      if (code || mark) out.push(line);
      else {
        const inline = containInline(line, openTick);
        openTick = inline.openTick;
        out.push(inline.text);
      }
      continue;
    }
    quoteFence = undefined;
    const opening = FENCE.exec(line);
    if (opening && !(opening[2][0] === "`" && opening[3].includes("`"))) {
      const indent = columns(opening[1]);
      const marked = !!opening[1].trim();
      if (indent < 4 || marked || sawList) {
        // Right after a line of text, only some markers would start a list.
        if (marked && !sawList && previous.trim()) out.push("");
        sawList ||= marked;
        fence = { mark: opening[2][0], size: opening[2].length, indent };
        openTick = false;
        out.push(line);
        continue;
      }
    }
    sawList ||= LIST_MARKER.test(line);
    // A line of these under a line of text would make that text a heading.
    if (previous.trim() && /^[ \t]*=+[ \t]*$/.test(line)) {
      out.push(line.replace("=", "\\="));
      continue;
    }
    if (previous.trim() && /^[ \t]*-+[ \t]*$/.test(line)) out.push("");
    const inline = containInline(line, openTick);
    openTick = inline.openTick;
    out.push(
      inline.text.replace(
        /^([ \t]*)(#{1,6})(?=[ \t]|$)/,
        (_, space: string, marks: string) => space + "#".repeat(Math.min(6, marks.length + 2)),
      ),
    );
  }
  if (fence) close();
  return out.join("\n");
}

const LINK = /^<(?:https?:\/\/|mailto:)[^\s<>]*>/i;
/** A path with spaces as the target of a link: no tag looks like this. */
const PATH_TARGET = /^<\/[^<>/]*\/[^<>]*>\)/;

/**
 * Outside code, HTML is escaped, and an image becomes a link: the chat does not load one from the
 * web either, and opening the file should not. `openTick` says that a code span may have begun on
 * an earlier line; then nothing on this one counts as code.
 */
function containInline(line: string, openTick: boolean): { text: string; openTick: boolean } {
  if (!/[<`]|!\[/.test(line)) return { text: line, openTick };
  let out = "";
  let from = 0;
  let open = openTick;
  // The last run of each length, so one that has no partner is not looked for again and again.
  const last = new Map<number, number>();
  const runs = [...line.matchAll(/`+/g)];
  for (const run of runs) last.set(run[0].length, run.index);
  let next = 0;
  const special = /\\|`+|<|!\[/g;
  for (let match = special.exec(line); match; match = special.exec(line)) {
    const at = match.index;
    const token = match[0];
    if (token === "\\") {
      special.lastIndex = at + 2;
      continue;
    }
    if (token[0] === "`") {
      if (!openTick && (last.get(token.length) ?? -1) > at) {
        while (runs[next].index <= at || runs[next][0].length !== token.length) next++;
        special.lastIndex = runs[next].index + token.length;
      } else open = true;
      continue;
    }
    if (token === "![") {
      out += line.slice(from, at);
      from = at + 1;
      continue;
    }
    const target = line[at + 1] === "/" && line.slice(Math.max(0, at - 2), at) === "](";
    if (!/[A-Za-z/!?]/.test(line[at + 1] ?? "")) continue;
    const rest = line.slice(at, at + 2_100);
    if (LINK.test(rest) || (target && PATH_TARGET.test(rest))) continue;
    out += `${line.slice(from, at)}\\`;
    from = at;
  }
  return { text: out + line.slice(from), openTick: open };
}
