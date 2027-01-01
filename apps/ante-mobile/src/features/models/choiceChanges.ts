import { isLive, leaseFor, onHostClosed, type HostLease } from "@/features/connection/hostWrites";
import { refusalCodeOf } from "@/features/connection/linkError";
import { reasonText, wasRefused } from "@/features/workspace/outcome";
import { CommandIdentityError, isOutcomeUnknown } from "@/features/workspace/pendingCommands";

/**
 * Model and permission changes to existing conversations, and the messages,
 * answers and resumes that wait for them. One small queue per paired desktop
 * and conversation, kept here rather than by a screen, so leaving one drops
 * nothing. Its rules:
 *
 * 1. Everything goes to the desktop in the order it was made: the changes, and
 *    what waits for them (`afterChanges`). Something sent waits for what was
 *    made before it; a change made after it goes after it, so it runs with
 *    what the screen showed when it was sent. An answer or a resume waits only
 *    for the changes made before it, not for a message still on its way.
 * 2. A new change replaces an older one of its kind that has not gone out yet,
 *    unless something waits between them.
 * 3. A change has its own command ID, kept only for its own retry. One that
 *    went out without an answer goes again under that ID before anything after
 *    it, so the desktop never applies it after a newer one. It goes again when
 *    something more is queued or flushed, not on its own; once at once if that
 *    happened while it was on its way.
 * 4. When the desktop can't tell what became of a change, or refuses its retry,
 *    it goes again under a fresh ID; if a newer change of its kind is queued,
 *    it is dropped and that one decides.
 * 5. A change refused at its first try is over: its pick goes back, unless a
 *    newer one replaced it.
 * 6. Something waiting goes only if every change ahead of it was made, or a
 *    later change of the failed one's kind ahead of it was. Otherwise it is not
 *    sent and says why. A change that fails while something waits on it raises
 *    no alert of its own: what waited tells it.
 * 8. Nothing waiting goes under a pairing that has been replaced.
 * 7. Nothing here is saved or put in the command ledger, so no record of a
 *    change outlives the app or holds a message back. A forgotten or newly
 *    paired desktop drops its queues unsent.
 */
export type ChangeKind = "model" | "access";

type Callbacks = {
  /** The desktop made it; `latest` when no newer change of its kind is queued. */
  onMade?: (latest: boolean) => void;
  /** Refused, and no newer change of its kind is queued. */
  onRefused: () => void;
  /** It failed while nothing waited on it. */
  onFailed: (reason: unknown, refused: boolean) => void;
};
type Change = Callbacks & {
  type: "change";
  kind: ChangeKind;
  send: (id: string) => Promise<void>;
  newId: () => string;
  id: string;
  /** Went out under `id` with no definite answer: it may have been made. */
  uncertain: boolean;
  /** On its way now. */
  sending: boolean;
  /** Its delay is over, or something waits for it. */
  ready: boolean;
  timer: ReturnType<typeof setTimeout> | null;
};
type Waiting = {
  type: "waiting";
  run: () => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  /** Changes ahead of it that failed, by kind, until a later one of that kind is made. */
  failed: Map<ChangeKind, { reason: unknown; refused: boolean }>;
  /** It waits for the changes ahead of it only, not for what else is on its way: an answer or a resume. */
  onlyChanges: boolean;
  /** On its way: it stays in the queue until it is done, so a change after it waits for it. */
  started: boolean;
};
type Queue = {
  lease: HostLease;
  items: (Change | Waiting)[];
  running: boolean;
  /** More was queued or flushed while a change was on its way. */
  wake: boolean;
};

const queues = new Map<string, Queue>();
const keyOf = (desktop: string, conversationId: string) => `${desktop}\n${conversationId}`;
const WHAT: Record<ChangeKind, string> = { model: "model", access: "permissions" };

function discard(key: string, queue: Queue) {
  if (queues.get(key) === queue) queues.delete(key);
  for (const item of queue.items) {
    if (item.type === "change") {
      if (item.timer) clearTimeout(item.timer);
    } else if (!item.started) {
      item.reject(new CommandIdentityError("The desktop was paired again, so nothing was sent. Try again.", "pairingChanged"));
    }
  }
  queue.items = [];
}
// A forgotten desktop gets nothing more, also not after pairing with it again.
onHostClosed((host) => {
  for (const [key, queue] of queues) if (key.startsWith(`${host}\n`)) discard(key, queue);
});

/** The conversation's queue under the desktop's current pairing; one from an earlier pairing is dropped. */
function queueFor(desktop: string | undefined, conversationId: string, create: boolean) {
  const lease = leaseFor(desktop);
  if (!desktop || !lease) return null;
  const key = keyOf(desktop, conversationId);
  let queue = queues.get(key);
  if (queue && queue.lease.epoch !== lease.epoch) {
    discard(key, queue);
    queue = undefined;
  }
  if (!queue && create) {
    queue = { lease, items: [], running: false, wake: false };
    queues.set(key, queue);
  }
  return queue ? { key, queue } : null;
}

const isLatest = (queue: Queue, change: Change) =>
  !queue.items.slice(queue.items.indexOf(change) + 1).some((item) => item.type === "change" && item.kind === change.kind);

function failWaiting(queue: Queue, change: Change, reason: unknown, refused: boolean) {
  for (const item of queue.items) if (item.type === "waiting") item.failed.set(change.kind, { reason, refused });
}

function notSent(kind: ChangeKind, { reason, refused }: { reason: unknown; refused: boolean }) {
  return new CommandIdentityError(
    refused
      ? `The ${WHAT[kind]} change was refused, so nothing was sent. ${reasonText(reason)}`
      : `The ${WHAT[kind]} change was not confirmed, so nothing was sent. Try again to send the change first.`,
    "changeNotMade",
  );
}

/** Starts what waits and may go now: the head, and after it every answer or resume up to the next change. */
function startWaiting(key: string, queue: Queue) {
  for (let index = 0; index < queue.items.length; index++) {
    const item = queue.items[index]!;
    if (item.type === "change") return;
    if (item.started || (index > 0 && !item.onlyChanges)) continue;
    const failure = [...item.failed].at(0);
    if (failure) {
      queue.items.splice(index--, 1);
      item.reject(notSent(failure[0], failure[1]));
      continue;
    }
    item.started = true;
    void new Promise((resolve) => resolve(item.run())).then(item.resolve, item.reject).finally(() => {
      queue.items.splice(queue.items.indexOf(item), 1);
      void pump(key, queue);
    });
  }
}

/** `wake`: a change was queued or the queue flushed, which sends one left unconfirmed again (rule 3). */
async function pump(key: string, queue: Queue, wake = false) {
  if (queue.running) {
    if (wake) queue.wake = true;
    return;
  }
  queue.running = true;
  try {
    while (queues.get(key) === queue && queue.items.length) {
      if (!isLive(queue.lease)) {
        discard(key, queue);
        return;
      }
      const head = queue.items[0]!;
      if (head.type === "waiting") {
        startWaiting(key, queue);
        // What still waits goes as what is on its way is done.
        if (queue.items[0]?.type === "waiting") return;
        continue;
      }
      if (!head.ready) return;
      head.sending = true;
      queue.wake = false;
      let failure: unknown = null;
      let failed = false;
      try {
        await head.send(head.id);
      } catch (reason) {
        failed = true;
        failure = reason;
      }
      head.sending = false;
      if (queues.get(key) !== queue) return;
      const latest = isLatest(queue, head);
      if (!failed) {
        queue.items.shift();
        for (const item of queue.items) if (item.type === "waiting") item.failed.delete(head.kind);
        head.onMade?.(latest);
        continue;
      }
      // Something waits for it, and tells its outcome.
      const awaited = queue.items.some((item) => item.type === "waiting");
      // A refusal code describes this attempt only: after an uncertain one it settles nothing.
      const coded = wasRefused(failure) || refusalCodeOf(failure) === "unavailable";
      if (coded && !head.uncertain) {
        queue.items.shift();
        failWaiting(queue, head, failure, true);
        if (latest) head.onRefused();
        if (latest && !awaited) head.onFailed(failure, true);
        continue;
      }
      failWaiting(queue, head, failure, false);
      if (coded || isOutcomeUnknown(failure)) {
        if (!latest) {
          queue.items.shift();
          continue;
        }
        head.id = head.newId();
        head.uncertain = false;
      } else {
        head.uncertain = true;
      }
      // Nothing after it may go before it: what waits is not sent.
      for (const item of queue.items.filter((entry) => entry.type === "waiting")) {
        queue.items.splice(queue.items.indexOf(item), 1);
        item.reject(notSent(head.kind, item.failed.get(head.kind)!));
      }
      if (!awaited) head.onFailed(failure, false);
      // Asked for again while it was on its way: once more now.
      if (queue.wake) continue;
      return;
    }
  } finally {
    queue.running = false;
    if (!queue.items.length && queues.get(key) === queue) queues.delete(key);
  }
}

/**
 * Queues a change, sent after `delayMs` (a slider's last step) or at once. It
 * replaces an older one of its kind that has not gone out (rule 2).
 */
export function queueChange(
  desktop: string | undefined,
  conversationId: string,
  kind: ChangeKind,
  send: (id: string) => Promise<void>,
  { delayMs = 0, newId, onMade, onRefused, onFailed }: Callbacks & { delayMs?: number; newId: () => string },
) {
  const found = queueFor(desktop, conversationId, true);
  if (!found) return;
  const { key, queue } = found;
  for (let index = queue.items.length - 1; index >= 0; index--) {
    const item = queue.items[index]!;
    if (item.type === "waiting") break;
    if (item.kind !== kind || item.sending || item.uncertain) continue;
    if (item.timer) clearTimeout(item.timer);
    queue.items.splice(index, 1);
  }
  const change: Change = {
    type: "change", kind, send, newId, id: newId(), uncertain: false, sending: false,
    ready: delayMs <= 0, timer: null, onMade, onRefused, onFailed,
  };
  queue.items.push(change);
  if (!change.ready)
    change.timer = setTimeout(() => {
      change.timer = null;
      change.ready = true;
      void pump(key, queue, true);
    }, delayMs);
  void pump(key, queue, true);
}

/** Whether a change of this kind is still queued: made, refused or dropped, it is not. */
export const isChanging = (desktop: string | undefined, conversationId: string, kind: ChangeKind) =>
  !!queueFor(desktop, conversationId, false)?.queue.items.some((item) => item.type === "change" && item.kind === kind);

function readyAll(queue: Queue) {
  for (const item of queue.items) {
    if (item.type !== "change") continue;
    if (item.timer) clearTimeout(item.timer);
    item.timer = null;
    item.ready = true;
  }
}

/** Sends a conversation's waiting changes now, as its screen goes. */
export function flushChanges(desktop: string | undefined, conversationId: string) {
  const found = queueFor(desktop, conversationId, false);
  if (!found) return;
  readyAll(found.queue);
  void pump(found.key, found.queue, true);
}

/**
 * Runs `run` once every change made before it has gone to the desktop, and
 * before any made after it (rule 1); `onlyChanges`, without waiting for what
 * else is on its way. Throws `changeNotMade`, having run nothing, if one ahead
 * of it was refused or not confirmed (rule 6).
 */
export function afterChanges<T>(
  desktop: string | undefined,
  conversationId: string,
  run: () => Promise<T>,
  { onlyChanges = false }: { onlyChanges?: boolean } = {},
): Promise<T> {
  const found = queueFor(desktop, conversationId, true);
  if (!found) return run();
  const { key, queue } = found;
  readyAll(queue);
  return new Promise<T>((resolve, reject) => {
    queue.items.push({
      type: "waiting", run, resolve: resolve as (value: unknown) => void, reject, failed: new Map(), onlyChanges, started: false,
    });
    void pump(key, queue);
  });
}

/** Waits for a conversation's changes, as something sent would. */
export const settleChanges = (desktop: string | undefined, conversationId: string) =>
  afterChanges(desktop, conversationId, async () => undefined);
