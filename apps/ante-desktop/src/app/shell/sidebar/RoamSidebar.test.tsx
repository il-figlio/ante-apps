// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanupMounted, mount } from "../../../../tests/support/render";
import { statFiles } from "../../../platform/tauri/fs";
import {
  ROAM_DEFAULTS,
  saveRoamAppearance,
} from "../../../features/settings/model/roamAppearance";
import { RoamActions, RoamCustomize } from "./RoamSidebar";
import { findRoamSource } from "./roamSource";

vi.mock("../../../platform/tauri/fs", () => ({ statFiles: vi.fn() }));

const stat = vi.mocked(statFiles);

function controls(cwd = "/projects/desktop") {
  const onDraft = vi.fn();
  const onOpenFile = vi.fn();
  const onOpenProject = vi.fn();
  const onBack = vi.fn();
  const props = { cwd, onDraft, onOpenFile, onOpenProject, onBack };
  const view = mount(<RoamCustomize {...props} />);
  return { ...view, ...props };
}

afterEach(() => {
  cleanupMounted();
  vi.resetAllMocks();
  localStorage.clear();
});

describe("Roam sidebar", () => {
  it("keeps project tools within reach without a second navigation list", () => {
    const onNew = vi.fn(),
      onSearch = vi.fn(),
      onGoToFile = vi.fn();
    const view = mount(
      <RoamActions
        onNew={onNew}
        onSearch={onSearch}
        onGoToFile={onGoToFile}
        unread
      >
        <button type="button">Inbox</button>
      </RoamActions>,
    );
    view.click('[aria-label="New chat"]');
    view.click('[aria-label="Search"]');
    expect(onNew).toHaveBeenCalledOnce();
    expect(onSearch).toHaveBeenCalledOnce();
    expect(view.text()).not.toContain("Inbox");
    view.click('[aria-label="Project tools, new items"]');
    expect(view.query("[aria-expanded=true]")).toBeTruthy();
    expect(view.text()).toContain("Inbox");
    view.click('[aria-label="Go to file"]');
    expect(onGoToFile).toHaveBeenCalledOnce();
    view.click("[aria-expanded=true]");
    expect(view.text()).not.toContain("Inbox");
  });

  it("remembers all seven layout choices and resets without inspecting the project", () => {
    localStorage.setItem("ante-desktop.roamAppearance", "unknown");
    const first = controls();
    first.click("Roomy");
    first.click("Wide");
    first.unmount();
    const next = controls();
    const selected = () =>
      Array.from(
        next.container.querySelectorAll('[aria-pressed="true"]'),
        (el) => el.textContent,
      );
    expect(selected()).toEqual([
      "Wide",
      "Roomy",
      "Left",
      "Standard",
      "Standard",
      "Standard",
      "None",
    ]);
    next.click("summary");
    next.click("Right");
    next.click("Large");
    next.click('[aria-label="Tabs"] button:last-child');
    next.click("Tall");
    next.click("Files");
    expect(selected()).toEqual([
      "Wide",
      "Roomy",
      "Right",
      "Large",
      "Compact",
      "Tall",
      "Files",
    ]);
    next.click("Reset");
    expect(selected()).toEqual([
      "Reading",
      "Compact",
      "Left",
      "Standard",
      "Standard",
      "Standard",
      "None",
    ]);
    expect(stat).not.toHaveBeenCalled();
    expect(next.onDraft).not.toHaveBeenCalled();
  });

  it.each(["/projects/desktop/", "/projects/desktop/apps/ante-desktop/"])(
    "opens verified files and drafts with the correct relative path under %s",
    async (root) => {
      stat.mockImplementation(async (paths) =>
        paths.map((path) => ({
          path,
          mtimeMs: path.startsWith(root + "src/") ? 0 : null,
        })),
      );
      saveRoamAppearance({ ...ROAM_DEFAULTS, spacing: "roomy" });
      const view = controls();
      expect(stat).not.toHaveBeenCalled();
      view.click("Sidebar");
      await view.act(async () => {});
      expect(stat).toHaveBeenCalledTimes(1);
      expect(stat.mock.calls[0][0]).toHaveLength(6);
      const file = root + "src/app/shell/sidebar/RoamSidebar.tsx";
      view.click("RoamSidebar.tsx");
      expect(view.onOpenFile).toHaveBeenCalledWith(file);
      expect(view.onDraft).not.toHaveBeenCalled();
      view.click("Draft in chat");
      expect(view.onDraft).toHaveBeenCalledOnce();
      const prompt = view.onDraft.mock.calls[0][0];
      expect(prompt).toContain(file.slice("/projects/desktop/".length));
      expect(prompt).toContain("roomy");
      expect(prompt).not.toContain("/projects/");
    },
  );

  it("targets the last file chosen here and starts fresh for another area", async () => {
    stat.mockImplementation(async (paths) =>
      paths.map((path) => ({ path, mtimeMs: 1 })),
    );
    const view = controls();
    view.click("Sidebar");
    await view.act(async () => {});
    view.click("Sidebar.tsx");
    view.click("roam.css");
    expect(view.query('[aria-current="true"]')?.textContent).toBe("roam.css");
    view.click("Draft in chat");
    expect(view.onDraft).toHaveBeenLastCalledWith(
      expect.stringContaining("apps/ante-desktop/src/styles/roam.css"),
    );
    view.click('[aria-label="Back to customization"]');
    view.click("Composer");
    await view.act(async () => {});
    expect(view.query('[aria-current="true"]')).toBeNull();
    view.click("Draft in chat");
    expect(view.onDraft).toHaveBeenLastCalledWith(
      expect.stringContaining("src/features/sessions/ui/Composer.tsx"),
    );
  });

  it("does not mix a partial checkout with another directory", async () => {
    stat.mockImplementation(async (paths) =>
      paths.map((path, i) => ({
        path,
        mtimeMs: [0, 4, 5].includes(i) ? 9 : null,
      })),
    );
    const view = controls();
    view.click("Tabs");
    await view.act(async () => {});
    expect(view.query<HTMLButtonElement>(".roam-file")?.disabled).toBe(true);
    expect(view.text()).not.toContain("Draft in chat");
    view.click("Open folder…");
    expect(view.onOpenProject).toHaveBeenCalledOnce();
    expect(view.onDraft).not.toHaveBeenCalled();
  });

  it.each(["", "~", "/", "/Users/person", "remote://machine/user/project"])(
    "skips source lookup for %s",
    async (cwd) => {
      expect(await findRoamSource(cwd, "Appearance")).toBeNull();
      expect(stat).not.toHaveBeenCalled();
    },
  );

  it("leaves an unavailable source folder alone and still offers a project panel", async () => {
    stat.mockRejectedValue(new Error("Offline"));
    const view = controls();
    view.click("Conversation");
    await view.act(async () => {});
    expect(view.text()).not.toContain("Draft in chat");
    view.click('[aria-label="Back to customization"]');
    view.click("Draft a panel");
    expect(view.onDraft).toHaveBeenCalledWith(
      expect.stringContaining("plugin guide"),
    );
    expect(view.onOpenFile).not.toHaveBeenCalled();
  });

  it("ignores a late answer for another surface", async () => {
    let finish!: () => void;
    stat
      .mockImplementationOnce(
        (paths) =>
          new Promise((resolve) => {
            finish = () => resolve(paths.map((path) => ({ path, mtimeMs: 1 })));
          }),
      )
      .mockResolvedValue([]);
    const view = controls();
    view.click("Conversation");
    view.click('[aria-label="Back to customization"]');
    view.click("Composer");
    await view.act(async () => {
      finish();
    });
    expect(view.text()).toContain("Composer.tsx");
    expect(view.text()).not.toContain("Draft in chat");
    expect(view.onOpenFile).not.toHaveBeenCalled();
    expect(view.onDraft).not.toHaveBeenCalled();
  });
});
