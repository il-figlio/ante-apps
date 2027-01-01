export type NetworkKind = "tailscale" | "lan" | "remote";

function ipv4(host: string): [number, number, number, number] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  if (parts.some((n) => n > 255)) return null;
  return parts as [number, number, number, number];
}

/**
 * What kind of network a connected address is on. Tailscale: `100.64.0.0/10`
 * (CGNAT) or a `*.ts.net` name. LAN: any other private address (RFC 1918,
 * link-local, loopback, IPv6 ULA fc00::/7 or fe80::/10, `.local`). Anything
 * else is "remote".
 */
export function classifyHost(rawHost: string): NetworkKind {
  const host = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (host === "ts.net" || host.endsWith(".ts.net")) return "tailscale";
  const v4 = ipv4(host);
  if (v4) {
    const [a, b] = v4;
    if (a === 100 && b >= 64 && b <= 127) return "tailscale";
    if (a === 10 || a === 127) return "lan";
    if (a === 172 && b >= 16 && b <= 31) return "lan";
    if (a === 192 && b === 168) return "lan";
    if (a === 169 && b === 254) return "lan";
    return "remote";
  }
  if (host.includes(":")) {
    if (host.startsWith("fd7a:115c:a1e0:")) return "tailscale";
    if (/^f[cd][0-9a-f]{2}:/.test(host) || /^fe[89ab][0-9a-f]:/.test(host) || host === "::1")
      return "lan";
    // Tailscale's IPv6 range, fd7a:115c:a1e0::/48, is a ULA too.
    return "remote";
  }
  if (host.endsWith(".local")) return "lan";
  return "remote";
}

export const NETWORK_LABEL: Record<NetworkKind, string> = {
  tailscale: "Tailscale",
  lan: "LAN",
  remote: "Remote",
};

/** "14:02" in the phone's local time. */
export function clockTime(at: number): string {
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** The pill's text: the network, "Connected" when it isn't known, or the time the desktop went away. */
export function pillLabel(state: {
  connected: boolean;
  host?: string | null;
  offlineSince?: number | null;
}): string {
  if (!state.connected)
    return state.offlineSince ? `Offline since ${clockTime(state.offlineSince)}` : "Offline";
  return state.host ? NETWORK_LABEL[classifyHost(state.host)] : "Connected";
}
