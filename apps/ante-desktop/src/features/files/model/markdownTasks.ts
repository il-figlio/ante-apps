import { splitMarkdownFrontmatter } from "../../../shared/lib/markdownFrontmatter";

// A GFM task item: optional blockquote markers and indent, a list marker, then
// `[ ]` or `[x]` followed by whitespace.
const TASK_LINE =
  /^((?:[ \t]*>)*[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+\[)([ xX])(\](?:[ \t]|$))/;
// Blockquote markers at the start of a line.
const QUOTE_PREFIX = /^(?:[ \t]{0,3}>[ \t]?)+/;
const LIST_MARKER = /^[ \t]*(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/;
// A fence may sit inside a list item (any indent, optional marker) or after
// `>` markers (stripped before matching).
const FENCE = /^[ \t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)?(`{3,}|~{3,})/;

function indentWidth(line: string): number {
  let width = 0;
  for (const ch of line) {
    if (ch === " ") width += 1;
    else if (ch === "\t") width += 4 - (width % 4);
    else break;
  }
  return width;
}

/**
 * Line indexes, within `body`, of every task-list item outside fenced and
 * indented code, in document order. The Nth entry is the Nth rendered
 * checkbox. Deliberately conservative (CommonMark-ish): fences may live in
 * list items or blockquotes; indented code needs a blank line before it and
 * no enclosing list.
 */
export function taskLineIndexes(body: string): number[] {
  const lines = body.split("\n");
  const found: number[] = [];
  let fence: { char: string; length: number } | null = null;
  let inList = false;
  let prevBlankOrCode = true;
  lines.forEach((raw, index) => {
    const line = raw.replace(/\r$/, "");
    const inner = line.replace(QUOTE_PREFIX, "");
    const open = FENCE.exec(inner);
    if (fence) {
      if (
        open &&
        open[1][0] === fence.char &&
        open[1].length >= fence.length &&
        new RegExp(`^[ \\t]*\\${fence.char}{${fence.length},}[ \\t]*$`).test(
          inner,
        )
      )
        fence = null;
      return;
    }
    const blank = inner.trim() === "";
    if (blank) {
      prevBlankOrCode = true;
      return;
    }
    if (open) {
      fence = { char: open[1][0], length: open[1].length };
      prevBlankOrCode = false;
      return;
    }
    const width = indentWidth(inner);
    if (width >= 4 && prevBlankOrCode && !inList) {
      prevBlankOrCode = true; // consecutive code lines stay code
      return;
    }
    if (LIST_MARKER.test(inner) && width < 4) inList = true;
    else if (width === 0) inList = false;
    prevBlankOrCode = false;
    if (TASK_LINE.test(line)) found.push(index);
  });
  return found;
}

/** The source text of the `index`th task item (for freshness checks). */
export function taskLineText(text: string, index: number): string | null {
  const { body } = splitMarkdownFrontmatter(text);
  const lineIndex = taskLineIndexes(body)[index];
  return lineIndex === undefined ? null : body.split("\n")[lineIndex];
}

/** How many task checkboxes `text` renders, ignoring its frontmatter. */
export function countTasks(text: string): number {
  return taskLineIndexes(splitMarkdownFrontmatter(text).body).length;
}

/**
 * `text` with the `index`th task item flipped, or null when there is no such
 * item. Frontmatter is skipped: indexes count rendered checkboxes, which only
 * come from the body.
 */
export function toggleTaskInMarkdown(
  text: string,
  index: number,
): string | null {
  const { body } = splitMarkdownFrontmatter(text);
  const lineIndex = taskLineIndexes(body)[index];
  if (lineIndex === undefined) return null;
  const prefix = text.slice(0, text.length - body.length);
  const lines = body.split("\n");
  lines[lineIndex] = lines[lineIndex].replace(
    TASK_LINE,
    (_all, before: string, mark: string, after: string) =>
      `${before}${mark === " " ? "x" : " "}${after}`,
  );
  return prefix + lines.join("\n");
}
