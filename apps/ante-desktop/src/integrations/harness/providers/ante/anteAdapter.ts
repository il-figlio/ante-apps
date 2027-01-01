import {
  bindAnteSession,
  cancelAnteTurn,
  forgetAnteSession,
  respondAnteApproval,
  respondAnteQuestion,
  sendAnteTurn,
  steerAnteTurn,
  stopAnteSession,
} from "./ante";
import { refreshAnteModels } from "./anteCli";
import { generateAnteSessionTitle } from "./anteTitle";
import { registerHarness, type HarnessAdapter } from "../../core/registry";

export const anteAdapter: HarnessAdapter = {
  id: "ante",
  live: true,
  canSteer: true,
  sendTurn: sendAnteTurn,
  steerTurn: steerAnteTurn,
  cancelTurn: cancelAnteTurn,
  respondApproval: respondAnteApproval,
  respondQuestion: respondAnteQuestion,
  stopSession: stopAnteSession,
  forgetSession: forgetAnteSession,
  bindSession: bindAnteSession,
  refreshCatalog: refreshAnteModels,
  generateTitle: generateAnteSessionTitle,
};

let registered = false;

export function ensureAnteRegistered(): void {
  if (registered) return;
  registerHarness(anteAdapter);
  registered = true;
}
