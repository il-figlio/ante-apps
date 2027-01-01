/** Internal preview only. Existing runs keep their history and controls. */
export const groupRunsEnabled = () =>
  import.meta.env?.VITE_EXPERIMENTAL_GROUP_RUNS === "1";

/** Ante stdio has been exercised with an acknowledged Steer. Other routes queue. */
export const previewSteering = (harness: string) =>
  groupRunsEnabled() && harness === "ante";

export const groupRunsUnavailable =
  "Group runs are unavailable in this build. Your draft is still here.";

/** A restored or edited queue row may still contain the raw composer command. */
export function unavailableGroupDraft(message: {
  intent?: string;
  text: string;
  verbatim?: boolean;
}): boolean {
  if (message.intent === "orchestrate") return !groupRunsEnabled();
  // Agent-authored reports are literal text, never composer commands.
  return !message.verbatim && blockedGroupCommand(message.text);
}

/** Hidden commands must never pass through to a normal chat as ordinary text. */
export function blockedGroupCommand(text: string): boolean {
  return !groupRunsEnabled() &&
    /^\s*\/(?:draft\s+\/)?(?:orchestrator|delegate|parallel|council|swarm)(?=\s|$)/i.test(text);
}
