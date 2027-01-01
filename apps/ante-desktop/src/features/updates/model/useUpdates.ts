import { useSyncExternalStore } from "react";
import type { UpdateController, UpdateState } from "./updateMachine";
import { getUpdateController } from "./updatePlugin";

export function useUpdateState(controller: UpdateController = getUpdateController()): UpdateState {
  return useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
}
