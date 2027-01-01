import { describe, expect, it, vi } from "vitest";
import { handlePreviewAction, type PreviewDeps } from "./agentPreview";

function deps(): PreviewDeps & { calls: [string, unknown][] } {
  const calls: [string, unknown][] = [];
  return {
    calls,
    invoke: vi.fn(async (command: string, args?: Record<string, unknown>) => {
      calls.push([command, args]);
      return command === "preview_screenshot" ? "/p/.ante/previews/a.png" : { ok: true };
    }),
    waitForOpen: vi.fn(async () => undefined),
    request: vi.fn(),
  };
}

describe("preview app actions", () => {
  it("opens http(s) urls and waits for the pane", async () => {
    const d = deps();
    await handlePreviewAction("preview.open", { url: "localhost:5173" }, "/p", d);
    expect(d.request).toHaveBeenCalledWith("localhost:5173", "/p");
    expect(d.waitForOpen).toHaveBeenCalled();
  });

  it("rejects unsafe or malformed input", async () => {
    const d = deps();
    for (const url of ["javascript:alert(1)", "ftp://x.test", "", 5, undefined])
      await expect(handlePreviewAction("preview.open", { url }, "/p", d)).rejects.toThrow();
    await expect(handlePreviewAction("preview.screenshot", { path: 3 }, "/p", d)).rejects.toThrow();
    await expect(handlePreviewAction("preview.console", { limit: 0 }, "/p", d)).rejects.toThrow();
    await expect(handlePreviewAction("preview.console", { since: -1 }, "/p", d)).rejects.toThrow();
    await expect(handlePreviewAction("preview.eval", {}, "/p", d)).rejects.toThrow();
    expect(d.request).not.toHaveBeenCalled();
  });

  it("screenshots into the session folder and reads the console", async () => {
    const d = deps();
    expect(await handlePreviewAction("preview.screenshot", {}, "/p", d)).toEqual({
      path: "/p/.ante/previews/a.png",
    });
    await handlePreviewAction("preview.console", { since: 4, limit: 10 }, "/p", d);
    expect(d.calls).toContainEqual(["preview_screenshot", { cwd: "/p", path: null }]);
    expect(d.calls).toContainEqual(["preview_console", { since: 4, limit: 10 }]);
  });
});
