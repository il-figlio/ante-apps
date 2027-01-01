import { emit, listen, TauriEvent } from "@tauri-apps/api/event";
import { getAllWindows, getCurrentWindow } from "@tauri-apps/api/window";
import { useEffect, useMemo, useRef, useState } from "react";
import type { SessionSummary } from "../../../features/sessions/data/sessionStore";
import type { WaitingFor } from "../../../features/sessions/model/waitingFor";
import {
  isOpenInAnotherWindow,
  SESSION_CLAIMED_EVENT,
} from "../../../features/sessions/model/windowSessions";
import { useStableValue } from "../../../shared/hooks/useStableValue";
import { compareAttentionChats, type AttentionChat } from "./attentionChats";

/** A window's waiting and working chats, all of them each time. */
const ATTENTION_EVENT = "workspace_attention";
/** A window that opened asks the others for theirs. */
const ATTENTION_ASK_EVENT = "workspace_attention_ask";
export const ATTENTION_CHECK_MS = 30_000;

/** What another window is told of a chat. Never what the chat asks for: only that window shows it. */
export type SharedChat = Pick<AttentionChat, "openId" | "state" | "since"> &
  Pick<SessionSummary, "id" | "title" | "cwd" | "harness"> & {
    kind?: WaitingFor["kind"];
  };
type Announcement = { from: string; chats: SharedChat[] };

export type AttentionView = {
  /** What the other windows announced. */
  chats: readonly SharedChat[];
  /** The chats of this window that another one has, so its copy is old. */
  lost: ReadonlySet<string>;
};
const NOTHING: AttentionView = { chats: [], lost: new Set() };

export type AttentionBridge = {
  label: string;
  send: (event: string, payload: unknown) => Promise<void>;
  listen: (
    event: string,
    run: (payload: unknown) => void,
  ) => Promise<() => void>;
  /** The labels of the windows there are. */
  liveWindows: () => Promise<string[]>;
  isElsewhere: (sessionId: string) => Promise<boolean>;
};

export type AttentionExchange = {
  start: () => void;
  /** Call it with every change. Only what the others would see is sent. */
  announce: (chats: readonly AttentionChat[]) => void;
  check: () => void;
  /** Takes back what was announced. */
  withdraw: () => void;
  stop: () => void;
};

const share = ({ session, openId, state, since, waiting }: AttentionChat): SharedChat => ({
  id: session.id,
  openId,
  state,
  ...(waiting ? { kind: waiting.kind } : {}),
  since,
  title: session.title,
  cwd: session.cwd,
  harness: session.harness,
});

/**
 * Tells the other windows which chats wait or work here, and hears it from
 * them. A chat is announced only by the window that has it (`window_owner.rs`).
 */
export function createAttentionExchange(
  bridge: AttentionBridge,
  changed: (view: AttentionView) => void,
): AttentionExchange {
  const theirs = new Map<string, SharedChat[]>();
  let own: SharedChat[] = [];
  let ownKey = "[]";
  let lost: ReadonlySet<string> = new Set();
  let sent: string | undefined;
  let stopped = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  const unlisten: (() => void)[] = [];

  const show = () => {
    if (!stopped) changed({ chats: [...theirs.values()].flat(), lost });
  };

  // One at a time, so an older list never lands after a newer one.
  let last: Promise<void> = Promise.resolve();
  const publish = (again = false) => {
    last = last.then(async () => {
      if (stopped) return;
      const chats = own;
      const elsewhere = await Promise.all(
        chats.map((chat) => bridge.isElsewhere(chat.openId)),
      );
      if (stopped) return;
      const nowLost = new Set(
        chats.filter((_, i) => elsewhere[i]).map((chat) => chat.openId),
      );
      const differs =
        nowLost.size !== lost.size || [...nowLost].some((id) => !lost.has(id));
      lost = nowLost;
      if (differs) show();
      const held = chats.filter((chat) => !lost.has(chat.openId));
      const key = JSON.stringify(held);
      if (key === sent && !again) return;
      try {
        await bridge.send(ATTENTION_EVENT, { from: bridge.label, chats: held });
        sent = key;
      } catch {
        // The next check sends it.
        sent = undefined;
      }
    });
  };

  const check = async () => {
    if (sent === undefined) publish();
    if (!theirs.size) return;
    let live: string[];
    try {
      live = await bridge.liveWindows();
      if (!Array.isArray(live)) return;
    } catch {
      return;
    }
    const gone = [...theirs.keys()].filter((label) => !live.includes(label));
    for (const label of gone) theirs.delete(label);
    if (gone.length) show();
  };

  const heard = (payload: unknown) => {
    const { from, chats } = payload as Announcement;
    if (from === bridge.label || !Array.isArray(chats)) return;
    // The latest one last, though no two windows should have the same chat.
    theirs.delete(from);
    if (chats.length) theirs.set(from, chats);
    show();
    if (chats.some((chat) => own.some((mine) => mine.id === chat.id)))
      publish();
  };

  const withdraw = () => {
    sent = undefined;
    void bridge
      .send(ATTENTION_EVENT, { from: bridge.label, chats: [] })
      .catch(() => undefined);
  };

  return {
    start() {
      const subscribe = async (
        event: string,
        run: (payload: unknown) => void,
      ) => {
        const off = await bridge.listen(event, run);
        if (stopped) off();
        else unlisten.push(off);
      };
      void Promise.all([
        subscribe(ATTENTION_EVENT, heard),
        subscribe(ATTENTION_ASK_EVENT, (payload) => {
          if ((payload as { from: string }).from !== bridge.label)
            publish(true);
        }),
        subscribe(SESSION_CLAIMED_EVENT, () => {
          if (own.length) publish();
        }),
        subscribe(TauriEvent.WINDOW_DESTROYED, () => void check()),
      ])
        .then(async () => {
          if (!stopped)
            await bridge.send(ATTENTION_ASK_EVENT, { from: bridge.label });
        })
        .catch(() => undefined);
      // Even when there is none: a reload replaces what was announced before.
      publish();
      // For a window whose end was not heard.
      timer = setInterval(() => void check(), ATTENTION_CHECK_MS);
    },
    announce(chats) {
      const next = chats.map(share);
      const key = JSON.stringify(next);
      if (key === ownKey) return;
      own = next;
      ownKey = key;
      publish();
    },
    check: () => void check(),
    withdraw,
    stop() {
      stopped = true;
      clearInterval(timer);
      for (const off of unlisten) off();
      withdraw();
    },
  };
}

/** This window's chats and the others' in one order. A chat goes by the window that has it. */
export function withOtherWindows(
  mine: AttentionChat[],
  view: AttentionView,
  history: ReadonlyMap<string, SessionSummary>,
  antes: ReadonlyMap<string, string>,
): AttentionChat[] {
  if (!view.chats.length) return mine;
  const theirs = new Map(view.chats.map((chat) => [chat.id, chat]));
  const rows = new Map<string, AttentionChat>();
  for (const chat of mine)
    if (!(theirs.has(chat.session.id) && view.lost.has(chat.openId)))
      rows.set(chat.session.id, chat);
  for (const chat of theirs.values()) {
    if (rows.has(chat.id)) continue;
    const { id, title, cwd, harness, openId, state, since, kind } = chat;
    rows.set(id, {
      session: {
        ...(history.get(id) ?? {
          id,
          cwd,
          harness,
          model: "",
          runtimeMode: "supervised",
          createdAt: 0,
          updatedAt: since,
        }),
        title,
      },
      openId,
      state,
      since,
      ...(kind ? { waiting: { kind } } : {}),
      ...(antes.has(id) ? { ante: true } : {}),
      elsewhere: true,
    });
  }
  return [...rows.values()].sort(compareAttentionChats);
}

/** `chats` with those that wait or work in the other windows, which hear of these. */
export function useAttentionInAllWindows(
  chats: AttentionChat[],
  history: readonly SessionSummary[],
  antes: ReadonlyMap<string, string>,
): AttentionChat[] {
  const [view, setView] = useState(NOTHING);
  const exchange = useRef<AttentionExchange>(undefined);
  const latest = useRef(chats);
  latest.current = chats;
  useEffect(() => {
    const current = createAttentionExchange(
      {
        label: getCurrentWindow().label,
        send: (event, payload) => emit(event, payload),
        listen: (event, run) => listen(event, ({ payload }) => run(payload)),
        liveWindows: async () =>
          (await getAllWindows()).map((window) => window.label),
        isElsewhere: isOpenInAnotherWindow,
      },
      setView,
    );
    exchange.current = current;
    current.announce(latest.current);
    current.start();
    window.addEventListener("focus", current.check);
    window.addEventListener("pagehide", current.withdraw);
    return () => {
      window.removeEventListener("focus", current.check);
      window.removeEventListener("pagehide", current.withdraw);
      exchange.current = undefined;
      current.stop();
    };
  }, []);
  useEffect(() => exchange.current?.announce(chats), [chats]);
  const all = useMemo(
    () =>
      withOtherWindows(
        chats,
        view,
        new Map(history.map((entry) => [entry.id, entry])),
        antes,
      ),
    [chats, view, history, antes],
  );
  return useStableValue(all);
}
