import { invoke } from "@tauri-apps/api/core";
import { remoteRequest } from "./connections";
import type { HostDescriptor } from "./protocol";

/**
 * The desktop's side of the remote browser and dev-server sharing (spec 8). Everything here is desktop-only: the
 * phone router never forwards these methods and the host refuses any other origin.
 */
export type HostApproval = {
  id: string;
  kind: "browser.commit" | "tunnel.share";
  title: string;
  detail: Record<string, string | number | boolean | string[]>;
  phoneMayDecide: false;
  expiresAt: number;
};

export type EntryState = "idle" | "entry" | "held";
export type BrowserStatus = {
  relayReachable: boolean;
  blind: boolean;
  entry: { state: EntryState; origin?: string; startedAt?: number; viewerRunning: boolean };
};
export type ViewerInfo = { port: number; password: string; viewOnly: boolean };
export type Share = {
  id: string;
  port: number;
  process?: string;
  startedAt: number;
  expiresAt: number;
  url: string;
  serverClass: "loopback" | "tailnet" | "private" | "public";
  reach: string;
  basicAuth: boolean;
  status: "live" | "ended";
  endedReason?: string;
};
export type ShareList = { shares: Share[]; ended: Share[]; foreign: number };
export type TunnelSettings = { api?: string; allowPublicServer?: boolean };

export const hasRemoteBrowser = (host?: Pick<HostDescriptor, "capabilities">) =>
  host?.capabilities?.includes("browser") === true;
export const hasSharing = (host?: Pick<HostDescriptor, "capabilities">) =>
  host?.capabilities?.includes("tunnel.share") === true;

const call = <T>(machineId: string, method: string, params: Record<string, unknown> = {}) =>
  remoteRequest<T>(machineId, method, params);

export const browserStatus = (machine: string) => call<BrowserStatus>(machine, "browser.status");
export const hostApprovals = (machine: string) => call<HostApproval[]>(machine, "hostApprovals.list");
export const decideApproval = (machine: string, id: string, decision: "allow" | "deny") =>
  call<{ decided: boolean }>(machine, "hostApprovals.decide", { id, decision });

/** Forward the viewer's loopback port over the machine's SSH connection and open it in its own window. */
async function openViewerWindow(machine: string, info: ViewerInfo) {
  const { localPort } = await invoke<{ localPort: number }>("remote_viewer_forward_open", { machineId: machine, remotePort: info.port });
  try {
    await invoke("remote_browser_window_open", { machineId: machine, localPort, password: info.password, viewOnly: info.viewOnly });
  } catch (error) {
    await invoke("remote_forward_close", { machineId: machine, remotePort: info.port }).catch(() => undefined);
    throw error;
  }
}

const closeForward = (machine: string, port: number) =>
  invoke("remote_forward_close", { machineId: machine, remotePort: port }).catch(() => undefined);

/** "Open remote browser": watch only. The agent is not interrupted. */
export async function openRemoteBrowser(machine: string) {
  const info = await call<ViewerInfo>(machine, "browser.viewer.open");
  try {
    await openViewerWindow(machine, info);
  } catch (error) {
    await call(machine, "browser.viewer.close").catch(() => undefined);
    throw error;
  }
  return info;
}

export const closeRemoteBrowser = (machine: string) => call(machine, "browser.viewer.close");

/**
 * "Enter credentials yourself". The host makes the agent blind and confirms it BEFORE it starts the viewer; only then
 * is the forward opened. If the window cannot open, the entry is held: the agent stays shut out until the owner
 * chooses Hand back or Discard.
 */
export async function beginOwnerEntry(machine: string) {
  const begun = await call<{ viewer: ViewerInfo; origin?: string }>(machine, "browser.entry.begin");
  try {
    await openViewerWindow(machine, begun.viewer);
  } catch (error) {
    await call(machine, "browser.entry.hold").catch(() => undefined);
    throw error;
  }
  return begun;
}

export async function finishOwnerEntry(machine: string, viewerPort?: number) {
  const done = await call<{ origin?: string; durationMs: number; cleared: number }>(machine, "browser.entry.done");
  if (viewerPort) await closeForward(machine, viewerPort);
  return done;
}

export async function discardOwnerEntry(machine: string, viewerPort?: number) {
  await call(machine, "browser.entry.discard");
  if (viewerPort) await closeForward(machine, viewerPort);
}

/** The viewer window was closed without Done: stay blind until the owner decides. */
export const holdOwnerEntry = (machine: string) => call(machine, "browser.entry.hold");
export const entryHeartbeat = (machine: string) => call(machine, "browser.entry.heartbeat");

export const shareList = (machine: string) => call<ShareList>(machine, "tunnel.list");
export const requestShare = (machine: string, port: number, minutes: number, basicAuth: boolean) =>
  call<{ approvalId: string }>(machine, "tunnel.share.request", { port, minutes, basicAuth });
export const claimShareCredentials = (machine: string, id: string) =>
  call<{ user: string; password: string } | null>(machine, "tunnel.credentials", { id });
export const revokeShare = (machine: string, id: string) => call<{ revoked: boolean }>(machine, "tunnel.revoke", { id });
export const tunnelSettings = (machine: string) => call<TunnelSettings>(machine, "tunnel.settings.get");
export const saveTunnelSettings = (machine: string, settings: TunnelSettings) => call<TunnelSettings>(machine, "tunnel.settings.set", { ...settings });

/** Minutes left, rounded up, never negative. */
export const minutesLeft = (expiresAt: number, now = Date.now()) => Math.max(0, Math.ceil((expiresAt - now) / 60_000));

/** The approval's detail as lines the owner can read. Names and labels only; the host never sends values. */
export function approvalLines(approval: HostApproval): string[] {
  const detail = approval.detail;
  const lines: string[] = [];
  if (approval.kind === "browser.commit") {
    lines.push(`${detail.method} ${detail.origin}${detail.path}`);
    const fields = detail.fields as string[] | undefined;
    if (fields?.length) lines.push(`Fields: ${fields.join(", ")}`);
    const names = detail.queryNames as string[] | undefined;
    if (names?.length) lines.push(`Query: ${names.join(", ")}`);
  } else {
    lines.push(`Port ${detail.port} (${detail.process}) for ${detail.minutes} minutes`);
    lines.push(`Tunnel server: ${detail.server}`);
    lines.push(String(detail.reach));
    lines.push(String(detail.warning));
  }
  return lines;
}
