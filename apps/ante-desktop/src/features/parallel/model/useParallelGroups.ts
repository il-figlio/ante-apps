import { useSyncExternalStore } from "react";
import { parallelController } from "./parallelController";

export function useParallelGroups() {
  return useSyncExternalStore(
    parallelController.subscribe,
    parallelController.getSnapshot,
    parallelController.getSnapshot,
  );
}

/** Session ids of live Parallel/Council sessions that need the user's input. */
export function useParallelAwaiting(): ReadonlySet<string> {
  return useSyncExternalStore(
    parallelController.subscribe,
    parallelController.getAwaiting,
    parallelController.getAwaiting,
  );
}

/** Whether this is a council chat that may only read. */
export function useReadsOnly(sessionId: string): boolean {
  const reads = () => parallelController.isReadOnlySession(sessionId);
  return useSyncExternalStore(parallelController.subscribe, reads, reads);
}
