import "./shared/lib/prepareProfile";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { migratePreferences } from "./app/model/migratePreferences";

// Several workspace modules snapshot preferences during module evaluation.
async function bootstrap() {
  try {
    if (
      location.protocol === "tauri:" &&
      /Mac/.test(navigator.platform) &&
      getCurrentWebviewWindow().label === "main"
    ) {
      // Bound only the read: a late reply must not mutate an already-loaded workspace.
      await migratePreferences(localStorage, async () => {
        let timer: number | undefined;
        try {
          return await Promise.race([
            invoke<[string, string][]>("legacy_desktop_preferences"),
            new Promise<never>((_, reject) => {
              timer = window.setTimeout(
                () => reject(new Error("Migration timed out")),
                3000,
              );
            }),
          ]);
        } finally {
          window.clearTimeout(timer);
        }
      });
    }
  } catch {
    console.warn(
      "Previous desktop preferences unavailable. Will retry on next launch.",
    );
  }
  const { mount } = await import("./main");
  if (!startup.signal.aborted) await mount(startup.signal, () => window.clearTimeout(deadline));
}

// This path must work even if React, styles or the workspace bundle failed to load.
function showBootFailure(reason: unknown) {
  if (startup.signal.aborted) return;
  startup.abort();
  window.clearTimeout(deadline);
  const panel = document.createElement("main");
  panel.setAttribute("role", "alert");
  panel.style.cssText = "position:fixed;inset:0;overflow:auto;padding:10vh 8vw;background:Canvas;color:CanvasText;color-scheme:light dark;font:14px system-ui";
  const title = document.createElement("h1");
  title.textContent = "Ante couldn’t start";
  const reload = document.createElement("button");
  reload.textContent = "Reload window";
  reload.style.cssText = "padding:8px 14px;border:1px solid;border-radius:6px;cursor:pointer";
  reload.onclick = () => window.location.reload();
  const details = document.createElement("details");
  details.style.marginTop = "16px";
  const summary = document.createElement("summary");
  summary.textContent = "Startup diagnostics";
  const message = document.createElement("pre");
  message.style.cssText = "white-space:pre-wrap;overflow-wrap:anywhere;user-select:text;-webkit-user-select:text";
  message.textContent = reason instanceof Error ? reason.message : String(reason);
  details.append(summary, message);
  panel.append(title, reload, details);
  document.body.replaceChildren(panel);
  reload.focus();
}

const startup = new AbortController();
const deadline = window.setTimeout(() => {
  showBootFailure(new Error("The workspace did not finish loading within 30 seconds."));
}, 30_000);
void bootstrap().catch(showBootFailure);
