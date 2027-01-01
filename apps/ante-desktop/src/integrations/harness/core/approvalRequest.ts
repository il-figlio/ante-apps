import { FROM_PATHS, plainName, REPLACED, TO_PATHS, WRITTEN } from "./pathNames";
import type { ApprovalToolRequest } from "../../../features/sessions/model/session";
import { extractShellCommand, isAgentToolName } from "./preview";
import { holdsRoundedNumber } from "./roundedNumber";
import { acpPaths, stated as statedPaths } from "./editPaths";

type Rec = Record<string, unknown>;
type Known = {
  tool?: string;
  kind?: string;
  /** Grok's own name for the tool, sent among the arguments. */
  variant?: string;
  args?: Rec;
  /** Messages about the call disagreed about `args`, so nobody can say which of them hold. */
  unsure?: boolean;
  /** The agent sent a diff beside the arguments: the call writes text, and the arguments may leave it out. */
  diff?: boolean;
  /** Every path any message about the call named. */
  paths?: string[];
};
/** What was shown. `tools` is set when the tool's name says what runs; then every argument counts too. */
type Asked = {
  args: string;
  /** The kinds it was shown as. Empty when none was known: one that comes later fills a gap. */
  kinds: Set<string>;
  /** What its kind and names say it does. Unset for a command, which says that itself. */
  acts?: Set<string>;
  /** The names it was shown with. */
  names: Set<string>;
  tools?: Set<string | undefined>;
  variant?: string;
  /** It was shown without any text to write, so a diff that comes later is news. */
  textless: boolean;
  changed: () => void;
};

const record = (value: unknown): Rec | undefined =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Rec)
    : undefined;
const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value : undefined;

const MAX_KNOWN = 512;
const QUERIES = ["query", "pattern", "glob_pattern", "glob", "regex", "search"];
const EDIT_LISTS = ["edits", "replacements"];

/** Whether the arguments hold the text that would be written, or for a cut, the text that goes. */
function writes(args: Rec): boolean {
  const some = (names: string[]) => names.some((name) => typeof args[name] === "string" && args[name] !== "");
  if (some(WRITTEN)) return true;
  // Replacing something with nothing. An empty `content` alone may be text the agent left out.
  if (some(REPLACED) && WRITTEN.some((name) => args[name] === "")) return true;
  return EDIT_LISTS.some((name) => {
    const list = args[name];
    return Array.isArray(list) && list.length > 0 && list.every((item) => !!record(item) && writes(item as Rec));
  });
}

const hasDiff = (content: unknown): boolean =>
  Array.isArray(content) && content.some((item) => text(record(item)?.type)?.toLowerCase() === "diff");

/** Agents send `rawInput` empty, or with the tool's name alone, before they know the arguments. */
const filled = (value: unknown): Rec | undefined => {
  const args = record(value);
  return args && Object.keys(args).some((name) => name !== "_toolName" && name !== "variant")
    ? args
    : undefined;
};

/** Hermes asks about an edit as `{ tool, arguments }`: the call itself, one level down. */
function unwrapped(tool: Rec): Rec {
  const raw = record(tool.rawInput);
  const args = record(raw?.arguments);
  return raw && args && text(raw.tool) && Object.keys(raw).length === 2
    ? { ...tool, name: raw.tool, rawInput: args }
    : tool;
}

function read(sent: Rec): Known {
  const tool = unwrapped(sent);
  const grok = record(record(tool._meta)?.["x.ai/tool"]);
  const raw = record(tool.rawInput) ?? record(tool.raw_input);
  const args =
    filled(tool.rawInput) ??
    filled(tool.raw_input) ??
    filled(tool.input) ??
    filled(grok?.input);
  // Arguments in a form that is not read (a JSON string, say) could be anything.
  const unread = [tool.rawInput, tool.raw_input, tool.input, grok?.input].some(
    (value) => !!value && !record(value) && (typeof value !== "string" || !!value.trim()),
  );
  return {
    unsure: !args && unread,
    diff: hasDiff(tool.content),
    paths: acpPaths(tool, [tool.rawInput, tool.raw_input, tool.input, grok?.input]),
    tool:
      text(raw?._toolName) ??
      text(tool.toolName) ??
      text(tool.tool_name) ??
      text(tool.name) ??
      text(grok?.name) ??
      text(raw?.variant),
    kind: text(tool.kind),
    variant: text(raw?.variant),
    args,
  };
}

/** A kind that says something: "other" is what agents send when they have none. */
const stated = (kind: string | undefined): string | undefined => {
  const name = kind?.toLowerCase();
  return name === "other" ? undefined : name;
};

/** What a tool's name says it does, so that `Read` and `read_file` are one thing and `Delete` another. */
function act(name: string | undefined): string | undefined {
  if (!name) return undefined;
  if (/delete|remove|unlink|trash|wipe|truncate|erase|destroy|purge|(^|_)rm(_|$)/i.test(name)) return "delete";
  if (/move|rename/i.test(name)) return "move";
  if (/write|edit|create|replace|patch|append|insert|update|modify/i.test(name)) return "edit";
  if (/exec|bash|shell|terminal|run_/i.test(name)) return "execute";
  if (/read|view|list|search|grep|glob|find|fetch/i.test(name)) return "look";
  return undefined;
}

/** How much harm hiding it would do. */
const WEIGHT: Record<string, number> = { look: 0, edit: 1, move: 1, delete: 2, execute: 2 };

/** Whether the word the owner would read hides another the agent or the app used for the same call. */
function contradicts(name: string | undefined, kinds: (string | undefined)[]): boolean {
  const acts = known(kinds.map((kind) => act(stated(kind))));
  const does = act(name);
  if (!name) return acts.size > 1;
  return !!does && [...acts].some((other) => WEIGHT[other] > WEIGHT[does]);
}

const known = (values: (string | undefined)[]) => new Set(values.filter((value) => value !== undefined));

/** Whether this update says the call is not the one that was shown. What it leaves out has not changed. */
function differs(now: Known, asked: Asked): boolean {
  const kind = stated(now.kind);
  const does = act(now.tool);
  return (
    !!now.unsure ||
    (!!now.diff && asked.textless) ||
    (!!now.args && fingerprint(now.args, asked) !== asked.args) ||
    otherVariant(asked.variant, now.variant) ||
    (!!asked.tools && !!now.tool && !asked.tools.has(now.tool)) ||
    (!!kind && asked.kinds.size > 0 && !asked.kinds.has(kind)) ||
    (!!does && !!asked.acts?.size && !asked.acts.has(does)) ||
    // A new name that says nothing we know cannot be taken for the one that was shown.
    (!!now.tool && !does && !!asked.acts && asked.names.size > 0 && !asked.names.has(now.tool))
  );
}

/** Whether the arguments say what this kind of call would do. */
function describes(kind: string | undefined, args: Rec): boolean {
  const has = (names: string[]) =>
    names.some((name) => text(args[name]) || Array.isArray(args[name]));
  const names = (paths: ReadonlySet<string>) => has(Object.keys(args).filter((name) => paths.has(plainName(name))));
  switch (kind) {
    case "execute":
      return !!extractShellCommand(args);
    case "edit":
      return names(FROM_PATHS) && writes(args);
    case "read":
    case "delete":
      return names(FROM_PATHS);
    case "move":
      return names(FROM_PATHS) && names(TO_PATHS);
    case "search":
      return has(QUERIES) || names(FROM_PATHS);
    case "fetch":
      return has(["url", "urls"]);
    default:
      return false;
  }
}

/**
 * The raw arguments behind ACP permission requests. A request may name only the
 * call id, because ACP sends the arguments with the earlier `tool_call` update.
 */
export class AcpToolInputs {
  private readonly known = new Map<string, Known>();
  private readonly asked = new Map<string, Asked[]>();

  observe(params: unknown): void {
    const update = record(record(params)?.update) ?? record(params);
    if (!update) return;
    const type = String(update.sessionUpdate ?? update.session_update ?? update.type ?? "");
    if (!type.startsWith("tool_call")) return;
    const tool = record(update.toolCall) ?? record(update.tool_call) ?? update;
    const id = callId(tool) ?? callId(update);
    if (!id) return;
    if (/^(completed|failed|cancell?ed)$/.test(String(update.status ?? tool.status ?? ""))) {
      this.known.delete(id);
      this.asked.delete(id);
      return;
    }
    const sent = { ...tool, ...update };
    const now = read(sent);
    const before = this.known.get(id);
    now.args = statedArgs(sent, before);
    const next = merge(before, now);
    this.known.delete(id);
    this.known.set(id, next);
    if (this.known.size > MAX_KNOWN)
      this.known.delete(this.known.keys().next().value!);
    this.recheck(id, now);
  }

  /** Every approval still open for this call that the new message no longer fits is refused. */
  private recheck(id: string, now: Known, unsure = false): void {
    const open = this.asked.get(id);
    if (!open) return;
    const stale = open.filter((asked) => unsure || differs(now, asked));
    const kept = open.filter((asked) => !stale.includes(asked));
    if (kept.length) this.asked.set(id, kept);
    else this.asked.delete(id);
    for (const asked of stale) asked.changed();
  }

  /** Every path the edit of a permission request names, or undefined when it does not say them all. */
  editPaths(params: unknown): string[] | undefined {
    const tool = requested(params);
    if (!tool) return undefined;
    const id = callId(tool) ?? callId(record(params));
    const call = merge(id ? this.known.get(id) : undefined, read(tool));
    return call.unsure ? undefined : statedPaths(call.paths ?? []);
  }

  /**
   * The call a permission request is about, or undefined when the agent did not
   * send enough to say what would run. The title never fills a gap.
   * `command` is the command the request itself names, when it names one.
   */
  request(
    params: unknown,
    options: {
      kind?: string;
      command?: string;
      /** The agent changed the call after asking: the answer to what was shown no longer fits it. */
      changed?: () => void;
    } = {},
  ): ApprovalToolRequest | undefined {
    const rec = record(params);
    const subject = record(rec?.subject);
    const tool = requested(params);
    if (!tool) return undefined;
    const id = callId(tool) ?? callId(rec) ?? callId(subject);
    const earlier = id ? this.known.get(id) : undefined;
    const command = options.command ?? text(subject?.command);
    const now = { ...read(tool), args: statedArgs(tool, earlier) };
    // The request names the command twice, and not the same one: which of them runs is anyone's guess.
    const own = now.args && extractShellCommand(now.args);
    if (command && own && own !== extractShellCommand({ command })) now.unsure = true;
    else if (command) now.args = { ...(now.args ?? earlier?.args), command };
    const call = merge(earlier, now);
    if (id) {
      this.known.set(id, call);
      // The agent asks again about a call that is still waiting for an answer.
      this.recheck(id, now, call.unsure);
    }
    if (call.unsure) return undefined;
    const kind = stated(options.kind) ?? stated(call.kind) ?? (command ? "execute" : call.kind?.toLowerCase());
    const args = call.args;
    if (!args || !filled(args) || holdsRoundedNumber(args)) return undefined;
    // Cursor names a delegated task and leaves its prompt out.
    if (call.tool && isAgentToolName(call.tool) && !text(args.prompt) && !text(args.task)) return undefined;
    const whole = describes(kind, args);
    // A named tool of another kind (an MCP tool, say) is its name and arguments.
    if (!whole && (!call.tool || kind === "execute" || kind === "edit")) return undefined;
    // The agent showed a diff but its arguments hold no text: what it writes is missing from them.
    // A whole command or delete says what it does without one.
    const textless = !(whole && (kind === "execute" || kind === "delete")) && !writes(args);
    if (call.diff && textless) return undefined;
    // A command is shown itself, so its kind and name cannot hide what it does.
    if (!(whole && kind === "execute") && contradicts(call.tool, [earlier?.kind, call.kind, options.kind])) return undefined;
    if (id && options.changed) {
      const names = [earlier?.tool, call.tool];
      const kinds = known([stated(earlier?.kind), stated(call.kind)]);
      // The app's own word for the kind counts only when the agent gave none.
      if (!kinds.size && stated(kind)) kinds.add(kind!);
      const shown: Asked = {
        args: JSON.stringify(sorted(args)),
        kinds,
        acts: whole && kind !== "execute" ? known([...kinds, ...names].map(act)) : undefined,
        names: known(names),
        tools: whole ? undefined : new Set(names),
        variant: call.variant,
        textless,
        changed: options.changed,
      };
      this.asked.set(id, [...(this.asked.get(id) ?? []), shown]);
      if (this.asked.size > MAX_KNOWN) this.asked.delete(this.asked.keys().next().value!);
    }
    return { tool: call.tool ?? stated(call.kind) ?? kind!, args };
  }
}

function requested(params: unknown): Rec | undefined {
  const rec = record(params);
  const subject = record(rec?.subject);
  return record(rec?.toolCall) ?? record(rec?.tool_call) ?? record(subject?.toolCall) ?? subject ?? rec;
}

const NAMES = new Set(["_toolName", "variant"]);
/** Words about a command, edit or read, which an agent may fill in late without changing what runs. */
const REMARKS = new Set([...NAMES, "description", "explanation", "title"]);

const sorted = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(sorted)
    : record(value)
      ? Object.fromEntries(Object.entries(value as Rec).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, sorted(v)]))
      : value;

/** Whether a call's own arguments say what it does, going by its kind or else its name. */
function describesItself(call: Known, args: Rec): boolean {
  const does = act(call.tool);
  return describes(stated(call.kind) ?? (does === "look" ? "read" : does), args);
}

/**
 * The arguments this message states. An empty input after they were known says a named tool
 * has none; a command, edit or read cannot have none, so there it says nothing.
 */
function statedArgs(sent: Rec, before: Known | undefined): Rec | undefined {
  const tool = unwrapped(sent);
  const args = read(sent).args;
  const raw = record(tool.rawInput) ?? record(tool.raw_input);
  if (args || !raw || !before?.args || describesItself(before, before.args)) return args;
  return raw;
}

/** Whether `now` still says all of `before`: agents stream a call, so text and lists may grow. */
function extended(before: unknown, now: unknown): boolean {
  if (before === undefined || before === null) return true;
  if (typeof before === "string") return typeof now === "string" && now.startsWith(before);
  if (Array.isArray(before)) return Array.isArray(now) && before.every((item, i) => extended(item, now[i]));
  const fields = record(before);
  if (fields) return !!record(now) && Object.entries(fields).every(([name, value]) => extended(value, (now as Rec)[name]));
  return before === now;
}

/** `now`, with the remarks that were shown: equal to `shown` when no argument was changed, added or taken away. */
function fingerprint(now: Rec, shown: Asked): string {
  const before = JSON.parse(shown.args) as Rec;
  // To a tool known only by name, a title is an argument like any other.
  const ignored = shown.tools ? NAMES : REMARKS;
  const changes = Object.entries(now).filter(([name, value]) => value !== undefined && !ignored.has(name));
  const base = Object.fromEntries(Object.entries(before).filter(([name]) => ignored.has(name)));
  return JSON.stringify(sorted({ ...base, ...Object.fromEntries(changes) }));
}

/**
 * What is known of a call after one more message. If the message takes back or changes an argument
 * sent before, either set could be the one that runs (a `dry_run` that is gone, an `env` left out),
 * so neither may be shown as the call. The earlier set is kept: a message that says all of it again settles it.
 */
function merge(before: Known | undefined, now: Known): Known {
  const call: Known = {
    tool: now.tool ?? before?.tool,
    kind: now.kind ?? before?.kind,
    variant: now.variant ?? before?.variant,
    args: now.args ?? before?.args,
    diff: now.diff || before?.diff,
    paths: [...new Set([...(before?.paths ?? []), ...(now.paths ?? [])])],
  };
  // The same call under another tool's name: either could be the one that runs.
  if (otherVariant(before?.variant, now.variant)) return { ...call, args: before?.args ?? now.args, unsure: true };
  if (now.unsure) return { ...call, args: before?.args ?? now.args, unsure: true };
  if (!before?.args || !now.args) return { ...call, unsure: before?.unsure };
  const ignored = describesItself(call, before.args) ? REMARKS : NAMES;
  const kept = Object.entries(before.args).every(([name, value]) => ignored.has(name) || extended(value, now.args![name]));
  return kept ? { ...call, unsure: false } : { ...call, args: before.args, unsure: true };
}

const otherVariant = (before: string | undefined, now: string | undefined) =>
  !!before && !!now && before !== now;

function callId(rec: Rec | undefined): string | undefined {
  return text(rec?.toolCallId) ?? text(rec?.tool_call_id);
}
