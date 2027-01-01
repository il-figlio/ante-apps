import { invoke } from "@tauri-apps/api/core";
import { parsePreviewUrl } from "./previewUrl";
import { recordSessionPreview } from "./agentPreviewOutputs";
import {
  getPreviewUi,
  requestPreview,
  type PreviewPageState,
} from "./previewStore";

export type PreviewDeps = {
  invoke: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
  waitForOpen: () => Promise<void>;
  request: (url: string, cwd: string) => void;
};

function defaultWaitForOpen(): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const poll = async () => {
      try {
        const page = (await invoke("preview_state")) as PreviewPageState;
        if (page.open) return resolve();
      } catch {
        // Keep waiting; the dock may not have created the webview yet.
      }
      if (Date.now() - started > 8000)
        return reject(new Error("The preview pane did not open"));
      setTimeout(poll, 100);
    };
    void poll();
  });
}

const defaultDeps: PreviewDeps = {
  invoke: (command, args) => invoke(command, args),
  waitForOpen: defaultWaitForOpen,
  request: requestPreview,
};

function integer(value: unknown, name: string, min: number, max: number) {
  if (!Number.isInteger(value) || (value as number) < min || (value as number) > max)
    throw new Error(`${name} must be an integer from ${min} to ${max}`);
  return value as number;
}

/** Who asked: the page is remembered as that session's output. */
export type PreviewCaller = {
  sessionId?: string;
  /**
   * False when the session is not the one the user is looking at: the pane is
   * left alone and the page waits on the session's card (J-D5).
   */
  foreground?: boolean;
};

export const DEFERRED_PREVIEW_NOTE =
  "Saved as this session's preview. The preview pane was left as it is because this session is not on screen; the user opens it from this session's card. Do not retry.";

/** preview.* app-CLI actions. There is deliberately no eval action. */
export async function handlePreviewAction(
  action: string,
  input: Record<string, unknown>,
  cwd: string,
  deps: PreviewDeps = defaultDeps,
  caller: PreviewCaller = {},
): Promise<unknown> {
  switch (action) {
    case "preview.open": {
      if (typeof input.url !== "string" || !input.url.trim() || input.url.length > 4096)
        throw new Error("url must be a non-empty string under 4096 characters");
      const raw = input.url.trim();
      if (!parsePreviewUrl(raw) && !/^file:/i.test(raw))
        throw new Error("Only http(s) URLs and file: paths inside this session's folder can be previewed");
      if (caller.sessionId) recordSessionPreview(caller.sessionId, raw);
      if (caller.foreground === false)
        return { deferred: true, url: raw, note: DEFERRED_PREVIEW_NOTE };
      deps.request(raw, cwd);
      await deps.waitForOpen();
      return deps.invoke("preview_state");
    }
    case "preview.state":
      return deps.invoke("preview_state");
    case "preview.screenshot": {
      if (
        input.path !== undefined &&
        (typeof input.path !== "string" || !input.path.trim() || input.path.length > 1024)
      )
        throw new Error("path must be a non-empty string under 1024 characters");
      const path = await deps.invoke("preview_screenshot", {
        cwd,
        path: input.path === undefined ? null : (input.path as string).trim(),
      });
      return { path };
    }
    case "preview.console": {
      const since =
        input.since === undefined ? 0 : integer(input.since, "since", 0, Number.MAX_SAFE_INTEGER);
      const limit = input.limit === undefined ? 100 : integer(input.limit, "limit", 1, 500);
      return deps.invoke("preview_console", { since, limit });
    }
    default:
      throw new Error(`Unknown app action: ${action}`);
  }
}

export function previewIsOpen(): boolean {
  return getPreviewUi().open;
}
