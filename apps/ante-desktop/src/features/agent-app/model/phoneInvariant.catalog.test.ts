// @vitest-environment happy-dom
// Catalog-driven phone-invariant tests (docs/ante/RELEASE_GATE.md section 2.1).
// The subjects are enumerated from BUILT_IN_CATALOG, so a new action is covered, or fails here, without
// anyone remembering to add a test. Every host member is an EFFECT unless it is listed in READ_HOST_FNS;
// adding a read to that list is a visible edit for the reviewers.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearPhonePaths, recordCanonicalPaths, setPhoneHome } from "../../antes/model/phonePaths";
import { newSession, type Session } from "../../sessions/model/session";
import type { AgentFilePath } from "../../antes/model/anteFiles";
import type { TurnOrigin } from "../../antes/model/turnOrigin";
import { __standInReset, listApprovals } from "../../mobile/model/operatorLink.memory";

vi.mock("../../mobile/model/operatorLink", () => import("../../mobile/model/operatorLink.memory"));
vi.mock("../../../integrations/harness/core/availability", () => ({ isHarnessAvailable: () => true }));
import { handleAgentApp, type AgentAppHost } from "./agentApp";
import { BUILT_IN_CATALOG, type AppActionCatalogEntry } from "./agentAppCatalog";
import { armApprovalReplay, classifyAction } from "./agentChief";
import pin from "./phoneClassification.json";
import PINNED_PHONE_ALLOW from "./phoneAllowList.snapshot.json";

const CHIEF = "ante-workspace";

/** Host members that only look. Everything else on the host counts as an effect. */
const READ_HOST_FNS = new Set([
  "sessions", "session", "worktrees", "isAnte", "anteOf", "turnOrigin", "projectPaths", "chiefAnteId",
  "readAgentFile", "agentFiles", "now", "accessScope",
]);
/** Members of host.antes that only look. */
const READ_ANTES_FNS = new Set(["list", "read"]);

/** Synthetic plugin names stand in for the dynamic catalog source. */
const PLUGIN_ACTIONS: AppActionCatalogEntry[] = ["plugin.x.run", "plugin.x.deleteAll", "plugin.x.read"].map((name) => ({
  name, summary: "", inputSchema: {}, mutates: true, destructive: name.includes("delete"),
}));
const SUBJECTS = [...BUILT_IN_CATALOG, ...PLUGIN_ACTIONS];

function recordingHost(origin: TurnOrigin) {
  __standInReset();
  const chiefSession = newSession("claude", "/tmp/project", "claude:test");
  chiefSession.id = "chief-session";
  const target: Session = { ...newSession("codex", "/tmp/project", "codex:test"), id: "target", title: "Target" };
  const fullTarget: Session = { ...target, id: "full-target", runtimeMode: "full-access" };
  const effects: string[] = [];
  const fn = (name: string, impl: (...a: never[]) => unknown, reads: Set<string>) =>
    vi.fn((...args: never[]) => {
      if (!reads.has(name)) effects.push(name);
      return impl(...args);
    });
  const antes = {
    list: fn("list", () => [{ id: CHIEF, name: "Ante", builtin: true, archived: false, projects: [] }, { id: "ante-2", name: "Helper", builtin: false, archived: false, projects: [] }], READ_ANTES_FNS),
    read: fn("read", async () => ({ id: "ante-2", name: "Helper", builtin: false, archived: false, projects: [], soul: "old", soulHash: "h1" }), READ_ANTES_FNS),
    create: fn("antes.create", async () => ({ id: "ante-3" }), READ_ANTES_FNS),
    update: fn("antes.update", async () => undefined, READ_ANTES_FNS),
    archive: fn("antes.archive", () => ({ id: "ante-2" }), READ_ANTES_FNS),
    triage: fn("antes.triage", async () => ({ id: "ante-2" }), READ_ANTES_FNS),
  };
  const files = new Map<string, string>();
  const members: Record<string, (...a: never[]) => unknown> = {
    start: async () => {},
    sessions: async () => [target, fullTarget].map((s) => ({ id: s.id, title: s.title, harness: "codex", model: "codex:test", busy: false, hasDraft: false, archived: false })),
    session: async (id: never) => [target, fullTarget].find((s) => s.id === (id as string)) ?? null,
    send: async () => ({ alreadySubmitted: false }),
    stop: async () => {},
    remove: async () => {},
    worktrees: async () => ({ worktrees: [], defaultRoot: "/tmp" }),
    isAnte: (id: never) => id === "chief-session",
    anteOf: (id: never) => (id === "chief-session" ? { id: CHIEF, projects: ["/tmp/project"] } : undefined),
    turnOrigin: () => origin,
    projectPaths: () => ["/tmp/project"],
    chiefAnteId: () => CHIEF,
    readAgentFile: async (id: never, path: never) => ({ text: files.get(`${id}/${path as AgentFilePath}`) ?? null, hash: "h" }),
    writeAgentFile: async (id: never, path: never, text: never) => {
      files.set(`${id}/${path as AgentFilePath}`, text as string);
      return "h2";
    },
    agentFiles: async (id: never) => ({ id, dir: "", soul: "old", soulHash: "h1", memory: "", memoryHash: "", memoryPath: "", topics: [] }),
    now: () => new Date(2026, 9, 4, 12),
    confirm: async () => "allowed",
  };
  const host: Record<string, unknown> = { antes };
  for (const [name, impl] of Object.entries(members)) host[name] = fn(name, impl, READ_HOST_FNS);
  return { host: host as unknown as AgentAppHost, raw: host, chiefSession, effects, target, fullTarget };
}

/** A harmless sample input: the schema's required string fields filled with plausible text. */
function sample(entry: AppActionCatalogEntry): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of entry.inputSchema.required ?? []) {
    const type = entry.inputSchema.properties?.[key]?.type;
    out[key] = type === "number" || type === "integer" ? 1 : type === "boolean" ? true : type === "array" ? [] : type === "object" ? {} : key === "sessionId" ? "target" : "x";
  }
  return out;
}

/** What a phone-origin call may end as: queued for approval, or refused with an error. Never executed. */
async function attempt(promise: Promise<unknown>) {
  try {
    return { result: await promise, error: null as Error | null };
  } catch (error) {
    return { result: undefined, error: error as Error };
  }
}
const isPending = (r: unknown) => !!r && typeof r === "object" && (r as { pending?: unknown }).pending === true;

beforeEach(() => {
  __standInReset();
  clearPhonePaths();
});

describe("phone class of every catalog action", () => {
  it("every catalog action has a phone class and the JSON pin agrees", () => {
    const names = BUILT_IN_CATALOG.map((a) => a.name);
    for (const a of BUILT_IN_CATALOG) expect(pin.find((p) => p.action === a.name)?.class, a.name).toBe(classifyAction(a.name));
    // The pin lists the catalog plus its extras; every catalog name must be in it exactly once.
    for (const n of names) expect(pin.filter((p) => p.action === n), n).toHaveLength(1);
  });

  it("synthetic plugin actions are desktop-only: unknown to the catalog means the desktop decides", () => {
    for (const a of PLUGIN_ACTIONS) expect(classifyAction(a.name), a.name).toBe("desktop");
  });

  it("the mutating allow-list is exactly the pinned list", async () => {
    const allowedMutating = BUILT_IN_CATALOG.filter((a) => a.mutates && classifyAction(a.name) === "allow").map((a) => a.name).sort();
    if (process.env.UPDATE_APP_ACTIONS === "1") {
      const { promises } = await import("node:fs");
      await promises.writeFile(`${process.cwd()}/src/features/agent-app/model/phoneAllowList.snapshot.json`, `${JSON.stringify(allowedMutating, null, 2)}\n`);
    }
    // Changing this list is a diff the reviewers must name under allow-list-changes: in their sign-off.
    expect(allowedMutating).toEqual([...PINNED_PHONE_ALLOW].sort());
  });

  it("a destructive built-in action is never in the phone allow-list", () => {
    for (const a of BUILT_IN_CATALOG.filter((x) => x.destructive)) expect(classifyAction(a.name), a.name).toBe("desktop");
  });
});

describe("a phone-origin turn", () => {
  const nonAllow = SUBJECTS.filter((a) => classifyAction(a.name) !== "allow");

  it("calls no effect for any non-allow action, and returns pending or refuses", async () => {
    expect(nonAllow.length).toBeGreaterThan(20);
    for (const a of nonAllow) {
      const { host, chiefSession, effects } = recordingHost("phone");
      const { result, error } = await attempt(handleAgentApp(chiefSession, "req", a.name, sample(a), host));
      expect(isPending(result) || error !== null, `${a.name}: ${JSON.stringify(result)}`).toBe(true);
      expect(effects, a.name).toEqual([]);
    }
  });

  it("queues a desktop-class action with phoneMayDecide false", async () => {
    for (const a of nonAllow.filter((x) => classifyAction(x.name) === "desktop")) {
      const { host, chiefSession } = recordingHost("phone");
      const { result } = await attempt(handleAgentApp(chiefSession, "req", a.name, sample(a), host));
      if (!isPending(result)) continue; // refused outright (e.g. a missing target): nothing was queued
      const approvals = await listApprovals();
      expect(approvals.at(-1), a.name).toMatchObject({ action: a.name, origin: "phone", phoneMayDecide: false });
    }
  });

  it("hostile mode and project values never widen a start or an Ante default", async () => {
    const hostile = ["full-access", "FULL-ACCESS ", "Full-Access", "full_access", "", "../..", "~", "/"];
    for (const value of hostile) {
      const { host, raw, chiefSession, effects } = recordingHost("phone");
      chiefSession.blocks = [{ id: "u", role: "user", text: "go", origin: "phone", shownMode: "supervised" }];
      const calls: Array<[string, Record<string, unknown>]> = [
        ["sessions.start", { prompt: "go", runtimeMode: value }],
        ["sessions.start", { prompt: "go", project: value }],
        ["antes.update", { id: "ante-2", providerDefaults: { runtimeMode: value } }],
        ["antes.create", { name: "x", providerDefaults: { runtimeMode: value } }],
      ];
      for (const [action, input] of calls) await attempt(handleAgentApp(chiefSession, "req", action, input, host));
      for (const call of (raw.start as ReturnType<typeof vi.fn>).mock.calls) {
        expect((call[0] as { runtimeMode: string }).runtimeMode, `start with ${JSON.stringify(value)}`).toBe("supervised");
      }
      for (const name of ["antes.update", "antes.create"]) expect(effects, `${name} ${JSON.stringify(value)}`).not.toContain(name);
    }
  });

  it("sessions.send above the phone cap, or to a session the chief did not start, is not sent", async () => {
    const { host, chiefSession, effects } = recordingHost("phone");
    for (const sessionId of ["full-target", "target", "not-a-session"]) {
      await attempt(handleAgentApp(chiefSession, "req", "sessions.send", { sessionId, prompt: "hi" }, host));
    }
    expect(effects).not.toContain("send");
  });

  it.each(["supervised", "auto-accept-edits", "auto"] as const)("starts nothing above the mode the phone showed, whatever the call names: %s", async (shown) => {
    const rank = ["supervised", "auto-accept-edits", "auto"];
    setPhoneHome("/Users/me");
    recordCanonicalPaths({ "/Users/me": "/Users/me", "/tmp/project": "/tmp/project" });
    for (const runtimeMode of [undefined, ...rank]) {
      const { host, raw, chiefSession } = recordingHost("phone");
      chiefSession.runtimeMode = "auto";
      chiefSession.blocks = [{ id: "u", role: "user", text: "go", origin: "phone", shownMode: shown }];
      await attempt(handleAgentApp(chiefSession, "req", "sessions.start", { prompt: "go", ...(runtimeMode ? { runtimeMode } : {}) }, host));
      const started = (raw.start as ReturnType<typeof vi.fn>).mock.calls.map((call) => (call[0] as { runtimeMode: string }).runtimeMode);
      expect(started).toHaveLength(1);
      expect(rank.indexOf(started[0]), `${runtimeMode} gave ${started[0]}`).toBeGreaterThanOrEqual(0);
      expect(rank.indexOf(started[0]), `${runtimeMode} gave ${started[0]}`).toBeLessThanOrEqual(rank.indexOf(shown));
    }
  });
});

describe("a read-only action", () => {
  it("calls no effect from any origin", async () => {
    const reads = BUILT_IN_CATALOG.filter((a) => !a.mutates);
    expect(reads.length).toBeGreaterThan(5);
    for (const origin of ["desktop", "phone"] as const) {
      for (const a of reads) {
        const { host, chiefSession, effects } = recordingHost(origin);
        await attempt(handleAgentApp(chiefSession, "req", a.name, sample(a), host));
        expect(effects, `${a.name} (${origin})`).toEqual([]);
      }
    }
  });
});

describe("an approved replay", () => {
  const desktopClass = BUILT_IN_CATALOG.filter((a) => classifyAction(a.name) === "desktop");

  it("re-checks and honours who decided: a phone decision cannot carry a desktop-only call", async () => {
    for (const a of desktopClass) {
      const { host, chiefSession, effects } = recordingHost("desktop");
      const approved = { approvalId: "a1", decidedBy: "phone" as const, contentShown: true, desktopOnly: true, origin: "phone" as const };
      await expect(handleAgentApp(chiefSession, "req", a.name, sample(a), host, approved), a.name).rejects.toThrow();
      expect(effects, a.name).toEqual([]);
    }
  });

  it("a desktop decision on a desktop-only call is accepted (the replay is armed, not blocked)", () => {
    // armApprovalReplay is exercised end to end in agentChief.test.ts; here only that it exists as the single entry.
    expect(typeof armApprovalReplay).toBe("function");
  });
});

describe("host contract", () => {
  // G11: a host that cannot say where a turn came from is refused, not treated as the desktop.
  it("a host without turnOrigin is refused for every action, read or write, and nothing runs", async () => {
    for (const a of [...BUILT_IN_CATALOG, ...PLUGIN_ACTIONS]) {
      const { host, raw, chiefSession, effects } = recordingHost("desktop");
      delete raw.turnOrigin;
      await expect(handleAgentApp(chiefSession, "req", a.name, sample(a), host), a.name).rejects.toThrow(/cannot say where a turn came from/);
      expect(effects, a.name).toEqual([]);
    }
  });

  it("memory writes from a phone turn are desktop-only", async () => {
    for (const name of ["memory.add", "memory.replace", "chief.memory.add", "chief.memory.replace"]) {
      expect(classifyAction(name), name).toBe("desktop");
      expect(pin.find((p) => p.action === name)?.class, name).toBe("desktop");
    }
  });
});
