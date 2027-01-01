import { extractJsonObject, limitSection } from "../../../shared/lib/jsonText";
import { titleFromPrompt, type Session } from "./session";

const MESSAGE_LIMIT = 8_000;
const TITLE_LIMIT = 50;

const THREAD_TITLE_PROMPT = `Generate a title that will help the user recognize this coding session weeks later.
Also identify one GitHub issue or pull request only when the user explicitly refers to it by number or URL.
Return JSON with exactly two keys: title and workItem.
workItem must be null or an object with exactly two keys: kind ("issue" or "pr") and number (a positive integer copied from the user message).
Never invent a work item number. If the reference is ambiguous or has no number, return null.
Do not call tools. Reply with JSON only.

Before answering, silently reduce the request to:
- Subject: What system, feature, or problem is this really about?
- Outcome: What does the user ultimately want to understand or change?
- Incidental instructions: What only describes how the agent should do the work?

Title the subject and outcome. Discard incidental instructions.

Editorial rules:
- 3-8 words, fewer than 40 characters.
- Use a compact noun phrase or clear action phrase.
- Capture the umbrella goal when the request lists several symptoms or steps.
- Name the product change, not the mock, plan, report, branch, or PR used to produce it.
- Models, subagents, tools, and output formats do not belong in the title unless they are themselves the topic.
- Do not claim the work is complete.
- Do not copy and truncate the user's message.
- Avoid quotes, labels, filler, and trailing punctuation.`;

export type GeneratedWorkItemHint = {
  kind: "issue" | "pr";
  number: number;
};

export type GeneratedSessionTitle = {
  title: string;
  workItem: GeneratedWorkItemHint | null;
};

export function shouldGenerateSessionTitle(
  isFirstTurn: boolean,
  placeholderTitle: boolean,
  refreshTitle = false,
): boolean {
  return refreshTitle || (isFirstTurn && placeholderTitle);
}

export function buildThreadTitlePrompt(message: string): string {
  return `${THREAD_TITLE_PROMPT}\n\nUser message:\n${limitSection(message, MESSAGE_LIMIT)}`;
}

export function sanitizeThreadTitle(raw: string): string {
  const normalized = raw
    .trim()
    .split(/\r?\n/g)[0]
    ?.trim()
    .replace(/^['"`]+|['"`]+$/g, "")
    .trim()
    .replace(/\s+/g, " ");

  if (!normalized) return "";
  if (normalized.length <= TITLE_LIMIT) return normalized;
  return `${normalized.slice(0, TITLE_LIMIT - 3).trimEnd()}...`;
}

function referencedNumber(message: string, number: number): boolean {
  return new RegExp(`(^|\\D)${number}(?=\\D|$)`).test(message);
}

export function parseGeneratedSessionTitle(
  raw: string,
  message: string,
): GeneratedSessionTitle | null {
  const json = extractJsonObject(raw);
  if (json) {
    try {
      const parsed: unknown = JSON.parse(json);
      if (parsed && typeof parsed === "object" && "title" in parsed) {
        const title = sanitizeThreadTitle(
          String((parsed as { title: unknown }).title),
        );
        if (title) {
          const candidate = (parsed as { workItem?: unknown }).workItem;
          const workItem =
            candidate && typeof candidate === "object"
              ? (candidate as { kind?: unknown; number?: unknown })
              : null;
          const kind = workItem?.kind;
          const number = workItem?.number;
          const validWorkItem: GeneratedWorkItemHint | null =
            (kind === "issue" || kind === "pr") &&
            typeof number === "number" &&
            Number.isSafeInteger(number) &&
            number > 0 &&
            referencedNumber(message, number)
              ? { kind, number }
              : null;
          return { title, workItem: validWorkItem };
        }
      }
    } catch {
      // Fall through to a bare-title parse when the model skipped JSON.
    }
  }

  const fallback = sanitizeThreadTitle(raw);
  if (!fallback || /[{}]/.test(fallback)) return null;
  const words = fallback.split(" ").filter(Boolean).length;
  if (words < 2 || words > 10) return null;
  return { title: fallback, workItem: null };
}

/** Backwards-compatible title-only parser for callers that do not need metadata. */
export function parseGeneratedThreadTitle(raw: string): string | null {
  return parseGeneratedSessionTitle(raw, "")?.title ?? null;
}

/** The first prompt that was really sent, when the session has one. */
function firstSentPrompt(session: Pick<Session, "blocks">) {
  return session.blocks.find(
    (block) => block.role === "user" && !block.draft && block.text.trim(),
  );
}

/**
 * True while the title is still the one cut from the first prompt (the model had no say, or failed), so a later
 * pass may replace it. A title the user typed, or one the model wrote, never matches. A session whose first prompt
 * was filler ("hi") also matches, and then the reply is what names it.
 */
export function hasPromptTitle(
  session: Pick<Session, "blocks" | "title" | "harness">,
): boolean {
  const first = firstSentPrompt(session);
  if (!first) return false;
  return session.title === titleFromPrompt(first.text, session.harness, first.attachments);
}

/** Sessions whose first-exchange retry has been tried. In memory only: after an app restart it may run once more. */
const exchangeRetried = new Set<string>();

/**
 * The once-per-session retry: names a session whose title is still cut from its prompt by its first exchange.
 * The attempt is claimed before the model is asked, so a pass that fails or answers nothing (an expired sign-in,
 * an unparseable answer) is not repeated after every later turn. Resolves null when it did not ask or got nothing.
 */
export async function retitleFromExchange(
  session: Pick<Session, "id" | "blocks" | "title" | "harness">,
  reply: string,
  generate: (message: string) => Promise<GeneratedSessionTitle | null>,
  retried: Set<string> = exchangeRetried,
): Promise<GeneratedSessionTitle | null> {
  if (retried.has(session.id) || !hasPromptTitle(session)) return null;
  // What a phone wrote, or led the agent to say, goes to no helper.
  if (session.blocks.some((block) => block.role === "user" && block.origin === "phone")) return null;
  const message = titleExchange(session, reply);
  if (!message) return null;
  retried.add(session.id);
  return generate(message);
}

/** What the title pass reads when it names a session by its first exchange: the first prompt and the first reply. */
export function titleExchange(
  session: Pick<Session, "blocks">,
  reply: string,
): string | null {
  const first = firstSentPrompt(session);
  const answer = reply.trim();
  if (!first || !answer) return null;
  return `${first.text.trim()}\n\nWhat the agent replied:\n${limitSection(answer, 2_000)}`;
}
