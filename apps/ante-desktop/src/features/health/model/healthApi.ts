import { invoke } from "@tauri-apps/api/core";
import {
  openPathWithDefaultApp,
} from "../../../platform/tauri/fs";
import { pluginLogPath, startPluginService } from "../../plugins/model/plugins";
import type { HealthAction, HealthSnapshot } from "./healthModel";

export const fetchHealthSnapshot = () => invoke<HealthSnapshot>("health_snapshot");
export const fetchLogPreview = () => invoke<string>("session_log_preview");

/**
 * Runs one action that talks to the host. `export-diagnostics` is UI-only
 * (it opens the SupportBundleDialog) and is handled by the component.
 */
export async function runHealthAction(action: HealthAction): Promise<void> {
  switch (action.kind) {
    case "retry-service":
      await startPluginService(action.project, action.pluginId, action.serviceId);
      return;
    case "open-plugin-logs":
      await openPathWithDefaultApp(await pluginLogPath(action.pluginId));
      return;
    case "open-app-log": {
      const location = await invoke<{ path: string } | null>("app_log_location");
      if (!location) throw new Error("The app log is not available.");
      await openPathWithDefaultApp(location.path);
      return;
    }
    case "export-diagnostics":
      return;
  }
}
