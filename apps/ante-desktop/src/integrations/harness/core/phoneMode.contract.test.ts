import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { HARNESSES, type HarnessId, type RuntimeMode } from "../../../features/sessions/model/session";
import {
  PHONE_SAFE_HARNESSES,
  phoneSafeHarness,
  phoneTurnMode,
} from "../../../features/antes/model/turnOrigin";
import { runtimeModeToPermission } from "../providers/claude/claudeProtocol";
import { runtimeModeToCodexConfig } from "../providers/codex/codexProtocol";
import { antePermissionMode, antePolicy } from "../providers/ante/anteProtocol";

vi.mock("../child", () => ({
  resolveCursorBinary: async () => ({ path: "/fake" }),
  spawnChild: async () => undefined,
  killChild: async () => undefined,
  unwatchChild: () => undefined,
  watchChild: () => undefined,
  writeChild: async () => undefined,
}));

/**
 * The permission contract per harness, as read from its adapter (RELEASE_GATE.md
 * 1.5). A harness is phone-safe only when it honours the runtime mode, so a phone
 * turn capped at auto (owner decision, round 4: full-access is the one thing the
 * cap keeps out) really runs at auto and not above: a harness that ignores the
 * mode behaves like full-access. Adding a harness fails the first test until it
 * has a row.
 */
const CONTRACT: Record<HarnessId, { verified: boolean; why: string }> = {
  claude: { verified: true, why: "acceptEdits prompts for Bash; the mode is applied per turn" },
  codex: { verified: true, why: "honours the mode: supervised is untrusted + read-only; auto-accept-edits and auto run shell in its sandbox (accepted by the owner at the auto cap)" },
  ante: { verified: true, why: "honours the mode: strict until auto; auto-accept-edits asks about an edit outside the project; its auto behaviour (edit tools on any path) is accepted by the owner under the auto cap" },
  cursor: { verified: false, why: "client-side only; auto runs edit tools on any path" },
  grok: { verified: false, why: "client-side only; auto has no cwd scope; autoMode is set when the session is opened" },
  hermes: { verified: false, why: "no write scope; as grok" },
  antigravity: { verified: false, why: "provider scope not verified" },
  devin: { verified: false, why: "/compact runs under the previous mode; provider scope not verified" },
  opencode: { verified: false, why: "errors applying the mode are swallowed on resume" },
  fx: { verified: false, why: "Ante no longer runs it" },
  pi: { verified: false, why: "Ante no longer runs it" },
  omp: { verified: false, why: "Ante no longer runs it" },
};

describe("harness permission contract (G0)", () => {
  it("every harness has a declared contract, and the phone-safe list is exactly the verified ones", () => {
    expect(Object.keys(CONTRACT).sort()).toEqual([...HARNESSES].sort());
    expect([...PHONE_SAFE_HARNESSES].sort()).toEqual(
      HARNESSES.filter((id) => CONTRACT[id].verified).sort(),
    );
    for (const id of HARNESSES) expect(phoneSafeHarness(id), id).toBe(CONTRACT[id].verified);
    expect(phoneSafeHarness("nonsense")).toBe(false);
    expect(phoneSafeHarness(undefined)).toBe(false);
  });

  it("the Rust list is the same list", () => {
    const rust = readFileSync(new URL("../../../../src-tauri/src/mobile_access.rs", import.meta.url), "utf8");
    const listed = /const PHONE_SAFE_HARNESSES: \[&str; \d+\] = \[([^\]]*)\]/.exec(rust)![1]
      .split(",")
      .map((entry) => entry.trim().replace(/"/g, ""))
      .filter(Boolean);
    expect(listed.sort()).toEqual([...PHONE_SAFE_HARNESSES].sort());
  });

  it("claude: below auto the mode never carries a permissive flag", () => {
    for (const mode of ["supervised", "auto-accept-edits"] as const)
      expect(runtimeModeToPermission(mode)).not.toMatch(/bypass|auto$/i);
    expect(runtimeModeToPermission("supervised")).toBe("default");
    expect(runtimeModeToPermission("auto-accept-edits")).toBe("acceptEdits");
    expect(runtimeModeToPermission("nonsense" as RuntimeMode)).toBe("default");
  });

  it("codex honours the mode, and a phone turn gets at most auto (full-access is clamped down)", () => {
    expect(runtimeModeToCodexConfig("supervised")).toMatchObject({ approvalPolicy: "untrusted", sandbox: "read-only" });
    const ctx = { projectPaths: ["/p/app"], home: "/h", canonical: (path: string) => path };
    for (const harness of ["codex", "claude", "ante"] as const) {
      const at = (runtimeMode: RuntimeMode, cwd = "/p/app") => phoneTurnMode({ runtimeMode, cwd, harness }, ctx);
      expect(at("supervised")).toBe("supervised");
      expect(at("auto-accept-edits")).toBe("auto-accept-edits");
      expect(at("auto")).toBe("auto");
      expect(at("full-access")).toBe("auto");
      // Outside a listed project it is supervised, on every harness.
      expect(at("auto", "/elsewhere")).toBe("supervised");
    }
  });

  it("ante: strict below auto; supervised asks for edits too", () => {
    for (const mode of ["supervised", "auto-accept-edits"] as const) expect(antePermissionMode(mode)).toBe("strict");
    expect(antePolicy("auto-accept-edits", false, "Bash")).toBe("ask");
    expect(antePolicy("supervised", false, "Edit")).toBe("ask");
  });
});
