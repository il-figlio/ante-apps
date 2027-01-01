import {
  describeRemoteMachine,
  remoteMachineFor,
  remoteRequest,
} from "../../connections/model/connections";
import type { AgentProjects } from "../../connections/model/protocol";
import { remoteProjectFor } from "../../connections/model/remoteProjects";

/** A picker selection can outlive both its connection and the host's project registration. */
export async function swarmPlacementError({
  machineId,
  cwd,
}: {
  machineId: string;
  cwd: string;
}) {
  const project = remoteProjectFor(cwd);
  const unavailable =
    "The selected project is unavailable. Choose a machine and project again.";
  if (!project) return unavailable;
  try {
    const machine = await remoteMachineFor(project.environmentId);
    if (machine?.id !== machineId) return unavailable;
    await describeRemoteMachine(machine);
    const access = await remoteRequest<AgentProjects>(
      machineId,
      "bootstrap.projects",
    );
    if (remoteProjectFor(cwd)?.projectId !== project.projectId)
      return unavailable;
    if (access.agentUser !== "configured")
      return "This machine isn't set up for isolated swarms. Choose another machine.";
    const row = access.projects.find(
      (entry) => entry.id === project.projectId && entry.path === project.cwd,
    );
    if (!row) return unavailable;
    if (row.granted !== true)
      return "Agents can't open this project. Choose another project or machine.";
  } catch {
    return "Couldn't verify access on the selected machine. Reconnect and try again.";
  }
}
