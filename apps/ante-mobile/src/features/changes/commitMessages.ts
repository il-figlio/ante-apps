/** Messages not committed yet, by desktop and working copy (`scopeKey` in useProjectGit), so that one is still
 *  there when the changes are opened again, and after a disconnect. In memory only. */
const messages = new Map<string, string>();

export const commitMessage = (scope: string) => messages.get(scope) ?? "";

export function keepCommitMessage(scope: string, text: string) {
  if (text) messages.set(scope, text);
  else messages.delete(scope);
}

/** With "Forget this desktop". */
export function forgetCommitMessages(desktop: string) {
  for (const scope of [...messages.keys()]) if (scope.startsWith(`${desktop}\n`)) messages.delete(scope);
}
