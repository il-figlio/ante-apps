import { anteConversationId } from "@/features/connection/anteIdentity";
import { describe, expect, it } from "vitest";
import {
  CHECK_BEFORE_SENDING,
  CommandIdentityError,
  LEGACY_PENDING_KEY,
  LEGACY_UNKNOWN_KEY,
  MAX_UNRESOLVED,
  NOT_SAVED,
  TOO_MANY_UNRESOLVED,
  checkRefusedStep,
  isDefinitiveRefusal,
  commandIdentityKey,
  createCommandIdentity,
  isOutcomeUnknown,
  nextStep,
  reconcileAction,
  reconcilePending,
  runDurable,
  type CommandStatus,
  type PendingStore,
  proofOf,
} from "@/features/workspace/pendingCommands";
import { DESKTOP_REFUSAL_CODES, LinkError, linkErrorFrom } from "@/features/connection/linkError";
import { wasRefused } from "@/features/workspace/outcome";

/** A synthetic kv-store: one map shared by every "process", with switchable failures. */
function disk() {
  const map = new Map<string, string>();
  const faults = { write: false, read: false };
  const writes: string[] = [];
  const slot = (key: string): PendingStore => ({
    read: () => {
      if (faults.read) throw new Error("disk read failed");
      return map.get(key) ?? null;
    },
    write: (value) => {
      if (faults.write) throw new Error("SQLITE_FULL");
      writes.push(key);
      map.set(key, value);
    },
  });
  return { map, faults, writes, slot };
}
const ids = (prefix = "id") => {
  let n = 0;
  return () => `${prefix}-${++n}`;
};
const HOST_A = "fp-host-a";
const HOST_B = "fp-host-b";
const SIG = JSON.stringify(["conversation.send", { conversationId: "c1", text: "hello secret prompt", attachments: [{ data: "QkFTRTY0" }] }]);
const META = { method: "conversation.send", targetId: "c1" };
const open = (d: ReturnType<typeof disk>, host = HOST_A, make = ids(), now: () => number = () => 1_000) =>
  createCommandIdentity(d.slot(commandIdentityKey(host)), host, make, now);
const DAY = 24 * 60 * 60 * 1000;

describe("command identity: persistence before send", () => {
  it.each(["conversation.send", "session.start"])("only replays a stored %s within the original enrollment", async method => {
    const d = disk();
    const make = ids();
    const restore = (deviceId?: string) => createCommandIdentity(d.slot(commandIdentityKey(HOST_A)), HOST_A, make, Date.now, undefined, deviceId);
    const key = method === "session.start" ? "project:t" : "t";
    const meta = { method, targetId: "t" };
    const first = restore("a").begin("input", meta);
    expect(restore("a").begin("input", meta)).toBe(first);
    const replacement = restore("b");
    expect(replacement.blocks(key)).toBe(true);
    expect(replacement.pendingId("input")).toBeUndefined();
    const report = await reconcilePending(replacement, async () => status("notRun"));
    expect(report.asked).toBe(0);
    expect(replacement.blocks(key)).toBe(true);
    replacement.release(key);
    expect(restore("b").blocks(key)).toBe(false);
    expect(restore("b").begin("input", meta)).not.toBe(first);
    restore().begin("older", meta);
    expect(restore("b").blocks(key)).toBe(true);
  });

  it("writes the identity to storage before begin returns, without prompt or attachment content", () => {
    const d = disk();
    const id = open(d).begin(SIG, META);
    const raw = d.map.get(commandIdentityKey(HOST_A))!;
    expect(raw).toContain(id);
    expect(raw).not.toContain("hello");
    expect(raw).not.toContain("QkFTRTY0");
    const stored = JSON.parse(raw);
    expect(stored.host).toBe(HOST_A);
    expect(Object.values(stored.pending)[0]).toEqual({ id, method: "conversation.send", targetId: "c1", at: 1_000 });
  });
  it("write failure: throws an actionable error, returns no ID, so nothing can be sent", () => {
    const d = disk();
    const ledger = open(d);
    d.faults.write = true;
    const sent: string[] = [];
    const send = () => sent.push(ledger.begin(SIG, META));
    expect(send).toThrow(CommandIdentityError);
    expect(send).toThrow(NOT_SAVED);
    expect(sent).toEqual([]);
    expect(d.map.size).toBe(0);
  });
  it("unreadable storage refuses instead of starting empty", () => {
    const d = disk();
    d.faults.read = true;
    expect(() => open(d).begin(SIG, META)).toThrow(CommandIdentityError);
  });
  it("retry after a failed persistence must persist again: no in-memory entry is left behind", () => {
    const d = disk();
    const ledger = open(d);
    d.faults.write = true;
    expect(() => ledger.begin(SIG, META)).toThrow(NOT_SAVED);
    expect(ledger.size()).toBe(0);
    // Still failing: the second attempt is refused too, not handed a memory-only ID.
    expect(() => ledger.begin(SIG, META)).toThrow(NOT_SAVED);
    d.faults.write = false;
    const id = ledger.begin(SIG, META);
    expect(d.map.get(commandIdentityKey(HOST_A))).toContain(id);
    expect(open(d, HOST_A, () => "other").begin(SIG, META)).toBe(id);
  });
});

describe("command identity: durability", () => {
  it("app restart (storage reloaded) reuses the same ID and keeps the barrier", () => {
    const d = disk();
    const first = open(d).begin(SIG, META);
    expect(open(d, HOST_A, () => "fresh").begin(SIG, META)).toBe(first);
    const ledger = open(d);
    ledger.markUnknown("other", { requestId: "u-1", method: "conversation.send", conversationId: "c2" });
    const restarted = open(d);
    expect(restarted.blocks("c2")).toBe(true);
    expect(restarted.get("c2")?.requestId).toBe("u-1");
  });
  it("more than 24 hours elapsed (fake clock): pending and unknown records are kept", () => {
    const d = disk();
    let clock = 1_000;
    const now = () => clock;
    const id = open(d, HOST_A, ids(), now).begin(SIG, META);
    open(d, HOST_A, ids(), now).markUnknown("x", { requestId: "u-1", method: "session.start", projectId: "p1" });
    clock += 30 * DAY;
    const later = open(d, HOST_A, () => "fresh", now);
    expect(later.begin(SIG, META)).toBe(id);
    expect(later.blocks("project:p1")).toBe(true);
  });
  it("settles an answered command so a later identical message is a new one", () => {
    const d = disk();
    const ledger = open(d);
    const first = ledger.begin(SIG, META);
    ledger.settle(SIG, first);
    expect(open(d).size()).toBe(0);
    expect(ledger.begin(SIG, META)).not.toBe(first);
  });
  it("gives different input its own ID", () => {
    const ledger = open(disk());
    expect(ledger.begin(SIG, META)).not.toBe(ledger.begin(SIG.replace("hello", "bye"), META));
  });
});

describe("command identity: pending -> unknown transition is crash-safe", () => {
  it("the transition is a single write of a single key", () => {
    const d = disk();
    const ledger = open(d);
    ledger.begin(SIG, META);
    d.writes.length = 0;
    ledger.markUnknown(SIG, { requestId: "id-1", method: "conversation.send", conversationId: "c1" });
    expect(d.writes).toEqual([commandIdentityKey(HOST_A)]);
    const after = open(d);
    expect(after.size()).toBe(0);
    expect(after.blocks("c1")).toBe(true);
  });
  it("interrupted before the write lands: the pending identity survives (never neither)", () => {
    const d = disk();
    const id = open(d).begin(SIG, META);
    const ledger = open(d);
    d.faults.write = true; // the process dies at the write
    ledger.markUnknown(SIG, { requestId: id, method: "conversation.send", conversationId: "c1" });
    d.faults.write = false;
    const restarted = open(d, HOST_A, () => "fresh");
    expect(restarted.size() + Object.keys(restarted.all()).length).toBeGreaterThan(0);
    expect(restarted.begin(SIG, META)).toBe(id);
  });
  it("interrupted after the write: the unknown barrier exists and the pending is gone", () => {
    const d = disk();
    const id = open(d).begin(SIG, META);
    open(d).markUnknown(SIG, { requestId: id, method: "conversation.send", conversationId: "c1" });
    const restarted = open(d);
    expect(restarted.get("c1")?.requestId).toBe(id);
    expect(restarted.size()).toBe(0);
  });
  it("in this run the barrier holds even when the transition write failed", () => {
    const d = disk();
    const ledger = open(d);
    const id = ledger.begin(SIG, META);
    d.faults.write = true;
    ledger.markUnknown(SIG, { requestId: id, method: "conversation.send", conversationId: "c1" });
    expect(ledger.blocks("c1")).toBe(true);
  });
});

describe("command identity: capacity", () => {
  it("refuses new work with an actionable error instead of evicting unresolved identity", () => {
    const d = disk();
    const ledger = open(d);
    const first = ledger.begin("sig-0", META);
    for (let index = 1; index < MAX_UNRESOLVED; index++) ledger.begin(`sig-${index}`, META);
    expect(() => ledger.begin("one-more", META)).toThrow(TOO_MANY_UNRESOLVED);
    expect(() => ledger.begin("one-more", META)).toThrow(/check them first/);
    // Nothing was forgotten; a retry of existing work still gets its ID.
    expect(open(d).size()).toBe(MAX_UNRESOLVED);
    expect(open(d, HOST_A, () => "fresh").begin("sig-0", META)).toBe(first);
    // Settling one frees room.
    ledger.settle("sig-0", first);
    expect(() => ledger.begin("one-more", META)).not.toThrow();
  });
  it("compacts settled (released) unknown records to make room, never unreleased ones", () => {
    const d = disk();
    const ledger = open(d);
    for (let index = 0; index < MAX_UNRESOLVED; index++) {
      const requestId = ledger.begin(`sig-${index}`, META);
      ledger.markUnknown(`sig-${index}`, { requestId, method: "conversation.send", conversationId: `c${index}` });
    }
    expect(() => ledger.begin("new", META)).toThrow(TOO_MANY_UNRESOLVED);
    ledger.release("c3");
    expect(() => ledger.begin("new", META)).not.toThrow();
    const after = open(d);
    expect(after.get("c3")).toBeUndefined();
    expect(Object.keys(after.all())).toHaveLength(MAX_UNRESOLVED - 1);
    expect(after.blocks("c4")).toBe(true);
  });
});

describe("command identity: host isolation", () => {
  it("a record for host A never matches or blocks host B", () => {
    const d = disk();
    const a = open(d, HOST_A, ids("a"));
    const idA = a.begin(SIG, META);
    a.markUnknown("other", { requestId: "ra", method: "conversation.send", conversationId: "c1" });
    const b = open(d, HOST_B, ids("b"));
    expect(b.blocks("c1")).toBe(false);
    expect(b.get("c1")).toBeUndefined();
    expect(b.begin(SIG, META)).not.toBe(idA);
    // B's work does not disturb A's.
    expect(open(d, HOST_A).blocks("c1")).toBe(true);
    expect(open(d, HOST_A, () => "fresh").begin(SIG, META)).toBe(idA);
  });
  it("ignores a record whose stored host does not match its slot", () => {
    const d = disk();
    open(d, HOST_A).markUnknown("x", { requestId: "ra", method: "conversation.send", conversationId: "c1" });
    const foreign = createCommandIdentity(d.slot(commandIdentityKey(HOST_A)), HOST_B, ids());
    expect(foreign.blocks("c1")).toBe(false);
  });
  it("capacity is per host", () => {
    const d = disk();
    const a = open(d, HOST_A);
    for (let index = 0; index < MAX_UNRESOLVED; index++) a.begin(`sig-${index}`, META);
    expect(() => open(d, HOST_B).begin("sig-0", META)).not.toThrow();
  });
});

describe("command identity: version-1 migration", () => {
  it("adopts unhosted v1 records into the paired host, then removes the old keys", () => {
    const d = disk();
    d.map.set(LEGACY_PENDING_KEY, JSON.stringify({ k1: { id: "old-1", at: 1 } }));
    d.map.set(LEGACY_UNKNOWN_KEY, JSON.stringify({ c1: { requestId: "old-2", method: "conversation.send", conversationId: "c1", at: 1 } }));
    const legacy = { read: (key: string) => d.map.get(key) ?? null, remove: (key: string) => void d.map.delete(key) };
    const ledger = createCommandIdentity(d.slot(commandIdentityKey(HOST_A)), HOST_A, ids(), () => 1, legacy);
    expect(ledger.blocks("c1")).toBe(true);
    expect(ledger.size()).toBe(1);
    expect(d.map.has(LEGACY_PENDING_KEY)).toBe(false);
    expect(open(d).blocks("c1")).toBe(true);
  });
});

const status = (verdict: CommandStatus["verdict"], where: "turn" | "queued" | null = null): CommandStatus => ({
  requestId: "id-1",
  ledger: "unknown",
  inFlight: false,
  evidence: where ? { found: true, where, sessionId: "s1", busy: false, latestTurnIsThis: true } : null,
  verdict,
});

describe("unknown outcomes: several holds on one target (R4)", () => {
  it("a newer unknown outcome never overwrites an older unreleased hold; both IDs survive a restart", () => {
    const d = disk();
    const ledger = open(d, HOST_A, ids(), (() => { let t = 0; return () => ++t; })());
    const first = ledger.begin("a", META);
    const second = ledger.begin("b", META);
    ledger.markUnknown("a", { requestId: first, method: "conversation.send", conversationId: "c1" });
    ledger.markUnknown("b", { requestId: second, method: "conversation.send", conversationId: "c1" });
    const restarted = open(d);
    expect(restarted.holds("c1").map((h) => h.requestId)).toEqual([first, second]);
    expect(restarted.get("c1")?.requestId).toBe(first);
    expect(restarted.all().c1.requestId).toBe(first);
    expect(restarted.blocks("c1")).toBe(true);
    expect(restarted.unresolved()).toBe(2);
  });
  it("a later successful send drops only released holds; an unreleased one stays", () => {
    const d = disk();
    const ledger = open(d, HOST_A, ids(), (() => { let t = 0; return () => ++t; })());
    ledger.markUnknown("a", { requestId: "old", method: "conversation.send", conversationId: "c1" });
    ledger.release("c1", "old");
    ledger.markUnknown("b", { requestId: "new", method: "conversation.send", conversationId: "c1" });
    // What WorkspaceProvider.mutate does after a send to c1 succeeds.
    ledger.clearReleased("c1");
    const after = open(d);
    expect(after.holds("c1").map((h) => h.requestId)).toEqual(["new"]);
    expect(after.blocks("c1")).toBe(true);
  });
  it("release and clear touch only the named request ID; each hold must be checked or released", () => {
    const d = disk();
    const ledger = open(d, HOST_A, ids(), (() => { let t = 0; return () => ++t; })());
    ledger.markUnknown("a", { requestId: "r1", method: "conversation.send", conversationId: "c1" });
    ledger.markUnknown("b", { requestId: "r2", method: "conversation.send", conversationId: "c1" });
    ledger.markUnknown("c", { requestId: "r3", method: "conversation.send", conversationId: "c2" });
    ledger.clear("c1", "r1");
    expect(ledger.get("c1")?.requestId).toBe("r2");
    expect(ledger.blocks("c1")).toBe(true);
    ledger.release("c1", "r3"); // r3 is not a hold on c1: nothing changes
    expect(ledger.blocks("c2")).toBe(true);
    ledger.release("c1"); // the shown hold, r2
    expect(ledger.blocks("c1")).toBe(false);
    expect(open(d).get("c1")).toMatchObject({ requestId: "r2", released: true });
  });
  it("reads a ledger written keyed by target, keeping its hold", () => {
    const d = disk();
    d.map.set(commandIdentityKey(HOST_A), JSON.stringify({ v: 2, host: HOST_A, pending: {}, unknown: { c1: { requestId: "legacy", method: "conversation.send", conversationId: "c1", at: 5 } } }));
    const ledger = open(d);
    expect(ledger.get("c1")?.requestId).toBe("legacy");
    ledger.markUnknown("x", { requestId: "next", method: "conversation.send", conversationId: "c1" });
    expect(open(d).holds("c1").map((h) => h.requestId)).toEqual(["legacy", "next"]);
  });
  it("holds count toward the cap and are never evicted for new work", () => {
    const d = disk();
    const ledger = open(d);
    for (let index = 0; index < MAX_UNRESOLVED; index++) {
      const id = ledger.begin(`sig-${index}`, META);
      ledger.markUnknown(`sig-${index}`, { requestId: id, method: "conversation.send", conversationId: "c1" });
    }
    expect(ledger.holds("c1")).toHaveLength(MAX_UNRESOLVED);
    expect(() => ledger.begin("one more", META)).toThrow(TOO_MANY_UNRESOLVED);
    expect(open(d).holds("c1")).toHaveLength(MAX_UNRESOLVED);
  });
});

describe("unknown outcomes: check before sending again", () => {
  it("holds back only the conversation (or project) whose outcome is unknown", () => {
    const ledger = open(disk());
    ledger.markUnknown("x", { requestId: "id-1", method: "conversation.send", conversationId: "c1" });
    ledger.markUnknown("y", { requestId: "id-2", method: "session.start", projectId: "p1" });
    expect(ledger.blocks("c1")).toBe(true);
    expect(ledger.blocks("c2")).toBe(false);
    expect(ledger.blocks("project:p1")).toBe(true);
    expect(CHECK_BEFORE_SENDING).toMatch(/Check what happened/);
  });
  it("only a check that says it never started, or the user's own choice, releases the next send", () => {
    const d = disk();
    const ledger = open(d);
    ledger.markUnknown("x", { requestId: "id-1", method: "conversation.send", conversationId: "c1" });
    ledger.release("c1");
    expect(ledger.blocks("c1")).toBe(false);
    expect(open(d).blocks("c1")).toBe(false);
    ledger.clear("c1");
    expect(open(d).get("c1")).toBeUndefined();
  });
  it("maps each verdict to what the phone offers; only a finished run clears, only notRun or a failure frees a resend", () => {
    const at = (verdict: CommandStatus["verdict"], stage: CommandStatus["stage"], where: "turn" | "queued" | null = "turn") =>
      nextStep({ ...status(verdict, where), stage });
    expect(at("ran", "completed")).toMatchObject({ kind: "ran", sessionId: "s1" });
    // Queued work, starting, running and an approval wait all hold the next send.
    expect(at("inProgress", "queued", "queued")).toMatchObject({ kind: "wait", message: expect.stringMatching(/queued/) });
    expect(at("inProgress", "starting").kind).toBe("wait");
    expect(at("inProgress", "running").message).toMatch(/running/);
    expect(at("inProgress", "waiting_approval").message).toMatch(/approval/);
    expect(nextStep(status("inProgress")).kind).toBe("wait");
    // A transcript with only the user message, or a turn with no recorded end: only the desktop can say.
    expect(at("received", "received")).toMatchObject({ kind: "desktop", message: expect.stringMatching(/no sign it started/) });
    expect(at("received", "incomplete").message).toMatch(/no record of it finishing/);
    // A startup failure or an interruption is a confirmed ending.
    expect(at("failed", "failed").kind).toBe("sendAgain");
    expect(at("failed", "interrupted").message).toMatch(/interrupted/);
    expect(nextStep(status("notRun")).kind).toBe("sendAgain");
    expect(nextStep(status("noTrace")).kind).toBe("confirm");
    expect(nextStep(status("unknown")).kind).toBe("confirm");
    // An older desktop's "ran" (any record of the message) is not taken as proof it ran.
    expect(nextStep(status("ran", "turn")).kind).toBe("desktop");
    expect(nextStep(status("ran", "queued")).kind).toBe("desktop");
    for (const step of [at("received", "received"), at("inProgress", "running"), nextStep(status("ran", "turn"))])
      expect(step.message).not.toMatch(/\bran\b|finished/);
  });
  it("over the local network the check names the conversation and includes sandbox users", () => {
    const step = checkRefusedStep(new Error("requires Tailscale"), "Synthetic chat");
    expect(step).toMatchObject({ kind: "desktop" });
    expect(step?.message).toMatch(/Ante Desktop or Ante Box/);
    expect(step?.message).toContain('"Synthetic chat"');
    expect(checkRefusedStep(new Error("requires Tailscale"))?.message).toMatch(/this conversation/);
    expect(checkRefusedStep(new Error("Desktop is busy; try again"))).toBeNull();
  });
  it("recognises the desktop's outcome-unknown answer", () => {
    expect(isOutcomeUnknown(new Error("Outcome unknown: the desktop restarted"))).toBe(true);
    expect(isOutcomeUnknown(new Error("Desktop is busy"))).toBe(false);
    expect(isOutcomeUnknown("Outcome unknown")).toBe(false);
  });
});

// As the desktop answers (`reconcile_report`): a stage only with evidence it checked and found.
const answer = (verdict: string, stage: string | null = verdict === "ran" ? "completed" : verdict === "failed" ? "failed" : null, ledger = "dispatched"): CommandStatus =>
  ({ requestId: "x", ledger, inFlight: false, stage, verdict,
    evidence: stage ? { found: true, where: "turn", sessionId: null, busy: false, latestTurnIsThis: true, stage } : null } as unknown as CommandStatus);

describe("reconcile pending sends on (re)connect", () => {
  // Finding 6: what reconciliation proves is told, so its kept copy can go or be sent again.
  it("tells what each answer proves about sends and starts, and only those", async () => {
    const ledger = createCommandIdentity(disk().slot("host"), "host", ids(), () => 1, undefined, "device");
    const ran = ledger.begin("a", { method: "conversation.send", targetId: "c1" });
    const started = ledger.begin("b", { method: "session.start", targetId: "p1" });
    const notRun = ledger.begin("c", { method: "conversation.send", targetId: "c2" });
    const renamed = ledger.begin("d", { method: "session.rename", targetId: "c3" });
    const proofs: unknown[] = [];
    await reconcilePending(ledger, async ({ requestId }) => ({
      ...answer(requestId === notRun ? "notRun" : "ran", requestId === notRun ? null : "completed", "completed"), requestId,
    }), undefined, undefined, undefined, (command, proof) => proofs.push([command, proof]));
    expect(proofs).toEqual([
      [{ id: ran, conversationId: "c1" }, "arrived"], [{ id: started, projectId: "p1" }, "arrived"], [{ id: notRun, conversationId: "c2" }, "notRun"],
    ]);
    expect(JSON.stringify(proofs)).not.toContain(renamed);
  });

  describe.each(["session.start", "conversation.send"])("%s retry identity", (method) => {
    const params = method === "session.start" ? { projectId: "p1", prompt: "Hi" } : { conversationId: "c1", text: "Hi" };
    const target = params.projectId ?? params.conversationId;
    it.each(["ran", "unknown"])("ignores a delayed %s status after an identical new request", async (verdict) => {
      const d = disk();
      const make = ids();
      const ledger = open(d, HOST_A, make);
      // The synthetic host executes once per ID, even if its reply is lost.
      const executed = new Set<string>();
      const deliver = async (id: string) => {
        if (executed.has(id)) return id;
        executed.add(id);
        throw new Error("lost reply");
      };
      const send = (store = ledger) => runDurable(store, method, params, deliver, target);
      await expect(send()).rejects.toThrow("lost reply");
      let reply!: () => void;
      const checking = reconcilePending(ledger, ({ requestId }) => new Promise(resolve => {
        reply = () => resolve({ ...answer(verdict), requestId });
      }));
      await expect(send()).resolves.toBe("id-1");
      await expect(send()).rejects.toThrow("lost reply");
      reply();
      const report = await checking;
      await expect(send(open(d, HOST_A, make))).resolves.toBe("id-2");
      expect([...executed]).toEqual(["id-1", "id-2"]);
      expect(report).toMatchObject({ kept: 1, settled: 0, barriers: 0 });
      expect(open(d).unresolved()).toBe(0);
    });
    it("ignores an old successful send after status settled it first", async () => {
      const d = disk();
      const ledger = open(d);
      let finish!: () => void;
      const first = runDurable(ledger, method, params, () => new Promise<void>(resolve => { finish = resolve; }), target);
      await reconcilePending(ledger, async ({ requestId }) => ({ ...answer("ran"), requestId }));
      await expect(runDurable(ledger, method, params, async () => { throw new Error("lost"); }, target)).rejects.toThrow("lost");
      finish();
      await first;
      expect(open(d).pendingEntries().map(([, entry]) => entry.id)).toEqual(["id-2"]);
    });
  });
  const seed = (n = 1, method = "conversation.send") => {
    const d = disk();
    const ledger = open(d);
    for (let index = 0; index < n; index++)
      ledger.begin(`sig-${index}`, { method, targetId: method === "session.start" ? `p${index}` : `c${index}` });
    return { d, ledger };
  };
  it.each(["ran", "unknown"])("ignores %s for a different request ID", async verdict => {
    const { d, ledger } = seed();
    const before = d.map.get(commandIdentityKey(HOST_A));
    await reconcilePending(ledger, async () => ({ ...answer(verdict), requestId: "different" }));
    expect(d.map.get(commandIdentityKey(HOST_A))).toBe(before);
    expect(ledger.size()).toBe(1);
  });
  it.each([
    ["ran", "completed", "dispatched", "settle"],
    ["notRun", null, "dispatched", "settle"],
    ["failed", "failed", "completed", "settle"],
    ["failed", "interrupted", "completed", "settle"],
    ["inProgress", "queued", "dispatched", "keep"],
    ["inProgress", "starting", "dispatched", "keep"],
    ["inProgress", "running", "dispatched", "keep"],
    ["inProgress", "waiting_approval", "dispatched", "keep"],
    ["inProgress", null, "dispatched", "keep"],
    ["received", "received", "dispatched", "unknown"],
    ["received", "incomplete", "dispatched", "unknown"],
    ["ran", "incomplete", "dispatched", "unknown"],
    ["ran", null, "dispatched", "unknown"], // an older desktop's "ran": any record of the message
    ["ran", "completed", "expired", "unknown"],
    ["notRun", null, "expired", "unknown"],
    ["noTrace", null, "dispatched", "unknown"],
    ["unknown", null, "unknown", "unknown"],
    ["somethingNew", null, "dispatched", "unknown"],
  ])("maps verdict %s / stage %s / ledger %s to %s through one function", (verdict, stage, ledger, action) => {
    expect(reconcileAction(answer(verdict as string, stage, ledger as string))).toBe(action);
  });
  it("agrees with nextStep: settle only on ran/sendAgain, keep only on wait, else a barrier", () => {
    const cases: [string, string | null][] = [
      ["ran", "completed"], ["ran", null], ["inProgress", "running"], ["failed", "failed"], ["notRun", null],
      ["received", "received"], ["received", "incomplete"], ["noTrace", null], ["unknown", null],
    ];
    for (const [verdict, stage] of cases) {
      const status = answer(verdict, stage);
      const kind = nextStep(status).kind;
      const expected = kind === "ran" || kind === "sendAgain" ? "settle" : kind === "wait" ? "keep" : "unknown";
      expect(reconcileAction(status), `${verdict}/${stage}`).toBe(expected);
    }
  });
  it.each(["ran", "notRun", "failed"])("settles the record on %s", async (verdict) => {
    const { d, ledger } = seed();
    const report = await reconcilePending(ledger, async ({ requestId }) => ({ ...answer(verdict), requestId }));
    expect(report).toMatchObject({ asked: 1, settled: 1, barriers: 0 });
    expect(open(d).size()).toBe(0);
    expect(open(d).blocks("c0")).toBe(false);
  });
  it.each([["unknown", null], ["noTrace", null], ["received", "received"], ["ran", null]])("turns the record into an unknown barrier on %s (stage %s), in one write", async (verdict, stage) => {
    const { d, ledger } = seed();
    const id = ledger.pendingEntries()[0][1].id;
    d.writes.length = 0;
    const report = await reconcilePending(ledger, async ({ requestId }) => ({ ...answer(verdict as string, stage), requestId }));
    expect(report.barriers).toBe(1);
    expect(d.writes).toHaveLength(1);
    const after = open(d);
    expect(after.size()).toBe(0);
    expect(after.get("c0")).toMatchObject({ requestId: id, method: "conversation.send", conversationId: "c0" });
  });
  it("a session.start barrier is held per project", async () => {
    const { d, ledger } = seed(1, "session.start");
    await reconcilePending(ledger, async ({ requestId }) => ({ ...answer("noTrace"), requestId }));
    expect(open(d).blocks("project:p0")).toBe(true);
  });
  it("leaves the record pending while it is in progress", async () => {
    const { d, ledger } = seed();
    const report = await reconcilePending(ledger, async ({ requestId }) => ({ ...answer("inProgress"), requestId }));
    expect(report.kept).toBe(1);
    expect(open(d).size()).toBe(1);
  });
  it("asks with the original ID, method and target only, never input", async () => {
    const { ledger } = seed();
    const asked: object[] = [];
    await reconcilePending(ledger, async (params) => (asked.push(params), { ...answer("ran"), requestId: params.requestId }));
    expect(asked).toEqual([{ requestId: "id-1", method: "conversation.send", conversationId: "c0" }]);
  });
  it("settles a confirmed send even if a cancel in the same batch is unsupported", async () => {
    const { ledger } = seed();
    ledger.begin("cancel", { method: "session.cancel", targetId: "c0" });
    const result = await reconcilePending(ledger, async ({ method, requestId }) => {
      if (method === "session.cancel") throw new Error("Unsupported phone method");
      return { ...answer("ran"), requestId };
    });
    expect(result).toMatchObject({ settled: 1, unavailable: true });
    expect(ledger.pendingEntries().map(([, entry]) => entry.method)).toEqual(["session.cancel"]);
  });
  it("asks in bounded batches", async () => {
    const { ledger } = seed(20);
    let inFlight = 0;
    let peak = 0;
    await reconcilePending(ledger, async ({ requestId }) => {
      peak = Math.max(peak, ++inFlight);
      await Promise.resolve();
      inFlight--;
      return { ...answer("ran"), requestId };
    }, 8);
    expect(peak).toBe(8);
    expect(ledger.size()).toBe(0);
  });
  it("command.status unavailable (older desktop, lost link): records are left alone", async () => {
    const { d, ledger } = seed(10);
    const before = d.map.get(commandIdentityKey(HOST_A));
    const report = await reconcilePending(ledger, async () => {
      throw new Error("Unknown method command.status");
    }, 4);
    expect(report).toMatchObject({ unavailable: true, settled: 0, barriers: 0 });
    expect(d.map.get(commandIdentityKey(HOST_A))).toBe(before);
    expect(open(d).size()).toBe(10);
  });
  it("never overwrites an unresolved hold: the record becomes a second hold beside it", async () => {
    const { d, ledger } = seed();
    ledger.markUnknown("other", { requestId: "older", method: "conversation.send", conversationId: "c0" });
    const before = open(d).unresolved();
    await reconcilePending(ledger, async ({ requestId }) => ({ ...answer("unknown"), requestId }));
    const after = open(d);
    // The older hold is still the one shown (checked first); the reconciled one sits beside it.
    expect(after.get("c0")?.requestId).toBe("older");
    expect(after.holds("c0").map((h) => h.requestId)).toContain("older");
    expect(after.holds("c0").length).toBe(2);
    expect(after.size()).toBe(0);
    expect(after.unresolved()).toBe(before);
  });
  it.each(["session.rename", "session.archive", "session.configure", "session.cancel"])(
    "a non-send command (%s) with an unknown outcome stays pending (not all are safe to repeat)",
    async (method) => {
      const { d, ledger } = seed(1, method);
      const id = ledger.pendingEntries()[0][1].id;
      const report = await reconcilePending(ledger, async ({ requestId }) => ({ ...answer("unknown"), requestId }));
      expect(report).toMatchObject({ settled: 0, barriers: 0, kept: 1 });
      expect(open(d).size()).toBe(1);
      expect(open(d).blocks("c0")).toBe(false);
      // A retry reuses the ID, so the desktop can deduplicate it.
      expect(open(d, HOST_A, () => "fresh").begin("sig-0", { method, targetId: "c0" })).toBe(id);
    },
  );
  it("over the local network (tailscale_required) records are untouched and the notice is returned", async () => {
    const { d, ledger } = seed(3);
    const before = d.map.get(commandIdentityKey(HOST_A));
    const report = await reconcilePending(ledger, async () => {
      throw new Error("requires Tailscale");
    });
    expect(report).toMatchObject({ unavailable: true, settled: 0, barriers: 0 });
    expect(report.refused).toMatchObject({ kind: "desktop", message: expect.stringMatching(/Ante Desktop or Ante Box/) });
    expect(d.map.get(commandIdentityKey(HOST_A))).toBe(before);
  });
  it("records with no method or target (migrated v1) are not asked about and stay pending", async () => {
    const d = disk();
    d.map.set(LEGACY_PENDING_KEY, JSON.stringify({ k1: { id: "old-1", at: 1 } }));
    const legacy = { read: (key: string) => d.map.get(key) ?? null, remove: (key: string) => void d.map.delete(key) };
    const ledger = createCommandIdentity(d.slot(commandIdentityKey(HOST_A)), HOST_A, ids(), () => 1, legacy);
    let asked = 0;
    await reconcilePending(ledger, async () => (asked++, answer("ran")));
    expect(asked).toBe(0);
    expect(ledger.size()).toBe(1);
  });
  it("a full ledger is back under capacity after reconcile, and new work is accepted", async () => {
    const { d, ledger } = seed(MAX_UNRESOLVED);
    expect(() => ledger.begin("new", META)).toThrow(TOO_MANY_UNRESOLVED);
    let n = 0;
    // Mixed answers: a third ran, a third still running, a third unknown.
    await reconcilePending(ledger, async ({ requestId }) => ({ ...answer(["ran", "inProgress", "noTrace"][n++ % 3]), requestId }));
    const after = open(d);
    expect(after.unresolved()).toBeLessThan(MAX_UNRESOLVED);
    expect(after.unresolved()).toBe(MAX_UNRESOLVED - Math.ceil(MAX_UNRESOLVED / 3));
    expect(() => ledger.begin("new", META)).not.toThrow();
  });
});

describe("non-send records always clear (RC-F3)", () => {
  const nonSends = (n: number) => {
    const d = disk();
    const ledger = open(d);
    const methods = ["session.rename", "session.archive", "session.configure", "session.cancel", "session.answerQuestion", "session.resumeUsage"];
    for (let index = 0; index < n; index++) ledger.begin(`ns-${index}`, { method: methods[index % methods.length], targetId: `c${index}` });
    return { d, ledger };
  };
  it("128 unanswered non-sends refuse new work, and a reconcile that finds them completed clears them", async () => {
    const { d, ledger } = nonSends(MAX_UNRESOLVED);
    expect(() => ledger.begin("a send", META)).toThrow(TOO_MANY_UNRESOLVED);
    const report = await reconcilePending(ledger, async ({ requestId }) => ({ ...answer("unknown", null, "completed"), requestId }));
    expect(report.settled).toBe(MAX_UNRESOLVED);
    expect(open(d).unresolved()).toBe(0);
    expect(() => open(d).begin("a send", META)).not.toThrow();
  });
  it("128 non-sends the desktop cannot settle can be dismissed by the user; sends and holds stay", () => {
    const { d, ledger } = nonSends(MAX_UNRESOLVED - 2);
    ledger.begin("send", META);
    ledger.markUnknown("held", { requestId: "h", method: "conversation.send", conversationId: "c9" });
    expect(ledger.dismissNonSends()).toBe(MAX_UNRESOLVED - 2);
    const after = open(d);
    expect(after.size()).toBe(1);
    expect(after.blocks("c9")).toBe(true);
    expect(after.unresolved()).toBe(2);
  });
  it("a completed ledger entry settles a non-send but never a send (a send needs its turn's evidence)", () => {
    const completed = answer("unknown", null, "completed");
    expect(reconcileAction(completed, "session.rename")).toBe("settle");
    expect(reconcileAction(completed, "conversation.send")).toBe("unknown");
    expect(reconcileAction(completed, "session.start")).toBe("unknown");
  });
  it("only a desktop refusal code settles a record; transport errors, unknowns and untagged errors do not (N1)", () => {
    for (const code of DESKTOP_REFUSAL_CODES)
      expect(isDefinitiveRefusal(new LinkError("Session is no longer available", "desktop", code)), code).toBe(code !== "unavailable");
    // Before N1 these desktop messages settled by their text; untagged (an older desktop) they no longer do.
    for (const message of [
      "Session is no longer available",
      "That desktop window was closed; the request did not run.",
      "Desktop is busy; try again",
      "Outcome unknown: that desktop window was closed while it was handling this request.",
      "The desktop is still handling this request. Wait for it to finish.",
      "The desktop accepted this request but did not answer in time. It may still finish.",
      "Not confirmed: the desktop did not answer within 30 s.",
      "Desktop request timed out",
      "Native connection failed",
      "Cannot reach your desktop. Check that Ante Desktop is running and its remote address is reachable.",
      "Device revoked",
    ]) {
      expect(isDefinitiveRefusal(new Error(message)), message).toBe(false);
      expect(isDefinitiveRefusal(new LinkError(message, null, null)), message).toBe(false);
    }
    expect(isDefinitiveRefusal(new CommandIdentityError(NOT_SAVED, "notSaved"))).toBe(false);
    expect(isDefinitiveRefusal("text")).toBe(false);
  });
  it("every transport error string keeps the ID, however it arrives (N1 / RC2-F1 regression, probe.mts)", () => {
    const transport = [
      "timed out",
      "Timed out",
      "connection lost",
      "connection lost: timed out",
      "closed by peer: 0",
      "reset by peer",
      "closed",
      "stream reset by peer: error 0",
      "early eof",
      "sending stopped by peer: error 0",
      "The network connection was lost.",
      "Desktop request timed out",
      "Desktop is busy; try again",
    ];
    for (const message of transport) {
      // As the native module reports it: tagged as the link's own, or untagged (an older module).
      for (const response of [{ error: message, origin: "link" }, { error: message }, { error: message, origin: "link", code: "refused" }]) {
        const reason = linkErrorFrom(response);
        expect(isDefinitiveRefusal(reason), JSON.stringify(response)).toBe(false);
        const d = disk();
        const ledger = open(d);
        const id = ledger.begin("rename", { method: "session.rename", targetId: "c1" });
        expect(ledger.settleRefused("rename", id, reason)).toBe(false);
        expect(open(d).begin("rename", { method: "session.rename", targetId: "c1" }), message).toBe(id);
      }
    }
    // A desktop code with any other origin is ignored.
    expect(isDefinitiveRefusal(linkErrorFrom({ error: "x", code: "refused" }))).toBe(false);
    expect(isDefinitiveRefusal(linkErrorFrom({ error: "x", origin: "desktop", code: "ran" }))).toBe(false);
    expect(isDefinitiveRefusal(linkErrorFrom({ error: "x", origin: "desktop", code: "refused" }))).toBe(true);
  });
  it("128 refused non-sends settle on their desktop codes and never exhaust the store (RC-F3)", () => {
    const d = disk();
    const ledger = open(d);
    for (let index = 0; index < MAX_UNRESOLVED * 2; index++) {
      const id = ledger.begin(`ns-${index}`, { method: "session.rename", targetId: `c${index}` });
      expect(ledger.settleRefused(`ns-${index}`, id, new LinkError("Enter a title under 200 characters", "desktop", "invalid"))).toBe(true);
    }
    expect(open(d).unresolved()).toBe(0);
    expect(() => open(d).begin("a send", META)).not.toThrow();
  });
  it("`unavailable` after an uncertain attempt never settles: 128 such non-sends stay pending, then clear by reconcile or Dismiss (RC3-F1)", async () => {
    const d = disk();
    const ledger = open(d);
    for (let index = 0; index < MAX_UNRESOLVED; index++) {
      const id = ledger.begin(`ns-${index}`, { method: "session.rename", targetId: `c${index}` });
      ledger.markIndeterminate(`ns-${index}`, id);
      expect(ledger.settleRefused(`ns-${index}`, id, new LinkError("Mobile access disabled", "desktop", "unavailable"))).toBe(false);
    }
    expect(open(d).unresolved()).toBe(MAX_UNRESOLVED);
    expect(() => open(d).begin("a send", META)).toThrow(TOO_MANY_UNRESOLVED);
    // A later success settles one.
    const later = open(d);
    const id = later.begin("ns-0", { method: "session.rename", targetId: "c0" });
    later.settle("ns-0", id);
    expect(open(d).unresolved()).toBe(MAX_UNRESOLVED - 1);
    // Reconcile settles completed ones; Dismiss clears the rest.
    const half = open(d);
    let asked = 0;
    await reconcilePending(half, async ({ requestId }) => ({ ...answer("unknown", null, asked++ < 8 ? "completed" : "dispatched"), requestId }), 8);
    expect(open(d).unresolved()).toBeLessThan(MAX_UNRESOLVED - 1);
    expect(open(d).dismissNonSends()).toBeGreaterThan(0);
    expect(open(d).unresolved()).toBe(0);
  });
  it("M1 repro: a record loaded from storage (an app killed mid-send) is never settled by a refusal code", () => {
    const d = disk();
    // Run 1: A is sent; the app is killed before the reply.
    const id = open(d).begin(SIG, META);
    // Run 2: access is off or the desktop was downgraded; the resend is refused with a code.
    const run2 = open(d);
    for (const code of DESKTOP_REFUSAL_CODES)
      expect(run2.settleRefused(SIG, id, new LinkError("This phone needs a newer desktop", "desktop", code)), code).toBe(false);
    // Run 3: access is back; the resend reuses A's ID, so the desktop deduplicates it.
    expect(open(d).begin(SIG, META)).toBe(id);
    // Only success (or a check) settles it.
    const run3 = open(d);
    run3.settle(SIG, id);
    expect(open(d).size()).toBe(0);
  });
  it("a retry in the same run (begin returned an existing ID) is uncertain and persisted (RC3-F1)", () => {
    const d = disk();
    const ledger = open(d);
    const id = ledger.begin("rename", { method: "session.rename", targetId: "c1" });
    // A fresh first attempt may still settle on its own refusal...
    expect(ledger.begin("rename", { method: "session.rename", targetId: "c1" })).toBe(id);
    // ...but a retry may follow an attempt that ran.
    expect(ledger.settleRefused("rename", id, new LinkError("No", "desktop", "refused"))).toBe(false);
    expect(ledger.pendingEntries()[0][1].uncertain).toBe(true);
    expect(JSON.parse(d.map.get(commandIdentityKey(HOST_A))!).pending[Object.keys(JSON.parse(d.map.get(commandIdentityKey(HOST_A))!).pending)[0]].uncertain).toBe(true);
    // A first attempt in this run still settles on its code.
    const fresh = open(disk());
    const freshId = fresh.begin("x", { method: "session.rename", targetId: "c1" });
    expect(fresh.settleRefused("x", freshId, new LinkError("No", "desktop", "refused"))).toBe(true);
  });
  it("after an indeterminate attempt, a refusal of the retry never settles the ID (RC2-F1b)", () => {
    const d = disk();
    const ledger = open(d);
    const id = ledger.begin("cancel", { method: "session.cancel", targetId: "c1" });
    ledger.markIndeterminate("cancel", id);
    for (const code of DESKTOP_REFUSAL_CODES)
      expect(open(d).settleRefused("cancel", id, new LinkError("Desktop is busy; try again", "desktop", code))).toBe(false);
    expect(open(d).begin("cancel", { method: "session.cancel", targetId: "c1" })).toBe(id);
    // Success (or a check) still settles it.
    const later = open(d);
    later.settle("cancel", id);
    expect(open(d).size()).toBe(0);
  });
  it("Dismiss keeps records whose method is unknown (a migrated v1 record may be a send)", () => {
    const map = new Map<string, string>();
    const legacy = {
      read: (key: string) => map.get(key) ?? null,
      remove: (key: string) => void map.delete(key),
    };
    map.set(LEGACY_PENDING_KEY, JSON.stringify({ old: { id: "v1-id", at: 1 } }));
    const d = disk();
    const ledger = createCommandIdentity(d.slot(commandIdentityKey("host")), "host", () => "new", () => 5, legacy);
    ledger.begin("rename", { method: "session.rename" });
    expect(ledger.dismissNonSends()).toBe(1);
    expect(ledger.size()).toBe(1);
  });
});

describe("a git action keeps its ID across retries (N3)", () => {
  const params = { projectId: "p1", action: "commit", message: "Fix" };
  it.each(["project.gitAction", "session.cancel"])("requires dismissal before repeating %s under another enrollment", async method => {
    const d = disk();
    const make = ids();
    const restore = (id: string) => createCommandIdentity(d.slot(commandIdentityKey(HOST_A)), HOST_A, make, Date.now, undefined, id);
    const input = method === "project.gitAction" ? params : { conversationId: "c1" };
    const seen: string[] = [];
    const attempt = (device: string) => runDurable(restore(device), method, input, async id => {
      seen.push(id);
      throw new Error("Lost reply");
    }, "target");
    await expect(attempt("a")).rejects.toThrow("Lost reply");
    await expect(attempt("b")).rejects.toThrow(/dismiss/i);
    const replacement = restore("b");
    const report = await reconcilePending(replacement, async () => status("notRun"));
    expect(report.asked).toBe(0);
    expect(seen).toEqual(["id-1"]);
    expect(replacement.dismissNonSends()).toBe(1);
    await expect(attempt("b")).rejects.toThrow("Lost reply");
    expect(seen).toEqual(["id-1", "id-2"]);
  });

  it("a tap after a transport error or a still-running poll reuses the ID; success settles it", async () => {
    const d = disk();
    const ledger = open(d);
    const seen: string[] = [];
    await expect(runDurable(ledger, "project.gitAction", params, async (id) => {
      seen.push(id);
      throw new LinkError("connection lost: timed out", "link", null);
    })).rejects.toThrow("connection lost");
    await expect(runDurable(ledger, "project.gitAction", params, async (id) => {
      seen.push(id);
      throw new Error("The desktop is still working on it.");
    })).rejects.toThrow("still working");
    // A refusal of the retry does not drop it either: the first attempt may be running.
    await expect(runDurable(ledger, "project.gitAction", params, async (id) => {
      seen.push(id);
      throw new LinkError("Desktop is busy; try again", "desktop", "unavailable");
    })).rejects.toThrow("busy");
    await expect(runDurable(ledger, "project.gitAction", params, async (id) => (seen.push(id), { message: "done" }))).resolves.toEqual({ message: "done" });
    expect(new Set(seen).size).toBe(1);
    expect(open(d).size()).toBe(0);
    // The next commit is a new command.
    let next = "";
    await runDurable(ledger, "project.gitAction", params, async (id) => void (next = id));
    expect(next).not.toBe(seen[0]);
  });
  it("RC4-F1: a commit git rejected (coded failed, git's own message) settles, so the same commit can be retried", async () => {
    const d = disk();
    const ledger = open(d);
    const seen: string[] = [];
    await expect(runDurable(ledger, "project.gitAction", params, async (id) => {
      seen.push(id);
      throw new LinkError("nothing to commit, working tree clean", "desktop", "failed");
    })).rejects.toThrow("nothing to commit, working tree clean");
    expect(open(d).size()).toBe(0);
    await runDurable(ledger, "project.gitAction", params, async (id) => void seen.push(id));
    expect(new Set(seen).size).toBe(2);
  });
  // Finding 14: nothing before a first attempt could have run, so `unavailable` then is a refusal.
  it("a first attempt the desktop could not take (unavailable) settles, and is told as not done", async () => {
    const d = disk();
    const failure = await runDurable(open(d), "project.gitAction", params, async () => {
      throw new LinkError("Desktop is busy; try again", "desktop", "unavailable");
    }).catch((reason: unknown) => reason);
    expect(failure).toBeInstanceOf(CommandIdentityError);
    expect(failure).toMatchObject({ reason: "notRun", message: "Desktop is busy; try again" });
    expect(wasRefused(failure)).toBe(true);
    expect(open(d).size()).toBe(0);
  });
  it("a first attempt the desktop refused settles at once", async () => {
    const d = disk();
    await expect(runDurable(open(d), "project.gitAction", params, async () => {
      throw new LinkError("Pushing is refused from the phone", "desktop", "refused");
    })).rejects.toThrow("refused");
    expect(open(d).size()).toBe(0);
  });
});

it("takes the desktop's proof for an Ante's chat, which names the session underneath", () => {
  const found = (sessionId: string) => ({
    requestId: "r1", ledger: "completed", inFlight: false, verdict: "inProgress", stage: "running",
    evidence: { found: true, where: "turn", sessionId, busy: true, latestTurnIsThis: true, stage: "running" },
  }) as unknown as CommandStatus;
  expect(proofOf(found("8f2c"), anteConversationId("ante"))).toBe("arrived");
  expect(proofOf(found("s1"), "s1")).toBe("arrived");
  expect(proofOf(found("s2"), "s1")).toBeNull();
});
