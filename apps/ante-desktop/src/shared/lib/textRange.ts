export type TextRange = { start: number; end: number };

/**
 * Where a piece of the text is after a change. A piece that was changed itself is no longer what was meant, so only the
 * place behind it is left: nothing is replaced there.
 */
export function followRange({ start, end }: TextRange, before: string, after: string): TextRange {
  const most = Math.min(before.length, after.length);
  let head = 0;
  while (head < most && before[head] === after[head]) head += 1;
  let tail = 0;
  while (tail < most - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail += 1;
  const changedTo = before.length - tail;
  const moved = after.length - before.length;
  if (end <= head) return { start, end };
  if (start >= changedTo) return { start: start + moved, end: end + moved };
  const at = end >= changedTo ? end + moved : after.length - tail;
  return { start: at, end: at };
}
