import { anteConversationId } from "@/features/connection/anteIdentity";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/features/settings/notifications", () => ({}));
const localAuth = vi.hoisted(() => ({ authenticateAsync: vi.fn(), getEnrolledLevelAsync: vi.fn() }));
vi.mock("expo-local-authentication", () => ({
  SecurityLevel: { NONE: 0 },
  getEnrolledLevelAsync: localAuth.getEnrolledLevelAsync,
  authenticateAsync: localAuth.authenticateAsync,
}));
vi.mock("expo-sqlite/kv-store", () => ({ default: { getItemSync: () => null, setItem: async () => {} } }));

import { authenticateStrict } from "@/features/settings/appLock";
import {
  alertBody,
  flushPending,
  mergeItems,
  planAlerts,
  targetOf,
  unackedCount,
} from "@/features/operator/attention";
import { approvalHost } from "@/features/operator/approvalHost";
import { approvalNotice, decideErrorMessage, decideWithAuth, macOnlyReason, pending, showsApprove, showsDecideButtons } from "@/features/operator/approvals";
import { entryMode } from "@/features/operator/entry";
import {
  createOperatorClient,
  isTailscaleError,
  operatorAvailability,
  parseApproval,
  parseAttentionList,
  parseAuditList,
  parseChiefInfo,
  TailscaleRequiredError,
  type Approval,
  type AttentionItem,
} from "@/features/operator/operatorClient";

const item = (id: string, createdAt: number, extra: Partial<AttentionItem> = {}): AttentionItem => ({
  id,
  kind: "needs-you",
  title: `t${id}`,
  createdAt,
  ...extra,
});
// Ante Desktop 0.17.8 and later, and the version before it.
const DESKTOP = { capabilities: ["operatorApprovals", "toolApprovals"], compat: { protocol: 1, features: ["toolApprovals", "fullToolRequest"] }, host: { name: "Studio Mac" } };
const OLD_DESKTOP = { ...DESKTOP, compat: { protocol: 1, features: ["toolApprovals"] } };
const DESKTOP_HOST = approvalHost(DESKTOP, { boxSlot: undefined });
const approval = (extra: Partial<Approval> = {}): Approval => ({
  id: "a1",
  action: "sessions.start",
  summary: "Start a session",
  anteId: "ante",
  origin: "phone",
  requestedAt: 1,
  status: "pending",
  phoneMayDecide: true,
  ...extra,
});

describe("operator client parsing", () => {
  it("parses chief.info with and without an identity", () => {
    // The identity goes through as sent (L4): resolveIdentity checks it, not the client.
    const identity = { version: 1, body: "round", color: "#fff", eyes: "dot", extra: { a: 1 } };
    expect(parseChiefInfo({ id: "c", conversationId: anteConversationId("c"), name: "Chief", identity }).identity).toBe(identity);
    expect(parseChiefInfo({ id: "c", conversationId: anteConversationId("c"), name: "Chief", identity: "no" }).identity).toBeNull();
    expect(parseChiefInfo({ id: "c", conversationId: anteConversationId("c"), name: "Chief", identity: null }).identity).toBeNull();
  });

  it("defaults the display name to Ante without touching the id, which routing uses", () => {
    const chief = parseChiefInfo({ id: "chief", conversationId: anteConversationId("chief") });
    expect(chief.name).toBe("Ante");
    expect(chief.id).toBe("chief");
    // A renamed chief keeps its id.
    expect(parseChiefInfo({ id: "chief", conversationId: anteConversationId("chief"), name: "Orion" })).toMatchObject({ id: "chief", name: "Orion" });    expect(() => parseChiefInfo({ id: "c" })).toThrow();
  });
  it("sorts attention newest first and drops malformed items", () => {
    const list = parseAttentionList({
      items: [item("a", 1), { id: "bad" }, item("b", 5), { ...item("c", 3), kind: "weird" }],
      now: 9,
    });
    expect(list.items.map((i) => i.id)).toEqual(["b", "a"]);
    expect(list.now).toBe(9);
  });
  it("reads the approval's content, and the attention list's hasMore", () => {
    const parsed = parseApproval({
      ...approval(),
      content: { rows: [{ label: "Prompt", text: "go" }, { label: 3 }, "x"], reviewOnDesktop: true },
    });
    expect(parsed?.content).toEqual({ rows: [{ label: "Prompt", text: "go" }], reviewOnDesktop: true });
    expect(parseApproval(approval())?.content).toBeUndefined();
    expect(parseAttentionList({ items: [], now: 1, hasMore: true }).hasMore).toBe(true);
    expect(parseAttentionList({ items: [], now: 1 }).hasMore).toBe(false);
  });
  it("treats anything but an explicit true as Mac-only", () => {
    expect(parseApproval({ ...approval(), phoneMayDecide: "yes" })?.phoneMayDecide).toBe(false);
    expect(parseApproval({ ...approval(), phoneMayDecide: true })?.phoneMayDecide).toBe(true);
    expect(parseApproval({ id: "x" })).toBeNull();
  });
  it("parses the audit log", () => {
    const list = parseAuditList({
      items: [{ id: "1", at: 1, origin: "phone", action: "x", outcome: "ok" }, { id: "2" }],
    });
    expect(list).toHaveLength(1);
  });
  it("sends the contract's methods and params", async () => {
    const command = vi.fn(async (method: string) =>
      method === "attention.list" ? { items: [], now: 1 } : method === "approvals.list" ? { items: [] } : { ok: true },
    );
    const client = createOperatorClient(command as never);
    await client.attentionList(7);
    await client.attentionAck("i");
    await client.approvalsList();
    await client.approvalsDecide("a", "deny");
    expect(command.mock.calls).toEqual([
      ["attention.list", { since: 7 }],
      ["attention.ack", { id: "i" }],
      ["approvals.list", { status: "pending" }],
      ["approvals.decide", { id: "a", decision: "deny" }],
    ]);
  });
});

describe("Tailscale state", () => {
  it("maps both thrown and returned `requires Tailscale` to one error", async () => {
    const thrown = createOperatorClient((async () => {
      throw new Error("requires Tailscale");
    }) as never);
    await expect(thrown.chiefInfo()).rejects.toBeInstanceOf(TailscaleRequiredError);
    const returned = createOperatorClient((async () => ({ error: "requires Tailscale" })) as never);
    await expect(returned.attentionList()).rejects.toBeInstanceOf(TailscaleRequiredError);
    expect(isTailscaleError(new Error("boom"))).toBe(false);
  });
  it("shows the Tailscale prompt instead of the entries", () => {
    const available = operatorAvailability({ capabilities: ["chief", "attention", "operatorApprovals"] });
    expect(entryMode(available, true)).toBe("tailscale");
    expect(entryMode(available, false)).toBe("ready");
  });
});

describe("capability gating", () => {
  it("hides everything when the desktop advertises none", () => {
    const none = operatorAvailability({ capabilities: ["push"] });
    expect(none.any).toBe(false);
    expect(entryMode(none, false)).toBe("hidden");
    expect(entryMode(none, true)).toBe("hidden");
    expect(operatorAvailability({ projects: [] }).any).toBe(false);
  });
  it("reads the renamed capability and ignores M-3's `approvals`", () => {
    expect(operatorAvailability({ capabilities: ["operatorApprovals"] }).approvals).toBe(true);
    expect(operatorAvailability({ capabilities: ["approvals"] }).approvals).toBe(false);
    expect(operatorAvailability({ capabilities: ["approvals"] }).any).toBe(false);
  });
  it("gates each part by its own capability", () => {
    expect(operatorAvailability({ capabilities: ["attention"] })).toMatchObject({
      chief: false,
      attention: true,
      approvals: false,
    });
  });
});

describe("attention", () => {
  it("counts unacked items and dedupes by id, newest first", () => {
    const merged = mergeItems([item("a", 1), item("b", 2)], [item("b", 2, { ackedAt: 5 }), item("c", 3)]);
    expect(merged.map((i) => i.id)).toEqual(["c", "b", "a"]);
    expect(unackedCount(merged)).toBe(2);
  });
  it("routes taps to approval, session or Ante", () => {
    expect(targetOf(item("a", 1, { kind: "approval", approvalId: "x" }))).toEqual({ kind: "approvals" });
    expect(targetOf(item("a", 1, { projectId: "p", sessionId: "s" }))).toEqual({
      kind: "session",
      projectId: "p",
      sessionId: "s",
    });
    expect(targetOf(item("a", 1, { anteId: "n" }))).toEqual({ kind: "ante", anteId: "n" });
  });
  it("alerts once per item, only away, with no names", () => {
    const enabled = () => true;
    const first = planAlerts({ items: [item("a", 1)], notified: new Set(), baseline: true, away: true, enabled });
    expect(first.alerts).toEqual([]);
    const items = [item("a", 1), item("b", 2), item("c", 3, { ackedAt: 4 })];
    const next = planAlerts({ items, notified: first.notified, baseline: false, away: true, enabled });
    expect(next.alerts.map((i) => i.id)).toEqual(["b"]);
    const again = planAlerts({ items, notified: next.notified, baseline: false, away: true, enabled });
    expect(again.alerts).toEqual([]);
    expect(alertBody("approval")).toBe("Approval needed");
    expect(alertBody("needs-you")).toBe("Needs you");
  });
  it("holds alerts while the app is in front and respects switches", () => {
    const base = { items: [item("a", 1)], notified: new Set<string>(), baseline: false };
    expect(planAlerts({ ...base, away: false, enabled: () => true }).alerts).toEqual([]);
    expect(planAlerts({ ...base, away: true, enabled: () => false }).alerts).toEqual([]);
  });
  it("alerts once on going to the background for an item that arrived while the app was open (L3)", () => {
    const enabled = () => true;
    const open = planAlerts({ items: [item("a", 1), item("b", 2)], notified: new Set(), baseline: false, away: false, enabled });
    expect(open.alerts).toEqual([]);
    expect([...open.pending.keys()].sort()).toEqual(["a", "b"]);
    // The next poll has nothing new (it asks `since`); leaving the app still alerts them, once.
    const left = flushPending({ pending: open.pending, notified: open.notified, live: new Set(["a"]), enabled });
    expect(left.alerts.map((i) => i.id)).toEqual(["a"]); // b was acked meanwhile
    const again = flushPending({ pending: left.pending, notified: left.notified, enabled });
    expect(again.alerts).toEqual([]);
    // An ack arriving on a later poll drops it from pending too.
    const acked = planAlerts({ items: [item("a", 1, { ackedAt: 3 })], notified: open.notified, pending: open.pending, baseline: false, away: false, enabled });
    expect(acked.pending.has("a")).toBe(false);
    // And a poll that finds the app already away flushes what was waiting along with the new item.
    const away = planAlerts({ items: [item("c", 4)], notified: open.notified, pending: open.pending, baseline: false, away: true, enabled });
    expect(away.alerts.map((i) => i.id).sort()).toEqual(["a", "b", "c"]);
    expect(away.pending.size).toBe(0);
  });
  it("merges a repeated item by id, and an ack on the desktop reaches the phone", () => {
    const merged = mergeItems([item("a", 5)], [item("a", 5, { ackedAt: 9 }), item("b", 5)]);
    expect(merged).toHaveLength(2);
    expect(merged.find((i) => i.id === "a")?.ackedAt).toBe(9);
  });
});

describe("approvals", () => {
  it("hides Approve and Deny unless phoneMayDecide", () => {
    expect(showsDecideButtons(approval())).toBe(true);
    expect(showsDecideButtons(approval({ phoneMayDecide: false }))).toBe(false);
    expect(showsDecideButtons(approval({ status: "approved" }))).toBe(false);
    expect(macOnlyReason(approval({ action: "git.push" }))).toMatch(/desktop/);
  });
  it("lists the oldest request first, so that a new one moves no other", () => {
    const at = (id: string, requestedAt: number) => approval({ id, requestedAt });
    expect(pending([at("new", 3), at("old", 1), at("middle", 2)]).map((item) => item.id)).toEqual(["old", "middle", "new"]);
  });
  it("requires authenticate before deciding", async () => {
    const decide = vi.fn(async () => {});
    const refused = vi.fn(async () => "cancelled" as const);
    expect(await decideWithAuth(approval(), "approve", DESKTOP_HOST, { checkHost: async () => DESKTOP_HOST, authenticate: refused, decide })).toBe("cancelled");
    expect(decide).not.toHaveBeenCalled();
    const passed = vi.fn(async () => "passed" as const);
    expect(await decideWithAuth(approval(), "approve", DESKTOP_HOST, { checkHost: async () => DESKTOP_HOST, authenticate: passed, decide })).toBe("done");
    expect(passed).toHaveBeenCalledOnce();
    // The reason names the request.
    expect(passed).toHaveBeenCalledWith(`Approve: ${approval().summary}`);
    expect(decide).toHaveBeenCalledWith("a1", "approve");
  });
  it("never decides a Mac-only approval, even if asked", async () => {
    const decide = vi.fn(async () => {});
    const auth = vi.fn(async () => "passed" as const);
    expect(await decideWithAuth(approval({ phoneMayDecide: false }), "approve", DESKTOP_HOST, { checkHost: async () => DESKTOP_HOST, authenticate: auth, decide })).toBe(
      "refused",
    );
    expect(auth).not.toHaveBeenCalled();
    expect(decide).not.toHaveBeenCalled();
  });
});

describe("Face ID fails closed for approvals (M6)", () => {
  const reset = () => {
    localAuth.authenticateAsync.mockReset();
    localAuth.getEnrolledLevelAsync.mockReset();
  };
  it("calls authenticateAsync directly: nothing enrolled is not a pass", async () => {
    reset();
    // The app lock treats "nothing enrolled" as no lock; an approval must not.
    localAuth.getEnrolledLevelAsync.mockResolvedValue(0);
    localAuth.authenticateAsync.mockResolvedValue({ success: false, error: "not_enrolled" });
    expect(await authenticateStrict("Approve this request")).toBe("unavailable");
    expect(localAuth.authenticateAsync).toHaveBeenCalledOnce();
  });
  it("passes only on an explicit success", async () => {
    reset();
    localAuth.authenticateAsync.mockResolvedValue({ success: true });
    expect(await authenticateStrict("x")).toBe("passed");
    localAuth.authenticateAsync.mockResolvedValue({ success: false, error: "user_cancel" });
    expect(await authenticateStrict("x")).toBe("cancelled");
    localAuth.authenticateAsync.mockResolvedValue({});
    expect(await authenticateStrict("x")).toBe("cancelled");
  });
  it("an error, or no passcode, refuses to decide on the phone", async () => {
    reset();
    localAuth.authenticateAsync.mockRejectedValue(new Error("boom"));
    expect(await authenticateStrict("x")).toBe("unavailable");
    localAuth.authenticateAsync.mockResolvedValue({ success: false, error: "passcode_not_set" });
    expect(await authenticateStrict("x")).toBe("unavailable");
    const decide = vi.fn(async () => {});
    expect(await decideWithAuth(approval(), "approve", DESKTOP_HOST, { checkHost: async () => DESKTOP_HOST, authenticate: authenticateStrict, decide })).toBe("unavailable");
    expect(decide).not.toHaveBeenCalled();
  });
  it("hides Approve for an approval too large to review on the phone", () => {
    const big = approval({ content: { rows: [], reviewOnDesktop: true } });
    expect(showsDecideButtons(big)).toBe(false);
    expect(macOnlyReason(big)).toMatch(/Mac/);
    expect(macOnlyReason(approval({ action: "habits.add", phoneMayDecide: false }))).toMatch(/habits/);
  });
});

describe("tool approvals on the phone", () => {
  const tool = (extra: Partial<Approval> = {}) =>
    approval({ action: "session.toolApproval", workflow: "tool", digest: "ab".repeat(32), expiresAt: 600_000, ...extra });
  const passed = vi.fn(async () => "passed" as const);

  it("parses the digest, the workflow and the expiry, and never a project path", () => {
    const parsed = parseApproval({
      ...tool(),
      binding: { digest: "ab".repeat(32), sessionId: "s-1", requestRef: "7" },
      digest: undefined,
    });
    expect(parsed).toMatchObject({ workflow: "tool", digest: "ab".repeat(32), expiresAt: 600_000 });
    expect(parseApproval(approval())).toMatchObject({ workflow: undefined, digest: undefined });
  });

  it("a decision echoes the digest it was shown, after Face ID", async () => {
    const decide = vi.fn(async () => {});
    expect(await decideWithAuth(tool(), "approve", DESKTOP_HOST, { checkHost: async () => DESKTOP_HOST, authenticate: passed, decide })).toBe("done");
    expect(decide).toHaveBeenCalledWith("a1", "approve", "ab".repeat(32));
    const command = vi.fn(async () => ({ ok: true }));
    await createOperatorClient(command as never).approvalsDecide("a1", "deny", "ab".repeat(32));
    expect(command).toHaveBeenCalledWith("approvals.decide", { id: "a1", decision: "deny", digest: "ab".repeat(32) });
  });

  it("the reason for the check tells two commands of the same program apart, also long ones that start alike", async () => {
    const asked = async (command: string, label = "command", toolName = "Bash", first: { label: string; text: string }[] = []) => {
      const authenticate = vi.fn(async (_reason: string) => "cancelled" as const);
      const item = tool({ summary: "Bash: git", content: { rows: [{ label: "Tool", text: toolName }, ...first, { label, text: command }], reviewOnDesktop: false } });
      await decideWithAuth(item, "approve", DESKTOP_HOST, { checkHost: async () => DESKTOP_HOST, authenticate, decide: vi.fn() });
      return authenticate.mock.calls[0]![0];
    };
    expect(await asked("git status")).toBe("Approve: git status");
    expect(await asked("git push\n--force", "command (1 of 2)")).toBe("Approve: git push --force (1 of 2)");
    // An argument that only looks like the command, or another tool's, doesn't stand for the request.
    expect(await asked("git push", "command", "Bash", [{ label: "Command", text: "git status" }])).toBe("Approve: git push");
    expect(await asked("git status", "Command")).toBe("Approve: Bash: git");
    expect(await asked("git status", "command", "mcp__x__run")).toBe("Approve: Bash: git");
    const long = `git log ${"x".repeat(100)}`;
    const [one, other] = [await asked(`${long} && ls`), await asked(`${long} && rm -rf build`)];
    expect(one).not.toBe(other);
    expect(other).toMatch(/^Approve: git log x+…x* && rm -rf build$/);
    expect([...other].length).toBeLessThanOrEqual(89);
  });

  it("a tool approval without its digest, or one the desktop keeps, shows no buttons", async () => {
    expect(showsDecideButtons(tool())).toBe(true);
    expect(showsDecideButtons(tool({ digest: undefined }))).toBe(false);
    const delegated = tool({ phoneMayDecide: false });
    expect(showsDecideButtons(delegated)).toBe(false);
    expect(macOnlyReason(delegated)).toMatch(/decided on your Mac/);
    expect(macOnlyReason(delegated)).toMatch(/delegated agent|supervised|no longer paired/);
    const decide = vi.fn(async () => {});
    expect(await decideWithAuth(delegated, "approve", DESKTOP_HOST, { checkHost: async () => DESKTOP_HOST, authenticate: passed, decide })).toBe("refused");
    expect(decide).not.toHaveBeenCalled();
  });

  it("is offered only when the desktop lists operatorApprovals", () => {
    expect(operatorAvailability({ capabilities: ["attention", "operatorApprovals", "toolApprovals"] }).approvals).toBe(true);
    expect(operatorAvailability({ capabilities: ["toolApprovals"] }).approvals).toBe(false);
  });
});

describe("approvals from an Ante Box", () => {
  // What the 5a08d3b5 alpha sends, with and without provider sign-in.
  const old = { capabilities: ["boxAuth", "boxApiKeys", "operatorApprovals", "toolApprovals"], supportedMethods: ["workspace.list"], host: { name: "Ante Box" } };
  const updated = { ...old, compat: { protocol: 1, features: ["fullToolRequest"] } };
  const tool = (extra: Partial<Approval> = {}) => approval({ workflow: "tool", digest: "ab".repeat(32), ...extra });
  const passed = vi.fn(async () => "passed" as const);

  it("needs an update until the Box says it sends whole requests", () => {
    expect(approvalHost(old)).toEqual({ box: true, needsUpdate: true });
    expect(approvalHost(updated)).toEqual({ box: true, needsUpdate: false });
    for (const compat of [null, {}, { features: "fullToolRequest" }, { features: ["toolApprovals"] }])
      expect(approvalHost({ ...old, compat }).needsUpdate).toBe(true);
  });
  it.each([
    ["how it was paired", {}, { boxSlot: 0 }],
    ["provider sign-in", { capabilities: ["boxAuth"] }, null],
    ["its name", { host: { name: "Ante Box" } }, null],
    ["its method list", { supportedMethods: [] }, null],
  ])("knows a Box by %s alone", (_sign, catalog, desktop) => {
    expect(approvalHost(catalog, desktop)).toEqual({ box: true, needsUpdate: true });
  });
  it("never approves on an older Box, even if asked, and can still deny", async () => {
    const decide = vi.fn(async () => {});
    const deps = { authenticate: passed, checkHost: async () => approvalHost(updated), decide };
    expect(await decideWithAuth(tool(), "approve", approvalHost(old), deps)).toBe("refused");
    expect(passed).not.toHaveBeenCalled();
    expect(decide).not.toHaveBeenCalled();
    expect(await decideWithAuth(tool(), "deny", approvalHost(old), deps)).toBe("done");
    expect(decide).toHaveBeenCalledWith("a1", "deny", "ab".repeat(32));
    expect(await decideWithAuth(tool(), "approve", approvalHost(updated), deps)).toBe("done");
  });
  it("never sends the owner of a Box to a Mac", () => {
    for (const host of [approvalHost(old), approvalHost(updated)])
      for (const item of [tool(), tool({ phoneMayDecide: false }), tool({ digest: undefined })]) {
        const notice = approvalNotice(item, host);
        expect(`${notice?.title} ${notice?.reason}`).not.toMatch(/Mac|desktop/i);
      }
    expect(approvalNotice(tool(), approvalHost(old))).toMatchObject({ title: "Update this Box to approve here", reason: expect.stringContaining("still deny") });
    expect(approvalNotice(tool({ phoneMayDecide: false }), approvalHost(old))!.reason).not.toContain("deny");
    expect(approvalNotice(tool(), approvalHost(updated))).toBeNull();
  });
});

describe("approvals from an Ante Desktop before 0.17.8", () => {
  const old = approvalHost(OLD_DESKTOP);
  const tool = (extra: Partial<Approval> = {}) =>
    approval({ action: "session.toolApproval", workflow: "tool", digest: "ab".repeat(32), ...extra });

  it("is told from a current one by fullToolRequest, and a host that says nothing is not trusted", () => {
    expect(DESKTOP_HOST).toEqual({ box: false, needsUpdate: false });
    expect(old).toEqual({ box: false, needsUpdate: true });
    expect(approvalHost({ capabilities: ["operatorApprovals"] })).toEqual({ box: false, needsUpdate: true });
    expect(approvalHost(null).needsUpdate).toBe(true);
  });
  it("are never approved on the phone, even if asked, and can be denied", async () => {
    const decide = vi.fn(async () => {});
    const deps = { authenticate: vi.fn(async () => "passed" as const), checkHost: async () => DESKTOP_HOST, decide };
    for (const item of [tool(), tool({ workflow: undefined }), tool({ action: "" })])
      expect(await decideWithAuth(item, "approve", old, deps)).toBe("refused");
    expect(deps.authenticate).not.toHaveBeenCalled();
    expect(decide).not.toHaveBeenCalled();
    expect(await decideWithAuth(tool(), "deny", old, deps)).toBe("done");
    expect(approvalNotice(tool(), old)).toMatchObject({ title: "Update Ante Desktop to approve here", reason: expect.stringContaining("here and on the Mac") });
  });
  it("never says the Mac shows the whole request", () => {
    const large = tool({ content: { rows: [], reviewOnDesktop: true } });
    expect(approvalNotice(large, DESKTOP_HOST)!.reason).toContain("on your Mac to read it in full");
    for (const item of [large, tool(), tool({ phoneMayDecide: false })])
      expect(approvalNotice(item, old)!.reason).not.toContain("read it in full");
    expect(approvalNotice(large, old)!.reason).toContain("Update it first");
  });
  it.each(["sessions.send", "sessions.start", "terminal.run"])("never approves the app action %s either, and can deny it", async (action) => {
    const item = approval({ action, workflow: undefined });
    const decide = vi.fn(async () => {});
    const deps = { authenticate: vi.fn(async () => "passed" as const), checkHost: async () => DESKTOP_HOST, decide };
    for (const host of [old, { ...DESKTOP_HOST, checking: true }]) {
      expect(showsApprove(item, host)).toBe(false);
      expect(await decideWithAuth(item, "approve", host, deps)).toBe("refused");
    }
    expect(deps.authenticate).not.toHaveBeenCalled();
    // Shown as current, found to be older after Face ID.
    expect(await decideWithAuth(item, "approve", DESKTOP_HOST, { ...deps, checkHost: async () => old })).toBe("refused");
    expect(decide).not.toHaveBeenCalled();
    const notice = approvalNotice(item, old)!;
    expect(notice.title).toBe("Update Ante Desktop to approve here");
    expect(notice.reason).toContain("deny the request here");
    expect(notice.reason).not.toMatch(/command|will run/);
    expect(await decideWithAuth(item, "deny", old, deps)).toBe("done");
  });
  it("leaves a current desktop as it was", () => {
    for (const item of [approval(), tool()]) {
      expect(showsApprove(item, DESKTOP_HOST)).toBe(true);
      expect(approvalNotice(item, DESKTOP_HOST)).toBeNull();
    }
    expect(approvalNotice(tool({ phoneMayDecide: false }), old)?.title).toBe("Decide this on your Mac");
  });
});

describe("what the phone knows of the host is current (review F4)", () => {
  const tool = (extra: Partial<Approval> = {}) => approval({ workflow: "tool", digest: "ab".repeat(32), ...extra });
  const passed = async () => "passed" as const;

  it("a saved report never allows Approve; Deny stays", async () => {
    const saved = approvalHost(DESKTOP, null, false);
    expect(saved).toEqual({ box: false, needsUpdate: false, checking: true });
    expect(showsApprove(tool(), saved)).toBe(false);
    expect(showsDecideButtons(tool())).toBe(true);
    expect(approvalNotice(tool(), saved)?.title).toBe("Checking Ante Desktop");
    const decide = vi.fn(async () => {});
    const deps = { authenticate: vi.fn(passed), checkHost: async () => DESKTOP_HOST, decide };
    expect(await decideWithAuth(tool(), "approve", saved, deps)).toBe("refused");
    expect(deps.authenticate).not.toHaveBeenCalled();
    expect(await decideWithAuth(tool(), "deny", saved, deps)).toBe("done");
  });
  it("a Desktop downgraded after the request was shown gets no approval", async () => {
    const decide = vi.fn(async () => {});
    const downgraded = { authenticate: passed, checkHost: async () => approvalHost(OLD_DESKTOP), decide };
    expect(await decideWithAuth(tool(), "approve", DESKTOP_HOST, downgraded)).toBe("refused");
    const unreachable = { ...downgraded, checkHost: async () => Promise.reject(new Error("offline")) };
    await expect(decideWithAuth(tool(), "approve", DESKTOP_HOST, unreachable)).rejects.toThrow("offline");
    expect(decide).not.toHaveBeenCalled();
    // Denying asks nothing of the host first.
    expect(await decideWithAuth(tool(), "deny", DESKTOP_HOST, unreachable)).toBe("done");
  });
});

describe("content the phone cannot show whole (review F5)", () => {
  const row = { label: "command", text: "npm test" };
  const parse = (content: unknown, extra: object = {}) =>
    parseApproval({ ...approval(), workflow: "tool", binding: { digest: "ab".repeat(32) }, content, ...extra })!;

  it("what Desktop sends today is whole", () => {
    const whole = parse({ rows: Array.from({ length: 8 }, () => ({ label: "l".repeat(40), text: "t".repeat(2500) })) });
    expect(whole.cut).toBeUndefined();
    expect(showsApprove(whole, DESKTOP_HOST)).toBe(true);
    expect(parseApproval(approval())!.cut).toBeUndefined();
  });
  it.each([
    ["a long value", { rows: [{ ...row, text: "t".repeat(2501) }] }],
    ["a long label", { rows: [{ ...row, label: "l".repeat(41) }] }],
    ["a ninth row", { rows: Array.from({ length: 9 }, () => row) }],
    ["a row it cannot read", { rows: [row, { label: "force" }] }],
    ["content it cannot read", { rows: "npm test" }],
    ["no content", undefined],
  ])("refuses Approve and says why, for %s", async (_what, content) => {
    const cut = parse(content);
    expect(showsApprove(cut, DESKTOP_HOST)).toBe(false);
    expect(showsDecideButtons(cut)).toBe(true);
    expect(approvalNotice(cut, DESKTOP_HOST)?.title).toBe("This phone can’t show the whole request");
    expect(approvalNotice(cut, { box: true, needsUpdate: false })?.reason).not.toContain("Mac");
    const decide = vi.fn(async () => {});
    const deps = { authenticate: async () => "passed" as const, checkHost: async () => DESKTOP_HOST, decide };
    expect(await decideWithAuth(cut, "approve", DESKTOP_HOST, deps)).toBe("refused");
    expect(decide).not.toHaveBeenCalled();
    expect(await decideWithAuth(cut, "deny", DESKTOP_HOST, deps)).toBe("done");
  });
});

describe("requests only the Mac may decide (Desktop 0.17.8's contract)", () => {
  // As Desktop sends them: it withdraws phoneMayDecide itself, and refuses Deny from a phone as well.
  const raw = { id: "a1", summary: "Bash: curl", origin: "phone", requestedAt: 1, status: "pending", phoneMayDecide: false };
  const tool = { ...raw, action: "session.toolApproval", workflow: "tool", binding: { digest: "ab".repeat(32), deviceId: "p" } };
  const rows = (text: string) => ({ rows: [{ label: "Prompt", text }], reviewOnDesktop: true });
  const notice = (item: object) => {
    const approval = parseApproval(item)!;
    expect(showsDecideButtons(approval)).toBe(false);
    return approvalNotice(approval, DESKTOP_HOST)!;
  };

  it("says that a hidden secret is why, not the conversation or its size", () => {
    const { title, reason } = notice({ ...raw, action: "sessions.start", content: rows("use «redacted 40 chars» to log in") });
    expect(title).toBe("Decide this on your Mac");
    expect(reason).toBe("Part of it looks like a password or key, so it isn’t shown here. Decide it on your Mac, in Ante’s Settings > Connections.");
  });
  it("says that a tool request was not sent whole, and where to read it", () => {
    expect(notice({ ...tool, content: rows("start") }).reason).toBe(
      "The phone wasn’t sent all of it. Open its conversation on your Mac to read it in full and decide.",
    );
  });
  it("a request shown whole that no phone may decide names the turn", () => {
    expect(notice({ ...tool, content: { rows: [{ label: "command", text: "npm test" }] } }).reason).toContain("wasn’t started from a phone");
  });
  it("a hard limit is still the reason when the content is cut too", () => {
    expect(notice({ ...raw, action: "antes.update", content: rows("soul") }).reason).toContain("Souls and habits");
  });
  it("tells the phone that wrote last whose request it is, and leaves other errors alone", () => {
    expect(decideErrorMessage(new Error("This approval belongs to another device"))).toContain("another paired phone");
    expect(decideErrorMessage(new Error("offline"))).toBe("offline");
  });
});
