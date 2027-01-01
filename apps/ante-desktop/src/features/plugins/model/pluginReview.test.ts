import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { PluginInfo, PluginManifest } from "./plugins";
import { capabilityRows, primaryAction } from "./pluginView";

const rust = readFileSync(new URL("../../../../src-tauri/src/plugins.rs", import.meta.url), "utf8");
const fields = (struct: string) => {
  const body = rust.match(new RegExp(`pub struct ${struct} \\{\\n([\\s\\S]*?)\\n\\}`))?.[1];
  if (!body) throw new Error(`no struct ${struct}`);
  return [...body.matchAll(/^ {4}pub (\w+):/gm)].map(([, name]) => name.replace(/_(\w)/g, (_, c: string) => c.toUpperCase()));
};

const manifest: PluginManifest = {
  schemaVersion: 1,
  id: "hello",
  name: "Hello",
  description: "Says hello.",
  commands: [{ name: "greet", summary: `Greets. ${"More words. ".repeat(40)}SUMMARY-END`, inputSchema: { type: "object", description: "SCHEMA" }, run: "bin/greet", mutates: true, destructive: false, timeoutSec: 77 }],
  schedules: [
    { cron: "1 2 * * *", command: "scheduled-command", input: { to: "SCHEDULE-INPUT" } },
    { cron: "3 4 * * *", prompt: `First line\n${"x".repeat(3000)}PROMPT-END` },
  ],
  panels: [
    { id: "board", title: "PANEL-TITLE", entry: "panel/index.html", nav: true, icon: "chart", connect: ["https://connect.test"] },
    { id: "live", title: "Live", service: "PANEL-SERVICE", path: "/PANEL-PATH", nav: false, connect: [] },
  ],
  mcpServers: {
    db: { command: "npx", args: ["-y", "some-package", "two words"], env: { TOKEN_NAME: "ENV-VALUE" }, cwd: "OTHER-KEY" },
    far: { url: "https://far.test/mcp", headers: { "X-Key": "HEADER-VALUE" } },
  },
  menuBar: [
    { id: "a", title: "MENU-TITLE", action: { command: "MENU-COMMAND" }, value: { command: "POLLED-COMMAND", intervalSec: 33 } },
    { id: "b", title: "B", action: { panel: "MENU-PANEL" } },
    { id: "c", title: "C", action: { prompt: "MENU-PROMPT" } },
  ],
  services: [{ id: "SERVICE-ID", run: "bin/serve", readyPath: "/READY", startTimeoutSec: 88 }],
  extension: { permissions: { network: ["https://extension.test"] } },
};

const plugin = (over: Partial<PluginManifest> = {}, info: Partial<PluginInfo> = {}): PluginInfo => {
  const m = { ...manifest, ...over };
  return {
    id: m.id, scope: "project", dir: "/work/.ante/plugins/hello", projectRoot: "/work", hash: "0123456789abcdef", name: m.name, description: m.description,
    error: null, staleError: null, trusted: false, trustChanged: false, enabled: true, shadowed: false, active: false,
    commands: m.commands as PluginInfo["commands"],
    schedules: m.schedules.map((s) => ({ cron: s.cron, command: s.command ?? null, prompt: s.prompt ?? null })),
    panels: m.panels as PluginInfo["panels"],
    services: m.services as PluginInfo["services"],
    hasSkills: true, hasInstructions: true, hasMcpServers: !!m.mcpServers,
    review: { manifest: m, instructions: "INSTRUCTIONS-TEXT", skills: [{ name: "SKILL-NAME", text: "SKILL-TEXT", cut: false, more: 0 }] },
    ...info,
  };
};

/** What the prompt shows of each field, or in brackets why it does not. A new field fails here until it is one of the two. */
const SHOWN: Record<string, Record<string, string>> = {
  Manifest: {
    schemaVersion: "(a number for the reader of the file)", id: "(names the folder, which is shown)", name: "(the title of the prompt)", description: "(under the title, whole in the technical details)",
    commands: "greet", schedules: "1 2 * * *", panels: "PANEL-TITLE", mcpServers: "far.test", menuBar: "MENU-TITLE", services: "SERVICE-ID", extension: "https://extension.test",
  },
  CommandSpec: { name: "greet", summary: "SUMMARY-END", inputSchema: "SCHEMA", run: "bin/greet", mutates: "Can make changes", destructive: "(tested below)", timeoutSec: "(only ends it sooner)" },
  ScheduleSpec: { cron: "3 4 * * *", command: "scheduled-command", input: "SCHEDULE-INPUT", prompt: "PROMPT-END" },
  PanelSpec: {
    id: "(a name for the app)", title: "PANEL-TITLE", entry: "panel/index.html", service: "PANEL-SERVICE", path: "/PANEL-PATH", nav: "(where its button is)", icon: "(its picture)", connect: "https://connect.test",
  },
  MenuBarSpec: { id: "(a name for the app)", title: "MENU-TITLE", action: "MENU-COMMAND", value: "POLLED-COMMAND" },
  MenuBarAction: { command: "MENU-COMMAND", panel: "MENU-PANEL", prompt: "MENU-PROMPT" },
  MenuBarValue: { command: "POLLED-COMMAND", intervalSec: "33 seconds" },
  ServiceSpec: { id: "SERVICE-ID", run: "bin/serve", readyPath: "/READY", startTimeoutSec: "(only how long it is waited for)" },
};

const all = (p: PluginInfo) => JSON.stringify(capabilityRows(p));
const row = (p: PluginInfo, id: string) => capabilityRows(p).find((one) => one.id === id);

describe("what the trust prompt shows of a manifest", () => {
  it.each(Object.keys(SHOWN))("shows every field of %s, or says why not", (struct) => {
    expect(fields(struct).sort()).toEqual(Object.keys(SHOWN[struct]).sort());
    const text = all(plugin());
    for (const [field, shown] of Object.entries(SHOWN[struct]))
      if (!shown.startsWith("(")) expect(text, `${struct}.${field}`).toContain(shown);
  });

  it("knows every type that a manifest is made of", () => {
    const used = new Set<string>();
    const walk = (struct: string) => {
      if (used.has(struct)) return;
      used.add(struct);
      const body = rust.match(new RegExp(`pub struct ${struct} \\{\\n([\\s\\S]*?)\\n\\}`))![1];
      for (const [, name] of body.matchAll(/\b((?:\w+Spec)|MenuBar\w+)\b/g)) if (name !== "ExtensionSpec") walk(name);
    };
    walk("Manifest");
    expect([...used].sort()).toEqual(Object.keys(SHOWN).sort());
  });

  it("shows each MCP server with its whole command line, environment or address", () => {
    const tools = row(plugin(), "tools")!;
    expect(tools.detail).toBe("Agents can use these in all your projects, not only this one.");
    expect(tools.folded).toBe(false);
    const [db, far] = tools.items!;
    expect(db.text).toContain("Runs npx -y some-package 'two words'");
    expect(db.text).toContain('"TOKEN_NAME": "ENV-VALUE"');
    expect(db.text).toContain("OTHER-KEY");
    expect(far.text).toContain("Connects to https://far.test/mcp");
    expect(far.text).toContain("HEADER-VALUE");
  });

  it("says that a plugin with only an MCP server runs programs", () => {
    const rows = capabilityRows(plugin({ commands: [], services: [], panels: [], schedules: [], menuBar: [] }));
    expect(rows.map((one) => one.id)).toEqual(["programs", "tools", "instructions", "skills", "package"]);
    expect(rows[0].text).toBe("Runs programs on this Mac");
  });

  it("puts what runs by itself on top, and calls a server at an address no program", () => {
    expect(capabilityRows(plugin()).map((one) => one.id).slice(0, 4)).toEqual(["programs", "tools", "schedule", "menu"]);
    const only = capabilityRows(plugin({ commands: [], services: [], panels: [], schedules: [], menuBar: [], mcpServers: { far: { url: "https://far.test" } } }));
    expect(only[0].id).toBe("tools");
  });

  it("says where a schedule runs", () => {
    const text = (info: Partial<PluginInfo>) => row(plugin({ extension: null }, info), "schedule")!.items!.map((one) => one.text).join("\n");
    expect(text({})).toContain("scheduled-command in this project's folder");
    expect(text({})).toContain("to an agent in this project");
    expect(text({ scope: "user", bundled: true })).toContain("scheduled-command in your home folder");
  });

  it("writes out characters that would hide or reorder what is read", () => {
    const text = all(plugin({ mcpServers: { db: { command: "run\u202e\u200b", args: ["a\u2066b"] } } }));
    expect(text).not.toMatch(/[\u202e\u200b\u2066]/);
    expect(text.toLowerCase()).toContain("202e");
  });

  it("shows instructions and skills, and marks a command that can delete", () => {
    const p = plugin({ commands: [{ ...manifest.commands[0], destructive: true }] });
    expect(all(p)).toContain("INSTRUCTIONS-TEXT");
    expect(all(p)).toContain("SKILL-NAME");
    expect(all(p)).toContain("SKILL-TEXT");
    expect(row(p, "programs")!.items![0].text).toContain("Can delete or overwrite");
  });

  it("says when a skill is longer than shown or has more files", () => {
    const p = plugin();
    p.review!.skills = [{ name: "s", text: "t", cut: true, more: 2 }];
    expect(all(p)).toContain("This is not all of it");
    expect(all(p)).toContain("2 more files in its folder");
    expect(all(plugin())).not.toMatch(/not all of it|more file/);
  });

  it("counts an entry with a command as a program, also when it names an address", () => {
    const rows = capabilityRows(plugin({ commands: [], services: [], mcpServers: { x: { command: "run", url: "https://far.test" } } }));
    expect(rows[0].text).toBe("Runs programs on this Mac");
  });

  it("does not call a plugin changed that only has to be read once more", () => {
    expect(primaryAction(plugin({}, { reviewAgain: true }))?.label).toBe("Review once more");
    expect(primaryAction(plugin({}, { trustChanged: true }))?.label).toBe("Review changes");
  });
});
