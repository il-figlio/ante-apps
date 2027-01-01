import { isOwnAnswer, isOwnDenial } from "../../../shared/lib/oneAnswer";
import { listen } from "@tauri-apps/api/event";
import { isVisible, startVisibleInterval } from "../../../shared/hooks/useVisibleInterval";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  approvalLines,
  beginOwnerEntry,
  browserStatus,
  claimShareCredentials,
  decideApproval,
  discardOwnerEntry,
  entryHeartbeat,
  finishOwnerEntry,
  hasRemoteBrowser,
  hasSharing,
  holdOwnerEntry,
  hostApprovals,
  minutesLeft,
  openRemoteBrowser,
  requestShare,
  revokeShare,
  saveTunnelSettings,
  shareList,
  tunnelSettings,
  type BrowserStatus,
  type HostApproval,
  type ShareList,
  type TunnelSettings,
} from "../model/remoteBrowser";
import type { HostDescriptor, RemoteMachine } from "../model/protocol";

const button = "rounded-lg bg-selection px-3 py-2 text-[13px] font-medium hover:bg-selection-hover disabled:opacity-40";
const field = "rounded-lg border border-content/15 bg-content/3 px-3 py-2 text-[13px] outline-none focus:border-content/35";

/**
 * Remote browser and dev-server sharing for one machine. Desktop only: nothing here is reachable from the phone.
 * While an owner entry is in progress the panel says so in words and the machine shows the eye-off mark.
 */
export function RemoteBrowserPanel({ machine, host }: { machine: RemoteMachine; host: Pick<HostDescriptor, "capabilities"> }) {
  const browser = hasRemoteBrowser(host);
  const sharing = hasSharing(host);
  const [status, setStatus] = useState<BrowserStatus>();
  const [approvals, setApprovals] = useState<HostApproval[]>([]);
  const [shares, setShares] = useState<ShareList>();
  const [settings, setSettings] = useState<TunnelSettings>({});
  const [api, setApi] = useState("");
  const [port, setPort] = useState("");
  const [minutes, setMinutes] = useState("60");
  const [basicAuth, setBasicAuth] = useState(true);
  const [credentials, setCredentials] = useState<Record<string, { user: string; password: string }>>({});
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const viewerPort = useRef<number | undefined>(undefined);
  const known = useRef(new Set<string>());

  const refreshing = useRef(false);
  const refresh = useCallback(async () => {
    if (refreshing.current) return;
    refreshing.current = true;
    try {
      if (browser) setStatus(await browserStatus(machine.id));
      setApprovals(await hostApprovals(machine.id));
      if (sharing) {
        const list = await shareList(machine.id);
        setShares(list);
        for (const share of list.shares) {
          if (share.basicAuth && !known.current.has(share.id)) {
            known.current.add(share.id);
            const claimed = await claimShareCredentials(machine.id, share.id);
            if (claimed) setCredentials((current) => ({ ...current, [share.id]: claimed }));
          }
        }
      }
    } catch {
      /* the connection check on the machine row reports being offline */
    } finally {
      refreshing.current = false;
    }
  }, [browser, sharing, machine.id]);

  useEffect(() => {
    if (isVisible()) void refresh();
    return startVisibleInterval(refresh, 2_000, { requireFocus: false });
  }, [refresh]);
  useEffect(() => {
    if (sharing) void tunnelSettings(machine.id).then((value) => { setSettings(value); setApi(value.api ?? ""); }).catch(() => undefined);
  }, [sharing, machine.id]);
  // The viewer window was closed without "Done": the agent stays shut out until the owner decides.
  useEffect(() => {
    const closed = listen<string>("remote-browser-closed", (event) => {
      if (event.payload === machine.id && status?.entry.state === "entry") void holdOwnerEntry(machine.id).then(refresh);
    });
    return () => void closed.then((off) => off());
  }, [machine.id, status?.entry.state, refresh]);
  // A heartbeat keeps the relay from timing the entry out while the owner is typing.
  useEffect(() => {
    if (status?.entry.state !== "entry") return;
    const timer = setInterval(() => void entryHeartbeat(machine.id).catch(() => undefined), 30_000);
    return () => clearInterval(timer);
  }, [machine.id, status?.entry.state]);

  const act = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
      void refresh();
    }
  };

  if (!browser && !sharing) return null;
  const entry = status?.entry;
  const inEntry = entry?.state === "entry" || entry?.state === "held";
  return (
    <div className="space-y-3 px-4 pb-4 text-[13px]" data-testid="remote-browser-panel">
      {browser ? (
        <div className="space-y-2">
          <div className="font-medium">Remote browser</div>
          {inEntry ? (
            <div role="status" className="rounded-lg border border-amber-500/50 bg-amber-500/10 px-3 py-2">
              {entry?.state === "entry"
                ? `You are in control${entry.origin ? ` at ${entry.origin}` : ""}. Agents on ${machine.name} cannot see or control this browser.`
                : "Paused: the viewer closed before you finished. The agent is still blind. Hand back or discard."}
            </div>
          ) : (
            <div className="text-content/50">The agent can use signed-in sessions here but never reads cookie values, and purchases, posts, deploys and deletes need your approval.</div>
          )}
          <div className="flex flex-wrap gap-2">
            {!inEntry ? (
              <>
                <button className={button} disabled={busy || !machine.ssh} title={machine.ssh ? "Watch the browser; you cannot type into it" : "Needs an SSH or Tailscale SSH connection"} onClick={() => void act(() => openRemoteBrowser(machine.id))}>
                  Open remote browser
                </button>
                <button
                  className={button}
                  disabled={busy || !machine.ssh}
                  title={machine.ssh ? "Pauses the agent and shows the browser so you can type logins, codes and payment details yourself" : "Needs an SSH or Tailscale SSH connection"}
                  onClick={() => void act(async () => { const begun = await beginOwnerEntry(machine.id); viewerPort.current = begun.viewer.port; })}
                >
                  Enter credentials yourself
                </button>
              </>
            ) : (
              <>
                <button className={button} disabled={busy} onClick={() => void act(async () => { await finishOwnerEntry(machine.id, viewerPort.current); viewerPort.current = undefined; })}>
                  Done, hand back
                </button>
                <button className={button} disabled={busy} onClick={() => void act(async () => { await discardOwnerEntry(machine.id, viewerPort.current); viewerPort.current = undefined; })}>
                  Discard and close tab
                </button>
              </>
            )}
          </div>
        </div>
      ) : null}

      {approvals.length > 0 ? (
        <div className="space-y-2" aria-label="Approvals">
          <div className="font-medium">Waiting for you</div>
          {approvals.map((approval) => (
            <div key={approval.id} className="rounded-lg border border-content/15 px-3 py-2">
              <div className="font-medium">{approval.title}</div>
              {approvalLines(approval).map((line) => (
                <div key={line} className="text-content/60">{line}</div>
              ))}
              <div className="mt-2 flex gap-2">
                <button className={button} disabled={busy} onClick={(event) => isOwnAnswer(event) && void act(() => decideApproval(machine.id, approval.id, "allow"))}>Allow</button>
                <button className={button} disabled={busy} onClick={(event) => isOwnDenial(event) && void act(() => decideApproval(machine.id, approval.id, "deny"))}>Deny</button>
              </div>
            </div>
          ))}
        </div>
      ) : null}

      {sharing ? (
        <div className="space-y-2">
          <div className="font-medium">Share this dev server</div>
          <div className="text-content/50">
            Opens a link through a tunnel server you choose. Each share needs your approval, ends on its own, and can be revoked. Ante has no default public server.
          </div>
          <div className="flex gap-2">
            <input className={`${field} flex-1`} placeholder="Tunnel server, e.g. https://tunnel.my-tailnet.ts.net" value={api} onChange={(event) => setApi(event.target.value)} />
            <button className={button} disabled={busy || api.trim() === (settings.api ?? "")} onClick={() => void act(async () => setSettings(await saveTunnelSettings(machine.id, { ...settings, api: api.trim() })))}>Save</button>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <input className={`${field} w-28`} inputMode="numeric" placeholder="Port" aria-label="Port" value={port} onChange={(event) => setPort(event.target.value)} />
            <input className={`${field} w-24`} inputMode="numeric" aria-label="Minutes" value={minutes} onChange={(event) => setMinutes(event.target.value)} />
            <span className="text-content/50">minutes</span>
            <label className="flex items-center gap-1 text-content/70">
              <input type="checkbox" checked={basicAuth} onChange={(event) => setBasicAuth(event.target.checked)} /> Require a password
            </label>
            <button className={button} disabled={busy || !settings.api || !Number(port)} onClick={() => void act(() => requestShare(machine.id, Number(port), Number(minutes) || 60, basicAuth))}>
              Share this dev server
            </button>
          </div>
          {shares?.foreign ? <div role="alert" className="text-amber-600">A tunnel client is running here that Ante did not start.</div> : null}
          {shares?.shares.map((share) => (
            <div key={share.id} className="rounded-lg border border-content/15 px-3 py-2">
              <div className="font-medium">Port {share.port} · live · {minutesLeft(share.expiresAt)} min left</div>
              <div className="break-all select-all">{share.url}</div>
              <div className="text-content/60">{share.reach}</div>
              {credentials[share.id] ? <div className="text-content/60">User {credentials[share.id]!.user} · password {credentials[share.id]!.password}</div> : null}
              <button className={`${button} mt-2`} disabled={busy} onClick={() => void act(() => revokeShare(machine.id, share.id))}>Revoke now</button>
            </div>
          ))}
        </div>
      ) : null}
      {error ? <div role="alert" className="text-red-500">{error}</div> : null}
    </div>
  );
}
