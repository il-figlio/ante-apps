// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanupMounted,
  mount,
  type Mounted,
} from "../../../../tests/support/render";
import { runAnteLayoutPrompt } from "../../../integrations/harness";
import {
  readRoamSnapshot,
  ROAM_DEFAULTS,
  saveRoamAppearance,
} from "../model/roamAppearance";
import { useRoamStudio } from "./RoamStudio";

vi.mock("../../../integrations/harness", () => ({
  runAnteLayoutPrompt: vi.fn(),
}));
const model = vi.mocked(runAnteLayoutPrompt);
const KEY = "ante-desktop.roamAppearance";

function Workspace({
  request = "",
  project = "/local/project",
  enabled = true,
}: {
  request?: string;
  project?: string;
  enabled?: boolean;
}) {
  const { layout, entry, bar } = useRoamStudio(enabled, project);
  return (
    <>
      <button onClick={() => entry?.ask(request)}>Open</button>
      <button onClick={() => entry?.fromChat(request)}>From chat</button>
      <button onClick={() => entry?.history()}>Layouts</button>
      <output
        data-side={layout.sidebar}
        data-pin={layout.pin}
        data-width={layout.width}
      />
      {bar}
    </>
  );
}
function pending() {
  let finish!: (text: string) => void;
  model.mockImplementationOnce(
    () =>
      new Promise<string>((resolve) => {
        finish = resolve;
      }),
  );
  return (text: string) => finish(text);
}
const side = (view: Mounted) => view.query("output")?.dataset.side;
const step = (view: Mounted) => view.query("section")?.dataset.step;
const submit = (view: Mounted) =>
  view.act(() => {
    view
      .query("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
const escape = (view: Mounted) =>
  view.act(() => {
    const el = document.activeElement ?? view.query("section")!;
    el.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
  });
afterEach(() => {
  cleanupMounted();
  vi.restoreAllMocks();
  model.mockReset();
  localStorage.clear();
});

describe("Roam layout review", () => {
  it("previews, compares, edits, and discards without touching storage", async () => {
    const view = mount(
      <Workspace request="Move the sidebar right and pin files" />,
    );
    view.query("button")!.focus();
    view.click("Open");
    await submit(view);
    expect(step(view)).toBe("preview");
    expect(side(view)).toBe("right");
    expect(view.text()).toContain("Sidebar Left → Right");
    expect(view.query("output")?.dataset.pin).toBe("files");
    expect(readRoamSnapshot().raw).toBeNull();
    view.click("Compare");
    expect(side(view)).toBe("left");
    expect(view.query<HTMLButtonElement>(".roam-keep")?.disabled).toBe(true);
    view.click("Show preview");
    view.click("Edit");
    expect(view.query<HTMLInputElement>("input")?.value).toBe(
      "Move the sidebar right and pin files",
    );
    expect(side(view)).toBe("left");
    await submit(view);
    await escape(view);
    expect(document.activeElement).toBe(view.query("button"));
    expect(step(view)).toBeUndefined();
    expect(side(view)).toBe("left");
    expect(localStorage.getItem(KEY)).toBeNull();
    expect(model).not.toHaveBeenCalled();
  });

  it("requires Keep for a proposal and permits restoration after remount", async () => {
    model.mockResolvedValueOnce('{"sidebar":"right","pin":"inbox"}');
    const view = mount(<Workspace request="Make room for review" />);
    view.click("From chat");
    expect(step(view)).toBe("ask");
    expect(model).not.toHaveBeenCalled();
    await submit(view);
    expect(model).toHaveBeenCalledTimes(1);
    const [{ prompt }] = model.mock.calls[0];
    expect(prompt).not.toContain("/local/project");
    expect(JSON.parse(prompt).request).toBe("Make room for review");
    expect(step(view)).toBe("preview");
    expect(side(view)).toBe("right");
    expect(readRoamSnapshot().raw).toBeNull();
    view.click("Keep");
    expect(readRoamSnapshot().layout).toEqual({
      ...ROAM_DEFAULTS,
      sidebar: "right",
      pin: "inbox",
    });
    expect(readRoamSnapshot().raw).not.toContain("room for review");
    view.unmount();
    const next = mount(<Workspace />);
    expect(side(next)).toBe("right");
    next.click("Layouts");
    next.click("Preview");
    expect(side(next)).toBe("left");
    expect(readRoamSnapshot().layout.sidebar).toBe("right");
    next.click("Keep");
    expect(readRoamSnapshot().layout).toEqual(ROAM_DEFAULTS);
    next.click("Revert");
    expect(side(next)).toBe("right");
    next.click("Redo");
    expect(side(next)).toBe("left");
    expect(next.text()).toContain("Revert");
    expect(next.text()).not.toContain("Redo");
    expect(readRoamSnapshot().history).toHaveLength(4);
    expect(model).toHaveBeenCalledTimes(1);
  });

  it.each(["undo", "revert", "reset", "history"])(
    "handles %s from chat offline and never saves automatically",
    (request) => {
      saveRoamAppearance({ ...ROAM_DEFAULTS, sidebar: "right" });
      const view = mount(<Workspace request={request} />);
      view.click("From chat");
      if (request === "history") view.click("Preview defaults");
      expect(side(view)).toBe("left");
      view.click("Discard");
      expect(side(view)).toBe("right");
      expect(readRoamSnapshot().history).toHaveLength(1);
      expect(model).not.toHaveBeenCalled();
    },
  );

  it("restores only the last approved layout after an interruption", () => {
    saveRoamAppearance({ ...ROAM_DEFAULTS, width: "wide" });
    const original = readRoamSnapshot();
    const view = mount(<Workspace request="Move the sidebar right" />);
    view.click("From chat");
    expect(side(view)).toBe("right");
    view.unmount();
    const next = mount(<Workspace />);
    expect(step(next)).toBeUndefined();
    expect(side(next)).toBe("left");
    expect(next.query("output")?.dataset.width).toBe("wide");
    expect(readRoamSnapshot()).toEqual(original);
  });

  it.each([
    "escape",
    "history",
    "project",
    "disabled",
    "replaced",
    "unmounted",
  ])("ignores late replies after %s", async (how) => {
    const finish = pending();
    const view = mount(<Workspace request="Arrange my workspace" />);
    view.click("Open");
    await submit(view);
    await submit(view);
    expect(model).toHaveBeenCalledTimes(1);
    const signal = model.mock.calls[0][0].signal;
    expect(signal.aborted).toBe(false);
    if (how === "escape") await escape(view);
    if (how === "history") view.click("Layouts");
    if (how === "project") view.rerender(<Workspace project="/another" />);
    if (how === "disabled") view.rerender(<Workspace enabled={false} />);
    if (how === "replaced") view.click("Open");
    if (how === "unmounted") view.unmount();
    expect(signal.aborted).toBe(true);
    await view.act(() => finish('{"sidebar":"right"}'));
    expect(step(view)).toBe(
      how === "history" ? "history" : how === "replaced" ? "ask" : undefined,
    );
    expect(readRoamSnapshot().raw).toBeNull();
  });

  it.each(["mixed", "empty", "malformed", "error"])(
    "keeps an offline fallback after %s responses",
    async (mode) => {
      if (mode === "error")
        model.mockRejectedValueOnce(new Error("Hidden provider detail"));
      else
        model.mockResolvedValueOnce(
          mode === "mixed"
            ? '{"sidebar":"right","other":true}'
            : mode === "empty"
              ? "{}"
              : "Layout saved",
        );
      const view = mount(<Workspace request="Review layout" />);
      view.click("Open");
      await submit(view);
      expect(view.query('[role="alert"]')).not.toBeNull();
      expect(view.text()).not.toContain("Hidden provider detail");
      expect(side(view)).toBe("left");
      view.click("Move the sidebar right");
      expect(side(view)).toBe("right");
      expect(model).toHaveBeenCalledTimes(1);
      expect(readRoamSnapshot().raw).toBeNull();
    },
  );

  it.each([
    "Make it nicer",
    "Turn off approvals",
    "Use CSS for the theme",
    "Move the sidebar right and run a script",
    "5000px sidebar",
  ])("offers only offline starting points for %s", async (request) => {
    const view = mount(<Workspace request={request} />);
    view.click("From chat");
    await submit(view);
    expect(model).not.toHaveBeenCalled();
    expect(side(view)).toBe("left");
    view.click("Code review layout");
    expect(view.query("output")?.dataset.pin).toBe("files");
    expect(view.query("output")?.dataset.width).toBe("wide");
    expect(step(view)).toBe("preview");
    expect(readRoamSnapshot().raw).toBeNull();
    expect(model).not.toHaveBeenCalled();
  });

  it("discards a stale preview when another window changes the settings", async () => {
    const view = mount(<Workspace request="Move the sidebar right" />);
    view.click("From chat");
    await view.act(() => {
      localStorage.setItem(KEY, "wide-roomy");
      window.dispatchEvent(new StorageEvent("storage", { key: KEY }));
    });
    expect(step(view)).toBe("stale");
    expect(view.query(".roam-keep")).toBeNull();
    expect(side(view)).toBe("left");
    expect(view.query("output")?.dataset.width).toBe("wide");
    view.click("Start again");
    expect(step(view)).toBe("ask");
    expect(readRoamSnapshot().raw).toBe("wide-roomy");
  });

  it("keeps a failed save in review and permits retry", () => {
    const view = mount(<Workspace request="Right sidebar" />);
    view.click("From chat");
    const write = vi
      .spyOn(localStorage, "setItem")
      .mockImplementationOnce(() => {
        throw new Error("Local write failed");
      });
    view.click("Keep");
    expect(step(view)).toBe("preview");
    expect(readRoamSnapshot().raw).toBeNull();
    expect(view.text()).toContain("Couldn’t save");
    write.mockRestore();
    view.click("Keep");
    expect(step(view)).toBe("saved");
    expect(readRoamSnapshot().layout.sidebar).toBe("right");
  });

  it("displays the same single line that is sent and stops oversized requests", async () => {
    const view = mount(<Workspace request={"Review\nmy workspace"} />);
    view.click("Open");
    expect(view.query<HTMLInputElement>("input")?.value).toBe(
      "Review my workspace",
    );
    view.rerender(<Workspace request={"x".repeat(401)} />);
    view.click("Open");
    expect(view.query<HTMLButtonElement>("button[type=submit]")?.disabled).toBe(
      true,
    );
    await submit(view);
    expect(view.text()).toContain("400");
    expect(model).not.toHaveBeenCalled();
  });
});

it("does not take focus from a new chat draft on a slow reply or invalidation", async () => {
  const done = pending();
  const view = mount(<Workspace request="Design a work area" />);
  view.click("Open");
  await submit(view);
  const area = document.createElement("textarea");
  document.body.append(area);
  try {
    area.value = "unfinished";
    area.focus();
    await view.act(() => done('{"sidebar":"right"}'));
    expect(step(view)).toBe("preview");
    expect(document.activeElement).toBe(area);
    await view.act(() => {
      saveRoamAppearance({ ...ROAM_DEFAULTS, width: "wide" });
    });
    expect(step(view)).toBe("stale");
    expect(document.activeElement).toBe(area);
    expect(area.value).toBe("unfinished");
  } finally {
    area.remove();
  }
});

it("explains where the file shortcut will appear without a project", () => {
  const view = mount(<Workspace request="Pin files" project="~" />);
  view.click("From chat");
  expect(view.text()).toContain("Go to file appears in a project.");
  expect(readRoamSnapshot().raw).toBeNull();
});

it("does not shrink full-width chat or clear another pinned shortcut", async () => {
  saveRoamAppearance({ ...ROAM_DEFAULTS, width: "full", pin: "inbox" });
  const view = mount(<Workspace request="Widen the chat and unpin files" />);
  view.click("From chat");
  expect(view.query(".roam-keep")).toBeNull();
  expect(view.query("output")?.dataset.width).toBe("full");
  expect(view.query("output")?.dataset.pin).toBe("inbox");
  view.click("Edit");
  await submit(view);
  expect(view.text()).toContain("already using");
  expect(model).not.toHaveBeenCalled();
});
