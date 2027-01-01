import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, linkSync, readFileSync } from "node:fs";

/**
 * As `before_replacing` in kept.rs. Call before `file` is replaced by a rename: one that cannot be used is the only
 * record of what it held, so it is kept beside it. Throws when that fails, and then it must not be replaced.
 */
export function beforeReplacing(file: string, readable: (value: unknown) => boolean): void {
  try {
    if (readable(JSON.parse(readFileSync(file, "utf8")))) return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
  }
  const name = (mark: string) => file.replace(/(\.[^./]*)?$/, (kind) => `.damaged${mark}${kind}`);
  const kept = existsSync(name("")) ? name(`-${randomUUID()}`) : name("");
  try {
    linkSync(file, kept);
  } catch {
    copyFileSync(file, kept);
  }
}
