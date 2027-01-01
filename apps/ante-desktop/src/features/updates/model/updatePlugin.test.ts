import { expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { tauriUpdatePlugin } from "./updatePlugin";

const update = vi.hoisted(() => ({ rid: 7, version: "0.18.0", rawJson: {}, downloadAndInstall: vi.fn() }));
vi.mock("@tauri-apps/plugin-updater", () => ({ check: vi.fn().mockResolvedValue(update) }));
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage = (_event: unknown) => {};
  },
  invoke: vi.fn().mockResolvedValue(false),
}));

it("relaunches through the quit coordinator, which may say no", async () => {
  await expect(tauriUpdatePlugin.relaunch()).resolves.toBe(false);
  expect(vi.mocked(invoke).mock.calls).toEqual([["quit_and_relaunch"]]);
});

it("installs through the app, which looks at the version in the update", async () => {
  vi.mocked(invoke).mockClear();
  const seen: unknown[] = [];
  vi.mocked(invoke).mockImplementationOnce(async (_command, args) => {
    (args as { onEvent: { onmessage(event: unknown): void } }).onEvent.onmessage({ event: "Finished" });
  });
  await (await tauriUpdatePlugin.check())!.downloadAndInstall((event) => seen.push(event));
  expect(vi.mocked(invoke).mock.calls).toEqual([["updater_install", { rid: 7, onEvent: expect.anything() }]]);
  expect(update.downloadAndInstall).not.toHaveBeenCalled();
  expect(seen).toEqual([{ event: "Finished" }]);
});
