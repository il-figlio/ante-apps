/**
 * Pure view-model helpers for the plugin trust prompt and the Settings card:
 * plain-language capabilities, friendly command labels, the status pill and
 * the live service dot. No React, no Tauri.
 */
import { visible } from "../../mobile/model/phoneToolApprovals";
import type {
  PluginInfo,
  PluginManifest,
  PluginServiceStatus,
} from "./plugins";

/** True when the plugin waits for the user's OK before it can run. */
export function needsTrust(plugin: PluginInfo): boolean {
  return (plugin.scope === "project" || !!plugin.bundled) && !plugin.trusted;
}

/** The plugin kinds the user can trust or revoke (not built in, not their own). */
export function canRevokeTrust(plugin: PluginInfo): boolean {
  return (
    (plugin.scope === "project" || !!plugin.bundled) &&
    !plugin.builtin &&
    !plugin.error &&
    plugin.trusted
  );
}

/**
 * The first sentence of `text`, collapsed to one line. A sentence longer than
 * `max` is cut at its first colon, semicolon or dash when that leaves a
 * readable lead, else at a word boundary with an ellipsis.
 */
export function firstSentence(text: string, max = 130): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (!flat) return "";
  const end = flat.search(/[.!?](\s|$)/);
  let sentence = end === -1 ? flat : flat.slice(0, end + 1);
  if (sentence.length <= max) return sentence;
  const lead = sentence.search(/[:;]\s|\s[—–-]\s/);
  if (lead >= 12 && lead <= max) {
    sentence = sentence.slice(0, lead).trimEnd();
    return /[.!?]$/.test(sentence) ? sentence : `${sentence}.`;
  }
  const cut = sentence.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > max / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:.]+$/, "")}…`;
}

/** The plain sentence that says what the plugin is. */
export function pluginSummary(plugin: PluginInfo): string {
  return (
    firstSentence(plugin.description) || `Adds ${plugin.name} to Ante Desktop.`
  );
}

/** `plugin.<id>.read` / `read` / `export-file` → "Read" / "Export file". */
export function friendlyCommandName(pluginId: string, name: string): string {
  const prefix = `plugin.${pluginId}.`;
  const bare = name.startsWith(prefix) ? name.slice(prefix.length) : name;
  const words = bare.replace(/[-_.]+/g, " ").trim();
  return words ? words[0].toUpperCase() + words.slice(1) : bare;
}

export type FriendlyCommand = {
  /** The command name as agents call it, without `plugin.<id>.`. */
  name: string;
  title: string;
  /** First sentence of the manifest summary. */
  description: string;
  /** Changes things (writes files, creates, exports...). */
  edits: boolean;
  destructive: boolean;
};

export function friendlyCommands(plugin: PluginInfo): FriendlyCommand[] {
  return plugin.commands.map((command) => ({
    name: command.name,
    title: friendlyCommandName(plugin.id, command.name),
    description: firstSentence(command.summary, 110),
    edits: command.mutates || command.destructive,
    destructive: command.destructive,
  }));
}

export type CapabilityIcon =
  | "programs"
  | "server"
  | "edit"
  | "delete"
  | "panel"
  | "schedule"
  | "network"
  | "tools";

export type Capability = {
  id: string;
  icon: CapabilityIcon;
  /** The plain-language line. */
  text: string;
  /** A quieter second line, when it helps. */
  detail?: string;
  /** All of it, whole and with hidden characters written out. */
  items?: CapabilityItem[];
  /** Long, and nothing that starts by itself: shown on a click. */
  folded?: boolean;
};

export type CapabilityItem = { label: string; text: string };

const json = (value: unknown) => JSON.stringify(value, null, 2) ?? "";

/** One word of a command line, quoted where a space would hide where it ends. */
const word = (value: unknown) => {
  const text = typeof value === "string" ? value : json(value);
  return /^[\w@%+=:,./-]+$/.test(text)
    ? text
    : `'${text.replace(/'/g, "'\\''")}'`;
};

const item = (label: string, lines: (string | null | undefined | false)[]) => ({
  label: visible(label),
  text: visible(lines.filter(Boolean).join("\n")),
});

function serverItem(name: string, config: unknown): CapabilityItem {
  if (!config || typeof config !== "object" || Array.isArray(config))
    return item(name, [json(config)]);
  const { command, args, env, url, headers, ...rest } = config as Record<
    string,
    unknown
  >;
  const named = (title: string, values: unknown) =>
    values === undefined
      ? null
      : `${title}: ${json(values)}`;
  return item(name, [
    command !== undefined &&
      `Runs ${[command, ...(Array.isArray(args) ? args : [])].map(word).join(" ")}`,
    args !== undefined &&
      !(Array.isArray(args) && command !== undefined) &&
      named("Arguments", args),
    url !== undefined && `Connects to ${typeof url === "string" ? url : json(url)}`,
    named("Environment", env),
    named("Headers", headers),
    Object.keys(rest).length > 0 && named("Also set", rest),
  ]);
}

/** Every part of a manifest that starts, contacts or tells something, by the row it belongs to. */
function capabilityItems(plugin: PluginInfo): Record<string, CapabilityItem[]> {
  const review = plugin.review;
  if (!review) return {};
  const m: PluginManifest = review.manifest;
  const project = plugin.scope === "project";
  const permissions = m.extension?.permissions as
    | { filesystem?: string; network?: string[] }
    | undefined;
  const place =
    permissions?.filesystem === "none"
      ? "in the plugin's own folder"
      : project
        ? "in this project's folder"
        : "in your home folder";
  return {
    programs: m.commands.map((c) =>
      item(c.name, [
        `Runs ${word(c.run)} from the plugin's folder`,
        c.destructive
          ? "Can delete or overwrite"
          : c.mutates && "Can make changes",
        `Agents are told: ${c.summary}`,
        json(c.inputSchema) !== json({ type: "object" }) &&
          `Input: ${json(c.inputSchema)}`,
      ]),
    ),
    server: m.services.map((s) =>
      item(s.id, [
        `Runs ${word(s.run)} from the plugin's folder`,
        s.readyPath && `Checks ${s.readyPath} to see that it is ready`,
      ]),
    ),
    panel: m.panels.map((p) =>
      item(p.title, [
        p.entry && `Shows ${p.entry} from the plugin's folder`,
        p.service && `Shows the server ${p.service} at ${p.path ?? "/"}`,
      ]),
    ),
    schedule: m.schedules.map((s) =>
      item(s.cron, [
        s.command && `Runs the command ${s.command} ${place}`,
        s.input != null && `Input: ${json(s.input)}`,
        s.prompt &&
          `Sends this to an agent ${project ? "in this project" : "in the project you have open"}:\n${s.prompt}`,
      ]),
    ),
    menu: m.menuBar.map((entry) =>
      item(entry.title, [
        entry.action.command &&
          `When you click it: runs the command ${entry.action.command}`,
        entry.action.panel &&
          `When you click it: opens the panel ${entry.action.panel}`,
        entry.action.prompt &&
          `When you click it: sends this to an agent:\n${entry.action.prompt}`,
        entry.value &&
          `By itself, every ${entry.value.intervalSec} seconds: runs the command ${entry.value.command}`,
      ]),
    ),
    tools: Object.entries(m.mcpServers ?? {}).map(([name, config]) =>
      serverItem(name, config),
    ),
    instructions:
      review.instructions === null
        ? []
        : [item("instructions.md", [review.instructions])],
    skills: review.skills.map((s) =>
      item(s.name, [
        s.text || "Its text could not be read here. Look at it in the folder. If it is a link out of the plugin, agents are not offered it.",
        s.cut && "This is not all of it. Read the rest in the folder.",
        s.more > 0 &&
          `${plural(s.more, "more file")} in its folder, which an agent can read, too.`,
      ]),
    ),
    package: m.extension ? [item("extension", [json(m.extension)])] : [],
  };
}

/** What runs or is sent without a click comes first, the rest below it. */
const ORDER = ["programs", "tools", "schedule", "menu"];
const place = (id: string) => {
  const at = ORDER.indexOf(id);
  return at < 0 ? ORDER.length : at;
};

/** Whether an MCP server is a program here. Without the manifest it is taken for one. */
const startsServer = (plugin: PluginInfo) =>
  plugin.hasMcpServers &&
  (!plugin.review ||
    Object.values(plugin.review.manifest.mcpServers ?? {}).some(
      (config) =>
        !config ||
        typeof config !== "object" ||
        "command" in config ||
        !("url" in config),
    ));

const FOLDED = new Set(["programs", "panel", "instructions", "skills", "package"]);

const plural = (n: number, one: string, many = `${one}s`) =>
  `${n} ${n === 1 ? one : many}`;

const list = (items: string[]) =>
  items.length <= 2
    ? items.join(" and ")
    : `${items.slice(0, -1).join(", ")}, and ${items[items.length - 1]}`;

/**
 * What trusting the plugin lets it do, in a few plain rows derived from its
 * manifest. Nothing the manifest declares is hidden: programs, a local server,
 * changes, panels, schedules, outside network access and MCP tools each get a
 * row when present.
 */
export function capabilityRows(plugin: PluginInfo): Capability[] {
  const items = capabilityItems(plugin);
  const has = (id: string) => !!items[id]?.length;
  const rows: Capability[] = [];
  const commands = plugin.commands;
  const services = plugin.services ?? [];
  if (commands.length || services.length || startsServer(plugin)) {
    rows.push({
      id: "programs",
      icon: "programs",
      text: "Runs programs on this Mac",
      detail: commands.length
        ? `${plural(commands.length, "command")} agents can call`
        : undefined,
    });
  }
  if (services.length) {
    rows.push({
      id: "server",
      icon: "server",
      text: "Starts a local server when you open it",
      detail: "Only reachable from this Mac; stops when the app quits",
    });
  }
  const destructive = commands.filter((c) => c.destructive).length;
  const edits = commands.filter((c) => c.mutates || c.destructive).length;
  if (destructive) {
    rows.push({
      id: "delete",
      icon: "delete",
      text: "Can delete or overwrite files",
      detail: `${destructive} of ${plural(commands.length, "command")} can't be undone`,
    });
  } else if (edits) {
    rows.push({
      id: "edit",
      icon: "edit",
      text:
        plugin.scope === "project"
          ? "Can change files in this project"
          : "Can change files in your projects",
      detail: `${edits} of ${plural(commands.length, "command")} can make changes`,
    });
  }
  if (plugin.panels.length) {
    rows.push({
      id: "panel",
      icon: "panel",
      text: `${plugin.panels.length === 1 ? "Adds a panel" : "Adds panels"}: ${list(
        plugin.panels.map((p) => visible(p.title)),
      )}`,
    });
  }
  if (plugin.schedules.length) {
    rows.push({
      id: "schedule",
      icon: "schedule",
      text: "Runs on a schedule",
      detail: has("schedule")
        ? "By itself, without asking you each time"
        : plugin.schedules
            .map((s) => `${s.cron} → ${s.command ?? "agent prompt"}`)
            .join(" · "),
    });
  }
  if (has("menu")) {
    rows.push({ id: "menu", icon: "panel", text: "Adds to the menu bar" });
  }
  const origins = [...new Set(plugin.panels.flatMap((p) => p.connect))];
  if (origins.length) {
    rows.push({
      id: "network",
      icon: "network",
      text: "Can talk to outside websites",
      detail: visible(origins.join(", ")),
    });
  }
  if (plugin.hasMcpServers) {
    rows.push({
      id: "tools",
      icon: "tools",
      text: "Adds tools for agents (MCP)",
      detail:
        plugin.scope === "project"
          ? "Agents can use these in all your projects, not only this one."
          : "Agents can use these in all your projects.",
    });
  }
  if (plugin.hasInstructions) {
    rows.push({
      id: "instructions",
      icon: "tools",
      text: "Gives agents standing instructions",
    });
  }
  if (plugin.hasSkills) {
    rows.push({ id: "skills", icon: "tools", text: "Adds skills for agents" });
  }
  if (has("package")) {
    rows.push({
      id: "package",
      icon: "programs",
      text: "Comes as an extension package",
    });
  }
  rows.sort((a, b) => place(a.id) - place(b.id));
  return rows.map((row) =>
    has(row.id)
      ? { ...row, items: items[row.id], folded: FOLDED.has(row.id) }
      : row,
  );
}

export function sourceLabel(plugin: PluginInfo): string {
  if (plugin.builtin) return "Built in to Ante Desktop";
  if (plugin.bundled) return "Bundled with Ante Desktop, edited since";
  return plugin.scope === "project"
    ? "From this project"
    : "From your plugins folder";
}

/** Short form of a trust hash, for display and a copy button. */
export function shortHash(hash: string | null): string {
  return hash ? hash.slice(0, 12) : "invalid";
}

export type PillTone = "good" | "info" | "warn" | "bad" | "muted";
export type StatusPill = { label: string; tone: PillTone };

export function statusPill(plugin: PluginInfo): StatusPill {
  if (plugin.error) return { label: "Error", tone: "bad" };
  if (plugin.staleError) return { label: "Last good version", tone: "warn" };
  // Another copy of the same id wins. Not the sidebar link being hidden (see navPrefs).
  if (plugin.shadowed) return { label: "Replaced by another copy", tone: "muted" };
  if (needsTrust(plugin))
    return {
      label: plugin.trustChanged ? "Changed, needs trust" : "Needs trust",
      tone: "warn",
    };
  if (!plugin.enabled) return { label: "Disabled", tone: "muted" };
  if (plugin.builtin) return { label: "Built in", tone: "info" };
  return { label: "Trusted", tone: "good" };
}

export type ServiceDot = {
  state: "running" | "starting" | "stopped" | "error";
  label: string;
};

/** The live state of the plugin's local server; null when it has none. */
export function serviceDot(
  plugin: PluginInfo,
  live: PluginServiceStatus[],
): ServiceDot | null {
  if (!plugin.services?.length) return null;
  // A disabled, untrusted or replaced plugin runs no server: "Disabled" says
  // so on the card, and a "Stopped" dot beside it would read as a fault.
  if (!plugin.active) return null;
  const mine = live.filter((s) => s.pluginId === plugin.id);
  const running = mine.find((s) => s.state === "running");
  if (running)
    return { state: "running", label: `Server running on :${running.port}` };
  if (mine.some((s) => s.state === "starting"))
    return { state: "starting", label: "Server starting" };
  if (mine.some((s) => s.state === "exited" && s.error))
    return { state: "error", label: "Server stopped with an error" };
  return { state: "stopped", label: "Server stopped" };
}

export type PrimaryAction =
  | { kind: "trust"; label: string }
  | { kind: "enable"; label: string }
  | { kind: "open"; label: string; panelId: string };

/** The one button on the card. */
export function primaryAction(plugin: PluginInfo): PrimaryAction | null {
  if (plugin.error || plugin.shadowed) return null;
  if (needsTrust(plugin))
    return {
      kind: "trust",
      label: plugin.trustChanged
        ? "Review changes"
        : plugin.reviewAgain
          ? "Review once more"
          : "Review & trust",
    };
  if (!plugin.enabled) return { kind: "enable", label: "Enable" };
  const panel = plugin.active ? plugin.panels[0] : undefined;
  return panel
    ? { kind: "open", label: `Open ${panel.title}`, panelId: panel.id }
    : null;
}

export type OverflowItem = {
  id: "folder" | "logs" | "stop" | "disable" | "revoke";
  label: string;
  danger?: boolean;
};

/** The "…" menu: everything that is not the primary action. */
export function overflowItems(
  plugin: PluginInfo,
  opts: { serviceRunning?: boolean } = {},
): OverflowItem[] {
  const items: OverflowItem[] = [
    { id: "folder", label: "Open folder" },
    { id: "logs", label: "Logs" },
  ];
  if (opts.serviceRunning) items.push({ id: "stop", label: "Stop server" });
  // A disabled plugin's "Enable" is the card's primary action instead.
  if (
    plugin.enabled &&
    !plugin.shadowed &&
    !plugin.error &&
    !needsTrust(plugin)
  )
    items.push({ id: "disable", label: "Disable" });
  if (canRevokeTrust(plugin))
    items.push({ id: "revoke", label: "Revoke trust", danger: true });
  return items;
}
