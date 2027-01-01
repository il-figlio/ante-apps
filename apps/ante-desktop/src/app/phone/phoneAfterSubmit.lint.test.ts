import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { afterSubmit, failureReply } from "../../features/mobile/model/afterSubmit";

/**
 * M2 (review of be45658): every ledgered phone method's handler marks a failure that follows its
 * side effect as `afterSubmit`, so the host answers "Outcome unknown" and keeps the command's ID.
 * Without it the failure is coded `failed`, the phone forgets the ID, and a repeat (a second
 * cancel) can act on something else (a later turn).
 */
const rust = readFileSync(join(__dirname, "../../../src-tauri/src/mobile_access.rs"), "utf8");
const handlerSource = readFileSync(join(__dirname, "phoneCommandHandler.ts"), "utf8");
const app = readFileSync(join(__dirname, "../App.tsx"), "utf8");
const workspace = readFileSync(join(__dirname, "../../features/mobile/model/mobileWorkspace.ts"), "utf8");

function ledgeredMethods(): string[] {
  const block = rust.split("pub(crate) const LEDGERED_METHODS: &[&str] = &[")[1].split("];")[0];
  return [...block.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
}

/** The phone `command` handler (moved out of App.tsx), and the branch that handles `method`. */
const handler = handlerSource.slice(handlerSource.indexOf("export function createPhoneCommandHandler("));
function branch(method: string): string {
  if (method === "conversation.send") return handler.slice(handler.indexOf('if (method !== "conversation.send")'));
  const at = handler.search(new RegExp(`if \\((method === "[^"]+" \\|\\| )*method === "${method.replace(".", "\\.")}"`));
  expect(at, method).toBeGreaterThan(0);
  const rest = handler.slice(at + 1);
  const next = rest.search(/\n {4}if \(method/);
  return rest.slice(0, next < 0 ? undefined : next);
}

const usage = readFileSync(join(__dirname, "../../features/mobile/model/mobileUsageLimit.ts"), "utf8");

/**
 * RC4-F1: wrap only what follows the point of no return. A single-step effect that fails changed
 * nothing, so its own error stays coded (`failed`) and the same command can be retried. A method
 * with no step after its effect is pinned UNWRAPPED; a method with later steps is pinned wrapped.
 */
const SINGLE_STEP: Record<string, string[]> = {
  "session.rename": ["await renameSession(conversationId, title);"],
  "session.delete": ['await onRemoveHistorySession(target.id, mode, true, "cli")'],
  "session.archive": ['await onRemoveHistorySession(target.id, mode, true, "cli")'],
  "session.answerQuestion": ["onQuestionReply(live.id, question.requestId, reply);"],
  "session.keepQuestionOpen": ["onQuestionInteraction(live.id, question.requestId);"],
};

/** Methods whose handler is elsewhere, with where its coverage is and why. */
const ELSEWHERE: Record<string, () => void> = {
  // useMobileWorkspace.ts runs git actions; only steps after the first successful git call are wrapped.
  "project.gitAction": () => {
    const action = workspace.slice(workspace.indexOf("export async function mobileProjectGitAction"));
    // Single git calls stay unwrapped: their own failure is coded `failed` with git's message.
    for (const call of ["await gitStageAll(cwd, false);", "await gitUnstageAll(cwd, false);", "await gitCommit(cwd, message, false, undefined, undefined, false);"])
      expect(action).toContain(call);
    expect(action).not.toMatch(/afterSubmit\(\(\) => git(Commit|StageAll|UnstageAll)/);
    // The multi-path loop: the first path is unwrapped, only the rest is wrapped.
    expect(action).toContain("if (first !== undefined) await run(cwd, first, false);");
    expect(action).toMatch(/await afterSubmit\(async \(\) => \{\s*for \(const path of rest\) await run\(cwd, path, false\);/);
  },
  // The resume is wrapped inside recoverMobileUsage; validation before it is not.
  "session.resumeUsage": () => {
    expect(usage).toContain("await afterSubmit(() => options.resume(session.id, true))");
    expect(usage.split("afterSubmit(")[0]).toContain("validateMobileUsageLimit(session, options.token, automatic);");
    expect(branch("session.resumeUsage")).not.toContain("afterSubmit(");
  },
  "session.resumeUsageAtReset": () => ELSEWHERE["session.resumeUsage"](),
};

// RS-L1 (review of 5ada288): these tests read phoneCommandHandler.ts, so App.tsx must actually wire it,
// and must not carry a second, inline handler that the tests would not see.
describe("App wires the linted phone handler", () => {
  it("App.tsx passes createPhoneCommandHandler as the phone command handler", () => {
    expect(app).toContain("command: createPhoneCommandHandler(() => ({");
    expect(app).not.toMatch(/command: async \(method/);
  });
});

describe("every ledgered phone method wraps its post-effect steps, and only those (M2, RC4-F1)", () => {
  const methods = ledgeredMethods();
  it("reads the ledgered methods from the desktop", () => {
    expect(methods).toContain("session.cancel");
    expect(methods).toContain("project.gitAction");
    expect(methods.length).toBeGreaterThanOrEqual(12);
  });
  for (const method of methods)
    it(`${method}: its post-effect steps are wrapped in afterSubmit, its first effect is not`, () => {
      if (ELSEWHERE[method]) return ELSEWHERE[method]();
      if (SINGLE_STEP[method]) {
        for (const call of SINGLE_STEP[method]) {
          expect(branch(method), method).toContain(call);
          expect(branch(method), method).not.toContain(`afterSubmit(() => ${call}`);
        }
        expect(branch(method), method).not.toContain("afterSubmit(");
        return;
      }
      expect(branch(method), method).toContain("afterSubmit(");
    });
  it("cancel wraps the whole stop, including its synchronous part (D2)", () => {
    expect(branch("session.cancel")).toMatch(/await afterSubmit\(async \(\) => \{ await onStop\(session\.id\); \}\)/);
    expect(branch("session.cancel")).not.toMatch(/const stopping = onStop\(/);
  });
  it("configure applies its first change before the wrap and wraps the later ones", () => {
    expect(branch("session.configure")).toMatch(/firstChange\?\.\(\);\s*if \(laterChanges\.length > 0\)\s*await afterSubmit\(async \(\) => \{\s*for \(const change of laterChanges\) change\(\);/);
  });
  it("a cancel that fails after its stop is reported after-submit (the host answers \"Outcome unknown\")", async () => {
    let stopped = false;
    const onStop = async () => {
      stopped = true;
      throw new Error("Could not stop the provider process");
    };
    const error = await afterSubmit(async () => { await onStop(); }).catch((reason: unknown) => reason);
    expect(stopped).toBe(true);
    expect(failureReply(error)).toEqual({ ok: false, error: "Could not stop the provider process", afterSubmit: true });
  });
});
