import { anteConversationId } from "@/features/connection/anteIdentity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { Alert } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { closeHost, openHost } from "@/features/connection/hostWrites";
import { LinkError } from "@/features/connection/linkError";
import { askList, listed } from "@/features/connection/listings";
import { settleChanges } from "@/features/models/choiceChanges";

import {
  useSessionChoice,
  useForgetChoiceOnLeave,
  useShownMode,
} from "@/features/models/sessionChoice";
import type { ModelPick } from "@/features/models/types";
import type { Project } from "@/features/workspace/types";

const desktop = vi.hoisted(() => ({
  fingerprint: "desktop",
  configure: vi.fn(),
  sessions: [{ id: "existing", harness: "claude", model: "claude:opus", runtimeMode: "full-access" }] as object[],
  ids: 0,
}));
vi.mock("react-native", () => ({ Alert: { alert: vi.fn() } }));
vi.mock("@/features/connection/ConnectionProvider", () => ({
  useConnection: () => ({
    pairing: { desktop: { fingerprint: desktop.fingerprint } },
  }),
}));
vi.mock("@/features/settings/defaultModel", () => ({
  useDefaultModel: () => null,
  useDefaultRuntimeMode: () => null,
}));
vi.mock("@/features/workspace/WorkspaceProvider", () => ({
  useWorkspace: () => ({
    sessions: desktop.sessions,
    configureSession: desktop.configure,
    newCommandId: () => `id-${++desktop.ids}`,
  }),
}));

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
const project = { id: "project", defaultRuntimeMode: "supervised" } as Project;
const pick: ModelPick = {
  harness: "codex",
  model: "codex:gpt",
  modelSettings: { effort: "high" },
};

describe("mobile account choices", () => {
  let root: ReturnType<typeof createRoot>;
  let draft: ReturnType<typeof useSessionChoice>;
  let existing: ReturnType<typeof useSessionChoice>;
  let shown: ReturnType<typeof useShownMode>;
  function Probe() {
    draft = useSessionChoice(project, undefined);
    existing = useSessionChoice(project, "existing");
    shown = useShownMode("existing");
    useForgetChoiceOnLeave(project.id, undefined);
    useForgetChoiceOnLeave(project.id, "existing");
    return null;
  }
  beforeEach(() => {
    vi.clearAllMocks();
    // Each test pairs afresh, so picks and changes of the one before are gone.
    openHost("desktop");
    desktop.configure.mockReset();
    desktop.fingerprint = "desktop";
    desktop.sessions = [{ id: "existing", harness: "claude", model: "claude:opus", runtimeMode: "full-access" }];
    root = createRoot(document.createElement("div"));
    act(() => root.render(<Probe />));
  });
  afterEach(() => act(() => root.unmount()));

  it("keeps choices separate for each provider and sends no configure command", () => {
    act(() => draft.pickAccount(pick, "GPT", "account-codex"));
    act(() =>
      draft.pickAccount(
        { ...pick, harness: "claude" },
        "Claude",
        "account-claude",
      ),
    );
    expect(draft.accounts).toEqual({
      codex: "account-codex",
      claude: "account-claude",
    });
    expect(existing.accounts).toEqual({});
    expect(desktop.configure).not.toHaveBeenCalled();
  });

  it("switches an existing chat by preparing a fresh draft with its model and permissions", () => {
    act(() => existing.pickAccount(pick, "GPT", "account-work"));
    expect(draft.chosen).toEqual({ pick, name: "GPT" });
    expect(draft.startAccess).toBe("auto");
    expect(draft.accounts.codex).toBe("account-work");
    expect(existing.chosen).toBeNull();
    expect(existing.accounts).toEqual({});
    expect(desktop.configure).not.toHaveBeenCalled();
  });

  it("does not carry account IDs to a different desktop", () => {
    act(() => draft.pickAccount(pick, "GPT", "account-work"));
    desktop.fingerprint = "another-desktop";
    act(() => root.render(<Probe />));
    expect(draft.accounts).toEqual({});
    expect(draft.chosen).toBeNull();
  });

  it("shows the desktop's model and mode again when it refuses the change", async () => {
    desktop.configure.mockRejectedValue(new LinkError("This session is busy", "desktop", "failed"));
    act(() => existing.pickModel(pick, "GPT"));
    act(() => existing.pickAccess("supervised"));
    expect(existing.chosen).toEqual({ pick, name: "GPT" });
    expect(existing.access).toBe("supervised");
    await act(async () => {
      await expect(settleChanges("desktop", "existing")).rejects.toThrow("refused");
    });
    expect(existing.chosen).toBeNull();
    expect(existing.access).toBe("full-access");
    // The send that waited tells it; no second alert.
    expect(Alert.alert).not.toHaveBeenCalled();
  });

  it("keeps a newer pick when an older change is refused after it", async () => {
    let refuse!: (reason: unknown) => void;
    desktop.configure
      .mockImplementationOnce(() => new Promise((_, reject) => (refuse = reject)))
      .mockResolvedValueOnce(undefined);
    act(() => existing.pickAccess("supervised"));
    act(() => existing.pickAccess("auto"));
    await act(() => new Promise((done) => setTimeout(done, 0)));
    await act(async () => {
      refuse(new LinkError("Refused", "desktop", "refused"));
      await settleChanges("desktop", "existing");
    });
    expect(existing.access).toBe("auto");
    expect(desktop.configure).toHaveBeenLastCalledWith("existing", { runtimeMode: "auto" }, expect.any(String));
    expect(Alert.alert).not.toHaveBeenCalled();
  });

  it("keeps an unconfirmed pick on screen and says it goes again", async () => {
    vi.useFakeTimers();
    desktop.configure.mockRejectedValueOnce(new LinkError("timed out", "link", null));
    act(() => existing.pickModel(pick, "GPT"));
    await act(() => vi.advanceTimersByTimeAsync(400));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(existing.chosen).toEqual({ pick, name: "GPT" });
    expect(Alert.alert).toHaveBeenCalledWith(
      "Change not confirmed",
      "Ante could not confirm the change. It is sent again before your next message.",
    );
    desktop.configure.mockResolvedValueOnce(undefined);
    await act(() => settleChanges("desktop", "existing"));
    expect(desktop.configure).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });

  it("sends a waiting change as soon as its screen goes", async () => {
    vi.useFakeTimers();
    desktop.configure.mockResolvedValue(undefined);
    act(() => existing.pickModel(pick, "GPT"));
    expect(desktop.configure).not.toHaveBeenCalled();
    act(() => root.unmount());
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(desktop.configure).toHaveBeenCalledWith("existing", pick, expect.any(String));
    root = createRoot(document.createElement("div"));
    act(() => root.render(<Probe />));
    vi.useRealTimers();
  });

  it("still shows an unconfirmed mode after the screen was left, as it goes before the next message", async () => {
    desktop.configure.mockRejectedValueOnce(new LinkError("timed out", "link", null));
    act(() => existing.pickAccess("auto"));
    await act(() => new Promise((done) => setTimeout(done, 0)));
    act(() => root.unmount());
    root = createRoot(document.createElement("div"));
    act(() => root.render(<Probe />));
    expect(existing.access).toBe("auto");
    // Left again, the change goes with the next message; from the next list on the desktop's own mode shows.
    act(() => root.unmount());
    desktop.configure.mockResolvedValueOnce(undefined);
    await settleChanges("desktop", "existing");
    expect(desktop.configure).toHaveBeenLastCalledWith("existing", { runtimeMode: "auto" }, expect.any(String));
    root = createRoot(document.createElement("div"));
    act(() => root.render(<Probe />));
    expect(existing.access).toBe("auto");
    act(() => listed(askList(), ["existing"]));
    expect(existing.access).toBe("full-access");
  });

  it("drops an unconfirmed change with its desktop, also when it is paired again", async () => {
    desktop.configure.mockRejectedValue(new LinkError("timed out", "link", null));
    act(() => existing.pickAccess("auto"));
    await act(() => new Promise((done) => setTimeout(done, 0)));
    // Leaving tries it once more.
    act(() => root.unmount());
    await act(() => new Promise((done) => setTimeout(done, 0)));
    expect(desktop.configure).toHaveBeenCalledTimes(2);
    await closeHost("desktop");
    await settleChanges("desktop", "existing");
    expect(desktop.configure).toHaveBeenCalledTimes(2);
    root = createRoot(document.createElement("div"));
    act(() => root.render(<Probe />));
    expect(existing.access).toBe("full-access");
  });

  // Finding 5: a made pick stayed until a list said exactly it, so a change made on the desktop
  // meanwhile never showed, and a message ran on a model the phone did not show.
  it("shows a made pick until a list asked for after it, then follows that list, whatever it says", async () => {
    desktop.configure.mockResolvedValue(undefined);
    const before = askList();
    act(() => existing.pickAccess("supervised"));
    await act(() => settleChanges("desktop", "existing"));
    // A list asked for before the change was made does not count, whatever it says.
    desktop.sessions = [{ ...desktop.sessions[0], runtimeMode: "full-access" }];
    act(() => root.render(<Probe />));
    act(() => listed(before, ["existing"]));
    expect(existing.access).toBe("supervised");
    // The next one says the desktop changed it again meanwhile.
    const after = askList();
    desktop.sessions = [{ ...desktop.sessions[0], runtimeMode: "auto" }];
    act(() => root.render(<Probe />));
    act(() => listed(after, ["existing"]));
    expect(existing.access).toBe("auto");
    expect(shown).toBe("auto");
  });

  it("follows the desktop's model from the first list asked for after the change", async () => {
    desktop.configure.mockResolvedValue(undefined);
    vi.useFakeTimers();
    act(() => existing.pickModel(pick, "GPT"));
    await act(() => vi.advanceTimersByTimeAsync(400));
    vi.useRealTimers();
    await act(() => settleChanges("desktop", "existing"));
    expect(existing.chosen).toEqual({ pick, name: "GPT" });
    const after = askList();
    desktop.sessions = [{ ...desktop.sessions[0], harness: "claude", model: "claude:sonnet" }];
    act(() => listed(after, ["existing"]));
    act(() => root.render(<Probe />));
    expect(existing.chosen).toBeNull();
    expect(existing.session).toMatchObject({ model: "claude:sonnet" });
  });

  it("keeps a made pick after its screen goes, until a list asked for after the change", async () => {
    desktop.configure.mockResolvedValue(undefined);
    act(() => existing.pickAccess("supervised"));
    await act(() => settleChanges("desktop", "existing"));
    // Left at once: the list on the phone still has the mode from before.
    act(() => root.unmount());
    root = createRoot(document.createElement("div"));
    act(() => root.render(<Probe />));
    expect(existing.access).toBe("supervised");
    act(() => listed(askList(), ["existing"]));
    expect(existing.access).toBe("full-access");
  });

  it("retires an Ante's made pick only on its own list of models, asked for after the change", async () => {
    desktop.configure.mockResolvedValue(undefined);
    let ante!: ReturnType<typeof useSessionChoice>;
    function Ante() {
      ante = useSessionChoice(undefined, anteConversationId("ante"));
      return null;
    }
    act(() => root.render(<><Probe /><Ante /></>));
    act(() => ante.pickAccess("auto"));
    await act(() => settleChanges("desktop", anteConversationId("ante")));
    expect(ante.made).toBe(1);
    act(() => listed(askList(), ["existing"]));
    expect(ante.access).toBe("auto");
    act(() => listed(askList(), [anteConversationId("ante")]));
    expect(ante.accessPick).toBeNull();
  });

  // Precheck 3, finding 6: a poll of the recent sessions retired the pick of an older one it did not list.
  it("keeps a made pick for a session the workspace poll did not list", async () => {
    desktop.configure.mockResolvedValue(undefined);
    act(() => existing.pickAccess("supervised"));
    await act(() => settleChanges("desktop", "existing"));
    act(() => listed(askList(), ["recent-1", "recent-2"]));
    expect(existing.access).toBe("supervised");
    act(() => listed(askList(), ["recent-1", "existing"]));
    expect(existing.access).toBe("full-access");
  });

  it("caps the mode sent with a message at auto", () => {
    expect(existing.access).toBe("full-access");
    expect(shown).toBe("auto");
    act(() => existing.pickAccess("supervised"));
    expect(shown).toBe("supervised");
  });

  // Finding 9: pairing again kept the old pairing's picks and its change.
  it("drops picks and a waiting change when the same desktop is paired again", async () => {
    desktop.configure.mockRejectedValueOnce(new LinkError("timed out", "link", null));
    act(() => existing.pickAccess("auto"));
    await act(() => new Promise((done) => setTimeout(done, 0)));
    expect(existing.access).toBe("auto");
    openHost("desktop");
    act(() => root.render(<Probe />));
    expect(existing.access).toBe("full-access");
    await settleChanges("desktop", "existing");
    expect(desktop.configure).toHaveBeenCalledTimes(1);
  });
});
