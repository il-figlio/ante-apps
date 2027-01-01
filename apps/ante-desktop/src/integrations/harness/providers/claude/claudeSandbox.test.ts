import { afterEach, beforeEach, expect, it, vi } from "vitest";

/**
 * A phone-origin turn (`sandbox: true`) starts Claude under the phone sandbox and a
 * desktop turn (no flag) does not; a live child is never shared across the two.
 */
const sent: string[] = [];
const spawnedSandbox: Array<boolean | undefined> = [];
let onLine: ((line: string) => void) | undefined;
const writeChild = vi.fn(async (_id: string, line: string) => {
  sent.push(line);
});

// What Rust answers to "would this phone turn reuse an unsandboxed process while the setting is on?".
let mismatch = false;

vi.mock("../../core/child", () => ({
  sandboxMismatch: async (_id: string, claim: boolean) => claim && mismatch,
  resolveClaudeBinary: async () => ({ path: "/fake/claude" }),
  spawnChild: async (
    _id: string,
    _path: string,
    _args: string[],
    _cwd: string,
    _account: unknown,
    _provider: unknown,
    _store: unknown,
    _devin: unknown,
    sandbox?: boolean,
  ) => {
    spawnedSandbox.push(sandbox);
  },
  killChild: async () => undefined,
  unwatchChild: () => undefined,
  watchChild: (_id: string, line: (l: string) => void) => {
    onLine = line;
  },
  writeChild,
}));

const { sendClaudeTurn, stopClaudeSession, __claudeTestReset } = await import("./claude");

const parse = () => sent.map((line) => JSON.parse(line) as Record<string, unknown>);
const emit = (rec: Record<string, unknown>) => onLine!(JSON.stringify(rec));
const waitFor = async (pred: () => boolean, label: string) => {
  for (let i = 0; i < 200; i++) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timed out waiting for ${label}`);
};

async function runTurn(sandbox: boolean | undefined) {
  const before = sent.length;
  const turn = sendClaudeTurn({
    sessionId: "s1",
    cwd: "/repo",
    model: "claude:claude-sonnet-5",
    modelSettings: {},
    runtimeMode: "auto",
    text: "hello",
    attachments: [],
    ...(sandbox === undefined ? {} : { sandbox }),
    onEvent: () => undefined,
  });
  // A fresh child answers its initialize; a reused one goes straight to the prompt.
  await waitFor(
    () =>
      parse()
        .slice(before)
        .some((m) => (m.request as { subtype?: string } | undefined)?.subtype === "initialize" || m.type === "user"),
    "initialize or prompt",
  );
  if (parse().slice(before).some((m) => (m.request as { subtype?: string } | undefined)?.subtype === "initialize")) {
    emit({ type: "system", subtype: "init", session_id: "sess_1" });
    emit({ type: "control_response", response: { subtype: "success", request_id: "ante_1" } });
  }
  await waitFor(() => parse().slice(before).some((m) => m.type === "user"), "user prompt");
  emit({ type: "result", subtype: "success", session_id: "sess_1" });
  await turn;
}

beforeEach(() => {
  sent.length = 0;
  spawnedSandbox.length = 0;
  onLine = undefined;
  mismatch = false;
  __claudeTestReset();
});

afterEach(async () => {
  await stopClaudeSession("s1");
  __claudeTestReset();
});

it("starts a sandboxed child for a phone-origin turn and an unsandboxed one for a desktop turn", async () => {
  await runTurn(true);
  expect(spawnedSandbox).toEqual([true]);
  await stopClaudeSession("s1");
  await runTurn(undefined);
  expect(spawnedSandbox).toEqual([true, false]);
});

it("restarts the child when the next turn's sandboxing differs, and reuses it when it matches", async () => {
  await runTurn(undefined);
  await runTurn(undefined);
  expect(spawnedSandbox).toEqual([false]);
  // A phone turn does not ride the desktop's unsandboxed child.
  await runTurn(true);
  expect(spawnedSandbox).toEqual([false, true]);
  await runTurn(true);
  expect(spawnedSandbox).toEqual([false, true]);
  // And a desktop turn does not run in the phone's sandbox.
  await runTurn(undefined);
  expect(spawnedSandbox).toEqual([false, true, false]);
});

it("restarts a phone turn's child when Rust says it was started unsandboxed and the setting is now on (R9-F3)", async () => {
  await runTurn(true);
  await runTurn(true);
  expect(spawnedSandbox).toEqual([true]);
  mismatch = true;
  await runTurn(true);
  expect(spawnedSandbox).toEqual([true, true]);
  // A desktop turn is never asked about.
  mismatch = true;
  await runTurn(undefined);
  expect(spawnedSandbox).toEqual([true, true, false]);
});
