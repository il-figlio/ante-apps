import { openUrl } from "@tauri-apps/plugin-opener";
import { routeLink, type LinkModifiers } from "./previewUrl";
import { requestPreview } from "./previewStore";

/**
 * Opens a link where it belongs: loopback http(s) in the preview pane, other
 * http(s) in the default browser, Cmd/Ctrl-click always externally. Returns
 * false when the link is not http(s) and was left alone.
 */
export const OPEN_SESSION_LINK_EVENT = "ante:open-session-link";

export function openLink(
  href: string,
  event?: LinkModifiers,
  cwd?: string,
): boolean {
  // Council notes link member transcripts as ante://session/<id>; the id is
  // percent-encoded (`councilSessionLink`). Other ante: URLs do nothing.
  const trimmed = href.trim();
  if (trimmed.toLowerCase().startsWith("ante:")) {
    const sessionId = parseSessionLink(trimmed);
    if (sessionId)
      window.dispatchEvent(new CustomEvent(OPEN_SESSION_LINK_EVENT, { detail: sessionId }));
    return true;
  }
  const route = routeLink(href, event);
  if (route === "ignore") return false;
  if (route === "preview") requestPreview(href, cwd);
  else
    void openUrl(href).catch((error) => {
      console.error("Failed to open web link:", error);
    });
  return true;
}

const SESSION_LINK_PREFIX = "ante://session/";

/**
 * Session id of an `ante://session/<id>` link, or null. Same rules as
 * `parseCouncilSessionLink` (parallel/model/council.ts), which writes them.
 */
export function parseSessionLink(href: string): string | null {
  if (!href.startsWith(SESSION_LINK_PREFIX)) return null;
  const raw = href.slice(SESSION_LINK_PREFIX.length).split(/[?#]/)[0];
  if (!raw) return null;
  try {
    const id = decodeURIComponent(raw);
    return id && id.length <= 256 && !/[\u0000-\u001f]/.test(id) ? id : null;
  } catch {
    return null;
  }
}

export function openInPreview(href: string, cwd?: string) {
  requestPreview(href, cwd);
}
