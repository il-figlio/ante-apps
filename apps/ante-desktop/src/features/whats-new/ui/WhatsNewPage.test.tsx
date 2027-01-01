// @vitest-environment happy-dom
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openUrl } from "@tauri-apps/plugin-opener";
import { cleanupMounted, mount } from "../../../../tests/support/render";
import { loadSeenVersion } from "../model/whatsNew";
import { PixelNewBadge } from "./PixelNewBadge";
import { WhatsNewPage } from "./WhatsNewPage";

vi.mock("@tauri-apps/api/app", () => ({ getVersion: vi.fn(async () => "0.17.0") }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn(async () => undefined) }));
// The Markdown renderer is its own module with its own tests; here items show as plain text.
vi.mock("../../sessions/ui/AgentMarkdown", () => ({
  AgentMarkdown: ({ text }: { text: string }) => createElement("span", null, text),
}));

const changelog = {
  releases: [
    { version: "0.17.0", date: null, unreleased: true, upstream: false, intro: "The first release.", sections: [{ title: "Added", items: ["Alpha **thing**"] }] },
    { version: "0.16.0", date: "2026-10-19", unreleased: false, upstream: true, intro: "", sections: [{ title: "Fixed", items: ["Old fix"] }] },
  ],
};

beforeEach(() => localStorage.clear());
afterEach(cleanupMounted);

describe("What's new page", () => {
  it("shows the Ante Desktop tab first, with the running version highlighted and expanded", async () => {
    const m = mount(createElement(WhatsNewPage, { changelog, runningVersion: "0.17.0" }));
    await m.act(async () => {});
    expect(m.query('[role="tab"][aria-selected="true"]')?.textContent).toBe("Ante Desktop");
    const running = m.query('article[data-running="true"]');
    expect(running?.getAttribute("aria-label")).toBe("Ante Desktop 0.17.0");
    expect(running?.textContent).toContain("Running");
    expect(running?.textContent).toContain("Alpha **thing**");
    expect(m.text()).toContain("You are running Ante Desktop 0.17.0.");
  });

  it("omits upstream entries even when a stale bundle matches the running version", async () => {
    const m = mount(createElement(WhatsNewPage, { changelog, runningVersion: "0.16.0" }));
    await m.act(async () => {});
    expect(m.text()).not.toContain("Upstream history");
    expect(m.text()).not.toContain("Old fix");
    expect(m.query('article[data-running="true"]')).toBeNull();
    expect(m.text()).toContain("Alpha **thing**");
  });

  it("shows the empty state if a bundle only contains upstream entries", async () => {
    const old = { releases: changelog.releases.filter((release) => release.upstream) };
    const m = mount(createElement(WhatsNewPage, { changelog: old, runningVersion: "0.16.0" }));
    await m.act(async () => {});
    expect(m.text()).toContain("This build has no changelog");
    expect(m.text()).not.toContain("Old fix");
  });

  it("says so when the build has no changelog", async () => {
    const m = mount(createElement(WhatsNewPage, { changelog: { releases: [] }, runningVersion: null }));
    await m.act(async () => {});
    expect(m.text()).toContain("This build has no changelog");
  });

  it("the Ante (CLI) tab points to ante's own release notes", async () => {
    const m = mount(createElement(WhatsNewPage, { changelog, runningVersion: "0.17.0" }));
    await m.act(async () => {});
    m.click("Ante (CLI)");
    expect(m.text()).toContain("installed from ante.run");
    m.click("Open ante release notes");
    expect(openUrl).toHaveBeenCalledWith("https://github.com/AntigmaLabs/ante/releases");
  });

  it("opening the page records the running version as seen, clearing the badge", async () => {
    expect(loadSeenVersion()).toBeNull();
    const m = mount(createElement(WhatsNewPage, { changelog, runningVersion: "0.17.0" }));
    await m.act(async () => {});
    expect(loadSeenVersion()).toBe("0.17.0");
  });
});

describe("pixel new badge", () => {
  it("is a labelled status with the word new", () => {
    const m = mount(createElement(PixelNewBadge));
    const badge = m.query('[data-testid="whats-new-badge"]');
    expect(badge?.getAttribute("aria-label")).toBe("New");
    expect(badge?.textContent).toBe("new");
  });
});
