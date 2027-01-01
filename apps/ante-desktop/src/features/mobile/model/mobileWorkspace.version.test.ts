import { beforeEach, describe, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ getVersion: vi.fn<() => Promise<string>>() }));
vi.mock("@tauri-apps/api/app", () => ({ getVersion: app.getVersion }));
vi.mock("../../antes/model/ante", async (original) => ({
  ...(await original<typeof import("../../antes/model/ante")>()),
  listAntes: () => [],
}));

// The phone's Settings > What's new tab reads `desktopVersion` from the catalog.
describe("mobileCatalog publishes the desktop's version", () => {
  beforeEach(() => {
    vi.resetModules();
    app.getVersion.mockReset();
  });

  it("puts the running app version on the catalog, looked up once", async () => {
    app.getVersion.mockResolvedValue("0.17.0");
    const { mobileCatalog } = await import("./mobileWorkspace");
    expect((await mobileCatalog([])).desktopVersion).toBe("0.17.0");
    expect((await mobileCatalog([])).desktopVersion).toBe("0.17.0");
    expect(app.getVersion).toHaveBeenCalledTimes(1);
  }, 30_000);

  it("leaves the field out when Tauri cannot say, instead of publishing a placeholder", async () => {
    app.getVersion.mockRejectedValue(new Error("no tauri"));
    const { mobileCatalog } = await import("./mobileWorkspace");
    const catalog = await mobileCatalog([]);
    expect("desktopVersion" in catalog).toBe(false);
    expect(Array.isArray(catalog.projects)).toBe(true);
  }, 30_000);
});
