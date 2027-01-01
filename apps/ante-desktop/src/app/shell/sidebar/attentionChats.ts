import { useMemo, useRef } from "react";
import { isRemoteProjectPath } from "../../../features/projects/model/recents";
import { summaryFromSession } from "../../../features/sessions/data/sessionHistory";
import type { SessionSummary } from "../../../features/sessions/data/sessionStore";
import type { Session } from "../../../features/sessions/model/session";
import {
  sessionWaitingFor,
  type WaitingFor,
} from "../../../features/sessions/model/waitingFor";
import { useStableValue } from "../../../shared/hooks/useStableValue";

/** A chat in any project that waits for the person or has a turn running. */
export type AttentionChat = {
  /** The row. A worker's lead stands for it. */
  session: SessionSummary;
  /** The chat to open: a waiting worker itself, which shows in its lead. */
  openId: string;
  state: "waiting" | "working";
  /** Since when, in epoch ms. Decides the order. */
  since: number;
  waiting?: WaitingFor;
  /** An Ante's own chat, under the Ante's name. */
  ante?: boolean;
  /** Another window has it and said so. */
  elsewhere?: boolean;
};

export type ClockChat = {
  id: string;
  /** What it waits for now. `at` is a time that is the same after a restart. */
  requests: readonly { key: string; at?: number }[];
  /** When its running turn began. */
  turnAt?: number;
};

export type AttentionClock = (
  /** The chats that wait or work. */
  chats: readonly ClockChat[],
  /** Every chat there is, so that a new request in one of them starts now. */
  known: Iterable<string>,
  now: number,
) => Map<string, { waiting?: number; working: number }>;

/**
 * Remembers since when each request waits, so a second question in a chat
 * starts anew. A chat first seen already waiting, as after a restart, goes by
 * the request's own time, which gives the same order again.
 */
export function createAttentionClock(): AttentionClock {
  let seen = new Set<string>();
  let waits = new Map<string, number>();
  let turns = new Map<string, number>();
  return (chats, known, now) => {
    const nextWaits = new Map<string, number>();
    const nextTurns = new Map<string, number>();
    const times = new Map<string, { waiting?: number; working: number }>();
    for (const chat of chats) {
      let waiting: number | undefined;
      for (const { key, at } of chat.requests) {
        const request = `${chat.id}\0${key}`;
        const since =
          waits.get(request) ?? (seen.has(chat.id) ? now : (at ?? 0));
        nextWaits.set(request, since);
        waiting = Math.min(waiting ?? since, since);
      }
      // Kept while the chat goes from working to waiting and back.
      const working = turns.get(chat.id) ?? chat.turnAt ?? now;
      nextTurns.set(chat.id, working);
      times.set(chat.id, { waiting, working });
    }
    seen = new Set(known);
    waits = nextWaits;
    turns = nextTurns;
    return times;
  };
}

const PLAN_WAITING: WaitingFor = {
  kind: "input",
  text: "The plan is ready for you to decide",
};

/** A finished plan that nothing was sent after waits to be built or changed. */
function waitingPlan(session: Session): string | undefined {
  if (session.busy || session.worktreeRemoved) return undefined;
  for (let i = session.blocks.length - 1; i >= 0; i--) {
    const block = session.blocks[i];
    if (block.role === "user" && !block.draft) return undefined;
    if (block.role !== "plan" || !block.text.trim()) continue;
    const status = block.orchestration?.status ?? block.plan?.status ?? "ready";
    return status === "ready" ? block.id : undefined;
  }
  return undefined;
}

type Waits = { keys: string[]; waiting: WaitingFor } | undefined;
// A session object is replaced when it changes, so only the one that streams is read again.
const waitsBySession = new WeakMap<Session, { waits: Waits }>();

function sessionWaits(session: Session): Waits {
  const known = waitsBySession.get(session);
  if (known) return known.waits;
  let waits: Waits;
  const waiting = sessionWaitingFor(session);
  if (waiting) {
    const question = session.pendingQuestion;
    waits = {
      waiting,
      keys: [
        ...(question ? [`question:${question.requestId}`] : []),
        ...session.blocks.flatMap((block) =>
          block.approval && !block.approval.decided
            ? [`approval:${block.id}:${block.approval.requestId}`]
            : [],
        ),
      ],
    };
  } else {
    const plan = waitingPlan(session);
    if (plan) waits = { waiting: PLAN_WAITING, keys: [`plan:${plan}`] };
  }
  waitsBySession.set(session, { waits });
  return waits;
}

function turnStartedAt(session: Session): number | undefined {
  for (let i = session.blocks.length - 1; i >= 0; i--) {
    const block = session.blocks[i];
    if (block.role === "user" && block.startedAt) return block.startedAt;
  }
  return undefined;
}

export function compareAttentionChats(
  a: AttentionChat,
  b: AttentionChat,
): number {
  if (a.state !== b.state) return a.state === "waiting" ? -1 : 1;
  return a.since - b.since || a.session.id.localeCompare(b.session.id);
}

/**
 * The chats this window has loaded that wait or work, longest first. An inbox
 * discussion has its own panel, a habit's hidden run asks in its Ante's chat,
 * and what a remote chat does only its host's list says.
 */
export function attentionChats(
  sessions: readonly Session[],
  history: ReadonlyMap<string, SessionSummary>,
  /** Names by the session id of an Ante's own chat. */
  antes: ReadonlyMap<string, string>,
  clock: AttentionClock,
  now: number,
): AttentionChat[] {
  const active: { session: Session; waits: Waits; clock: ClockChat }[] = [];
  for (const session of sessions) {
    if (session.inboxAsk || session.ephemeral) continue;
    const waits = sessionWaits(session);
    if (!waits && !session.busy) continue;
    if (isRemoteProjectPath(session.cwd)) continue;
    const stored = history.get(session.id);
    // Archived with its plan undecided: that was the decision.
    if (waits?.waiting === PLAN_WAITING && stored?.archived) continue;
    const turnAt = turnStartedAt(session);
    const at = turnAt ?? stored?.updatedAt;
    active.push({
      session,
      waits,
      clock: {
        id: session.id,
        requests: waits?.keys.map((key) => ({ key, at })) ?? [],
        turnAt,
      },
    });
  }
  const times = clock(
    active.map((entry) => entry.clock),
    sessions.map((session) => session.id),
    now,
  );
  const rows = new Map<string, AttentionChat>();
  for (const { session, waits } of active) {
    const id = session.orchestrationLeadId ?? session.id;
    const time = times.get(session.id)!;
    const since = time.waiting ?? time.working;
    const state = waits ? "waiting" : "working";
    const row = rows.get(id);
    // Waiting before working, then what began first.
    if (
      row &&
      (row.state === state ? row.since <= since : row.state === "waiting")
    )
      continue;
    const own =
      id === session.id
        ? session
        : (sessions.find((entry) => entry.id === id) ?? undefined);
    const stored = history.get(id);
    const ante = antes.get(id);
    const title = ante ?? own?.title ?? stored?.title ?? session.title;
    rows.set(id, {
      session: {
        ...(stored ?? {
          ...summaryFromSession(own ?? session),
          id,
          orchestrationLeadId: undefined,
          createdAt: 0,
          updatedAt: time.working,
        }),
        title,
      },
      openId: waits ? session.id : id,
      state,
      since,
      ...(waits ? { waiting: waits.waiting } : {}),
      ...(ante ? { ante: true } : {}),
    });
  }
  return [...rows.values()].sort(compareAttentionChats);
}

/**
 * `attentionChats` for the window's chats. Runs with every streamed update, but
 * its result changes only when a chat starts, stops, asks or is answered.
 */
export function useAttentionChats(
  sessions: readonly Session[],
  history: readonly SessionSummary[],
  antes: ReadonlyMap<string, string>,
): AttentionChat[] {
  const clock = useRef<AttentionClock>(undefined);
  clock.current ??= createAttentionClock();
  const stored = useMemo(
    () => new Map(history.map((entry) => [entry.id, entry])),
    [history],
  );
  const chats = useMemo(
    () => attentionChats(sessions, stored, antes, clock.current!, Date.now()),
    [sessions, stored, antes],
  );
  return useStableValue(chats);
}

/** The order the list was last shown in, kept while the person has hold of it. */
export type ListOrder = {
  /** Another project, filter or search starts a new order. */
  key: string;
  chats: AttentionChat[];
  /** The project's own chats. */
  ids: string[];
};

/**
 * The order to show while `shown` is held: the same rows in the same places,
 * with what is known of them now. A new chat waits until the hold ends, except
 * `current`, the one that is open.
 */
export function holdListOrder(
  shown: ListOrder,
  next: ListOrder,
  current?: string,
): { order: ListOrder; differs: boolean } {
  if (shown.key !== next.key) return { order: next, differs: false };
  const latest = new Map(next.chats.map((chat) => [chat.session.id, chat]));
  const chats = shown.chats.map((chat) => {
    const now = latest.get(chat.session.id);
    return now ? { ...now, state: chat.state } : chat;
  });
  const there = new Set(next.ids);
  const ids = shown.ids.filter((id) => there.has(id));
  if (current && there.has(current) && !ids.includes(current))
    ids.unshift(current);
  const same = (a: readonly string[], b: readonly string[]) =>
    a.length === b.length && a.every((id, i) => id === b[i]);
  const place = (chat: AttentionChat) => `${chat.state}\0${chat.session.id}`;
  return {
    order: { key: shown.key, chats, ids },
    differs:
      !same(ids, next.ids) || !same(chats.map(place), next.chats.map(place)),
  };
}
