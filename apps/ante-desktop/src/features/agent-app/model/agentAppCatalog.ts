/**
 * The one catalog of app actions. The CLI help, `app guide`, the MCP server
 * (`ante-desktop mcp`) and the `app.catalog` action all render from this, so
 * the description of an action cannot drift from what `handleAgentApp` does.
 * A test (agentAppCatalog.test.ts) keeps it in step with the dispatcher.
 */

export type JsonSchema = {
  type?: string | string[];
  description?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: unknown[];
  additionalProperties?: boolean | JsonSchema;
  [key: string]: unknown;
};

export type AppActionCatalogEntry = {
  name: string;
  summary: string;
  inputSchema: JsonSchema;
  /** Changes app or project state. */
  mutates: boolean;
  /** Removes or stops something the user may want to keep. */
  destructive: boolean;
};

/** Where actions come from besides the built-ins (plugins register here). */
export type AppCatalogContext = {
  /** The project of the session asking; a source lists what that project sees. */
  cwd: string | null;
};

export type AppCatalogSource = {
  /** Without a context: what the UI shows (the active project). */
  list(context?: AppCatalogContext): AppActionCatalogEntry[];
  /** Loads what `list(context)` needs (e.g. fetches that project's plugins). */
  prepare?(context: AppCatalogContext): Promise<void>;
  /**
   * Runs an action this source owns. Return `undefined` (not a promise) when
   * the name is not the source's, so the next source or the built-ins decide.
   */
  call?(
    action: string,
    input: Record<string, unknown>,
    context: {
      sessionId: string;
      cwd: string;
      requestId: string;
      /** False when the calling session is not on screen (J-D5). */
      foreground?: boolean;
    },
  ): Promise<unknown> | undefined;
};

const str = (description: string, extra: JsonSchema = {}): JsonSchema => ({
  type: "string",
  description,
  ...extra,
});
const int = (description: string): JsonSchema => ({ type: "integer", description });
const bool = (description: string): JsonSchema => ({ type: "boolean", description });
const strs = (description: string): JsonSchema => ({
  type: "array",
  items: { type: "string" },
  description,
});
const obj = (
  properties: Record<string, JsonSchema> = {},
  required: string[] = [],
): JsonSchema => ({
  type: "object",
  properties,
  ...(required.length ? { required } : {}),
  additionalProperties: false,
});

const PROJECT = str(
  "Ante agents only: project path or name when the agent has several projects.",
);
const SCHEDULE: JsonSchema = {
  type: "object",
  description:
    'kind hourly|daily|weekdays|weekly; "time" local HH:MM, "minute" for hourly, "dayOfWeek" 0-6 (0 = Sunday).',
};
const ITEM_FIELDS: Record<string, JsonSchema> = {
  kind: str("note, todo or ticket.", { enum: ["note", "todo", "ticket"] }),
  title: str("Item title."),
  body: str("Markdown body."),
  folder: str('Folder id, name or "A/B" path; "root" for none.'),
  tags: strs("Tags."),
  status: str("Status name or id from items.schema."),
  priority: str("Priority name or id from items.schema."),
  assignee: str('"me" or an Ante agent id.'),
  project: PROJECT,
  remindAt: str("Epoch ms or ISO 8601 with a UTC offset."),
  dueAt: str("Epoch ms or ISO 8601 with a UTC offset."),
  checklist: {
    type: "array",
    description: 'Strings or {"text","done"} entries; replaces the list on update.',
  },
  done: bool("Mark a to-do or ticket done."),
  linkedSessionId: str("Session to link."),
};

type Spec = [
  name: string,
  summary: string,
  schema: JsonSchema,
  flags?: "m" | "d",
];

/** `m` mutates; `d` mutates destructively; omitted is read-only. */
const SPECS: Spec[] = [
  ["app.catalog", "List app and plugin actions with input schemas and change flags. Includes desktopSource, a guide to the Roam UI source files.", obj()],
  ["models.list", "Available providers, models, settings and permission modes.", obj()],
  ["sessions.list", "Project sessions with IDs, busy status, hasDraft and archived.", obj({ project: PROJECT })],
  [
    "sessions.read",
    "Read recent user/assistant exchanges of a session (tools and reasoning omitted). Start with the newest page; page back with nextBefore.",
    obj({
      sessionId: str("Session ID."),
      before: str("nextBefore from a previous result."),
      limit: int("Exchanges, 1-3 (default 3)."),
      maxChars: int("Cap per message, 200-6000 (default 1200)."),
      project: PROJECT,
    }, ["sessionId"]),
  ],
  [
    "sessions.outputs",
    "What a session produced: its artifacts, files it edited or linked in its last reply (absolute paths), its working folder, the page it last previewed, and its ante://session link. Hand these over by path or artifact.",
    obj({ sessionId: str("Session ID (your own, or one in this project)."), project: PROJECT }, ["sessionId"]),
  ],
  [
    "sessions.send",
    "Submit a follow-up to an idle session in this project. A busy session is rejected.",
    obj({
      sessionId: str("Session ID."),
      prompt: str("Follow-up text."),
      notifyOnComplete: bool("Report back in the calling Ante agent's chat when the turn ends."),
      project: PROJECT,
    }, ["sessionId", "prompt"]),
    "m",
  ],
  [
    "sessions.draft",
    "Save an unsent draft in an idle project session; existing drafts are preserved.",
    obj({ sessionId: str("Session ID."), prompt: str("Draft text."), project: PROJECT }, ["sessionId", "prompt"]),
    "m",
  ],
  [
    "sessions.start",
    "Start a session with a prompt. It waits in the sidebar under the calling session until the user opens it; returns after acceptance, not completion.",
    obj({
      prompt: str("First message."),
      draft: bool("Save the prompt unsent; no turn runs."),
      harness: str("Harness id from models.list."),
      model: str("Model id from models.list."),
      modelSettings: { type: "object", description: "Model settings from models.list." },
      effort: str("Effort level."),
      runtimeMode: str("Permission mode; inherits the caller's when omitted."),
      reveal: bool("Open the session (only when the user asks to see it)."),
      workspaceMode: str('"current" or "worktree".', { enum: ["current", "worktree"] }),
      worktreeBase: str("Base ref for a new worktree."),
      worktreeCwd: str("Path from worktrees.list to start in."),
      placement: str("Split the new pane right or down.", { enum: ["right", "down"] }),
      besideSessionId: str("Visible session to split beside."),
      project: PROJECT,
      notifyOnComplete: bool("Default true for Ante agents; false to opt out."),
    }, ["prompt"]),
    "m",
  ],
  ["sessions.stop", "Stop a session's current turn and pause its queued messages; the conversation is kept.", obj({ sessionId: str("Session ID."), project: PROJECT }, ["sessionId"]), "d"],
  ["sessions.archive", "Stop the session if running and archive it (restorable from the app's archive).", obj({ sessionId: str("Session ID."), project: PROJECT }, ["sessionId"]), "d"],
  ["sessions.delete", "Stop the session if running and permanently delete its saved conversation.", obj({ sessionId: str("Session ID."), project: PROJECT }, ["sessionId"]), "d"],
  ["worktrees.list", "Working copies in this project, with paths and branches.", obj({ project: PROJECT })],
  [
    "worktrees.create",
    "Create a worktree on a named branch; pass the returned path as sessions.start worktreeCwd.",
    obj({
      branch: str("Branch name."),
      base: str("Base branch or ref for a new branch."),
      existing: bool("Use an existing local branch (omit base)."),
      project: PROJECT,
    }, ["branch"]),
    "m",
  ],
  ["folders.list", "Session folders in the current project.", obj({ project: PROJECT })],
  [
    "folders.move",
    "Move a session into a session folder, or create one with newFolderName.",
    obj({ sessionId: str("Session ID."), folderId: str("Folder id."), newFolderName: str("Create a folder with this name."), project: PROJECT }, ["sessionId"]),
    "m",
  ],
  ["notes.list", "Titles and short previews of notes (kind note); use items.* for to-dos and tickets.", obj({ limit: int("1-100 (default 30)."), offset: int("Offset.") })],
  ["notes.read", "Full body of one note.", obj({ id: str("Note id.") }, ["id"])],
  [
    "notes.write",
    "Create a note linked to this session, or edit one with id. Omitted fields stay unchanged. Read a note before you replace its text; a text that changed since is refused.",
    obj({ id: str("Existing note id to edit."), title: str("Title."), body: str("Markdown body."), tags: strs("Tags.") }),
    "m",
  ],
  ["items.schema", "Notes v2 setup: kinds, statuses, priorities, fields and valid assignees. Run before setting status or priority.", obj()],
  [
    "items.list",
    "Items without bodies: titles, status, priority, due and reminder times, checklist progress.",
    obj({
      kind: ITEM_FIELDS.kind,
      folder: ITEM_FIELDS.folder,
      status: ITEM_FIELDS.status,
      project: PROJECT,
      query: str("Text to match."),
      limit: int("Max items."),
      offset: int("Offset."),
      assignee: ITEM_FIELDS.assignee,
    }),
  ],
  ["items.get", "One item in full, with body and checklist.", obj({ id: str("Item id.") }, ["id"])],
  ["items.create", "Create an item (kind and title required).", obj(ITEM_FIELDS, ["kind", "title"]), "m"],
  ["items.update", "Update an item; omitted fields stay, null clears folder/status/priority/assignee/project/remindAt/dueAt. Run items.get before you replace its body or checklist; one that changed since is refused.", obj({ id: str("Item id."), ...ITEM_FIELDS }, ["id"]), "m"],
  ["items.move", "Move an item to a folder, or change its status (exactly one).", obj({ id: str("Item id."), folder: ITEM_FIELDS.folder, status: ITEM_FIELDS.status }, ["id"]), "m"],
  ["items.delete", "Delete an item; the user is asked to confirm unless you just created it.", obj({ id: str("Item id.") }, ["id"]), "d"],
  ["itemFolders.list", "Item folders (nested) with id, name, parentId, path. Separate from session folders.", obj({ project: PROJECT })],
  ["itemFolders.create", "Create an item folder.", obj({ name: str("Folder name."), parent: str("Parent id, name or path."), project: PROJECT }, ["name"]), "m"],
  ["itemFolders.rename", "Rename an item folder.", obj({ id: str("Folder id."), name: str("New name.") }, ["id", "name"]), "m"],
  ["markets.list", "Live Hyperliquid perp markets (price, 24h change, funding, open interest, volume), or the reason they are unavailable. Read-only; no trading.", obj({ query: str("Coin text to match."), limit: int("1-100 (default 25).") })],
  [
    "markets.get",
    "Live detail of one market: stats, candles, book, trades, funding; or the reason it is unavailable. Read-only.",
    obj({
      coin: str("Coin symbol such as BTC."),
      interval: str("Candle interval.", { enum: ["5m", "15m", "1h", "4h", "1d"] }),
      sections: strs("Any of stats, candles, book, trades, funding."),
      candleCount: int("1-300 (default 72)."),
    }, ["coin"]),
  ],
  ["markets.search", "Find Hyperliquid markets by name across core perps, builder markets and spot. Results carry coin (pass it to other markets actions), label and market. Read-only.", obj({ query: str("Symbol or name fragment, e.g. btc or tsla."), limit: int("1-50 (default 15).") }, ["query"])],
  [
    "markets.indicators",
    "Indicator readings (sma, ema, rma, atr, vwap, bollinger, rsi, macd, donchian, turtle) from live candles, or the reason they are unavailable. Observations of past data, not advice; read-only.",
    obj({
      coin: str("Coin symbol such as BTC."),
      interval: str("Candle interval.", { enum: ["1m", "5m", "15m", "1h", "4h", "1d"] }),
      candleCount: int("10-500 (default 200)."),
      indicators: {
        type: "array",
        items: { type: "object" },
        description: "Up to 12 specs like {kind:'sma', n:20}; default SMA 20, RSI 14, MACD, Bollinger.",
      },
    }, ["coin"]),
  ],
  ["web.providers", "Web search providers (Parallel, Exa, Firecrawl), which have an API key, and the one used when provider is omitted (keyless when none has a key).", obj()],
  [
    "web.search",
    "Search the web through the user's search provider: ranked results with url, title, date and an excerpt. With no key it uses Parallel's or Exa's free, rate-limited server (keyless:true), which takes no domain filters. Returns available:false with the reason on failure.",
    obj({
      query: str("What to search for."),
      objective: str("What you are trying to learn; Parallel ranks and picks excerpts by it."),
      limit: int("Results, 1-20 (default 8)."),
      includeDomains: strs("Only these domains, such as docs.rs."),
      excludeDomains: strs("Never these domains."),
      provider: str("parallel, exa or firecrawl; default is the first with a key.", { enum: ["parallel", "exa", "firecrawl"] }),
    }, ["query"]),
  ],
  [
    "web.fetch",
    "Read up to 10 web pages as text or Markdown through the user's search provider, or Parallel's or Exa's free server with no key (keyless:true). Each page carries text, truncated, or error. Returns available:false with the reason on failure.",
    obj({
      urls: strs("1-10 http(s) URLs."),
      objective: str("What you want from the pages; Parallel uses it when a page has no full text."),
      maxChars: int("Characters per page, 500-100000 (default 20000)."),
      provider: str("parallel, exa or firecrawl; firecrawl renders JavaScript-heavy pages best.", { enum: ["parallel", "exa", "firecrawl"] }),
    }, ["urls"]),
  ],
  ["browse.status", "Whether browsing with ui-harness is on, which switches are (chrome, apps, passwords, passkeys) and whether ui-harness is installed.", obj()],
  ["browse.tools", "The ui-harness tools your switches allow, with input schemas. Starts your session's ui-harness worker. Read ui_harness_guide through browse.call before first use.", obj()],
  [
    "browse.call",
    "Run one ui-harness tool in the user's signed-in Chrome (browser_*) or Mac apps (computer_*), as your session's own worker. Only when the task needs the user's own browser or apps; use web.fetch for public pages. Returns available:false with the reason when a switch is off.",
    obj({ tool: str("Tool name from browse.tools."), arguments: { type: "object", description: "The tool's arguments." } }, ["tool"]),
    "m",
  ],
  ["browse.end", "Stop your session's ui-harness worker; its tabs stay open.", obj(), "m"],
  ["markets.watchlist.list", "Coins on the Markets watchlist.", obj()],
  ["markets.watchlist.add", "Add a coin to the Markets watchlist.", obj({ coin: str("Coin symbol.") }, ["coin"]), "m"],
  ["markets.watchlist.remove", "Remove a coin from the Markets watchlist.", obj({ coin: str("Coin symbol.") }, ["coin"]), "m"],
  ["markets.alerts.list", "Markets alert rules with state, and whether alerts are paused.", obj()],
  ["markets.alerts.pause", "Pause or resume every Markets alert (paused defaults to true).", obj({ paused: bool("true pauses, false resumes.") }), "m"],
  ["markets.open", "Open Markets at a coin in the app.", obj({ coin: str("Coin symbol.") }, ["coin"]), "m"],
  ["automations.list", "Automations in this project: name, schedule, enabled, next and last run.", obj()],
  ["automations.run", "Run an automation now; it starts a session in the app. Owner-approved: follows the app-access policy.", obj({ id: str("Automation id from automations.list.") }, ["id"]), "m"],
  ["automations.setEnabled", "Enable or pause an automation's schedule.", obj({ id: str("Automation id."), enabled: bool("true enables, false pauses.") }, ["id", "enabled"]), "m"],
  ["views.open", "Open an app view (search, inbox, notes, automations, markets) as a tab.", obj({ view: str("View name.", { enum: ["search", "inbox", "notes", "automations", "markets"] }) }, ["view"]), "m"],
  ["menubar.get", "Menu bar settings: whether it is on, its items, title item and ticker coins.", obj()],
  ["artifacts.list", "Saved artifact titles (Ante agent or habit only).", obj({ kind: str("Artifact kind."), limit: int("Max."), offset: int("Offset.") })],
  ["artifacts.read", "Full content of one artifact.", obj({ id: str("Artifact id.") }, ["id"])],
  [
    "artifacts.write",
    'Save a Markdown document artifact and attach its card to the chat; revise with id. Only kind "document".',
    obj({ id: str("Existing artifact id."), kind: str("document.", { enum: ["document"] }), title: str("Title."), summary: str("One line."), body: str("Complete Markdown.") }),
    "m",
  ],
  ["soul.read", "The Ante agent's current SOUL.md text and hash (agent conversation only).", obj()],
  ["soul.update", "Replace SOUL.md; only when the user asks. Read first and pass expectedHash.", obj({ text: str("Complete Markdown."), expectedHash: str("Hash from soul.read.") }, ["text", "expectedHash"]), "m"],
  ["memory.read", "MEMORY.md and topic names, or one topic (Ante agent only).", obj({ topic: str("Topic name.") })],
  ["memory.search", "Memory entries sharing words with query, best first.", obj({ query: str("Words to match."), since: str("A date or span such as 24h, 7d, 2w.") })],
  ["memory.add", "Add a dated memory entry to MEMORY.md or a topic.", obj({ fact: str("The fact."), topic: str("Topic file."), until: str("Expiry date.") }, ["fact"]), "m"],
  ["memory.replace", "Strike the one entry containing find through and add fact.", obj({ find: str("Text of the old entry."), fact: str("Replacement."), topic: str("Topic file."), until: str("Expiry date.") }, ["find", "fact"]), "m"],
  ["memory.remove", "Delete the one memory entry containing find.", obj({ find: str("Text of the entry."), topic: str("Topic file.") }, ["find"]), "d"],
  ["chief.memory.read", "The chief Ante's own memory, kept apart from every other Ante's and the workspace memory (chief only).", obj({ topic: str("Topic name.") })],
  ["chief.memory.search", "Chief memory entries sharing words with query, best first (chief only).", obj({ query: str("Words to match."), since: str("A date or span such as 24h, 7d, 2w.") })],
  ["chief.memory.add", "Add a dated entry to the chief's own memory (chief only).", obj({ fact: str("The fact."), topic: str("Topic file."), until: str("Expiry date.") }, ["fact"]), "m"],
  ["chief.memory.replace", "Strike the one chief-memory entry containing find through and add fact (chief only).", obj({ find: str("Text of the old entry."), fact: str("Replacement."), topic: str("Topic file."), until: str("Expiry date.") }, ["find", "fact"]), "m"],
  ["chief.memory.remove", "Delete the one chief-memory entry containing find (chief only).", obj({ find: str("Text of the entry."), topic: str("Topic file.") }, ["find"]), "d"],
  ["antes.list", "Every Ante with id, name, projects, identity, provider defaults and archived flag (chief only).", obj()],
  ["antes.read", "One Ante's soul, soul hash, habits, identity and provider defaults (chief only).", obj({ id: str("Ante id from antes.list.") }, ["id"])],
  ["antes.create", "Create an Ante with a name, soul, opaque identity JSON and opaque provider defaults (chief only).", obj({ name: str("Name."), soul: str("SOUL.md text."), identity: { type: "object", description: "Opaque identity JSON." }, providerDefaults: { type: "object", description: "Opaque provider/model defaults." } }, ["name", "soul"]), "m"],
  ["antes.update", "Change an Ante. Name, identity and providerDefaults apply at once; soul (pass soulHash from antes.read) and habit ({op: add|update, ...}) are proposals the owner confirms (chief only).", obj({ id: str("Ante id."), name: str("New name."), identity: { type: "object", description: "Opaque identity JSON." }, providerDefaults: { type: "object", description: "Opaque provider/model defaults." }, soul: str("Complete new SOUL.md."), soulHash: str("Hash from antes.read."), habit: { type: "object", description: "{op: add|update, id?, name?, instructions?, schedule?, enabled?}." } }, ["id"]), "m"],
  ["antes.archive", "Archive an Ante. Never deletes anything (chief only).", obj({ id: str("Ante id.") }, ["id"]), "m"],
  ["antes.triage", "An Ante's state, recent sessions, failures and memory size (chief only).", obj({ id: str("Ante id.") }, ["id"])],
  ["attention.raise", "Raise an attention item that reaches the owner's phone (chief only).", obj({ kind: str("needs-you, finished, error or info.", { enum: ["needs-you", "finished", "error", "info"] }), title: str("Short, no secrets."), detail: str("Shown inside the app only."), anteId: str("Ante id."), sessionId: str("Session id."), projectId: str("Project id.") }, ["kind", "title"]), "m"],
  ["habits.list", "Your habits: what each does, next run, last result (Ante agent only).", obj()],
  ["habits.add", "Add a habit. Only after the user agreed to it in this chat.", obj({ name: str("Name."), instructions: str("What each run does."), schedule: SCHEDULE }, ["name", "instructions", "schedule"]), "m"],
  ["habits.update", "Change or pause a habit.", obj({ id: str("Habit id."), name: str("Name."), instructions: str("Instructions."), schedule: SCHEDULE, enabled: bool("Enable or pause.") }, ["id"]), "m"],
  ["habits.run", "Run a habit within a minute, to try it out.", obj({ id: str("Habit id.") }, ["id"]), "m"],
  ["habits.remove", "Delete a habit.", obj({ id: str("Habit id.") }, ["id"]), "d"],
  [
    "chat.card",
    "Post a card (pr, session, choices, habit) to the Ante agent's chat.",
    obj({
      type: str("Card type.", { enum: ["pr", "session", "choices", "habit"] }),
      repo: str("owner/repo (pr)."),
      number: int("PR number (pr)."),
      note: str("Short note."),
      sessionId: str("Session ID (session)."),
      options: strs("1-4 options (choices)."),
      name: str("Habit name (habit)."),
      instructions: str("Habit instructions (habit)."),
      schedule: SCHEDULE,
    }, ["type"]),
    "m",
  ],
  ["preview.open", "Show a page in the docked preview pane (http(s), or file: inside the session folder).", obj({ url: str("URL.") }, ["url"]), "m"],
  ["preview.state", "Preview pane url, title, loading, canGoBack, canGoForward.", obj()],
  ["preview.screenshot", "PNG of the preview pane saved inside the session folder; returns the path.", obj({ path: str("Project-relative output path.") }), "m"],
  ["preview.console", "Console output and uncaught errors of the current page since a cursor.", obj({ since: int("Previous next value."), limit: int("Max entries.") })],
];

export const BUILT_IN_CATALOG: readonly AppActionCatalogEntry[] = SPECS.map(
  ([name, summary, inputSchema, flags]) => ({
    name,
    summary,
    inputSchema,
    mutates: flags === "m" || flags === "d",
    destructive: flags === "d",
  }),
);

const sources = new Set<AppCatalogSource>();

/** Adds a dynamic source (plugin commands). Returns an unregister function. */
export function registerCatalogSource(source: AppCatalogSource): () => void {
  sources.add(source);
  return () => {
    sources.delete(source);
  };
}

export function catalogSources(): readonly AppCatalogSource[] {
  return [...sources];
}

/** Lets every source load what `appCatalog(context)` will list. */
export async function prepareAppCatalog(context: AppCatalogContext): Promise<void> {
  await Promise.all(
    [...sources].map((source) =>
      Promise.resolve()
        .then(() => source.prepare?.(context))
        .catch(() => undefined),
    ),
  );
}

/**
 * Built-ins plus every source; a source cannot shadow a built-in name.
 * `context` scopes sources to a caller's project; without it, the UI's.
 */
export function appCatalog(context?: AppCatalogContext): AppActionCatalogEntry[] {
  const seen = new Set(BUILT_IN_CATALOG.map((entry) => entry.name));
  const entries = [...BUILT_IN_CATALOG];
  for (const source of sources) {
    let listed: AppActionCatalogEntry[] = [];
    try {
      listed = source.list(context);
    } catch {
      continue;
    }
    for (const entry of listed) {
      if (seen.has(entry.name)) continue;
      seen.add(entry.name);
      entries.push(entry);
    }
  }
  return entries;
}
