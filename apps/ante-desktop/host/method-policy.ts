/**
 * Who may call each remote-browser, tunnel and approval method (spec 8.7, RELEASE_GATE additions).
 *
 * The host is only ever called by a desktop. A phone reaches the host through the desktop's router, which never
 * forwards these methods; and the host refuses any call that names another origin. The phone sees only what the
 * desktop chooses to show it: that an entry is in progress, or that a share is live (read-only, Tailscale tier).
 * server.test.ts generates its checks from this table and from the `case` labels in server.ts, so a new method
 * without a row fails the build.
 */
export type MethodPolicy = {
  /** Minimum tier of the caller. The host's own devices are all "desktop". */
  tier: "desktop";
  /** Whether a phone-origin request may call it. Always false for these methods. */
  phoneMayCall: false;
  /** Needs a desktop approval of its own before it has an effect. */
  approval?: "tunnel.share" | "browser.commit";
};

const desktop: MethodPolicy = { tier: "desktop", phoneMayCall: false };

export const HOST_METHOD_POLICY: Record<string, MethodPolicy> = {
  "hostApprovals.list": desktop,
  "hostApprovals.decide": desktop,
  "browser.status": desktop,
  "browser.viewer.open": desktop,
  "browser.viewer.close": desktop,
  "browser.entry.begin": desktop,
  "browser.entry.heartbeat": desktop,
  "browser.entry.hold": desktop,
  "browser.entry.done": desktop,
  "browser.entry.discard": desktop,
  "tunnel.settings.get": desktop,
  "tunnel.settings.set": desktop,
  "tunnel.share.request": { ...desktop, approval: "tunnel.share" },
  "tunnel.credentials": desktop,
  "tunnel.list": desktop,
  "tunnel.revoke": desktop,
};

export const isDesktopOnlyMethod = (method: string) => method in HOST_METHOD_POLICY;

/** Throws unless the request carries no origin or says "desktop". */
export function requireDesktopOrigin(method: string, params: Record<string, unknown>) {
  if (!isDesktopOnlyMethod(method)) return;
  if (params.origin !== undefined && params.origin !== "desktop") throw new Error("This can only be done on the desktop");
}
