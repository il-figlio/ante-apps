/** URL policy and routing for the docked preview pane (mirrors preview.rs). */

const LOOPBACK = new Set(["localhost", "127.0.0.1", "::1", "0.0.0.0"]);

export function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK.has(hostname.replace(/^\[|\]$/g, "").toLowerCase());
}

/** Address-bar input to a URL string: bare hosts get http (loopback) or https. */
export function normalizePreviewInput(raw: string): string {
  const value = raw.trim();
  if (value.includes("://")) return value;
  const authority = value.split(/[/?#]/, 1)[0] ?? "";
  const colon = authority.lastIndexOf(":");
  let host = authority;
  if (colon > 0) {
    const head = authority.slice(0, colon);
    const rest = authority.slice(colon + 1);
    const isPort = /^\d+$/.test(rest);
    if (!isPort && !head.endsWith("]") && !head.includes(":")) return value;
    if (isPort && !head.endsWith(":")) host = head;
  }
  return `${isLoopbackHost(host) ? "http" : "https"}://${value}`;
}

/** The parsed URL when the pane may load it (http/https, no credentials). */
export function parsePreviewUrl(raw: string): URL | undefined {
  try {
    const url = new URL(normalizePreviewInput(raw));
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    if (!url.hostname || url.username || url.password) return undefined;
    return url;
  } catch {
    return undefined;
  }
}

export type LinkRoute = "preview" | "external" | "ignore";

export type LinkModifiers = { metaKey?: boolean; ctrlKey?: boolean };

/**
 * Where a link opens: loopback http(s) in the pane, everything else in the
 * default browser, and Cmd/Ctrl-click always in the default browser.
 */
export function routeLink(href: string, event?: LinkModifiers): LinkRoute {
  const url = parsePreviewUrl(href);
  if (!url || !/^https?:\/\//i.test(href.trim())) return "ignore";
  if (event?.metaKey || event?.ctrlKey) return "external";
  return isLoopbackHost(url.hostname) ? "preview" : "external";
}

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const DEV_URL =
  /\bhttps?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d{2,5})?(?:\/[^\s"'<>)\]]*)?/gi;
const DEV_CONTEXT =
  /(\blocal\b|network|listening|running|server|serving|started|ready|available)/i;

/**
 * Dev-server URLs printed in terminal output (`Local: http://localhost:5173/`,
 * `listening on http://0.0.0.0:3000`). Returns the last one, with 0.0.0.0
 * rewritten to localhost so the pane can load it.
 */
export function detectDevUrl(output: string): string | undefined {
  const text = output.replace(ANSI, "");
  let found: string | undefined;
  for (const line of text.split(/\r?\n|\r/)) {
    if (!DEV_CONTEXT.test(line)) continue;
    const matches = line.match(DEV_URL);
    if (!matches) continue;
    found = matches[matches.length - 1].replace(/[.,;:]+$/, "");
  }
  if (!found) return undefined;
  const url = parsePreviewUrl(found);
  if (!url) return undefined;
  if (url.hostname === "0.0.0.0") url.hostname = "localhost";
  return url.toString();
}
