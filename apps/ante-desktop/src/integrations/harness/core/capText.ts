/** How much of a tool's output a transcript row keeps. */
export const MAX_TOOL_DETAIL_CHARS = 8_000;

/** How much of one step a subagent's trail keeps. */
export const MAX_AGENT_STEP_CHARS = 2_000;

const MAX_HEAD_CHARS = 2_000;

/** How far a cut may move to fall between two lines. */
const LINE_REACH = 200;

/**
 * Trimmed text of at most `max` characters: a long one keeps its start and, mostly, its end,
 * where a failing command says why. Capping the result again at the same `max` changes nothing.
 * Cut the original once: a second, smaller cut would count only what the first one kept. The
 * marker is never read back, so output that happens to contain one is ordinary text.
 */
export function capMiddle(value: string, max = MAX_TOOL_DETAIL_CHARS): string {
  const text = value.trim();
  if (text.length <= max) return text;
  // Sized for the longest count there could be, so the result never exceeds `max`.
  const keep = max - marker(text.length).length;
  if (keep <= 0) return text.slice(0, wholeCharacter(text, max, -1));

  let head = Math.min(MAX_HEAD_CHARS, Math.floor(max / 4), keep);
  let tail = text.length - (keep - head);
  // The marker brings its own line breaks, so the ones at the cuts are dropped.
  const before = text.slice(Math.max(0, head - LINE_REACH), head + 1).lastIndexOf("\n");
  if (before >= 0) head = Math.max(0, head - LINE_REACH) + before;
  const after = text.slice(tail - 1, tail + LINE_REACH).indexOf("\n");
  if (after >= 0) tail += after;
  head = wholeCharacter(text, head, -1);
  tail = wholeCharacter(text, tail, 1);
  return `${text.slice(0, head)}${marker(tail - head)}${text.slice(tail)}`;
}

const marker = (count: number) => `\n… [${count.toLocaleString("en-US")} characters left out] …\n`;

/** `at`, moved one step when it would cut an emoji or similar character in half. */
function wholeCharacter(text: string, at: number, step: 1 | -1): number {
  const split = /^[\uD800-\uDBFF][\uDC00-\uDFFF]$/.test(text.slice(Math.max(0, at - 1), at + 1));
  return split ? at + step : at;
}
