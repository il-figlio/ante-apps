/**
 * The ids of a permission request's options, without those the agent itself declares to be a standing
 * allow (`allow_always`), whatever the id says. One Allow never leaves a rule behind, so such an option
 * is never ours to pick.
 */
export function oneTimeOptionIds(options: unknown): string[] {
  if (!Array.isArray(options)) return [];
  return options.flatMap((item: unknown) => {
    if (!item || typeof item !== "object") return [];
    const { optionId, option_id, kind } = item as Record<string, unknown>;
    const id = optionId ?? option_id;
    const standing = typeof kind === "string" && kind.toLowerCase().replace(/-/g, "_") === "allow_always";
    return typeof id === "string" && !standing ? [id] : [];
  });
}
