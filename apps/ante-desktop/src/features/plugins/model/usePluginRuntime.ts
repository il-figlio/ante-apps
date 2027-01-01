import { listen } from "@tauri-apps/api/event";
import { useEffect, useRef } from "react";
import { registerCatalogSource } from "../../agent-app/model/agentAppCatalog";
import {
  pluginCatalogSource,
  refreshPluginCatalog,
  setPluginCatalogCwd,
  takeScheduledPrompts,
  type ScheduledPrompt,
} from "./plugins";

/**
 * Wires plugins into a workspace window: registers `plugin.*` / `plugins.*`
 * with the action catalog, keeps the catalog cache fresh, and starts sessions
 * for plugin `prompt` schedules the Rust scheduler queued (it opens a hidden
 * window when none exists, so this drains on mount too).
 */
export function usePluginRuntime(
  launchPrompt: (prompt: ScheduledPrompt) => void,
  enabled = true,
  cwd?: string | null,
) {
  const launch = useRef(launchPrompt);
  launch.current = launchPrompt;

  // The UI catalog (palette, Settings) shows the active project; agent calls
  // read their own project (`pluginCatalogSource.prepare`).
  useEffect(() => {
    if (enabled && cwd !== undefined) setPluginCatalogCwd(cwd);
  }, [enabled, cwd]);

  useEffect(() => {
    if (!enabled) return;
    const unregister = registerCatalogSource(pluginCatalogSource);
    void refreshPluginCatalog();
    let disposed = false;
    const stops: (() => void)[] = [];
    const drain = () =>
      void takeScheduledPrompts()
        .then((prompts) => {
          for (const prompt of prompts) launch.current(prompt);
        })
        .catch(() => undefined);
    drain();
    const on = (event: string, handler: () => void) => {
      try {
        void listen(event, handler)
          .then((stop) => (disposed ? stop() : stops.push(stop)))
          .catch(() => undefined);
      } catch {
        // No Tauri runtime (tests).
      }
    };
    on("ante-plugins-changed", () => void refreshPluginCatalog());
    on("ante-plugin-schedule-prompt", drain);
    return () => {
      disposed = true;
      unregister();
      stops.forEach((stop) => stop());
    };
  }, [enabled]);
}
