import { anteForConversation } from "@/features/connection/anteIdentity";
import { useEffect, useState, useSyncExternalStore } from "react";

import { useConnection } from "@/features/connection/ConnectionProvider";
import { leaseFor, onHostClosed } from "@/features/connection/hostWrites";
import { askList, listed } from "@/features/connection/listings";
import { useWorkspace } from "@/features/workspace/WorkspaceProvider";

import { readCatalog } from "./modelChoice";
import type { ModelCatalog } from "./types";

// One catalog per pairing, project and conversation, which every screen reading it shows, so a page
// pushed from another that had it shows it at once while it refreshes. Numbered by the list it came
// from (listings.ts): only a list asked for after it replaces it, whichever screen asked.
const catalogs = new Map<string, { list: number; catalog: ModelCatalog }>();
const listeners = new Set<() => void>();
const changed = () => listeners.forEach((listener) => listener());
onHostClosed((host) => {
  for (const key of catalogs.keys()) if (key.startsWith(`${host}\n`)) catalogs.delete(key);
  changed();
});
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

/**
 * A project's models from the desktop, with what a new session there, or the
 * given conversation, runs with: the last ones seen until they arrive. A new
 * `version` (what the conversation is listed with) reads them again.
 */
export function useModelCatalog(
  projectId: string | undefined,
  conversationId?: string,
  version?: string,
) {
  const { listModels } = useWorkspace();
  const desktop = useConnection().pairing?.desktop.fingerprint;
  const key = `${desktop}\n${leaseFor(desktop)?.epoch ?? ""}\n${projectId}\n${conversationId ?? ""}`;
  const shown = useSyncExternalStore(subscribe, () => catalogs.get(key));
  const [failure, setFailure] = useState<{
    key: string;
    message: string;
  } | null>(null);
  const catalog = projectId ? (shown?.catalog ?? null) : null;
  const error = failure?.key === key ? failure.message : null;

  useEffect(() => {
    if (!projectId) return;
    let cancelled = false;
    const list = askList();
    listModels(projectId, conversationId).then(
      (reply) => {
        const next = readCatalog(reply);
        if (!cancelled) setFailure(null);
        if ((catalogs.get(key)?.list ?? 0) > list) return;
        catalogs.set(key, { list, catalog: next });
        changed();
        // What an Ante runs with now, as the desktop says: its pick gives way to it. A session's
        // comes with the workspace.
        if (conversationId && anteForConversation(conversationId) !== undefined) listed(list, [conversationId]);
      },
      (reason) => {
        if (!cancelled)
          setFailure({
            key,
            message: reason instanceof Error ? reason.message : String(reason),
          });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [projectId, conversationId, key, listModels, version]);

  return { catalog, error };
}
