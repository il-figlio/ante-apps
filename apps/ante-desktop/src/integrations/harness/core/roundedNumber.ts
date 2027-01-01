/**
 * Whether a call holds a number that may have been rounded when its message was read. JSON integers
 * past 2^53 lose their last digits in JavaScript: 9007199254740993 is shown as ...992 while the agent
 * runs the original. A decimal keeps 15 digits for certain; one shown with more may have had others.
 * A call like that is not one the owner was shown in full.
 */
export function holdsRoundedNumber(value: unknown): boolean {
  const open: unknown[] = [value];
  while (open.length) {
    const next = open.pop();
    if (typeof next === "number") {
      if (!Number.isFinite(next) || (Number.isInteger(next) ? !Number.isSafeInteger(next) : digits(next) > 15)) return true;
    } else if (next && typeof next === "object") {
      open.push(...Object.values(next));
    }
  }
  return false;
}

const digits = (value: number) => String(value).replace(/e.*/, "").replace(/[-.]/g, "").replace(/^0+/, "").length;
