// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { beforeEach, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => undefined as unknown));
vi.mock("@tauri-apps/api/core", async (original) => ({ ...(await original<object>()), invoke, isTauri: () => true }));

import { registerBuiltinHarnesses } from "../../../integrations/harness/core/register";
import * as registry from "../../../integrations/harness/core/registry";
import { harnessUnavailableHint, probeHarnessAvailability } from "../../../integrations/harness/core/availability";
import { isHarnessAvailable, setHarnessAvailability, type HarnessAvailability } from "../../../integrations/harness/core/availabilityState";
import { isHarnessSurfaceVisible, setShowOtherHarnessesForTests } from "../../settings/model/otherHarnesses";
import { firstEnabledHarness, isPickerProviderVisible, modelCatalog, saveDefaultModel, defaultSessionChoice, showProviderInModelPicker } from "./models";
import { isRetiredHarness, retiredNotice } from "./retiredHarnesses";
import { HARNESSES, newSession, type HarnessId } from "./session";
import { shouldAskOutgoingAgent, chooseHandoffBrief } from "./handoff";
import { mobileChoice } from "../../mobile/model/mobileWorkspace";

const GONE = ["pi", "omp", "fx"] as const;
const everything = () => Object.fromEntries(HARNESSES.map((id) => [id, true])) as HarnessAvailability;

beforeEach(() => {
  localStorage.clear();
  invoke.mockClear();
  setShowOtherHarnessesForTests(true);
  setHarnessAvailability(everything());
  registerBuiltinHarnesses();
});

it("knows the three, and only them", () => {
  expect(HARNESSES.filter(isRetiredHarness)).toEqual([...GONE]);
  expect(GONE.map(retiredNotice)).toEqual(["Ante no longer runs Pi.", "Ante no longer runs omp.", "Ante no longer runs fx."]);
});

it("starts none of them, whichever way it is asked", async () => {
  for (const harness of GONE) {
    const turn = {
      harness,
      sessionId: `chat-${harness}`,
      cwd: "/p",
      model: "m",
      prompt: "go",
      text: "go",
      runtimeMode: "full-access" as const,
      onEvent: () => {},
      isCurrentTurn: () => true,
    };
    const ways: Record<string, () => Promise<unknown>> = {
      send: () => registry.sendHarnessTurn(turn as never),
      plan: () => registry.sendHarnessTurn({ ...turn, intent: "plan" } as never),
      steer: () => registry.steerHarnessTurn(turn as never),
      compact: () => registry.compactHarnessContext(turn as never),
      rewind: () => registry.rewindHarnessLastTurn(turn as never),
      aside: () => registry.runHarnessTextPrompt(turn as never),
    };
    for (const [way, start] of Object.entries(ways))
      await expect(start(), `${harness} ${way}`).rejects.toThrow(retiredNotice(harness));
    // These have nothing to say: they do nothing, or another agent does it.
    await registry.generateHarnessTitle(harness, turn as never).catch(() => null);
    await registry.refreshHarnessCatalogs([harness]);
    await registry.warmupHarnessText(harness, "/p").catch(() => null);
    await registry.forgetHarnessSession(harness, turn.sessionId);
    expect(registry.isLiveHarness(harness)).toBe(false);
    expect(registry.canRunHarnessTextPrompt(harness)).toBe(false);
  }
  await probeHarnessAvailability({ force: true });
  const programs = invoke.mock.calls.filter(([command, args]) =>
    /harness_(spawn|exec|update)|harness_resolve_(pi|omp|fx)$/.test(String(command)) &&
    /pi|omp|fx/.test(`${String(command).slice(16)} ${(args as { binaryProvider?: string } | undefined)?.binaryProvider ?? ""}`));
  expect(programs).toEqual([]);
});

it("offers none of them, also where they are installed and other agents are shown", () => {
  for (const id of GONE) {
    expect(isHarnessAvailable(id)).toBe(false);
    expect(isHarnessSurfaceVisible(id)).toBe(false);
    expect(harnessUnavailableHint(id)).toBe(retiredNotice(id));
    expect(isPickerProviderVisible(id)).toBe(false);
    // Not even for the chat that ran on it, and not before the first look at what is installed.
    expect(showProviderInModelPicker(id, true, false, true)).toBe(false);
    expect(firstEnabledHarness(undefined, id)).not.toBe(id);
    expect(modelCatalog().map((entry) => entry.id)).not.toContain(id);
    expect(mobileChoice({ harness: id, model: "m" }).harness).toBeUndefined();
    expect(mobileChoice({ harness: "claude", model: "m" }).harness).toBe("claude");
    localStorage.setItem("ante-desktop.lastModel", JSON.stringify({ harness: id, model: "m" }));
    saveDefaultModel(id, "m");
    expect(isRetiredHarness(defaultSessionChoice("/p").harness)).toBe(false);
  }
});

it("makes the note for the next agent from the saved chat", () => {
  for (const from of GONE) {
    const chat = {
      ...newSession("claude", "/p"),
      pendingSwitch: { from: from as HarnessId, fromModel: "m" },
      blocks: [
        { id: "u", role: "user" as const, text: "Rename the parser" },
        { id: "a", role: "assistant" as const, text: "The parser is now called Reader." },
      ],
    };
    // Asked only of an agent that is live (App), and these are not.
    expect(shouldAskOutgoingAgent(chat) && registry.isLiveHarness(from)).toBe(false);
    expect(chooseHandoffBrief("", chat, "Go on")).toContain("The parser is now called Reader.");
  }
});

it("refuses in the app before anything of a message is taken", () => {
  const app = readFileSync("src/app/App.tsx", "utf8");
  const submit = app.indexOf("if (isRetiredHarness(storedCurrent.harness)) return reject(chooseAnother(storedCurrent.harness));");
  expect(submit).toBeGreaterThan(0);
  expect(submit).toBeLessThan(app.indexOf("const commitSubmittedTurn = () => {"));
  expect(app).toContain("if (isRetiredHarness(automation.harness))");
  expect(app).toContain("one && isRetiredHarness(one.harness)");
  expect(readFileSync("src/app/hooks/useAnteHabits.ts", "utf8")).toContain("if (isRetiredHarness(run.harness)) throw");
});
