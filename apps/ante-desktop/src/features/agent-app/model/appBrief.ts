/**
 * The few lines that tell an agent Ante Desktop can be operated. The detail
 * lives in the `ante_desktop__*` tool descriptions, `ante-desktop app guide`
 * and the bundled `ante-desktop` skill, so this stays short and rarely stale.
 * `cli` is the quoted app executable followed by `app`.
 */
export function appBrief(always: boolean, cli: string): string {
  return [
    "<ante_desktop>",
    `${always ? "App access is enabled in this thread." : "The user's /operator command enables app access in this thread, including later turns."} You can operate Ante Desktop: sessions, worktrees, notes and items, the preview pane and plugin commands.`,
    `Use Ante’s built-in tools for project files, commands and research. Reserve ante_desktop__* for Desktop actions. For the Desktop CLI, see \`${cli} --help\` and \`${cli} guide\`. The session credential is already in your environment; never print it. Read before you write, and stop, archive or delete only when the user asked.`,
    "</ante_desktop>",
  ].join("\n");
}
