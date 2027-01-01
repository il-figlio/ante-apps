import { beforeEach, describe, expect, it } from "vitest";
import {
  addInboxRepo,
  inboxReposToFetch,
  isInboxRepoEnabled,
  loadInboxRepoSettings,
  parseInboxRepo,
  removeInboxRepo,
  saveInboxRepoSettings,
  setInboxRepoEnabled,
} from "./inboxRepos";

function mockLocalStorage() {
  const data = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    value: {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => void data.set(key, value),
      removeItem: (key: string) => void data.delete(key),
      clear: () => data.clear(),
    },
    configurable: true,
  });
}

describe("parseInboxRepo", () => {
  it("accepts owner/name and pasted GitHub URLs", () => {
    expect(parseInboxRepo(" example-org/ante-apps ")).toBe(
      "example-org/ante-apps",
    );
    expect(parseInboxRepo("https://github.com/acme/web.git")).toBe("acme/web");
    expect(parseInboxRepo("github.com/acme/web/")).toBe("acme/web");
    expect(parseInboxRepo("acme/my.repo_2")).toBe("acme/my.repo_2");
  });

  it("rejects everything else", () => {
    for (const bad of [
      "",
      "acme",
      "acme/",
      "/web",
      "acme/web/extra",
      "acme web/repo",
      "-acme/web",
      "acme-/web",
      "acme/..",
      "acme/we b",
      "https://gitlab.com/acme/web",
    ]) {
      expect(parseInboxRepo(bad), bad).toBeNull();
    }
  });
});

describe("inbox repo settings", () => {
  beforeEach(mockLocalStorage);

  it("defaults to nothing disabled and nothing added", () => {
    expect(loadInboxRepoSettings()).toEqual({ disabled: [], added: [] });
  });

  it("round-trips and ignores malformed storage", () => {
    saveInboxRepoSettings({ disabled: ["a/b"], added: ["c/d"] });
    expect(loadInboxRepoSettings()).toEqual({ disabled: ["a/b"], added: ["c/d"] });
    localStorage.setItem(
      "ante-desktop.inboxRepos",
      JSON.stringify({ disabled: ["bad", 3, "A/B", "a/b"], added: "x" }),
    );
    expect(loadInboxRepoSettings()).toEqual({ disabled: ["A/B"], added: [] });
    localStorage.setItem("ante-desktop.inboxRepos", "{nope");
    expect(loadInboxRepoSettings()).toEqual({ disabled: [], added: [] });
  });

  it("fetches only enabled detected repos plus added ones", () => {
    const base = { disabled: [], added: [] };
    expect(inboxReposToFetch(["me/app"], base)).toEqual(["me/app"]);
    const off = setInboxRepoEnabled(base, "me/app", false);
    expect(isInboxRepoEnabled(off, "ME/App")).toBe(false);
    expect(inboxReposToFetch(["me/app"], off)).toEqual([]);
    const on = setInboxRepoEnabled(off, "me/app", true);
    expect(inboxReposToFetch(["me/app"], on)).toEqual(["me/app"]);
  });

  it("adds, dedupes case-insensitively, and removes", () => {
    const empty = { disabled: [], added: [] };
    const added = addInboxRepo(empty, "parent/app", ["me/app"]);
    if (!added.ok) throw new Error("expected ok");
    expect(inboxReposToFetch(["me/app"], added.settings)).toEqual([
      "me/app",
      "parent/app",
    ]);
    expect(addInboxRepo(added.settings, "Parent/App").ok).toBe(false);
    expect(addInboxRepo(empty, "me/APP", ["me/app"]).ok).toBe(false);
    expect(addInboxRepo(empty, "nope").ok).toBe(false);
    expect(
      inboxReposToFetch(["me/app"], removeInboxRepo(added.settings, "PARENT/app")),
    ).toEqual(["me/app"]);
  });

  it("re-adding a switched-off detected repo switches it back on", () => {
    const off = setInboxRepoEnabled({ disabled: [], added: [] }, "me/app", false);
    const result = addInboxRepo(off, "me/app", ["me/app"]);
    if (!result.ok) throw new Error("expected ok");
    expect(result.settings).toEqual({ disabled: [], added: [] });
  });
});
