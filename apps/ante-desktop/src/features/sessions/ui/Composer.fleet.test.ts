// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ComposerTurnOptions } from "../model/session";
import { getComposerMode, setComposerMode } from "../model/draftCache";
import { fleetLaunchFailure, needsLocalWorktrees, worktreeProblem } from "../../parallel/model/fleetLaunch";

const git = vi.hoisted(() => ({
  answer: vi.fn(),
  state: vi.fn(),
}));
const repo = { current: "main", detached: false, branches: [{ name: "main", current: true, remote: null }] };

vi.mock("@tauri-apps/api/core", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("@tauri-apps/api/core")>();
  return {
    ...original,
    invoke: (command: string, args?: unknown) =>
      command === "git_branches" ? git.answer(args) : command === "claude_mcp_list"
        ? Promise.resolve("")
        : command === "mcp_discover"
          ? Promise.resolve([])
          : original.invoke(command, args),
  };
});
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({ onDragDropEvent: async () => () => {} }),
}));
vi.mock("../../source-control/hooks/useProjectBranches", () => ({
  useProjectBranchesState: () => git.state(),
}));

import { Composer } from "./Composer";
import { emptyRoster, saveRoster } from "../../parallel/model/roster";
import { fleetCaption } from "../../parallel/ui/FleetChip";
import { setShowOtherHarnessesForTests } from "../../settings/model/otherHarnesses";

describe("Composer run modes (G-9, G-10, G-11)", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubEnv("VITE_EXPERIMENTAL_GROUP_RUNS", "1");
    git.answer.mockReset().mockResolvedValue(repo);
    git.state.mockReset().mockReturnValue({ branches: repo, settled: true });
    localStorage.clear();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    setShowOtherHarnessesForTests(null);
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  const render = async (onSubmit = vi.fn(() => true), extra: object = {}) => {
    await act(async () =>
      root.render(
        createElement(Composer, {
          focused: true,
          harness: "claude",
          model: "claude:opus-5-5",
          modelSettings: { effort: "high" },
          runtimeMode: "supervised",
          cwd: "/repo",
          executionCwd: "/repo",
          initialDraft: "compare caches",
          hideProjectPicker: true,
          hideBranchPicker: true,
          onFocus: vi.fn(),
          onCwdChange: vi.fn(),
          onModelChange: vi.fn(),
          onRuntimeModeChange: vi.fn(),
          onSubmit,
          ...extra,
        }),
      ),
    );
    return onSubmit;
  };

  const openPlus = async () =>
    act(async () =>
      container
        .querySelector<HTMLButtonElement>('[aria-label="Add files or choose a mode"]')!
        .click(),
    );
  const send = async () =>
    act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Send"]')!.click(),
    );

  const choose = async (kind: "parallel" | "council") => {
    await openPlus();
    await act(async () => document.querySelector<HTMLButtonElement>(`[data-fleet-menu="${kind}"]`)!.click());
  };
  const enter = async () => act(async () => {
    container.querySelector("textarea")!.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    );
  });

  it("defaults to a single composer, no group menu, and refuses typed group commands", async () => {
    vi.stubEnv("VITE_EXPERIMENTAL_GROUP_RUNS", "");
    const onSubmit = await render(undefined, { initialDraft: "/orchestrator check the build" });
    expect(container.querySelector("[data-fleet-chip]")).toBeNull();
    await openPlus();
    expect(document.querySelector("[data-composer-plus]")?.textContent).not.toMatch(/Parallel|Delegate|Swarm|Council/);
    await openPlus();
    await enter();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(git.answer).not.toHaveBeenCalled();
    expect(container.querySelector("textarea")?.value).toBe("/orchestrator check the build");
    expect(container.textContent).toContain("Group runs are unavailable");
  });

  it("never sends a retained group draft as a single chat without an explicit conversion", async () => {
    vi.stubEnv("VITE_EXPERIMENTAL_GROUP_RUNS", "");
    const sessionId = "kept-swarm";
    setComposerMode(sessionId, {
      plan: false, delegate: false, operator: false, workers: 2,
      fleet: { kind: "swarm", cap: 2, items: "alpha\nbeta", check: false },
    });
    const onSubmit = await render(undefined, { sessionId });
    await send();
    await enter();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(getComposerMode(sessionId)?.fleet.kind).toBe("swarm");
    const convert = Array.from(container.querySelectorAll("button")).find(button => button.textContent === "Move to a single draft");
    await act(async () => convert!.click());
    expect(container.querySelector("textarea")?.value).toBe("compare caches\n\nItems:\nalpha\nbeta");
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("blocks worktree-only modes in a plain folder and keeps read-only Council available", async () => {
    git.state.mockReturnValue({ settled: true, branches: null });
    const onSubmit = await render(undefined, { onMachineChange: vi.fn() });
    await openPlus();
    expect(document.querySelector<HTMLButtonElement>('[data-fleet-menu="parallel"]')?.disabled).toBe(true);
    expect(document.querySelector('[data-fleet-menu="parallel"]')?.textContent).toContain("Open a Git project");
    await openPlus();
    await act(async () => container.querySelector<HTMLButtonElement>("[data-fleet-chip]")!.click());
    const find = (name: string) => Array.from(document.querySelectorAll<HTMLButtonElement>('[data-fleet-popover] [role="radio"]'))
      .find(option => option.textContent === name)!;
    expect(find("Parallel").disabled).toBe(true);
    expect(find("Swarm").disabled).toBe(true);
    expect(find("Council").disabled).toBe(false);
    await act(async () => find("Council").click());
    await act(async () => container.querySelector<HTMLButtonElement>("[data-fleet-chip]")!.click());
    await send();
    expect(onSubmit).toHaveBeenCalledOnce();
    expect(git.answer).not.toHaveBeenCalled();
  });

  it("rechecks the project before send and leaves the draft and selection intact", async () => {
    git.answer.mockRejectedValue(new Error("fatal: not a git repository"));
    const onDraftChange = vi.fn();
    const onSubmit = await render(undefined, { onDraftChange, executionCwd: "/repo/active-worktree" });
    await choose("parallel");
    await send();
    expect(git.answer).toHaveBeenCalledWith({ cwd: "/repo" });
    expect(onSubmit).not.toHaveBeenCalled();
    expect(container.querySelector("textarea")?.value).toBe("compare caches");
    expect(container.querySelector("[data-fleet-chip]")?.textContent).toContain("Parallel");
    expect(container.querySelectorAll('[role="alert"]')).toHaveLength(1);
    expect(container.textContent).toContain("Open a Git project");
    expect(container.textContent).not.toContain("fatal:");
    expect(onDraftChange).not.toHaveBeenCalledWith("");
    git.answer.mockResolvedValue(repo);
    await enter();
    expect(onSubmit).toHaveBeenCalledOnce();
    expect(container.querySelector("textarea")?.value).toBe("");
  });

  it("requires a repository for Council editing and retains the read-only option", async () => {
    saveRoster("/repo", { ...emptyRoster(), council: { ...emptyRoster().council, worktrees: true } });
    git.state.mockReturnValue({ settled: true, branches: null });
    git.answer.mockResolvedValue(null);
    const onSubmit = await render();
    await choose("council");
    expect(container.textContent).toContain("turn off editing in Council");
    await enter();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("does not double-submit or erase edits while Git is answering", async () => {
    let finish!: () => void;
    git.answer.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(repo); }));
    const onSubmit = await render();
    await choose("parallel");
    await enter();
    await enter();
    expect(git.answer).toHaveBeenCalledOnce();
    const textarea = container.querySelector("textarea")!;
    await act(async () => {
      textarea.value = "compare caches and the queue";
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
      finish();
    });
    expect(onSubmit).not.toHaveBeenCalled();
    expect(textarea.value).toBe("compare caches and the queue");
    expect(container.querySelector("[data-fleet-chip]")?.textContent).toContain("Parallel");
    await enter();
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith(
      "compare caches and the queue",
      [],
      expect.objectContaining({ parallel: { count: 3 } }),
    );
  });

  it("keeps a failed asynchronous run in its original mode and retries only on a new gesture", async () => {
    const onDraftChange = vi.fn();
    const onSubmit = vi.fn()
      .mockImplementationOnce((_text: string, _files: unknown[], options: ComposerTurnOptions) => {
        options.onParallelLaunch?.(Promise.resolve("Could not start the parallel run."));
        return true;
      }).mockReturnValue(true);
    await render(onSubmit, { onDraftChange });
    await choose("parallel");
    await send();
    expect(container.querySelector("textarea")?.value).toBe("compare caches");
    expect(onDraftChange).not.toHaveBeenCalledWith("");
    expect(container.querySelectorAll('[role="alert"]')).toHaveLength(1);
    expect(container.textContent).toContain("Could not start the parallel run");
    expect(onSubmit).toHaveBeenCalledOnce();
    await send();
    expect(onSubmit).toHaveBeenCalledTimes(2);
    expect(onSubmit.mock.calls.map(call => call[2].parallel)).toEqual([{ count: 3 }, { count: 3 }]);
    expect(container.querySelector("textarea")?.value).toBe("");
  });

  it("does not save a council as a draft, which would be sent to one agent", async () => {
    const onSaveDraft = vi.fn(() => true);
    await render(undefined, { canSaveDraft: true, onSaveDraft });
    await openPlus();
    await act(async () => document.querySelector<HTMLButtonElement>('[data-composer-plus] [data-fleet-menu="council"]')!.click());
    const textarea = container.querySelector("textarea")!;
    await act(async () => {
      textarea.value = "/draft compare caches";
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(onSaveDraft).not.toHaveBeenCalled();
    expect(textarea.value).toBe("/draft compare caches");
    expect(container.textContent).toContain("A draft cannot keep a run with several agents");
  });

  it("offers one accessible Parallel selector and a clear action", async () => {
    const onSubmit = await render();
    await openPlus();
    const entry = document.querySelector<HTMLButtonElement>(
      '[data-composer-plus] [data-fleet-menu="parallel"]',
    );
    expect(entry?.textContent).toContain("Parallel");
    expect(entry?.textContent).toContain("The same prompt in N worktrees, keep the best");
    await act(async () => entry!.click());
    const pill = container.querySelector<HTMLButtonElement>(
      '[aria-label="Turn off Parallel mode"]',
    );
    expect(pill).not.toBeNull();
    expect(container.querySelector("[data-fleet-chip]")?.textContent).toContain("Parallel ×3");
    expect(container.textContent?.match(/Parallel ×3/g)).toHaveLength(1);
    await send();
    expect(onSubmit).toHaveBeenLastCalledWith("compare caches", [], {
      intent: "default",
      parallel: { count: 3 },
      onParallelLaunch: expect.any(Function),
    });
  });

  it("removing the pill returns to Single", async () => {
    const onSubmit = await render();
    await openPlus();
    await act(async () =>
      document
        .querySelector<HTMLButtonElement>('[data-composer-plus] [data-fleet-menu="parallel"]')!
        .click(),
    );
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[aria-label="Turn off Parallel mode"]')!
        .click(),
    );
    expect(container.querySelector('[aria-label="Turn off Parallel mode"]')).toBeNull();
    await send();
    expect(onSubmit).toHaveBeenLastCalledWith("compare caches", [], {
      intent: "default",
    });
  });

  it("sends a Council with the project's saved roster", async () => {
    setShowOtherHarnessesForTests(true);
    saveRoster("/repo", {
      ...emptyRoster(),
      council: {
        members: [
          { harness: "claude", model: "claude:sonnet-5", modelSettings: {} },
        ],
        synthesizer: null,
        worktrees: false,
      },
    });
    const onSubmit = await render();
    await openPlus();
    await act(async () =>
      document
        .querySelector<HTMLButtonElement>('[data-composer-plus] [data-fleet-menu="council"]')!
        .click(),
    );
    expect(container.querySelector('[aria-label="Turn off Council mode"]')).not.toBeNull();
    expect(container.querySelector("[data-fleet-chip]")?.getAttribute("aria-label")).toBe("Run mode: Council ×3");
    expect(container.textContent?.match(/Council ×3/g)).toHaveLength(1);
    await send();
    const composer = {
      harness: "claude",
      model: "claude:opus-5-5",
      modelSettings: { effort: "high" },
    };
    expect(onSubmit).toHaveBeenLastCalledWith("compare caches", [], {
      intent: "default",
      onParallelLaunch: expect.any(Function),
      parallel: {
        count: 3,
        kind: "council",
        members: [
          { harness: "claude", model: "claude:sonnet-5", modelSettings: {} },
          composer,
          composer,
        ],
        council: { synthesizer: composer, worktrees: false },
      },
    });
    expect(git.answer).not.toHaveBeenCalled();
  });

  it("sends the project's routing rules with a Delegate turn, and nothing when they are blank", async () => {
    saveRoster("/repo", {
      ...emptyRoster(),
      delegate: { worker: null, rules: "  Tests: a fast model.\nMigrations: the strongest.  " },
    });
    const pickDelegate = async () => {
      await openPlus();
      const entry = [...document.querySelectorAll<HTMLButtonElement>("[data-composer-plus] button")].find(
        (button) => button.textContent?.includes("A lead hands subtasks to workers"),
      );
      await act(async () => entry!.click());
    };
    const onSubmit = await render();
    await pickDelegate();
    await send();
    const options = onSubmit.mock.lastCall?.[2] as Record<string, unknown>;
    expect(options.delegateRules).toBe("Tests: a fast model.\nMigrations: the strongest.");
    expect(options).not.toHaveProperty("delegateWorker");

    act(() => root.unmount());
    root = createRoot(container);
    saveRoster("/repo", { ...emptyRoster(), delegate: { worker: null, rules: "   " } });
    const again = await render();
    await pickDelegate();
    await send();
    expect(again.mock.lastCall?.[2]).not.toHaveProperty("delegateRules");
  });

  it("sends varied Parallel members only when Vary is on", async () => {
    setShowOtherHarnessesForTests(true);
    const sonnet = { harness: "claude" as const, model: "claude:sonnet-5", modelSettings: {} };
    saveRoster("/repo", {
      ...emptyRoster(),
      parallel: { vary: true, members: [sonnet, sonnet] },
    });
    const onSubmit = await render();
    await openPlus();
    await act(async () =>
      document
        .querySelector<HTMLButtonElement>('[data-composer-plus] [data-fleet-menu="parallel"]')!
        .click(),
    );
    await send();
    const call = onSubmit.mock.calls.at(-1) as unknown as [string, unknown[], { parallel: unknown }];
    expect(call[2].parallel).toEqual({
      count: 3,
      members: [
        sonnet,
        sonnet,
        { harness: "claude", model: "claude:opus-5-5", modelSettings: { effort: "high" } },
      ],
    });
  });
});

describe("worktree eligibility", () => {
  it("allows detached and existing local branches, blocks unborn branches", () => {
    expect(worktreeProblem(repo)).toBeUndefined();
    expect(worktreeProblem({ current: null, detached: true, branches: [] })).toBeUndefined();
    expect(worktreeProblem({ ...repo, branches: [] })).toContain("first commit");
    expect(worktreeProblem(null)).toContain("Git project");
  });
  it("checks the selected Swarm host and preserves partial launch details", () => {
    const swarm = { kind: "swarm" as const, items: "one\ntwo", cap: 2, check: false };
    expect(needsLocalWorktrees(swarm, false)).toBe(true);
    expect(needsLocalWorktrees({ ...swarm, placement: { machineId: "other", cwd: "/work" } }, false)).toBe(false);
    const detail = "(1 of 3 worktrees were created and left in place)";
    const reason = fleetLaunchFailure("swarm", new Error(`fatal: not a git repository ${detail}`));
    expect(reason).toContain(detail);
    expect(reason).not.toContain("fatal:");
  });
});

describe("fleet popover footer (G-9)", () => {
  const composer = { harness: "claude" as const, model: "claude:opus-5-5", modelSettings: {} };
  const always = () => true;
  it("states concurrency and which model runs", () => {
    expect(fleetCaption({ kind: "parallel", count: 3 }, emptyRoster(), composer, always)).toBe(
      "3 run at once. Each instance uses this composer's model.",
    );
    expect(fleetCaption({ kind: "parallel", count: 5 })).toBe(
      "3 run at once · 2 will queue. Each instance uses this composer's model.",
    );
    expect(fleetCaption({ kind: "delegate", workers: 2 })).toBe(
      "The lead runs at most 2 workers at once. Workers use this composer's model.",
    );
    const varied = fleetCaption(
      { kind: "parallel", count: 2 },
      {
        ...emptyRoster(),
        parallel: {
          vary: true,
          members: [{ harness: "claude", model: "claude:sonnet-5", modelSettings: {} }],
        },
      },
      composer,
      always,
    );
    expect(varied).toMatch(/^2 run at once\. Models: Claude Code · Sonnet 5, Claude Code · Opus 5\.5\.$/);
    const delegate = fleetCaption(
      { kind: "delegate", workers: 1 },
      {
        ...emptyRoster(),
        delegate: { worker: { harness: "claude", model: "claude:sonnet-5", modelSettings: {} } },
      },
      composer,
      always,
    );
    expect(delegate).toMatch(/^The lead runs at most 1 worker at once\. Workers default to Claude Code · Sonnet 5; the lead may pick another per task\.$/);
    expect(fleetCaption({ kind: "council", count: 2 }, emptyRoster(), composer, always)).toMatch(
      /^2 run at once\. Members: .*×2\. .* synthesizes\. Read-only: members do not edit files\.$/,
    );
  });
});

describe("roster respects Show other harnesses", () => {
  it("falls back to the composer for rows on a hidden harness", async () => {
    setShowOtherHarnessesForTests(false);
    const { resolveParallelMembers } = await import("../../parallel/model/roster");
    const composer = { harness: "ante" as const, model: "ante:default", modelSettings: {} };
    const hidden = { harness: "codex" as const, model: "codex:gpt-5", modelSettings: {} };
    expect(
      resolveParallelMembers(
        { ...emptyRoster(), parallel: { vary: true, members: [hidden] } },
        composer,
        2,
      ),
    ).toEqual([composer, composer]);
    setShowOtherHarnessesForTests(null);
  });
});
