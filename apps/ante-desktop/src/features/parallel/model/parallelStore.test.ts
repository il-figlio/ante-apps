import { expect, it, vi } from "vitest";
import { loadParallelStateToKeep, PARALLEL_STORE_KEY } from "./parallelStore";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

const good = { version: 1, id: "g", prompt: "p", members: [] };

it.each([
  ["a group that is not one", { groups: [good, { id: 7 }] }, true],
  ["no list", { other: 1 }, true],
  ["whole", { groups: [good] }, false],
  ["nothing", null, false],
])("keeps what cannot be read in full: %s", async (_name, state, keeps) => {
  invoke.mockReset();
  invoke.mockResolvedValueOnce(state && JSON.stringify(state));
  expect(await loadParallelStateToKeep()).toEqual(state);
  expect(invoke.mock.calls.slice(1)).toEqual(
    keeps ? [["control_save", { leadId: expect.stringContaining(`${PARALLEL_STORE_KEY}:kept-`), state: JSON.stringify({ kept: state }) }]] : [],
  );
  if (!keeps) return;
  invoke.mockResolvedValueOnce(JSON.stringify(state)).mockRejectedValueOnce(new Error("full"));
  await expect(loadParallelStateToKeep()).rejects.toThrow("full");
});
