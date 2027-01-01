import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TurnOrigin } from "../../antes/model/turnOrigin";
import { phoneMaySteerInto, TurnGrants } from "../../antes/model/turnOrigin";

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
const events = vi.hoisted(() => ({ handlers: new Map<string, (e: { payload: unknown }) => void>() }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, handler: (e: { payload: unknown }) => void) => {
    events.handlers.set(name, handler);
    return () => events.handlers.delete(name);
  }),
}));

import {
  pinProjectForPhone,
  reportTurnBoundary,
  phoneSandboxCached,
  refreshPhoneSandbox,
  resetPhoneSandboxCache,
  sandboxClaim,
  SANDBOX_SETTING_EVENT,
  turnSandboxed,
  watchPhoneSandbox,
} from "./phoneSandbox";

beforeEach(() => {
  mocks.invoke.mockReset();
  resetPhoneSandboxCache();
});
afterEach(() => resetPhoneSandboxCache());

describe("which turns are sandboxed", () => {
  it("only a phone-origin turn, and only with the setting on", () => {
    const origins: Array<TurnOrigin | undefined> = ["phone", "desktop", "habit", undefined];
    for (const origin of origins) {
      expect(turnSandboxed(origin, true), String(origin)).toBe(origin === "phone");
      expect(turnSandboxed(origin, false), String(origin)).toBe(false);
    }
  });
});

describe("what the spawn call sends to Rust (S5)", () => {
  it("is the raw phone-origin claim, whatever this window's cached setting says", async () => {
    const origins: Array<TurnOrigin | undefined> = ["phone", "desktop", "habit", undefined];
    for (const cached of [true, false]) {
      mocks.invoke.mockResolvedValue(cached);
      await refreshPhoneSandbox();
      for (const origin of origins) {
        expect(sandboxClaim(origin), `${String(origin)} cached=${cached}`).toBe(origin === "phone");
      }
    }
  });
});

describe("the setting", () => {
  it("is on until read, and reads what the desktop says", async () => {
    expect(phoneSandboxCached()).toBe(true);
    mocks.invoke.mockResolvedValue(false);
    expect(await refreshPhoneSandbox()).toBe(false);
    expect(mocks.invoke).toHaveBeenCalledWith("mobile_sandbox_phone_turns");
    expect(phoneSandboxCached()).toBe(false);
    mocks.invoke.mockResolvedValue(true);
    expect(await refreshPhoneSandbox()).toBe(true);
  });

  it("fails closed: an unreadable setting counts as on", async () => {
    mocks.invoke.mockResolvedValue(false);
    await refreshPhoneSandbox();
    mocks.invoke.mockRejectedValue(new Error("no desktop"));
    expect(await refreshPhoneSandbox()).toBe(true);
    expect(phoneSandboxCached()).toBe(true);
  });
});

describe("a phone message and a running turn that is not sandboxed", () => {
  const running = { busy: true, origin: "desktop" as const, mode: "auto" as const };
  it("does not ride an unsandboxed turn when the sandbox is on; it waits for its own", () => {
    expect(phoneMaySteerInto(running, "auto", true)).toBe(false);
    expect(phoneMaySteerInto({ ...running, sandboxed: false }, "auto", true)).toBe(false);
    expect(phoneMaySteerInto({ ...running, sandboxed: true }, "auto", true)).toBe(true);
  });
  it("is unchanged with the sandbox off, and an idle session always starts its own turn", () => {
    expect(phoneMaySteerInto(running, "auto", false)).toBe(true);
    expect(phoneMaySteerInto(running, "auto")).toBe(true);
    expect(phoneMaySteerInto({ ...running, busy: false }, "auto", true)).toBe(true);
    // The mode cap still applies.
    expect(phoneMaySteerInto({ ...running, mode: "full-access", sandboxed: true }, "auto", true)).toBe(false);
  });
  it("the grant records whether the turn's process is sandboxed", () => {
    const grants = new TurnGrants();
    const session = { id: "s", busy: true, runtimeMode: "auto" as const, blocks: [], queuedMessages: [] };
    grants.begin("s", "phone", "auto", true);
    expect(grants.turnOf(session).sandboxed).toBe(true);
    grants.begin("s", "desktop", "auto");
    expect(grants.turnOf(session).sandboxed).toBe(false);
    grants.end("s");
    expect(grants.turnOf(session).sandboxed).toBe(false);
  });
});

describe("the per-window cache follows the stored setting", () => {
  it("is invalidated when another window changes it, in both directions", async () => {
    const stop = watchPhoneSandbox();
    await Promise.resolve();
    const fire = events.handlers.get(SANDBOX_SETTING_EVENT)!;
    expect(fire).toBeTypeOf("function");
    fire({ payload: false });
    expect(phoneSandboxCached()).toBe(false);
    fire({ payload: true });
    expect(phoneSandboxCached()).toBe(true);
    // Anything that is not an explicit false counts as on.
    fire({ payload: false });
    fire({ payload: null });
    expect(phoneSandboxCached()).toBe(true);
    stop();
    expect(events.handlers.has(SANDBOX_SETTING_EVENT)).toBe(false);
  });
});

describe("turn boundaries and project pins reach Rust", () => {
  it("reports a desktop turn's start and any turn's end for the session", () => {
    mocks.invoke.mockResolvedValue(undefined);
    reportTurnBoundary("s1", "desktop-begin");
    reportTurnBoundary("s1", "end");
    expect(mocks.invoke).toHaveBeenCalledWith("phone_turn_boundary", { sessionId: "s1", kind: "desktop-begin" });
    expect(mocks.invoke).toHaveBeenCalledWith("phone_turn_boundary", { sessionId: "s1", kind: "end" });
  });
  it("never throws when Rust is not there", () => {
    mocks.invoke.mockRejectedValue(new Error("no tauri"));
    expect(() => reportTurnBoundary("s1", "end")).not.toThrow();
    expect(() => pinProjectForPhone("/p", false)).not.toThrow();
  });
  it("records a project, replacing only when it is added afresh", () => {
    mocks.invoke.mockResolvedValue(undefined);
    pinProjectForPhone("/p", true);
    expect(mocks.invoke).toHaveBeenCalledWith("phone_pin_project", { path: "/p", replace: true });
  });
});
