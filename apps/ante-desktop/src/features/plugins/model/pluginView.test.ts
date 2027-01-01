import { describe, expect, it } from "vitest";
import type { PluginInfo, PluginServiceStatus } from "./plugins";
import {
  canRevokeTrust,
  capabilityRows,
  firstSentence,
  friendlyCommandName,
  friendlyCommands,
  needsTrust,
  overflowItems,
  primaryAction,
  serviceDot,
  shortHash,
  sourceLabel,
  statusPill,
} from "./pluginView";

const cmd = (name: string, over: Partial<PluginInfo["commands"][0]> = {}) => ({
  name,
  summary: `${name} things. More detail follows here.`,
  inputSchema: { type: "object" } as never,
  mutates: false,
  destructive: false,
  ...over,
});

const plugin = (over: Partial<PluginInfo> = {}): PluginInfo => ({
  id: "sheets",
  scope: "user",
  dir: "/data/plugins/sheets",
  projectRoot: null,
  hash: "0123456789abcdef0123",
  name: "Sheets",
  description:
    "Spreadsheets for this project: workbooks live in the project's sheets/ folder as .sheets files, edited in the Ante Sheets pane and readable or writable by agents.",
  error: null,
  staleError: null,
  trusted: true,
  trustChanged: false,
  enabled: true,
  shadowed: false,
  active: true,
  commands: [cmd("status"), cmd("read"), cmd("write", { mutates: true })],
  schedules: [],
  panels: [
    {
      id: "editor",
      title: "Sheets",
      connect: [],
      service: "editor",
      icon: "table",
    },
  ],
  services: [
    {
      id: "editor",
      run: "bin/serve",
      readyPath: "/health",
      startTimeoutSec: 60,
    },
  ],
  bundled: true,
  builtin: true,
  hasSkills: false,
  hasInstructions: false,
  hasMcpServers: false,
  ...over,
});

const live = (
  over: Partial<PluginServiceStatus> = {},
): PluginServiceStatus => ({
  pluginId: "sheets",
  serviceId: "editor",
  state: "running",
  url: "http://127.0.0.1:5123",
  port: 5123,
  project: null,
  startedAt: 0,
  error: null,
  ...over,
});

describe("firstSentence", () => {
  it("keeps the first sentence only", () => {
    expect(firstSentence("Does a thing. Then another thing.")).toBe(
      "Does a thing.",
    );
    expect(firstSentence("  Multi\n line  text ")).toBe("Multi line text");
    expect(firstSentence("")).toBe("");
  });

  it("does not split on dots inside words", () => {
    expect(firstSentence("Reads .sheets files and v1.2 data. More.")).toBe(
      "Reads .sheets files and v1.2 data.",
    );
  });

  it("shortens a long sentence at its lead-in, else at a word", () => {
    expect(firstSentence(plugin().description)).toBe(
      "Spreadsheets for this project.",
    );
    const long = `${"word ".repeat(60)}end.`;
    const out = firstSentence(long, 50);
    expect(out.length).toBeLessThanOrEqual(50);
    expect(out.endsWith("…")).toBe(true);
  });
});

describe("friendly labels", () => {
  it("strips the plugin prefix and humanises", () => {
    expect(friendlyCommandName("sheets", "plugin.sheets.export-file")).toBe(
      "Export file",
    );
    expect(friendlyCommandName("sheets", "read")).toBe("Read");
  });

  it("uses the first sentence and flags edits", () => {
    const [status, , write] = friendlyCommands(plugin());
    expect(status).toMatchObject({
      title: "Status",
      description: "status things.",
      edits: false,
    });
    expect(write).toMatchObject({
      title: "Write",
      edits: true,
      destructive: false,
    });
    expect(
      friendlyCommands(
        plugin({ commands: [cmd("rm", { destructive: true })] }),
      )[0],
    ).toMatchObject({ edits: true, destructive: true });
  });
});

describe("capabilityRows", () => {
  it("describes Sheets in four plain rows", () => {
    const rows = capabilityRows(plugin());
    expect(rows.map((r) => r.id)).toEqual([
      "programs",
      "server",
      "edit",
      "panel",
    ]);
    expect(rows[0]).toMatchObject({
      text: "Runs programs on this Mac",
      detail: "3 commands agents can call",
    });
    expect(rows[1].text).toBe("Starts a local server when you open it");
    expect(rows[2]).toMatchObject({
      text: "Can change files in your projects",
      detail: "1 of 3 commands can make changes",
    });
    expect(rows[3].text).toBe("Adds a panel: Sheets");
  });

  it("scopes file changes to the project for project plugins", () => {
    const rows = capabilityRows(
      plugin({ scope: "project", bundled: false, builtin: false }),
    );
    expect(rows.find((r) => r.id === "edit")?.text).toBe(
      "Can change files in this project",
    );
  });

  it("calls out destructive commands instead of plain edits", () => {
    const rows = capabilityRows(
      plugin({
        commands: [cmd("rm", { mutates: true, destructive: true })],
        services: [],
      }),
    );
    expect(rows.map((r) => r.id)).toEqual(["programs", "delete", "panel"]);
  });

  it("never hides schedules, outside origins or MCP tools", () => {
    const rows = capabilityRows(
      plugin({
        commands: [],
        services: [],
        schedules: [{ cron: "0 9 * * *", command: "read", prompt: null }],
        panels: [
          { id: "a", title: "A", connect: ["https://x.test"] },
          {
            id: "b",
            title: "B",
            connect: ["https://x.test", "https://y.test"],
          },
        ],
        hasMcpServers: true,
      }),
    );
    expect(rows.map((r) => r.id)).toEqual([
      "programs",
      "tools",
      "schedule",
      "panel",
      "network",
    ]);
    expect(rows[2].detail).toBe("0 9 * * * → read");
    expect(rows[3].text).toBe("Adds panels: A and B");
    expect(rows[4].detail).toBe("https://x.test, https://y.test");
  });

  it("has no rows for an inert plugin", () => {
    expect(
      capabilityRows(plugin({ commands: [], services: [], panels: [] })),
    ).toEqual([]);
  });
});

describe("source and hash", () => {
  it("labels where the plugin came from", () => {
    expect(sourceLabel(plugin())).toBe("Built in to Ante Desktop");
    expect(sourceLabel(plugin({ builtin: false }))).toMatch(/edited since/);
    expect(
      sourceLabel(plugin({ scope: "project", bundled: false, builtin: false })),
    ).toBe("From this project");
    expect(sourceLabel(plugin({ bundled: false, builtin: false }))).toBe(
      "From your plugins folder",
    );
    expect(shortHash("0123456789abcdef0123")).toBe("0123456789ab");
    expect(shortHash(null)).toBe("invalid");
  });
});

describe("statusPill", () => {
  it("maps every state", () => {
    expect(statusPill(plugin())).toEqual({ label: "Built in", tone: "info" });
    expect(statusPill(plugin({ builtin: false, bundled: false }))).toEqual({
      label: "Trusted",
      tone: "good",
    });
    expect(statusPill(plugin({ enabled: false }))).toEqual({
      label: "Disabled",
      tone: "muted",
    });
    expect(statusPill(plugin({ builtin: false, trusted: false }))).toEqual({
      label: "Needs trust",
      tone: "warn",
    });
    expect(
      statusPill(plugin({ builtin: false, trusted: false, trustChanged: true }))
        .label,
    ).toBe("Changed, needs trust");
    expect(statusPill(plugin({ error: "bad manifest" }))).toEqual({
      label: "Error",
      tone: "bad",
    });
    expect(statusPill(plugin({ staleError: "x" })).tone).toBe("warn");
    expect(statusPill(plugin({ shadowed: true })).label).toBe("Replaced by another copy");
  });

  it("asks for trust before reporting disabled", () => {
    expect(
      statusPill(
        plugin({
          scope: "project",
          bundled: false,
          builtin: false,
          trusted: false,
          enabled: false,
        }),
      ).label,
    ).toBe("Needs trust");
  });
});

describe("serviceDot", () => {
  it("is absent without a service and live otherwise", () => {
    expect(serviceDot(plugin({ services: [] }), [])).toBeNull();
    expect(serviceDot(plugin(), [])).toEqual({
      state: "stopped",
      label: "Server stopped",
    });
    expect(serviceDot(plugin(), [live()])).toEqual({
      state: "running",
      label: "Server running on :5123",
    });
    expect(serviceDot(plugin(), [live({ state: "starting" })]).state).toBe(
      "starting",
    );
    expect(
      serviceDot(plugin(), [live({ state: "exited", error: "boom" })]).state,
    ).toBe("error");
    expect(serviceDot(plugin(), [live({ pluginId: "other" })]).state).toBe(
      "stopped",
    );
  });

  it("keeps a stopped server apart from a disabled or replaced plugin", () => {
    // Disabled is the plugin's state (the pill), not a stopped server.
    expect(serviceDot(plugin({ enabled: false, active: false }), [])).toBeNull();
    expect(statusPill(plugin({ enabled: false, active: false })).label).toBe("Disabled");
    expect(serviceDot(plugin({ shadowed: true, active: false }), [])).toBeNull();
  });
});

describe("actions", () => {
  it("offers one primary action", () => {
    expect(primaryAction(plugin())).toEqual({
      kind: "open",
      label: "Open Sheets",
      panelId: "editor",
    });
    expect(primaryAction(plugin({ enabled: false }))).toEqual({
      kind: "enable",
      label: "Enable",
    });
    expect(primaryAction(plugin({ builtin: false, trusted: false }))).toEqual({
      kind: "trust",
      label: "Review & trust",
    });
    expect(
      primaryAction(
        plugin({ builtin: false, trusted: false, trustChanged: true }),
      )?.label,
    ).toBe("Review changes");
    expect(primaryAction(plugin({ error: "x" }))).toBeNull();
    expect(primaryAction(plugin({ panels: [], active: true }))).toBeNull();
  });

  it("puts the rest in the overflow menu", () => {
    const ids = (p: PluginInfo, o = {}) => overflowItems(p, o).map((i) => i.id);
    expect(ids(plugin())).toEqual(["folder", "logs", "disable"]);
    expect(ids(plugin(), { serviceRunning: true })).toEqual([
      "folder",
      "logs",
      "stop",
      "disable",
    ]);
    // Built in: nothing to revoke. Edited bundled and project plugins can be revoked.
    expect(ids(plugin({ builtin: false }))).toEqual([
      "folder",
      "logs",
      "disable",
      "revoke",
    ]);
    expect(
      ids(plugin({ scope: "project", bundled: false, builtin: false })),
    ).toContain("revoke");
    // Disabled: Enable is the primary action, not a menu duplicate.
    expect(ids(plugin({ enabled: false }))).toEqual(["folder", "logs"]);
    // Untrusted: nothing to disable or revoke yet.
    expect(ids(plugin({ builtin: false, trusted: false }))).toEqual([
      "folder",
      "logs",
    ]);
    expect(
      overflowItems(plugin({ builtin: false })).find((i) => i.id === "revoke")
        ?.danger,
    ).toBe(true);
  });

  it("knows who needs trust", () => {
    expect(needsTrust(plugin())).toBe(false);
    expect(needsTrust(plugin({ builtin: false, trusted: false }))).toBe(true);
    expect(
      needsTrust(plugin({ bundled: false, builtin: false, trusted: false })),
    ).toBe(false);
    expect(canRevokeTrust(plugin())).toBe(false);
    expect(canRevokeTrust(plugin({ builtin: false }))).toBe(true);
  });
});
