/**
 * Council (Milestone G, G-11). Pure helpers: the member and synthesis prompts
 * and the Markdown note saved under `.ante/notes/council/`. The run itself is
 * a Parallel group (`kind: "council"`) driven by the Parallel controller.
 */
import {
  firstLine,
  memberStateLabel,
  memberTarget,
  type ParallelGroup,
  type ParallelMember,
  type ParallelTarget,
} from "./parallelGroup";
import { rosterMemberLabel } from "./roster";
import { parseSessionLink } from "../../preview/model/openLink";

export const COUNCIL_FOLDER = "council";
export const COUNCIL_TAG = "council";

/**
 * In-app link to a session transcript, used in council notes (I-1e). No
 * session link form existed in the renderers; this one is parsed by
 * `parseCouncilSessionLink`, which a Markdown link handler calls to open the
 * session instead of the default browser.
 */
export const COUNCIL_SESSION_LINK_PREFIX = "ante://session/";

export function councilSessionLink(sessionId: string): string {
  return `${COUNCIL_SESSION_LINK_PREFIX}${encodeURIComponent(sessionId)}`;
}

/**
 * The session id of a council transcript link, or null for any other URL.
 * The renderers' click handler (`openLink`) uses the same parser.
 */
export function parseCouncilSessionLink(href: string | undefined | null): string | null {
  return href ? parseSessionLink(href) : null;
}

export type TargetLabel = (target: ParallelTarget) => string;

const defaultLabel: TargetLabel = (target) => rosterMemberLabel(target);

export function councilMemberLabel(
  group: ParallelGroup,
  member: ParallelMember,
  label: TargetLabel = defaultLabel,
): string {
  return `Member ${member.n} (${label(memberTarget(group, member))})`;
}

/** What each member receives: the user's request plus the council framing. */
export function councilMemberPrompt(prompt: string, readOnly: boolean): string {
  return [
    "You are one member of a council: several models answer this request independently, then a synthesizer compares the answers. Answer fully on your own; do not mention the council.",
    readOnly
      ? "This run is read-only. You may read files and run read-only commands, but do not create, edit or delete files, and do not commit."
      : "You are working in your own worktree; changes there do not affect the other members.",
    `<request>\n${prompt}\n</request>`,
  ].join("\n\n");
}

/**
 * Deterministic session titles. Set once when the session is created and never
 * rewritten by the app, so a user rename always wins. A blank prompt falls
 * back to "Council". Members carry their number and model so the nested
 * threads are distinguishable without opening them.
 */
export function councilTopic(prompt: string): string {
  return firstLine(prompt, 40) || "Council";
}

export function councilMemberTitle(
  prompt: string,
  n: number,
  modelLabel?: string,
): string {
  return `Council · ${councilTopic(prompt)} · Member ${n}${modelLabel ? ` (${modelLabel})` : ""}`;
}

export function councilSynthesisTitle(prompt: string): string {
  return `Council · ${councilTopic(prompt)} · Synthesis`;
}

/**
 * One line per member that has no answer, with its final state and reason.
 * Empty when every member answered. Shown beside the synthesis so a partial
 * result is never presented as complete, whatever the synthesizer wrote.
 */
export function councilMissingDisclosure(
  group: ParallelGroup,
  label: TargetLabel = defaultLabel,
): string[] {
  return group.members
    .filter((member) => !member.answer?.trim())
    .map(
      (member) =>
        `${councilMemberLabel(group, member, label)}: ${memberStateLabel(member)}${member.error ? ` - ${member.error}` : ""}`,
    );
}

/** Members that produced an answer. Synthesis needs at least one. */
export function answeredMembers(group: ParallelGroup): ParallelMember[] {
  return group.members.filter((member) => !!member.answer?.trim());
}

/** The synthesizer's input: request, every answer, and every failure. */
export function councilSynthesisPrompt(
  group: ParallelGroup,
  label: TargetLabel = defaultLabel,
): string {
  const answered = answeredMembers(group);
  const missing = group.members.filter((member) => !member.answer?.trim());
  const blocks = group.members.map((member) => {
    const name = councilMemberLabel(group, member, label);
    if (member.answer?.trim())
      return `<member n="${member.n}" label="${name}">\n${member.answer.trim()}\n</member>`;
    const why = member.error ?? memberStateLabel(member);
    return `<member n="${member.n}" label="${name}" status="${member.state}">\nNo answer: ${why}\n</member>`;
  });
  return [
    `You are the synthesizer of an Ante Desktop council. ${group.members.length} members answered the same request independently; ${answered.length} answered${missing.length ? ` and ${missing.length} did not` : ""}. Their answers are below.`,
    "Write one answer for the user. Work only from the answers: do not run tools or edit files. Refer to members by their label, for example \"Member 2 (Codex · GPT-5)\".",
    "Use these sections:\n## Answer\nThe combined answer, as the user should act on it.\n## Agreement\nWhat the members agree on.\n## Disagreement\nWhere they differ, and which position is better supported and why.\n## Unique points\nPoints only one member raised, attributed to that member.\n## Missing members\nOnly if a member did not answer: name it and its error. Do not guess what it would have said.",
    `<user_request>\n${group.prompt}\n</user_request>`,
    blocks.join("\n\n"),
  ].join("\n\n");
}

/** `YYYY-MM-DD` in local time. */
export function councilDate(ms: number): string {
  const date = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * Note title. The notes-as-files writer slugs titles, so this lands at
 * `.ante/notes/council/<date>-<slug>.md`.
 */
export function councilNoteTitle(group: ParallelGroup): string {
  const topic = firstLine(group.prompt, 60) || "Council";
  return `${councilDate(group.createdAt)} ${topic}`;
}

/** The note body: synthesis first, then every member's answer or failure. */
export function councilNoteMarkdown(
  group: ParallelGroup,
  label: TargetLabel = defaultLabel,
): string {
  const council = group.council;
  const answered = answeredMembers(group).length;
  const failed = group.members.length - answered;
  const synthesis = council?.synthesis;
  const cancelled = group.status === "cancelled";
  const synthesisText = synthesis?.answer?.trim()
    ? synthesis.answer.trim()
    : council?.skipped
      ? `_Synthesis skipped: ${council.skipped}_`
      : synthesis
        ? `_Synthesis ${synthesis.state === "stopped" ? "stopped" : "failed"}: ${synthesis.error ?? synthesis.state}_`
        : "_Synthesis did not run._";
  const lines = [
    `# Council: ${firstLine(group.prompt, 80) || "Council"}`,
    "",
    ...(cancelled ? ["> **Cancelled — partial.** The council was stopped before it finished.", ""] : []),
    `- Date: ${new Date(group.createdAt).toISOString()}`,
    `- Project: ${group.projectCwd}`,
    `- Members: ${group.members.length} (${answered} answered${failed ? `, ${failed} without an answer` : ""})`,
    ...(council
      ? [
          `- Synthesizer: ${label(council.synthesizer)}${synthesis ? ` ([synthesis transcript](${councilSessionLink(synthesis.sessionId)}))` : ""}`,
          `- Mode: ${council.worktrees ? "worktrees" : "read-only"}`,
        ]
      : []),
    "",
    "## Request",
    "",
    group.prompt.trim(),
    "",
    ...(cancelled && !synthesis?.answer?.trim()
      ? []
      : ["## Synthesis", "", cancelled ? `_Partial synthesis (cancelled)._\n\n${synthesisText}` : synthesisText, ""]),
    "## Member answers",
  ];
  for (const member of group.members) {
    lines.push(
      "",
      `### ${councilMemberLabel(group, member, label)}`,
      "",
      `_[Transcript](${councilSessionLink(member.sessionId)})${member.branch ? ` · branch ${member.branch}` : ""} · ${memberStateLabel(member)}_`,
      "",
      member.answer?.trim() ||
        `_No answer: ${member.error ?? memberStateLabel(member)}_`,
    );
  }
  return `${lines.join("\n")}\n`;
}
