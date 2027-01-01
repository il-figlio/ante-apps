import { useEffect, useMemo, useSyncExternalStore } from "react";
import {
  cachedPluginCatalog,
  ensurePluginCatalog,
  pluginNavEntries,
  subscribePluginCatalog,
  type PluginInfo,
  type PluginNavEntry,
} from "./plugins";

const NONE: PluginInfo[] = [];

/**
 * The `nav: true` panels of the active plugins of `cwd` (J-2a), for the
 * sidebar and rail. Re-renders when that project's catalog changes; fetches
 * it when not cached. `open()` goes through `openPluginPanel`.
 */
export function usePluginNavEntries(cwd: string | null | undefined): PluginNavEntry[] {
  const project = cwd || null;
  const plugins = useSyncExternalStore(
    subscribePluginCatalog,
    () => {
      // A malformed IPC reply must not take the sidebar down.
      const cached = cachedPluginCatalog(project);
      return Array.isArray(cached) ? cached : NONE;
    },
    () => NONE,
  );
  useEffect(() => {
    void ensurePluginCatalog(project);
  }, [project]);
  return useMemo(() => pluginNavEntries(plugins, project), [plugins, project]);
}
