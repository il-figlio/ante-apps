import { invoke } from "@tauri-apps/api/core";

export type McpServer = { name: string; status: string };

export type McpConnection = {
  provider: "ante" | "claude" | "claude_desktop" | "codex" | "cursor" | "opencode";
  name: string;
  scope: "local" | "project" | "user";
  configPath: string;
  transport: string;
  enabled?: boolean;
};

export const MCP_PROVIDER_LABELS: Record<McpConnection["provider"], string> = {
  ante: "Ante",
  claude: "Claude Code",
  claude_desktop: "Claude Desktop",
  codex: "Codex",
  cursor: "Cursor",
  opencode: "OpenCode",
};

/** Claude's list output is for humans; keep only names and health text. */
export function parseClaudeMcpList(output: string): McpServer[] {
  return output.split(/\r?\n/).flatMap((line) => {
    const match = line.match(/^([A-Za-z0-9_-]+):\s+(.+)$/);
    if (!match) return [];
    const detail = match[2];
    const parts = detail.split(/ - | — /);
    const status = parts[parts.length - 1];
    return [{ name: match[1], status }];
  });
}

/** Removes one Ante server entry from the given scope's settings.json. */
export function removeAnteMcpServer(
  cwd: string,
  scope: McpConnection["scope"],
  name: string,
): Promise<void> {
  return invoke("mcp_remove", { cwd, provider: "ante", scope, name });
}
