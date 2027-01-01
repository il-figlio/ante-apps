/** Objects and lists that hold a number JavaScript does not print back as it came. */
const inexact = new WeakSet<object>();

/**
 * JSON.parse that remembers where a number changed on the way: 1.0000000000000001 becomes 1, and
 * -0 is printed as 0. An engine that does not hand out a number's own text leaves only the check
 * for large integers below.
 */
export function parseExact(text: string): unknown {
  return JSON.parse(text, function (this: object, _key: string, value: unknown, context?: { source?: string }) {
    if (typeof value === "number" && context?.source !== undefined && JSON.stringify(value) !== context.source)
      inexact.add(this);
    return value;
  } as (this: unknown, key: string, value: unknown) => unknown);
}

/**
 * Whether a call holds a number that may have been rounded when its message was read. JSON integers
 * past 2^53 lose their last digits in JavaScript: 9007199254740993 is shown as ...992 while the agent
 * runs the original. A call like that is not one the owner was shown in full.
 */
export function holdsRoundedNumber(value: unknown): boolean {
  const open: unknown[] = [value];
  while (open.length) {
    const next = open.pop();
    if (typeof next === "number") {
      if (!Number.isFinite(next) || (Number.isInteger(next) && !Number.isSafeInteger(next))) return true;
    } else if (next && typeof next === "object") {
      if (inexact.has(next)) return true;
      open.push(...Object.values(next));
    }
  }
  return false;
}
