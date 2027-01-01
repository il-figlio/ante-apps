import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const pins = vi.hoisted(() => ({ pin: vi.fn() }));
vi.mock("../../mobile/model/phoneSandbox", () => ({ pinProjectForPhone: pins.pin }));
import {
  archiveProject,
  forgetProject,
  isAppSourceTree,
  lastProjectPath,
  loadArchivedProjects,
  loadPinnedProjects,
  loadProjectRailOrder,
  loadRecents,
  looksLikeProject,
  projectRailItems,
  projectRailSections,
  rememberProject,
  replaceProjectPath,
  savePinnedProjects,
  saveProjectRailOrder,
  syncProjectRailOrder,
} from "./recents";

function mockLocalStorage() {
  const data = new Map<string, string>();
  const storage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
    removeItem: (key: string) => {
      data.delete(key);
    },
    clear: () => {
      data.clear();
    },
    key: (index: number) => [...data.keys()][index] ?? null,
    get length() {
      return data.size;
    },
  };
  Object.defineProperty(globalThis, "localStorage", {
    value: storage,
    configurable: true,
  });
}

describe("looksLikeProject", () => {
  it("rejects the home directory so it is never indexed", () => {
    // Home arrives expanded from `default_cwd`. Walking it reaches
    // ~/Library, which makes macOS prompt for access to other apps' data.
    expect(looksLikeProject("/Users/me")).toBe(false);
    expect(looksLikeProject("/Users/me/")).toBe(false);
    expect(looksLikeProject("/home/me")).toBe(false);
    expect(looksLikeProject("C:/Users/me")).toBe(false);
    expect(looksLikeProject("C:\\Users\\me")).toBe(false);
    expect(looksLikeProject("~")).toBe(false);
  });

  it("rejects system roots and app bundles", () => {
    expect(looksLikeProject("/")).toBe(false);
    expect(looksLikeProject("")).toBe(false);
    expect(looksLikeProject("C:/")).toBe(false);
    expect(looksLikeProject("C:")).toBe(false);
    expect(looksLikeProject("/Applications/Some.app/Contents")).toBe(false);
  });

  it("accepts real projects, including ones directly under home", () => {
    expect(looksLikeProject("/Users/me/code/app")).toBe(true);
    expect(looksLikeProject("/Users/me/Desktop")).toBe(true);
    expect(looksLikeProject("/tmp/scratch")).toBe(true);
    expect(looksLikeProject("C:/Users/me/code/app")).toBe(true);
  });
});

describe("projectRailSections", () => {
  it("keeps saved order and does not move the current project first", () => {
    const recents = [
      { path: "/tmp/older", openedAt: 1 },
      { path: "/tmp/current", openedAt: 2 },
    ];
    const { pinned, projects } = projectRailSections(
      recents,
      "/tmp/current/",
      ["/tmp/older", "/tmp/current"],
      [],
    );
    expect([...pinned, ...projects].map((item) => item.path)).toEqual([
      "/tmp/older",
      "/tmp/current",
    ]);
  });

  it("places pinned projects before unpinned ones", () => {
    const recents = [
      { path: "/tmp/a", openedAt: 1 },
      { path: "/tmp/b", openedAt: 2 },
      { path: "/tmp/c", openedAt: 3 },
    ];
    const { pinned, projects } = projectRailSections(
      recents,
      "/tmp/a",
      ["/tmp/a", "/tmp/b", "/tmp/c"],
      ["/tmp/b"],
    );
    expect(pinned.map((item) => item.path)).toEqual(["/tmp/b"]);
    expect(projects.map((item) => item.path)).toEqual(["/tmp/a", "/tmp/c"]);
  });

  it("appends new projects without reordering existing entries", () => {
    const recents = [
      { path: "/tmp/older", openedAt: 1 },
      { path: "/tmp/new", openedAt: 3 },
    ];
    const projects = new Map([
      ["/tmp/older", { path: "/tmp/older", openedAt: 1 }],
      ["/tmp/new", { path: "/tmp/new", openedAt: 3 }],
    ]);
    expect(syncProjectRailOrder(["/tmp/older"], projects)).toEqual([
      "/tmp/older",
      "/tmp/new",
    ]);
  });
});

describe("projectRailItems", () => {
  it("ignores home as a current folder", () => {
    expect(
      projectRailItems([{ path: "/tmp/app", openedAt: 1 }], "/Users/me").map(
        (item) => item.path,
      ),
    ).toEqual(["/tmp/app"]);
  });
});

describe("forgetProject", () => {
  beforeEach(() => {
    mockLocalStorage();
  });

  afterEach(() => {
    mockLocalStorage();
  });

  it("drops the recent entry, rail order slot, and pin", () => {
    rememberProject("/tmp/keep");
    rememberProject("/tmp/gone");
    saveProjectRailOrder(["/tmp/keep", "/tmp/gone"]);
    savePinnedProjects(["/tmp/gone"]);

    expect(forgetProject("/tmp/gone").map((item) => item.path)).toEqual([
      "/tmp/keep",
    ]);
    expect(loadRecents().map((item) => item.path)).toEqual(["/tmp/keep"]);
    expect(loadProjectRailOrder()).toEqual(["/tmp/keep"]);
    expect(loadPinnedProjects()).toEqual([]);
  });

  it("treats differently-cased Windows paths as one project", () => {
    rememberProject("C:/Users/me/Code/App");
    rememberProject("c:/users/ME/code/app");
    expect(loadRecents().map((item) => item.path)).toEqual([
      "c:/users/ME/code/app",
    ]);
  });
});

describe("replaceProjectPath", () => {
  beforeEach(() => {
    mockLocalStorage();
  });

  it("keeps rail order and pin state under the renamed path", () => {
    rememberProject("/work/other");
    rememberProject("/work/ante-desktop");
    saveProjectRailOrder(["/work/other", "/work/ante-desktop"]);
    savePinnedProjects(["/work/ante-desktop"]);

    expect(
      replaceProjectPath("/work/ante-desktop", "/work/ante-personal").map(
        (item) => item.path,
      ),
    ).toEqual(["/work/ante-personal", "/work/other"]);
    expect(loadProjectRailOrder()).toEqual([
      "/work/other",
      "/work/ante-personal",
    ]);
    expect(loadPinnedProjects()).toEqual(["/work/ante-personal"]);
  });
});

describe("archiveProject", () => {
  beforeEach(() => {
    mockLocalStorage();
  });

  afterEach(() => {
    mockLocalStorage();
  });

  it("files the project in the archive and takes it off the rail", () => {
    rememberProject("/tmp/keep");
    rememberProject("/tmp/gone");
    savePinnedProjects(["/tmp/gone"]);

    expect(archiveProject("/tmp/gone").map((item) => item.path)).toEqual([
      "/tmp/keep",
    ]);
    expect(loadArchivedProjects().map((item) => item.path)).toEqual([
      "/tmp/gone",
    ]);
    expect(loadPinnedProjects()).toEqual([]);
    expect(loadRecents().map((item) => item.path)).toEqual(["/tmp/keep"]);
  });

  it("opening a project again restores it from the archive", () => {
    rememberProject("/tmp/gone");
    archiveProject("/tmp/gone");
    expect(loadArchivedProjects()).toHaveLength(1);

    rememberProject("/tmp/gone");
    expect(loadArchivedProjects()).toEqual([]);
    expect(loadRecents().map((item) => item.path)).toEqual(["/tmp/gone"]);
  });

  it("delete drops an archived project instead of restoring it", () => {
    rememberProject("/tmp/gone");
    archiveProject("/tmp/gone");
    forgetProject("/tmp/gone");
    expect(loadArchivedProjects()).toEqual([]);
    expect(loadRecents()).toEqual([]);
  });
});

describe("app source tree", () => {
  beforeEach(mockLocalStorage);

  it("recognises the Tauri crate folder and anything inside it", () => {
    expect(isAppSourceTree("/Users/me/vault/ante-desktop/src-tauri")).toBe(true);
    expect(isAppSourceTree("/Users/me/app/src-tauri/target")).toBe(true);
    expect(isAppSourceTree("C:\\work\\app\\src-tauri")).toBe(true);
    expect(isAppSourceTree("/Users/me/app")).toBe(false);
    expect(isAppSourceTree("/Users/me/src-tauri-notes")).toBe(false);
  });

  it("resumes the last real project, never the source tree", () => {
    rememberProject("/Users/me/real");
    rememberProject("/Users/me/vault/ante-desktop/src-tauri");
    expect(lastProjectPath()).toBe("/Users/me/real");
  });
});

describe("the phone sandbox's record of a project", () => {
  it("is made afresh when a project is added, and only kept when it is opened again", () => {
    pins.pin.mockClear();
    rememberProject("/work/pinned-one");
    expect(pins.pin).toHaveBeenLastCalledWith("/work/pinned-one", true);
    rememberProject("/work/pinned-one");
    expect(pins.pin).toHaveBeenLastCalledWith("/work/pinned-one", false);
  });
});
