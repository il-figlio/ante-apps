/**
 * In-app confirmation for agent app actions that persist across sessions or
 * reach outside the calling session's project.
 *
 * Every process an agent turn starts inherits the app token, so a script the
 * agent runs can call these actions as the agent. The user confirms each one
 * in Ante Desktop; a denial, no answer within {@link CONFIRM_TIMEOUT_MS}, or
 * no confirmation UI mounted refuses the call with a clear error. A habit run
 * has nobody watching, so it is refused at once instead of asking.
 */

/**
 * Must stay comfortably under the app CLI's request deadline
 * (`request_deadline` in src-tauri/src/control.rs, 30 s for app actions):
 * past that deadline the agent is told the app is busy and to retry, so a
 * later Allow would act on a call the agent already counts as failed.
 * `agentAppConfirm.test.ts` reads the Rust constant and checks the margin.
 */
export const CONFIRM_TIMEOUT_MS = 25_000;

/** A request that waited behind others and has less left than this when its turn comes cannot be read and answered. */
export const CONFIRM_MIN_MS = 5_000;

/** Longest detail the dialog shows; anything longer is refused, never cut. */
export const CONFIRM_DETAIL_MAX = 20_000;

export type AgentAppConfirmRequest = {
  id: string;
  sessionId: string;
  /** Title of the calling session, when known. */
  sessionTitle?: string;
  action: string;
  /** One line: what will happen if allowed. */
  summary: string;
  /** Optional longer text (the fact to remember, the target folder, …). */
  detail?: string;
  expiresAt: number;
};

export type AgentAppConfirmOutcome = "allowed" | "denied" | "timeout" | "unavailable";

export type AgentAppConfirmAsk = Omit<AgentAppConfirmRequest, "id" | "expiresAt">;

type Pending = AgentAppConfirmRequest & {
  settle: (outcome: AgentAppConfirmOutcome) => void;
};

type Listener = (pending: readonly AgentAppConfirmRequest[]) => void;

const pending = new Map<string, Pending>();
const listeners = new Set<Listener>();
let nextId = 1;

function snapshot(): AgentAppConfirmRequest[] {
  return [...pending.values()].map(
    ({ settle: _settle, ...request }) => request,
  );
}

function emit() {
  const list = snapshot();
  for (const listener of listeners) listener(list);
}

/**
 * Asks the user. Resolves "unavailable" at once when no confirmation UI is
 * mounted (nobody could answer), else waits up to {@link CONFIRM_TIMEOUT_MS}.
 * One Allow is for one call, so an identical one is asked about as well. A
 * retry under the same request id never comes here (`appReceipts.ts`).
 */
export function requestAgentAppConfirmation(
  ask: AgentAppConfirmAsk,
  timeoutMs = CONFIRM_TIMEOUT_MS,
): Promise<AgentAppConfirmOutcome> {
  if (listeners.size === 0) return Promise.resolve("unavailable");
  const id = `confirm-${nextId++}`;
  let settle!: (outcome: AgentAppConfirmOutcome) => void;
  const result = new Promise<AgentAppConfirmOutcome>((resolve) => {
    const timer = setTimeout(() => settle("timeout"), timeoutMs);
    settle = (outcome) => {
      if (!pending.delete(id)) return;
      clearTimeout(timer);
      resolve(outcome);
      const [next] = pending.values();
      // Refused as one nobody could be asked about, rather than shown and gone before Allow can be pressed.
      if (next && next.expiresAt - Date.now() < CONFIRM_MIN_MS) next.settle("unavailable");
      else emit();
    };
  });
  pending.set(id, { ...ask, id, expiresAt: Date.now() + timeoutMs, settle });
  emit();
  return result;
}

/** The user's answer from the confirmation UI. Unknown ids are ignored. */
export function answerAgentAppConfirmation(id: string, allowed: boolean): void {
  pending.get(id)?.settle(allowed ? "allowed" : "denied");
}

/** Subscribes the confirmation UI; it is called at once with the current list. */
export function subscribeAgentAppConfirmations(listener: Listener): () => void {
  listeners.add(listener);
  listener(snapshot());
  return () => {
    listeners.delete(listener);
    // Nobody left to answer: refuse what is still waiting.
    if (listeners.size === 0)
      for (const request of [...pending.values()]) request.settle("unavailable");
  };
}

export function agentAppConfirmationRefusal(
  action: string,
  outcome: Exclude<AgentAppConfirmOutcome, "allowed">,
): string {
  const why =
    outcome === "denied"
      ? "the user declined it"
      : outcome === "timeout"
        ? `nobody answered within ${CONFIRM_TIMEOUT_MS / 1000} seconds`
        : "Ante Desktop could not ask the user right now";
  return `${action} needs the user's confirmation in Ante Desktop, and was refused: ${why}. Do not retry on your own; tell the user what you wanted to do so they can do it or approve it.`;
}

/** A habit run (or other unattended caller) cannot wait for a dialog. */
export function agentAppUnattendedRefusal(action: string, summary: string): string {
  return `${action} needs approval: ${summary} This run is unattended, so nobody can approve it now. Ask the user in a chat, or the user can do it in the app.`;
}

/** Detail too long to show in full: refused rather than shown cut. */
export function agentAppDetailTooLong(action: string, length: number): string {
  return `${action} was refused: what it would change is ${length} characters, more than the ${CONFIRM_DETAIL_MAX} the confirmation dialog shows in full. Make a smaller change, or ask the user to make it in the app.`;
}

/** Test hook: drops every waiting request and listener. */
export function resetAgentAppConfirmations(): void {
  for (const request of [...pending.values()]) request.settle("unavailable");
  listeners.clear();
}
