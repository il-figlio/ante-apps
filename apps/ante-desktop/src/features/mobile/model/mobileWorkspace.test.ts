import { PHONE_ANTES } from "../../../shared/lib/desktopUpgrade";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
const roster = vi.hoisted(() => [] as { id: string; mascot: string; color: string; projects: string[]; sessionId?: string }[]);
vi.mock("../../antes/model/ante", async (original) => ({
  ...(await original<typeof import("../../antes/model/ante")>()),
  listAntes: () => roster,
}));
import { newDefaultSession } from "../../sessions/model/session";
import { TurnGrants } from "../../antes/model/turnOrigin";
import { clearAnteIdentityCache, IDENTITY_FALLBACK_KEY } from "../../antes/model/anteIdentity";
import { PLAIN_IDENTITY } from "../../antes/model/anteLooks";
import { newSession } from "../../sessions/model/session";
import type { UserQuestionPrompt } from "../../sessions/model/userQuestion";
import { mobileCatalog, mobileChoice, mobileConversation, mobileNewSession, phoneMaySteer, PHONE_RUNTIME_MODES, mobileQuestionReply, questionIsAsShown, questionShape } from "./mobileWorkspace";

const prompt = {
  requestId: 1,
  questions: [
    {
      id: "colour",
      prompt: "Which colour?",
      multiSelect: false,
      allowCustom: true,
      options: [
        { id: "red", label: "Red" },
        { id: "blue", label: "Blue" },
      ],
    },
    {
      id: "size",
      prompt: "Which sizes?",
      multiSelect: true,
      allowCustom: false,
      options: [
        { id: "s", label: "Small" },
        { id: "l", label: "Large" },
      ],
    },
  ],
};

describe("mobile question replies", () => {
  it("keeps the questions and options asked, and a deliberate partial answer", () => {
    expect(
      mobileQuestionReply(
        { kind: "answered", answers: { colour: ["red"], size: [] }, custom: { size: "" } },
        prompt,
      ),
    ).toEqual({ kind: "answered", answers: { colour: ["red"] } });
    expect(
      mobileQuestionReply(
        { kind: "answered", answers: { colour: ["__custom__"] }, custom: { colour: " Teal " } },
        prompt,
      ),
    ).toEqual({ kind: "answered", answers: { colour: ["__custom__"] }, custom: { colour: "Teal" } });
  });

  it("skips only when asked to, rejecting answers that leave nothing answered", () => {
    expect(mobileQuestionReply({ kind: "skipped" }, prompt)).toEqual({ kind: "skipped" });
    expect(() => mobileQuestionReply({ kind: "answered", answers: {} }, prompt)).toThrow("Choose an answer or skip");
    expect(() => mobileQuestionReply({ kind: "maybe" }, prompt)).toThrow("Choose an answer or skip");
    expect(() => mobileQuestionReply(null, prompt)).toThrow("Choose an answer or skip");
  });

  it("refuses the whole reply when one answer cannot be taken, and names the limit", () => {
    const reply = (answers: unknown, custom?: unknown) => () => mobileQuestionReply({ kind: "answered", answers, custom }, prompt);
    expect(reply({ size: ["s"], colour: ["__custom__"] }, { colour: "x".repeat(10_001) })).toThrow("10,000 characters");
    expect(reply({ size: ["s"], colour: ["__custom__"] }, { colour: "x".repeat(10_000) })).not.toThrow();
    for (const bad of [
      reply({ colour: ["red"], size: ["s", "xl"] }),
      reply({ colour: ["red"], size: "s" }),
      reply({ colour: ["red"], other: ["x"] }),
      reply({ colour: ["red", "blue"], size: ["s"] }),
      reply({ colour: ["__custom__"], size: ["s"] }, { colour: "  " }),
      reply({ colour: ["red"], size: ["__custom__"] }, { size: "x" }),
      reply({ colour: ["red"] }, { size: "typed" }),
      reply({ size: ["s"] }, { colour: 5 }),
      reply({ size: ["s"] }, { other: "x" }),
      reply(["red"]),
      reply({ colour: ["red"] }, "text"),
    ])
      expect(bad).toThrow("could not be used");
  });

  it("leaves out what an older phone still sends for an Other that was taken back", () => {
    const long = "x".repeat(10_001);
    expect(mobileQuestionReply({ kind: "answered", answers: { colour: ["red"] }, custom: { colour: long } }, prompt)).toEqual({ kind: "answered", answers: { colour: ["red"] } });
    expect(() => mobileQuestionReply({ kind: "answered", answers: { colour: [] }, custom: { colour: "teal" } }, prompt)).toThrow("Choose an answer or skip");
  });

  it("makes the string for a question exactly as the phone does", () => {
    const body = (file: string) => /function questionShape\([^]*?\): string \{([^]*?)\n\}/.exec(readFileSync(file, "utf8"))![1];
    expect(body("src/features/mobile/model/mobileWorkspace.ts")).toBe(body("../ante-mobile/src/features/workspace/questionShape.ts"));
  });

  it("an answer is for the question the phone showed, as it was published to it", async () => {
    const asked: UserQuestionPrompt = {
      requestId: 3, title: "Pick", autoResolveAt: 9,
      questions: [{ id: "q", prompt: "Which \u201cone\u201d?", multiSelect: false, allowCustom: true, options: [{ id: "a", label: "A", description: "first" }, { id: "b", label: "B" }] }, { ...prompt.questions[0], header: "Colour" }],
    };
    const live = { ...newSession("claude", "/w"), pendingQuestion: asked };
    // Over the wire, and with its fields in another order.
    const wire = JSON.parse(JSON.stringify((await mobileConversation(live.id, [live])).question));
    expect(questionIsAsShown(questionShape({ questions: wire.questions, title: wire.title }), asked)).toBe(true);
    expect(questionIsAsShown(undefined, asked)).toBe(true);
    expect(questionIsAsShown(questionShape(wire), { ...asked, questions: [{ ...asked.questions[0], prompt: "Which other?" }, asked.questions[1]] })).toBe(false);
    for (const other of [null, 5, {}, ""]) expect(questionIsAsShown(other, asked)).toBe(false);
  });
});

describe("phone permission modes", () => {
  it("never offers or accepts full-access", () => {
    expect(PHONE_RUNTIME_MODES).not.toContain("full-access");
    expect(PHONE_RUNTIME_MODES).toContain("supervised");
    expect(mobileChoice({ runtimeMode: "full-access" }).runtimeMode).toBeUndefined();
    // The phone's cap is auto: it may choose up to auto, never full-access.
    expect(PHONE_RUNTIME_MODES).toEqual(["supervised", "auto-accept-edits", "auto"]);
    expect(mobileChoice({ runtimeMode: "auto" }).runtimeMode).toBe("auto");
    expect(mobileChoice({ runtimeMode: "auto-accept-edits" }).runtimeMode).toBe("auto-accept-edits");
  });
  it("starts new sessions without full-access even when the desktop default has it", () => {
    expect(mobileNewSession("/tmp/p", "full-access").runtimeMode).toBe("supervised");
    expect(mobileNewSession("/tmp/p", "auto").runtimeMode).toBe("auto");
    expect(mobileNewSession("/tmp/p", "auto-accept-edits").runtimeMode).toBe("auto-accept-edits");
  });
});

it("publishes the saved look, its name and color together in the first phone catalog", async () => {
  const id = "custom-ante";
  const identity = { ...PLAIN_IDENTITY, glasses: "visor" };
  roster.push({ id, mascot: "fox", color: "blue", projects: [] });
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => key === IDENTITY_FALLBACK_KEY ? JSON.stringify({ [id]: identity }) : null,
  });
  try {
    const catalog = await mobileCatalog([]);
    expect(catalog[PHONE_ANTES].find((item) => item.id === id)).toMatchObject({
      id, name: "AnteVisor", color: identity.color, identity,
    });
  } finally {
    roster.pop();
    clearAnteIdentityCache();
    vi.unstubAllGlobals();
  }
});

describe("phone steering of full access", () => {
  it("refuses full-access sessions, whatever the casing, and allows the rest", () => {
    expect(phoneMaySteer({ runtimeMode: "full-access" })).toBe(false);
    expect(phoneMaySteer({ runtimeMode: " Full-Access " })).toBe(false);
    expect(phoneMaySteer({ runtimeMode: "auto" })).toBe(true);
    expect(phoneMaySteer({ runtimeMode: "supervised" })).toBe(true);
    expect(phoneMaySteer(undefined)).toBe(true);
  });

  it("publishes an Ante's session mode on the Ante, which is kept out of sessions", async () => {
    const ante = { id: "m1", mascot: "fox", color: "blue", projects: ["/tmp/ante-project"], sessionId: "ante-session" };
    const session = {
      ...newDefaultSession("/tmp/ante-project", "full-access"),
      id: "ante-session",
    };
    roster.push(ante);
    const catalog = await mobileCatalog([session]);
    expect(catalog.sessions.some((item) => item.id === session.id)).toBe(false);
    expect(catalog[PHONE_ANTES].find((item) => item.id === ante.id)?.runtimeMode).toBe("full-access");
  });
});

describe("mobileTurn (what the desktop-side gate reads)", () => {
  it("is the grant's origin and mode, never the session's setting or a queued bubble", async () => {
    const { mobileTurn } = await import("./mobileWorkspace");
    const grants = new TurnGrants();
    grants.begin("s", "desktop", "full-access");
    const session = {
      ...newDefaultSession("/tmp/p", "supervised"),
      id: "s",
      busy: true,
      blocks: [
        { id: "d", role: "user" as const, text: "go", origin: "desktop" as const },
        { id: "q", role: "user" as const, text: "phone", origin: "phone" as const },
      ],
      queuedMessages: [{ id: "q", blockId: "q", text: "phone", attachments: [], origin: "phone" as const }],
    };
    expect(mobileTurn(grants, session, "auto")).toEqual({ turnOrigin: "desktop", turnMode: "full-access", busy: true, phoneCap: "auto" });
    // Without a grant: the transcript minus queued bubbles, and the session's own mode.
    expect(mobileTurn(new TurnGrants(), session, "supervised")).toEqual({ turnOrigin: "desktop", turnMode: "supervised", busy: true, phoneCap: "supervised" });
    // After a phone steer the turn is the phone's, in the mode it began with.
    grants.steer("s", "phone");
    expect(mobileTurn(grants, session, "auto")).toEqual({ turnOrigin: "phone", turnMode: "full-access", busy: true, phoneCap: "auto" });
    expect(mobileTurn(grants, { ...session, busy: false }, "auto").busy).toBe(false);
  });

  it("names the phone that started the running turn, and none for one that a phone only joined", async () => {
    const { mobileTurn } = await import("./mobileWorkspace");
    const device = "11111111-1111-4111-8111-111111111111";
    const own = { id: "p", role: "user" as const, text: "go", origin: "phone" as const, appRequestId: `${device}:22222222-2222-4222-8222-222222222222` };
    const session = { ...newDefaultSession("/tmp/p", "auto"), id: "s", busy: true, blocks: [own] };
    const grants = new TurnGrants();
    grants.begin("s", "phone", "auto");
    expect(mobileTurn(grants, session, "auto")).toMatchObject({ turnOrigin: "phone", turnDevice: device });
    expect(mobileTurn(grants, { ...session, busy: false }, "auto")).not.toHaveProperty("turnDevice");
    const joined = new TurnGrants();
    joined.begin("s", "desktop", "auto");
    joined.steer("s", "phone");
    const mac = { id: "d", role: "user" as const, text: "go", origin: "desktop" as const };
    expect(mobileTurn(joined, { ...session, blocks: [mac] }, "auto")).not.toHaveProperty("turnDevice");
  });
});

describe("the catalog publishes phoneCap, remote and the owning Ante (round 5)", () => {
  it("publishes the cap per session: auto in a listed project, supervised for an Ante chat; remote for stored sessions too", async () => {
    const { setPhoneHome, recordCanonicalPaths, clearPhonePaths } = await import("../../antes/model/phonePaths");
    setPhoneHome("/Users/me");
    const live = newDefaultSession("/Users/me/code/app", "auto");
    live.id = "live";
    // The project list comes from the recents store; seed the canonical cache for the paths in play.
    recordCanonicalPaths({ "/Users/me": "/Users/me", "/Users/me/code/app": "/Users/me/code/app" });
    const ante = { id: "m9", mascot: "fox", color: "blue", projects: ["/Users/me/code/app"], sessionId: "ante-s" };
    roster.push(ante);
    const anteSession = { ...newDefaultSession("/Users/me", "auto"), id: "ante-s" };
    // What a window kept of an Ante's conversation is held to the same limit.
    const copy = { ...newDefaultSession("/Users/me/code/app", "auto"), id: "app-ante-s-antecopy-0a1b2c3d" };
    try {
      const catalog = await mobileCatalog([live, anteSession, copy], "auto", { isRemote: () => false });
      expect(catalog.sessions.find((entry) => entry.id === copy.id)).toMatchObject({ phoneCap: "supervised" });
      const item = catalog.sessions.find((entry) => entry.id === "live") as { phoneCap?: string } | undefined;
      expect(item?.phoneCap).toBe("auto");
      const ante = catalog[PHONE_ANTES].find((entry) => entry.id === "m9") as { phoneCap?: string };
      expect(ante.phoneCap).toBe("supervised");
    } finally {
      roster.length = 0;
      clearPhonePaths();
    }
  });
  it("names the Ante that owns its own conversation, what it launched and what its habit runs launched", async () => {
    const { sessionOwners } = await import("./mobileWorkspace");
    const { markHabitRun, clearHabitRun, noteHabitRunLaunch } = await import("../../antes/model/anteHabits");
    const run = { ...newDefaultSession("/Users/me", "full-access"), id: "run-1" };
    markHabitRun(run.id, "a1");
    noteHabitRunLaunch(run.id, { sessionId: "app-run-1-x", cwd: "/p", title: "t", harness: "claude" } as never);
    try {
      const owners = sessionOwners(
        [{ id: "a1", sessionId: "a1-s" }, { id: "gone", sessionId: "gone-s" }],
        new Map(),
        [run],
      );
      expect(owners.get("a1-s")).toBe("a1");
      expect(owners.get("gone-s")).toBe("gone");
      expect(owners.get("run-1")).toBe("a1");
      expect(owners.get("app-run-1-x")).toBe("a1");
      expect(owners.has("plain")).toBe(false);
    } finally {
      clearHabitRun(run.id);
    }
  });
  it("refuses a phone session.start in a new worktree (it is desktop-only, as worktrees.create is)", async () => {
    const { mobileWorkspaceChoice } = await import("./mobileWorkspace");
    await expect(mobileWorkspaceChoice("/p", { workspaceMode: "worktree" })).rejects.toThrow(/desktop/);
    await expect(mobileWorkspaceChoice("/p", {})).resolves.toEqual({});
  });
});
