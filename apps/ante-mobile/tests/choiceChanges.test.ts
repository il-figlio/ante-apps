import { afterEach, describe, expect, it, vi } from "vitest";

import { closeHost, openHost } from "@/features/connection/hostWrites";
import { LinkError } from "@/features/connection/linkError";
import { afterChanges, flushChanges, queueChange, settleChanges, type ChangeKind } from "@/features/models/choiceChanges";
import { CommandIdentityError } from "@/features/workspace/pendingCommands";

function deferred() {
  let resolve!: () => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<void>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}
const refusal = () => new LinkError("This session is busy", "desktop", "failed");
const timeout = () => new LinkError("timed out", "link", null);
let serial = 0;
const conversation = () => `conversation-${++serial}`;
let ids = 0;
const newId = () => `id-${++ids}`;
const settle = async () => {
  for (let index = 0; index < 30; index++) await Promise.resolve();
};

describe("model and permission changes on their way to the desktop", () => {
  afterEach(() => vi.useRealTimers());

  it("a send waiting on a slider's change sends it at once and waits for it", async () => {
    vi.useFakeTimers();
    const id = conversation();
    const answer = deferred();
    const send = vi.fn(() => answer.promise);
    queueChange("desktop", id, "model", send, { delayMs: 400, newId, onRefused: vi.fn(), onFailed: vi.fn() });
    let settled = false;
    const done = settleChanges("desktop", id).then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false);
    answer.resolve();
    await done;
    expect(settled).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("a refused change stops the send, rolls back once, and raises no second alert", async () => {
    const id = conversation();
    const onRefused = vi.fn();
    const onFailed = vi.fn();
    queueChange("desktop", id, "access", () => Promise.reject(refusal()), { newId, onRefused, onFailed });
    const failure = await settleChanges("desktop", id).catch((reason: unknown) => reason);
    expect(failure).toBeInstanceOf(CommandIdentityError);
    expect((failure as Error).message).toBe("The permissions change was refused, so nothing was sent. This session is busy");
    expect(onRefused).toHaveBeenCalledTimes(1);
    expect(onFailed).not.toHaveBeenCalled();
    // Refused, it is over: nothing holds the next send.
    await expect(settleChanges("desktop", id)).resolves.toBeUndefined();
  });

  it("an unconfirmed change stops the send and goes again, under its own ID, before the next one", async () => {
    const id = conversation();
    const onRefused = vi.fn();
    const send = vi.fn<(id: string) => Promise<void>>()
      .mockRejectedValueOnce(timeout())
      .mockResolvedValueOnce(undefined);
    queueChange("desktop", id, "model", send, { delayMs: 400, newId, onRefused, onFailed: vi.fn() });
    await expect(settleChanges("desktop", id)).rejects.toThrow(
      "The model change was not confirmed, so nothing was sent. Try again to send the change first.",
    );
    expect(onRefused).not.toHaveBeenCalled();
    await expect(settleChanges("desktop", id)).resolves.toBeUndefined();
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]![0]).toBe(send.mock.calls[0]![0]);
  });

  it("an older refusal does not undo or block a newer change that went through", async () => {
    const id = conversation();
    const older = deferred();
    const onOlderRefused = vi.fn();
    const onNewerRefused = vi.fn();
    const newer = vi.fn(() => Promise.resolve());
    queueChange("desktop", id, "access", () => older.promise, { newId, onRefused: onOlderRefused, onFailed: vi.fn() });
    queueChange("desktop", id, "access", newer, { newId, onRefused: onNewerRefused, onFailed: vi.fn() });
    // The newer one goes after the older one, so the desktop ends with the newer.
    await Promise.resolve();
    expect(newer).not.toHaveBeenCalled();
    older.reject(refusal());
    await expect(settleChanges("desktop", id)).resolves.toBeUndefined();
    expect(newer).toHaveBeenCalledTimes(1);
    expect(onOlderRefused).not.toHaveBeenCalled();
    expect(onNewerRefused).not.toHaveBeenCalled();
  });

  it("a screen that goes sends its waiting change at once and tells a failure", async () => {
    vi.useFakeTimers();
    const id = conversation();
    const onFailed = vi.fn();
    const send = vi.fn(() => Promise.reject(refusal()));
    queueChange("desktop", id, "model", send, { delayMs: 400, newId, onRefused: vi.fn(), onFailed });
    flushChanges("desktop", id);
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(1);
    expect(onFailed).toHaveBeenCalledWith(expect.any(LinkError), true);
  });

  it("keeps each desktop's changes apart", async () => {
    const id = conversation();
    const answer = deferred();
    queueChange("desktop", id, "model", () => answer.promise, { newId, onRefused: vi.fn(), onFailed: vi.fn() });
    await expect(settleChanges("another-desktop", id)).resolves.toBeUndefined();
    answer.resolve();
    await settleChanges("desktop", id);
  });

  // Finding 4: a debounced change replacing another lost the one still out before it.
  it("three quick model picks reach the desktop in order, so the last one stays", async () => {
    vi.useFakeTimers();
    const id = conversation();
    const desktop: string[] = [];
    const a = deferred();
    const send = (model: string, answer?: Promise<void>) => async () => {
      await answer;
      desktop.push(model);
    };
    queueChange("desktop", id, "model", send("A", a.promise), { delayMs: 400, newId, onRefused: vi.fn(), onFailed: vi.fn() });
    await vi.advanceTimersByTimeAsync(400);
    queueChange("desktop", id, "model", send("B"), { delayMs: 400, newId, onRefused: vi.fn(), onFailed: vi.fn() });
    queueChange("desktop", id, "model", send("C"), { delayMs: 400, newId, onRefused: vi.fn(), onFailed: vi.fn() });
    let sent = false;
    const message = afterChanges("desktop", id, async () => {
      sent = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(desktop).toEqual([]);
    expect(sent).toBe(false);
    a.resolve();
    await message;
    expect(desktop).toEqual(["A", "C"]);
    expect(sent).toBe(true);
  });

  // Finding 3: with both kinds out at once, a refusal could land after the send was let go.
  it("a refused change ahead of a message stops it, even when another change ahead of it then went through", async () => {
    const id = conversation();
    const model = deferred();
    const access = vi.fn(() => Promise.reject(new LinkError("Refused", "desktop", "refused")));
    queueChange("desktop", id, "model", () => model.promise, { newId, onRefused: vi.fn(), onFailed: vi.fn() });
    queueChange("desktop", id, "access", access, { newId, onRefused: vi.fn(), onFailed: vi.fn() });
    const run = vi.fn(async () => undefined);
    const message = afterChanges("desktop", id, run);
    await settle();
    // One at a time, in order: permissions wait for the model.
    expect(access).not.toHaveBeenCalled();
    model.resolve();
    await expect(message).rejects.toThrow("The permissions change was refused, so nothing was sent.");
    expect(run).not.toHaveBeenCalled();
  });

  it("a change made after a message is tapped goes after it, so it runs as the screen showed", async () => {
    const id = conversation();
    const model = deferred();
    const order: string[] = [];
    queueChange("desktop", id, "model", () => model.promise.then(() => void order.push("model")), {
      newId, onRefused: vi.fn(), onFailed: vi.fn(),
    });
    const message = afterChanges("desktop", id, async () => void order.push("message"));
    const access = vi.fn(async () => void order.push("access"));
    queueChange("desktop", id, "access", access, { newId, onRefused: vi.fn(), onFailed: vi.fn() });
    await settle();
    expect(access).not.toHaveBeenCalled();
    model.resolve();
    await message;
    await settle();
    expect(order).toEqual(["model", "message", "access"]);
  });

  it("a change whose answer was lost goes again before a newer one, so a late copy can't land after it", async () => {
    const id = conversation();
    let desktop = "m0";
    const late: (() => void)[] = [];
    const done = new Set<string>();
    // The first try reaches the desktop only after the phone stopped waiting for it.
    const send = (model: string) => vi.fn(async (commandId: string) => {
      if (done.has(commandId)) return;
      if (!late.length && model === "X" && !done.size) {
        // A known ID is only answered again, never applied again.
        late.push(() => {
          if (done.has(commandId)) return;
          desktop = model;
          done.add(commandId);
        });
        throw timeout();
      }
      desktop = model;
      done.add(commandId);
    });
    const x = send("X");
    queueChange("desktop", id, "model", x, { newId, onRefused: vi.fn(), onFailed: vi.fn() });
    await settle();
    const y = send("Y");
    queueChange("desktop", id, "model", y, { newId, onRefused: vi.fn(), onFailed: vi.fn() });
    await settle();
    late.shift()!();
    await settleChanges("desktop", id);
    expect(x).toHaveBeenCalledTimes(2);
    expect(desktop).toBe("Y");
  });

  // Finding 1: an older change's ID came back for a newer, equal one.
  it("gives each change its own ID, and an outcome the desktop can't tell a fresh one", async () => {
    const id = conversation();
    const seen: string[] = [];
    const send = vi.fn(async (commandId: string) => {
      seen.push(commandId);
      if (seen.length === 2) throw new Error("Outcome unknown: the desktop restarted");
    });
    queueChange("desktop", id, "access", send, { newId, onRefused: vi.fn(), onFailed: vi.fn() });
    await settleChanges("desktop", id);
    queueChange("desktop", id, "access", send, { newId, onRefused: vi.fn(), onFailed: vi.fn() });
    // Finding 8: not confirmed, the send is not made; the next try goes under a new ID.
    await expect(settleChanges("desktop", id)).rejects.toThrow("not confirmed");
    await settleChanges("desktop", id);
    expect(seen).toHaveLength(3);
    expect(new Set(seen).size).toBe(3);
  });

  it("a retry the desktop refuses goes again under a fresh ID, and a refusal of that one is final", async () => {
    const id = conversation();
    const seen: string[] = [];
    const onRefused = vi.fn();
    const send = vi.fn(async (commandId: string) => {
      seen.push(commandId);
      throw seen.length === 1 ? timeout() : new LinkError("Desktop is busy; try again", "desktop", "unavailable");
    });
    queueChange("desktop", id, "access", send, { newId, onRefused, onFailed: vi.fn() });
    await expect(settleChanges("desktop", id)).rejects.toThrow("not confirmed");
    await expect(settleChanges("desktop", id)).rejects.toThrow("not confirmed");
    // Finding 14: a first try refused as unavailable was not run at all.
    await expect(settleChanges("desktop", id)).rejects.toThrow("refused");
    expect(seen[1]).toBe(seen[0]);
    expect(seen[2]).not.toBe(seen[1]);
    expect(onRefused).toHaveBeenCalledTimes(1);
    await expect(settleChanges("desktop", id)).resolves.toBeUndefined();
  });

  // Finding 9: a change kept from an earlier pairing called that pairing's command.
  // Finding 7: an answer or a resume waited for a large upload ahead of it.
  it("an answer or a resume waits for the changes before it, not for a message being sent", async () => {
    const id = conversation();
    const upload = deferred();
    const order: string[] = [];
    const message = afterChanges("desktop", id, () => {
      order.push("message");
      return upload.promise;
    });
    const answer = afterChanges("desktop", id, async () => void order.push("answer"), { onlyChanges: true });
    const resume = afterChanges("desktop", id, async () => void order.push("resume"), { onlyChanges: true });
    await settle();
    expect(order).toEqual(["message", "answer", "resume"]);
    await Promise.all([answer, resume]);
    // A change made after them still waits for everything before it, the message too.
    const change = vi.fn(() => Promise.resolve());
    queueChange("desktop", id, "model", change, { newId, onRefused: vi.fn(), onFailed: vi.fn() });
    const later = afterChanges("desktop", id, async () => void order.push("later answer"), { onlyChanges: true });
    await settle();
    expect(change).not.toHaveBeenCalled();
    expect(order).toEqual(["message", "answer", "resume"]);
    upload.resolve();
    await message;
    await later;
    expect(change).toHaveBeenCalledTimes(1);
    expect(order.at(-1)).toBe("later answer");
  });

  // Finding 8: a change left behind a timed-out one sat idle, and its refusal was never told.
  it("goes on after a change times out while more was asked for, and tells a later refusal once", async () => {
    const id = conversation();
    const first = deferred();
    const a = vi.fn<(id: string) => Promise<void>>().mockReturnValueOnce(first.promise).mockResolvedValueOnce(undefined);
    const b = vi.fn(() => Promise.reject(refusal()));
    const onFailedA = vi.fn();
    const onFailedB = vi.fn();
    queueChange("desktop", id, "model", a, { newId, onRefused: vi.fn(), onFailed: onFailedA });
    queueChange("desktop", id, "access", b, { delayMs: 400, newId, onRefused: vi.fn(), onFailed: onFailedB });
    const message = afterChanges("desktop", id, async () => "sent").catch((reason: unknown) => reason);
    flushChanges("desktop", id);
    first.reject(timeout());
    expect(await message).toBeInstanceOf(CommandIdentityError);
    await settle();
    expect(a).toHaveBeenCalledTimes(2);
    expect(b).toHaveBeenCalledTimes(1);
    expect(onFailedB).toHaveBeenCalledTimes(1);
    expect(onFailedB).toHaveBeenCalledWith(expect.any(LinkError), true);
    // What waited told A's failure.
    expect(onFailedA).not.toHaveBeenCalled();
  });

  it("sends nothing that waited under a pairing that was replaced meanwhile", async () => {
    const id = conversation();
    openHost("repaired");
    const change = deferred();
    const run = vi.fn(async () => {});
    queueChange("repaired", id, "model", () => change.promise, { newId, onRefused: vi.fn(), onFailed: vi.fn() });
    const message = afterChanges("repaired", id, run).catch((reason: unknown) => reason);
    openHost("repaired");
    change.resolve();
    expect(await message).toMatchObject({ reason: "pairingChanged" });
    expect(run).not.toHaveBeenCalled();
  });

  it("drops a change kept from an earlier pairing of the same desktop, unsent", async () => {
    const id = conversation();
    openHost("paired");
    const old = vi.fn<(id: string) => Promise<void>>().mockRejectedValueOnce(timeout());
    queueChange("paired", id, "model", old, { newId, onRefused: vi.fn(), onFailed: vi.fn() });
    await settle();
    expect(old).toHaveBeenCalledTimes(1);
    openHost("paired");
    const run = vi.fn(async () => "sent");
    await expect(afterChanges("paired", id, run)).resolves.toBe("sent");
    expect(old).toHaveBeenCalledTimes(1);
    await closeHost("paired");
  });
});

/**
 * A desktop that applies absolute model and mode settings, replays a known
 * command ID's result without applying it again, and whose requests and
 * answers the test delivers, loses, refuses or answers "outcome unknown" in
 * any order. The phone's link side stops waiting (a timeout) on its own, but
 * never sends an ID again while that ID's exchange is still on the link.
 */
const RANK = { supervised: 0, "auto-accept-edits": 1, auto: 2 } as const;
type Mode = keyof typeof RANK;
type Request = {
  id: string;
  kind: ChangeKind;
  value: string;
  /** When it was picked: the desktop must apply each kind's picks in this order. */
  order: number;
  delivered: boolean;
  answer: { ok: true } | { ok: false; error: unknown } | null;
  settle: (error?: unknown) => void;
  timeOut: () => void;
  done: boolean;
};

function mulberry32(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("a seeded run of picks, answers and sends against a desktop that misbehaves", () => {
  it.each(Array.from({ length: 60 }, (_, index) => 1000 + index))("seed %i", async (seed) => {
    const random = mulberry32(seed);
    const choose = <T,>(items: readonly T[]) => items[Math.floor(random() * items.length)]!;
    const host = `fuzz-${seed}`;
    openHost(host);
    const id = "session";
    const state = { model: "m0", access: "auto" as Mode };
    const ledger = new Map<string, "done" | "unknown">();
    const network: Request[] = [];
    let wellBehaved = false;
    const sent = new Set<number>();
    const failures: string[] = [];

    const desktopProcess = (request: Request) => {
      request.delivered = true;
      const known = ledger.get(request.id);
      if (known === "done") request.answer = { ok: true };
      else if (known === "unknown") request.answer = { ok: false, error: new Error("Outcome unknown: the desktop restarted") };
      else {
        const fate = wellBehaved ? "ok" : choose(["ok", "ok", "ok", "refused", "unavailable", "restart"] as const);
        if (fate === "ok" || (fate === "restart" && random() < 0.5)) {
          if (request.order < applied[request.kind]) failures.push(`a ${request.kind} change landed after a newer one`);
          applied[request.kind] = request.order;
          if (request.kind === "model") state.model = request.value;
          else state.access = request.value as Mode;
        }
        if (fate === "ok") {
          ledger.set(request.id, "done");
          request.answer = { ok: true };
        } else if (fate === "restart") {
          ledger.set(request.id, "unknown");
          request.answer = { ok: false, error: new Error("Outcome unknown: the desktop restarted") };
        } else {
          request.answer = {
            ok: false,
            error: fate === "refused" ? new LinkError("Refused", "desktop", "refused") : new LinkError("Desktop is busy; try again", "desktop", "unavailable"),
          };
        }
      }
    };
    const onLink = new Set<string>();
    const applied: Record<ChangeKind, number> = { model: 0, access: 0 };
    let picked = 0;
    const configure = (kind: ChangeKind, value: string, order: number) => (commandId: string) => {
      if (onLink.has(commandId)) return Promise.reject(new Error("The change is still on its way to the desktop."));
      onLink.add(commandId);
      return new Promise<void>((resolve, reject) => {
        let answered = false;
        const request: Request = {
          id: commandId, kind, value, order, delivered: false, answer: null, done: false,
          // The link's exchange ends: with the desktop's answer, or lost.
          settle: (error) => {
            request.done = true;
            onLink.delete(commandId);
            if (answered) return;
            answered = true;
            if (error) reject(error);
            else if (request.answer?.ok) resolve();
            else reject(request.answer?.error ?? timeout());
          },
          // The phone stops waiting; the exchange goes on.
          timeOut: () => {
            if (answered) return;
            answered = true;
            reject(timeout());
          },
        };
        network.push(request);
      });
    };

    // What the screen shows: the latest pick still standing, else what the desktop's list says.
    const picks: Record<ChangeKind, { value: string } | null> = { model: null, access: null };
    // The last pick of each kind, and whether the desktop refused it.
    const last: Partial<Record<ChangeKind, { value: string; refused: boolean }>> = {};
    const shown = () => ({ model: picks.model?.value ?? state.model, access: (picks.access?.value ?? state.access) as Mode });
    const pick = (kind: ChangeKind, value: string) => {
      const entry = { value };
      picks[kind] = entry;
      const record = { value, refused: false };
      last[kind] = record;
      queueChange(host, id, kind, configure(kind, value, ++picked), {
        newId,
        onMade: (latest) => {
          if (latest && picks[kind] === entry) picks[kind] = null;
        },
        onRefused: () => {
          record.refused = true;
          if (picks[kind] === entry) picks[kind] = null;
        },
        onFailed: () => {},
      });
    };
    let messages = 0;
    // A message, or an answer, which waits for the changes before it only: either runs as the screen showed.
    const tap = (onlyChanges = false) => {
      const atTap = shown();
      const message = ++messages;
      return afterChanges(host, id, async () => {
        if (state.model !== atTap.model) failures.push(`message ${message} ran on ${state.model}, shown ${atTap.model}`);
        if (RANK[state.access] > RANK[atTap.access]) failures.push(`message ${message} ran at ${state.access}, shown ${atTap.access}`);
        if (sent.has(message)) failures.push(`message ${message} sent twice`);
        sent.add(message);
        // Something sent stays on its way a while; an answer behind it need not wait for it.
        if (!onlyChanges && random() < 0.5) await settle();
      }, { onlyChanges }).catch(() => undefined);
    };
    const open = () => network.filter((request) => !request.done);
    const step = () => {
      const move = random();
      const requests = open();
      if (move < 0.18) pick("model", choose(["m0", "m1", "m2"]));
      else if (move < 0.36) pick("access", choose(["supervised", "auto-accept-edits", "auto"]));
      else if (move < 0.44) void tap();
      else if (move < 0.5) void tap(true);
      else if (move < 0.56) flushChanges(host, id);
      else if (requests.length) {
        const request = choose(requests);
        const what = random();
        if (!request.delivered && what < 0.45) desktopProcess(request);
        else if (what < 0.7) request.settle();
        else if (what < 0.85) request.timeOut();
        // Lost on the link: a request not yet delivered never will be.
        else request.settle(timeout());
      }
    };

    for (let index = 0; index < 60; index++) {
      step();
      if (random() < 0.5) await settle();
    }
    await settle();
    // From here the desktop answers everything: a message can always be sent in the end.
    wellBehaved = true;
    const drain = async () => {
      for (let round = 0; round < 50 && open().length; round++) {
        for (const request of open()) {
          if (!request.delivered) desktopProcess(request);
          request.settle();
        }
        await settle();
      }
    };
    await drain();
    let lastSent = 0;
    for (let attempt = 0; attempt < 4 && !sent.has(lastSent); attempt++) {
      const done = tap();
      lastSent = messages;
      await settle();
      await drain();
      await done;
    }
    expect(failures).toEqual([]);
    expect(sent.has(lastSent)).toBe(true);
    // The desktop ends with the last pick of each kind, unless it refused that one.
    if (last.model && !last.model.refused) expect(state.model).toBe(last.model.value);
    if (last.access && !last.access.refused) expect(state.access).toBe(last.access.value);
    expect(shown()).toEqual(state);
    await closeHost(host);
  });
});
