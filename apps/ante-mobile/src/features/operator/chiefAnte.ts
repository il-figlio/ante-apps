import type { Ante } from "@/features/workspace/types";

import type { ChiefInfo } from "./operatorClient";

/** The chief as an Ante, for the chat screen when it is not in the workspace list. */
export function chiefAsAnte(chief: ChiefInfo): Ante {
  return {
    id: chief.id,
    name: chief.name,
    mascot: "",
    // The base colour for a chief with no identity; `identity` is drawn as sent.
    color: "#888888",
    identity: chief.identity ?? undefined,
    projectIds: [],
    unread: 0,
    status: "idle",
    lastMessage: "",
    lastActiveAt: 0,
  };
}
