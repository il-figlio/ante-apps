import { turnOutcome, type TurnState } from "./turnOutcome";
import type { Session } from "../../sessions/model/session";

/**
 * The window's half of `command.status`: what this desktop's conversation holds for a phone
 * command whose outcome the phone was told is unknown. The host adds its ledger's view and
 * the verdict (`mobile_access/ledger.rs` `reconcile_report`).
 *
 * A turn the phone started carries the command ID as its user block's `appRequestId`; a
 * message queued behind a running turn carries it as the queued message's `id`; a
 * `session.start` creates the session the host named from the command ID. Only booleans, ids
 * and a stage go back: never text.
 *
 * A saved user message, a created session or an accepted submission is a receipt, not proof
 * that the runtime ran it. `stage` is read from session state the desktop already keeps:
 *
 *  - `queued`: waiting in the session's queue behind the running turn.
 *  - `received`: in the transcript (or the session exists) with no sign the runtime started it:
 *    not busy, no `turnReady`, no output, no recorded ending.
 *  - `starting`: its turn is busy but the provider has neither accepted it nor produced output.
 *  - `running`: the provider accepted the turn (`turnReady`/`turnReadyAt`) or output exists.
 *  - `waiting_approval`: running and blocked on an undecided approval or a question.
 *  - `completed`: output exists and the turn's end was recorded (`durationMs`).
 *  - `failed` / `interrupted`: the turn's recorded ending (an error or interrupt notice).
 *  - `incomplete`: output exists but nothing is running and no end was recorded (a frontend or
 *    runtime restart mid-turn): it started, and how it ended is not known.
 *
 * `executed` is true only on execution evidence: output, or the provider accepting the turn.
 */
export type CommandStage = TurnState | "queued";

export type CommandEvidence =
  | { checked: false }
  | {
      checked: true;
      found: boolean;
      where: "turn" | "queued" | "session" | null;
      sessionId: string | null;
      busy: boolean;
      /** The conversation's newest user turn is this command's. */
      latestTurnIsThis: boolean;
      stage: CommandStage | null;
      executed: boolean;
    };

/** Where the turn holding the user block at `index` stands, from recorded session state only. */
export function turnEvidence(
  session: Pick<Session, "blocks" | "busy" | "turnReady" | "pendingQuestion" | "queuedMessages">,
  index: number,
): { stage: CommandStage; executed: boolean; latest: boolean } {
  const { stage, executed, latest } = turnOutcome(session, index);
  return { stage, executed, latest };
}

export async function commandEvidence(
  target: string,
  method: string,
  sessionIds: readonly string[],
  load: (id: string) => Session | undefined | null | Promise<Session | undefined | null>,
): Promise<CommandEvidence> {
  if (!target || !sessionIds.length) return { checked: false };
  let any: Session | undefined;
  for (const id of sessionIds) {
    const session = (await Promise.resolve(load(id)).catch(() => undefined)) ?? undefined;
    if (!session) continue;
    any ??= session;
    const users = session.blocks.filter((block) => block.role === "user");
    const latestTurnIsThis = users[users.length - 1]?.appRequestId === target;
    const base = { checked: true as const, sessionId: session.id, busy: !!session.busy, latestTurnIsThis };
    // The queue first: a queued message can also be shown as a pending user block.
    if (session.queuedMessages?.some((message) => message.id === target))
      return { ...base, found: true, where: "queued", stage: "queued", executed: false };
    const index = session.blocks.findIndex((block) => block.role === "user" && block.appRequestId === target);
    if (index >= 0) {
      const { stage, executed } = turnEvidence(session, index);
      return { ...base, found: true, where: "turn", stage, executed };
    }
    // The session a start would have created exists: the start was received; no turn shows it ran.
    if (method === "session.start")
      return { ...base, found: true, where: "session", stage: "received", executed: false };
  }
  // A start whose session does not exist left nothing; a send needs the conversation to look in.
  if (!any && method !== "session.start") return { checked: false };
  return {
    checked: true,
    found: false,
    where: null,
    sessionId: any?.id ?? null,
    busy: !!any?.busy,
    latestTurnIsThis: false,
    stage: null,
    executed: false,
  };
}
