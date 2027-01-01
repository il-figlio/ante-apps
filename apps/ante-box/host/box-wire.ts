import { credentialRefusal } from "./auth/box-sign-in";

// The last check before a message reaches a provider. Ante announces the account and the
// permission mode it will really use; a saved default or an old session can differ from
// what the Host asked for, so the Host believes the announcement, not its own request.

const record = (value: unknown) =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/**
 * What one line from Ante announces: undefined for any other line, "" when a Box may run
 * the session, else why not. `chosen` is the account the Host asked for; without one, Ante's
 * own default runs.
 */
export function announcementRefusal(line: string, chosen?: string): string | undefined {
  if (!/"Session(?:Start|Updated)"/.test(line)) return;
  let event: Record<string, unknown> | undefined;
  try {
    event = record(record(JSON.parse(line))?.event);
  } catch {
    return;
  }
  const info = record(event?.SessionStart) ?? record(event?.SessionUpdated);
  if (!info) return;
  if (info.permission_mode !== "strict")
    return "This session does not ask before it acts, so a Box does not run it. Start a new chat.";
  const credential = record(info.provider)?.credential;
  const refusal = credentialRefusal(credential);
  if (refusal) return refusal;
  return chosen && credential !== chosen
    ? "Ante would have used another account than the one you chose, so nothing was sent. Choose the account again in Settings, Providers."
    : "";
}

/** The account (`oauth:NAME` or `secret:NAME`) that a line of the Host's asks Ante to use. */
export function chosenAccount(line: string): string | undefined {
  try {
    const op = record(record(JSON.parse(line))?.op);
    const session = record(op?.StartSession) ?? record(op?.ResumeSession) ?? record(op?.UpdateSession);
    return typeof session?.credential === "string" ? session.credential : undefined;
  } catch {
    return;
  }
}

/**
 * Every tool a Box lets Ante use. The first group reads without asking; Ante asks before each of
 * the second. In its strict mode, Ante 0.4.5 and 0.4.11 do not ask for what a helper agent
 * ("Agent") or an MCP tool does. So this names what is allowed, and a tool that a later Ante adds
 * stays off until someone has checked that it asks (host/box-check/full.sh).
 */
export const BOX_TOOLS = [
  "Read", "Glob", "Grep", "TodoWrite", "AskUser",
  "Bash", "Edit", "Write", "WebFetch", "WebSearch",
];

/** The line as a Box sends it: a session starts or resumes with exactly the tools above. */
export function boxOperation(line: string): string {
  let message: Record<string, unknown> | undefined;
  try {
    message = record(JSON.parse(line));
  } catch {
    return line;
  }
  const op = record(message?.op);
  const session = record(op?.StartSession) ?? record(op?.ResumeSession);
  if (!session) return line;
  const off = Array.isArray(session.exclude_tools) ? session.exclude_tools : [];
  const tools = BOX_TOOLS.filter((name) => !off.includes(name));
  // include_tools as well: left out, a project's own would be added.
  Object.assign(session, { tools, include_tools: tools, exclude_tools: [...new Set([...off, "Agent"])] });
  return JSON.stringify(message);
}

/** Watches the turns of one Ante process for a tool that is not on the list. */
export class ToolWatch {
  private readonly started = new Set<string>();

  /** The name of a tool that ran although it is not allowed. */
  ran(line: string): string | undefined {
    if (!/"Tool(?:Start|Update|End)"/.test(line)) return;
    let event: Record<string, unknown> | undefined;
    try {
      event = record(record(JSON.parse(line))?.event);
    } catch {
      return;
    }
    const start = record(event?.ToolStart), update = record(event?.ToolUpdate), end = record(event?.ToolEnd);
    if (start) {
      if (!BOX_TOOLS.includes(String(start.name))) return String(start.name ?? "a tool without a name");
      this.started.add(String(start.id));
    }
    // Progress of a call that never started on the list, as a helper agent's would be.
    if (update && !this.started.has(String(update.tool_use_id))) return "a tool that was not announced";
    // Refused calls end as failed without having started: "Tool not found".
    if (end && end.status !== "Failed" && !BOX_TOOLS.includes(String(end.tool_name))) return String(end.tool_name);
  }
}

/** Whether this line hands Ante something to work on. */
export const isInput = (line: string) => {
  try {
    const op = record(record(JSON.parse(line))?.op);
    return !!op && !("StartSession" in op) && !("ResumeSession" in op) && !("UpdateSession" in op);
  } catch {
    return true;
  }
};

/** The same refusal as Ante's own error line, which the session shows. */
export const refusalLine = (headline: string) =>
  JSON.stringify({ event: { Error: headline } });

/** What went wrong at the provider, in the Box's own words. */
function providerProblem(text: string): string {
  const is = (pattern: RegExp) => pattern.test(text);
  if (is(/\b429\b|rate.?limit|usage.?limit|quota|too many requests|credit balance/i))
    return "The provider's usage limit is reached, or the account has no credit left. Try again later.";
  if (is(/\b(?:401|403)\b|unauthori[sz]ed|authenticat|credential|api.?key|sign.?in|log.?in|oauth/i))
    return "The provider or Ante refused the account. Check it in Settings, Providers.";
  if (is(/context.{0,20}(?:length|window)|too long|maximum.{0,30}tokens/i))
    return "This conversation is too long for the model. Start a new chat.";
  if (is(/\b404\b|model.{0,80}(?:not found|not exist)/i))
    return "The provider does not offer this model to this account.";
  if (is(/\b5\d\d\b|overloaded|unavailable/i)) return "The provider has a problem right now. Try again later.";
  if (is(/time.?out|timed out|connect|network|\bdns\b/i))
    return "The Box could not reach the provider. Check its internet connection.";
  return "Ante or the provider reported an error.";
}

/**
 * The line without a provider's own error text, which can repeat part of a key or a request and
 * would be kept in the conversation. Every other line is returned as it is.
 */
export function withoutErrorText(line: string): string {
  if (!line.includes('"Error"')) return line;
  let event: Record<string, unknown> | undefined;
  try {
    event = record(record(JSON.parse(line))?.event);
  } catch {
    return line;
  }
  if (event && "Error" in event) return refusalLine(providerProblem(JSON.stringify(event.Error)));
  const end = record(event?.TurnEnd);
  const error = record(record(end?.status)?.Error);
  if (!event || !end || !error) return line;
  const kind = typeof error.kind === "string" && /^[a-z_]{1,40}$/i.test(error.kind) ? { kind: error.kind } : {};
  const status = { Error: { headline: providerProblem(JSON.stringify(error)), details: [], ...kind } };
  return JSON.stringify({ event: { TurnEnd: { ...end, status } } });
}

/** Ante's diagnostics may repeat a key or a request, so only their kind is passed on. */
export function diagnostic(line: string): string | undefined {
  if (/\b(?:debug|info)\b/i.test(line)) return;
  if (/\b(?:401|403|unauthori[sz]ed|authentication|credential|api key|sign in|log ?in)\b/i.test(line))
    return "Authentication failed: the provider or Ante refused the account. Check it in Settings.";
}
