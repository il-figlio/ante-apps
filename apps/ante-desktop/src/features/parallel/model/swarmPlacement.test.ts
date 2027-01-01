// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
import { rememberRemoteProject } from "../../connections/model/remoteProjects";
import { swarmPlacementError } from "./swarmPlacement";

const request = vi.hoisted(() => vi.fn());
vi.mock("../../connections/model/connections", () => ({
  describeRemoteMachine: vi.fn(),
  remoteMachineFor: async (id: string) =>
    id === "env" ? { id: "machine" } : undefined,
  remoteRequest: request,
}));

const target = { machineId: "machine", cwd: "remote://env/w/app" };
const row = { id: "app", path: "/w/app", granted: true };
beforeEach(() => {
  localStorage.clear();
  rememberRemoteProject("env", { id: row.id, cwd: row.path, name: "App" });
  request.mockReset();
});

it("checks the selected host again after access changes", async () => {
  request
    .mockResolvedValueOnce({ agentUser: "configured", projects: [row] })
    .mockResolvedValueOnce({
      agentUser: "configured",
      projects: [{ ...row, granted: false }],
    });
  expect(await swarmPlacementError(target)).toBeUndefined();
  expect(request).toHaveBeenCalledWith("machine", "bootstrap.projects");
  expect(await swarmPlacementError(target)).toMatch(/can't open/);
});

it("does not send to a different machine or a forgotten checkout", async () => {
  expect(await swarmPlacementError({ ...target, machineId: "other" })).toMatch(
    /unavailable/,
  );
  localStorage.clear();
  expect(await swarmPlacementError(target)).toMatch(/unavailable/);
  expect(request).not.toHaveBeenCalled();
});

it("rejects a missing identity, a replaced project and an offline host", async () => {
  request
    .mockResolvedValueOnce({ agentUser: "not-configured", projects: [] })
    .mockResolvedValueOnce({
      agentUser: "configured",
      projects: [{ ...row, id: "new" }],
    })
    .mockRejectedValueOnce(new Error("offline"));
  expect(await swarmPlacementError(target)).toMatch(/isolated/);
  expect(await swarmPlacementError(target)).toMatch(/unavailable/);
  expect(await swarmPlacementError(target)).toMatch(/Reconnect/);
});
