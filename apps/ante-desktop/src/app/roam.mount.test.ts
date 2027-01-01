// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { openAppWindow } from "../../tests/support/appWindow";
import { newSession } from "../features/sessions/model/session";
import { newTab } from "../features/workspace/model/layout";
import { saveWorkspaceLayout } from "../features/settings/model/appearance";

it("keeps a draft through layout changes and opens an unsent Roam request in a separate tab", async () => {
  // The simulated DOM does not complete a split-pane animation.
  const query = window.matchMedia.bind(window);
  const media = vi.spyOn(window, "matchMedia").mockImplementation((value) => {
    const list = query(value);
    if (value.includes("prefers-reduced-motion")) {
      Object.defineProperty(list, "matches", { value: true });
    }
    return list;
  });
  const session = newSession("ante", "/work/desktop");
  session.title = "Pending work";
  session.blocks = [
    { id: "question", role: "user", text: "Check the pending diff." },
  ];
  const w = await openAppWindow({
    sessions: [session],
    tabs: [newTab(session.id)],
    answers: {
      mobile_status: () => ({ enabled: false }),
      harness_resolve_ante: () => ({ path: "/test/ante" }),
      harness_exec: () => '{"providers":[],"credentials":[]}',
      stat_files: ({ paths }) =>
        (paths as string[]).map((path) => ({ path, mtimeMs: 100 })),
    },
  });
  const byLabel = (label: string) =>
    w.host.querySelector<HTMLButtonElement>(
      'button[aria-label="' + label + '"]',
    );
  const click = (label: string) =>
    w.act(() => {
      const action = [
        ...w.host.querySelectorAll<HTMLButtonElement>(".roam-customize button"),
      ].find((el) => el.textContent?.trim() === label);
      if (!action) throw new Error("Missing " + label);
      action.click();
    });
  const drafts = () =>
    Array.from(
      w.host.querySelectorAll<HTMLTextAreaElement>(".composer-field"),
      (element) => element.value,
    );
  try {
    await w.type("Keep my other changes");
    for (const mode of ["focused", "roam", "classic", "roam"] as const) {
      await w.act(() => saveWorkspaceLayout(mode));
      await w.until(() => w.host.querySelector('[data-layout="' + mode + '"]'));
      expect(drafts()).toContain("Keep my other changes");
      expect(!!byLabel("Customize Roam")).toBe(mode === "roam");
    }
    await w.act(() => byLabel("Search")!.click());
    const search = () => w.host.querySelector('input[aria-label="Search"]');
    await w.until(() => search());
    expect(
      w.host.querySelector("[data-title-tab-active]")?.textContent,
    ).toContain("Search");
    await w.act(() => byLabel("Customize Roam")!.click());
    expect(w.calls.some((c) => c.cmd === "stat_files")).toBe(false);
    await click("Composer");
    await w.until(() => w.host.querySelector(".roam-draft"));
    await click("Composer.tsx");
    await w.until(() => !search());
    await w.until(() =>
      w.host
        .querySelector("[data-title-tab-active]")
        ?.textContent?.includes("Composer.tsx"),
    );
    await click("Draft in chat");
    await w.until(() => drafts().some((text) => text.includes("Composer.tsx")));
    expect(w.host.querySelectorAll("[data-title-tab]")).toHaveLength(3);
    expect(drafts()).toContain("Keep my other changes");
    expect(
      drafts().find((text) => text.includes("Composer.tsx")),
    ).not.toContain("/work/desktop");
    expect(
      w.calls.some((c) => c.cmd === "write_text_file" || c.cmd === "send_turn"),
    ).toBe(false);
  } finally {
    await w.close();
    media.mockRestore();
    localStorage.clear();
  }
}, 30000);

it("keeps /customize local and leaves a normal chat draft untouched during review", async () => {
  const session = newSession("ante", "/work/desktop");
  session.title = "Review";
  session.blocks = [{ id: "q", role: "user", text: "/customize pin files" }];
  const w = await openAppWindow({
    sessions: [session],
    tabs: [newTab(session.id)],
    answers: {
      mobile_status: () => ({ enabled: false }),
      harness_resolve_ante: () => ({ path: "/test/ante" }),
      harness_exec: () => '{"providers":[],"credentials":[]}',
    },
  });
  const element = (selector: string) =>
    w.host.querySelector<HTMLElement>(selector);
  const side = () => element("[data-layout]")?.dataset.roamSidebar;
  const area = () =>
    w.host.querySelector<HTMLTextAreaElement>(".composer-field")!;
  const button = (name: string) =>
    w.act(() => {
      const el = Array.from(
        w.host.querySelectorAll<HTMLButtonElement>(".roam-studio button"),
      ).find((el) => el.textContent?.trim() === name);
      if (!el) throw new Error("Missing " + name);
      el.click();
    });
  try {
    await w.act(() => saveWorkspaceLayout("roam"));
    await w.until(() => side() === "left" && area());
    expect(element(".roam-studio")).toBeNull();
    await w.type("Ordinary chat /cust");
    expect(w.host.textContent).not.toContain("Preview a Roam layout change.");
    await w.press("Escape");
    await w.type("Move the sidebar right");
    await w.until(() => element(".roam-chat-hint"));
    await w.act(() => element(".roam-chat-hint")!.click());
    await w.until(() => element(".roam-request input"));
    expect(area().value).toBe("Move the sidebar right");
    await button("Preview");
    await w.until(() => side() === "right");
    await button("Discard");
    expect(side()).toBe("left");
    expect(area().value).toBe("Move the sidebar right");
    await w.type("/customize move the sidebar right and pin files");
    await w.press("Enter");
    await w.until(() => side() === "right");
    expect(area().value).toBe("");
    expect(localStorage.getItem("ante-desktop.roamAppearance")).toBeNull();
    await button("Keep");
    expect(
      JSON.parse(localStorage.getItem("ante-desktop.roamAppearance")!).layout
        .pin,
    ).toBe("files");
    await w.type("/customize undo");
    await w.press("Enter");
    await w.until(() => side() === "left");
    await button("Keep");
    expect(
      JSON.parse(localStorage.getItem("ante-desktop.roamAppearance")!).layout
        .sidebar,
    ).toBe("left");
    expect(
      w.calls.some((c) =>
        [
          "text_helper_begin",
          "harness_spawn",
          "send_turn",
          "write_text_file",
        ].includes(c.cmd),
      ),
    ).toBe(false);
  } finally {
    await w.close();
    localStorage.clear();
  }
}, 30000);
