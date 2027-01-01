// Putting dictated words in a composer field. Plain text only; never sends, never presses Enter.

/** Same filter as the Rust `clean_draft`: every control character and whitespace run becomes one space. */
export function cleanDictation(text: string): string {
  return text
    .split(/[\p{Cc}\s]+/u)
    .filter(Boolean)
    .join(" ");
}

const NO_SPACE_BEFORE = /^[,.;:!?)\]}%'"”’]/;
const NO_SPACE_AFTER = /[([{"“‘']$/;

/** The text to insert at [start, end) of `value`: cleaned and spaced from its neighbours. Empty if nothing was heard. */
export function dictationInsertion(value: string, start: number, end: number, text: string): string {
  const words = cleanDictation(text);
  if (!words) return "";
  const before = value.slice(0, start);
  const after = value.slice(end);
  const lead = before.length > 0 && !/\s$/.test(before) && !NO_SPACE_AFTER.test(before) && !NO_SPACE_BEFORE.test(words) ? " " : "";
  const trail = after.length > 0 && !/^\s/.test(after) && !NO_SPACE_BEFORE.test(after) ? " " : "";
  return `${lead}${words}${trail}`;
}

/**
 * Insert at the caret, or over the selection, through the browser's editing command so one undo removes it and
 * the field's own input handlers run. Falls back to setRangeText plus an input event. Returns what was inserted.
 */
export function insertDictation(field: HTMLTextAreaElement | HTMLInputElement, text: string): string {
  const start = field.selectionStart ?? field.value.length;
  const end = field.selectionEnd ?? start;
  const piece = dictationInsertion(field.value, start, end, text);
  if (!piece) return "";
  field.focus();
  field.setSelectionRange(start, end);
  let done = false;
  try {
    done = typeof document.execCommand === "function" && document.execCommand("insertText", false, piece);
  } catch {
    done = false;
  }
  if (!done || field.value === undefined) {
    field.setRangeText(piece, start, end, "end");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  }
  return piece;
}

export function formatElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}
