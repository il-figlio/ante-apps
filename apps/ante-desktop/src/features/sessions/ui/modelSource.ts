import { createContext, useContext } from "react";
import {
  findModel,
  modelsFor,
  resolveModel,
  type AgentModel,
} from "../model/models";
import type { HarnessId } from "../model/session";
import {
  hasProbedHarnessAvailability,
  isHarnessAvailable,
  probeHarnessAvailability,
} from "../../../integrations/harness/core/availability";
import { refreshHarnessCatalogs } from "../../../integrations/harness/core/registry";

/** Where the model picker gets its models and provider availability. The
 * default is this computer's catalog; a remote session supplies its host's. */
export type ModelSource = {
  /** Present only for non-local sources; local sources use global stores. */
  id?: string;
  modelsFor(harness: HarnessId): AgentModel[];
  resolve(harness: HarnessId, id?: string): AgentModel;
  find(id: string): AgentModel | undefined;
  available(harness: HarnessId): boolean;
  probed(): boolean;
  /** Refresh availability and catalogs, when the source supports it. */
  refresh(harnesses: HarnessId[]): void;
};

export const LOCAL_MODEL_SOURCE: ModelSource = {
  modelsFor,
  resolve: resolveModel,
  find: findModel,
  available: isHarnessAvailable,
  probed: hasProbedHarnessAvailability,
  refresh: (harnesses) => {
    void probeHarnessAvailability();
    // A running window can outlive an Ante CLI upgrade or catalog change.
    // Re-read Ante on an explicit picker request. Other providers may start
    // heavy processes, so keep the ordinary cache policy for those.
    if (harnesses.includes("ante")) {
      void refreshHarnessCatalogs(["ante"], { force: true });
    }
    const other = harnesses.filter((id) => id !== "ante");
    if (other.length) void refreshHarnessCatalogs(other);
  },
};

export const ModelSourceContext =
  createContext<ModelSource>(LOCAL_MODEL_SOURCE);

export const useModelSource = () => useContext(ModelSourceContext);
