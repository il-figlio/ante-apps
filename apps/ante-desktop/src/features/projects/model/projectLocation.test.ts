import { beforeEach, describe, expect, it, vi } from "vitest";
import { resolveProjectLocation } from "../../../platform/tauri/fs";
import {
  forgetProjectLocation,
  rememberProjectLocation,
  synchronizeProjectLocation,
} from "./projectLocation";

vi.mock("../../../platform/tauri/fs", () => ({
  resolveProjectLocation: vi.fn(),
}));

function mockLocalStorage() {
  const data = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => data.set(key, value),
      removeItem: (key: string) => data.delete(key),
      clear: () => data.clear(),
      key: (index: number) => [...data.keys()][index] ?? null,
      get length() {
        return data.size;
      },
    },
  });
}

beforeEach(() => {
  mockLocalStorage();
  vi.mocked(resolveProjectLocation).mockReset();
});

describe("project location synchronization", () => {
  it("records an identity and uses it to follow a rename", async () => {
    vi.mocked(resolveProjectLocation)
      .mockResolvedValueOnce({ path: "/work/ante-desktop", identity: "unix:1:2" })
      .mockResolvedValueOnce({
        path: "/work/ante-personal",
        identity: "unix:1:2",
      });

    await rememberProjectLocation("/work/ante-desktop");
    await expect(synchronizeProjectLocation("/work/ante-desktop")).resolves.toEqual(
      {
        path: "/work/ante-personal",
        identity: "unix:1:2",
        moved: true,
      },
    );
    expect(resolveProjectLocation).toHaveBeenLastCalledWith(
      "/work/ante-desktop",
      "unix:1:2",
    );
  });

  it("cannot guess a rename before an identity has been recorded", async () => {
    vi.mocked(resolveProjectLocation).mockResolvedValueOnce(null);
    await expect(
      synchronizeProjectLocation("/work/missing"),
    ).resolves.toBeNull();
    expect(resolveProjectLocation).toHaveBeenCalledWith(
      "/work/missing",
      undefined,
    );
  });

  it("forgets the saved identity when a project is removed", async () => {
    vi.mocked(resolveProjectLocation)
      .mockResolvedValueOnce({ path: "/work/repo", identity: "unix:1:2" })
      .mockResolvedValueOnce(null);
    await rememberProjectLocation("/work/repo");
    forgetProjectLocation("/work/repo");
    await synchronizeProjectLocation("/work/repo");
    expect(resolveProjectLocation).toHaveBeenLastCalledWith(
      "/work/repo",
      undefined,
    );
  });
});

describe("while a project is looked up", () => {
  const later = () => {
    let done!: (value: { path: string; identity: string }) => void;
    vi.mocked(resolveProjectLocation).mockImplementationOnce(() => new Promise((resolve) => (done = resolve)));
    return (value: { path: string; identity: string }) => done(value);
  };
  const saved = () => JSON.parse(localStorage.getItem("ante-desktop.projectLocations") ?? "{}") as Record<string, { identity: string }>;
  const remember = async (path: string, identity: string) => {
    vi.mocked(resolveProjectLocation).mockResolvedValueOnce({ path, identity });
    await rememberProjectLocation(path);
  };

  it("keeps another project that was remembered meanwhile", async () => {
    await remember("/work/a", "1");
    const finish = later();
    const looking = synchronizeProjectLocation("/work/a");
    await remember("/work/b", "2");
    finish({ path: "/work/a2", identity: "1" });
    await looking;
    expect(Object.values(saved()).map((entry) => entry.identity).sort()).toEqual(["1", "2"]);
    expect(Object.keys(saved()).some((key) => key.endsWith("/work/a"))).toBe(false);
  });

  it("does not bring back one that was forgotten meanwhile", async () => {
    await remember("/work/a", "1");
    const finish = later();
    const looking = synchronizeProjectLocation("/work/a");
    forgetProjectLocation("/work/a");
    finish({ path: "/work/a", identity: "1" });
    await expect(looking).resolves.toMatchObject({ moved: false });
    expect(saved()).toEqual({});
  });

  it("does not bring it back either when it is only noted", async () => {
    await remember("/work/a", "1");
    const finish = later();
    const noting = rememberProjectLocation("/work/a");
    forgetProjectLocation("/work/a");
    finish({ path: "/work/a", identity: "1" });
    await noting;
    expect(saved()).toEqual({});
  });
});
