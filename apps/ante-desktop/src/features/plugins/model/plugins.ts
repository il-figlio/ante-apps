/**
 * Plugins v0 (G-6 / G-8): the webview side. The Rust side (`plugins.rs`)
 * discovers, validates, trusts and runs plugins; this module wraps its
 * commands, keeps a catalog cache, and registers `plugin.<id>.<command>` and
 * `plugins.*` with the app action catalog so the CLI and MCP see them.
 */
import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { appLog } from "../../../integrations/harness/core/appLog";
import { getPreviewUi, requestPreview } from "../../preview/model/previewStore";
import { recordSessionPreview } from "../../preview/model/agentPreviewOutputs";
import { DEFERRED_PREVIEW_NOTE } from "../../preview/model/agentPreview";
import { startVisibleInterval } from "../../../shared/hooks/useVisibleInterval";
import {
  dismissPluginPanelMessage,
  requestPluginPanel,
  showPluginPanelMessage,
  updatePluginPanelMessage,
} from "./pluginPanelStore";
import type {
  AppActionCatalogEntry,
  AppCatalogSource,
  JsonSchema,
} from "../../agent-app/model/agentAppCatalog";

export type PluginCommandInfo = {
  name: string;
  summary: string;
  inputSchema: JsonSchema;
  mutates: boolean;
  destructive: boolean;
};

/** `panels[].icon` values (the Rust manifest check uses the same list). */
export const PLUGIN_PANEL_ICONS = [
  "puzzle",
  "slides",
  "chart",
  "table",
  "code",
  "globe",
  "terminal",
  "file",
  "folder",
  "palette",
  "sparkles",
  "dashboard",
  "wrench",
  "book",
] as const;
export type PluginPanelIcon = (typeof PLUGIN_PANEL_ICONS)[number];

export type PluginPanelInfo = {
  id: string;
  title: string;
  /** `connect`: extra https origins an entry panel may fetch from. */
  connect: string[];
  /** Set for a panel that shows a plugin service in the preview pane. */
  service?: string | null;
  /** Path opened on the service (default "/"). */
  path?: string;
  /** Listed in the sidebar / rail. */
  nav?: boolean;
  icon?: string;
};

export type PluginServiceInfo = {
  id: string;
  run: string;
  readyPath: string;
  startTimeoutSec: number;
};

export type PluginServiceState = "starting" | "running" | "exited";

/** A service instance the app started this run (`plugin_services`). */
export type PluginServiceStatus = {
  pluginId: string;
  serviceId: string;
  state: PluginServiceState;
  /** `http://127.0.0.1:<port>`, no trailing slash. */
  url: string;
  port: number;
  project: string | null;
  startedAt: number;
  error: string | null;
};

/** A plugin's manifest as it stands in its file (`Manifest` in plugins.rs). What is not given is null or left out. */
export type PluginManifest = {
  schemaVersion: number;
  id: string;
  name: string;
  description: string;
  commands: {
    name: string;
    summary: string;
    inputSchema: unknown;
    run: string;
    mutates: boolean;
    destructive: boolean;
    timeoutSec?: number | null;
  }[];
  schedules: {
    cron: string;
    command?: string | null;
    input?: unknown;
    prompt?: string | null;
  }[];
  panels: {
    id: string;
    title: string;
    entry?: string | null;
    service?: string | null;
    path?: string | null;
    nav: boolean;
    icon?: string | null;
    connect: string[];
  }[];
  mcpServers?: Record<string, unknown> | null;
  menuBar: {
    id: string;
    title: string;
    action: {
      command?: string | null;
      panel?: string | null;
      prompt?: string | null;
    };
    value?: { command: string; intervalSec: number } | null;
  }[];
  services: {
    id: string;
    run: string;
    readyPath?: string | null;
    startTimeoutSec?: number | null;
  }[];
  extension?: Record<string, unknown> | null;
};

/** All that a plugin tells the app and the agents, for the trust prompt. */
export type PluginReview = {
  manifest: PluginManifest;
  instructions: string | null;
  /** `cut`: the text is longer than this. `more`: other files in its folder. */
  skills: { name: string; text: string; cut: boolean; more: number }[];
};

export type PluginInfo = {
  id: string;
  scope: "project" | "user";
  dir: string;
  projectRoot: string | null;
  /** Trust hash of the plugin folder as listed (null: invalid plugin). */
  hash: string | null;
  name: string;
  description: string;
  error: string | null;
  /**
   * Set while the last good manifest keeps running because the file on disk is
   * broken: the error to fix (the plugin is still listed and active).
   */
  staleError: string | null;
  trusted: boolean;
  trustChanged: boolean;
  /** Trusted as it is, before the prompt showed all that it starts: it asks once more. */
  reviewAgain?: boolean;
  enabled: boolean;
  shadowed: boolean;
  active: boolean;
  commands: PluginCommandInfo[];
  schedules: { cron: string; command: string | null; prompt: string | null }[];
  panels: PluginPanelInfo[];
  /** Local servers the plugin runs (shown in the trust dialog). */
  services?: PluginServiceInfo[];
  /** Installed from the app's resources: needs trust like a project plugin. */
  bundled?: boolean;
  /** Bundled and unmodified: the app's own copy, trusted without asking. */
  builtin?: boolean;
  hasSkills: boolean;
  hasInstructions: boolean;
  hasMcpServers: boolean;
  /** Only while the plugin waits for trust. */
  review?: PluginReview;
};

export type PluginListing = {
  plugins: PluginInfo[];
  userDir: string;
  projectDir: string | null;
  /** Why plugin MCP servers could not be registered in Ante's settings. */
  mcpNotice?: string | null;
};

export type ScheduledPrompt = {
  pluginId: string;
  cwd: string | null;
  prompt: string;
};

export type Invoke = (
  command: string,
  args?: Record<string, unknown>,
) => Promise<unknown>;

let invokeImpl: Invoke = (command, args) => tauriInvoke(command, args);

/** Tests swap the transport. */
export function setPluginInvoke(next: Invoke) {
  invokeImpl = next;
}

const call = <T>(command: string, args?: Record<string, unknown>) =>
  invokeImpl(command, args) as Promise<T>;

export const listPlugins = (cwd: string | null) =>
  call<PluginListing>("plugins_list", { cwd });
export const reloadPlugins = (cwd: string | null) =>
  call<PluginListing>("plugins_reload", { cwd });
/** Trusting sends the hash the user reviewed; Rust refuses it if the folder
 * changed since (see {@link isTrustChangedError}). */
export const trustPlugin = (
  cwd: string | null,
  id: string,
  trusted: boolean,
  hash: string | null = null,
) => call<PluginListing>("plugins_trust", { cwd, id, trusted, hash });

/** The plugin changed between the trust dialog and the click. */
export const isTrustChangedError = (reason: unknown) =>
  String(reason).includes("changed after you reviewed it");
export const setPluginEnabled = (
  cwd: string | null,
  id: string,
  enabled: boolean,
) => call<PluginListing>("plugins_set_enabled", { cwd, id, enabled });
export const pluginLogs = (id: string, maxBytes?: number) =>
  call<string>("plugins_logs", { id, maxBytes: maxBytes ?? null });
/** Absolute path of a plugin's log file (created empty when there is none yet). */
export const pluginLogPath = (id: string) =>
  call<string>("plugins_log_path", { id });
export const runPluginCommand = (
  cwd: string | null,
  id: string,
  command: string,
  input: Record<string, unknown>,
) => call<unknown>("plugins_run", { cwd, id, command, input });
export const newPlugin = (
  cwd: string | null,
  id: string,
  scope: string | undefined,
  template: string | undefined,
) =>
  call<PluginInfo>("plugins_new", {
    cwd,
    id,
    scope: scope ?? null,
    template: template ?? null,
  });
export const takeScheduledPrompts = () =>
  call<ScheduledPrompt[]>("plugins_take_scheduled_prompts");
/** Starts (or reuses) a service and resolves once it answers. */
export const startPluginService = (
  cwd: string | null,
  pluginId: string,
  serviceId: string,
) =>
  call<{ url: string; state: PluginServiceState }>("plugin_service_start", {
    cwd,
    pluginId,
    serviceId,
  });
export const stopPluginService = (
  cwd: string | null,
  pluginId: string,
  serviceId: string,
) => call<boolean>("plugin_service_stop", { cwd, pluginId, serviceId });
export const listPluginServices = (cwd: string | null) =>
  call<PluginServiceStatus[]>("plugin_services", { cwd });

/** One cheap probe of a running service; a wedged one is restarted by the host. */
export type PluginServiceHealth = {
  state: "none" | "starting" | "running" | "exited";
  healthy: boolean;
  /** This probe restarted it: reload the page. */
  restarted: boolean;
  url: string | null;
  error: string | null;
};
export const pluginServiceHealth = (
  cwd: string | null,
  pluginId: string,
  serviceId: string,
) =>
  call<PluginServiceHealth>("plugin_service_health", {
    cwd,
    pluginId,
    serviceId,
  });

/** How long the UI waits beyond the service's own start timeout before it gives up. */
export const START_GRACE_MS = 15_000;
/** How often an open service panel probes its service. */
export const HEALTH_POLL_MS = 15_000;

class StartTimeoutError extends Error {}

function withStartTimeout<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new StartTimeoutError(message)), ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * While a service panel is open in the preview pane, probes its service every
 * `intervalMs`. A service the host had to restart (or that came back after an
 * automatic restart) reloads the page; one that stays dead shows the error
 * with Retry and Open logs. Stops by itself once the pane shows something else.
 * Returns a function that stops it.
 */
export function watchServicePanel(
  cwd: string | null,
  plugin: { id: string; panelTitle: string; panelId: string; service: string },
  url: string,
  intervalMs = HEALTH_POLL_MS,
): () => void {
  let origin = "";
  try {
    origin = new URL(url).origin;
  } catch {
    return () => undefined;
  }
  if (activeWatch) activeWatch();
  let stopped = false;
  let wasDown = false;
  // A health call can outlast the interval (a busy service answers slowly):
  // ticks never overlap.
  let inFlight = false;
  const stop = () => {
    stopped = true;
    stopTimer();
    if (activeWatch === stop) activeWatch = null;
  };
  const stillShown = () => {
    const ui = getPreviewUi();
    if (!ui.open) return false;
    try {
      return new URL(ui.url).origin === origin;
    } catch {
      return false;
    }
  };
  const tick = async () => {
    if (stopped || inFlight) return;
    inFlight = true;
    try {
      await check();
    } finally {
      inFlight = false;
    }
  };
  const check = async () => {
    if (stopped) return;
    if (!stillShown()) return stop();
    let health: PluginServiceHealth;
    try {
      health = await pluginServiceHealth(cwd, plugin.id, plugin.service);
    } catch {
      return;
    }
    if (stopped || !stillShown()) return;
    // A restart can land the service on another port: its page is gone.
    let moved = false;
    try {
      moved = !!health.url && new URL(health.url).origin !== origin;
    } catch {
      // ignore an unparseable url
    }
    if (
      health.restarted ||
      (health.state === "running" && health.healthy && (wasDown || moved))
    ) {
      wasDown = false;
      appLog("preview.service_reload", {
        plugin: plugin.id,
        service: plugin.service,
        restarted: health.restarted,
      });
      const current = new URL(getPreviewUi().url);
      let fresh = current.toString();
      try {
        if (health.url) fresh = serviceUrl(health.url, current.pathname + current.search);
      } catch {
        // keep the page's own URL
      }
      // Keep watching the service where it lives now, not where it started.
      try {
        origin = new URL(fresh).origin;
      } catch {
        // keep the previous origin
      }
      requestPreview(fresh, cwd ?? undefined);
      return;
    }
    if (health.state === "exited") {
      // The host retries a few times with backoff by itself; only once it
      // has stayed down over two probes is it worth interrupting the user.
      if (wasDown) {
        stop();
        const message = `${plugin.panelTitle} stopped and could not be restarted.\n\n${health.error ?? ""}`.trim();
        showPluginPanelMessage(cwd, plugin.id, plugin.panelId, plugin.panelTitle, message, undefined, {
          retry: () => void openPluginPanel(cwd, plugin.id, plugin.panelId).catch(() => undefined),
          logsPluginId: plugin.id,
        });
        return;
      }
      wasDown = true;
    }
    // "running" but not answering yet is the host's call (it restarts only
    // after several missed polls): a busy page is not reloaded from under the user.
  };
  // Paused while the window is hidden; one probe on return. Not gated on
  // focus: the panel is a child webview, so using it blurs the main webview.
  const stopTimer = startVisibleInterval(() => void tick(), intervalMs, { requireFocus: false });
  activeWatch = stop;
  return stop;
}

let activeWatch: (() => void) | null = null;

// ---------------------------------------------------------------------------
// Panels (J-2a): one entry for the catalog action, the menu bar, Settings and
// the nav entries.

const MAX_PANEL_PATH = 512;

/** Same rule as Rust `check_url_path`: "/…", ≤ 512 chars, never another origin. */
export function checkPanelPath(path: unknown): string {
  if (typeof path !== "string" || !path.startsWith("/"))
    throw new Error("path must start with /");
  if (path.length > MAX_PANEL_PATH)
    throw new Error(`path must be at most ${MAX_PANEL_PATH} characters`);
  if (path.startsWith("//") || path.includes("\\") || /[\s\u0000-\u001f\u007f]/.test(path))
    throw new Error("path must be a path like /deck (no scheme, host or spaces)");
  return path;
}

/** `base` (`http://127.0.0.1:<port>`) plus a checked path, same origin only. */
export function serviceUrl(base: string, path: string): string {
  checkPanelPath(path);
  const origin = new URL(base).origin;
  const url = new URL(path, `${origin}/`);
  if (url.origin !== origin) throw new Error("path must stay on the service");
  return url.toString();
}

export type OpenedPanel =
  | { opened: "panel"; pluginId: string; panelId: string }
  | {
      opened: "preview";
      pluginId: string;
      panelId: string;
      service: string;
      url: string;
    }
  | {
      /** A background session asked: the pane was left alone (J-D5). */
      deferred: true;
      pluginId: string;
      panelId: string;
      service?: string;
      url?: string;
      note: string;
    };

/** Who asked, for agent calls: the session and whether it is on screen. */
export type PanelCaller = { sessionId?: string; foreground?: boolean };

export const DEFERRED_PANEL_NOTE =
  "This panel was not opened because this session is not on screen; the user opens it from the sidebar, menu bar or Settings › Plugins. Do not retry.";

/**
 * Opens a plugin panel in this window. An `entry` panel goes to the plugin
 * dock; a `service` panel starts (or reuses) the plugin's server, then shows
 * `<url><path>` in the preview pane. While it starts, and when it fails, the
 * dock shows a message (so a missing setup is never a blank pane).
 * `path` applies to service panels (default: the panel's own `path`).
 */
export async function openPluginPanel(
  cwd: string | null,
  pluginId: string,
  panelId: string,
  path?: string,
  caller: PanelCaller = {},
): Promise<OpenedPanel> {
  if (path !== undefined) checkPanelPath(path);
  const plugins = await ensurePluginCatalog(cwd);
  const plugin = plugins.find((p) => p.id === pluginId && p.active);
  if (!plugin)
    throw new Error(
      `Plugin "${pluginId}" is not active here (it must be trusted and enabled in Settings › Plugins)`,
    );
  const panel = plugin.panels.find((p) => p.id === panelId);
  if (!panel)
    throw new Error(
      `Plugin "${pluginId}" has no panel "${panelId}" (it has: ${plugin.panels.map((p) => p.id).join(", ") || "none"})`,
    );
  const background = caller.foreground === false;
  if (!panel.service) {
    if (background)
      return { deferred: true, pluginId, panelId, note: DEFERRED_PANEL_NOTE };
    requestPluginPanel(cwd, pluginId, panelId, panel.title);
    return { opened: "panel", pluginId, panelId };
  }
  const target = path ?? panel.path ?? "/";
  if (background) {
    // Start it and keep the page as the session's output; no dock message,
    // no preview request (the user is looking at something else).
    const started = await startPluginService(cwd, pluginId, panel.service);
    const url = serviceUrl(started.url, target);
    if (caller.sessionId) recordSessionPreview(caller.sessionId, url);
    return {
      deferred: true,
      pluginId,
      panelId,
      service: panel.service,
      url,
      note: DEFERRED_PREVIEW_NOTE,
    };
  }
  const seq = showPluginPanelMessage(
    cwd,
    pluginId,
    panelId,
    panel.title,
    `Starting ${panel.title}…`,
  );
  const startTimeoutMs =
    ((plugin.services?.find((s) => s.id === panel.service)?.startTimeoutSec ?? 30) *
      1000) +
    START_GRACE_MS;
  const began = Date.now();
  // Progress, so a slow start never looks like a hang.
  const progress = setInterval(() => {
    const secs = Math.round((Date.now() - began) / 1000);
    updatePluginPanelMessage(
      seq,
      `Starting ${panel.title}… ${secs}s (gives up after ${Math.round(startTimeoutMs / 1000)}s)`,
    );
  }, 2000);
  try {
    const started = await withStartTimeout(
      startPluginService(cwd, pluginId, panel.service),
      startTimeoutMs,
      `${panel.title} did not start within ${Math.round(startTimeoutMs / 1000)} seconds.`,
    );
    const url = serviceUrl(started.url, target);
    dismissPluginPanelMessage(seq);
    if (caller.sessionId) recordSessionPreview(caller.sessionId, url);
    requestPreview(url, cwd ?? undefined);
    watchServicePanel(
      cwd,
      { id: pluginId, panelTitle: panel.title, panelId, service: panel.service },
      url,
    );
    return { opened: "preview", pluginId, panelId, service: panel.service, url };
  } catch (reason) {
    const text = reason instanceof Error ? reason.message : String(reason);
    if (reason instanceof StartTimeoutError)
      appLog("service.start_ui_timeout", {
        plugin: pluginId,
        service: panel.service,
        waited_ms: Date.now() - began,
      });
    // The host's own message carries the log tail for timeouts and crashes; add
    // it when the failure came from somewhere else (a client timeout, a refusal).
    let tail = "";
    if (!/log tail/i.test(text)) {
      tail = (await pluginLogs(pluginId, 2048).catch(() => "")).trim();
    }
    const detail = tail ? `${text}\n\nLog tail:\n${tail}` : text;
    showPluginPanelMessage(
      cwd,
      pluginId,
      panelId,
      panel.title,
      `${panel.title} could not start.\n\n${detail}`,
      seq,
      {
        retry: () =>
          void openPluginPanel(cwd, pluginId, panelId, path, caller).catch(
            () => undefined,
          ),
        logsPluginId: pluginId,
      },
    );
    throw reason instanceof Error ? reason : new Error(text);
  } finally {
    clearInterval(progress);
  }
}

export type PluginNavEntry = {
  pluginId: string;
  panelId: string;
  title: string;
  icon: PluginPanelIcon;
  open: () => void;
};

const isPanelIcon = (icon: unknown): icon is PluginPanelIcon =>
  (PLUGIN_PANEL_ICONS as readonly unknown[]).includes(icon);

/** `nav: true` panels of active plugins, in catalog order. */
export function pluginNavEntries(
  plugins: readonly PluginInfo[],
  cwd: string | null,
  open: typeof openPluginPanel = openPluginPanel,
): PluginNavEntry[] {
  const out: PluginNavEntry[] = [];
  for (const plugin of plugins) {
    if (!plugin.active) continue;
    for (const panel of plugin.panels) {
      if (!panel.nav) continue;
      out.push({
        pluginId: plugin.id,
        panelId: panel.id,
        title: panel.title,
        icon: isPanelIcon(panel.icon) ? panel.icon : "puzzle",
        // Failures are shown in the plugin dock by openPluginPanel.
        open: () => void open(cwd, plugin.id, panel.id).catch(() => undefined),
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Catalog

const PLUGIN_ACTION = /^plugin\.([a-z0-9][a-z0-9-]*)\.([a-z0-9][a-z0-9-]*)$/;
const ID_SCHEMA: JsonSchema = { type: "string", description: "Plugin id." };

export const PLUGIN_MANAGEMENT_ACTIONS: readonly AppActionCatalogEntry[] = [
  {
    name: "plugins.list",
    summary:
      "Plugins for this project and the user, with errors, trust and enabled state.",
    inputSchema: { type: "object", properties: {} },
    mutates: false,
    destructive: false,
  },
  {
    name: "plugins.new",
    summary:
      "Scaffold a working plugin (command, panel or schedule template, with test.sh). User scope is trusted; project scope waits for the user's trust.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "^[a-z0-9][a-z0-9-]*$" },
        scope: { type: "string", enum: ["user", "project"] },
        template: { type: "string", enum: ["command", "panel", "schedule"] },
      },
      required: ["id"],
    },
    mutates: true,
    destructive: false,
  },
  {
    name: "plugins.reload",
    summary: "Re-read every plugin now (it also happens within 2 s of a change).",
    inputSchema: { type: "object", properties: {} },
    mutates: false,
    destructive: false,
  },
  {
    name: "plugins.enable",
    summary: "Turn a plugin on (project plugins still need the user's trust).",
    inputSchema: { type: "object", properties: { id: ID_SCHEMA }, required: ["id"] },
    mutates: true,
    destructive: false,
  },
  {
    name: "plugins.disable",
    summary: "Turn a plugin off: its commands, schedules and panels stop.",
    inputSchema: { type: "object", properties: { id: ID_SCHEMA }, required: ["id"] },
    mutates: true,
    destructive: true,
  },
  {
    name: "plugins.openPanel",
    summary:
      "Open a plugin panel in the app window. An entry panel opens in the plugin dock; a service panel starts (or reuses) the plugin's local server and shows it in the preview pane (then use preview.screenshot / preview.console).",
    inputSchema: {
      type: "object",
      properties: {
        id: ID_SCHEMA,
        panel: { type: "string", description: "Panel id from the plugin's manifest." },
        path: {
          type: "string",
          description:
            "Service panels: path on the server, starting with / (≤ 512 chars). Default: the panel's path.",
        },
      },
      required: ["id", "panel"],
    },
    mutates: true,
    destructive: false,
  },
  {
    name: "plugins.services",
    summary:
      "Plugin services started for this project: plugin, service, state (starting|running|exited), url and the last error.",
    inputSchema: { type: "object", properties: {} },
    mutates: false,
    destructive: false,
  },
  {
    name: "plugins.stopService",
    summary:
      "Stop a plugin's service for this project (the next plugins.openPanel starts it again).",
    inputSchema: {
      type: "object",
      properties: {
        id: ID_SCHEMA,
        service: { type: "string", description: "Service id from the manifest." },
      },
      required: ["id", "service"],
    },
    mutates: true,
    destructive: false,
  },
  {
    name: "plugins.logs",
    summary: "Tail of a plugin's log: stderr and exit code of each command run, and service output.",
    inputSchema: {
      type: "object",
      properties: {
        id: ID_SCHEMA,
        maxBytes: { type: "integer", description: "Default 65536." },
      },
      required: ["id"],
    },
    mutates: false,
    destructive: false,
  },
];

/**
 * Active plugins per project (I-3e): each cwd lists the user's plugins plus
 * that project's only. Keyed by cwd; "" is "no project".
 */
const cache = new Map<string, PluginInfo[]>();
/** Latest request per key; an older response never overwrites a newer one. */
const generations = new Map<string, number>();
const inflight = new Map<string, Promise<PluginInfo[]>>();
const catalogListeners = new Set<() => void>();

function emitCatalog() {
  catalogListeners.forEach((listener) => listener());
}

/** Fires when any project's cached list changes. */
export function subscribePluginCatalog(listener: () => void) {
  catalogListeners.add(listener);
  return () => {
    catalogListeners.delete(listener);
  };
}
/** The project the UI shows (palette, Settings): the active project. */
let activeCwd: string | null = null;

const keyOf = (cwd: string | null | undefined) => cwd || "";

/** Catalog entries for `plugins` (default: the active project's cached list). */
export function pluginCatalogEntries(
  plugins: readonly PluginInfo[] = cache.get(keyOf(activeCwd)) ?? [],
): AppActionCatalogEntry[] {
  const seen = new Set<string>();
  const out: AppActionCatalogEntry[] = [...PLUGIN_MANAGEMENT_ACTIONS];
  for (const plugin of plugins) {
    if (!plugin.active) continue;
    for (const command of plugin.commands) {
      const name = `plugin.${plugin.id}.${command.name}`;
      if (seen.has(name)) continue;
      seen.add(name);
      out.push({
        name,
        summary: `${command.summary} (plugin ${plugin.name})`,
        inputSchema: command.inputSchema,
        mutates: command.mutates || command.destructive,
        destructive: command.destructive,
      });
    }
  }
  return out;
}

/** Cached plugins of a project, if fetched. */
export function cachedPluginCatalog(cwd: string | null | undefined): PluginInfo[] | undefined {
  return cache.get(keyOf(cwd));
}

/**
 * Sets the project the UI catalog shows (the active project) and fetches its
 * list when not cached. Agent calls never change it.
 */
export function setPluginCatalogCwd(cwd: string | null | undefined) {
  const next = cwd || null;
  if (next === activeCwd) return;
  activeCwd = next;
  if (!cache.has(keyOf(next))) void refreshPluginCatalog(next);
}

function fetchCatalog(cwd: string | null): Promise<PluginInfo[]> {
  const key = keyOf(cwd);
  const gen = (generations.get(key) ?? 0) + 1;
  generations.set(key, gen);
  const request = call<PluginInfo[]>("plugins_catalog", { cwd }).then((plugins) => {
    // A newer request for this project was sent meanwhile: its answer wins.
    if (generations.get(key) === gen) {
      cache.set(key, plugins);
      emitCatalog();
    }
    return cache.get(key) ?? plugins;
  });
  inflight.set(key, request);
  const done = () => {
    if (inflight.get(key) === request) inflight.delete(key);
  };
  request.then(done, done);
  return request;
}

/**
 * Refetches one project's list, or (no argument) every cached project plus
 * the active one. Failures keep the previous list; the next change retries.
 */
export async function refreshPluginCatalog(cwd?: string | null): Promise<void> {
  const targets =
    cwd !== undefined
      ? [cwd || null]
      : [...new Set([...cache.keys(), keyOf(activeCwd)])].map((key) => key || null);
  await Promise.all(targets.map((target) => fetchCatalog(target).catch(() => undefined)));
}

/**
 * After an agent changed plugins: a user plugin shows in every project, so
 * refetch every cached project, the active one and the caller's.
 */
async function refreshAfterChange(cwd: string | null): Promise<void> {
  const keys = new Set([...cache.keys(), keyOf(activeCwd), keyOf(cwd)]);
  await Promise.all(
    [...keys].map((key) => fetchCatalog(key || null).catch(() => undefined)),
  );
}

/**
 * The plugins of `cwd`, fetched when not cached (or joined to the request
 * already in flight). Falls back to the cached list, or none, on failure.
 */
export async function ensurePluginCatalog(cwd: string | null | undefined): Promise<PluginInfo[]> {
  const key = keyOf(cwd);
  const cached = cache.get(key);
  if (cached) return cached;
  try {
    return await (inflight.get(key) ?? fetchCatalog(cwd || null));
  } catch {
    return cache.get(key) ?? [];
  }
}

function requiredId(input: Record<string, unknown>): string {
  const id = input.id;
  if (typeof id !== "string" || !id) throw new Error("id is required");
  return id;
}

function only(input: Record<string, unknown>, allowed: readonly string[]) {
  const extra = Object.keys(input).filter((key) => !allowed.includes(key));
  if (extra.length) throw new Error(`Unknown field: ${extra.join(", ")}`);
}

/** Runs `plugins.*` / `plugin.<id>.<command>`; undefined for anything else. */
export function callPluginAction(
  action: string,
  input: Record<string, unknown>,
  cwd: string | null,
  caller: PanelCaller = {},
): Promise<unknown> | undefined {
  const match = PLUGIN_ACTION.exec(action);
  if (match) return runPluginCommand(cwd, match[1], match[2], input);
  if (!action.startsWith("plugins.")) return undefined;
  const run = async () => {
    switch (action) {
      case "plugins.list": {
        only(input, []);
        return listPlugins(cwd);
      }
      case "plugins.reload": {
        only(input, []);
        const listing = await reloadPlugins(cwd);
        await refreshAfterChange(cwd);
        return listing;
      }
      case "plugins.new": {
        only(input, ["id", "scope", "template"]);
        const scope = input.scope === undefined ? undefined : String(input.scope);
        const template =
          input.template === undefined ? undefined : String(input.template);
        const plugin = await newPlugin(cwd, requiredId(input), scope, template);
        await refreshAfterChange(cwd);
        return {
          plugin,
          next:
            plugin.scope === "project" && !plugin.trusted
              ? "Ask the user to trust it in Settings › Plugins, then call its commands."
              : `Edit ${plugin.dir}, run its test.sh, call plugins.reload, then plugin.${plugin.id}.<command>.`,
        };
      }
      case "plugins.enable":
      case "plugins.disable": {
        only(input, ["id"]);
        const listing = await setPluginEnabled(
          cwd,
          requiredId(input),
          action === "plugins.enable",
        );
        await refreshAfterChange(cwd);
        return listing;
      }
      case "plugins.openPanel": {
        only(input, ["id", "panel", "path"]);
        const panel = input.panel;
        if (typeof panel !== "string" || !panel) throw new Error("panel is required");
        const path = input.path === undefined ? undefined : checkPanelPath(input.path);
        return openPluginPanel(cwd, requiredId(input), panel, path, caller);
      }
      case "plugins.services": {
        only(input, []);
        return { services: await listPluginServices(cwd) };
      }
      case "plugins.stopService": {
        only(input, ["id", "service"]);
        const service = input.service;
        if (typeof service !== "string" || !service) throw new Error("service is required");
        const id = requiredId(input);
        return { stopped: await stopPluginService(cwd, id, service), id, service };
      }
      case "plugins.logs": {
        only(input, ["id", "maxBytes"]);
        const max =
          typeof input.maxBytes === "number" ? input.maxBytes : undefined;
        return { log: await pluginLogs(requiredId(input), max) };
      }
      default:
        throw new Error(`Unknown action: ${action}`);
    }
  };
  return run();
}

export const pluginCatalogSource: AppCatalogSource = {
  list: (context) =>
    pluginCatalogEntries(
      context ? (cache.get(keyOf(context.cwd)) ?? []) : undefined,
    ),
  prepare: async (context) => {
    await ensurePluginCatalog(context.cwd);
  },
  call: (action, input, context) =>
    callPluginAction(action, input, context.cwd || null, {
      sessionId: context.sessionId,
      foreground: context.foreground,
    }),
};

/** For tests: replaces every cached list with `plugins` for `cwd` (default: active). */
export function setCachedPlugins(plugins: PluginInfo[], cwd: string | null = activeCwd) {
  cache.clear();
  generations.clear();
  inflight.clear();
  cache.set(keyOf(cwd), plugins);
  emitCatalog();
}

/** For tests. */
export function resetPluginCatalogForTests() {
  activeWatch?.();
  cache.clear();
  generations.clear();
  inflight.clear();
  activeCwd = null;
  emitCatalog();
}
